import nodemailer from 'nodemailer';

export interface VerificationEmailPayload {
  to: string;
  name: string;
  verificationUrl: string;
}

export interface EmailSendResult {
  sent: boolean;
  channel?: 'test_capture' | 'resend' | 'smtp';
  notConfigured?: boolean;
  error?: string;
}

export interface CapturedVerificationEmail {
  to: string;
  subject: string;
  verificationUrl: string;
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

function buildVerificationEmailContent(payload: VerificationEmailPayload) {
  const safeName = escapeHtml(payload.name || 'there');
  const safeUrl = escapeHtml(payload.verificationUrl);
  const subject = 'Verify your Mingleo email address';
  const text = [
    `Hi ${payload.name || 'there'},`,
    '',
    'Thanks for signing up for Mingleo! Please verify your email address before logging in by opening the link below:',
    '',
    payload.verificationUrl,
    '',
    'This verification link expires in 24 hours. If you did not create a Mingleo account, you can safely ignore this email.',
  ].join('\n');

  const html = `<!doctype html>
<html>
  <body style="margin:0;padding:24px;background:#070b14;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#e2e8f0;">
    <div style="max-width:520px;margin:0 auto;background:#0c1222;border:1px solid #1e293b;border-radius:16px;padding:28px;">
      <div style="font-size:20px;font-weight:800;color:#22d3ee;letter-spacing:-0.02em;margin-bottom:12px;">Mingleo</div>
      <h1 style="font-size:18px;font-weight:700;color:#ffffff;margin:0 0 12px;">Verify your email address</h1>
      <p style="font-size:14px;line-height:1.6;color:#cbd5e1;margin:0 0 20px;">
        Hi ${safeName}, thanks for signing up for Mingleo. Confirm your email address below so you can sign in and start matching.
      </p>
      <div style="margin:24px 0;">
        <a href="${safeUrl}" style="display:inline-block;padding:12px 24px;border-radius:12px;background:linear-gradient(90deg,#06b6d4,#4f46e5);color:#ffffff;font-weight:700;font-size:14px;text-decoration:none;">
          Verify Email Address
        </a>
      </div>
      <p style="font-size:12px;line-height:1.5;color:#94a3b8;margin:0 0 8px;">
        Or copy and paste this link into your browser:
      </p>
      <p style="font-size:12px;line-height:1.5;color:#38bdf8;word-break:break-all;margin:0 0 18px;">
        ${safeUrl}
      </p>
      <p style="font-size:11px;color:#64748b;margin:0;">
        This link expires in 24 hours. If you didn&rsquo;t sign up for Mingleo, you can ignore this email.
      </p>
    </div>
  </body>
</html>`;

  return { subject, text, html };
}

function cleanEnv(val?: string): string {
  return (val || '').trim().replace(/^['"]|['"]$/g, '');
}

export function isDirectMailerConfigured(): boolean {
  if (process.env.MINGLEO_TEST_EMAIL_CAPTURE === '1') return true;
  if (cleanEnv(process.env.RESEND_API_KEY)) return true;
  if (cleanEnv(process.env.SMTP_URL)) return true;
  const smtpHost = cleanEnv(process.env.SMTP_HOST);
  const smtpUser = cleanEnv(process.env.SMTP_USER);
  const smtpPass = cleanEnv(process.env.SMTP_PASS);
  if (smtpUser && smtpPass && (smtpHost || smtpUser.toLowerCase().endsWith('@gmail.com'))) {
    return true;
  }
  return Boolean(smtpHost);
}

export async function sendVerificationEmail(payload: VerificationEmailPayload): Promise<EmailSendResult> {
  const normalizedTo = payload.to.trim().toLowerCase();
  const { subject, text, html } = buildVerificationEmailContent(payload);

  if (process.env.MINGLEO_TEST_EMAIL_CAPTURE === '1') {
    capturedVerificationEmails.set(normalizedTo, {
      to: normalizedTo,
      subject,
      verificationUrl: payload.verificationUrl,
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
      });
      if (!res.ok) {
        const errBody: any = await res.json().catch(() => null);
        const msg = errBody?.message || errBody?.error || `Resend failed (HTTP ${res.status})`;
        return { sent: false, error: msg };
      }
      return { sent: true, channel: 'resend' };
    } catch (err: any) {
      return { sent: false, error: err?.message || 'Could not reach Resend email service.' };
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
    const smtpPort = Number(cleanEnv(process.env.SMTP_PORT)) || (smtpHost === 'smtp.gmail.com' ? 465 : 587);
    const smtpSecure = cleanEnv(process.env.SMTP_SECURE)
      ? cleanEnv(process.env.SMTP_SECURE).toLowerCase() === 'true'
      : smtpPort === 465;
    const from =
      cleanEnv(process.env.EMAIL_FROM || process.env.SMTP_FROM) ||
      (smtpUser ? `Mingleo <${smtpUser}>` : 'Mingleo <no-reply@mingleo.app>');

    try {
      const transporter = smtpUrl
        ? nodemailer.createTransport(smtpUrl)
        : nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: smtpSecure,
            auth: smtpUser && smtpPass ? { user: smtpUser, pass: smtpPass } : undefined,
          });

      await transporter.sendMail({
        from,
        to: normalizedTo,
        subject,
        text,
        html,
      });
      return { sent: true, channel: 'smtp' };
    } catch (err: any) {
      return { sent: false, error: err?.message || 'SMTP verification email delivery failed.' };
    }
  }

  return {
    sent: false,
    notConfigured: true,
    error: 'No direct email transport configured.',
  };
}
