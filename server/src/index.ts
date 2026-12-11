import express, { Request, Response } from 'express';
import http from 'http';
import { Server } from 'socket.io';
import cors from 'cors';
import dotenv from 'dotenv';
import { Matchmaker } from './matchmaker';
import { setupSignaling } from './signaling';
import { createAuthRouter } from './auth';
import { store } from './store';
import { analyzeTextContent } from './moderation';
import { SUPPORTED_LANGUAGES } from './types';

dotenv.config();

const app = express();
const server = http.createServer(app);

// CORS configuration for local dev and production domains
const allowedOrigins = [
  'http://localhost:5173',
  'http://localhost:3000',
  'http://127.0.0.1:5173',
  process.env.CLIENT_ORIGIN || '*'
];

app.use(cors({
  origin: (origin, callback) => {
    // Allow any origin in dev or when origin is undefined (mobile apps, curl, etc.)
    callback(null, true);
  },
  credentials: true
}));

app.use(express.json());
app.use('/api/auth', createAuthRouter());

// Initialize Socket.io with robust timeouts and WebRTC signaling capabilities
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  },
  pingTimeout: 20000,
  pingInterval: 10000,
  transports: ['websocket', 'polling']
});

// Initialize Strict Language Matchmaker
const matchmaker = new Matchmaker(io);

// Setup Socket signaling and real-time moderation
setupSignaling(io, matchmaker);

// Health check endpoint
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    appName: 'VibeConnect',
    timestamp: new Date().toISOString(),
    uptime: process.uptime()
  });
});

// WebRTC ICE / TURN servers configuration endpoint
app.get('/api/ice-servers', async (_req: Request, res: Response) => {
  const defaultStunServers: any[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' },
    { urls: 'stun:stun3.l.google.com:19302' },
    { urls: 'stun:stun4.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    { urls: 'stun:global.stun.twilio.com:3478' }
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
  const { text } = req.body;
  const analysis = analyzeTextContent(text || '');
  res.json({ input: text, analysis });
});

// Reports overview endpoint (admin / auditing)
app.get('/api/reports', (_req: Request, res: Response) => {
  res.json({ reports: store.getReports() });
});

const PORT = process.env.PORT || 5001;

server.listen(Number(PORT), '0.0.0.0', () => {
  console.log(`=========================================`);
  console.log(`🚀 VibeConnect Server running on port ${PORT}`);
  console.log(`📡 WebRTC Signaling & Strict Language Matchmaker active`);
  console.log(`🛡️  Multilingual Moderation Engine initialized`);
  console.log(`=========================================`);
});
