import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import { store } from './store';

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  avatar?: string;
  provider: 'email' | 'google';
  passwordHash?: string;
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

function signSessionToken(user: AuthUser): string {
  const payload = Buffer.from(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      name: user.name,
      provider: user.provider,
      exp: Date.now() + 7 * 24 * 60 * 60 * 1000,
    })
  ).toString('base64url');
  const signature = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifySessionToken(token: string): { sub: string; email: string; name: string; exp: number } | null {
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
    return parsed;
  } catch {
    return null;
  }
}

function sanitizeUser(user: AuthUser) {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    avatar: user.avatar,
    provider: user.provider,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

function mapDbRowToUser(row: any): AuthUser {
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email).toLowerCase(),
    avatar: row.avatar || undefined,
    provider: row.provider === 'google' ? 'google' : 'email',
    passwordHash: row.password_hash || undefined,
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
          .select('id, name, email, avatar, provider, created_at, last_login_at')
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

  // Email + Password Sign Up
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
        return res.status(409).json({ error: 'An account with this email already exists. Please log in instead.' });
      }

      const now = Date.now();
      const user: AuthUser = {
        id: `usr_${crypto.randomBytes(8).toString('hex')}`,
        name: name.slice(0, 32),
        email,
        provider: 'email',
        passwordHash: hashPassword(password),
        createdAt: now,
        lastLoginAt: now,
      };
      await saveUserToStore(user);

      return res.status(201).json({
        token: signSessionToken(user),
        user: sanitizeUser(user),
      });
    } catch (err) {
      console.error('[Auth] Signup error:', err);
      return res.status(500).json({ error: 'Could not create account. Please try again.' });
    }
  });

  // Email + Password Login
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
            lastLoginAt: now,
          }
        : {
            id: `usr_${crypto.randomBytes(8).toString('hex')}`,
            name: String(info.name || email.split('@')[0]).slice(0, 32),
            email,
            avatar: info.picture,
            provider: 'google',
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

  // Validate existing session token
  router.get('/me', async (req: Request, res: Response) => {
    const authHeader = String(req.headers.authorization || '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const decoded = verifySessionToken(token);
    if (!decoded) {
      return res.status(401).json({ error: 'Session expired or invalid.' });
    }
    const user = await findUserByEmail(decoded.email);
    if (!user) {
      return res.json({
        user: {
          id: decoded.sub,
          name: decoded.name,
          email: decoded.email,
          provider: 'email',
        },
      });
    }
    return res.json({ user: sanitizeUser(user) });
  });

  return router;
}
