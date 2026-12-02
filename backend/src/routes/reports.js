const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');

// GET /api/reports - list reports
router.get('/', authenticateToken, (req, res) => {
  const isResident = req.user.role === 'resident';
  try {
    let query = `
      SELECT r.*, u1.full_name AS published_by_name 
      FROM budget_reports r 
      LEFT JOIN users u1 ON r.published_by = u1.id
    `;
    const params = [];

    if (isResident) {
      query += " WHERE r.status = 'published'";
    }

    query += ' ORDER BY r.year DESC, r.quarter DESC, r.created_at DESC';
    const reports = db.prepare(query).all(...params);
    res.json(reports);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving reports.' });
  }
});

// GET /api/reports/:id
router.get('/:id', authenticateToken, (req, res) => {
  try {
    const report = db.prepare(`
      SELECT r.*, u1.full_name AS published_by_name
      FROM budget_reports r
      LEFT JOIN users u1 ON r.published_by = u1.id
      WHERE r.id = ?
    `).get(req.params.id);

    if (!report) {
      return res.status(404).json({ message: 'Report not found.' });
    }

    // Resident can only view published reports
    if (req.user.role === 'resident' && report.status !== 'published') {
      return res.status(403).json({ message: 'Access denied. Report is not published.' });
    }

    res.json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving report.' });
  }
});

// POST /api/reports - create draft report (calculates values from database)
router.post('/', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  const { title, period, year, quarter, content } = req.body;

  if (!title || !period || !year) {
    return res.status(400).json({ message: 'Title, period, and year are required.' });
  }

  const yr = parseInt(year, 10);
  const qtr = quarter ? parseInt(quarter, 10) : null;

  try {
    // 1. Calculate total budget (AIP allocation for the year)
    const budgetSum = db.prepare('SELECT SUM(allocated_amount) AS total FROM budget_items WHERE aip_year = ?').get(yr);
    const totalBudget = budgetSum.total || 0;

    // 2. Calculate total income
    let incomeQuery = "SELECT SUM(amount) AS total FROM income_records WHERE strftime('%Y', date) = ?";
    const incomeParams = [String(yr)];

    if (qtr) {
      let startMonth, endMonth;
      if (qtr === 1) { startMonth = '01'; endMonth = '03'; }
      else if (qtr === 2) { startMonth = '04'; endMonth = '06'; }
      else if (qtr === 3) { startMonth = '07'; endMonth = '09'; }
      else { startMonth = '10'; endMonth = '12'; }

      incomeQuery += " AND strftime('%m', date) BETWEEN ? AND ?";
      incomeParams.push(startMonth, endMonth);
    }
    const incomeSum = db.prepare(incomeQuery).get(...incomeParams);
    const totalIncome = incomeSum.total || 0;

    // 3. Calculate total expenditure (approved expenditures)
    let expQuery = "SELECT SUM(amount) AS total FROM expenditure_records WHERE status = 'approved' AND strftime('%Y', date) = ?";
    const expParams = [String(yr)];

    if (qtr) {
      let startMonth, endMonth;
      if (qtr === 1) { startMonth = '01'; endMonth = '03'; }
      else if (qtr === 2) { startMonth = '04'; endMonth = '06'; }
      else if (qtr === 3) { startMonth = '07'; endMonth = '09'; }
      else { startMonth = '10'; endMonth = '12'; }

      expQuery += " AND strftime('%m', date) BETWEEN ? AND ?";
      expParams.push(startMonth, endMonth);
    }
    const expSum = db.prepare(expQuery).get(...expParams);
    const totalExpenditure = expSum.total || 0;

    // Save report draft
    const stmt = db.prepare(`
      INSERT INTO budget_reports (title, period, year, quarter, total_income, total_expenditure, total_budget, status, content)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?)
    `);

    const result = stmt.run(
      title,
      period,
      yr,
      qtr,
      totalIncome,
      totalExpenditure,
      totalBudget,
      content || ''
    );

    const newReportId = result.lastInsertRowid;

    // Log Audit
    logAudit(req.user.id, 'REPORT_CREATE', 'budget_reports', newReportId, `Created budget report draft: ${title} for ${period}`, req.ip);

    res.status(201).json({ message: 'Report draft created successfully.', id: newReportId, data: { totalIncome, totalExpenditure, totalBudget } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error compiling report.' });
  }
});

// PUT /api/reports/:id/publish - publish a report draft (captain only)
router.put('/:id/publish', authenticateToken, roleCheck(['captain']), (req, res) => {
  try {
    const report = db.prepare('SELECT * FROM budget_reports WHERE id = ?').get(req.params.id);
    if (!report) {
      return res.status(404).json({ message: 'Report not found.' });
    }

    db.prepare(`
      UPDATE budget_reports 
      SET status = 'published', published_by = ?, published_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(req.user.id, req.params.id);

    // Log Audit
    logAudit(req.user.id, 'REPORT_PUBLISH', 'budget_reports', req.params.id, `Published report: ${report.title}`, req.ip);

    res.json({ message: 'Report published and is now visible to residents.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error publishing report.' });
  }
});

// DELETE /api/reports/:id
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  try {
    const report = db.prepare('SELECT * FROM budget_reports WHERE id = ?').get(req.params.id);
    if (!report) {
      return res.status(404).json({ message: 'Report not found.' });
    }

    db.prepare('DELETE FROM budget_reports WHERE id = ?').run(req.params.id);

    // Log Audit
    logAudit(req.user.id, 'REPORT_DELETE', 'budget_reports', req.params.id, `Deleted report: ${report.title}`, req.ip);

    res.json({ message: 'Report deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting report.' });
  }
});

module.exports = router;
