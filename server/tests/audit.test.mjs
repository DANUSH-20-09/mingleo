import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(__dirname, '..');
const repoDir = path.resolve(serverDir, '..');
const require = createRequire(import.meta.url);

const { analyzeTextContent } = require(path.join(serverDir, 'dist/moderation.js'));
const { AppStore } = require(path.join(serverDir, 'dist/store.js'));
const { io } = require(path.join(repoDir, 'client/node_modules/socket.io-client'));

const TEST_PORT = 5099;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const ADMIN_KEY = 'audit_test_admin_key_123';

async function waitForServer(url, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Test server failed to start within timeout');
}

describe('1. Unit Tests — Moderation Engine & AppStore', () => {
  test('allows clean English/Unicode chat without false positives', () => {
    const cleanInputs = [
      'Hello! How is your day going?',
      'Please do not blunder during the match',
      'I am from Scunthorpe',
      'నమస్కారం ఎలా ఉన్నారు?',
    ];
    for (const msg of cleanInputs) {
      const res = analyzeTextContent(msg);
      assert.equal(res.isHarmful, false, `Expected clean message not to flag: ${msg}`);
    }
  });

  test('detects multilingual profanity, spaced obfuscation, and violent threats', () => {
    assert.equal(analyzeTextContent('f u c k you').isHarmful, true);
    assert.equal(analyzeTextContent('lanja').isHarmful, true);
    assert.equal(analyzeTextContent('chutiya').isHarmful, true);
    const threat = analyzeTextContent('I will kill yourself right now');
    assert.equal(threat.isHarmful, true);
    assert.equal(threat.severity, 'critical');
  });

  test('AppStore manages sessions, rooms, blocks, and strike escalation cleanly', () => {
    const testStore = new AppStore();
    testStore.getOrCreateSession('sockA', 'guestA', 'Alice', 'telugu');
    testStore.getOrCreateSession('sockB', 'guestB', 'Bob', 'telugu');

    const room = testStore.createRoom('sockA', 'sockB', 'telugu');
    assert.ok(room.roomId.startsWith('room_'));
    assert.equal(testStore.getSession('sockA')?.partnerSocketId, 'sockB');

    testStore.blockUser('sockA', 'sockB');
    assert.equal(testStore.isBlocked('sockA', 'sockB'), true);

    assert.equal(testStore.incrementStrike('sockA').isBanned, false); // strike 1
    assert.equal(testStore.incrementStrike('sockA').isBanned, true);  // strike 2 cooldown

    testStore.removeRoom(room.roomId);
    assert.equal(testStore.getRoom(room.roomId), undefined);
  });
});

describe('2. HTTP API, Auth, Security & Performance Integration Tests', () => {
  let serverProc;

  before(async () => {
    serverProc = spawn('node', ['dist/index.js'], {
      cwd: serverDir,
      env: { ...process.env, PORT: String(TEST_PORT), ADMIN_KEY, MINGLEO_TEST_EMAIL_CAPTURE: '1' },
      stdio: 'ignore',
    });
    await waitForServer(BASE_URL);
  });

  after(() => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
  });

  test('GET / returns HTTP 200 redirect HTML pointing to https://mingleo.netlify.app', async () => {
    const res = await fetch(`${BASE_URL}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('https://mingleo.netlify.app'));
  });

  test('GET /api/health & /api/ice-servers respond under 100ms with 2 STUN servers', async () => {
    const t0 = performance.now();
    const healthRes = await fetch(`${BASE_URL}/api/health`);
    const dt = performance.now() - t0;
    assert.equal(healthRes.status, 200);
    assert.ok(dt < 100, `Health endpoint took ${dt.toFixed(1)}ms`);

    const iceRes = await fetch(`${BASE_URL}/api/ice-servers`);
    assert.equal(iceRes.status, 200);
    const iceJson = await iceRes.json();
    assert.equal(iceJson.iceServers.length, 2);
  });

  test('Security: GET /api/reports requires valid admin key', async () => {
    const unauth = await fetch(`${BASE_URL}/api/reports`);
    assert.equal(unauth.status, 403);

    const wrong = await fetch(`${BASE_URL}/api/reports`, { headers: { 'x-admin-key': 'wrong' } });
    assert.equal(wrong.status, 403);

    const valid = await fetch(`${BASE_URL}/api/reports`, { headers: { 'x-admin-key': ADMIN_KEY } });
    assert.equal(valid.status, 200);
  });

  async function signupVerifyAndLogin(name, email, password) {
    const signupRes = await fetch(`${BASE_URL}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, email, password }),
    });
    assert.equal(signupRes.status, 201);
    const captureRes = await fetch(`${BASE_URL}/api/auth/_test-last-verification?email=${encodeURIComponent(email)}`);
    assert.equal(captureRes.status, 200);
    const { otp } = await captureRes.json();
    assert.match(otp, /^\d{6}$/);
    const verifyRes = await fetch(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, otp, purpose: 'verify' }),
    });
    assert.equal(verifyRes.status, 200);
    const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(loginRes.status, 200);
    return loginRes.json();
  }

  test('Auth signup, 6-digit OTP verification, resend, blocked unverified login, OTP login, and /me verification', async () => {
    const badSpaces = await fetch(`${BASE_URL}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '   ', email: 'test@mingleo.dev', password: 'password123' }),
    });
    assert.equal(badSpaces.status, 400);

    const signupRes = await fetch(`${BASE_URL}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Tester', email: 'tester@mingleo.dev', password: 'Password123!' }),
    });
    assert.equal(signupRes.status, 201);
    const signupJson = await signupRes.json();
    assert.equal(signupJson.requiresVerification, true);
    assert.equal(signupJson.verificationMethod, 'otp');
    assert.equal(signupJson.token, undefined);

    const dupRes = await fetch(`${BASE_URL}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Tester', email: 'tester@mingleo.dev', password: 'Password123!' }),
    });
    assert.equal(dupRes.status, 409);

    const wrongPass = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', password: 'wrong' }),
    });
    assert.equal(wrongPass.status, 401);

    // Unverified login MUST be blocked with exact message
    const unverifiedLogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', password: 'Password123!' }),
    });
    assert.equal(unverifiedLogin.status, 403);
    const unverifiedJson = await unverifiedLogin.json();
    assert.equal(unverifiedJson.error, 'Please verify your email before logging in.');
    assert.equal(unverifiedJson.requiresVerification, true);

    // Inspect first OTP and test wrong OTP rejection
    const capture1 = await fetch(`${BASE_URL}/api/auth/_test-last-verification?email=${encodeURIComponent('tester@mingleo.dev')}`);
    const firstMail = await capture1.json();
    assert.match(firstMail.otp, /^\d{6}$/);

    const wrongOtpCode = firstMail.otp === '000000' ? '111111' : '000000';
    const wrongOtpRes = await fetch(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', otp: wrongOtpCode, purpose: 'verify' }),
    });
    assert.equal(wrongOtpRes.status, 400);

    // Resend verification OTP
    const resendRes = await fetch(`${BASE_URL}/api/auth/resend-verification`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev' }),
    });
    assert.equal(resendRes.status, 200);

    const capture2 = await fetch(`${BASE_URL}/api/auth/_test-last-verification?email=${encodeURIComponent('tester@mingleo.dev')}`);
    const secondMail = await capture2.json();
    assert.match(secondMail.otp, /^\d{6}$/);

    // Verify with latest 6-digit OTP succeeds
    const verifyRes = await fetch(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', otp: secondMail.otp, purpose: 'verify' }),
    });
    assert.equal(verifyRes.status, 200);

    // Password login now succeeds
    const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', password: 'Password123!' }),
    });
    assert.equal(loginRes.status, 200);
    const { token, user } = await loginRes.json();
    assert.equal(user.name, 'Tester');
    assert.equal(user.emailVerified, true);
    assert.ok(token);

    // Email OTP passwordless login also succeeds
    const reqOtpRes = await fetch(`${BASE_URL}/api/auth/request-login-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev' }),
    });
    assert.equal(reqOtpRes.status, 200);
    const capture3 = await fetch(`${BASE_URL}/api/auth/_test-last-verification?email=${encodeURIComponent('tester@mingleo.dev')}`);
    const loginOtpMail = await capture3.json();
    const verifyLoginOtpRes = await fetch(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', otp: loginOtpMail.otp, purpose: 'login' }),
    });
    assert.equal(verifyLoginOtpRes.status, 200);
    const otpLoginJson = await verifyLoginOtpRes.json();
    assert.ok(otpLoginJson.token);
    assert.equal(otpLoginJson.user.emailVerified, true);

    const meRes = await fetch(`${BASE_URL}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(meRes.status, 200);
    const meJson = await meRes.json();
    assert.equal(meJson.user.email, 'tester@mingleo.dev');
    assert.equal(meJson.user.emailVerified, true);

    const badMe = await fetch(`${BASE_URL}/api/auth/me`, {
      headers: { Authorization: 'Bearer invalid.token.sig' },
    });
    assert.equal(badMe.status, 401);

    const statusRes = await fetch(`${BASE_URL}/api/auth/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.persistence, 'memory');

    const unauthUsers = await fetch(`${BASE_URL}/api/auth/users`);
    assert.equal(unauthUsers.status, 403);

    const adminUsers = await fetch(`${BASE_URL}/api/auth/users`, {
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    assert.equal(adminUsers.status, 200);
    const usersJson = await adminUsers.json();
    assert.equal(usersJson.count, 1);
    assert.equal(usersJson.users[0].email, 'tester@mingleo.dev');
    assert.equal(usersJson.users[0].emailVerified, true);
    assert.equal(usersJson.users[0].passwordHash, undefined);
  });

  test('Socket.IO rejects unauthenticated connections and supports verified strict matching, relay & skip', async () => {
    const unauthSock = io(BASE_URL, { transports: ['websocket'], reconnection: false });
    const unauthErr = await new Promise(resolve => {
      unauthSock.on('connect_error', err => resolve(err));
      unauthSock.on('connect', () => resolve(null));
    });
    unauthSock.disconnect();
    assert.ok(unauthErr, 'Unauthenticated socket must be rejected');

    const [uA, uB, uC] = await Promise.all([
      signupVerifyAndLogin('Alice', 'alice@mingleo.dev', 'Password123!'),
      signupVerifyAndLogin('Bob', 'bob@mingleo.dev', 'Password123!'),
      signupVerifyAndLogin('Charlie', 'charlie@mingleo.dev', 'Password123!'),
    ]);

    const sockA = io(BASE_URL, { auth: { token: uA.token }, transports: ['websocket'] });
    const sockB = io(BASE_URL, { auth: { token: uB.token }, transports: ['websocket'] });
    const sockC = io(BASE_URL, { auth: { token: uC.token }, transports: ['websocket'] });

    await Promise.all([
      new Promise(r => sockA.on('connect', r)),
      new Promise(r => sockB.on('connect', r)),
      new Promise(r => sockC.on('connect', r)),
    ]);

    try {
      let matchedB = false;
      sockB.on('matched', () => { matchedB = true; });

      // Client A (telugu) and Client B (hindi) must NEVER cross-match
      sockA.emit('join_queue', { guestId: 'gA', username: 'A', language: 'telugu' });
      sockB.emit('join_queue', { guestId: 'gB', username: 'B', language: 'hindi' });
      await new Promise(r => setTimeout(r, 1700));
      assert.equal(matchedB, false, 'Telugu and Hindi users must never cross-match');

      // Client C joins telugu -> matches Client A
      const matchPromiseA = new Promise(r => sockA.once('matched', r));
      const matchPromiseC = new Promise(r => sockC.once('matched', r));
      sockC.emit('join_queue', { guestId: 'gC', username: 'C', language: 'telugu' });

      const [matchA, matchC] = await Promise.all([matchPromiseA, matchPromiseC]);
      assert.equal(matchA.roomId, matchC.roomId);
      assert.equal(matchA.language, 'telugu');
      assert.notEqual(matchA.isInitiator, matchC.isInitiator);

      // Security check: Client B tries to inject chat & spoofed signal into A-C room
      let receivedSpoof = false;
      sockA.on('chat_message', m => { if (m.senderId === sockB.id) receivedSpoof = true; });
      sockA.on('signal_offer', () => { receivedSpoof = true; });
      sockB.emit('chat_message', { roomId: matchA.roomId, text: 'Intruder message' });
      sockB.emit('signal_offer', { roomId: matchA.roomId, to: sockA.id, sdp: { type: 'offer', sdp: 'fake' } });
      await new Promise(r => setTimeout(r, 200));
      assert.equal(receivedSpoof, false, 'Outsider socket must not inject chat or WebRTC signals into active room');

      // Legitimate chat works
      const chatPromise = new Promise(r => sockC.once('chat_message', r));
      sockA.emit('chat_message', { roomId: matchA.roomId, text: 'Hello partner!' });
      const msg = await chatPromise;
      assert.equal(msg.text, 'Hello partner!');

      // Toxic threat message blocked with moderation warning
      const warnPromise = new Promise(r => sockA.once('moderation_warning', r));
      sockA.emit('chat_message', { roomId: matchA.roomId, text: 'I will kill you' });
      const warn = await warnPromise;
      assert.equal(warn.strikeCount, 1);

      // Next/Skip cleanly notifies partner
      const discPromise = new Promise(r => sockC.once('partner_disconnected', r));
      sockA.emit('next_partner', { roomId: matchA.roomId, requeue: false });
      const disc = await discPromise;
      assert.equal(disc.roomId, matchA.roomId);
    } finally {
      sockA.disconnect();
      sockB.disconnect();
      sockC.disconnect();
    }
  });
});
