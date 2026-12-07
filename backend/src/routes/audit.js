const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');

// GET /api/audit - list audit logs (Captain only)
router.get('/', authenticateToken, roleCheck(['captain']), (req, res) => {
  const { action, startDate, endDate, search } = req.query;

  try {
    let query = `
      SELECT a.*, u.full_name, u.username, u.role
      FROM audit_log a
      LEFT JOIN users u ON a.user_id = u.id
      WHERE 1=1
    `;
    const params = [];

    if (action) {
      query += ' AND a.action = ?';
      params.push(action);
    }
    if (startDate) {
      query += " AND datetime(a.created_at, '+8 hours') >= ?";
      params.push(startDate + ' 00:00:00');
    }
    if (endDate) {
      query += " AND datetime(a.created_at, '+8 hours') <= ?";
      params.push(endDate + ' 23:59:59');
    }
    if (search) {
      query += ' AND (u.full_name LIKE ? OR a.details LIKE ? OR a.table_name LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    query += ' ORDER BY a.created_at DESC LIMIT 500';
    const logs = db.prepare(query).all(...params);
    res.json(logs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving audit logs.' });
  }
});

module.exports = router;
