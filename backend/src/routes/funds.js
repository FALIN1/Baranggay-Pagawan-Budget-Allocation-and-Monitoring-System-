const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');

// GET /api/funds - list all funds with AIP Allocated vs Unallocated Balance metrics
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

    const aipAggStmt = db.prepare(`
      SELECT
        COALESCE(SUM(allocated_amount), 0) AS aip_allocated,
        COUNT(id) AS aip_project_count
      FROM budget_items
      WHERE aip_year = ?
        AND status != 'cancelled'
        AND (LOWER(funding_source) = LOWER(?) OR LOWER(funding_source) = LOWER(?))
    `);

    const round2 = (n) => {
      const r = Math.round((Number(n) || 0) * 100) / 100;
      return Object.is(r, -0) ? 0 : r;
    };

    const enrichedFunds = funds.map(fund => {
      const agg = aipAggStmt.get(fund.fiscal_year, fund.fund_name, fund.funding_type || fund.fund_name);
      const totalAmt = round2(fund.total_amount);
      const availAmt = round2(fund.available_amount);
      const usedAmt = round2(fund.used_amount);
      const aipAllocated = round2(agg ? agg.aip_allocated : 0);
      const aipProjectCount = agg ? Number(agg.aip_project_count) : 0;
      const unallocatedBalance = round2(totalAmt - aipAllocated);
      return {
        ...fund,
        total_amount: totalAmt,
        available_amount: availAmt,
        used_amount: usedAmt,
        aip_allocated: aipAllocated,
        aip_project_count: aipProjectCount,
        unallocated_balance: unallocatedBalance,
        is_over_allocated: unallocatedBalance < 0
      };
    });

    res.json(enrichedFunds);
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
