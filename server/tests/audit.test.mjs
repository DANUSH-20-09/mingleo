import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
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

async function waitForServer(url, timeoutMs = 20000) {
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
  let mockGoogleServer;
  const TEST_GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';

  before(async () => {
    const tokenClaims = {
      'tok-new-google': {
        aud: TEST_GOOGLE_CLIENT_ID,
        email: 'googleuser@mingleo.dev',
        email_verified: true,
        name: 'Google Tester',
        picture: 'https://example.com/avatar.png',
      },
      'tok-verified-link': {
        aud: TEST_GOOGLE_CLIENT_ID,
        email: 'tester@mingleo.dev',
        email_verified: true,
        name: 'Tester Linked',
        picture: 'https://example.com/linked.png',
      },
      'tok-prehijack-victim': {
        aud: TEST_GOOGLE_CLIENT_ID,
        email: 'prehijack@mingleo.dev',
        email_verified: true,
        name: 'Real Victim',
      },
      'tok-wrong-aud': {
        aud: 'wrong-client-id',
        email: 'bad@mingleo.dev',
        email_verified: true,
        name: 'Bad Aud',
      },
      'tok-unverified-email': {
        aud: TEST_GOOGLE_CLIENT_ID,
        email: 'unvergoogle@mingleo.dev',
        email_verified: false,
        name: 'Unver Google',
      },
    };

    mockGoogleServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const idToken = reqUrl.searchParams.get('id_token') || '';
      const claims = tokenClaims[idToken];
      if (!claims) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error_description: 'Invalid Value' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(claims));
    });
    await new Promise(resolve => mockGoogleServer.listen(0, '127.0.0.1', resolve));
    const mockGooglePort = mockGoogleServer.address().port;

    serverProc = spawn('node', ['dist/index.js'], {
      cwd: serverDir,
      env: {
        ...process.env,
        PORT: String(TEST_PORT),
        ADMIN_KEY,
        GOOGLE_CLIENT_ID: TEST_GOOGLE_CLIENT_ID,
        MINGLEO_TEST_EMAIL_CAPTURE: '1',
        GOOGLE_TEST_TOKENINFO_URL: `http://127.0.0.1:${mockGooglePort}/tokeninfo`,
      },
      stdio: 'ignore',
    });
    await waitForServer(BASE_URL);
  });

  after(() => {
    if (serverProc && !serverProc.killed) {
      serverProc.kill('SIGTERM');
    }
    if (mockGoogleServer) {
      mockGoogleServer.close();
    }
  });

  test('GET / returns HTTP 200 redirect HTML pointing to https://randomvibz.netlify.app', async () => {
    const res = await fetch(`${BASE_URL}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(html.includes('https://randomvibz.netlify.app'));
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

  let helperIpCounter = 10;
  async function signupVerifyAndLogin(name, email, password) {
    const ip = `198.51.100.${helperIpCounter++}`;
    const signupRes = await fetch(`${BASE_URL}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({ name, email, password }),
    });
    assert.equal(signupRes.status, 201);
    const captureRes = await fetch(`${BASE_URL}/api/auth/_test-last-verification?email=${encodeURIComponent(email)}`);
    assert.equal(captureRes.status, 200);
    const { otp } = await captureRes.json();
    assert.match(otp, /^\d{6}$/);
    const verifyRes = await fetch(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
      body: JSON.stringify({ email, otp, purpose: 'verify' }),
    });
    assert.equal(verifyRes.status, 200);
    const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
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
    assert.equal(signupJson.expiresInSeconds, 300);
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

    // Previous OTP MUST be invalidated once a fresh OTP is issued
    if (firstMail.otp !== secondMail.otp) {
      const oldOtpRes = await fetch(`${BASE_URL}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'tester@mingleo.dev', otp: firstMail.otp, purpose: 'verify' }),
      });
      assert.equal(oldOtpRes.status, 400, 'Previous OTP must be invalidated after Resend OTP');
    }

    // Verify with latest 6-digit OTP succeeds and returns verified session token
    const verifyRes = await fetch(`${BASE_URL}/api/auth/verify-otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', otp: secondMail.otp, purpose: 'verify' }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyJson = await verifyRes.json();
    assert.equal(verifyJson.verified, true);
    assert.ok(verifyJson.token);
    assert.equal(verifyJson.user.emailVerified, true);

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
    assert.equal(statusJson.emailTransport, 'test_capture');

    // Forgot Password & Reset Password via 6-digit OTP (TC010)
    const forgotRes = await fetch(`${BASE_URL}/api/auth/forgot-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev' }),
    });
    assert.equal(forgotRes.status, 200);
    const captureReset = await fetch(`${BASE_URL}/api/auth/_test-last-verification?email=${encodeURIComponent('tester@mingleo.dev')}`);
    const resetOtpMail = await captureReset.json();
    assert.match(resetOtpMail.otp, /^\d{6}$/);

    const badResetRes = await fetch(`${BASE_URL}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'tester@mingleo.dev',
        otp: resetOtpMail.otp === '999999' ? '888888' : '999999',
        newPassword: 'UpdatedPassword123!',
      }),
    });
    assert.equal(badResetRes.status, 400);

    const resetRes = await fetch(`${BASE_URL}/api/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'tester@mingleo.dev',
        otp: resetOtpMail.otp,
        newPassword: 'UpdatedPassword123!',
      }),
    });
    assert.equal(resetRes.status, 200);

    const oldPassLogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', password: 'Password123!' }),
    });
    assert.equal(oldPassLogin.status, 401);

    const newPassLogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', password: 'UpdatedPassword123!' }),
    });
    assert.equal(newPassLogin.status, 200);

    // Legacy link token clean rejection & display name sanitization (TC011, TC046)
    const legacyRes = await fetch(`${BASE_URL}/api/auth/verify-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', token: 'legacy_non_otp_token_xyz' }),
    });
    assert.equal(legacyRes.status, 400);
    const legacyJson = await legacyRes.json();
    assert.match(legacyJson.error, /replaced by 6-digit OTP verification/i);

    const xssSignup = await signupVerifyAndLogin('<Bob>', 'sanitized@mingleo.dev', 'Password123!');
    assert.equal(xssSignup.user.name, 'Bob');

    const unauthUsers = await fetch(`${BASE_URL}/api/auth/users`);
    assert.equal(unauthUsers.status, 403);

    const adminUsers = await fetch(`${BASE_URL}/api/auth/users`, {
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    assert.equal(adminUsers.status, 200);
    const usersJson = await adminUsers.json();
    assert.equal(usersJson.count, 2);
    assert.equal(usersJson.users.find(u => u.email === 'tester@mingleo.dev')?.emailVerified, true);
    assert.equal(usersJson.users[0].passwordHash, undefined);
  });

  test('Security: Strict CORS allowlist, trust-proxy per-IP rate limiting & OTP expiration TTL', async () => {
    const evilCors = await fetch(`${BASE_URL}/api/auth/config`, {
      headers: { Origin: 'https://evil-attacker.example' },
    });
    assert.equal(evilCors.headers.get('access-control-allow-origin'), null);

    const goodCors = await fetch(`${BASE_URL}/api/auth/config`, {
      headers: { Origin: 'https://randomvibz.netlify.app' },
    });
    assert.equal(goodCors.headers.get('access-control-allow-origin'), 'https://randomvibz.netlify.app');
    assert.equal(goodCors.headers.get('access-control-allow-credentials'), 'true');

    const flyCors = await fetch(`${BASE_URL}/api/auth/config`, {
      headers: { Origin: 'https://randomvibz.fly.dev' },
    });
    assert.equal(flyCors.headers.get('access-control-allow-origin'), 'https://randomvibz.fly.dev');
    assert.equal(flyCors.headers.get('access-control-allow-credentials'), 'true');

    for (const prodOrigin of [
      'https://randomvibz.com',
      'https://www.randomvibz.com',
      'https://randomvibz-svc.us-central1.run.app',
    ]) {
      const r = await fetch(`${BASE_URL}/api/auth/config`, { headers: { Origin: prodOrigin } });
      assert.equal(r.headers.get('access-control-allow-origin'), prodOrigin);
    }

    // Burst 31 requests from IP A -> 429; IP B must stay unaffected (trust proxy works)
    let hit429 = false;
    for (let i = 0; i < 32; i++) {
      const r = await fetch(`${BASE_URL}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.99' },
        body: JSON.stringify({ email: 'nobody@mingleo.dev', password: 'wrong' }),
      });
      if (r.status === 429) hit429 = true;
    }
    assert.equal(hit429, true, 'Forwarded attacker IP should trigger 429');

    const otherIpRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.100' },
      body: JSON.stringify({ email: 'nobody@mingleo.dev', password: 'wrong' }),
    });
    assert.equal(otherIpRes.status, 401, 'Independent user IP must not be rate-limited by attacker IP');

    // Isolated short-TTL server verifies real OTP expiry enforcement (TC011)
    const ttlPort = 5111;
    const ttlUrl = `http://127.0.0.1:${ttlPort}`;
    const ttlProc = spawn('node', ['dist/index.js'], {
      cwd: serverDir,
      env: {
        ...process.env,
        PORT: String(ttlPort),
        MINGLEO_TEST_EMAIL_CAPTURE: '1',
        MINGLEO_TEST_OTP_TTL_MS: '120',
      },
      stdio: 'ignore',
    });
    try {
      await waitForServer(ttlUrl);
      await fetch(`${ttlUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Expiry Test', email: 'expiry@mingleo.dev', password: 'Password123!' }),
      });
      const mail = await fetch(`${ttlUrl}/api/auth/_test-last-verification?email=expiry@mingleo.dev`).then(r => r.json());
      await new Promise(r => setTimeout(r, 200));
      const expiredVerify = await fetch(`${ttlUrl}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'expiry@mingleo.dev', otp: mail.otp, purpose: 'verify' }),
      });
      assert.equal(expiredVerify.status, 400);
      const expJson = await expiredVerify.json();
      assert.match(expJson.error, /expired/i);
    } finally {
      ttlProc.kill('SIGTERM');
    }
  });

  test('Unresponsive SMTP times out fast without hanging and concurrent duplicate signups are locked', async () => {
    const blackholeSockets = new Set();
    const blackholeSmtp = net.createServer(socket => {
      blackholeSockets.add(socket);
      socket.on('close', () => blackholeSockets.delete(socket));
      // Intentionally accept TCP connection and send no SMTP greeting to simulate firewall blackhole
    });
    await new Promise(resolve => blackholeSmtp.listen(0, '127.0.0.1', resolve));
    const blackholePort = blackholeSmtp.address().port;

    const smtpTestPort = 5112;
    const smtpTestUrl = `http://127.0.0.1:${smtpTestPort}`;
    const smtpProc = spawn('node', ['dist/index.js'], {
      cwd: serverDir,
      env: {
        ...process.env,
        PORT: String(smtpTestPort),
        NODE_ENV: 'test',
        SUPABASE_URL: '',
        SUPABASE_SERVICE_KEY: '',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(blackholePort),
        SMTP_SECURE: 'false',
        SMTP_USER: 'sender@mingleo.dev',
        SMTP_PASS: 'app_pass_secret',
        MINGLEO_SMTP_TIMEOUT_MS: '700',
        ADMIN_KEY,
        MINGLEO_TEST_EMAIL_CAPTURE: '0',
      },
      stdio: 'ignore',
    });

    try {
      await waitForServer(smtpTestUrl);

      const badEmailRes = await fetch(`${smtpTestUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Tester', email: 'not-an-email', password: 'Password123!' }),
      });
      assert.equal(badEmailRes.status, 400);

      const t0 = Date.now();
      const [res1, res2] = await Promise.all([
        fetch(`${smtpTestUrl}/api/auth/signup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Race User', email: 'timeout@mingleo.dev', password: 'Password123!' }),
        }),
        new Promise(resolve =>
          setTimeout(() => {
            resolve(
              fetch(`${smtpTestUrl}/api/auth/signup`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: 'Race User', email: 'timeout@mingleo.dev', password: 'Password123!' }),
              })
            );
          }, 100)
        ),
      ]);
      const elapsedMs = Date.now() - t0;
      assert.ok(elapsedMs < 3500, `Expected blackholed SMTP signup to fail fast (<3500ms), took ${elapsedMs}ms`);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [429, 503], `Expected one 429 in-flight lock and one 503 fast SMTP failure, got ${statuses}`);

      const body1 = await res1.json();
      const body2 = await res2.json();
      const err503 = res1.status === 503 ? body1.error : body2.error;
      assert.match(err503, /timed out|blocked|unable to reach/i);

      const usersCheck = await fetch(`${smtpTestUrl}/api/auth/users`, {
        headers: { 'x-admin-key': ADMIN_KEY },
      }).then(r => r.json());
      assert.equal(usersCheck.count, 0, 'Failed OTP dispatch must not leave an unverified ghost account');
    } finally {
      smtpProc.kill('SIGTERM');
      for (const s of blackholeSockets) s.destroy();
      await new Promise(resolve => blackholeSmtp.close(resolve));
    }
  });

  test('Real SMTP mailbox delivery, 5m OTP extraction, recipient rejection, cooldown & Brevo HTTPS verification', async () => {
    // 1. Minimal RFC-5321 SMTP server capturing real Nodemailer MIME transmissions
    const deliveredMessages = [];
    const smtpSockets = new Set();
    const realSmtp = net.createServer(socket => {
      smtpSockets.add(socket);
      socket.on('close', () => smtpSockets.delete(socket));
      let state = 'CMD';
      let currentRcpt = '';
      let dataBuf = '';
      let buffer = '';
      socket.write('220 localhost ESMTP MingleoTest\r\n');

      socket.on('data', chunk => {
        buffer += chunk.toString('utf8');
        while (true) {
          const idx = buffer.indexOf('\r\n');
          if (idx === -1) break;
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);

          if (state === 'DATA') {
            if (line === '.') {
              state = 'CMD';
              deliveredMessages.push({ to: currentRcpt, raw: dataBuf });
              dataBuf = '';
              socket.write('250 2.0.0 OK queued\r\n');
            } else {
              dataBuf += line + '\n';
            }
            continue;
          }

          const upper = line.toUpperCase();
          if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
            socket.write('250-localhost\r\n250 AUTH PLAIN LOGIN\r\n');
          } else if (upper.startsWith('AUTH PLAIN')) {
            socket.write('235 2.7.0 Authentication successful\r\n');
          } else if (upper.startsWith('MAIL FROM')) {
            socket.write('250 2.1.0 Originator ok\r\n');
          } else if (upper.startsWith('RCPT TO')) {
            currentRcpt = line;
            if (line.toLowerCase().includes('rejected@mingleo.dev')) {
              socket.write('550 5.1.1 Mailbox unavailable\r\n');
            } else {
              socket.write('250 2.1.5 Recipient ok\r\n');
            }
          } else if (upper === 'DATA') {
            state = 'DATA';
            dataBuf = '';
            socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          } else if (upper === 'QUIT') {
            socket.write('221 2.0.0 Bye\r\n');
            socket.end();
          } else {
            socket.write('250 OK\r\n');
          }
        }
      });
    });
    await new Promise(resolve => realSmtp.listen(0, '127.0.0.1', resolve));
    const smtpPort = realSmtp.address().port;

    const realPort = 5113;
    const realUrl = `http://127.0.0.1:${realPort}`;
    const realProc = spawn('node', ['dist/index.js'], {
      cwd: serverDir,
      env: {
        ...process.env,
        PORT: String(realPort),
        NODE_ENV: 'test',
        SUPABASE_URL: '',
        SUPABASE_SERVICE_KEY: '',
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String(smtpPort),
        SMTP_SECURE: 'false',
        SMTP_USER: 'noreply@mingleo.dev',
        SMTP_PASS: 'real_smtp_pass',
        ADMIN_KEY,
        MINGLEO_TEST_EMAIL_CAPTURE: '0',
      },
      stdio: 'ignore',
    });

    try {
      await waitForServer(realUrl);

      // Rejected mailbox MUST fail loudly (no false OTP sent message)
      const rejectedRes = await fetch(`${realUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Reject User', email: 'rejected@mingleo.dev', password: 'Password123!' }),
      });
      assert.equal(rejectedRes.status, 503);

      // Valid signup sends real MIME OTP email over SMTP
      const signupRes = await fetch(`${realUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Inbox User', email: 'inbox@mingleo.dev', password: 'Password123!' }),
      });
      assert.equal(signupRes.status, 201);
      const signupJson = await signupRes.json();
      assert.equal(signupJson.emailDelivery, 'smtp');
      assert.equal(signupJson.expiresInSeconds, 300);

      // Verify mailbox actually received the 6-digit OTP email with 5-minute expiration copy
      assert.equal(deliveredMessages.length, 1);
      const receivedRaw = deliveredMessages[0].raw;
      assert.match(receivedRaw, /expires in 5 minutes/i);
      const otpMatch = /OTP Code:\s*(\d{6})/.exec(receivedRaw);
      assert.ok(otpMatch, 'Delivered SMTP email must contain a 6-digit OTP code');
      const extractedOtp = otpMatch[1];

      // Cooldown prevents immediate resend spam (30s)
      const cooldownRes = await fetch(`${realUrl}/api/auth/resend-verification`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'inbox@mingleo.dev' }),
      });
      assert.equal(cooldownRes.status, 429);

      // Verify using the exact 6-digit OTP extracted from the delivered SMTP email
      const verifyRes = await fetch(`${realUrl}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'inbox@mingleo.dev', otp: extractedOtp, purpose: 'verify' }),
      });
      assert.equal(verifyRes.status, 200);
      const verifyJson = await verifyRes.json();
      assert.equal(verifyJson.verified, true);
      assert.ok(verifyJson.token);
      assert.equal(verifyJson.user.emailVerified, true);
    } finally {
      realProc.kill('SIGTERM');
      for (const s of smtpSockets) s.destroy();
      await new Promise(resolve => realSmtp.close(resolve));
    }

    // 2. Brevo HTTPS API verification (accepts with messageId vs fails loudly without false success)
    let brevoFailMode = false;
    const brevoPayloads = [];
    const brevoMock = http.createServer((req, res) => {
      let raw = '';
      req.on('data', d => { raw += d; });
      req.on('end', () => {
        if (brevoFailMode) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Invalid Brevo API key' }));
          return;
        }
        brevoPayloads.push(JSON.parse(raw));
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ messageId: '<brevo-msg-001@mingleo.dev>' }));
      });
    });
    await new Promise(resolve => brevoMock.listen(0, '127.0.0.1', resolve));
    const brevoUrl = `http://127.0.0.1:${brevoMock.address().port}/v3/smtp/email`;

    const brevoPort = 5114;
    const brevoServerUrl = `http://127.0.0.1:${brevoPort}`;
    const brevoProc = spawn('node', ['dist/index.js'], {
      cwd: serverDir,
      env: {
        ...process.env,
        PORT: String(brevoPort),
        NODE_ENV: 'test',
        SUPABASE_URL: '',
        SUPABASE_SERVICE_KEY: '',
        BREVO_API_KEY: 'xkeysib-test-key',
        EMAIL_FROM: 'Mingleo <noreply@mingleo.dev>',
        MINGLEO_BREVO_API_URL: brevoUrl,
        MINGLEO_TEST_EMAIL_CAPTURE: '0',
      },
      stdio: 'ignore',
    });

    try {
      await waitForServer(brevoServerUrl);

      const status = await fetch(`${brevoServerUrl}/api/auth/status`).then(r => r.json());
      assert.equal(status.emailTransport, 'brevo');

      brevoFailMode = true;
      const failRes = await fetch(`${brevoServerUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Brevo Fail', email: 'failbrevo@mingleo.dev', password: 'Password123!' }),
      });
      assert.equal(failRes.status, 503);
      const failJson = await failRes.json();
      assert.match(failJson.error, /Invalid Brevo API key/i);

      brevoFailMode = false;
      const okRes = await fetch(`${brevoServerUrl}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Brevo Ok', email: 'okbrevo@mingleo.dev', password: 'Password123!' }),
      });
      assert.equal(okRes.status, 201);
      const okJson = await okRes.json();
      assert.equal(okJson.emailDelivery, 'brevo');
      assert.equal(brevoPayloads.length, 1);
      const brevoOtp = /OTP Code:\s*(\d{6})/.exec(brevoPayloads[0].textContent)?.[1];
      assert.ok(brevoOtp, 'Brevo payload must contain real 6-digit OTP');

      const verifyBrevo = await fetch(`${brevoServerUrl}/api/auth/verify-otp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'okbrevo@mingleo.dev', otp: brevoOtp, purpose: 'verify' }),
      });
      assert.equal(verifyBrevo.status, 200);
    } finally {
      brevoProc.kill('SIGTERM');
      await new Promise(resolve => brevoMock.close(resolve));
    }
  });

  test('Google OAuth Sign-Up, Duplicate Login, Safe Account Linking & Pre-Hijack Protection (TC012/TC013)', async () => {
    const cfg = await fetch(`${BASE_URL}/api/auth/config`).then(r => r.json());
    assert.equal(cfg.googleClientId, TEST_GOOGLE_CLIENT_ID);

    // Reject audience mismatch and unverified Google email
    const badAud = await fetch(`${BASE_URL}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-wrong-aud' }),
    });
    assert.equal(badAud.status, 401);

    const unverG = await fetch(`${BASE_URL}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-unverified-email' }),
    });
    assert.equal(unverG.status, 401);

    // 1. New user Google Sign-Up (no email OTP required; immediate verified session)
    const gSignUp = await fetch(`${BASE_URL}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-new-google' }),
    });
    assert.equal(gSignUp.status, 200);
    const gSignUpJson = await gSignUp.json();
    assert.ok(gSignUpJson.token);
    assert.equal(gSignUpJson.user.emailVerified, true);
    assert.equal(gSignUpJson.user.provider, 'google');
    assert.equal(gSignUpJson.user.email, 'googleuser@mingleo.dev');

    const gMe = await fetch(`${BASE_URL}/api/auth/me`, {
      headers: { Authorization: `Bearer ${gSignUpJson.token}` },
    });
    assert.equal(gMe.status, 200);

    // 2. Duplicate Google login returns existing account safely without duplicate row
    const usersBefore = await fetch(`${BASE_URL}/api/auth/users`, {
      headers: { 'x-admin-key': ADMIN_KEY },
    }).then(r => r.json());
    const gDup = await fetch(`${BASE_URL}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-new-google' }),
    });
    assert.equal(gDup.status, 200);
    const gDupJson = await gDup.json();
    assert.equal(gDupJson.user.id, gSignUpJson.user.id);
    const usersAfter = await fetch(`${BASE_URL}/api/auth/users`, {
      headers: { 'x-admin-key': ADMIN_KEY },
    }).then(r => r.json());
    assert.equal(usersAfter.count, usersBefore.count);

    // 3. Safe Verified Account Linking: verified password user logs in with Google -> BOTH work
    const linkedG = await fetch(`${BASE_URL}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-verified-link' }),
    });
    assert.equal(linkedG.status, 200);
    const linkedGJson = await linkedG.json();
    assert.equal(linkedGJson.user.email, 'tester@mingleo.dev');
    assert.equal(linkedGJson.user.emailVerified, true);

    const passStillWorks = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'tester@mingleo.dev', password: 'UpdatedPassword123!' }),
    });
    assert.equal(passStillWorks.status, 200);

    // 4. Security: Unverified signup pre-hijack password is WIPED when real owner uses Google Sign-In
    const hijackAttempt = await fetch(`${BASE_URL}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Attacker', email: 'prehijack@mingleo.dev', password: 'AttackerPassword123!' }),
    });
    assert.equal(hijackAttempt.status, 201);

    const realOwnerGoogle = await fetch(`${BASE_URL}/api/auth/google`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: 'tok-prehijack-victim' }),
    });
    assert.equal(realOwnerGoogle.status, 200);
    const ownerJson = await realOwnerGoogle.json();
    assert.equal(ownerJson.user.name, 'Real Victim');
    assert.equal(ownerJson.user.emailVerified, true);

    const attackerLogin = await fetch(`${BASE_URL}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'prehijack@mingleo.dev', password: 'AttackerPassword123!' }),
    });
    assert.notEqual(attackerLogin.status, 200, 'Pre-hijacked unverified password MUST be cleared on Google link');
  });

  test('Socket.IO rejects unauthenticated connections and supports verified strict matching, relay, transient reconnect & skip', async () => {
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

      // Transient network drop & reconnect grace window restores room + chat continuity (TC021/TC040)
      const partnerReconnectingP = new Promise(r => sockC.once('partner_reconnecting', r));
      const partnerReconnectedP = new Promise(r => sockC.once('partner_reconnected', r));
      const restoredA = new Promise(r => sockA.once('room_restored', r));
      sockA.once('connect', () => {
        sockA.emit('register', { guestId: 'gA', username: 'A', language: 'telugu' });
      });
      sockA.io.engine.close();
      await partnerReconnectingP;
      const [restoredPayload, reconnectedPayload] = await Promise.all([restoredA, partnerReconnectedP]);
      assert.equal(restoredPayload.roomId, matchA.roomId);
      assert.equal(reconnectedPayload.roomId, matchA.roomId);

      const postReconnectChat = new Promise(r => sockC.once('chat_message', r));
      sockA.emit('chat_message', { roomId: matchA.roomId, text: 'Back after transient drop!' });
      const reMsg = await postReconnectChat;
      assert.equal(reMsg.text, 'Back after transient drop!');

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
