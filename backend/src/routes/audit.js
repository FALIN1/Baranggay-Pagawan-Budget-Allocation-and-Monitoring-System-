const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { ROLES, getRoleLabel } = require('../config/security');
const { requirePermission } = require('../config/permissions');

// GET /api/audit - list audit logs (Creator & Barangay Captain)
router.get('/', authenticateToken, requirePermission('AUDIT_LOG_VIEW'), async (req, res) => {
  const { action, startDate, endDate, search } = req.query;

  try {
    let query = `
      SELECT a.*, u.full_name, u.username, u.role
      FROM audit_log a
      LEFT JOIN users u ON a.user_id = u.id
      WHERE 1=1
    `;
    const params = [];

    // Creator activity privacy: non-Creator accounts must never see Creator audit logs or timestamps
    if (req.user.role !== ROLES.CREATOR) {
      query += `
        AND COALESCE(u.role, '') != 'creator'
        AND a.action NOT LIKE 'CREATOR_%'
        AND a.action NOT LIKE 'ADMIN_INVITATION_%'
        AND a.action != 'ADMIN_ACCOUNT_REPLACED'
        AND NOT (a.action = 'UNAUTHORIZED_ACCOUNT_MANAGEMENT_ATTEMPT' AND LOWER(COALESCE(a.details, '')) LIKE '%creator%')
      `;
    }

    if (action) {
      params.push(action);
      query += ` AND a.action = $${params.length}`;
    }
    if (startDate) {
      params.push(`${startDate} 00:00:00`);
      query += ` AND (a.created_at AT TIME ZONE 'Asia/Manila') >= $${params.length}::timestamp`;
    }
    if (endDate) {
      params.push(`${endDate} 23:59:59`);
      query += ` AND (a.created_at AT TIME ZONE 'Asia/Manila') <= $${params.length}::timestamp`;
    }
    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      query += ` AND (COALESCE(u.full_name, '') ILIKE ${p} OR COALESCE(a.details, '') ILIKE ${p} OR COALESCE(a.table_name, '') ILIKE ${p})`;
    }

    query += ' ORDER BY a.created_at DESC LIMIT 500';
    const logs = await db.all(query, params);
    res.json(logs.map(l => ({ ...l, role_label: l.role ? getRoleLabel(l.role) : null })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving audit logs.' });
  }
});

module.exports = router;
