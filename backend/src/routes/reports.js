const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { ROLES, getCreatorIdSet, redactCreatorMetadata } = require('../config/security');
const { getAllowedRoles } = require('../config/permissions');
const { getFiscalYearFinancialSummary, computeAipFundingStatus, formatImplementationStatus, round2 } = require('../utils/accounting');

const STAFF_ROLES = getAllowedRoles('REPORTS_CREATE');

async function buildLiveBreakdown(year, quarter = null, filters = {}) {
  const yr = parseInt(year, 10) || new Date().getFullYear();
  const qtr = quarter ? parseInt(quarter, 10) : null;

  let qFilterIncome = '';
  let qFilterExp = '';
  const incParams = [yr];
  const expParams = [yr];
  const deptBudgetParams = [yr];
  const projParams = [yr];

  if (qtr && qtr >= 1 && qtr <= 4) {
    const qMap = { 1: [1, 3], 2: [4, 6], 3: [7, 9], 4: [10, 12] };
    const [sM, eM] = qMap[qtr];
    incParams.push(sM, eM);
    qFilterIncome = ` AND EXTRACT(MONTH FROM date)::int BETWEEN $${incParams.length - 1} AND $${incParams.length}`;
    expParams.push(sM, eM);
    qFilterExp = ` AND EXTRACT(MONTH FROM e.date)::int BETWEEN $${expParams.length - 1} AND $${expParams.length}`;
  }

  let incExtra = '';
  if (filters.department) {
    incParams.push(filters.department);
    incExtra += ` AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(TRIM($${incParams.length}))`;
    deptBudgetParams.push(filters.department);
    projParams.push(filters.department);
    expParams.push(filters.department);
  }
  if (filters.startDate) {
    incParams.push(filters.startDate);
    incExtra += ` AND date >= $${incParams.length}`;
  }
  if (filters.endDate) {
    incParams.push(filters.endDate);
    incExtra += ` AND date <= $${incParams.length}`;
  }
  if (filters.income_source) {
    incParams.push(`%${filters.income_source}%`);
    incExtra += ` AND (source ILIKE $${incParams.length} OR category ILIKE $${incParams.length})`;
  }
  if (filters.funding_source) {
    incParams.push(filters.funding_source);
    incExtra += ` AND LOWER(COALESCE(NULLIF(TRIM(funding_source), ''), category, '')) = LOWER($${incParams.length})`;
  }

  let bDeptFilter = '';
  if (filters.department) bDeptFilter += ' AND LOWER(TRIM(department)) = LOWER(TRIM($2))';
  if (filters.funding_source) {
    deptBudgetParams.push(filters.funding_source);
    bDeptFilter += ` AND LOWER(COALESCE(funding_source, '')) = LOWER($${deptBudgetParams.length})`;
  }
  if (filters.approval_status) {
    deptBudgetParams.push(filters.approval_status);
    bDeptFilter += ` AND LOWER(COALESCE(approval_status, 'Draft')) = LOWER($${deptBudgetParams.length})`;
  }

  const fundParams = [yr];
  let fundFilter = '';
  if (filters.funding_source) {
    fundParams.push(filters.funding_source);
    fundFilter = ` AND LOWER(fund_name) = LOWER($${fundParams.length})`;
  }

  let expExtra = '';
  if (filters.department) {
    expExtra += ` AND LOWER(TRIM(e.department)) = LOWER(TRIM($${expParams.length}))`;
  }
  if (filters.funding_source) {
    expParams.push(filters.funding_source);
    expExtra += ` AND LOWER(COALESCE(e.funding_source, b.funding_source, '')) = LOWER($${expParams.length})`;
  }
  if (filters.expense_category) {
    expParams.push(filters.expense_category);
    expExtra += ` AND LOWER(COALESCE(e.expense_category, b.category, '')) = LOWER($${expParams.length})`;
  }
  if (filters.approval_status) {
    expParams.push(filters.approval_status);
    expExtra += ` AND LOWER(COALESCE(e.status, '')) = LOWER($${expParams.length})`;
  }
  if (filters.startDate) {
    expParams.push(filters.startDate);
    expExtra += ` AND e.date >= $${expParams.length}`;
  }
  if (filters.endDate) {
    expParams.push(filters.endDate);
    expExtra += ` AND e.date <= $${expParams.length}`;
  }

  let pExtra = '';
  if (filters.department) pExtra += ' AND LOWER(TRIM(b.department)) = LOWER(TRIM($2))';
  if (filters.funding_source) {
    projParams.push(filters.funding_source);
    pExtra += ` AND LOWER(COALESCE(b.funding_source, '')) = LOWER($${projParams.length})`;
  }
  if (filters.expense_category) {
    projParams.push(filters.expense_category);
    pExtra += ` AND LOWER(COALESCE(b.category, '')) = LOWER($${projParams.length})`;
  }
  if (filters.approval_status) {
    projParams.push(filters.approval_status);
    pExtra += ` AND LOWER(COALESCE(b.approval_status, 'Draft')) = LOWER($${projParams.length})`;
  }

  const [
    summary,
    byIncomeSource,
    byDepartment,
    byFundingSource,
    byExpenseCategory,
    rawProjects,
    revisions
  ] = await Promise.all([
    getFiscalYearFinancialSummary(yr, qtr, filters.department || null),
    db.all(
      `SELECT source, category, COALESCE(NULLIF(TRIM(funding_source), ''), category) AS funding_source,
              COUNT(id)::int AS transaction_count,
              COALESCE(SUM(amount), 0) AS total_amount
       FROM income_records
       WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
         AND COALESCE(is_reversed, FALSE) = FALSE
         ${qFilterIncome}
         ${incExtra}
       GROUP BY source, category, COALESCE(NULLIF(TRIM(funding_source), ''), category)
       ORDER BY total_amount DESC`,
      incParams
    ),
    db.all(
      `SELECT department,
              COUNT(id)::int AS project_count,
              COALESCE(SUM(COALESCE(original_allocated_amount, allocated_amount)), 0) AS original_allocated,
              COALESCE(SUM(allocated_amount), 0) AS current_allocated,
              COALESCE(SUM(CASE WHEN approval_status = 'Approved' THEN allocated_amount ELSE 0 END), 0) AS approved_allocated,
              COALESCE(SUM(used_amount), 0) AS actual_spent,
              COALESCE(SUM(allocated_amount - used_amount), 0) AS remaining_allocation
       FROM budget_items
       WHERE aip_year = $1 AND status != 'cancelled' ${bDeptFilter}
       GROUP BY department
       ORDER BY current_allocated DESC`,
      deptBudgetParams
    ),
    db.all(
      `SELECT fund_name, funding_type, opening_balance, received_amount, released_amount,
              total_amount, used_amount, available_amount
       FROM fund_status
       WHERE fiscal_year = $1 ${fundFilter}
       ORDER BY total_amount DESC, fund_name ASC`,
      fundParams
    ),
    db.all(
      `SELECT COALESCE(e.expense_category, b.category, 'Uncategorized') AS expense_category,
              e.status AS approval_status,
              COUNT(e.id)::int AS voucher_count,
              COALESCE(SUM(e.amount), 0) AS total_amount
       FROM expenditure_records e
       LEFT JOIN budget_items b ON e.budget_item_id = b.id
       WHERE COALESCE(e.aip_year, b.aip_year, EXTRACT(YEAR FROM e.date)::int) = $1
         AND COALESCE(e.is_reversed, FALSE) = FALSE
         ${qFilterExp}
         ${expExtra}
       GROUP BY COALESCE(e.expense_category, b.category, 'Uncategorized'), e.status
       ORDER BY total_amount DESC`,
      expParams
    ),
    db.all(
      `SELECT b.id, b.title, b.department, b.category, b.funding_source, b.status,
              COALESCE(b.approval_status, 'Draft') AS approval_status,
              COALESCE(b.original_allocated_amount, b.allocated_amount) AS original_allocated_amount,
              b.allocated_amount,
              b.used_amount,
              (b.allocated_amount - b.used_amount) AS remaining_allocation
       FROM budget_items b
       WHERE b.aip_year = $1 AND b.status != 'cancelled' ${pExtra}
       ORDER BY b.allocated_amount DESC`,
      projParams
    ),
    db.all(
      `SELECT r.*, b.title AS project_title, b.department, b.funding_source
       FROM aip_budget_revisions r
       INNER JOIN budget_items b ON r.budget_item_id = b.id
       WHERE r.aip_year = $1
       ORDER BY r.created_at DESC`,
      [yr]
    )
  ]);

  const distinctStatuses = [...new Set(rawProjects.map(p => String(p.approval_status || 'Draft')))];
  const statusEntries = await Promise.all(
    distinctStatuses.map(async (st) => {
      if (st === summary.aipStatus && summary.aipFundingStatus) {
        return [st, summary.aipFundingStatus];
      }
      return [st, await computeAipFundingStatus(yr, st)];
    })
  );
  const fundingStatusCache = new Map(statusEntries);
  const byProject = rawProjects.map((p) => ({
    ...p,
    implementation_status: formatImplementationStatus(p.status),
    funding_status: fundingStatusCache.get(String(p.approval_status || 'Draft')) ?? null
  }));

  const hasSubFilters = Boolean(
    filters.funding_source || filters.income_source || filters.expense_category || filters.startDate || filters.endDate
  );
  const filteredIncomeTotal = round2(byIncomeSource.reduce((s, r) => s + Number(r.total_amount || 0), 0));
  const filteredApprovedExpTotal = round2(
    byExpenseCategory
      .filter((r) => r.approval_status === 'approved')
      .reduce((s, r) => s + Number(r.total_amount || 0), 0)
  );
  const finalSummary = hasSubFilters
    ? {
        ...summary,
        actualIncomeReceived: filteredIncomeTotal,
        totalActualExpenditures: filteredApprovedExpTotal
      }
    : summary;

  return {
    summary: finalSummary,
    byIncomeSource,
    byDepartment,
    byFundingSource,
    byExpenseCategory,
    byProject,
    revisions
  };
}

// GET /api/reports/live-summary
router.get('/live-summary', authenticateToken, async (req, res) => {
  const { year, quarter, department, funding_source, income_source, expense_category, approval_status, startDate, endDate } = req.query;
  const isResident = req.user.role === ROLES.RESIDENT;
  try {
    const data = await buildLiveBreakdown(year, quarter, {
      department,
      funding_source,
      income_source,
      expense_category,
      approval_status: isResident ? 'Approved' : approval_status,
      startDate,
      endDate,
      approvedOnly: isResident
    });
    if (isResident) {
      data.summary = {
        ...data.summary,
        totalProposedBudget: data.summary.approvedAipAllocation,
        pendingExpenditures: 0,
        pendingVouchersCount: 0,
        pendingRevisionsCount: 0,
        aipStatus: data.summary.aipStatus === 'Approved' ? 'Approved' : null
      };
      data.byProject = (data.byProject || []).filter((p) => p.approval_status === 'Approved' && p.status !== 'cancelled');
      data.revisions = (data.revisions || [])
        .filter((r) => r.status === 'Approved')
        .map((r) => ({ ...r, reviewer_remarks: null }));
    }
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error generating live financial breakdown.' });
  }
});

// GET /api/reports
router.get('/', authenticateToken, async (req, res) => {
  const isResident = req.user.role === ROLES.RESIDENT;
  try {
    let query = `
      SELECT r.*, u1.full_name AS published_by_name
      FROM budget_reports r
      LEFT JOIN users u1 ON r.published_by = u1.id
    `;
    if (isResident) {
      query += " WHERE r.status = 'published'";
    }
    query += ' ORDER BY r.year DESC, r.quarter DESC NULLS LAST, r.created_at DESC';
    const [rows, creatorIds] = await Promise.all([
      db.all(query),
      getCreatorIdSet(db)
    ]);
    res.json(rows.map(row => redactCreatorMetadata(row, creatorIds, req.user.role)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving reports.' });
  }
});

// GET /api/reports/:id
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const report = await db.get(
      `SELECT r.*, u1.full_name AS published_by_name
       FROM budget_reports r
       LEFT JOIN users u1 ON r.published_by = u1.id
       WHERE r.id = $1`,
      [req.params.id]
    );
    if (!report) return res.status(404).json({ message: 'Report not found.' });
    if (req.user.role === ROLES.RESIDENT && report.status !== 'published') {
      return res.status(403).json({ message: 'Access denied. Report is not published.' });
    }
    const creatorIds = await getCreatorIdSet(db);
    res.json(redactCreatorMetadata(report, creatorIds, req.user.role));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving report.' });
  }
});

// POST /api/reports
router.post('/', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  const { title, period, year, quarter, content } = req.body;
  if (!title || !period || !year) {
    return res.status(400).json({ message: 'Title, period, and year are required.' });
  }

  const yr = parseInt(year, 10);
  const qtr = quarter ? parseInt(quarter, 10) : null;

  try {
    const live = await buildLiveBreakdown(yr, qtr);
    const s = live.summary;

    const result = await db.run(
      `INSERT INTO budget_reports (
         title, period, year, quarter,
         total_income, total_expenditure, total_budget,
         total_released, available_balance, pending_expenditure,
         status, content
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'draft', $11)
       RETURNING id`,
      [
        title,
        period,
        yr,
        qtr,
        round2(s.actualIncomeReceived),
        round2(s.totalActualExpenditures),
        round2(s.approvedAipAllocation || s.totalProposedBudget),
        round2(s.totalReleasedFunds),
        round2(s.actualAvailableFundBalance),
        round2(s.pendingExpenditures),
        content || ''
      ]
    );

    const newReportId = result.id;
    await logAudit(
      req.user.id,
      'REPORT_CREATE',
      'budget_reports',
      newReportId,
      `Compiled budget report draft: ${title} for ${period}`,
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

// PUT /api/reports/:id/publish
router.put('/:id/publish', authenticateToken, roleCheck([ROLES.CREATOR, ROLES.CAPTAIN]), async (req, res) => {
  try {
    const report = await db.get('SELECT * FROM budget_reports WHERE id = $1', [req.params.id]);
    if (!report) return res.status(404).json({ message: 'Report not found.' });

    await db.run(
      "UPDATE budget_reports SET status = 'published', published_by = $1, published_at = CURRENT_TIMESTAMP WHERE id = $2",
      [req.user.id, req.params.id]
    );

    await logAudit(req.user.id, 'REPORT_PUBLISH', 'budget_reports', req.params.id, `Published report: ${report.title}`, req.ip);
    res.json({ message: 'Report published and is now visible to residents.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error publishing report.' });
  }
});

// DELETE /api/reports/:id
router.delete('/:id', authenticateToken, roleCheck([ROLES.CREATOR, ROLES.CAPTAIN, ROLES.TREASURER]), async (req, res) => {
  try {
    const report = await db.get('SELECT * FROM budget_reports WHERE id = $1', [req.params.id]);
    if (!report) return res.status(404).json({ message: 'Report not found.' });

    await db.run('DELETE FROM budget_reports WHERE id = $1', [req.params.id]);
    await logAudit(req.user.id, 'REPORT_DELETE', 'budget_reports', req.params.id, `Deleted report: ${report.title}`, req.ip);
    res.json({ message: 'Report deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting report.' });
  }
});

module.exports = router;
