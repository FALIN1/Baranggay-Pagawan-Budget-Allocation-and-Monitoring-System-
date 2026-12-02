const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');

// GET /api/funds - list all funds
router.get('/', authenticateToken, (req, res) => {
  const { year } = req.query;
  try {
    let query = 'SELECT f.*, u.full_name AS updated_by_name FROM fund_status f LEFT JOIN users u ON f.updated_by = u.id';
    const params = [];
    if (year) {
      query += ' WHERE f.fiscal_year = ?';
      params.push(parseInt(year, 10));
    }
    query += ' ORDER BY f.fiscal_year DESC, f.id DESC';
    const funds = db.prepare(query).all(...params);
    res.json(funds);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving funds.' });
  }
});

// POST /api/funds - create fund entry (captain/treasurer)
router.post('/', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { fund_name, total_amount, available_amount, funding_type, fiscal_year } = req.body;

  if (!fund_name || total_amount === undefined || !funding_type || !fiscal_year) {
    return res.status(400).json({ message: 'Fund name, total amount, funding type, and fiscal year are required.' });
  }

  const avail = available_amount !== undefined ? available_amount : total_amount;

  try {
    const stmt = db.prepare(`
      INSERT INTO fund_status (fund_name, total_amount, available_amount, used_amount, funding_type, fiscal_year, updated_by)
      VALUES (?, ?, ?, 0, ?, ?, ?)
    `);

    const result = stmt.run(
      fund_name,
      total_amount,
      avail,
      funding_type,
      parseInt(fiscal_year, 10),
      req.user.id
    );

    const newFundId = result.lastInsertRowid;

    // Log Audit
    logAudit(req.user.id, 'FUND_CREATE', 'fund_status', newFundId, `Created fund: ${fund_name} (₱${total_amount.toLocaleString()}) for FY ${fiscal_year}`, req.ip);

    res.status(201).json({ message: 'Fund created successfully.', id: newFundId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error creating fund.' });
  }
});

// PUT /api/funds/:id - edit fund entry (captain/treasurer)
router.put('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { fund_name, total_amount, available_amount, used_amount, funding_type, fiscal_year } = req.body;

  try {
    const fund = db.prepare('SELECT * FROM fund_status WHERE id = ?').get(req.params.id);
    if (!fund) {
      return res.status(404).json({ message: 'Fund not found.' });
    }

    const stmt = db.prepare(`
      UPDATE fund_status 
      SET fund_name = ?, total_amount = ?, available_amount = ?, used_amount = ?, funding_type = ?, fiscal_year = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);

    stmt.run(
      fund_name || fund.fund_name,
      total_amount !== undefined ? total_amount : fund.total_amount,
      available_amount !== undefined ? available_amount : fund.available_amount,
      used_amount !== undefined ? used_amount : fund.used_amount,
      funding_type || fund.funding_type,
      fiscal_year !== undefined ? parseInt(fiscal_year, 10) : fund.fiscal_year,
      req.user.id,
      req.params.id
    );

    // Log Audit
    logAudit(req.user.id, 'FUND_UPDATE', 'fund_status', req.params.id, `Updated fund: ${fund_name || fund.fund_name}`, req.ip);

    res.json({ message: 'Fund updated successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating fund.' });
  }
});

// DELETE /api/funds/:id - delete fund
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  try {
    const fund = db.prepare('SELECT * FROM fund_status WHERE id = ?').get(req.params.id);
    if (!fund) {
      return res.status(404).json({ message: 'Fund not found.' });
    }

    db.prepare('DELETE FROM fund_status WHERE id = ?').run(req.params.id);

    // Log Audit
    logAudit(req.user.id, 'FUND_DELETE', 'fund_status', req.params.id, `Deleted fund: ${fund.fund_name}`, req.ip);

    res.json({ message: 'Fund deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting fund.' });
  }
});

module.exports = router;
