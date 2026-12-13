import express, { Request, Response } from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { Server } from 'socket.io';
import cors from 'cors';
import dotenv from 'dotenv';
import { Matchmaker } from './matchmaker';
import { setupSignaling } from './signaling';
import { createAuthRouter, UNVERIFIED_LOGIN_MESSAGE, verifyVerifiedSession } from './auth';
import { store } from './store';
import { analyzeTextContent } from './moderation';
import { SUPPORTED_LANGUAGES } from './types';

dotenv.config();

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

// Strict CORS configuration for local dev, LAN mobile tests, and production RandomVibz origins
const PUBLIC_APP_URL = (process.env.CLIENT_APP_URL || 'https://randomvibz.netlify.app').trim().replace(/\/+$/, '');
const envOrigins = (process.env.CLIENT_ORIGIN || '')
  .split(',')
  .map(o => o.trim().replace(/\/+$/, ''))
  .filter(o => o && o !== '*');

const exactAllowedOrigins = new Set<string>([
  PUBLIC_APP_URL,
  'https://randomvibz.com',
  'https://www.randomvibz.com',
  'https://randomvibz.fly.dev',
  'https://randomvibz.netlify.app',
  'https://randomvibz.netlify.com',
  'https://mingleo.netlify.app',
  'https://mingleo.netlify.com',
  ...envOrigins,
]);

export function isAllowedOrigin(origin?: string): boolean {
  if (!origin) return true;
  const normalized = origin.trim().replace(/\/+$/, '');
  if (exactAllowedOrigins.has(normalized)) return true;
  if (/^https:\/\/[a-z0-9-]+--(?:randomvibz|mingleo)\.netlify\.(app|com)$/i.test(normalized)) return true;
  if (/^https:\/\/[a-z0-9-]+\.fly\.dev$/i.test(normalized)) return true;
  if (/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)?\.run\.app$/i.test(normalized)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(normalized)) return true;
  if (/^https?:\/\/(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})(:\d+)?$/i.test(normalized)) {
    return true;
  }
  return false;
}

app.use(cors({
  origin: (origin, callback) => {
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true
}));

app.use(express.json({ limit: '64kb' }));
app.use('/api/auth', createAuthRouter());

// Initialize Socket.io with strict CORS, robust timeouts and WebRTC signaling capabilities
const io = new Server(server, {
  cors: {
    origin: (origin, callback) => {
      if (isAllowedOrigin(origin)) {
        return callback(null, true);
      }
      return callback(new Error('Origin not allowed by CORS policy'), false);
    },
    methods: ['GET', 'POST'],
    credentials: true,
  },
  pingTimeout: 20000,
  pingInterval: 10000,
  transports: ['websocket', 'polling']
});

// Enforce authenticated & email-verified sessions for Socket.IO signaling and chat
io.use(async (socket, next) => {
  try {
    const authToken =
      typeof socket.handshake.auth?.token === 'string'
        ? socket.handshake.auth.token
        : '';
    const headerAuth = String(socket.handshake.headers?.authorization || '');
    const bearerToken = headerAuth.startsWith('Bearer ') ? headerAuth.slice(7).trim() : '';
    const token = (authToken || bearerToken).trim();

    if (!token) {
      return next(new Error(UNVERIFIED_LOGIN_MESSAGE));
    }

    const user = await verifyVerifiedSession(token);
    if (!user) {
      return next(new Error(UNVERIFIED_LOGIN_MESSAGE));
    }

    socket.data.authUser = {
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: true,
    };
    return next();
  } catch {
    return next(new Error('Authentication failed.'));
  }
});

// Initialize Strict Language Matchmaker
const matchmaker = new Matchmaker(io);

// Setup Socket signaling and real-time moderation
setupSignaling(io, matchmaker);

const clientDistDir = path.resolve(__dirname, '../../client/dist');
const clientIndexHtml = path.join(clientDistDir, 'index.html');
const shouldServeClient = process.env.SERVE_CLIENT === 'true' && fs.existsSync(clientIndexHtml);

if (shouldServeClient) {
  app.use(express.static(clientDistDir));
} else {
  // Root route returns HTTP 200 (for Render health checks) and directs browser visitors to RandomVibz
  app.get('/', (_req: Request, res: Response) => {
    res.status(200).send(
      `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=${PUBLIC_APP_URL}"><title>RandomVibz</title></head><body style="font-family:sans-serif;background:#070b14;color:#e2e8f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0"><div style="text-align:center"><p>Redirecting to <a href="${PUBLIC_APP_URL}" style="color:#22d3ee">${PUBLIC_APP_URL}</a>...</p></div><script>window.location.replace(${JSON.stringify(PUBLIC_APP_URL)});</script></body></html>`
    );
  });
}

// Health check endpoint
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    appName: 'RandomVibz',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

// WebRTC ICE / TURN servers configuration endpoint
app.get('/api/ice-servers', async (_req: Request, res: Response) => {
  const defaultStunServers: any[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  try {
    // 1. Optional Cloudflare Realtime TURN (1,000 GB/month free)
    const cfKeyId = (process.env.CLOUDFLARE_TURN_KEY_ID || process.env.TURN_KEY_ID || '').trim();
    const cfApiToken = (process.env.CLOUDFLARE_TURN_API_TOKEN || process.env.TURN_KEY_API_TOKEN || '').trim();
    if (cfKeyId && cfApiToken) {
      const cfUrl = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(cfKeyId)}/credentials/generate-ice-servers`;
      const cfRes = await fetch(cfUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfApiToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ ttl: 86400 })
      });
      if (cfRes.ok) {
        const cfData: any = await cfRes.json();
        const cfServers = Array.isArray(cfData?.iceServers)
          ? cfData.iceServers
          : (cfData?.iceServers ? [cfData.iceServers] : []);
        if (cfServers.length > 0) {
          return res.json({ iceServers: [...cfServers, ...defaultStunServers], turnActive: true, provider: 'cloudflare' });
        }
      } else {
        console.warn(`[ICE] Cloudflare TURN API responded with HTTP ${cfRes.status}`);
      }
    }

    // 2. Optional Metered.ca / OpenRelay dynamic TURN credentials via API key
    const rawDomain = (process.env.METERED_DOMAIN || process.env.METERED_APP_NAME || '').trim();
    const meteredApiKey = (process.env.METERED_API_KEY || '').trim();
    if (rawDomain && meteredApiKey) {
      let cleanDomain = rawDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      if (!cleanDomain.includes('.')) {
        cleanDomain = `${cleanDomain}.metered.live`;
      }
      const url = `https://${cleanDomain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredApiKey)}`;
      const response = await fetch(url);
      if (response.ok) {
        const dynamicServers = await response.json();
        if (Array.isArray(dynamicServers) && dynamicServers.length > 0) {
          return res.json({ iceServers: [...dynamicServers, ...defaultStunServers], turnActive: true });
        }
      } else {
        console.warn(`[ICE] Metered API responded with HTTP ${response.status} for domain ${cleanDomain}`);
      }
    }

    // 2. Optional static TURN credentials via Render environment variables
    const turnUrls = (process.env.TURN_URLS || process.env.TURN_URL || '').trim();
    const turnUsername = (process.env.TURN_USERNAME || '').trim();
    const turnCredential = (process.env.TURN_CREDENTIAL || '').trim();
    if (turnUrls && turnUsername && turnCredential) {
      const parsedUrls = turnUrls.split(',').map(u => u.trim()).filter(Boolean);
      return res.json({
        iceServers: [
          {
            urls: parsedUrls,
            username: turnUsername,
            credential: turnCredential
          },
          ...defaultStunServers
        ],
        turnActive: true
      });
    }
  } catch (err) {
    console.warn('[ICE] Failed to load dynamic TURN servers, falling back to STUN:', err);
  }

  return res.json({ iceServers: defaultStunServers, turnActive: false });
});

// Real-time matchmaking statistics
app.get('/api/stats', (_req: Request, res: Response) => {
  const baseStats = store.getStats();
  res.json({
    stats: {
      ...baseStats,
      totalOnline: io.sockets.sockets.size,
      activeChatting: baseStats.activeRoomsCount * 2,
      inQueue: matchmaker.getTotalQueueCount()
    },
    queueBreakdown: matchmaker.getQueueStats()
  });
});

// Supported languages list
app.get('/api/languages', (_req: Request, res: Response) => {
  res.json({ languages: SUPPORTED_LANGUAGES });
});

// Moderation test API for testing toxic filters
app.post('/api/moderation/test', (req: Request, res: Response) => {
  const raw = typeof req.body?.text === 'string' ? req.body.text.slice(0, 2000) : '';
  const analysis = analyzeTextContent(raw);
  res.json({ input: raw, analysis });
});

// Reports overview endpoint (protected by ADMIN_KEY env var)
app.get('/api/reports', (req: Request, res: Response) => {
  const adminKey = (process.env.ADMIN_KEY || '').trim();
  const providedKey = String(req.headers['x-admin-key'] || '').trim();
  if (!adminKey || providedKey !== adminKey) {
    return res.status(403).json({ error: 'Forbidden: valid admin key required.' });
  }
  res.json({ reports: store.getReports() });
});

if (shouldServeClient) {
  app.get(/^\/(?!api(?:\/|$)|socket\.io(?:\/|$)).*/, (_req: Request, res: Response) => {
    res.sendFile(clientIndexHtml);
  });
}

const PORT = process.env.PORT || 5001;

server.listen(Number(PORT), '0.0.0.0', () => {
  console.log(`=========================================`);
  console.log(`🚀 RandomVibz Server running on port ${PORT}`);
  console.log(`📡 WebRTC Signaling & Strict Language Matchmaker active`);
  console.log(`🛡️  Multilingual Moderation Engine initialized`);
  console.log(`=========================================`);
});
