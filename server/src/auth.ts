import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { store } from './store';
import {
  clearCapturedVerificationEmail,
  getCapturedVerificationEmail,
  getEmailTransportMode,
  isDirectMailerConfigured,
  OtpEmailPurpose,
  sendVerificationEmail,
} from './mailer';

export const UNVERIFIED_LOGIN_MESSAGE = 'Please verify your email before logging in.';
const DEFAULT_OTP_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;

function getOtpTtlMs(): number {
  if (process.env.MINGLEO_TEST_EMAIL_CAPTURE === '1') {
    const testTtl = Number(process.env.MINGLEO_TEST_OTP_TTL_MS);
    if (Number.isFinite(testTtl) && testTtl > 0) {
      return testTtl;
    }
  }
  return DEFAULT_OTP_TTL_MS;
}

function sanitizeDisplayName(raw: unknown): string {
  return String(raw || '')
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  avatar?: string;
  provider: 'email' | 'google';
  passwordHash?: string;
  pendingPasswordHash?: string;
  emailVerified: boolean;
  verificationTokenHash?: string;
  verificationExpiresAt?: number;
  verificationSentAt?: number;
  otpAttempts?: number;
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
  if (authRateBuckets.size > 500) {
    for (const [key, bucket] of authRateBuckets.entries()) {
      if (bucket.resetAt <= now) {
        authRateBuckets.delete(key);
      }
    }
  }
  if (authRateBuckets.size >= 5000) {
    const oldestKey = authRateBuckets.keys().next().value;
    if (oldestKey) authRateBuckets.delete(oldestKey);
  }
  const normalizedIp = (ip || 'unknown').trim() || 'unknown';
  const entry = authRateBuckets.get(normalizedIp);
  if (!entry || entry.resetAt <= now) {
    authRateBuckets.set(normalizedIp, { count: 1, resetAt: now + 60_000 });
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

function hashOtp(email: string, otp: string): string {
  return crypto
    .createHmac('sha256', TOKEN_SECRET)
    .update(`${email.trim().toLowerCase()}:otp:${otp.trim()}`)
    .digest('hex');
}

function generateOtpCode(): string {
  return String(crypto.randomInt(100000, 1000000));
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
    pendingPasswordHash: row.pending_password_hash || undefined,
    emailVerified: row.email_verified === true || (provider === 'google' && row.email_verified !== false),
    verificationTokenHash: row.verification_token_hash || undefined,
    verificationExpiresAt: row.verification_expires_at ? Number(row.verification_expires_at) : undefined,
    verificationSentAt: row.verification_sent_at ? Number(row.verification_sent_at) : undefined,
    otpAttempts: typeof row.otp_attempts === 'number' ? row.otp_attempts : 0,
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
          pending_password_hash: record.pendingPasswordHash || null,
          email_verified: record.emailVerified === true,
          verification_token_hash: record.verificationTokenHash || null,
          verification_expires_at: record.verificationExpiresAt || null,
          verification_sent_at: record.verificationSentAt || null,
          otp_attempts: record.otpAttempts ?? 0,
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
  const inFlightOtpDispatches = new Set<string>();

  // Public Google Client ID config for frontend GSI button
  router.get('/config', (_req: Request, res: Response) => {
    res.json({
      googleClientId: (process.env.GOOGLE_CLIENT_ID || process.env.Client_ID || '').trim(),
    });
  });

  // Safe auth persistence status check (no PII or secrets exposed)
  router.get('/status', async (_req: Request, res: Response) => {
    const supabase = store.getSupabaseClient();
    if (!supabase) {
      return res.json({
        persistence: 'memory',
        tableReady: false,
        emailTransport: getEmailTransportMode(),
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
          emailTransport: getEmailTransportMode(),
          hint: `Supabase connected, but table check failed (${error.message}). Run server/supabase-schema.sql in Supabase SQL Editor and use SUPABASE_SERVICE_KEY.`,
        });
      }
      return res.json({
        persistence: 'supabase',
        tableReady: true,
        emailTransport: getEmailTransportMode(),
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

  function mapSupabaseEmailError(err: { message?: string; status?: number }): { message: string; statusCode: number } {
    const raw = String(err?.message || 'Could not send OTP email.');
    const lower = raw.toLowerCase();
    if (lower.includes('rate limit') || err?.status === 429) {
      return {
        message:
          'Email rate limit exceeded on default Supabase mailer (max 2 emails/hour). Configure Gmail SMTP (SMTP_USER + SMTP_PASS) or RESEND_API_KEY in Render to send unlimited OTP codes, or sign in with Google.',
        statusCode: 429,
      };
    }
    if (lower.includes('not authorized') || lower.includes('error sending')) {
      return {
        message:
          'Email OTP delivery is restricted by the default email provider right now. Configure Gmail SMTP (SMTP_USER + SMTP_PASS) or RESEND_API_KEY in Render, or sign in with Google.',
        statusCode: 503,
      };
    }
    return {
      message: raw,
      statusCode: err?.status === 429 ? 429 : 503,
    };
  }

  async function dispatchOtpForUser(
    user: AuthUser,
    purpose: OtpEmailPurpose,
    signupPassword?: string
  ): Promise<{ sent: boolean; channel: string; error?: string; statusCode?: number }> {
    const emailKey = user.email.trim().toLowerCase();
    if (inFlightOtpDispatches.has(emailKey)) {
      return {
        sent: false,
        channel: 'locked',
        error: 'An OTP email is already being sent to this address. Please wait a few seconds.',
        statusCode: 429,
      };
    }

    inFlightOtpDispatches.add(emailKey);
    try {
      const now = Date.now();
      const otpTtlMs = getOtpTtlMs();
      let smtpNetworkFailureError: string | null = null;

      if (isDirectMailerConfigured()) {
        const otp = generateOtpCode();
        user.verificationTokenHash = hashOtp(emailKey, otp);
        user.verificationExpiresAt = now + otpTtlMs;
        user.verificationSentAt = now;
        user.otpAttempts = 0;

        const sendResult = await sendVerificationEmail({
          to: emailKey,
          name: user.name,
          otp,
          purpose,
        });
        if (sendResult.sent) {
          return { sent: true, channel: sendResult.channel || 'mailer' };
        }

        // Never leave an unsent OTP hash active if delivery failed
        user.verificationTokenHash = undefined;
        user.verificationExpiresAt = undefined;

        if (!sendResult.networkBlocked) {
          return {
            sent: false,
            channel: 'mailer',
            error: sendResult.error || 'Could not send OTP email.',
            statusCode: 503,
          };
        }
        smtpNetworkFailureError =
          sendResult.error || 'Unable to reach SMTP mail server from this host.';
      }

      const supabaseAuth = createEphemeralSupabaseAuthClient();
      if (!supabaseAuth) {
        return {
          sent: false,
          channel: smtpNetworkFailureError ? 'mailer' : 'none',
          error:
            smtpNetworkFailureError ||
            'OTP email service is not configured on this server. Add RESEND_API_KEY or Gmail SMTP credentials in Render environment variables.',
          statusCode: 503,
        };
      }

      const formatFallbackFailure = (err: { message?: string; status?: number }) => {
        const mapped = mapSupabaseEmailError(err);
        if (smtpNetworkFailureError && mapped.statusCode === 429) {
          return {
            sent: false as const,
            channel: 'supabase',
            error:
              'SMTP ports (465/587) are blocked or timed out on this host, and the Supabase fallback mailer hit its rate limit (max 2 emails/hour). Configure RESEND_API_KEY (HTTPS API) in Render or Continue with Google.',
            statusCode: 429,
          };
        }
        return {
          sent: false as const,
          channel: 'supabase',
          error: mapped.message,
          statusCode: mapped.statusCode,
        };
      };

      if (purpose === 'login' || purpose === 'reset') {
        const { error } = await supabaseAuth.auth.signInWithOtp({
          email: emailKey,
          options: { shouldCreateUser: false },
        });
        if (error) {
          return formatFallbackFailure(error);
        }
        user.verificationTokenHash = undefined;
        user.verificationExpiresAt = now + otpTtlMs;
        user.verificationSentAt = now;
        user.otpAttempts = 0;
        return { sent: true, channel: 'supabase' };
      }

      if (signupPassword) {
        const { data, error } = await supabaseAuth.auth.signUp({
          email: emailKey,
          password: signupPassword,
          options: {
            data: { name: user.name },
          },
        });
        if (error) {
          return formatFallbackFailure(error);
        }
        if (Array.isArray(data?.user?.identities) && data.user.identities.length === 0) {
          const { error: resendErr } = await supabaseAuth.auth.resend({
            type: 'signup',
            email: emailKey,
          });
          if (resendErr) {
            return formatFallbackFailure(resendErr);
          }
        }
        user.verificationTokenHash = undefined;
        user.verificationExpiresAt = now + otpTtlMs;
        user.verificationSentAt = now;
        user.otpAttempts = 0;
        return { sent: true, channel: 'supabase' };
      }

      const { error: resendError } = await supabaseAuth.auth.resend({
        type: 'signup',
        email: emailKey,
      });
      if (resendError) {
        return formatFallbackFailure(resendError);
      }
      user.verificationTokenHash = undefined;
      user.verificationExpiresAt = now + otpTtlMs;
      user.verificationSentAt = now;
      user.otpAttempts = 0;
      return { sent: true, channel: 'supabase' };
    } finally {
      inFlightOtpDispatches.delete(emailKey);
    }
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
      return res.status(404).json({ error: 'No captured verification OTP for that address' });
    }
    return res.json(captured);
  });

  // Email + Password Sign Up (enforces mandatory 6-digit OTP email verification)
  router.post('/signup', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many authentication attempts. Please wait a minute.' });
      }

      const name = sanitizeDisplayName(req.body?.name);
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!name || name.length < 2) {
        return res.status(400).json({ error: 'Please enter a valid display name (at least 2 characters).' });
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
            error: 'An account with this email already exists and is awaiting OTP verification. Enter your 6-digit OTP or click Resend Verification Email.',
            requiresVerification: true,
            verificationMethod: 'otp',
            email: existing.email,
          });
        }
        // If user previously registered via Google without a password, allow linking a password once OTP verified
        if (existing.provider === 'google' && !existing.passwordHash) {
          existing.pendingPasswordHash = hashPassword(password);
          const delivery = await dispatchOtpForUser(existing, 'verify');
          if (!delivery.sent) {
            return res.status(delivery.statusCode || 503).json({
              error: delivery.error || 'Could not send verification OTP. Please try again later.',
            });
          }
          await saveUserToStore(existing);
          return res.status(200).json({
            requiresVerification: true,
            verificationMethod: 'otp',
            email: existing.email,
            expiresInSeconds: Math.floor(getOtpTtlMs() / 1000),
            message: 'We sent a 6-digit OTP to your email. Verify it to enable email & password login.',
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
        otpAttempts: 0,
        createdAt: now,
        lastLoginAt: now,
      };

      const delivery = await dispatchOtpForUser(user, 'verify', password);
      if (!delivery.sent) {
        return res.status(delivery.statusCode || 503).json({
          error: delivery.error || 'Could not send verification OTP. Please try again later.',
        });
      }

      await saveUserToStore(user);

      return res.status(201).json({
        requiresVerification: true,
        verificationMethod: 'otp',
        email: user.email,
        expiresInSeconds: Math.floor(getOtpTtlMs() / 1000),
        message: 'Verification OTP sent! Enter the 6-digit code sent to your email before logging in.',
      });
    } catch (err) {
      console.error('[Auth] Signup error:', err);
      return res.status(500).json({ error: 'Could not create account. Please try again.' });
    }
  });

  // Request 6-digit Email OTP for manual passwordless/personal-mail login
  router.post('/request-login-otp', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many OTP requests. Please wait a minute.' });
      }

      const email = String(req.body?.email || '').trim().toLowerCase();
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }

      const user = await findUserByEmail(email);
      if (!user) {
        return res.status(404).json({
          error: 'No account found for this email address. Please Sign Up first.',
        });
      }

      const cooldownMs = process.env.MINGLEO_TEST_EMAIL_CAPTURE === '1' ? 0 : 30_000;
      if (cooldownMs > 0 && user.verificationSentAt && Date.now() - user.verificationSentAt < cooldownMs) {
        const waitSec = Math.ceil((cooldownMs - (Date.now() - user.verificationSentAt)) / 1000);
        return res.status(429).json({
          error: `Please wait ${waitSec}s before requesting another OTP code.`,
        });
      }

      const delivery = await dispatchOtpForUser(user, 'login');
      if (!delivery.sent) {
        return res.status(delivery.statusCode || 503).json({
          error: delivery.error || 'Could not send login OTP right now.',
        });
      }

      await saveUserToStore(user);

      return res.json({
        sent: true,
        verificationMethod: 'otp',
        email: user.email,
        expiresInSeconds: Math.floor(getOtpTtlMs() / 1000),
        message: 'Login OTP sent! Enter the 6-digit code sent to your email to sign in.',
      });
    } catch (err) {
      console.error('[Auth] Request login OTP error:', err);
      return res.status(500).json({ error: 'Could not send login OTP. Please try again.' });
    }
  });

  // Forgot Password: Request 6-digit OTP to reset password
  router.post('/forgot-password', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many password reset requests. Please wait a minute.' });
      }

      const email = String(req.body?.email || '').trim().toLowerCase();
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }

      const user = await findUserByEmail(email);
      if (!user) {
        return res.status(404).json({ error: 'No account found for this email address. Please Sign Up first.' });
      }

      const cooldownMs = process.env.MINGLEO_TEST_EMAIL_CAPTURE === '1' ? 0 : 30_000;
      if (cooldownMs > 0 && user.verificationSentAt && Date.now() - user.verificationSentAt < cooldownMs) {
        const waitSec = Math.ceil((cooldownMs - (Date.now() - user.verificationSentAt)) / 1000);
        return res.status(429).json({
          error: `Please wait ${waitSec}s before requesting another password reset OTP.`,
        });
      }

      const delivery = await dispatchOtpForUser(user, 'reset');
      if (!delivery.sent) {
        return res.status(delivery.statusCode || 503).json({
          error: delivery.error || 'Could not send password reset OTP right now.',
        });
      }

      await saveUserToStore(user);

      return res.json({
        sent: true,
        verificationMethod: 'otp',
        email: user.email,
        expiresInSeconds: Math.floor(getOtpTtlMs() / 1000),
        message: 'Password reset OTP sent! Enter the 6-digit code from your email and choose a new password.',
      });
    } catch (err) {
      console.error('[Auth] Forgot password error:', err);
      return res.status(500).json({ error: 'Could not process password reset request. Please try again.' });
    }
  });

  // Reset Password with verified 6-digit OTP
  router.post('/reset-password', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many password reset attempts. Please wait a minute.' });
      }

      const email = String(req.body?.email || '').trim().toLowerCase();
      const otpCode = String(req.body?.otp || '').trim().replace(/\s+/g, '');
      const newPassword = String(req.body?.newPassword || req.body?.password || '');

      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }
      if (!/^\d{6}$/.test(otpCode)) {
        return res.status(400).json({ error: 'Please enter the valid 6-digit numeric OTP code sent to your email.' });
      }
      if (newPassword.trim().length < 6 || newPassword.length > 128) {
        return res.status(400).json({ error: 'New password must be between 6 and 128 characters.' });
      }

      const user = await findUserByEmail(email);
      if (!user) {
        return res.status(400).json({ error: 'Invalid or expired OTP code. Please request a new reset OTP.' });
      }

      if ((user.otpAttempts || 0) >= MAX_OTP_ATTEMPTS) {
        user.verificationTokenHash = undefined;
        user.verificationExpiresAt = undefined;
        await saveUserToStore(user);
        return res.status(429).json({ error: 'Too many incorrect OTP attempts. Please request a new password reset OTP.' });
      }

      if (user.verificationTokenHash && user.verificationExpiresAt) {
        if (Date.now() > user.verificationExpiresAt) {
          user.verificationTokenHash = undefined;
          user.verificationExpiresAt = undefined;
          await saveUserToStore(user);
          return res.status(400).json({ error: 'OTP code has expired. Please request a new password reset code.' });
        }
        if (!constantTimeHexEqual(hashOtp(email, otpCode), user.verificationTokenHash)) {
          user.otpAttempts = (user.otpAttempts || 0) + 1;
          await saveUserToStore(user);
          return res.status(400).json({ error: 'Invalid OTP code. Please check the 6-digit code sent to your email.' });
        }
      } else {
        const supabaseAuth = createEphemeralSupabaseAuthClient();
        if (!supabaseAuth) {
          return res.status(400).json({ error: 'Password reset OTP expired or invalid. Please request a new code.' });
        }
        const verifyResult = await supabaseAuth.auth.verifyOtp({
          email,
          token: otpCode,
          type: 'email',
        });
        if (verifyResult.error || !verifyResult.data?.user?.email) {
          user.otpAttempts = (user.otpAttempts || 0) + 1;
          await saveUserToStore(user);
          return res.status(400).json({ error: 'Invalid or expired OTP code. Please request a new reset code.' });
        }
      }

      user.passwordHash = hashPassword(newPassword);
      user.pendingPasswordHash = undefined;
      user.emailVerified = true;
      user.verificationTokenHash = undefined;
      user.verificationExpiresAt = undefined;
      user.otpAttempts = 0;
      user.lastLoginAt = Date.now();
      await saveUserToStore(user);
      clearCapturedVerificationEmail(user.email);

      return res.json({
        reset: true,
        email: user.email,
        message: 'Password updated successfully! You can now sign in with your new password.',
      });
    } catch (err) {
      console.error('[Auth] Reset password error:', err);
      return res.status(500).json({ error: 'Could not reset password. Please try again.' });
    }
  });

  // Verify 6-digit OTP (used for both signup email verification and OTP login)
  async function handleVerifyOtpOrToken(payload: {
    otp?: string;
    token?: string;
    email?: string;
    purpose?: string;
    accessToken?: string;
    tokenHash?: string;
    type?: string;
  }): Promise<{ ok: boolean; status: number; body: Record<string, any> }> {
    const email = String(payload.email || '').trim().toLowerCase();
    const explicitOtp = String(payload.otp || '').trim().replace(/\s+/g, '');
    const rawLinkToken = String(payload.token || '').trim();
    const otpCode = explicitOtp || rawLinkToken;
    const purpose = payload.purpose === 'login' ? 'login' : 'verify';
    const accessToken = String(payload.accessToken || '').trim();
    const tokenHash = String(payload.tokenHash || '').trim();
    const otpType = payload.type === 'email' ? 'email' : 'signup';

    if (email && otpCode) {
      if (!explicitOtp && rawLinkToken && !/^\d{6}$/.test(rawLinkToken)) {
        return {
          ok: false,
          status: 400,
          body: {
            error:
              'This verification link has expired or been replaced by 6-digit OTP verification. Click "Resend Verification Email" for a fresh 6-digit code.',
          },
        };
      }
      if (!/^\d{6}$/.test(otpCode)) {
        return {
          ok: false,
          status: 400,
          body: { error: 'Please enter the valid 6-digit numeric OTP code sent to your email.' },
        };
      }

      const user = await findUserByEmail(email);
      if (!user) {
        return {
          ok: false,
          status: 400,
          body: { error: 'Invalid or expired OTP code. Please request a new code.' },
        };
      }

      if ((user.otpAttempts || 0) >= MAX_OTP_ATTEMPTS) {
        user.verificationTokenHash = undefined;
        user.verificationExpiresAt = undefined;
        await saveUserToStore(user);
        return {
          ok: false,
          status: 429,
          body: { error: 'Too many incorrect OTP attempts. Please request a new verification OTP.' },
        };
      }

      if (user.verificationTokenHash && user.verificationExpiresAt) {
        if (Date.now() > user.verificationExpiresAt) {
          user.verificationTokenHash = undefined;
          user.verificationExpiresAt = undefined;
          await saveUserToStore(user);
          return {
            ok: false,
            status: 400,
            body: { error: 'OTP code has expired. Please click Resend Verification Email for a new code.' },
          };
        }

        const expectedHash = user.verificationTokenHash;
        const submittedHash = hashOtp(email, otpCode);
        if (!constantTimeHexEqual(submittedHash, expectedHash)) {
          user.otpAttempts = (user.otpAttempts || 0) + 1;
          await saveUserToStore(user);
          return {
            ok: false,
            status: 400,
            body: { error: 'Invalid OTP code. Please check the 6-digit code sent to your email.' },
          };
        }
      } else {
        // Fallback: verify 6-digit OTP against Supabase Auth when default mailer sent a Supabase OTP
        const supabaseAuth = createEphemeralSupabaseAuthClient();
        if (!supabaseAuth) {
          return {
            ok: false,
            status: 400,
            body: { error: 'OTP session expired or invalid. Please request a new OTP code.' },
          };
        }
        const firstType = purpose === 'login' ? 'email' : 'signup';
        let verifyResult = await supabaseAuth.auth.verifyOtp({
          email,
          token: otpCode,
          type: firstType,
        });
        if (verifyResult.error && firstType === 'signup') {
          verifyResult = await supabaseAuth.auth.verifyOtp({
            email,
            token: otpCode,
            type: 'email',
          });
        }
        if (verifyResult.error || !verifyResult.data?.user?.email) {
          user.otpAttempts = (user.otpAttempts || 0) + 1;
          await saveUserToStore(user);
          return {
            ok: false,
            status: 400,
            body: { error: 'Invalid or expired OTP code. Please check your inbox or resend the OTP.' },
          };
        }
      }

      user.emailVerified = true;
      if (user.pendingPasswordHash) {
        user.passwordHash = user.pendingPasswordHash;
        user.pendingPasswordHash = undefined;
      }
      user.verificationTokenHash = undefined;
      user.verificationExpiresAt = undefined;
      user.otpAttempts = 0;
      user.lastLoginAt = Date.now();
      await saveUserToStore(user);
      clearCapturedVerificationEmail(user.email);

      if (purpose === 'login') {
        return {
          ok: true,
          status: 200,
          body: {
            verified: true,
            token: signSessionToken(user),
            user: sanitizeUser(user),
            message: 'OTP verified! Signing you in...',
          },
        };
      }

      return {
        ok: true,
        status: 200,
        body: {
          verified: true,
          email: user.email,
          token: signSessionToken(user),
          user: sanitizeUser(user),
          message: 'Email verified successfully! Signing you in...',
        },
      };
    }

    // Legacy / Supabase email link token fallback
    const supabaseAuth = createEphemeralSupabaseAuthClient();
    if (supabaseAuth && (accessToken || tokenHash)) {
      let verifiedSupaEmail = '';
      if (accessToken) {
        const { data, error } = await supabaseAuth.auth.getUser(accessToken);
        if (error || !data?.user?.email || !data.user.email_confirmed_at) {
          return {
            ok: false,
            status: 400,
            body: { error: 'Invalid or expired verification session. Please request a new OTP.' },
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
      if (user.pendingPasswordHash) {
        user.passwordHash = user.pendingPasswordHash;
        user.pendingPasswordHash = undefined;
      }
      user.verificationTokenHash = undefined;
      user.verificationExpiresAt = undefined;
      user.otpAttempts = 0;
      await saveUserToStore(user);

      return {
        ok: true,
        status: 200,
        body: {
          verified: true,
          email: user.email,
          token: signSessionToken(user),
          user: sanitizeUser(user),
          message: 'Email verified successfully! Signing you in...',
        },
      };
    }

    return {
      ok: false,
      status: 400,
      body: { error: 'Please enter your email address and 6-digit OTP code.' },
    };
  }

  router.post('/verify-otp', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many verification attempts. Please wait a minute.' });
      }
      const result = await handleVerifyOtpOrToken({
        otp: req.body?.otp,
        token: req.body?.token,
        email: req.body?.email,
        purpose: req.body?.purpose,
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      console.error('[Auth] Verify OTP error:', err);
      return res.status(500).json({ error: 'Could not verify OTP right now. Please try again.' });
    }
  });

  router.post('/verify-email', async (req: Request, res: Response) => {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many verification attempts. Please wait a minute.' });
      }
      const result = await handleVerifyOtpOrToken({
        otp: req.body?.otp,
        token: req.body?.token,
        email: req.body?.email,
        purpose: req.body?.purpose,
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
      const result = await handleVerifyOtpOrToken({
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

  // Resend Verification OTP (supports /resend-verification and /resend-otp)
  async function handleResendVerification(req: Request, res: Response) {
    try {
      const clientIp = req.ip || 'unknown';
      if (!checkAuthRateLimit(clientIp)) {
        return res.status(429).json({ error: 'Too many verification attempts. Please wait a minute.' });
      }

      const email = String(req.body?.email || '').trim().toLowerCase();
      const purpose: OtpEmailPurpose =
        req.body?.purpose === 'login' ? 'login' : req.body?.purpose === 'reset' ? 'reset' : 'verify';
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address.' });
      }

      const user = await findUserByEmail(email);
      if (!user) {
        return res.status(404).json({ error: 'No account found with this email address. Please sign up first.' });
      }

      if (user.emailVerified && purpose === 'verify' && !user.pendingPasswordHash) {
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
          error: `Please wait ${waitSec}s before requesting another verification OTP.`,
        });
      }

      const delivery = await dispatchOtpForUser(user, purpose);
      if (!delivery.sent) {
        return res.status(delivery.statusCode || 503).json({
          error: delivery.error || 'Could not resend verification OTP right now.',
        });
      }

      await saveUserToStore(user);

      return res.json({
        sent: true,
        verificationMethod: 'otp',
        email: user.email,
        expiresInSeconds: Math.floor(getOtpTtlMs() / 1000),
        message: 'Verification OTP resent! Check your email for the 6-digit code.',
      });
    } catch (err) {
      console.error('[Auth] Resend verification error:', err);
      return res.status(500).json({ error: 'Could not resend verification OTP. Please try again.' });
    }
  }

  router.post('/resend-verification', handleResendVerification);
  router.post('/resend-otp', handleResendVerification);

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
      if (!user) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      if (!user.passwordHash) {
        return res.status(400).json({
          error: 'This account uses Google Sign-In or Email OTP. Click "Sign in with Email OTP" or Continue with Google.',
          otpEligible: true,
          email: user.email,
        });
      }

      if (!verifyPassword(password, user.passwordHash)) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      if (!user.emailVerified && !user.verificationTokenHash) {
        // Check if Supabase Auth confirmed this user externally via fallback flow
        const supabaseAuth = createEphemeralSupabaseAuthClient();
        if (supabaseAuth) {
          const { data } = await supabaseAuth.auth.signInWithPassword({ email, password });
          if (data?.user?.email_confirmed_at) {
            user.emailVerified = true;
          }
        }
      }

      if (!user.emailVerified) {
        return res.status(403).json({
          error: UNVERIFIED_LOGIN_MESSAGE,
          requiresVerification: true,
          verificationMethod: 'otp',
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
      const testTokenInfoUrl =
        process.env.MINGLEO_TEST_EMAIL_CAPTURE === '1'
          ? (process.env.GOOGLE_TEST_TOKENINFO_URL || '').trim()
          : '';
      const tokenInfoBase =
        testTokenInfoUrl && /^http:\/\/127\.0\.0\.1:\d+\//.test(testTokenInfoUrl)
          ? testTokenInfoUrl
          : 'https://oauth2.googleapis.com/tokeninfo';
      const separator = tokenInfoBase.includes('?') ? '&' : '?';
      const verifyRes = await fetch(
        `${tokenInfoBase}${separator}id_token=${encodeURIComponent(credential)}`,
        { signal: AbortSignal.timeout(10_000) }
      );
      if (!verifyRes.ok) {
        return res.status(401).json({ error: 'Invalid or expired Google Sign-In token.' });
      }

      const info: any = await verifyRes.json();
      const expectedClientId = (process.env.GOOGLE_CLIENT_ID || process.env.Client_ID || '').trim();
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
      const googleName =
        sanitizeDisplayName(info.name) ||
        sanitizeDisplayName(existing?.name) ||
        sanitizeDisplayName(email.split('@')[0]) ||
        'Mingleo User';
      const wasAlreadyVerified = existing?.emailVerified === true;

      // Never allow Google Sign-In to implicitly validate an unverified pre-hijacked password
      const user: AuthUser = existing
        ? {
            ...existing,
            name: googleName,
            avatar: info.picture || existing.avatar,
            provider: wasAlreadyVerified ? existing.provider : 'google',
            passwordHash: wasAlreadyVerified ? existing.passwordHash : undefined,
            pendingPasswordHash: undefined,
            verificationTokenHash: undefined,
            verificationExpiresAt: undefined,
            otpAttempts: 0,
            emailVerified: true,
            lastLoginAt: now,
          }
        : {
            id: `usr_${crypto.randomBytes(8).toString('hex')}`,
            name: googleName,
            email,
            avatar: info.picture,
            provider: 'google',
            emailVerified: true,
            otpAttempts: 0,
            createdAt: now,
            lastLoginAt: now,
          };
      await saveUserToStore(user);

      return res.json({
        token: signSessionToken(user),
        user: sanitizeUser(user),
      });
    } catch (err: any) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return res.status(504).json({ error: 'Google verification timed out. Please try again.' });
      }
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
