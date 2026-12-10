const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const { getSdgDashboardSummary } = require('../utils/sdgs');
const { getFiscalYearFinancialSummary } = require('../utils/accounting');

// GET /api/dashboard/stats
router.get('/stats', authenticateToken, async (req, res) => {
  const currentYear = req.query.year || new Date().getFullYear();
  const department = req.query.department ? String(req.query.department).trim() : null;

  try {
    const summary = await getFiscalYearFinancialSummary(currentYear, null, department);
    res.json({
      year: summary.year,
      totalBudget: summary.approvedAipAllocation,
      totalProposedBudget: summary.totalProposedBudget,
      originalAipAllocation: summary.originalAipAllocation,
      totalIncome: summary.actualIncomeReceived,
      totalReleasedFunds: summary.totalReleasedFunds,
      totalExpenditure: summary.totalActualExpenditures,
      availableFunds: summary.actualAvailableFundBalance,
      pendingApprovals: summary.pendingVouchersCount,
      pendingExpenditures: summary.pendingExpenditures,
      remainingProjectAllocation: summary.remainingProjectAllocation,
      pendingRevisionsCount: summary.pendingRevisionsCount,
      approvedRevisionsCount: summary.approvedRevisionsCount,
      aipStatus: summary.aipStatus,
      aipFundingStatus: summary.aipFundingStatus,
      activeProjects: summary.activeProjects
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving dashboard stats.' });
  }
});

// GET /api/dashboard/charts
router.get('/charts', authenticateToken, async (req, res) => {
  const currentYear = parseInt(req.query.year, 10) || new Date().getFullYear();
  const department = req.query.department ? String(req.query.department).trim() : null;
  const deptCond = department ? ' AND LOWER(TRIM(COALESCE(department, \'\'))) = LOWER(TRIM($3))' : '';
  const deptCond2 = department ? ' AND LOWER(TRIM(COALESCE(department, \'\'))) = LOWER(TRIM($2))' : '';
  const deptParam = department ? [department] : [];

  try {
    const monthlyData = [];
    const months = [
      { name: 'Jan', val: 1 }, { name: 'Feb', val: 2 }, { name: 'Mar', val: 3 },
      { name: 'Apr', val: 4 }, { name: 'May', val: 5 }, { name: 'Jun', val: 6 },
      { name: 'Jul', val: 7 }, { name: 'Aug', val: 8 }, { name: 'Sep', val: 9 },
      { name: 'Oct', val: 10 }, { name: 'Nov', val: 11 }, { name: 'Dec', val: 12 }
    ];

    for (const m of months) {
      const incRow = await db.get(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM income_records
         WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
           AND EXTRACT(MONTH FROM date)::int = $2
           AND COALESCE(is_reversed, FALSE) = FALSE
           ${deptCond}`,
        [currentYear, m.val, ...deptParam]
      );
      const expRow = await db.get(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM expenditure_records
         WHERE status = 'approved'
           AND COALESCE(is_reversed, FALSE) = FALSE
           AND COALESCE(aip_year, EXTRACT(YEAR FROM date)::int) = $1
           AND EXTRACT(MONTH FROM date)::int = $2
           ${deptCond}`,
        [currentYear, m.val, ...deptParam]
      );
      monthlyData.push({
        month: m.name,
        Income: Number(incRow?.total || 0),
        Expenditure: Number(expRow?.total || 0)
      });
    }

    const deptBudgetData = await db.all(
      `SELECT department AS name, SUM(allocated_amount) AS value
       FROM budget_items
       WHERE aip_year = $1 AND status != 'cancelled' ${deptCond2}
       GROUP BY department`,
      [currentYear, ...deptParam]
    );

    const deptExpData = await db.all(
      `SELECT department AS category, SUM(amount) AS value
       FROM expenditure_records
       WHERE status = 'approved'
         AND COALESCE(is_reversed, FALSE) = FALSE
         AND COALESCE(aip_year, EXTRACT(YEAR FROM date)::int) = $1
         ${deptCond2}
       GROUP BY department
       ORDER BY value DESC
       LIMIT 5`,
      [currentYear, ...deptParam]
    );

    const isCreatorViewer = req.user.role === 'creator';
    const creatorActivityFilter = isCreatorViewer ? '' : " AND COALESCE(u_rec.role, '') != 'creator'";

    const recentIncome = await db.all(
      `SELECT 'income' AS tx_type, i.source AS description, i.amount, i.date, i.department, i.reference_number, i.id, i.created_at
       FROM income_records i
       LEFT JOIN users u_rec ON i.recorded_by = u_rec.id
       WHERE COALESCE(i.fiscal_year, EXTRACT(YEAR FROM i.date)::int) = $1
         AND COALESCE(i.is_reversed, FALSE) = FALSE
         ${deptCond2 ? deptCond2.replace('department', 'i.department') : ''}
         ${creatorActivityFilter}`,
      [currentYear, ...deptParam]
    );

    const recentExp = await db.all(
      `SELECT 'expenditure' AS tx_type, e.description, e.amount, e.date, e.department, e.voucher_number AS reference_number, e.id, e.created_at
       FROM expenditure_records e
       LEFT JOIN users u_rec ON e.recorded_by = u_rec.id
       WHERE e.status = 'approved'
         AND COALESCE(e.is_reversed, FALSE) = FALSE
         AND COALESCE(e.aip_year, EXTRACT(YEAR FROM e.date)::int) = $1
         ${deptCond2 ? deptCond2.replace('department', 'e.department') : ''}
         ${creatorActivityFilter}`,
      [currentYear, ...deptParam]
    );

    const combined = [...recentIncome, ...recentExp]
      .sort((a, b) => new Date(b.date) - new Date(a.date) || new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 10);

    res.json({
      monthlyComparison: monthlyData,
      budgetByDepartment: deptBudgetData,
      expenditureBreakdown: deptExpData,
      recentActivity: combined,
      sdgBreakdown: await getSdgDashboardSummary(currentYear)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving chart data.' });
  }
});

// GET /api/dashboard/sdg-summary
router.get('/sdg-summary', authenticateToken, async (req, res) => {
  try {
    const summary = await getSdgDashboardSummary(req.query.year || null);
    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving SDG dashboard summary.' });
  }
});

// GET /api/dashboard/years
router.get('/years', authenticateToken, async (req, res) => {
  try {
    const yearSet = new Set();
    const currentYear = new Date().getFullYear();
    for (let y = 2020; y <= currentYear + 5; y++) {
      yearSet.add(y);
    }

    const queries = [
      'SELECT DISTINCT aip_year AS yr FROM budget_items WHERE aip_year IS NOT NULL',
      'SELECT DISTINCT fiscal_year AS yr FROM fund_status WHERE fiscal_year IS NOT NULL',
      'SELECT DISTINCT year AS yr FROM budget_reports WHERE year IS NOT NULL',
      'SELECT DISTINCT COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) AS yr FROM income_records WHERE date IS NOT NULL',
      'SELECT DISTINCT COALESCE(aip_year, EXTRACT(YEAR FROM date)::int) AS yr FROM expenditure_records WHERE date IS NOT NULL'
    ];

    for (const q of queries) {
      const rows = await db.all(q);
      for (const r of rows) {
        if (r.yr && !isNaN(Number(r.yr))) {
          yearSet.add(Number(r.yr));
        }
      }
    }

    res.json(Array.from(yearSet).sort((a, b) => a - b));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving fiscal years.' });
  }
});

// GET /api/dashboard/aip-context
router.get('/aip-context', authenticateToken, async (req, res) => {
  const yr = parseInt(req.query.year, 10) || new Date().getFullYear();
  const department = req.query.department ? String(req.query.department).trim() : null;

  try {
    const deptRows = await db.all(
      `SELECT DISTINCT department
       FROM budget_items
       WHERE aip_year = $1 AND status != 'cancelled' AND department IS NOT NULL AND TRIM(department) != ''
       ORDER BY department ASC`,
      [yr]
    );

    const projectParams = [yr];
    let deptFilter = '';
    if (department) {
      projectParams.push(department);
      deptFilter = ` AND LOWER(TRIM(department)) = LOWER(TRIM($${projectParams.length}))`;
    }

    const projects = await db.all(
      `SELECT id, title, department, category, funding_source, allocated_amount, used_amount,
              COALESCE(approval_status, 'Draft') AS approval_status, status
       FROM budget_items
       WHERE aip_year = $1 AND status != 'cancelled' ${deptFilter}
       ORDER BY department ASC, title ASC`,
      projectParams
    );

    const ledgerSet = new Set();
    for (const p of projects) {
      if (p.funding_source && String(p.funding_source).trim()) {
        ledgerSet.add(String(p.funding_source).trim());
      }
    }

    res.json({
      year: yr,
      department: department || null,
      departments: deptRows.map(r => r.department),
      projects,
      ledgerAccounts: Array.from(ledgerSet)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving AIP context.' });
  }
});

module.exports = router;
