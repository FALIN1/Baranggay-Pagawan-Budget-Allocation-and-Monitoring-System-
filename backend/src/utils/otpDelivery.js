const nodemailer = require('nodemailer');
const { getRoleLabel } = require('../config/security');

const PLACEHOLDER_VALUES = new Set([
  '',
  'your_gmail_address',
  'your_sender_gmail@gmail.com',
  'your_google_app_password',
  'your_gmail_app_password',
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
    rawFrom && !rawFrom.includes('YOUR_GMAIL_ADDRESS') && !rawFrom.includes('your_sender_gmail')
      ? (rawFrom.includes('<') ? rawFrom : `"Barangay Pagawan Budget System" <${rawFrom}>`)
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
      'Gmail SMTP is not configured on the server yet. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM.'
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
  const safeName = String(fullName || 'User').replace(/[<>&"]/g, '');
  return {
    from,
    to: toEmail,
    subject: 'Password Reset Verification Code',
    text: [
      'Barangay Pagawan',
      'Budget Allocation and Monitoring System',
      '',
      `Hello, ${safeName}!`,
      '',
      'We received a request to reset the password associated with your Barangay Pagawan Budget Allocation and Monitoring System account.',
      '',
      'Your One-Time Password (OTP) is:',
      '',
      `${code}`,
      '',
      'Expires in 5 minutes.',
      '',
      'Enter this verification code on the password recovery page to continue resetting your password.',
      '',
      'Security Notice',
      '- This OTP is valid for 5 minutes only.',
      '- Do not share this code with anyone.',
      '- Our system administrator will never ask you for this OTP.',
      '- If you did not request a password reset, please ignore this email. Your password will remain unchanged.',
      '',
      'This is an automated email. Please do not reply.',
      '© 2026 Barangay Pagawan Budget Allocation and Monitoring System'
    ].join('\n'),
    html: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Password Reset Verification Code</title>
</head>
<body style="margin:0;padding:0;background-color:#F1F5F9;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0F172A;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F1F5F9;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#FFFFFF;border:1px solid #DBEAFE;border-radius:14px;overflow:hidden;box-shadow:0 4px 14px rgba(15,23,42,0.06);">
          <tr>
            <td style="background:linear-gradient(135deg,#1D4ED8 0%,#1E40AF 100%);padding:24px 28px;text-align:center;color:#FFFFFF;">
              <div style="display:inline-block;width:44px;height:44px;line-height:44px;border-radius:12px;background-color:rgba(255,255,255,0.16);font-size:22px;margin-bottom:10px;">
                &#128737;
              </div>
              <p style="margin:0;font-size:12px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#BFDBFE;">
                Barangay Pagawan
              </p>
              <h1 style="margin:4px 0 0 0;font-size:19px;font-weight:700;color:#FFFFFF;line-height:1.3;">
                Budget Allocation and Monitoring System
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:28px 28px 20px 28px;">
              <p style="margin:0 0 14px 0;font-size:16px;font-weight:700;color:#0F172A;">
                Hello, ${safeName}!
              </p>
              <p style="margin:0 0 20px 0;font-size:14px;line-height:1.6;color:#334155;">
                We received a request to reset the password associated with your Barangay Pagawan Budget Allocation and Monitoring System account.
              </p>
              <div style="background-color:#EFF6FF;border:1.5px solid #93C5FD;border-radius:12px;padding:22px 16px;text-align:center;margin:0 0 20px 0;">
                <p style="margin:0 0 10px 0;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#1E40AF;">
                  Your One-Time Password (OTP) is:
                </p>
                <div style="font-family:'Courier New',Consolas,monospace;font-size:36px;font-weight:800;letter-spacing:10px;color:#1D4ED8;margin:4px 0 10px 0;">
                  ${code}
                </div>
                <p style="margin:0;font-size:13px;font-weight:700;color:#1E3A8A;">
                  Expires in 5 minutes.
                </p>
              </div>
              <p style="margin:0 0 20px 0;font-size:14px;line-height:1.6;color:#334155;">
                Enter this verification code on the password recovery page to continue resetting your password.
              </p>
              <div style="background-color:#F8FAFC;border:1px solid #E2E8F0;border-left:4px solid #2563EB;border-radius:8px;padding:14px 16px;">
                <p style="margin:0 0 8px 0;font-size:13px;font-weight:700;color:#1E3A8A;">
                  Security Notice
                </p>
                <ul style="margin:0;padding-left:18px;font-size:12.5px;line-height:1.6;color:#475569;">
                  <li>This OTP is valid for 5 minutes only.</li>
                  <li>Do not share this code with anyone.</li>
                  <li>Our system administrator will never ask you for this OTP.</li>
                  <li>If you did not request a password reset, please ignore this email. Your password will remain unchanged.</li>
                </ul>
              </div>
            </td>
          </tr>
          <tr>
            <td style="background-color:#F8FAFC;border-top:1px solid #E2E8F0;padding:16px 28px;text-align:center;">
              <p style="margin:0 0 4px 0;font-size:12px;color:#64748B;">
                This is an automated email. Please do not reply.
              </p>
              <p style="margin:0;font-size:12px;font-weight:600;color:#475569;">
                &copy; 2026 Barangay Pagawan Budget Allocation and Monitoring System
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
  };
}

function buildAdminInvitationEmailPayload(from, toEmail, fullName, role, inviteUrl, expiresHours = 24) {
  const safeName = String(fullName || 'Official').replace(/[<>&"]/g, '');
  const roleLabel = getRoleLabel(role);
  return {
    from,
    to: toEmail,
    subject: `Official Administrator Invitation — ${roleLabel} | Barangay Pagawan`,
    text: [
      'Barangay Pagawan',
      'Budget Allocation and Monitoring System',
      '',
      `Hello, ${safeName}!`,
      '',
      `You have been invited by the System Creator to activate an official administrative account as ${roleLabel}.`,
      '',
      'Click the secure single-use invitation link below to create your username and password:',
      inviteUrl,
      '',
      `This invitation link expires in ${expiresHours} hours and can only be used once.`,
      'If you did not expect this invitation, please ignore this email.',
      '',
      '© 2026 Barangay Pagawan Budget Allocation and Monitoring System'
    ].join('\n'),
    html: `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Administrator Invitation</title>
</head>
<body style="margin:0;padding:0;background-color:#F1F5F9;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0F172A;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F1F5F9;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background-color:#FFFFFF;border:1px solid #DBEAFE;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="background:linear-gradient(135deg,#1D4ED8 0%,#1E40AF 100%);padding:24px 28px;text-align:center;color:#FFFFFF;">
              <p style="margin:0;font-size:12px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:#BFDBFE;">
                Barangay Pagawan
              </p>
              <h1 style="margin:4px 0 0 0;font-size:19px;font-weight:700;color:#FFFFFF;">
                Budget Allocation and Monitoring System
              </h1>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;">
              <p style="margin:0 0 14px 0;font-size:16px;font-weight:700;">Hello, ${safeName}!</p>
              <p style="margin:0 0 16px 0;font-size:14px;line-height:1.6;color:#334155;">
                You have been invited by the System Creator to activate an official administrative account for the position of <strong>${roleLabel}</strong>.
              </p>
              <div style="text-align:center;margin:24px 0;">
                <a href="${inviteUrl}" style="display:inline-block;background-color:#1D4ED8;color:#FFFFFF;text-decoration:none;font-weight:700;font-size:14px;padding:12px 24px;border-radius:8px;">
                  Accept Invitation &amp; Set Credentials
                </a>
              </div>
              <p style="margin:0 0 12px 0;font-size:12.5px;color:#475569;word-break:break-all;">
                If the button does not work, copy and paste this link into your browser:<br />
                <a href="${inviteUrl}" style="color:#1D4ED8;">${inviteUrl}</a>
              </p>
              <p style="margin:0;font-size:12.5px;color:#64748B;">
                This invitation expires in ${expiresHours} hours and can only be used once.
              </p>
            </td>
          </tr>
          <tr>
            <td style="background-color:#F8FAFC;border-top:1px solid #E2E8F0;padding:16px 28px;text-align:center;">
              <p style="margin:0;font-size:12px;color:#64748B;">This is an automated email. Please do not reply.</p>
              <p style="margin:4px 0 0 0;font-size:12px;font-weight:600;color:#475569;">&copy; 2026 Barangay Pagawan Budget Allocation and Monitoring System</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`
  };
}

async function sendEmailOTP(toEmail, fullName, code) {
  const { from } = getSmtpConfig();
  const transporter = createSmtpTransporter();
  await transporter.sendMail(buildOtpEmailPayload(from, toEmail, fullName, code));
}

async function sendAdminInvitationEmail(toEmail, fullName, role, inviteUrl, expiresHours = 24) {
  const { from } = getSmtpConfig();
  const transporter = createSmtpTransporter();
  await transporter.sendMail(buildAdminInvitationEmailPayload(from, toEmail, fullName, role, inviteUrl, expiresHours));
}

module.exports = {
  maskEmail,
  isSmtpConfigured,
  createSmtpTransporter,
  verifySmtpConnection,
  buildOtpEmailPayload,
  buildAdminInvitationEmailPayload,
  sendEmailOTP,
  sendAdminInvitationEmail
};
