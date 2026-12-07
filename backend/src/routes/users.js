const express = require('express');
const router = express.Router();
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const { db, logAudit, createNotification } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const {
  parsePositiveInt,
  validatePasswordStrength,
  sanitizePlainText,
  assertSafeUploadPath
} = require('../config/security');
const { inferMimeType } = require('../utils/attachments');

// GET /api/users - List all users, filter by role/status
router.get('/', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  const { role, status, search } = req.query;
  
  try {
    let query = 'SELECT id, username, full_name, role, status, address, contact, email, is_locked, failed_login_attempts, valid_id_path, created_at FROM users WHERE 1=1';
    const params = [];

    if (role) {
      query += ' AND role = ?';
      params.push(role);
    }
    if (status) {
      query += ' AND status = ?';
      params.push(status);
    }
    if (search) {
      query += ' AND (full_name LIKE ? OR username LIKE ? OR email LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    query += ' ORDER BY created_at DESC';
    const users = db.prepare(query).all(...params);
    res.json(users);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving users.' });
  }
});

// GET /api/users/:id
router.get('/:id', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  try {
    const user = db.prepare('SELECT id, username, full_name, role, status, address, contact, email, is_locked, failed_login_attempts, valid_id_path, created_at FROM users WHERE id = ?').get(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }
    res.json(user);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving user details.' });
  }
});

// PUT /api/users/:id/approve - Approve user registration
router.put('/:id/approve', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(req.params.id);
    
    // Log Audit
    logAudit(req.user.id, 'USER_APPROVE', 'users', req.params.id, `Approved user account: ${user.username}`, req.ip);

    // Notify Resident
    createNotification(req.params.id, 'Your resident portal account has been approved. You can now access public budget and documents.', 'approval');

    res.json({ message: `Account for ${user.full_name} has been approved.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error approving user.' });
  }
});

// PUT /api/users/:id/reject - Reject user registration
router.put('/:id/reject', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    if (user.role !== 'resident') {
      return res.status(400).json({ message: 'Cannot reject administrator accounts.' });
    }

    // Delete uploaded valid ID file
    if (user.valid_id_path) {
      const idPath = path.join(__dirname, '../../uploads', user.valid_id_path);
      if (fs.existsSync(idPath)) {
        try { fs.unlinkSync(idPath); } catch (e) { console.error('Failed to unlink ID file:', e); }
      }
    }

    db.transaction(() => {
      db.prepare('DELETE FROM notifications WHERE user_id = ?').run(req.params.id);
      db.prepare('UPDATE audit_log SET user_id = NULL WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM password_reset_codes WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
    })();

    // Log Audit
    logAudit(req.user.id, 'USER_REJECT', 'users', req.params.id, `Rejected registration of resident: ${user.username} (${user.full_name})`, req.ip);

    res.json({ message: `Registration for ${user.full_name} has been rejected.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error rejecting user registration.' });
  }
});

// PUT /api/users/:id/suspend - Suspend user account
router.put('/:id/suspend', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    if (user.role !== 'resident') {
      return res.status(400).json({ message: 'Cannot suspend administrator accounts.' });
    }

    const newStatus = user.status === 'suspended' ? 'active' : 'suspended';
    if (newStatus === 'suspended') {
      db.prepare('UPDATE users SET status = ?, token_version = COALESCE(token_version, 0) + 1 WHERE id = ?').run(newStatus, req.params.id);
    } else {
      db.prepare('UPDATE users SET status = ? WHERE id = ?').run(newStatus, req.params.id);
    }

    // Log Audit
    logAudit(req.user.id, `USER_${newStatus.toUpperCase()}`, 'users', req.params.id, `${newStatus.charAt(0).toUpperCase() + newStatus.slice(1)} user account: ${user.username}`, req.ip);

    // Notify resident if unsuspended (though they can't access notifications if suspended!)
    if (newStatus === 'active') {
      createNotification(req.params.id, 'Your account has been unsuspended. You now have access again.', 'info');
    }

    res.json({ message: `User status changed to ${newStatus}.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating user status.' });
  }
});

// DELETE /api/users/:id - Delete user account
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    if (user.role !== 'resident') {
      return res.status(400).json({ message: 'Cannot delete administrator accounts.' });
    }

    // If there's an uploaded valid ID, delete it
    if (user.valid_id_path) {
      const idPath = path.join(__dirname, '../../uploads', user.valid_id_path);
      if (fs.existsSync(idPath)) {
        fs.unlinkSync(idPath);
      }
    }

    db.transaction(() => {
      db.prepare('DELETE FROM notifications WHERE user_id = ?').run(req.params.id);
      db.prepare('UPDATE audit_log SET user_id = NULL WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM password_reset_codes WHERE user_id = ?').run(req.params.id);
      db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
    })();

    // Log Audit
    logAudit(req.user.id, 'USER_DELETE', 'users', req.params.id, `Deleted user account: ${user.username} (${user.role})`, req.ip);

    res.json({ message: `Account for ${user.full_name} has been deleted.` });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting user.' });
  }
});

// GET /api/users/:id/valid-id - authenticated admin-only access to resident valid ID document
router.get('/:id/valid-id', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) {
    return res.status(400).json({ message: 'Invalid user ID.' });
  }
  try {
    const user = db.prepare('SELECT id, username, valid_id_path FROM users WHERE id = ?').get(targetId);
    if (!user || !user.valid_id_path) {
      return res.status(404).json({ message: 'Valid ID document not found.' });
    }
    const uploadsDir = path.join(__dirname, '../../uploads');
    const safePath = assertSafeUploadPath(uploadsDir, user.valid_id_path);
    if (!fs.existsSync(safePath)) {
      return res.status(404).json({ message: 'Valid ID file not found on server.' });
    }
    logAudit(req.user.id, 'VALID_ID_VIEW', 'users', targetId, `Viewed resident Valid ID for ${user.username}`, req.ip);
    res.setHeader('Content-Type', inferMimeType(safePath));
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(safePath);
  } catch (err) {
    console.error(err);
    res.status(403).json({ message: 'Invalid file access request.' });
  }
});

// PUT /api/users/:id - Edit user profile (Self or Captain admin; never allows role/status escalation)
router.put('/:id', authenticateToken, (req, res) => {
  const targetId = parsePositiveInt(req.params.id);
  if (!targetId) {
    return res.status(400).json({ message: 'Invalid user ID.' });
  }

  const isSelf = req.user.id === targetId;
  const isAdmin = ['captain', 'treasurer', 'secretary'].includes(req.user.role);

  if (!isSelf && !isAdmin) {
    logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'users', targetId, `User ${req.user.username} attempted to modify user #${targetId}`, req.ip);
    return res.status(403).json({ message: 'Permission denied.' });
  }

  const { full_name, address, contact, email, password, role, status } = req.body;

  if (role !== undefined || status !== undefined) {
    logAudit(req.user.id, 'PRIVILEGE_ESCALATION_ATTEMPT', 'users', targetId, `User ${req.user.username} attempted role/status modification via profile endpoint`, req.ip);
    return res.status(403).json({ message: 'Forbidden. Role and account status cannot be modified via profile updates.' });
  }

  try {
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(targetId);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }

    // Prevent non-captain admins from modifying another administrator's credentials or profile (IDOR guard)
    if (!isSelf && user.role !== 'resident' && req.user.role !== 'captain') {
      logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'users', targetId, `Role "${req.user.role}" attempted to modify admin account ${user.username}`, req.ip);
      return res.status(403).json({ message: 'Only the Barangay Captain can edit other administrator accounts.' });
    }

    let updateQuery = 'UPDATE users SET full_name = ?, address = ?, contact = ?, email = ?';
    const params = [
      full_name ? sanitizePlainText(full_name, 120) : user.full_name,
      address !== undefined ? sanitizePlainText(address, 255) : user.address,
      contact !== undefined ? sanitizePlainText(contact, 40) : user.contact,
      email !== undefined ? (email ? String(email).trim() : null) : user.email
    ];

    let passwordChanged = false;
    if (password && String(password).trim() !== '') {
      const pwError = validatePasswordStrength(password);
      if (pwError) {
        return res.status(400).json({ message: pwError });
      }
      updateQuery += ', password = ?, failed_login_attempts = 0, is_locked = 0, token_version = COALESCE(token_version, 0) + 1';
      params.push(bcrypt.hashSync(password, 12));
      passwordChanged = true;
    }

    updateQuery += ' WHERE id = ?';
    params.push(targetId);

    db.prepare(updateQuery).run(...params);

    // Audit log
    logAudit(
      req.user.id,
      passwordChanged ? 'PASSWORD_CHANGE' : 'USER_UPDATE',
      'users',
      targetId,
      `${passwordChanged ? 'Changed password and updated' : 'Updated'} details of user: ${user.username}`,
      req.ip
    );

    res.json({ message: 'User details updated successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating user profile.' });
  }
});

module.exports = router;
