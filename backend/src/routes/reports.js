const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { getFiscalYearFinancialSummary, computeAipFundingStatus, formatImplementationStatus, round2 } = require('../utils/accounting');

function buildLiveBreakdown(year, quarter = null, filters = {}) {
  const yr = parseInt(year, 10) || new Date().getFullYear();
  const qtr = quarter ? parseInt(quarter, 10) : null;
  const summary = getFiscalYearFinancialSummary(yr, qtr, filters.department || null);

  let qFilterIncome = '';
  let qFilterExp = '';
  const qParams = [];
  if (qtr && qtr >= 1 && qtr <= 4) {
    const qMap = { 1: ['01', '03'], 2: ['04', '06'], 3: ['07', '09'], 4: ['10', '12'] };
    const [sM, eM] = qMap[qtr];
    qFilterIncome = " AND strftime('%m', date) BETWEEN ? AND ?";
    qFilterExp = " AND strftime('%m', e.date) BETWEEN ? AND ?";
    qParams.push(sM, eM);
  }

  let deptCond = '';
  const deptParam = filters.department ? [filters.department] : [];
  if (filters.department) deptCond = ' AND department = ?';

  let fundCond = '';
  const fundParam = filters.funding_source ? [filters.funding_source] : [];
  if (filters.funding_source) fundCond = ' AND LOWER(funding_source) = LOWER(?)';

  let expCatCond = '';
  const expCatParam = filters.expense_category ? [filters.expense_category] : [];
  if (filters.expense_category) expCatCond = ' AND LOWER(COALESCE(e.expense_category, b.category, \'\')) = LOWER(?)';

  let expStatusCond = '';
  const expStatusParam = filters.approval_status ? [filters.approval_status] : [];
  if (filters.approval_status) expStatusCond = ' AND e.status = ?';

  let dateCondIncome = '';
  let dateCondExp = '';
  const dateParams = [];
  if (filters.startDate) {
    dateCondIncome += ' AND date >= ?';
    dateCondExp += ' AND e.date >= ?';
    dateParams.push(filters.startDate);
  }
  if (filters.endDate) {
    dateCondIncome += ' AND date <= ?';
    dateCondExp += ' AND e.date <= ?';
    dateParams.push(filters.endDate);
  }

  let incSourceCond = '';
  const incSourceParam = filters.income_source ? [`%${filters.income_source}%`] : [];
  if (filters.income_source) incSourceCond = ' AND (source LIKE ? OR category LIKE ?)';

  const byIncomeSource = db.prepare(`
    SELECT source, category, COALESCE(NULLIF(TRIM(funding_source), ''), category) AS funding_source,
           COUNT(id) AS transaction_count,
           COALESCE(SUM(amount), 0) AS total_amount
    FROM income_records
    WHERE COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
      AND COALESCE(is_reversed, 0) = 0
      ${qFilterIncome}
      ${deptCond}
      ${dateCondIncome}
      ${incSourceCond}
    GROUP BY source, category, COALESCE(NULLIF(TRIM(funding_source), ''), category)
    ORDER BY total_amount DESC
  `).all(yr, ...qParams, ...deptParam, ...dateParams, ...(filters.income_source ? [incSourceParam[0], incSourceParam[0]] : []));

  const byDepartment = db.prepare(`
    SELECT department,
           COUNT(id) AS project_count,
           COALESCE(SUM(COALESCE(original_allocated_amount, allocated_amount)), 0) AS original_allocated,
           COALESCE(SUM(allocated_amount), 0) AS current_allocated,
           COALESCE(SUM(CASE WHEN approval_status = 'Approved' THEN allocated_amount ELSE 0 END), 0) AS approved_allocated,
           COALESCE(SUM(used_amount), 0) AS actual_spent,
           COALESCE(SUM(allocated_amount - used_amount), 0) AS remaining_allocation
    FROM budget_items
    WHERE aip_year = ? AND status != 'cancelled' ${deptCond} ${fundCond}
    GROUP BY department
    ORDER BY current_allocated DESC
  `).all(yr, ...deptParam, ...fundParam);

  const byFundingSource = db.prepare(`
    SELECT fund_name, funding_type, opening_balance, received_amount, released_amount,
           total_amount, used_amount, available_amount
    FROM fund_status
    WHERE fiscal_year = ?
    ORDER BY total_amount DESC, fund_name ASC
  `).all(yr);

  const byExpenseCategory = db.prepare(`
    SELECT COALESCE(e.expense_category, b.category, 'Uncategorized') AS expense_category,
           e.status AS approval_status,
           COUNT(e.id) AS voucher_count,
           COALESCE(SUM(e.amount), 0) AS total_amount
    FROM expenditure_records e
    LEFT JOIN budget_items b ON e.budget_item_id = b.id
    WHERE COALESCE(e.aip_year, b.aip_year, CAST(strftime('%Y', e.date) AS INTEGER)) = ?
      AND COALESCE(e.is_reversed, 0) = 0
      ${qFilterExp}
      ${filters.department ? ' AND e.department = ?' : ''}
      ${filters.funding_source ? ' AND LOWER(COALESCE(e.funding_source, b.funding_source, \'\')) = LOWER(?)' : ''}
      ${expCatCond}
      ${expStatusCond}
      ${dateCondExp}
    GROUP BY COALESCE(e.expense_category, b.category, 'Uncategorized'), e.status
    ORDER BY total_amount DESC
  `).all(yr, ...qParams, ...deptParam, ...fundParam, ...expCatParam, ...expStatusParam, ...dateParams);

  const byProject = db.prepare(`
    SELECT b.id, b.title, b.department, b.category, b.funding_source, b.status,
           COALESCE(b.approval_status, 'Draft') AS approval_status,
           COALESCE(b.original_allocated_amount, b.allocated_amount) AS original_allocated_amount,
           b.allocated_amount,
           b.used_amount,
           (b.allocated_amount - b.used_amount) AS remaining_allocation
    FROM budget_items b
    WHERE b.aip_year = ? AND b.status != 'cancelled' ${deptCond} ${fundCond}
    ORDER BY b.allocated_amount DESC
  `).all(yr, ...deptParam, ...fundParam).map(p => ({
    ...p,
    implementation_status: formatImplementationStatus(p.status),
    funding_status: computeAipFundingStatus(yr, p.approval_status)
  }));

  const revisions = db.prepare(`
    SELECT r.*, b.title AS project_title, b.department, b.funding_source
    FROM aip_budget_revisions r
    INNER JOIN budget_items b ON r.budget_item_id = b.id
    WHERE r.aip_year = ?
    ORDER BY r.created_at DESC
  `).all(yr);

  return {
    summary,
    byIncomeSource,
    byDepartment,
    byFundingSource,
    byExpenseCategory,
    byProject,
    revisions
  };
}

// GET /api/reports/live-summary - real-time accurate database breakdown across all dimensions
router.get('/live-summary', authenticateToken, (req, res) => {
  const { year, quarter, department, funding_source, income_source, expense_category, approval_status, startDate, endDate } = req.query;
  try {
    const data = buildLiveBreakdown(year, quarter, {
      department,
      funding_source,
      income_source,
      expense_category,
      approval_status,
      startDate,
      endDate
    });
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error generating live financial breakdown.' });
  }
});

// GET /api/reports - list reports
router.get('/', authenticateToken, (req, res) => {
  const isResident = req.user.role === 'resident';
  try {
    let query = `
      SELECT r.*, u1.full_name AS published_by_name
      FROM budget_reports r
      LEFT JOIN users u1 ON r.published_by = u1.id
    `;
    if (isResident) {
      query += " WHERE r.status = 'published'";
    }
    query += ' ORDER BY r.year DESC, r.quarter DESC, r.created_at DESC';
    res.json(db.prepare(query).all());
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
    if (req.user.role === 'resident' && report.status !== 'published') {
      return res.status(403).json({ message: 'Access denied. Report is not published.' });
    }
    res.json(report);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving report.' });
  }
});

// POST /api/reports - create draft report using accurate single-source-of-truth calculations
router.post('/', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  const { title, period, year, quarter, content } = req.body;

  if (!title || !period || !year) {
    return res.status(400).json({ message: 'Title, period, and year are required.' });
  }

  const yr = parseInt(year, 10);
  const qtr = quarter ? parseInt(quarter, 10) : null;

  try {
    const live = buildLiveBreakdown(yr, qtr);
    const s = live.summary;

    const result = db.prepare(`
      INSERT INTO budget_reports (
        title, period, year, quarter,
        total_income, total_expenditure, total_budget,
        approved_budget, available_fund_balance, pending_expenditures,
        pending_revisions_count, approved_revisions_count, details_json,
        status, content
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)
    `).run(
      title,
      period,
      yr,
      qtr,
      round2(s.actualIncomeReceived),
      round2(s.totalActualExpenditures),
      round2(s.totalProposedBudget),
      round2(s.approvedAipAllocation),
      round2(s.actualAvailableFundBalance),
      round2(s.pendingExpenditures),
      s.pendingRevisionsCount,
      s.approvedRevisionsCount,
      JSON.stringify({
        byIncomeSource: live.byIncomeSource,
        byDepartment: live.byDepartment,
        byFundingSource: live.byFundingSource,
        byExpenseCategory: live.byExpenseCategory
      }),
      content || ''
    );

    const newReportId = result.lastInsertRowid;

    logAudit(
      req.user.id,
      'REPORT_CREATE',
      'budget_reports',
      newReportId,
      `Compiled budget report draft: ${title} for ${period} (Income: ₱${s.actualIncomeReceived}, Approved AIP: ₱${s.approvedAipAllocation}, Exp: ₱${s.totalActualExpenditures}, Available Balance: ₱${s.actualAvailableFundBalance})`,
      req.ip
    );

    res.status(201).json({
      message: 'Report draft compiled accurately from live database records.',
      id: newReportId,
      data: s
    });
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
    logAudit(req.user.id, 'REPORT_DELETE', 'budget_reports', req.params.id, `Deleted report: ${report.title}`, req.ip);

    res.json({ message: 'Report deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting report.' });
  }
});

module.exports = router;
