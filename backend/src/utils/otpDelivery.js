const nodemailer = require('nodemailer');

function maskEmail(email) {
  if (!email || !email.includes('@')) return null;
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0] || '*'}*@${domain}`;
  return `${local.slice(0, 2)}${'*'.repeat(Math.min(local.length - 2, 6))}@${domain}`;
}

function maskPhone(phone) {
  if (!phone) return null;
  const cleaned = String(phone).trim();
  if (cleaned.length <= 4) return '****';
  return `${cleaned.slice(0, 4)}${'*'.repeat(Math.max(cleaned.length - 7, 3))}${cleaned.slice(-3)}`;
}

function buildOtpEmailPayload(from, toEmail, fullName, code) {
  return {
    from,
    to: toEmail,
    subject: 'Barangay Pagawan Budget System - Password Reset Verification Code',
    text: `Hello ${fullName || 'User'},\n\nYour verification code to unlock your account and reset your password is: ${code}\n\nThis code will expire in 10 minutes. If you did not request this, please notify the Barangay Captain.\n\n- Barangay Pagawan Budget Allocation & Monitoring System`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 20px; border: 1px solid #e5e7eb; border-radius: 10px;">
        <h2 style="color: #10802E; margin-top: 0;">Barangay Pagawan Budget System</h2>
        <p style="color: #374151; font-size: 14px;">Hello <strong>${fullName || 'User'}</strong>,</p>
        <p style="color: #374151; font-size: 14px;">Use the verification code below to unlock your account and change your password:</p>
        <div style="background: #f0fdf4; border: 2px dashed #10802E; border-radius: 8px; padding: 16px; text-align: center; margin: 20px 0;">
          <span style="font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #274C0A;">${code}</span>
        </div>
        <p style="color: #6b7280; font-size: 12px;">This verification code expires in <strong>10 minutes</strong>.</p>
      </div>
    `
  };
}

function isDemoFallbackEnabled() {
  return String(process.env.OTP_ALLOW_DEMO_FALLBACK || 'true').toLowerCase() !== 'false';
}

async function tryEtherealFallback(toEmail, fullName, code) {
  let timerId;
  try {
    const testAccount = await Promise.race([
      nodemailer.createTestAccount(),
      new Promise((_, reject) => {
        timerId = setTimeout(() => reject(new Error('Ethereal timeout')), 3500);
      })
    ]);
    clearTimeout(timerId);

    const transporter = nodemailer.createTransport({
      host: testAccount.smtp.host,
      port: testAccount.smtp.port,
      secure: testAccount.smtp.secure,
      auth: {
        user: testAccount.user,
        pass: testAccount.pass
      }
    });

    const info = await transporter.sendMail(
      buildOtpEmailPayload(`"Barangay Pagawan System" <${testAccount.user}>`, toEmail, fullName, code)
    );
    return nodemailer.getTestMessageUrl(info) || null;
  } catch (ethErr) {
    if (timerId) clearTimeout(timerId);
    console.warn('[EMAIL DEMO OTP] Ethereal unavailable, using local fallback:', ethErr.message);
    return null;
  }
}

async function sendEmailOTP(toEmail, fullName, code) {
  const host = (process.env.SMTP_HOST || '').trim();
  const port = parseInt(process.env.SMTP_PORT || '587', 10);
  const secure = process.env.SMTP_SECURE === 'true' || port === 465;
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  const from = (process.env.SMTP_FROM || user).trim();

  if (!host || !user || !pass) {
    if (!isDemoFallbackEnabled()) {
      const err = new Error(
        'Email delivery is not configured on the server yet. Please set SMTP_HOST, SMTP_USER, and SMTP_PASS in backend/.env and restart the server.'
      );
      err.statusCode = 503;
      throw err;
    }

    const previewUrl = await tryEtherealFallback(toEmail, fullName, code);
    console.log(`[EMAIL DEMO OTP] To: ${toEmail} | Code: ${code}${previewUrl ? ` | Preview: ${previewUrl}` : ''}`);
    return { deliveryMode: 'demo', devCode: code, previewUrl };
  }

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass }
  });

  await transporter.sendMail(buildOtpEmailPayload(from, toEmail, fullName, code));
  return { deliveryMode: 'live' };
}

async function sendSmsOTP(toNumber, fullName, code) {
  const provider = (process.env.SMS_PROVIDER || 'semaphore').toLowerCase();
  const message = `Barangay Pagawan System: Hello ${fullName || 'User'}, your password reset verification code is ${code}. Valid for 10 mins.`;

  const demoResult = () => {
    console.log(`[SMS DEMO OTP] To: ${toNumber} | Code: ${code}`);
    return { deliveryMode: 'demo', devCode: code };
  };

  if (provider === 'semaphore') {
    const apiKey = (process.env.SEMAPHORE_API_KEY || '').trim();
    const senderName = process.env.SEMAPHORE_SENDER_NAME || 'SEMAPHORE';
    if (!apiKey) {
      if (isDemoFallbackEnabled()) return demoResult();
      const err = new Error(
        'SMS delivery is not configured on the server yet. Please set SEMAPHORE_API_KEY (or configure Twilio/Webhook) in backend/.env and restart the server.'
      );
      err.statusCode = 503;
      throw err;
    }

    const body = new URLSearchParams({
      apikey: apiKey,
      number: toNumber,
      message,
      sendername: senderName
    });

    const resp = await fetch('https://api.semaphore.co/api/v4/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });

    if (!resp.ok) {
      const txt = await resp.text();
      const err = new Error(`Failed to send SMS via Semaphore: ${txt || resp.statusText}`);
      err.statusCode = 502;
      throw err;
    }
    return { deliveryMode: 'live' };
  }

  if (provider === 'twilio') {
    const sid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
    const token = (process.env.TWILIO_AUTH_TOKEN || '').trim();
    const fromNumber = (process.env.TWILIO_FROM_NUMBER || '').trim();
    if (!sid || !token || !fromNumber) {
      if (isDemoFallbackEnabled()) return demoResult();
      const err = new Error(
        'Twilio SMS credentials are not configured in backend/.env (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER).'
      );
      err.statusCode = 503;
      throw err;
    }

    const auth = Buffer.from(`${sid}:${token}`).toString('base64');
    const body = new URLSearchParams({
      To: toNumber,
      From: fromNumber,
      Body: message
    });

    const resp = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body: body.toString()
    });

    if (!resp.ok) {
      const txt = await resp.text();
      const err = new Error(`Failed to send SMS via Twilio: ${txt || resp.statusText}`);
      err.statusCode = 502;
      throw err;
    }
    return { deliveryMode: 'live' };
  }

  if (provider === 'webhook') {
    const webhookUrl = (process.env.SMS_WEBHOOK_URL || '').trim();
    const webhookKey = (process.env.SMS_WEBHOOK_API_KEY || '').trim();
    if (!webhookUrl) {
      if (isDemoFallbackEnabled()) return demoResult();
      const err = new Error('SMS_WEBHOOK_URL is not configured in backend/.env.');
      err.statusCode = 503;
      throw err;
    }

    const resp = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(webhookKey ? { Authorization: `Bearer ${webhookKey}` } : {})
      },
      body: JSON.stringify({ to: toNumber, message, code })
    });

    if (!resp.ok) {
      const txt = await resp.text();
      const err = new Error(`Failed to send SMS via webhook: ${txt || resp.statusText}`);
      err.statusCode = 502;
      throw err;
    }
    return { deliveryMode: 'live' };
  }

  if (isDemoFallbackEnabled()) return demoResult();

  const err = new Error(`Unsupported SMS_PROVIDER '${provider}' configured in backend/.env.`);
  err.statusCode = 500;
  throw err;
}

module.exports = {
  maskEmail,
  maskPhone,
  sendEmailOTP,
  sendSmsOTP
};
