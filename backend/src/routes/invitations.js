const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { requirePermission } = require('../config/permissions');
const { sendAdminInvitationEmail } = require('../utils/otpDelivery');
const {
  ROLES,
  ADMIN_ROLES,
  getRoleLabel,
  validatePasswordStrength,
  sanitizePlainText
} = require('../config/security');

function hashInviteToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function resolveFrontendBaseUrl(req) {
  const envUrl = String(process.env.FRONTEND_URL || '').split(',').map(s => s.trim()).filter(Boolean)[0];
  if (envUrl) return envUrl.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:5173';
  return `${proto}://${host}`;
}

async function expireOverdueInvitations() {
  const expired = await db.all(
    `UPDATE admin_invitations
     SET status = 'Expired'
     WHERE status = 'Pending' AND expires_at <= NOW()
     RETURNING id, role, email`
  );
  for (const row of expired) {
    await logAudit(null, 'ADMIN_INVITATION_EXPIRED', 'admin_invitations', row.id, `Invitation #${row.id} for ${getRoleLabel(row.role)} expired`);
  }
}

// GET /api/invitations - Creator-only view of all invitations and the 3 administrative positions
router.get('/', authenticateToken, requirePermission('ADMIN_INVITATIONS_MANAGE'), async (req, res) => {
  try {
    await expireOverdueInvitations();

    const invitations = await db.all(
      `SELECT i.id, i.role, i.full_name, i.email, i.status, i.expires_at,
              i.invited_by, i.accepted_by, i.accepted_at, i.revoked_by, i.revoked_at,
              i.replaced_user_id, i.created_at,
              u_acc.username AS accepted_username
       FROM admin_invitations i
       LEFT JOIN users u_acc ON i.accepted_by = u_acc.id
       ORDER BY i.created_at DESC, i.id DESC`
    );

    const adminAccounts = await db.all(
      `SELECT id, username, full_name, role, status, email, created_at, replaced_at
       FROM users
       WHERE role = ANY($1::text[])
       ORDER BY CASE role
         WHEN 'barangay_captain' THEN 1
         WHEN 'barangay_treasurer' THEN 2
         WHEN 'barangay_secretary' THEN 3
         ELSE 4
       END, id DESC`,
      [ADMIN_ROLES]
    );

    const activeAdmins = adminAccounts.filter(a => a.status === 'active');

    res.json({
      invitations: invitations.map(inv => ({ ...inv, role_label: getRoleLabel(inv.role) })),
      adminAccounts: adminAccounts.map(a => ({ ...a, role_label: getRoleLabel(a.role) })),
      activeAdminCount: activeAdmins.length,
      maxAdmins: 3
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to retrieve admin invitations.' });
  }
});

// POST /api/invitations - Creator-only: create & email a single-use invitation for one of the 3 official positions
router.post('/', authenticateToken, requirePermission('ADMIN_INVITATIONS_MANAGE'), async (req, res) => {
  const { role, full_name, email, expires_hours } = req.body;
  const cleanRole = String(role || '').trim();
  const cleanName = sanitizePlainText(full_name, 120);
  const cleanEmail = sanitizePlainText(email, 160).toLowerCase();
  const hours = Math.min(Math.max(parseInt(expires_hours, 10) || 24, 1), 168);

  if (!ADMIN_ROLES.includes(cleanRole)) {
    return res.status(400).json({
      message: 'Invalid position. Invitations may only be issued for Barangay Captain, Barangay Treasurer, or Barangay Secretary.'
    });
  }
  if (!cleanName || !cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ message: 'Full name and a valid email address are required.' });
  }

  try {
    await expireOverdueInvitations();

    const activeHolder = await db.get(
      "SELECT id, full_name, username FROM users WHERE LOWER(role) = LOWER($1) AND LOWER(status) = 'active' LIMIT 1",
      [cleanRole]
    );
    if (activeHolder) {
      return res.status(409).json({
        message: `An active ${getRoleLabel(cleanRole)} account (${activeHolder.full_name}) already exists. Use Replace Administrator to replace this position.`
      });
    }

    const activeCountRow = await db.get(
      "SELECT COUNT(id)::int AS cnt FROM users WHERE role = ANY($1::text[]) AND LOWER(status) = 'active'",
      [ADMIN_ROLES]
    );
    if (Number(activeCountRow?.cnt || 0) >= 3) {
      return res.status(409).json({ message: 'Maximum of three active administrative accounts reached.' });
    }

    const emailInUse = await db.get('SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [cleanEmail]);
    if (emailInUse) {
      return res.status(409).json({ message: 'That email address is already associated with an existing account.' });
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashInviteToken(rawToken);
    const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();

    const created = await db.withTransaction(async (tx) => {
      // Revoke any older Pending invitation for the same role so only one active invitation exists per slot
      await tx.run(
        "UPDATE admin_invitations SET status = 'Revoked', revoked_by = $1, revoked_at = CURRENT_TIMESTAMP WHERE role = $2 AND status = 'Pending'",
        [req.user.id, cleanRole]
      );
      const inserted = await tx.run(
        `INSERT INTO admin_invitations (role, full_name, email, token_hash, status, expires_at, invited_by)
         VALUES ($1, $2, $3, $4, 'Pending', $5, $6)
         RETURNING id, role, full_name, email, status, expires_at, created_at`,
        [cleanRole, cleanName, cleanEmail, tokenHash, expiresAt, req.user.id]
      );
      return inserted.rows[0];
    });

    const inviteUrl = `${resolveFrontendBaseUrl(req)}/accept-invitation?token=${rawToken}`;
    await sendAdminInvitationEmail(cleanEmail, cleanName, cleanRole, inviteUrl, hours);

    await logAudit(
      req.user.id,
      'ADMIN_INVITATION_CREATED',
      'admin_invitations',
      created.id,
      `Creator issued invitation #${created.id} for ${getRoleLabel(cleanRole)} (${cleanName})`,
      req.ip
    );

    res.status(201).json({
      message: `Invitation sent to ${cleanEmail} for ${getRoleLabel(cleanRole)}.`,
      invitation: { ...created, role_label: getRoleLabel(created.role) }
    });
  } catch (err) {
    console.error('Create invitation error:', err);
    if (err.statusCode === 503) {
      return res.status(503).json({ message: err.message });
    }
    res.status(500).json({ message: 'Failed to create or send admin invitation.' });
  }
});

// POST /api/invitations/:id/revoke - Creator-only: revoke an unused Pending invitation
router.post('/:id/revoke', authenticateToken, requirePermission('ADMIN_INVITATIONS_MANAGE'), async (req, res) => {
  try {
    const inv = await db.get('SELECT * FROM admin_invitations WHERE id = $1', [req.params.id]);
    if (!inv) return res.status(404).json({ message: 'Invitation not found.' });
    if (inv.status !== 'Pending') {
      return res.status(400).json({ message: `Only Pending invitations can be revoked (current status: ${inv.status}).` });
    }

    await db.run(
      "UPDATE admin_invitations SET status = 'Revoked', revoked_by = $1, revoked_at = CURRENT_TIMESTAMP WHERE id = $2",
      [req.user.id, inv.id]
    );

    await logAudit(
      req.user.id,
      'ADMIN_INVITATION_REVOKED',
      'admin_invitations',
      inv.id,
      `Creator revoked invitation #${inv.id} for ${getRoleLabel(inv.role)} (${inv.full_name})`,
      req.ip
    );

    res.json({ message: 'Invitation revoked successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Failed to revoke invitation.' });
  }
});

// POST /api/invitations/replace - Creator-only: replace an active admin & issue new invitation
router.post('/replace', authenticateToken, requirePermission('ADMIN_INVITATIONS_MANAGE'), async (req, res) => {
  const { role, full_name, email, expires_hours } = req.body;
  const cleanRole = String(role || '').trim();
  const cleanName = sanitizePlainText(full_name, 120);
  const cleanEmail = sanitizePlainText(email, 160).toLowerCase();
  const hours = Math.min(Math.max(parseInt(expires_hours, 10) || 24, 1), 168);

  if (!ADMIN_ROLES.includes(cleanRole)) {
    return res.status(400).json({ message: 'Invalid administrative position.' });
  }
  if (!cleanName || !cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ message: 'Replacement full name and valid email address are required.' });
  }

  try {
    const emailInUse = await db.get('SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1', [cleanEmail]);
    if (emailInUse) {
      return res.status(409).json({ message: 'Replacement email address is already registered to another user.' });
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashInviteToken(rawToken);
    const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();

    const { previousAdmin, invitation } = await db.withTransaction(async (tx) => {
      const oldAdmin = await tx.get(
        "SELECT id, username, full_name FROM users WHERE LOWER(role) = LOWER($1) AND LOWER(status) = 'active' LIMIT 1",
        [cleanRole]
      );
      if (oldAdmin) {
        await tx.run(
          `UPDATE users
           SET status = 'replaced',
               replaced_at = CURRENT_TIMESTAMP,
               token_version = COALESCE(token_version, 0) + 1
           WHERE id = $1`,
          [oldAdmin.id]
        );
      }

      await tx.run(
        "UPDATE admin_invitations SET status = 'Revoked', revoked_by = $1, revoked_at = CURRENT_TIMESTAMP WHERE role = $2 AND status = 'Pending'",
        [req.user.id, cleanRole]
      );

      const inserted = await tx.run(
        `INSERT INTO admin_invitations (role, full_name, email, token_hash, status, expires_at, invited_by, replaced_user_id)
         VALUES ($1, $2, $3, $4, 'Pending', $5, $6, $7)
         RETURNING id, role, full_name, email, status, expires_at, created_at`,
        [cleanRole, cleanName, cleanEmail, tokenHash, expiresAt, req.user.id, oldAdmin ? oldAdmin.id : null]
      );

      return { previousAdmin: oldAdmin, invitation: inserted.rows[0] };
    });

    const inviteUrl = `${resolveFrontendBaseUrl(req)}/accept-invitation?token=${rawToken}`;
    await sendAdminInvitationEmail(cleanEmail, cleanName, cleanRole, inviteUrl, hours);

    await logAudit(
      req.user.id,
      'ADMIN_ACCOUNT_REPLACED',
      'admin_invitations',
      invitation.id,
      `Creator replaced ${getRoleLabel(cleanRole)}${previousAdmin ? ` (deactivated "${previousAdmin.username}")` : ''} and issued invitation #${invitation.id} for ${cleanName}`,
      req.ip
    );

    res.status(201).json({
      message: `${getRoleLabel(cleanRole)} replacement initiated. Invitation sent to ${cleanEmail}.`,
      invitation: { ...invitation, role_label: getRoleLabel(invitation.role) }
    });
  } catch (err) {
    console.error('Replace admin error:', err);
    if (err.statusCode === 503) {
      return res.status(503).json({ message: err.message });
    }
    res.status(500).json({ message: 'Failed to replace administrator account.' });
  }
});

// GET /api/invitations/verify?token=... - public check of a single-use invitation token
router.get('/verify', async (req, res) => {
  const rawToken = String(req.query.token || '').trim();
  if (!rawToken) {
    return res.status(400).json({ valid: false, message: 'Invitation token is required.' });
  }

  try {
    await expireOverdueInvitations();
    const tokenHash = hashInviteToken(rawToken);
    const inv = await db.get(
      'SELECT id, role, full_name, email, status, expires_at FROM admin_invitations WHERE token_hash = $1 LIMIT 1',
      [tokenHash]
    );

    if (!inv) {
      return res.status(404).json({ valid: false, message: 'Invitation token is invalid.' });
    }
    if (inv.status !== 'Pending') {
      return res.status(400).json({ valid: false, message: `This invitation is already ${inv.status.toLowerCase()}.` });
    }
    if (new Date(inv.expires_at).getTime() <= Date.now()) {
      return res.status(400).json({ valid: false, message: 'This invitation has expired.' });
    }

    res.json({
      valid: true,
      role: inv.role,
      role_label: getRoleLabel(inv.role),
      full_name: inv.full_name,
      email: inv.email,
      expires_at: inv.expires_at
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ valid: false, message: 'Error verifying invitation token.' });
  }
});

// POST /api/invitations/accept - public single-use activation where invitee creates own username & password
router.post('/accept', async (req, res) => {
  const { token, username, password, confirm_password } = req.body;
  const rawToken = String(token || '').trim();
  const cleanUsername = sanitizePlainText(username, 60);

  if (!rawToken || !cleanUsername || !password) {
    return res.status(400).json({ message: 'Invitation token, username, and password are required.' });
  }
  if (confirm_password !== undefined && password !== confirm_password) {
    return res.status(400).json({ message: 'Passwords do not match.' });
  }
  const pwErr = validatePasswordStrength(password);
  if (pwErr) {
    return res.status(400).json({ message: pwErr });
  }

  try {
    const tokenHash = hashInviteToken(rawToken);
    const hashedPassword = await bcrypt.hash(String(password), 12);

    const createdUser = await db.withTransaction(async (tx) => {
      const inv = await tx.get(
        'SELECT * FROM admin_invitations WHERE token_hash = $1 FOR UPDATE',
        [tokenHash]
      );
      if (!inv) {
        const e = new Error('Invitation token is invalid.');
        e.statusCode = 404;
        throw e;
      }
      if (inv.status !== 'Pending') {
        const e = new Error(`Invitation cannot be used (status: ${inv.status}).`);
        e.statusCode = 400;
        throw e;
      }
      if (new Date(inv.expires_at).getTime() <= Date.now()) {
        await tx.run("UPDATE admin_invitations SET status = 'Expired' WHERE id = $1", [inv.id]);
        const e = new Error('This invitation has expired.');
        e.statusCode = 400;
        throw e;
      }
      if (!ADMIN_ROLES.includes(inv.role)) {
        const e = new Error('Invalid administrative role in invitation.');
        e.statusCode = 403;
        throw e;
      }

      const activeSlot = await tx.get(
        "SELECT id FROM users WHERE LOWER(role) = LOWER($1) AND LOWER(status) = 'active' LIMIT 1",
        [inv.role]
      );
      if (activeSlot) {
        const e = new Error(`An active ${getRoleLabel(inv.role)} account already exists.`);
        e.statusCode = 409;
        throw e;
      }

      const dupUser = await tx.get(
        'SELECT id FROM users WHERE LOWER(username) = LOWER($1) OR LOWER(email) = LOWER($2) LIMIT 1',
        [cleanUsername, inv.email]
      );
      if (dupUser) {
        const e = new Error('Username or email is already in use.');
        e.statusCode = 409;
        throw e;
      }

      const userIns = await tx.run(
        `INSERT INTO users (username, password, full_name, role, status, email, invited_by)
         VALUES ($1, $2, $3, $4, 'active', $5, $6)
         RETURNING id, username, full_name, role, status, email`,
        [cleanUsername, hashedPassword, inv.full_name, inv.role, inv.email, inv.invited_by]
      );
      const newUser = userIns.rows[0];

      if (inv.replaced_user_id) {
        await tx.run('UPDATE users SET replaced_by = $1 WHERE id = $2', [newUser.id, inv.replaced_user_id]);
      }

      await tx.run(
        "UPDATE admin_invitations SET status = 'Accepted', accepted_by = $1, accepted_at = CURRENT_TIMESTAMP WHERE id = $2",
        [newUser.id, inv.id]
      );

      return { newUser, invId: inv.id };
    });

    await logAudit(
      createdUser.newUser.id,
      'ADMIN_INVITATION_ACCEPTED',
      'admin_invitations',
      createdUser.invId,
      `Invitation #${createdUser.invId} accepted; activated ${getRoleLabel(createdUser.newUser.role)} ("${createdUser.newUser.username}")`,
      req.ip
    );

    res.status(201).json({
      message: `${getRoleLabel(createdUser.newUser.role)} account activated successfully! You may now log in.`,
      user: { ...createdUser.newUser, role_label: getRoleLabel(createdUser.newUser.role) }
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ message: err.message });
    }
    console.error('Accept invitation error:', err);
    res.status(500).json({ message: 'Failed to activate administrator account.' });
  }
});

module.exports = router;
