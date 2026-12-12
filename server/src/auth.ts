import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { store } from './store';
import {
  clearCapturedVerificationEmail,
  getCapturedVerificationEmail,
  isDirectMailerConfigured,
  sendVerificationEmail,
} from './mailer';

export const UNVERIFIED_LOGIN_MESSAGE = 'Please verify your email before logging in.';
const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  avatar?: string;
  provider: 'email' | 'google';
  passwordHash?: string;
  emailVerified: boolean;
  verificationTokenHash?: string;
  verificationExpiresAt?: number;
  verificationSentAt?: number;
  createdAt: number;
  lastLoginAt?: number;
}

const usersByEmail = new Map<string, AuthUser>();

function resolveTokenSecret(): string {
  const explicit = (process.env.AUTH_SECRET || '').trim();
  if (explicit) return explicit;
  const supabaseKey = (process.env.SUPABASE_SERVICE_KEY || '').trim();
  if (supabaseKey) {
    return crypto.createHmac('sha256', 'mingleo-token-key-v1').update(supabaseKey).digest('hex');
  }
  console.warn('[Auth] AUTH_SECRET is not set; using ephemeral secret (sessions reset on server restart).');
  return crypto.randomBytes(32).toString('hex');
}

const TOKEN_SECRET = resolveTokenSecret();

const authRateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkAuthRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = authRateBuckets.get(ip);
  if (!entry || entry.resetAt <= now) {
    authRateBuckets.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= 30) {
    return false;
  }
  entry.count += 1;
  return true;
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, keyHex] = storedHash.split(':');
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const storedBuf = Buffer.from(keyHex, 'hex');
  if (derived.length !== storedBuf.length) return false;
  return crypto.timingSafeEqual(derived, storedBuf);
}

export interface VerifiedTokenPayload {
  sub: string;
  email: string;
  name: string;
  provider: 'email' | 'google';
  emailVerified: boolean;
  exp: number;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signSessionToken(user: AuthUser): string {
  const isVerified = user.provider === 'google' || user.emailVerified === true;
  if (!isVerified) {
    throw new Error('Cannot mint session token for unverified email account.');
  }
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      name: user.name,
      provider: user.provider,
      emailVerified: true,
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    })
  ).toString('base64url');
  const signature = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

export function verifySessionToken(token: string): VerifiedTokenPayload | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed.exp || parsed.exp < Date.now()) return null;
    if (parsed.emailVerified !== true) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function verifyVerifiedSession(token: string): Promise<AuthUser | null> {
  const decoded = verifySessionToken(token);
  if (!decoded) return null;
  const user = await findUserByEmail(decoded.email);
  if (!user) return null;
  const isVerified = user.emailVerified === true;
  return isVerified ? user : null;
}

function cleanEnv(val?: string): string {
  return (val || '').trim().replace(/^['"]|['"]$/g, '');
}

function createEphemeralSupabaseAuthClient(): SupabaseClient | null {
  const url = cleanEnv(process.env.SUPABASE_URL);
  const key =
    cleanEnv(process.env.SUPABASE_ANON_KEY) ||
    cleanEnv(process.env.SUPABASE_PUBLISHABLE_KEY) ||
    cleanEnv(process.env.SUPABASE_SERVICE_KEY) ||
    cleanEnv(process.env.SUPABASE_SECRET_KEY);
  if (!url || !key || !/^https?:\/\//i.test(url)) return null;
  return createClient(url, key, {
    auth: {
      flowType: 'implicit',
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

function resolveClientOrigin(req: Request): string {
  const defaultOrigin = cleanEnv(process.env.CLIENT_APP_URL) || 'https://mingleo.netlify.app';
  const requestOrigin = String(req.headers.origin || '').trim().replace(/\/+$/, '');
  const allowedOrigins = new Set(
    [
      defaultOrigin.replace(/\/+$/, ''),
      cleanEnv(process.env.CLIENT_ORIGIN).replace(/\/+$/, ''),
      'https://mingleo.netlify.app',
      'https://mingleo.netlify.com',
      'http://localhost:5173',
      'http://localhost:4173',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:4173',
      'http://localhost:3000',
      'http://127.0.0.1:3000',
    ].filter(Boolean)
  );
  if (requestOrigin && allowedOrigins.has(requestOrigin)) {
    return requestOrigin;
  }
  return defaultOrigin.replace(/\/+$/, '');
}

function sanitizeUser(user: AuthUser) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    avatar: user.avatar,
    provider: user.provider,
    emailVerified: !!user.emailVerified,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

function mapDbRowToUser(row: any): AuthUser {
  const provider = row.provider === 'google' ? 'google' : 'email';
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email).toLowerCase(),
    avatar: row.avatar || undefined,
    provider,
    passwordHash: row.password_hash || undefined,
    emailVerified: row.email_verified === true || (provider === 'google' && row.email_verified !== false),
    verificationTokenHash: row.verification_token_hash || undefined,
    verificationExpiresAt: row.verification_expires_at ? Number(row.verification_expires_at) : undefined,
    verificationSentAt: row.verification_sent_at ? Number(row.verification_sent_at) : undefined,
    createdAt: Number(row.created_at) || Date.now(),
    lastLoginAt: Number(row.last_login_at) || Number(row.created_at) || Date.now(),
  };
}

async function findUserByEmail(email: string): Promise<AuthUser | undefined> {
  const supabase = store.getSupabaseClient();
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('mingleo_users')
        .select('*')
        .eq('email', email)
        .maybeSingle();
      if (!error && data) {
        const mapped = mapDbRowToUser(data);
        usersByEmail.set(email, mapped);
        return mapped;
      }
      if (error) {
        console.warn('[Auth] Supabase lookup note:', error.message);
      }
    } catch (err) {
      console.warn('[Auth] Supabase lookup exception, using memory fallback:', err);
    }
  }
  return usersByEmail.get(email);
}

async function saveUserToStore(user: AuthUser): Promise<void> {
  const record: AuthUser = {
    ...user,
    lastLoginAt: user.lastLoginAt || Date.now(),
  };
  usersByEmail.set(record.email, record);

  const supabase = store.getSupabaseClient();
  if (supabase) {
    try {
      const { error } = await supabase.from('mingleo_users').upsert(
        {
          id: record.id,
          name: record.name,
          email: record.email,
          avatar: record.avatar || null,
          provider: record.provider,
          password_hash: record.passwordHash || null,
          email_verified: record.emailVerified === true,
          verification_token_hash: record.verificationTokenHash || null,
          verification_expires_at: record.verificationExpiresAt || null,
          verification_sent_at: record.verificationSentAt || null,
          created_at: record.createdAt,
          last_login_at: record.lastLoginAt,
        },
        { onConflict: 'email' }
      );
      if (error) {
        console.warn('[Auth] Supabase save note:', error.message);
      }
    } catch (err) {
      console.warn('[Auth] Supabase save exception, stored in memory fallback:', err);
    }
  }
}

export function createAuthRouter(): Router {
  const router = Router();

  // Public Google Client ID config for frontend GSI button
  router.get('/config', (_req: Request, res: Response) => {
    res.json({
      googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
    });
  });

  // Safe auth persistence status check (no PII or secrets exposed)
  router.get('/status', async (_req: Request, res: Response) => {
    const supabase = store.getSupabaseClient();
    if (!supabase) {
      return res.json({
        persistence: 'memory',
        tableReady: false,
        hint: store.getSupabaseInitError() || 'Add SUPABASE_URL and SUPABASE_SERVICE_KEY in Render Environment.',
      });
    }

    try {
      const { error, count } = await supabase
        .from('mingleo_users')
        .select('id', { count: 'exact', head: true });
      if (error) {
        return res.json({
          persistence: 'supabase',
          tableReady: false,
          hint: `Supabase connected, but table check failed (${error.message}). Run server/supabase-schema.sql in Supabase SQL Editor and use SUPABASE_SERVICE_KEY.`,
        });
      }
      return res.json({
        persistence: 'supabase',
        tableReady: true,
        userCount: count ?? 0,
      });
    } catch (err: any) {
      return res.json({
        persistence: 'supabase',
        tableReady: false,
        hint: err?.message || 'Supabase query failed.',
      });
    }
  });

  // Admin-protected registered users listing (never exposes password hashes)
  router.get('/users', async (req: Request, res: Response) => {
    const adminKey = (process.env.ADMIN_KEY || '').trim();
    const providedKey = String(req.headers['x-admin-key'] || '').trim();
    if (!adminKey || providedKey !== adminKey) {
      return res.status(403).json({ error: 'Forbidden: valid admin key required.' });
    }

    const supabase = store.getSupabaseClient();
    if (supabase) {
      try {
        const { data, error } = await supabase
          .from('mingleo_users')
          .select('id, name, email, avatar, provider, email_verified, created_at, last_login_at')
          .order('created_at', { ascending: false })
          .limit(500);
        if (!error && Array.isArray(data)) {
          return res.json({
            source: 'supabase',
            count: data.length,
            users: data.map((row: any) => sanitizeUser(mapDbRowToUser(row))),
          });
        }
      } catch (err) {
        console.warn('[Auth] Supabase list users error:', err);
      }
    }

    const memUsers = Array.from(usersByEmail.values())
      .sort((a, b) => b.createdAt - a.createdAt)
      .map(sanitizeUser);
    return res.json({
      source: 'memory',
      count: memUsers.length,
      users: memUsers,
    });
  });

  async function dispatchVerificationEmailForUser(
    user: AuthUser,
    clientOrigin: string,
    signupPassword?: string
  ): Promise<{ sent: boolean; channel: string; error?: string; statusCode?: number }> {
    const now = Date.now();
    if (isDirectMailerConfigured()) {
      const rawToken = crypto.randomBytes(32).toString('base64url');
      user.verificationTokenHash = sha256Hex(rawToken);
      user.verificationExpiresAt = now + VERIFICATION_TTL_MS;
      user.verificationSentAt = now;
      const verificationUrl = `${clientOrigin}/?verify_token=${encodeURIComponent(rawToken)}&email=${encodeURIComponent(user.email)}`;
      const sendResult = await sendVerificationEmail({
        to: user.email,
        name: user.name,
        verificationUrl,
      });
      if (!sendResult.sent) {
        return {
          sent: false,
          channel: 'mailer',
          error: sendResult.error || 'Could not send verification email.',
          statusCode: 503,
        };
      }
      return { sent: true, channel: sendResult.channel || 'mailer' };
    }

    const supabaseAuth = createEphemeralSupabaseAuthClient();
    if (!supabaseAuth) {
      return {
        sent: false,
        channel: 'none',
        error:
          'Verification email service is not configured on this server. Add RESEND_API_KEY or SMTP settings (or Supabase Custom SMTP) to send verification emails.',
        statusCode: 503,
      };
    }

    const emailRedirectTo = `${clientOrigin}/`;
    if (signupPassword) {
      const { data, error } = await supabaseAuth.auth.signUp({
        email: user.email,
        password: signupPassword,
        options: {
          data: { name: user.name },
          emailRedirectTo,
        },
      });
      if (error) {
        const lower = error.message.toLowerCase();
        return {
          sent: false,
          channel: 'supabase',
          error: lower.includes('not authorized') || lower.includes('error sending')
            ? 'Verification email delivery is restricted by the email provider right now. Please configure RESEND_API_KEY / SMTP settings in the backend or Custom SMTP in Supabase.'
            : error.message,
          statusCode: error.status === 429 ? 429 : 503,
        };
      }
      // If email already existed in auth.users from an abandoned attempt, explicitly trigger resend
      if (Array.isArray(data?.user?.identities) && data.user.identities.length === 0) {
        const { error: resendErr } = await supabaseAuth.auth.resend({
          type: 'signup',
          email: user.email,
          options: { emailRedirectTo },
        });
        if (resendErr) {
          return {
            sent: false,
            channel: 'supabase',
            error: resendErr.message,
            statusCode: resendErr.status === 429 ? 429 : 503,
          };
        }
      }
      user.verificationSentAt = now;
      return { sent: true, channel: 'supabase' };
    }

    const { error: resendError } = await supabaseAuth.auth.resend({
      type: 'signup',
      email: user.email,
      options: { emailRedirectTo },
    });
    if (resendError) {
      const lower = resendError.message.toLowerCase();
      return {
        sent: false,
        channel: 'supabase',
        error: lower.includes('not authorized') || lower.includes('error sending')
          ? 'Verification email delivery is restricted by the email provider right now. Please configure RESEND_API_KEY / SMTP settings in the backend or Custom SMTP in Supabase.'
          : resendError.message,
        statusCode: resendError.status === 429 ? 429 : 503,
      };
    }
    user.verificationSentAt = now;
    return { sent: true, channel: 'supabase' };
  }

  // Test-only inspection endpoint (never enabled in production unless MINGLEO_TEST_EMAIL_CAPTURE === '1')
  router.get('/_test-last-verification', (req: Request, res: Response) => {
    if (process.env.MINGLEO_TEST_EMAIL_CAPTURE !== '1') {
      return res.status(404).json({ error: 'Not found' });
    }
    const email = String(req.query?.email || '').trim().toLowerCase();
    if (!email) {
      return res.status(400).json({ error: 'email query parameter required' });
    }
    const captured = getCapturedVerificationEmail(email);
    if (!captured) {
      return res.status(404).json({ error: 'No captured verification email for that address' });
    }
    return res.json(captured);
  });

  // Email + Password Sign Up (enforces mandatory email verification)
  router.post('/signup', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many authentication attempts. Please wait a minute.' });
      }

      const name = String(req.body?.name || '').trim();
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!name || name.length < 2) {
        return res.status(400).json({ error: 'Please enter a display name (at least 2 characters).' });
      }
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      if (password.trim().length < 6 || password.length > 128) {
        return res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
      }

      const existing = await findUserByEmail(email);
      if (existing) {
        if (!existing.emailVerified) {
          return res.status(409).json({
            error: 'An account with this email already exists and is awaiting verification. Please verify your email or click Resend Verification Email.',
            requiresVerification: true,
            email: existing.email,
          });
        }
        return res.status(409).json({ error: 'An account with this email already exists. Please log in instead.' });
      }

      const now = Date.now();
      const user: AuthUser = {
        id: `usr_${crypto.randomBytes(8).toString('hex')}`,
        name: name.slice(0, 32),
        email,
        provider: 'email',
        passwordHash: hashPassword(password),
        emailVerified: false,
        createdAt: now,
        lastLoginAt: now,
      };

      const delivery = await dispatchVerificationEmailForUser(user, resolveClientOrigin(req), password);
      if (!delivery.sent) {
        return res.status(delivery.statusCode || 503).json({
          error: delivery.error || 'Could not send verification email. Please try again later.',
        });
      }

      await saveUserToStore(user);

      return res.status(201).json({
        requiresVerification: true,
        email: user.email,
        message: 'Verification email sent! Please check your inbox and verify your email before logging in.',
      });
    } catch (err) {
      console.error('[Auth] Signup error:', err);
      return res.status(500).json({ error: 'Could not create account. Please try again.' });
    }
  });

  // Verify email via token or Supabase confirmation callback
  async function handleVerifyEmail(payload: {
    token?: string;
    email?: string;
    accessToken?: string;
    tokenHash?: string;
    type?: string;
  }): Promise<{ ok: boolean; status: number; body: Record<string, any> }> {
    const email = String(payload.email || '').trim().toLowerCase();
    const rawToken = String(payload.token || '').trim();
    const accessToken = String(payload.accessToken || '').trim();
    const tokenHash = String(payload.tokenHash || '').trim();
    const otpType = payload.type === 'email' ? 'email' : 'signup';

    if (rawToken && email) {
      const user = await findUserByEmail(email);
      if (!user || !user.verificationTokenHash || !user.verificationExpiresAt) {
        return {
          ok: false,
          status: 400,
          body: { error: 'Invalid or expired verification link. Please request a new verification email.' },
        };
      }
      if (Date.now() > user.verificationExpiresAt) {
        return {
          ok: false,
          status: 400,
          body: { error: 'Verification link has expired. Please request a new verification email.' },
        };
      }
      const submittedHash = sha256Hex(rawToken);
      if (!constantTimeHexEqual(submittedHash, user.verificationTokenHash)) {
        return {
          ok: false,
          status: 400,
          body: { error: 'Invalid or expired verification link. Please request a new verification email.' },
        };
      }

      user.emailVerified = true;
      user.verificationTokenHash = undefined;
      user.verificationExpiresAt = undefined;
      await saveUserToStore(user);
      clearCapturedVerificationEmail(user.email);

      return {
        ok: true,
        status: 200,
        body: {
          verified: true,
          email: user.email,
          message: 'Email verified successfully! You can now log in.',
        },
      };
    }

    const supabaseAuth = createEphemeralSupabaseAuthClient();
    if (supabaseAuth && (accessToken || tokenHash)) {
      let verifiedSupaEmail = '';
      if (accessToken) {
        const { data, error } = await supabaseAuth.auth.getUser(accessToken);
        if (error || !data?.user?.email || !data.user.email_confirmed_at) {
          return {
            ok: false,
            status: 400,
            body: { error: 'Invalid or expired verification session. Please request a new verification email.' },
          };
        }
        verifiedSupaEmail = data.user.email.toLowerCase();
      } else if (tokenHash) {
        const { data, error } = await supabaseAuth.auth.verifyOtp({
          token_hash: tokenHash,
          type: otpType,
        });
        if (error || !data?.user?.email || !data.user.email_confirmed_at) {
          return {
            ok: false,
            status: 400,
            body: { error: error?.message || 'Invalid or expired verification link.' },
          };
        }
        verifiedSupaEmail = data.user.email.toLowerCase();
      }

      const user = await findUserByEmail(verifiedSupaEmail);
      if (!user) {
        return {
          ok: false,
          status: 404,
          body: { error: 'Account record not found for verified email. Please sign up again.' },
        };
      }

      user.emailVerified = true;
      user.verificationTokenHash = undefined;
      user.verificationExpiresAt = undefined;
      await saveUserToStore(user);

      return {
        ok: true,
        status: 200,
        body: {
          verified: true,
          email: user.email,
          message: 'Email verified successfully! You can now log in.',
        },
      };
    }

    return {
      ok: false,
      status: 400,
      body: { error: 'Missing email verification token.' },
    };
  }

  router.post('/verify-email', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many verification attempts. Please wait a minute.' });
      }
      const result = await handleVerifyEmail({
        token: req.body?.token,
        email: req.body?.email,
        accessToken: req.body?.accessToken,
        tokenHash: req.body?.tokenHash,
        type: req.body?.type,
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      console.error('[Auth] Verify email error:', err);
      return res.status(500).json({ error: 'Could not verify email right now. Please try again.' });
    }
  });

  router.get('/verify-email', async (req: Request, res: Response) => {
    const clientOrigin = resolveClientOrigin(req);
    try {
      const result = await handleVerifyEmail({
        token: String(req.query?.token || ''),
        email: String(req.query?.email || ''),
        tokenHash: String(req.query?.token_hash || ''),
        type: String(req.query?.type || ''),
      });
      if (result.ok) {
        return res.redirect(
          `${clientOrigin}/?verified=1&email=${encodeURIComponent(String(result.body.email || ''))}`
        );
      }
      return res.redirect(
        `${clientOrigin}/?verify_error=${encodeURIComponent(String(result.body.error || 'Verification failed.'))}`
      );
    } catch {
      return res.redirect(`${clientOrigin}/?verify_error=${encodeURIComponent('Verification failed.')}`);
    }
  });

  // Resend Verification Email
  router.post('/resend-verification', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many verification attempts. Please wait a minute.' });
      }

      const email = String(req.body?.email || '').trim().toLowerCase();
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }

      const user = await findUserByEmail(email);
      if (!user) {
        return res.status(404).json({ error: 'No account found with this email address. Please sign up first.' });
      }

      if (user.emailVerified) {
        return res.status(200).json({
          alreadyVerified: true,
          email: user.email,
          message: 'Your email is already verified! You can log in now.',
        });
      }

      const cooldownMs = process.env.MINGLEO_TEST_EMAIL_CAPTURE === '1' ? 0 : 30_000;
      if (cooldownMs > 0 && user.verificationSentAt && Date.now() - user.verificationSentAt < cooldownMs) {
        const waitSec = Math.ceil((cooldownMs - (Date.now() - user.verificationSentAt)) / 1000);
        return res.status(429).json({
          error: `Please wait ${waitSec}s before requesting another verification email.`,
        });
      }

      const delivery = await dispatchVerificationEmailForUser(user, resolveClientOrigin(req));
      if (!delivery.sent) {
        return res.status(delivery.statusCode || 503).json({
          error: delivery.error || 'Could not resend verification email right now.',
        });
      }

      await saveUserToStore(user);

      return res.json({
        sent: true,
        email: user.email,
        message: 'Verification email resent! Please check your inbox and spam folder.',
      });
    } catch (err) {
      console.error('[Auth] Resend verification error:', err);
      return res.status(500).json({ error: 'Could not resend verification email. Please try again.' });
    }
  });

  // Email + Password Login (enforces email verification)
  router.post('/login', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many authentication attempts. Please wait a minute.' });
      }

      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!email || email.length > 254 || !password || password.length > 128) {
        return res.status(400).json({ error: 'Valid email and password are required.' });
      }

      const user = await findUserByEmail(email);
      if (!user || !user.passwordHash || !verifyPassword(password, user.passwordHash)) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      if (!user.emailVerified) {
        // Check if Supabase Auth confirmed this user directly via Supabase email link
        if (!isDirectMailerConfigured()) {
          const supabaseAuth = createEphemeralSupabaseAuthClient();
          if (supabaseAuth) {
            const { data } = await supabaseAuth.auth.signInWithPassword({ email, password });
            if (data?.user?.email_confirmed_at) {
              user.emailVerified = true;
            }
          }
        }
      }

      if (!user.emailVerified) {
        return res.status(403).json({
          error: UNVERIFIED_LOGIN_MESSAGE,
          requiresVerification: true,
          email: user.email,
        });
      }

      user.lastLoginAt = Date.now();
      await saveUserToStore(user);

      return res.json({
        token: signSessionToken(user),
        user: sanitizeUser(user),
      });
    } catch (err) {
      console.error('[Auth] Login error:', err);
      return res.status(500).json({ error: 'Login failed. Please try again.' });
    }
  });

  // Google Sign-In ID Token verification via Google tokeninfo endpoint
  router.post('/google', async (req: Request, res: Response) => {
    const clientIp = req.ip || 'unknown';
    if (!checkAuthRateLimit(clientIp)) {
      return res.status(429).json({ error: 'Too many authentication attempts. Please wait a minute.' });
    }

    const credential = String(req.body?.credential || '').trim();
    if (!credential || credential.length > 8192) {
      return res.status(400).json({ error: 'Missing Google credential token.' });
    }

    try {
      const verifyRes = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`
      );
      if (!verifyRes.ok) {
        return res.status(401).json({ error: 'Invalid or expired Google Sign-In token.' });
      }

      const info: any = await verifyRes.json();
      const expectedClientId = (process.env.GOOGLE_CLIENT_ID || '').trim();
      if (expectedClientId && info.aud !== expectedClientId) {
        return res.status(401).json({ error: 'Google token audience mismatch.' });
      }

      const email = String(info.email || '').trim().toLowerCase();
      const isEmailVerified = info.email_verified === true || info.email_verified === 'true';
      if (!email || !isEmailVerified) {
        return res.status(401).json({ error: 'Verified Google email is required.' });
      }

      const now = Date.now();
      const existing = await findUserByEmail(email);
      const user: AuthUser = existing
        ? {
            ...existing,
            name: String(info.name || existing.name).slice(0, 32),
            avatar: info.picture || existing.avatar,
            emailVerified: true,
            lastLoginAt: now,
          }
        : {
            id: `usr_${crypto.randomBytes(8).toString('hex')}`,
            name: String(info.name || email.split('@')[0]).slice(0, 32),
            email,
            avatar: info.picture,
            provider: 'google',
            emailVerified: true,
            createdAt: now,
            lastLoginAt: now,
          };
      await saveUserToStore(user);

      return res.json({
        token: signSessionToken(user),
        user: sanitizeUser(user),
      });
    } catch (err) {
      console.error('[Auth] Google token verification error:', err);
      return res.status(500).json({ error: 'Failed to verify Google Sign-In. Please try again.' });
    }
  });

  // Validate existing session token against database verification status
  router.get('/me', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const decoded = verifySessionToken(token);
    if (!decoded) {
      return res.status(401).json({ error: 'Session expired or invalid.' });
    }
    const user = await findUserByEmail(decoded.email);
    if (!user) {
      return res.status(401).json({ error: 'Session expired or invalid.' });
    }
    if (!user.emailVerified) {
      return res.status(403).json({
        error: UNVERIFIED_LOGIN_MESSAGE,
        requiresVerification: true,
        email: user.email,
      });
    }
    return res.json({ user: sanitizeUser(user) });
  });

  return router;
}
