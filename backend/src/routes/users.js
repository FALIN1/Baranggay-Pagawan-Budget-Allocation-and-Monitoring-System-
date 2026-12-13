const express = require('express');
const router = express.Router();
const path = require('path');
const bcrypt = require('bcryptjs');
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const {
  ROLES,
  ADMIN_ROLES,
  getRoleLabel,
  parsePositiveInt,
  validatePasswordStrength,
  sanitizePlainText
} = require('../config/security');
const { getAllowedRoles } = require('../config/permissions');
const { inferMimeType } = require('../utils/attachments');
const { downloadPrivateObjectBuffer, deletePrivateObject, DEFAULT_BUCKET } = require('../utils/storage');

const RESIDENT_ADMIN_ROLES = getAllowedRoles('RESIDENT_ACCOUNTS_MANAGE');

// GET /api/users - List users (Creator sees all except sensitive hashes; Captain & Secretary see Residents + official directory)
router.get('/', authenticateToken, roleCheck(RESIDENT_ADMIN_ROLES), async (req, res) => {
  const { role, status, search } = req.query;

  try {
    let query = `
      SELECT id, username, full_name, role, status, address, contact, email,
             is_locked, failed_login_attempts, valid_id_path, created_at
      FROM users
      WHERE 1=1
    `;
    const params = [];

    if (req.user.role !== ROLES.CREATOR) {
      query += " AND COALESCE(role, '') != $1";
      params.push(ROLES.CREATOR);
    }
    if (role) {
      params.push(String(role));
      query += ` AND role = $${params.length}`;
    }
    if (status) {
      params.push(String(status));
      query += ` AND status = $${params.length}`;
    }
    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      query += ` AND (full_name ILIKE ${p} OR username ILIKE ${p} OR COALESCE(email, '') ILIKE ${p})`;
    }

    query += ' ORDER BY created_at DESC';
    const users = await db.all(query, params);
    const isCreator = req.user.role === ROLES.CREATOR;
    res.json(users.map(u => {
      if (!isCreator && u.role === ROLES.RESIDENT) {
        return {
          id: u.id,
          full_name: u.full_name,
          role: u.role,
          role_label: getRoleLabel(u.role),
          status: u.status,
          address: u.address,
          contact: u.contact,
          valid_id_path: u.valid_id_path,
          created_at: u.created_at
        };
      }
      return { ...u, role_label: getRoleLabel(u.role) };
    }));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving users.' });
  }
});

// GET /api/users/:id
router.get('/:id', authenticateToken, roleCheck(RESIDENT_ADMIN_ROLES), async (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) return res.status(400).json({ message: 'Invalid user ID.' });

  try {
    const user = await db.get(
      `SELECT id, username, full_name, role, status, address, contact, email,
              is_locked, failed_login_attempts, valid_id_path, created_at
       FROM users WHERE id = $1`,
      [targetId]
    );
    if (!user) return res.status(404).json({ message: 'User not found.' });
    if (user.role === ROLES.CREATOR && req.user.role !== ROLES.CREATOR) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, 'Blocked access to Creator account details', req.ip);
      return res.status(403).json({ message: 'Forbidden. Only the Creator can access the Creator account.' });
    }
    if (req.user.role !== ROLES.CREATOR && user.role === ROLES.RESIDENT) {
      return res.json({
        id: user.id,
        full_name: user.full_name,
        role: user.role,
        role_label: getRoleLabel(user.role),
        status: user.status,
        address: user.address,
        contact: user.contact,
        valid_id_path: user.valid_id_path,
        created_at: user.created_at
      });
    }
    res.json({ ...user, role_label: getRoleLabel(user.role) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving user details.' });
  }
});

// PUT /api/users/:id/approve - Approve pending Resident registration
router.put('/:id/approve', authenticateToken, roleCheck(RESIDENT_ADMIN_ROLES), async (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) return res.status(400).json({ message: 'Invalid user ID.' });

  try {
    const user = await db.get('SELECT * FROM users WHERE id = $1', [targetId]);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    if (user.role !== ROLES.RESIDENT) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, `Attempted to approve non-resident role "${user.role}"`, req.ip);
      return res.status(403).json({ message: 'Administrative accounts can only be activated through Creator-issued invitations.' });
    }

    await db.run("UPDATE users SET status = 'active' WHERE id = $1", [targetId]);
    await logAudit(req.user.id, 'USER_APPROVE', 'users', targetId, `Approved resident account: ${user.username}`, req.ip);
    await db.run(
      `INSERT INTO notifications (user_id, message, type) VALUES ($1, $2, 'approval')`,
      [targetId, 'Your resident portal account has been approved. You can now access public budget and documents.']
    );

    res.json({ message: `Account for ${user.full_name} has been approved.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error approving user.' });
  }
});

// PUT /api/users/:id/reject - Reject pending Resident registration
router.put('/:id/reject', authenticateToken, roleCheck(RESIDENT_ADMIN_ROLES), async (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) return res.status(400).json({ message: 'Invalid user ID.' });

  try {
    const user = await db.get('SELECT * FROM users WHERE id = $1', [targetId]);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    if (user.role !== ROLES.RESIDENT) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, `Attempted to reject non-resident account "${user.username}"`, req.ip);
      return res.status(403).json({ message: 'Cannot reject Creator or administrative accounts.' });
    }

    if (user.valid_id_path) {
      await deletePrivateObject(user.valid_id_path, DEFAULT_BUCKET);
    }

    await db.withTransaction(async (tx) => {
      await tx.run('DELETE FROM notifications WHERE user_id = $1', [targetId]);
      await tx.run('UPDATE audit_log SET user_id = NULL WHERE user_id = $1', [targetId]);
      await tx.run('DELETE FROM password_reset_codes WHERE user_id = $1', [targetId]);
      await tx.run('DELETE FROM users WHERE id = $1', [targetId]);
    });

    await logAudit(req.user.id, 'USER_REJECT', 'users', targetId, `Rejected registration of resident: ${user.username} (${user.full_name})`, req.ip);
    res.json({ message: `Registration for ${user.full_name} has been rejected.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error rejecting user registration.' });
  }
});

// PUT /api/users/:id/suspend - Suspend or reactivate Resident account
router.put('/:id/suspend', authenticateToken, roleCheck(RESIDENT_ADMIN_ROLES), async (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) return res.status(400).json({ message: 'Invalid user ID.' });

  try {
    const user = await db.get('SELECT * FROM users WHERE id = $1', [targetId]);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    if (user.role === ROLES.CREATOR) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, 'Blocked attempt to suspend Creator account', req.ip);
      return res.status(403).json({ message: 'Forbidden. The Creator account cannot be suspended.' });
    }
    if (ADMIN_ROLES.includes(user.role)) {
      return res.status(403).json({ message: 'Administrative accounts must be managed via Creator Replacement.' });
    }

    if (user.status === 'deleted') {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, `Blocked suspend/restore attempt on deleted resident #${targetId} (${user.username})`, req.ip);
      return res.status(400).json({ message: 'Deleted accounts are permanently deactivated and cannot be restored.' });
    }
    if (user.status === 'pending') {
      return res.status(400).json({ message: 'Pending resident registrations must be approved or rejected first.' });
    }

    const newStatus = user.status === 'suspended' ? 'active' : 'suspended';
    if (newStatus === 'suspended') {
      await db.run(
        'UPDATE users SET status = $1, token_version = COALESCE(token_version, 0) + 1 WHERE id = $2',
        [newStatus, targetId]
      );
    } else {
      await db.run('UPDATE users SET status = $1 WHERE id = $2', [newStatus, targetId]);
    }

    const auditAction = newStatus === 'suspended' ? 'USER_SUSPENDED' : 'USER_RESTORED';
    await logAudit(
      req.user.id,
      auditAction,
      'users',
      targetId,
      `${newStatus === 'suspended' ? 'Suspended' : 'Restored'} resident account #${targetId} (${user.username}) by ${req.user.role}`,
      req.ip
    );

    if (newStatus === 'active') {
      await db.run(
        `INSERT INTO notifications (user_id, message, type) VALUES ($1, $2, 'info')`,
        [targetId, 'Your resident account has been restored. You can now log in using your existing credentials.']
      );
    }

    res.json({
      message: newStatus === 'suspended'
        ? `Account for ${user.full_name} has been suspended and active sessions invalidated.`
        : `Account for ${user.full_name} has been restored to Active.`,
      status: newStatus
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating user status.' });
  }
});

// PUT /api/users/:id/restore - Explicitly restore a suspended Resident account (never restores deleted accounts)
router.put('/:id/restore', authenticateToken, roleCheck(RESIDENT_ADMIN_ROLES), async (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) return res.status(400).json({ message: 'Invalid user ID.' });

  try {
    const user = await db.get('SELECT * FROM users WHERE id = $1', [targetId]);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    if (user.role !== ROLES.RESIDENT) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, `Attempted to restore non-resident role "${user.role}"`, req.ip);
      return res.status(403).json({ message: 'Forbidden. Only suspended resident accounts can be restored here.' });
    }

    if (user.status === 'deleted') {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, `Blocked restoration attempt on permanently deleted resident #${targetId} (${user.username})`, req.ip);
      return res.status(400).json({ message: 'Deleted accounts are permanently deactivated and cannot be restored.' });
    }

    if (user.status !== 'suspended') {
      return res.status(400).json({ message: `Only suspended resident accounts can be restored (current status: ${user.status}).` });
    }

    await db.run("UPDATE users SET status = 'active' WHERE id = $1", [targetId]);
    await logAudit(
      req.user.id,
      'USER_RESTORED',
      'users',
      targetId,
      `Restored suspended resident account #${targetId} (${user.username}) by ${req.user.role}`,
      req.ip
    );
    await db.run(
      `INSERT INTO notifications (user_id, message, type) VALUES ($1, $2, 'info')`,
      [targetId, 'Your resident account has been restored. You can now log in using your existing credentials.']
    );

    res.json({ message: `Account for ${user.full_name} has been restored to Active.`, status: 'active' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error restoring resident account.' });
  }
});

// DELETE /api/users/:id - Permanently deactivate (tombstone delete) Resident account while preserving audit/financial/document history
router.delete('/:id', authenticateToken, roleCheck(RESIDENT_ADMIN_ROLES), async (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) return res.status(400).json({ message: 'Invalid user ID.' });

  try {
    const user = await db.get('SELECT * FROM users WHERE id = $1', [targetId]);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    if (user.role === ROLES.CREATOR) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, 'Blocked attempt to delete Creator account', req.ip);
      return res.status(403).json({ message: 'Forbidden. The Creator account cannot be deleted.' });
    }
    if (user.role !== ROLES.RESIDENT) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, `Blocked attempt to delete admin account "${user.username}"`, req.ip);
      return res.status(403).json({ message: 'Cannot delete administrative accounts. Use Creator Replacement if needed.' });
    }
    if (user.status === 'deleted') {
      return res.status(400).json({ message: 'This resident account has already been permanently deleted.' });
    }

    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE users
         SET status = 'deleted',
             deleted_at = CURRENT_TIMESTAMP,
             deleted_by = $1,
             is_locked = FALSE,
             token_version = COALESCE(token_version, 0) + 1
         WHERE id = $2`,
        [req.user.id, targetId]
      );
      await tx.run('UPDATE password_reset_codes SET used = TRUE WHERE user_id = $1', [targetId]);
    });

    await logAudit(
      req.user.id,
      'USER_DELETE',
      'users',
      targetId,
      `Permanently deleted resident account #${targetId} (${user.username}) by ${req.user.role}; historical records preserved`,
      req.ip
    );
    res.json({ message: `Account for ${user.full_name} has been permanently deleted.`, status: 'deleted' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting user.' });
  }
});

// GET /api/users/:id/valid-id - authenticated Creator/Captain/Secretary access to private resident Valid ID in Supabase Storage
router.get('/:id/valid-id', authenticateToken, roleCheck(RESIDENT_ADMIN_ROLES), async (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) return res.status(400).json({ message: 'Invalid user ID.' });

  try {
    const user = await db.get('SELECT id, username, valid_id_path FROM users WHERE id = $1', [targetId]);
    if (!user || !user.valid_id_path) {
      return res.status(404).json({ message: 'Valid ID document not found.' });
    }

    const buf = await downloadPrivateObjectBuffer(user.valid_id_path, DEFAULT_BUCKET);
    await logAudit(req.user.id, 'VALID_ID_VIEW', 'users', targetId, `Viewed resident Valid ID for ${user.username}`, req.ip);

    const ext = path.extname(user.valid_id_path || '').toLowerCase() || '.bin';
    const safeName = `${String(user.username || 'resident').replace(/[^\w.-]+/g, '_')}-valid-id${ext}`;
    const encoded = encodeURIComponent(safeName).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    res.setHeader('Content-Type', inferMimeType(user.valid_id_path));
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('Content-Disposition', `inline; filename="${safeName}"; filename*=UTF-8''${encoded}`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buf);
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 403).json({ message: err.message || 'Invalid file access request.' });
  }
});

// PUT /api/users/:id - Edit user profile (Self or Creator; never allows role/status escalation or modifying Creator by others)
router.put('/:id', authenticateToken, async (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) return res.status(400).json({ message: 'Invalid user ID.' });

  const isSelf = req.user.id === targetId;
  const isStaff = RESIDENT_ADMIN_ROLES.includes(req.user.role);

  if (!isSelf && !isStaff) {
    await logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'users', targetId, `User ${req.user.username} attempted to modify user #${targetId}`, req.ip);
    return res.status(403).json({ message: 'Permission denied.' });
  }

  const { full_name, address, contact, email, password, current_password, role, status } = req.body;

  if (role !== undefined || status !== undefined) {
    await logAudit(req.user.id, 'PRIVILEGE_ESCALATION_ATTEMPT', 'users', targetId, `User ${req.user.username} attempted role/status modification via profile endpoint`, req.ip);
    return res.status(403).json({ message: 'Forbidden. Role and account status cannot be modified via profile updates.' });
  }

  try {
    const user = await db.get('SELECT * FROM users WHERE id = $1', [targetId]);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    if (!isSelf && user.role === ROLES.CREATOR) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, `Blocked "${req.user.username}" from modifying Creator account`, req.ip);
      return res.status(403).json({ message: 'Forbidden. Other accounts cannot modify the Creator account.' });
    }

    if (!isSelf && user.role !== ROLES.RESIDENT && req.user.role !== ROLES.CREATOR) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT', 'users', targetId, `Role "${req.user.role}" attempted to modify admin account ${user.username}`, req.ip);
      return res.status(403).json({ message: 'Only the System Creator can manage administrative accounts.' });
    }

    // Strict view-only policy: Barangay Captain, Treasurer, and Secretary cannot edit Resident personal info or credentials
    if (!isSelf && user.role === ROLES.RESIDENT && req.user.role !== ROLES.CREATOR) {
      const attemptedCredentialChange = password !== undefined || email !== undefined || req.body.username !== undefined;
      await logAudit(
        req.user.id,
        attemptedCredentialChange ? 'UNAUTHORIZED_RESIDENT_CREDENTIAL_EDIT' : 'UNAUTHORIZED_RESIDENT_INFO_EDIT',
        'users',
        targetId,
        `Role "${req.user.role}" attempted to modify resident #${targetId} (${user.username}) ${attemptedCredentialChange ? 'credentials' : 'personal information'}`,
        req.ip
      );
      return res.status(403).json({
        message: 'Forbidden. Barangay administrators have view-only access to resident personal information and cannot modify resident credentials.'
      });
    }

    const nextName = full_name ? sanitizePlainText(full_name, 120) : user.full_name;
    const nextAddress = address !== undefined ? sanitizePlainText(address, 255) : user.address;
    const nextContact = contact !== undefined ? sanitizePlainText(contact, 40) : user.contact;
    const nextEmail = email !== undefined ? (email ? sanitizePlainText(email, 160).toLowerCase() : null) : user.email;
    if (nextEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
      return res.status(400).json({ message: 'Please provide a valid email address.' });
    }

    let passwordChanged = false;
    if (password && String(password).trim() !== '') {
      if (isSelf) {
        if (!current_password) {
          return res.status(400).json({ message: 'Current password is required to change your password.' });
        }
        const curOk = await bcrypt.compare(String(current_password), user.password);
        if (!curOk) {
          return res.status(401).json({ message: 'Current password is incorrect.' });
        }
      }
      const pwError = validatePasswordStrength(password);
      if (pwError) return res.status(400).json({ message: pwError });

      const hashed = await bcrypt.hash(String(password), 12);
      await db.run(
        `UPDATE users
         SET full_name = $1, address = $2, contact = $3, email = $4,
             password = $5, failed_login_attempts = 0, is_locked = FALSE,
             token_version = COALESCE(token_version, 0) + 1
         WHERE id = $6`,
        [nextName, nextAddress, nextContact, nextEmail, hashed, targetId]
      );
      passwordChanged = true;
    } else {
      await db.run(
        'UPDATE users SET full_name = $1, address = $2, contact = $3, email = $4 WHERE id = $5',
        [nextName, nextAddress, nextContact, nextEmail, targetId]
      );
    }

    await logAudit(
      req.user.id,
      user.role === ROLES.CREATOR
        ? 'CREATOR_SECURITY_UPDATED'
        : (passwordChanged ? 'PASSWORD_CHANGE' : 'USER_UPDATE'),
      'users',
      targetId,
      `${passwordChanged ? 'Changed password and updated' : 'Updated'} details of user: ${user.username}`,
      req.ip
    );

    res.json({ message: 'User details updated successfully.' });
  } catch (err) {
    if (err.code === '23505' || /unique|duplicate/i.test(err.message || '')) {
      return res.status(409).json({ message: 'Email address is already in use by another account.' });
    }
    console.error(err);
    res.status(500).json({ message: 'Error updating user profile.' });
  }
});

module.exports = router;
