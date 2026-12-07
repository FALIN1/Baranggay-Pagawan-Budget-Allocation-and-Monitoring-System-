const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { db, logAudit, notifyAdmins } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const { maskEmail, isSmtpConfigured, sendEmailOTP } = require('../utils/otpDelivery');
const { getJwtSecret, validatePasswordStrength, sanitizePlainText } = require('../config/security');
const { scanAndValidateUploadedFile } = require('../utils/fileScanner');
const { SUPPORTING_ALLOWED_EXTS } = require('../utils/attachments');

const MAX_LOGIN_ATTEMPTS = 3;
const OTP_EXPIRY_MINUTES = 5;
const OTP_RESEND_COOLDOWN_SECONDS = 60;
const MAX_OTP_ATTEMPTS = 5;

// Tracks per-email request timestamps in memory to enforce a 60s cooldown uniformly without leaking account existence
const emailResendCooldowns = new Map();

// Setup multer storage for resident registration ID upload
const uploadsDir = path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const randomId = crypto.randomBytes(16).toString('hex');
    cb(null, `resident-id-${Date.now()}-${randomId}${ext}`);
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    const allowedTypes = ['.png', '.jpg', '.jpeg', '.pdf'];
    const ext = path.extname(file.originalname).toLowerCase();
    if (allowedTypes.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only PNG, JPG, JPEG, and PDF are allowed.'));
    }
  }
});

function buildRecoveryInfo(user) {
  return {
    username: user.username,
    hasEmail: Boolean(user.email && user.email.trim()),
    maskedEmail: maskEmail(user.email),
    isLocked: Boolean(user.is_locked)
  };
}

// POST /api/auth/login
router.post('/login', (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ message: 'Username and password are required.' });
  }

  try {
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
    
    if (!user) {
      logAudit(null, 'USER_LOGIN_FAILED', 'users', null, `Failed login attempt for unknown username: ${sanitizePlainText(username, 64)}`, req.ip);
      return res.status(401).json({ message: 'Invalid username or password.' });
    }

    if (user.status === 'pending') {
      return res.status(403).json({ message: 'Your account is pending approval by the Barangay Captain or Treasurer.' });
    }

    if (user.status === 'suspended') {
      return res.status(403).json({ message: 'Your account has been suspended. Please contact the administrator.' });
    }

    if (user.is_locked === 1 || (user.failed_login_attempts || 0) >= MAX_LOGIN_ATTEMPTS) {
      return res.status(423).json({
        locked: true,
        attemptsRemaining: 0,
        ...buildRecoveryInfo(user),
        message: 'Account locked after 3 failed login attempts. Reset your password using your registered email address.'
      });
    }

    const isMatch = bcrypt.compareSync(password, user.password);
    if (!isMatch) {
      const nextAttempts = (user.failed_login_attempts || 0) + 1;
      const shouldLock = nextAttempts >= MAX_LOGIN_ATTEMPTS;

      db.prepare('UPDATE users SET failed_login_attempts = ?, is_locked = ? WHERE id = ?')
        .run(nextAttempts, shouldLock ? 1 : 0, user.id);

      if (shouldLock) {
        logAudit(user.id, 'USER_LOCKED', 'users', user.id, `Account locked after ${MAX_LOGIN_ATTEMPTS} failed login attempts`, req.ip);
        return res.status(423).json({
          locked: true,
          attemptsRemaining: 0,
          ...buildRecoveryInfo({ ...user, is_locked: 1 }),
          message: 'Maximum 3 login attempts reached. Your account is now locked. Reset your password via your registered email address.'
        });
      }

      const attemptsRemaining = MAX_LOGIN_ATTEMPTS - nextAttempts;
      logAudit(user.id, 'USER_LOGIN_FAILED', 'users', user.id, `Failed login attempt ${nextAttempts}/${MAX_LOGIN_ATTEMPTS} for ${user.username}`, req.ip);
      return res.status(401).json({
        locked: false,
        attemptsRemaining,
        message: `Invalid username or password. ${attemptsRemaining} attempt${attemptsRemaining === 1 ? '' : 's'} remaining before account lock.`
      });
    }

    // Successful login: reset failed attempts counter
    if ((user.failed_login_attempts || 0) > 0 || user.is_locked) {
      db.prepare('UPDATE users SET failed_login_attempts = 0, is_locked = 0 WHERE id = ?').run(user.id);
    }

    const token = jwt.sign(
      {
        id: user.id,
        username: user.username,
        role: user.role,
        tv: Number(user.token_version || 0),
        jti: crypto.randomUUID()
      },
      getJwtSecret(),
      { expiresIn: process.env.JWT_EXPIRES_IN || '8h' }
    );

    // Log the successful login audit
    logAudit(user.id, 'USER_LOGIN', 'users', user.id, `User ${user.username} logged in successfully`, req.ip);

    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        full_name: user.full_name,
        role: user.role,
        status: user.status,
        email: user.email || '',
        contact: user.contact || ''
      }
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error during login.' });
  }
});

// Helper: resolve account by email or username
function findUserByEmailOrUsername(email, username) {
  if (email && String(email).trim()) {
    return db.prepare('SELECT * FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) ORDER BY id ASC LIMIT 1').get(String(email).trim());
  }
  if (username && String(username).trim()) {
    return db.prepare('SELECT * FROM users WHERE username = ?').get(String(username).trim());
  }
  return null;
}

// Helper: verify latest active OTP for a user with attempt limiting & expiry check
function verifyLatestOtpForUser(user, rawCode) {
  if (!user) {
    return { valid: false, status: 400, message: 'Verification code is invalid or has expired. Please request a new code.' };
  }

  const record = db.prepare(`
    SELECT * FROM password_reset_codes
    WHERE user_id = ? AND channel = 'email' AND used = 0 AND expires_at > datetime('now')
    ORDER BY id DESC LIMIT 1
  `).get(user.id);

  if (!record) {
    return { valid: false, status: 400, message: 'Verification code is invalid or has expired. Please request a new code.' };
  }

  if ((record.attempts || 0) >= MAX_OTP_ATTEMPTS) {
    db.prepare('UPDATE password_reset_codes SET used = 1 WHERE id = ?').run(record.id);
    return { valid: false, status: 429, message: 'Too many invalid verification attempts. Please request a new verification code.' };
  }

  const isCodeValid = bcrypt.compareSync(String(rawCode).trim(), record.code_hash);
  if (!isCodeValid) {
    const nextAttempts = (record.attempts || 0) + 1;
    const exhausted = nextAttempts >= MAX_OTP_ATTEMPTS;
    db.prepare('UPDATE password_reset_codes SET attempts = ?, used = CASE WHEN ? = 1 THEN 1 ELSE used END WHERE id = ?')
      .run(nextAttempts, exhausted ? 1 : 0, record.id);

    if (exhausted) {
      return { valid: false, status: 429, message: 'Maximum verification attempts exceeded. Please request a new verification code.' };
    }
    return {
      valid: false,
      status: 400,
      message: `Incorrect verification code. ${MAX_OTP_ATTEMPTS - nextAttempts} attempt(s) remaining.`
    };
  }

  return { valid: true, record };
}

// Shared handler: generate, hash, store (5-min expiry), and send 6-digit OTP via Gmail SMTP
async function handleOtpRequest(req, res, { emailInput, usernameInput }) {
  const emailTrimmed = emailInput ? String(emailInput).trim() : '';
  let user = null;
  let targetEmail = emailTrimmed;

  if (emailTrimmed) {
    if (!/^\S+@\S+\.\S+$/.test(emailTrimmed)) {
      return res.status(400).json({ message: 'Please enter a valid email address.' });
    }
    user = db.prepare('SELECT * FROM users WHERE LOWER(TRIM(email)) = LOWER(TRIM(?)) ORDER BY id ASC LIMIT 1').get(emailTrimmed);
  } else if (usernameInput && String(usernameInput).trim()) {
    user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(usernameInput).trim());
    targetEmail = user && user.email ? user.email.trim() : '';
  } else {
    return res.status(400).json({ message: 'Registered email address is required.' });
  }

  if (!isSmtpConfigured()) {
    return res.status(503).json({
      message: 'Gmail SMTP is not configured on the server yet. Set SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, and SMTP_PASS (Google App Password) in backend/.env and restart the server.'
    });
  }

  const cooldownKey = (targetEmail || `user:${String(usernameInput || '').trim().toLowerCase()}`).toLowerCase();
  const nowMs = Date.now();
  const lastSentMs = emailResendCooldowns.get(cooldownKey) || 0;
  let remainingSeconds = Math.ceil((OTP_RESEND_COOLDOWN_SECONDS * 1000 - (nowMs - lastSentMs)) / 1000);

  if (user && remainingSeconds <= 0) {
    const recentDbRow = db.prepare(`
      SELECT CAST((strftime('%s', 'now') - strftime('%s', created_at)) AS INTEGER) AS elapsed_sec
      FROM password_reset_codes
      WHERE user_id = ? AND channel = 'email'
      ORDER BY id DESC LIMIT 1
    `).get(user.id);
    if (recentDbRow && typeof recentDbRow.elapsed_sec === 'number' && recentDbRow.elapsed_sec < OTP_RESEND_COOLDOWN_SECONDS) {
      remainingSeconds = OTP_RESEND_COOLDOWN_SECONDS - recentDbRow.elapsed_sec;
    }
  }

  if (remainingSeconds > 0) {
    return res.status(429).json({
      message: `Please wait ${remainingSeconds} second(s) before requesting another verification code.`,
      retryAfter: remainingSeconds
    });
  }

  const genericSuccessMessage = 'If an account is registered with that email address, a 6-digit verification code has been sent via Gmail SMTP.';

  // Set cooldown upfront regardless of account existence to prevent email enumeration via timing/429
  emailResendCooldowns.set(cooldownKey, nowMs);

  if (!user || !user.email || !user.email.trim()) {
    return res.json({
      message: genericSuccessMessage,
      cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
      expiresInMinutes: OTP_EXPIRY_MINUTES
    });
  }

  const destination = user.email.trim();
  const code = String(crypto.randomInt(100000, 1000000));
  const codeHash = bcrypt.hashSync(code, 10);

  // Invalidate any previous unused OTPs for this user
  db.prepare('UPDATE password_reset_codes SET used = 1 WHERE user_id = ? AND used = 0').run(user.id);

  const insertRes = db.prepare(`
    INSERT INTO password_reset_codes (user_id, channel, destination, code_hash, expires_at)
    VALUES (?, 'email', ?, ?, datetime('now', '+5 minutes'))
  `).run(user.id, destination, codeHash);

  const codeId = insertRes.lastInsertRowid;

  try {
    await sendEmailOTP(destination, user.full_name, code);
  } catch (deliveryErr) {
    db.prepare('DELETE FROM password_reset_codes WHERE id = ?').run(codeId);
    emailResendCooldowns.delete(cooldownKey);
    console.error('Gmail SMTP OTP delivery failed:', deliveryErr.message);
    return res.status(deliveryErr.statusCode || 502).json({
      message: 'Failed to send verification email via Gmail SMTP. Please verify your Gmail SMTP configuration and try again.'
    });
  }

  logAudit(user.id, 'PASSWORD_RESET_CODE_SENT', 'users', user.id, `Sent 5-minute password reset OTP via Gmail SMTP to ${maskEmail(destination)}`, req.ip);

  return res.json({
    message: genericSuccessMessage,
    cooldownSeconds: OTP_RESEND_COOLDOWN_SECONDS,
    expiresInMinutes: OTP_EXPIRY_MINUTES
  });
}

// POST /api/auth/forgot-password/request - Email-only OTP request via Gmail SMTP
router.post('/forgot-password/request', async (req, res) => {
  try {
    return await handleOtpRequest(req, res, { emailInput: req.body?.email });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: 'Server error while processing password reset request.' });
  }
});

// POST /api/auth/forgot-password/send-code - Email-only OTP request (supports locked-account recovery)
router.post('/forgot-password/send-code', async (req, res) => {
  try {
    return await handleOtpRequest(req, res, { emailInput: req.body?.email, usernameInput: req.body?.username });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: 'Server error while sending verification code.' });
  }
});

// POST /api/auth/forgot-password/verify-otp - Verify 6-digit OTP before resetting password
router.post('/forgot-password/verify-otp', (req, res) => {
  const { email, username, code } = req.body || {};

  if ((!email && !username) || !code || !/^\d{6}$/.test(String(code).trim())) {
    return res.status(400).json({ message: 'Valid email address and 6-digit verification code are required.' });
  }

  try {
    const user = findUserByEmailOrUsername(email, username);
    const result = verifyLatestOtpForUser(user, code);
    if (!result.valid) {
      return res.status(result.status).json({ message: result.message });
    }

    return res.json({
      verified: true,
      message: 'Verification code confirmed. You may now set a new password.'
    });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: 'Server error while verifying code.' });
  }
});

// POST /api/auth/forgot-password/reset - Verify OTP, consume once, and update password securely
router.post('/forgot-password/reset', (req, res) => {
  const { email, username, code, new_password } = req.body || {};

  if ((!email && !username) || !code || !new_password) {
    return res.status(400).json({ message: 'Registered email, 6-digit verification code, and new password are required.' });
  }

  const pwError = validatePasswordStrength(new_password);
  if (pwError) {
    return res.status(400).json({ message: pwError });
  }

  try {
    const user = findUserByEmailOrUsername(email, username);
    const result = verifyLatestOtpForUser(user, code);
    if (!result.valid) {
      return res.status(result.status).json({ message: result.message });
    }

    const hashedPassword = bcrypt.hashSync(new_password, 12);

    db.transaction(() => {
      db.prepare('UPDATE users SET password = ?, failed_login_attempts = 0, is_locked = 0, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?')
        .run(hashedPassword, user.id);
      db.prepare('UPDATE password_reset_codes SET used = 1 WHERE id = ?').run(result.record.id);
    })();

    logAudit(user.id, 'PASSWORD_RESET', 'users', user.id, 'Password changed and account unlocked via Gmail SMTP OTP verification', req.ip);

    return res.json({ message: 'Password updated successfully! You can now log in with your new password.' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ message: 'Server error while resetting password.' });
  }
});

// POST /api/auth/register (Resident self-registration)
router.post('/register', upload.single('valid_id'), (req, res) => {
  const { username, password, full_name, address, contact, email } = req.body;

  if (!username || !password || !full_name || !address || !contact) {
    if (req.file) {
      fs.unlinkSync(req.file.path);
    }
    return res.status(400).json({ message: 'All registration fields are required.' });
  }

  if (!req.file) {
    return res.status(400).json({ message: 'Valid ID upload is required for registration.' });
  }

  const pwError = validatePasswordStrength(password);
  if (pwError) {
    if (fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    return res.status(400).json({ message: pwError });
  }

  const scanResult = scanAndValidateUploadedFile(req.file, { allowedExts: SUPPORTING_ALLOWED_EXTS });
  if (!scanResult.safe) {
    logAudit(null, 'SECURITY_FILE_QUARANTINED', 'users', null, `Quarantined invalid registration ID upload: ${scanResult.reason}`, req.ip);
    return res.status(400).json({ message: `Uploaded Valid ID rejected by security scan: ${scanResult.reason}` });
  }

  try {
    const cleanUsername = sanitizePlainText(username, 64);
    const cleanFullName = sanitizePlainText(full_name, 120);
    const cleanAddress = sanitizePlainText(address, 255);
    const cleanContact = sanitizePlainText(contact, 40);
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(cleanUsername);
    if (existing) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ message: 'Username is already taken.' });
    }

    const hashedPassword = bcrypt.hashSync(password, 12);
    const validIdPath = req.file.filename;

    const stmt = db.prepare(`
      INSERT INTO users (username, password, full_name, role, status, address, contact, email, valid_id_path)
      VALUES (?, ?, ?, 'resident', 'pending', ?, ?, ?, ?)
    `);

    const result = stmt.run(cleanUsername, hashedPassword, cleanFullName, cleanAddress, cleanContact, email ? email.trim() : null, validIdPath);
    const newUserId = result.lastInsertRowid;

    // Send notifications to Captain & Treasurer
    notifyAdmins(
      `New resident registration: ${full_name} (${username}) requires approval.`,
      'approval',
      ['captain', 'treasurer']
    );

    // Audit log
    logAudit(newUserId, 'USER_REGISTER', 'users', newUserId, `Resident registered: ${username}, pending approval`, req.ip);

    res.status(201).json({
      message: 'Registration successful! Your account is pending approval by the admin.'
    });

  } catch (err) {
    console.error(err);
    if (req.file && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    res.status(500).json({ message: 'Server error during registration.' });
  }
});

// POST /api/auth/logout - revoke current JWT server-side
router.post('/logout', authenticateToken, (req, res) => {
  try {
    if (req.tokenJti) {
      const expIso = req.tokenExp
        ? new Date(req.tokenExp * 1000).toISOString().slice(0, 19).replace('T', ' ')
        : new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
      db.prepare('INSERT OR IGNORE INTO revoked_tokens (jti, user_id, expires_at) VALUES (?, ?, ?)').run(req.tokenJti, req.user.id, expIso);
      db.prepare("DELETE FROM revoked_tokens WHERE expires_at < datetime('now')").run();
    }
    logAudit(req.user.id, 'USER_LOGOUT', 'users', req.user.id, `User ${req.user.username} logged out`, req.ip);
    res.json({ message: 'Logged out successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error logging out.' });
  }
});

// GET /api/auth/me
router.get('/me', authenticateToken, (req, res) => {
  res.json({ user: req.user });
});

module.exports = router;
