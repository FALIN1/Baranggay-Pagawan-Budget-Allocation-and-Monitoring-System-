const nodemailer = require('nodemailer');

const PLACEHOLDER_VALUES = new Set([
  '',
  'your_gmail_address',
  'your_google_app_password',
  'your-email@gmail.com',
  'your_app_password'
]);

function maskEmail(email) {
  if (!email || !email.includes('@')) return null;
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}*@${domain}`;
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(local.length - 2, 6))}@${domain}`;
}

function getSmtpConfig() {
  const host = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const secure = String(process.env.SMTP_SECURE || 'false').toLowerCase() === 'true' || port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  const rawFrom = (process.env.SMTP_FROM || '').trim();
  const from =
    rawFrom && !rawFrom.includes('YOUR_GMAIL_ADDRESS')
      ? rawFrom
      : `"Barangay Pagawan Budget System" <${user}>`;

  return { host, port, secure, user, pass, from };
}

function isSmtpConfigured() {
  const { host, user, pass } = getSmtpConfig();
  if (!host || !user || !pass) return false;
  if (PLACEHOLDER_VALUES.has(user.toLowerCase())) return false;
  if (PLACEHOLDER_VALUES.has(pass.toLowerCase())) return false;
  return true;
}

function createSmtpTransporter() {
  if (!isSmtpConfigured()) {
    const err = new Error(
      'Gmail SMTP is not configured on the server yet. Set SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, and SMTP_PASS (Google App Password) in backend/.env and restart the server.'
    );
    err.statusCode = 503;
    throw err;
  }

  const { host, port, secure, user, pass } = getSmtpConfig();
  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass }
  });
}

async function verifySmtpConnection() {
  const transporter = createSmtpTransporter();
  await transporter.verify();
  return true;
}

function buildOtpEmailPayload(from, toEmail, fullName, code) {
  const safeName = (fullName || 'User').replace(/[<>&"]/g, '');
  return {
    from,
    to: toEmail,
    subject: 'Barangay Pagawan Budget System — Password Reset Verification Code (OTP)',
    text: [
      'Barangay Pagawan Budget Allocation & Monitoring System',
      '',
      `Hello ${safeName},`,
      '',
      'We received a request to reset the password for your account.',
      `Your 6-digit verification code (OTP) is: ${code}`,
      '',
      'Expiration Notice: This code is valid for 5 minutes and can only be used once.',
      '',
      'Security Warning: If you did not request a password reset, please ignore this email, do NOT share this code with anyone, and notify the Barangay Captain or System Administrator immediately.',
      '',
      '- Barangay Pagawan Budget Allocation & Monitoring System'
    ].join('\n'),
    html: `
      <div style="font-family: 'Segoe UI', Arial, sans-serif; max-width: 560px; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 12px; overflow: hidden;">
        <div style="background: #274C0A; color: #ffffff; padding: 20px 24px;">
          <p style="margin: 0; font-size: 11px; letter-spacing: 1.5px; text-transform: uppercase; color: #A7F3D0; font-weight: 700;">
            Barangay Pagawan • Manticao, Misamis Oriental
          </p>
          <h1 style="margin: 6px 0 0 0; font-size: 18px; font-weight: 700; color: #ffffff;">
            Barangay Budget Allocation &amp; Monitoring System
          </h1>
        </div>
        <div style="padding: 24px;">
          <p style="margin: 0 0 12px 0; color: #1F2937; font-size: 14px;">
            Hello <strong>${safeName}</strong>,
          </p>
          <p style="margin: 0 0 18px 0; color: #4B5563; font-size: 14px; line-height: 1.5;">
            We received a request to verify your identity and reset your password. Enter the 6-digit One-Time Password (OTP) below to continue:
          </p>
          <div style="background: #F0FDF4; border: 2px dashed #10802E; border-radius: 10px; padding: 18px; text-align: center; margin: 20px 0;">
            <span style="display: block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px; color: #166534; margin-bottom: 6px;">
              Your Verification Code
            </span>
            <span style="font-family: 'Courier New', monospace; font-size: 32px; font-weight: 800; letter-spacing: 8px; color: #274C0A;">
              ${code}
            </span>
          </div>
          <p style="margin: 0 0 14px 0; color: #374151; font-size: 13px; line-height: 1.5;">
            <strong>Expiration Notice:</strong> This verification code expires in <strong>5 minutes</strong> and can only be used <strong>once</strong>.
          </p>
          <div style="background: #FEF2F2; border-left: 4px solid #DC2626; padding: 12px 14px; border-radius: 6px; margin-top: 16px;">
            <p style="margin: 0; color: #991B1B; font-size: 12px; line-height: 1.5;">
              <strong>Security Warning:</strong> If you did not request a password reset, please ignore this email and do not share this verification code with anyone. Notify the Barangay Captain or System Administrator if this activity looks suspicious.
            </p>
          </div>
        </div>
        <div style="background: #F9FAFB; padding: 14px 24px; border-top: 1px solid #E5E7EB; text-align: center;">
          <p style="margin: 0; color: #6B7280; font-size: 11px;">
            Barangay Pagawan Budget Allocation &amp; Monitoring System • Automated Security Notification
          </p>
        </div>
      </div>
    `
  };
}

async function sendEmailOTP(toEmail, fullName, code) {
  const { from } = getSmtpConfig();
  const transporter = createSmtpTransporter();
  await transporter.sendMail(buildOtpEmailPayload(from, toEmail, fullName, code));
}

module.exports = {
  maskEmail,
  isSmtpConfigured,
  createSmtpTransporter,
  verifySmtpConnection,
  sendEmailOTP
};
