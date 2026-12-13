import nodemailer from 'nodemailer';

export type OtpEmailPurpose = 'verify' | 'login' | 'reset';

export interface VerificationEmailPayload {
  to: string;
  name: string;
  otp: string;
  purpose?: OtpEmailPurpose;
}

export interface EmailSendResult {
  sent: boolean;
  channel?: 'test_capture' | 'resend' | 'smtp';
  notConfigured?: boolean;
  networkBlocked?: boolean;
  timedOut?: boolean;
  error?: string;
}

export interface CapturedVerificationEmail {
  to: string;
  subject: string;
  otp: string;
  purpose: OtpEmailPurpose;
  sentAt: number;
}

const capturedVerificationEmails = new Map<string, CapturedVerificationEmail>();

export function getCapturedVerificationEmail(email: string): CapturedVerificationEmail | undefined {
  if (process.env.MINGLEO_TEST_EMAIL_CAPTURE !== '1') return undefined;
  return capturedVerificationEmails.get(email.trim().toLowerCase());
}

export function clearCapturedVerificationEmail(email: string): void {
  capturedVerificationEmails.delete(email.trim().toLowerCase());
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildOtpEmailContent(payload: VerificationEmailPayload) {
  const purpose: OtpEmailPurpose =
    payload.purpose === 'login' ? 'login' : payload.purpose === 'reset' ? 'reset' : 'verify';
  const safeName = escapeHtml(payload.name || 'there');
  const safeOtp = escapeHtml(payload.otp);
  const subject =
    purpose === 'login'
      ? 'Your Mingleo login verification code'
      : purpose === 'reset'
      ? 'Your Mingleo password reset code'
      : 'Your Mingleo email verification code';

  const heading =
    purpose === 'login'
      ? 'Your Mingleo Login OTP'
      : purpose === 'reset'
      ? 'Reset Your Password'
      : 'Verify Your Email Address';
  const intro =
    purpose === 'login'
      ? `Hi ${safeName}, enter the 6-digit one-time verification code below to sign in to Mingleo:`
      : purpose === 'reset'
      ? `Hi ${safeName}, enter the 6-digit verification code below to reset your Mingleo password:`
      : `Hi ${safeName}, thanks for signing up for Mingleo! Enter the 6-digit OTP code below to verify your email address:`;

  const text = [
    `Hi ${payload.name || 'there'},`,
    '',
    purpose === 'login'
      ? 'Use the following 6-digit OTP code to sign in to your Mingleo account:'
      : purpose === 'reset'
      ? 'Use the following 6-digit OTP code to reset your Mingleo password:'
      : 'Use the following 6-digit OTP code to verify your Mingleo email address:',
    '',
    `OTP Code: ${payload.otp}`,
    '',
    'This code expires in 10 minutes. Never share this code with anyone.',
  ].join('\n');

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#070b14;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#e2e8f0;">
    <div style="max-width:520px;margin:0 auto;background:#0c1222;border:1px solid #1e293b;border-radius:16px;padding:28px;">
      <div style="font-size:20px;font-weight:800;color:#22d3ee;letter-spacing:-0.02em;margin-bottom:12px;">Mingleo</div>
      <h1 style="font-size:18px;font-weight:700;color:#ffffff;margin:0 0 12px;">${heading}</h1>
      <p style="font-size:14px;line-height:1.6;color:#cbd5e1;margin:0 0 20px;">
        ${intro}
      </p>
      <div style="margin:24px 0;padding:18px 20px;border-radius:14px;background:#080d1a;border:1px solid #334155;text-align:center;">
        <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.14em;color:#94a3b8;margin-bottom:8px;">
          Verification OTP
        </div>
        <div style="font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:32px;font-weight:800;letter-spacing:0.35em;color:#22d3ee;">
          ${safeOtp}
        </div>
      </div>
      <p style="font-size:12px;line-height:1.5;color:#94a3b8;margin:0;">
        This OTP expires in 10 minutes. If you didn&rsquo;t request this code, you can safely ignore this email.
      </p>
    </div>
  </body>
</html>`;

  return { subject, text, html, purpose };
}

function cleanEnv(val?: string): string {
  return (val || '').trim().replace(/^['"]|['"]$/g, '');
}

export function getEmailTransportMode(): 'test_capture' | 'resend' | 'smtp' | 'supabase_fallback' {
  if (process.env.MINGLEO_TEST_EMAIL_CAPTURE === '1') return 'test_capture';
  if (cleanEnv(process.env.RESEND_API_KEY)) return 'resend';
  if (cleanEnv(process.env.SMTP_URL)) return 'smtp';
  const smtpHost = cleanEnv(process.env.SMTP_HOST);
  const smtpUser = cleanEnv(process.env.SMTP_USER);
  const smtpPass = cleanEnv(process.env.SMTP_PASS);
  if (smtpHost || (smtpUser && smtpPass && smtpUser.toLowerCase().endsWith('@gmail.com'))) {
    return 'smtp';
  }
  return 'supabase_fallback';
}

export function isDirectMailerConfigured(): boolean {
  return getEmailTransportMode() !== 'supabase_fallback';
}

function resolveSmtpAttemptTimeoutMs(): number {
  const override = Number(cleanEnv(process.env.MINGLEO_SMTP_TIMEOUT_MS));
  if (Number.isFinite(override) && override >= 300 && override <= 15000) {
    return override;
  }
  return 5500;
}

function isSmtpNetworkFailure(err: any): { networkBlocked: boolean; timedOut: boolean; authFailed: boolean } {
  const code = String(err?.code || '').toUpperCase();
  const message = String(err?.message || '').toLowerCase();
  const responseCode = Number(err?.responseCode || 0);
  const authFailed = code === 'EAUTH' || responseCode === 535 || message.includes('invalid login') || message.includes('username and password not accepted');
  const timedOut =
    code === 'ETIMEDOUT' ||
    code === 'ESOCKETTIMEDOUT' ||
    message.includes('timed out') ||
    message.includes('timeout') ||
    message.includes('greeting never received');
  const networkBlocked =
    timedOut ||
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'EAI_AGAIN' ||
    code === 'ENOTFOUND';
  return { networkBlocked: networkBlocked && !authFailed, timedOut, authFailed };
}

function parseSmtpUrlTransport(
  rawUrl: string
): { host: string; port: number; secure: boolean; auth?: { user: string; pass: string } } | null {
  try {
    const parsed = new URL(rawUrl);
    if (!parsed.hostname) return null;
    const secure = parsed.protocol === 'smtps:';
    const port = Number(parsed.port) || (secure ? 465 : 587);
    const user = parsed.username ? decodeURIComponent(parsed.username) : '';
    const pass = parsed.password ? decodeURIComponent(parsed.password) : '';
    return {
      host: parsed.hostname,
      port,
      secure,
      auth: user ? { user, pass } : undefined,
    };
  } catch {
    return null;
  }
}

async function sendViaSmtpWithTimeout(
  transportInput: string | { host: string; port: number; secure: boolean; auth?: { user: string; pass: string } },
  mailOptions: { from: string; to: string; subject: string; text: string; html: string },
  timeoutMs: number
): Promise<void> {
  const timeoutOpts = {
    connectionTimeout: Math.min(4500, timeoutMs),
    greetingTimeout: Math.min(4500, timeoutMs),
    socketTimeout: timeoutMs,
    dnsTimeout: Math.min(3500, timeoutMs),
  };

  const resolvedObj = typeof transportInput === 'string' ? parseSmtpUrlTransport(transportInput) : transportInput;
  const transporter = resolvedObj
    ? nodemailer.createTransport({
        ...resolvedObj,
        ...timeoutOpts,
      })
    : nodemailer.createTransport(transportInput as string);

  let timer: NodeJS.Timeout | null = null;
  const sendPromise = transporter.sendMail(mailOptions);
  // Prevent unhandled rejection if sendMail rejects after watchdog timeout closes the socket.
  sendPromise.catch(() => {});

  const watchdogPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const timeoutErr = new Error(`SMTP request timed out after ${timeoutMs}ms`);
      (timeoutErr as any).code = 'ETIMEDOUT';
      try {
        transporter.close();
      } catch {
        // Ignore close errors during timeout cleanup
      }
      reject(timeoutErr);
    }, timeoutMs);
  });

  try {
    await Promise.race([sendPromise, watchdogPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      transporter.close();
    } catch {
      // Ignore transporter cleanup error
    }
  }
}

export async function sendVerificationEmail(payload: VerificationEmailPayload): Promise<EmailSendResult> {
  const normalizedTo = payload.to.trim().toLowerCase();
  const { subject, text, html, purpose } = buildOtpEmailContent(payload);

  if (process.env.MINGLEO_TEST_EMAIL_CAPTURE === '1') {
    capturedVerificationEmails.set(normalizedTo, {
      to: normalizedTo,
      subject,
      otp: payload.otp,
      purpose,
      sentAt: Date.now(),
    });
    return { sent: true, channel: 'test_capture' };
  }

  const resendApiKey = cleanEnv(process.env.RESEND_API_KEY);
  if (resendApiKey) {
    const from = cleanEnv(process.env.EMAIL_FROM || process.env.RESEND_FROM) || 'Mingleo <onboarding@resend.dev>';
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: [normalizedTo],
          subject,
          html,
          text,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        const errBody: any = await res.json().catch(() => null);
        const msg = errBody?.message || errBody?.error || `Resend failed (HTTP ${res.status})`;
        return { sent: false, error: msg };
      }
      return { sent: true, channel: 'resend' };
    } catch (err: any) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      return {
        sent: false,
        timedOut,
        networkBlocked: timedOut,
        error: timedOut
          ? 'Resend email request timed out. Please try again.'
          : err?.message || 'Could not reach Resend email service.',
      };
    }
  }

  const smtpUrl = cleanEnv(process.env.SMTP_URL);
  const smtpUser = cleanEnv(process.env.SMTP_USER);
  const smtpPass = cleanEnv(process.env.SMTP_PASS);
  let smtpHost = cleanEnv(process.env.SMTP_HOST);
  if (!smtpHost && smtpUser.toLowerCase().endsWith('@gmail.com')) {
    smtpHost = 'smtp.gmail.com';
  }

  if (smtpUrl || smtpHost) {
    const explicitPort = Number(cleanEnv(process.env.SMTP_PORT));
    const hasExplicitPort = Number.isFinite(explicitPort) && explicitPort > 0;
    const primaryPort = hasExplicitPort ? explicitPort : smtpHost === 'smtp.gmail.com' ? 465 : 587;
    const primarySecure = cleanEnv(process.env.SMTP_SECURE)
      ? cleanEnv(process.env.SMTP_SECURE).toLowerCase() === 'true'
      : primaryPort === 465;
    const from =
      cleanEnv(process.env.EMAIL_FROM || process.env.SMTP_FROM) ||
      (smtpUser ? `Mingleo <${smtpUser}>` : 'Mingleo <no-reply@mingleo.app>');

    const mailOptions = {
      from,
      to: normalizedTo,
      subject,
      text,
      html,
    };

    const timeoutMs = resolveSmtpAttemptTimeoutMs();
    const attempts: Array<{
      label: string;
      transport: string | { host: string; port: number; secure: boolean; auth?: { user: string; pass: string } };
    }> = [];

    if (smtpUrl) {
      attempts.push({ label: 'smtp-url', transport: smtpUrl });
    } else {
      const auth = smtpUser && smtpPass ? { user: smtpUser, pass: smtpPass } : undefined;
      attempts.push({
        label: `${smtpHost}:${primaryPort}`,
        transport: { host: smtpHost, port: primaryPort, secure: primarySecure, auth },
      });
      if (smtpHost === 'smtp.gmail.com' && !hasExplicitPort && primaryPort === 465) {
        attempts.push({
          label: `${smtpHost}:587`,
          transport: { host: smtpHost, port: 587, secure: false, auth },
        });
      }
    }

    let lastFailure: { networkBlocked: boolean; timedOut: boolean; authFailed: boolean; code: string; message: string } | null = null;
    for (const attempt of attempts) {
      try {
        await sendViaSmtpWithTimeout(attempt.transport, mailOptions, timeoutMs);
        return { sent: true, channel: 'smtp' };
      } catch (err: any) {
        const analysis = isSmtpNetworkFailure(err);
        lastFailure = {
          ...analysis,
          code: String(err?.code || 'ERR_SMTP'),
          message: String(err?.message || 'SMTP verification OTP email delivery failed.'),
        };
        console.warn(`[Mailer] SMTP attempt failed (${attempt.label}, code=${lastFailure.code})`);
        if (analysis.authFailed || !analysis.networkBlocked) {
          break;
        }
      }
    }

    if (lastFailure?.authFailed) {
      return {
        sent: false,
        networkBlocked: false,
        timedOut: false,
        error: 'SMTP authentication failed. Check SMTP_USER and Gmail App Password (SMTP_PASS) in server environment variables.',
      };
    }

    if (lastFailure?.networkBlocked) {
      return {
        sent: false,
        networkBlocked: true,
        timedOut: lastFailure.timedOut,
        error:
          'Unable to reach the SMTP mail server from this host (ports 465/587 blocked or timed out). Configure RESEND_API_KEY (HTTPS API) in Render or try again.',
      };
    }

    return {
      sent: false,
      error: lastFailure?.message || 'SMTP verification OTP email delivery failed.',
    };
  }

  return {
    sent: false,
    notConfigured: true,
    error: 'No direct email transport configured.',
  };
}
