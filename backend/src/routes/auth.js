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
const { maskEmail, maskPhone, sendEmailOTP, sendSmsOTP } = require('../utils/otpDelivery');

const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_key_for_barangay_budget';
const MAX_LOGIN_ATTEMPTS = 3;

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
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'resident-id-' + uniqueSuffix + path.extname(file.originalname));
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
    hasPhone: Boolean(user.contact && user.contact.trim()),
    maskedEmail: maskEmail(user.email),
    maskedPhone: maskPhone(user.contact),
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
        message: 'Account locked after 3 failed login attempts. You must change your password via verification code sent to your registered mobile number or email.'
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
          message: 'Maximum 3 login attempts reached. Your account is now locked. Please change your password using your registered email or mobile number.'
        });
      }

      const attemptsRemaining = MAX_LOGIN_ATTEMPTS - nextAttempts;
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
      { id: user.id, username: user.username, role: user.role },
      JWT_SECRET,
      { expiresIn: '8h' }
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

// POST /api/auth/forgot-password/lookup
router.post('/forgot-password/lookup', (req, res) => {
  const { username } = req.body;
  if (!username || !username.trim()) {
    return res.status(400).json({ message: 'Username is required.' });
  }

  try {
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
    if (!user) {
      return res.status(404).json({ message: 'Account not found. Please check your username.' });
    }
    res.json(buildRecoveryInfo(user));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error looking up account recovery options.' });
  }
});

// POST /api/auth/forgot-password/send-code
router.post('/forgot-password/send-code', async (req, res) => {
  const { username, channel } = req.body;

  if (!username || !['email', 'sms'].includes(channel)) {
    return res.status(400).json({ message: 'Username and a valid delivery channel (email or sms) are required.' });
  }

  try {
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
    if (!user) {
      return res.status(404).json({ message: 'Account not found.' });
    }

    const destination = channel === 'email' ? (user.email || '').trim() : (user.contact || '').trim();
    if (!destination) {
      return res.status(400).json({
        message: channel === 'email'
          ? 'No registered email address is saved on this account. Please contact an administrator to update your email or use your mobile number.'
          : 'No registered mobile number is saved on this account. Please contact an administrator or use your email.'
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = bcrypt.hashSync(code, 10);

    // Invalidate previous unused codes for this user
    db.prepare('UPDATE password_reset_codes SET used = 1 WHERE user_id = ? AND used = 0').run(user.id);

    const insertRes = db.prepare(`
      INSERT INTO password_reset_codes (user_id, channel, destination, code_hash, expires_at)
      VALUES (?, ?, ?, ?, datetime('now', '+10 minutes'))
    `).run(user.id, channel, destination, codeHash);

    const codeId = insertRes.lastInsertRowid;

    let deliveryResult;
    try {
      if (channel === 'email') {
        deliveryResult = await sendEmailOTP(destination, user.full_name, code);
      } else {
        deliveryResult = await sendSmsOTP(destination, user.full_name, code);
      }
    } catch (deliveryErr) {
      // Remove the code record if real delivery failed so user gets an accurate failure notice
      db.prepare('DELETE FROM password_reset_codes WHERE id = ?').run(codeId);
      console.error('OTP delivery failed:', deliveryErr.message);
      return res.status(deliveryErr.statusCode || 500).json({
        message: deliveryErr.message || 'Failed to deliver verification code.'
      });
    }

    logAudit(user.id, 'PASSWORD_RESET_CODE_SENT', 'users', user.id, `Sent password reset verification code via ${channel} (${deliveryResult?.deliveryMode || 'live'})`, req.ip);

    res.json({
      message: channel === 'email'
        ? `Verification code sent to ${maskEmail(destination)}.`
        : `Verification code sent to ${maskPhone(destination)}.`,
      channel,
      maskedDestination: channel === 'email' ? maskEmail(destination) : maskPhone(destination),
      deliveryMode: deliveryResult?.deliveryMode || 'live',
      ...(deliveryResult?.deliveryMode === 'demo'
        ? {
            devCode: deliveryResult.devCode,
            previewUrl: deliveryResult.previewUrl || null
          }
        : {})
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error while sending verification code.' });
  }
});

// POST /api/auth/forgot-password/reset
router.post('/forgot-password/reset', (req, res) => {
  const { username, code, new_password } = req.body;

  if (!username || !code || !new_password) {
    return res.status(400).json({ message: 'Username, verification code, and new password are required.' });
  }

  if (String(new_password).length < 6) {
    return res.status(400).json({ message: 'New password must be at least 6 characters long.' });
  }

  try {
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username.trim());
    if (!user) {
      return res.status(404).json({ message: 'Account not found.' });
    }

    const record = db.prepare(`
      SELECT * FROM password_reset_codes
      WHERE user_id = ? AND used = 0 AND expires_at > datetime('now')
      ORDER BY id DESC LIMIT 1
    `).get(user.id);

    if (!record) {
      return res.status(400).json({ message: 'Verification code is invalid or has expired. Please request a new code.' });
    }

    if ((record.attempts || 0) >= 5) {
      db.prepare('UPDATE password_reset_codes SET used = 1 WHERE id = ?').run(record.id);
      return res.status(400).json({ message: 'Too many invalid verification attempts. Please request a new code.' });
    }

    const isCodeValid = bcrypt.compareSync(String(code).trim(), record.code_hash);
    if (!isCodeValid) {
      db.prepare('UPDATE password_reset_codes SET attempts = attempts + 1 WHERE id = ?').run(record.id);
      return res.status(400).json({ message: 'Incorrect verification code. Please check the code and try again.' });
    }

    const hashedPassword = bcrypt.hashSync(new_password, 10);

    db.transaction(() => {
      db.prepare('UPDATE users SET password = ?, failed_login_attempts = 0, is_locked = 0 WHERE id = ?')
        .run(hashedPassword, user.id);
      db.prepare('UPDATE password_reset_codes SET used = 1 WHERE id = ?').run(record.id);
    })();

    logAudit(user.id, 'PASSWORD_RESET', 'users', user.id, `Password changed and account unlocked via ${record.channel} verification`, req.ip);

    res.json({ message: 'Password updated and account unlocked! You can now login with your new password.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Server error while resetting password.' });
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

  try {
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    if (existing) {
      fs.unlinkSync(req.file.path);
      return res.status(400).json({ message: 'Username is already taken.' });
    }

    const hashedPassword = bcrypt.hashSync(password, 10);
    const validIdPath = req.file.filename;

    const stmt = db.prepare(`
      INSERT INTO users (username, password, full_name, role, status, address, contact, email, valid_id_path)
      VALUES (?, ?, ?, 'resident', 'pending', ?, ?, ?, ?)
    `);

    const result = stmt.run(username, hashedPassword, full_name, address, contact, email ? email.trim() : null, validIdPath);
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

// GET /api/auth/me
router.get('/me', authenticateToken, (req, res) => {
  res.json({ user: req.user });
});

module.exports = router;
