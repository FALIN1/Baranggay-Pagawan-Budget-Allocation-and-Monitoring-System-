const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const { maskEmail, sendEmailOTP } = require('../utils/otpDelivery');
const { scanAndValidateUploadedFile, securityBlockedWarning } = require('../utils/fileScanner');
const { DEFAULT_BUCKET } = require('../utils/storage');
const { processAndStoreRedactedDocument } = require('../utils/attachments');
const {
  ROLES,
  getRoleLabel,
  getJwtSecret,
  getCreatorBootstrapSecret,
  timingSafeSecretEqual,
  validatePasswordStrength,
  sanitizePlainText
} = require('../config/security');

const VALID_ID_ALLOWED_EXTS = new Set(['.jpg', '.jpeg', '.png', '.pdf']);
const VALID_ID_ALLOWED_MIMES = new Set(['image/jpeg', 'image/png', 'application/pdf', 'application/x-pdf']);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    if (!VALID_ID_ALLOWED_EXTS.has(ext)) {
      return cb(new Error('Invalid Valid ID file type. Only JPG, JPEG, PNG, and PDF are allowed.'));
    }
    if (mime && mime !== 'application/octet-stream' && !VALID_ID_ALLOWED_MIMES.has(mime)) {
      return cb(new Error('Invalid Valid ID MIME type. Only JPG, JPEG, PNG, and PDF are allowed.'));
    }
    cb(null, true);
  }
});

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function hashOtpCode(userId, code) {
  return crypto
    .createHmac('sha256', getJwtSecret())
    .update(`${userId}:${String(code).trim()}`)
    .digest('hex');
}

// GET /api/auth/creator/status - returns whether the single Creator account has been initialized
router.get('/creator/status', async (req, res) => {
  try {
    const existing = await db.get('SELECT id FROM users WHERE role = $1 LIMIT 1', [ROLES.CREATOR]);
    res.json({ initialized: Boolean(existing) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Unable to check system initialization status.' });
  }
});

// POST /api/auth/creator/bootstrap - one-time secure Creator initialization
router.post('/creator/bootstrap', async (req, res) => {
  const { bootstrap_secret, full_name, username, email, password, confirm_password } = req.body;

  try {
    const existingCreator = await db.get('SELECT id FROM users WHERE role = $1 LIMIT 1', [ROLES.CREATOR]);
    if (existingCreator) {
      await logAudit(null, 'CREATOR_BOOTSTRAP_BLOCKED', 'users', existingCreator.id, 'Blocked attempt to re-initialize Creator account', req.ip);
      return res.status(403).json({ message: 'Creator account has already been initialized. Initial setup is permanently disabled.' });
    }

    const configuredSecret = getCreatorBootstrapSecret();
    if (!configuredSecret) {
      return res.status(503).json({ message: 'Creator bootstrap secret is not configured securely on the server.' });
    }

    if (!timingSafeSecretEqual(bootstrap_secret, configuredSecret)) {
      await logAudit(null, 'CREATOR_BOOTSTRAP_FAILED', 'users', null, 'Invalid Creator bootstrap secret attempt', req.ip);
      return res.status(403).json({ message: 'Invalid bootstrap secret.' });
    }

    const cleanName = sanitizePlainText(full_name, 120);
    const cleanUsername = sanitizePlainText(username, 60);
    const cleanEmail = sanitizePlainText(email, 160).toLowerCase();

    if (!cleanName || !cleanUsername || !cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return res.status(400).json({ message: 'Full name, username, and a valid email address are required.' });
    }
    if (confirm_password !== undefined && password !== confirm_password) {
      return res.status(400).json({ message: 'Passwords do not match.' });
    }

    const pwError = validatePasswordStrength(password);
    if (pwError) {
      return res.status(400).json({ message: pwError });
    }

    const dup = await db.get(
      'SELECT id FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2) LIMIT 1',
      [cleanUsername, cleanEmail]
    );
    if (dup) {
      return res.status(409).json({ message: 'Username or email is already in use.' });
    }

    const hashedPassword = await bcrypt.hash(String(password), 12);
    const created = await db.withTransaction(async (tx) => {
      const again = await tx.get('SELECT id FROM users WHERE role = $1 LIMIT 1', [ROLES.CREATOR]);
      if (again) {
        const err = new Error('Creator account has already been initialized.');
        err.statusCode = 403;
        throw err;
      }
      const resInsert = await tx.run(
        `INSERT INTO users (username, password, full_name, role, status, email)
         VALUES ($1, $2, $3, $4, 'active', $5)
         RETURNING id, username, full_name, role, status, email`,
        [cleanUsername, hashedPassword, cleanName, ROLES.CREATOR, cleanEmail]
      );
      return resInsert.rows[0];
    });

    await logAudit(created.id, 'CREATOR_INITIALIZED', 'users', created.id, `Creator account "${created.username}" initialized`, req.ip);
    res.status(201).json({
      message: 'Creator account initialized successfully. You may now sign in.',
      user: { ...created, role_label: getRoleLabel(created.role) }
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ message: err.message });
    }
    console.error(err);
    res.status(500).json({ message: 'Failed to initialize Creator account.' });
  }
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
  const { username, password } = req.body;
  const cleanUsername = sanitizePlainText(username, 120);

  if (!cleanUsername || !password) {
    return res.status(400).json({ message: 'Username and password are required.' });
  }

  try {
    const user = await db.get(
      'SELECT * FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($1) LIMIT 1',
      [cleanUsername]
    );

    if (!user) {
      await logAudit(null, 'FAILED_LOGIN', 'users', null, `Unknown login identifier "${cleanUsername}"`, req.ip);
      return res.status(401).json({ message: 'Invalid username or password.' });
    }

    if (user.is_locked) {
      await logAudit(user.id, 'LOCKED_LOGIN_ATTEMPT', 'users', user.id, `Locked account "${user.username}" attempted login`, req.ip);
      return res.status(423).json({
        message: 'Account locked due to 3 consecutive failed login attempts. Please reset your password via Email OTP or contact an administrator.'
      });
    }

    if (user.status === 'pending') {
      return res.status(403).json({ message: 'Your account is pending verification by Barangay Officials.' });
    }

    if (user.status === 'suspended') {
      await logAudit(user.id, 'SUSPENDED_LOGIN_ATTEMPT', 'users', user.id, `Suspended account "${user.username}" attempted login`, req.ip);
      return res.status(403).json({
        code: 'ACCOUNT_SUSPENDED',
        message: 'Your account has been temporarily suspended. Please visit the Barangay Office to inquire about the reason for your suspension or submit an appeal to request account restoration.'
      });
    }

    if (user.status === 'deleted') {
      await logAudit(user.id, 'DELETED_LOGIN_ATTEMPT', 'users', user.id, `Deleted account "${user.username}" attempted login`, req.ip);
      return res.status(403).json({
        code: 'ACCOUNT_DELETED',
        message: 'Your account has been deleted and is no longer accessible. Please contact the Barangay Office if you believe this action was made in error.'
      });
    }

    if (user.status === 'replaced') {
      return res.status(403).json({ message: `Your account is ${user.status}. Please contact the System Creator or Barangay Captain.` });
    }

    const isMatch = await bcrypt.compare(String(password), user.password);

    if (!isMatch) {
      const upd = await db.get(
        `UPDATE users
         SET failed_login_attempts = COALESCE(failed_login_attempts, 0) + 1,
             is_locked = (COALESCE(failed_login_attempts, 0) + 1 >= 3)
         WHERE id = $1
         RETURNING failed_login_attempts, is_locked`,
        [user.id]
      );
      const attempts = Number(upd?.failed_login_attempts || 1);
      const shouldLock = Boolean(upd?.is_locked) || attempts >= 3;

      await logAudit(user.id, 'FAILED_LOGIN', 'users', user.id, `Failed login attempt (${attempts}/3) for "${user.username}"`, req.ip);

      if (shouldLock) {
        return res.status(423).json({
          message: 'Account has been locked after 3 failed login attempts. Please recover your password via Email OTP.'
        });
      }

      return res.status(401).json({
        message: `Invalid username or password. (${3 - attempts} attempt${3 - attempts === 1 ? '' : 's'} remaining before lockout)`
      });
    }

    await db.run('UPDATE users SET failed_login_attempts = 0, is_locked = FALSE WHERE id = $1', [user.id]);

    const jti = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
    const token = jwt.sign(
      {
        id: user.id,
        username: user.username,
        role: user.role,
        full_name: user.full_name,
        tv: Number(user.token_version || 0),
        jti
      },
      getJwtSecret(),
      { expiresIn: '8h' }
    );

    await logAudit(user.id, 'USER_LOGIN', 'users', user.id, `User "${user.username}" (${getRoleLabel(user.role)}) logged in`, req.ip);

    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        full_name: user.full_name,
        role: user.role,
        role_label: getRoleLabel(user.role),
        email: user.email,
        address: user.address,
        contact: user.contact,
        status: user.status
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ message: 'Server error during login.' });
  }
});

// POST /api/auth/logout - server-side JWT revocation persisted in PostgreSQL
router.post('/logout', authenticateToken, async (req, res) => {
  try {
    if (req.tokenJti) {
      const expDate = req.tokenExp ? new Date(req.tokenExp * 1000).toISOString() : new Date(Date.now() + 8 * 3600 * 1000).toISOString();
      await db.run(
        'INSERT INTO revoked_tokens (jti, user_id, expires_at) VALUES ($1, $2, $3) ON CONFLICT (jti) DO NOTHING',
        [req.tokenJti, req.user.id, expDate]
      );
    }
    await logAudit(req.user.id, 'USER_LOGOUT', 'users', req.user.id, `User "${req.user.username}" logged out`, req.ip);
    res.json({ message: 'Logged out successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error logging out.' });
  }
});

// POST /api/auth/register - public registration for Residents ONLY
router.post('/register', upload.single('valid_id'), async (req, res) => {
  const { username, password, full_name, address, contact, email, role } = req.body;

  // Reject any attempt to register as Creator or Barangay Administrator
  if (role && String(role).trim().toLowerCase() !== ROLES.RESIDENT) {
    await logAudit(null, 'PRIVILEGE_ESCALATION_BLOCKED', 'users', null, `Blocked public registration attempt with role "${role}"`, req.ip);
    return res.status(403).json({
      message: 'Public registration is restricted to Residents only. Administrative accounts require a Creator invitation.'
    });
  }

  const cleanUsername = sanitizePlainText(username, 60);
  const cleanName = sanitizePlainText(full_name, 120);
  const cleanAddress = sanitizePlainText(address, 255);
  const cleanContact = sanitizePlainText(contact, 40);
  const cleanEmail = sanitizePlainText(email, 160).toLowerCase();

  if (!cleanUsername || !password || !cleanName || !cleanEmail) {
    return res.status(400).json({ message: 'Username, password, full name, and email are required.' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ message: 'Valid email address is required.' });
  }

  const pwError = validatePasswordStrength(password);
  if (pwError) {
    return res.status(400).json({ message: pwError });
  }

  if (!req.file) {
    return res.status(400).json({ message: 'Valid ID upload is required for resident registration.' });
  }

  const scan = scanAndValidateUploadedFile(req.file, { allowedExts: VALID_ID_ALLOWED_EXTS });
  if (!scan.safe && !scan.blocked) {
    await logAudit(null, 'SECURITY_FILE_REJECTED', 'users', null, `Blocked resident ID upload: ${scan.reason}`, req.ip);
    return res.status(400).json({ message: `Valid ID rejected: ${scan.reason}` });
  }

  try {
    const existing = await db.get(
      'SELECT id FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2) LIMIT 1',
      [cleanUsername, cleanEmail]
    );
    if (existing) {
      return res.status(409).json({ message: 'Username or email is already registered.' });
    }

    const ext = path.extname(req.file.originalname || '.jpg').toLowerCase();
    const mime = scan.ext === '.pdf' ? 'application/pdf' : scan.ext === '.png' ? 'image/png' : 'image/jpeg';
    const stored = await processAndStoreRedactedDocument({
      buffer: scan.buffer || req.file.buffer,
      originalBuffer: scan.originalBuffer || req.file.buffer || undefined,
      // STRICT ORIGINAL-CONTENT RULE: active-content ID preserved privately
      // as quarantined; no served copy is generated or stored for the user.
      securityBlocked: Boolean(scan.blocked),
      securityActions: scan.sanitizedActions || [],
      originalFilename: req.file.originalname || `resident-id${ext}`,
      mimeType: mime,
      title: `Resident Valid ID (${cleanUsername})`,
      folderPrefix: 'resident-ids',
      bucket: DEFAULT_BUCKET
    });

    if (stored.securityBlocked) {
      if (stored.originalFilePath) {
        const { deletePrivateObject } = require('../utils/storage');
        await deletePrivateObject(stored.originalFilePath, DEFAULT_BUCKET).catch(() => {});
      }
      await logAudit(null, 'SECURITY_FILE_BLOCKED', 'users', null, `Rejected active-content Valid ID for "${cleanUsername}": ${securityBlockedWarning(scan.sanitizedActions)}`, req.ip);
      return res.status(422).json({
        message: securityBlockedWarning(scan.sanitizedActions),
        warning: securityBlockedWarning(scan.sanitizedActions),
        security_blocked: true
      });
    }

    if (stored.redactionStatus !== 'completed' || !stored.filePath) {
      if (stored.originalFilePath) {
        const { deletePrivateObject } = require('../utils/storage');
        await deletePrivateObject(stored.originalFilePath, DEFAULT_BUCKET).catch(() => {});
      }
      return res.status(422).json({ message: 'Valid ID document could not be processed and cannot be stored.' });
    }
    const objectKey = stored.filePath;

    const hashedPassword = await bcrypt.hash(String(password), 12);
    const result = await db.run(
      `INSERT INTO users (username, password, full_name, role, status, address, contact, email, valid_id_path)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7, $8)
       RETURNING id`,
      [cleanUsername, hashedPassword, cleanName, ROLES.RESIDENT, cleanAddress, cleanContact, cleanEmail, objectKey]
    );

    const newUserId = result.id;

    // Notify active Barangay Officials of pending resident registration
    const admins = await db.all(
      'SELECT id FROM users WHERE role = ANY($1::text[]) AND status = $2',
      [[ROLES.CREATOR, ROLES.CAPTAIN, ROLES.SECRETARY], 'active']
    );
    for (const adm of admins) {
      await db.run(
        `INSERT INTO notifications (user_id, message, type) VALUES ($1, $2, 'resident_registration')`,
        [adm.id, `New resident registration awaiting approval: ${cleanName}`]
      );
    }

    await logAudit(newUserId, 'RESIDENT_REGISTER', 'users', newUserId, `Resident "${cleanUsername}" registered (pending verification)`, req.ip);

    res.status(201).json({
      message: 'Registration submitted successfully! Your account is pending approval by Barangay Officials.'
    });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ message: 'Server error during registration.' });
  }
});

// GET /api/auth/me
router.get('/me', authenticateToken, async (req, res) => {
  try {
    const user = await db.get(
      'SELECT id, username, full_name, role, status, address, contact, email, created_at FROM users WHERE id = $1',
      [req.user.id]
    );
    if (!user) return res.status(404).json({ message: 'User not found.' });
    res.json({ ...user, role_label: getRoleLabel(user.role) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error loading profile.' });
  }
});

// PUT /api/auth/me - update own profile / password (role cannot be modified)
router.put('/me', authenticateToken, async (req, res) => {
  const { full_name, email, contact, address, current_password, new_password } = req.body;
  try {
    const user = await db.get('SELECT * FROM users WHERE id = $1', [req.user.id]);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    const nextName = full_name !== undefined ? sanitizePlainText(full_name, 120) : user.full_name;
    const nextEmail = email !== undefined ? sanitizePlainText(email, 160).toLowerCase() : user.email;
    const nextContact = contact !== undefined ? sanitizePlainText(contact, 40) : user.contact;
    const nextAddress = address !== undefined ? sanitizePlainText(address, 255) : user.address;

    if (!nextName) {
      return res.status(400).json({ message: 'Full name cannot be empty.' });
    }
    if (nextEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
      return res.status(400).json({ message: 'Valid email address is required.' });
    }

    if (new_password) {
      if (!current_password) {
        return res.status(400).json({ message: 'Current password is required to change password.' });
      }
      const ok = await bcrypt.compare(String(current_password), user.password);
      if (!ok) {
        return res.status(400).json({ message: 'Current password is incorrect.' });
      }
      const pwErr = validatePasswordStrength(new_password);
      if (pwErr) return res.status(400).json({ message: pwErr });
      const hashed = await bcrypt.hash(String(new_password), 12);
      await db.run(
        `UPDATE users SET full_name = $1, email = $2, contact = $3, address = $4, password = $5, token_version = token_version + 1 WHERE id = $6`,
        [nextName, nextEmail, nextContact, nextAddress, hashed, user.id]
      );
      await logAudit(user.id, 'PROFILE_PASSWORD_CHANGED', 'users', user.id, `User "${user.username}" changed own password`, req.ip);
    } else {
      await db.run(
        `UPDATE users SET full_name = $1, email = $2, contact = $3, address = $4 WHERE id = $5`,
        [nextName, nextEmail, nextContact, nextAddress, user.id]
      );
      await logAudit(user.id, 'PROFILE_UPDATED', 'users', user.id, `User "${user.username}" updated profile details`, req.ip);
    }

    const updated = await db.get(
      'SELECT id, username, full_name, role, status, address, contact, email, created_at FROM users WHERE id = $1',
      [user.id]
    );
    res.json({ message: 'Profile updated successfully.', user: { ...updated, role_label: getRoleLabel(updated.role) } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to update profile.' });
  }
});

// POST /api/auth/forgot-password - Email-only 6-digit OTP via Gmail SMTP
router.post('/forgot-password', async (req, res) => {
  const email = sanitizePlainText(req.body?.email || req.body?.identifier, 160).toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ message: 'Please enter a valid registered email address.' });
  }

  const genericResponse = {
    message: 'If an account with that email exists, a 6-digit verification code has been sent.',
    cooldownSeconds: 60,
    expiresInMinutes: 5,
    maskedEmail: maskEmail(email)
  };

  try {
    const user = await db.get(
      "SELECT id, username, full_name, email, status FROM users WHERE LOWER(email) = LOWER($1) AND status IN ('active','pending') LIMIT 1",
      [email]
    );

    if (!user) {
      await logAudit(null, 'PASSWORD_RECOVERY_UNKNOWN_EMAIL', 'password_reset_codes', null, 'Password recovery requested for unregistered email', req.ip);
      return res.json(genericResponse);
    }

    // Enforce 60-second resend cooldown
    const recent = await db.get(
      `SELECT id, created_at
       FROM password_reset_codes
       WHERE user_id = $1 AND used = FALSE
       ORDER BY created_at DESC LIMIT 1`,
      [user.id]
    );

    const elapsedSeconds = recent ? (Date.now() - new Date(recent.created_at).getTime()) / 1000 : Infinity;
    if (recent && elapsedSeconds < 60) {
      const waitSec = Math.ceil(60 - elapsedSeconds);
      return res.status(429).json({
        message: `Please wait ${waitSec} second${waitSec === 1 ? '' : 's'} before requesting another verification code.`,
        retryAfterSeconds: waitSec
      });
    }

    // Generate cryptographically secure 6-digit OTP
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = hashOtpCode(user.id, code);
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    await db.withTransaction(async (tx) => {
      // Invalidate any previous unused OTPs for this user
      await tx.run('UPDATE password_reset_codes SET used = TRUE WHERE user_id = $1 AND used = FALSE', [user.id]);
      await tx.run(
        `INSERT INTO password_reset_codes (user_id, channel, destination, code_hash, expires_at, attempts, used)
         VALUES ($1, 'email', $2, $3, $4, 0, FALSE)`,
        [user.id, user.email, codeHash, expiresAt]
      );
    });

    await sendEmailOTP(user.email, user.full_name, code);
    await logAudit(user.id, 'PASSWORD_RECOVERY_REQUESTED', 'password_reset_codes', user.id, `Email OTP sent for "${user.username}"`, req.ip);

    return res.json(genericResponse);
  } catch (err) {
    console.error('Forgot password error:', err.message);
    if (err.statusCode === 503) {
      return res.status(503).json({ message: err.message });
    }
    return res.status(500).json({ message: 'Failed to process password recovery request.' });
  }
});

// POST /api/auth/verify-otp - verify 6-digit OTP (max 5 attempts, 5-minute TTL)
router.post('/verify-otp', async (req, res) => {
  const email = sanitizePlainText(req.body?.email || req.body?.identifier, 160).toLowerCase();
  const code = String(req.body?.code || '').trim();

  if (!email || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ message: 'Email and 6-digit verification code are required.' });
  }

  try {
    const user = await db.get('SELECT id, username, status FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
    if (!user || !['active', 'pending'].includes(String(user.status || '').toLowerCase())) {
      await logAudit(null, 'OTP_VERIFICATION_FAILED', 'password_reset_codes', null, 'OTP verification failed (unknown or inactive email)', req.ip);
      return res.status(400).json({ message: 'Invalid or expired verification code.' });
    }

    const record = await db.get(
      `SELECT * FROM password_reset_codes
       WHERE user_id = $1 AND used = FALSE
       ORDER BY created_at DESC LIMIT 1`,
      [user.id]
    );

    if (!record) {
      await logAudit(user.id, 'OTP_VERIFICATION_FAILED', 'password_reset_codes', null, 'OTP verification failed (no active code)', req.ip);
      return res.status(400).json({ message: 'No active verification code found. Please request a new code.' });
    }

    if (new Date(record.expires_at).getTime() <= Date.now()) {
      await db.run('UPDATE password_reset_codes SET used = TRUE WHERE id = $1', [record.id]);
      await logAudit(user.id, 'OTP_VERIFICATION_FAILED', 'password_reset_codes', record.id, 'OTP verification failed (expired)', req.ip);
      return res.status(400).json({ message: 'Verification code has expired. Please request a new code.' });
    }

    if (Number(record.attempts || 0) >= 5) {
      await db.run('UPDATE password_reset_codes SET used = TRUE WHERE id = $1', [record.id]);
      await logAudit(user.id, 'OTP_VERIFICATION_FAILED', 'password_reset_codes', record.id, 'OTP verification failed (max attempts exceeded)', req.ip);
      return res.status(429).json({ message: 'Maximum verification attempts exceeded. Please request a new code.' });
    }

    const candidateHash = hashOtpCode(user.id, code);
    const match = timingSafeSecretEqual(candidateHash, record.code_hash);

    if (!match) {
      const upd = await db.get(
        `UPDATE password_reset_codes
         SET attempts = COALESCE(attempts, 0) + 1,
             used = (COALESCE(attempts, 0) + 1 >= 5)
         WHERE id = $1
         RETURNING attempts, used`,
        [record.id]
      );
      const nextAttempts = Number(upd?.attempts || 1);
      const exhausted = Boolean(upd?.used) || nextAttempts >= 5;
      await logAudit(user.id, 'OTP_VERIFICATION_FAILED', 'password_reset_codes', record.id, `Incorrect OTP attempt (${nextAttempts}/5)`, req.ip);
      if (exhausted) {
        return res.status(429).json({ message: 'Maximum verification attempts (5) exceeded. Please request a new code.' });
      }
      return res.status(400).json({
        message: `Incorrect verification code. (${5 - nextAttempts} attempt${5 - nextAttempts === 1 ? '' : 's'} remaining)`
      });
    }

    // Generate single-use reset token bound to this verified OTP record
    const resetToken = crypto.randomBytes(32).toString('hex');
    const resetTokenHash = hashToken(resetToken);
    await db.run(
      'UPDATE password_reset_codes SET reset_token_hash = $1, verified_at = CURRENT_TIMESTAMP WHERE id = $2',
      [resetTokenHash, record.id]
    );

    await logAudit(user.id, 'OTP_VERIFICATION_SUCCESS', 'password_reset_codes', record.id, `Email OTP verified for "${user.username}"`, req.ip);
    res.json({
      verified: true,
      resetToken,
      message: 'Verification code confirmed. You may now set your new password.'
    });
  } catch (err) {
    console.error('Verify OTP error:', err);
    res.status(500).json({ message: 'Failed to verify code.' });
  }
});

// POST /api/auth/reset-password - complete reset using verified single-use resetToken
router.post('/reset-password', async (req, res) => {
  const email = sanitizePlainText(req.body?.email || req.body?.identifier, 160).toLowerCase();
  const resetToken = String(req.body?.resetToken || '').trim();
  const newPassword = String(req.body?.newPassword || '');
  const confirmPassword = req.body?.confirmPassword !== undefined ? String(req.body.confirmPassword) : newPassword;

  if (!email || !resetToken || !newPassword) {
    return res.status(400).json({ message: 'Email, verification token, and new password are required.' });
  }
  if (newPassword !== confirmPassword) {
    return res.status(400).json({ message: 'Passwords do not match.' });
  }
  const pwErr = validatePasswordStrength(newPassword);
  if (pwErr) {
    return res.status(400).json({ message: pwErr });
  }

  try {
    const user = await db.get('SELECT id, username, status FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [email]);
    if (!user || !['active', 'pending'].includes(String(user.status || '').toLowerCase())) {
      return res.status(400).json({ message: 'Invalid or expired password reset session.' });
    }

    const tokenHash = hashToken(resetToken);
    const record = await db.get(
      `SELECT * FROM password_reset_codes
       WHERE user_id = $1 AND reset_token_hash = $2 AND used = FALSE AND verified_at IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [user.id, tokenHash]
    );

    if (!record || new Date(record.expires_at).getTime() <= Date.now()) {
      if (record) {
        await db.run('UPDATE password_reset_codes SET used = TRUE WHERE id = $1', [record.id]);
      }
      return res.status(400).json({ message: 'Password reset session is invalid or has expired. Please request a new OTP.' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 12);

    await db.withTransaction(async (tx) => {
      // Update password, unlock account, and increment token_version to invalidate all active sessions
      await tx.run(
        `UPDATE users
         SET password = $1,
             failed_login_attempts = 0,
             is_locked = FALSE,
             token_version = COALESCE(token_version, 0) + 1
         WHERE id = $2`,
        [hashedPassword, user.id]
      );
      // Mark OTP & reset token single-use consumed
      await tx.run('UPDATE password_reset_codes SET used = TRUE WHERE user_id = $1 AND used = FALSE', [user.id]);
    });

    await logAudit(user.id, 'PASSWORD_RESET_SUCCESS', 'users', user.id, `Password reset completed via Email OTP for "${user.username}"`, req.ip);
    res.json({ message: 'Password has been reset successfully. You can now log in with your new password.' });
  } catch (err) {
    console.error('Reset password error:', err);
    res.status(500).json({ message: 'Failed to reset password.' });
  }
});

module.exports = router;
