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
    const [summary, latestYearRow] = await Promise.all([
      getFiscalYearFinancialSummary(currentYear, null, department),
      db.get(
        `SELECT aip_year
         FROM budget_items
         WHERE aip_year IS NOT NULL AND status != 'cancelled'
         GROUP BY aip_year
         ORDER BY MAX(CASE WHEN approval_status = 'Approved' THEN 1 ELSE 0 END) DESC, aip_year DESC
         LIMIT 1`
      )
    ]);
    const isResident = req.user.role === 'resident';
    res.json({
      year: summary.year,
      latestAipYear: latestYearRow?.aip_year ? Number(latestYearRow.aip_year) : null,
      totalBudget: summary.approvedAipAllocation,
      totalProposedBudget: isResident ? summary.approvedAipAllocation : summary.totalProposedBudget,
      originalAipAllocation: summary.originalAipAllocation,
      totalIncome: summary.actualIncomeReceived,
      totalReleasedFunds: summary.totalReleasedFunds,
      totalExpenditure: summary.totalActualExpenditures,
      availableFunds: summary.actualAvailableFundBalance,
      pendingApprovals: isResident ? 0 : summary.pendingVouchersCount,
      pendingExpenditures: isResident ? 0 : summary.pendingExpenditures,
      remainingProjectAllocation: summary.remainingProjectAllocation,
      pendingRevisionsCount: isResident ? 0 : summary.pendingRevisionsCount,
      approvedRevisionsCount: summary.approvedRevisionsCount,
      aipStatus: isResident ? (summary.aipStatus === 'Approved' ? 'Approved' : null) : summary.aipStatus,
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
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const isCreatorViewer = req.user.role === 'creator';
    const creatorActivityFilter = isCreatorViewer ? '' : " AND COALESCE(u_rec.role, '') != 'creator'";

    // Batch in small groups (max 4 concurrent queries) to avoid exhausting Supabase pooler connections
    const [monthlyIncRows, monthlyExpRows, deptBudgetData, deptExpData] = await Promise.all([
      db.all(
        `SELECT EXTRACT(MONTH FROM date)::int AS month_num, COALESCE(SUM(amount), 0) AS total
         FROM income_records
         WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
           AND COALESCE(is_reversed, FALSE) = FALSE
           ${deptCond2}
         GROUP BY EXTRACT(MONTH FROM date)::int`,
        [currentYear, ...deptParam]
      ),
      db.all(
        `SELECT EXTRACT(MONTH FROM date)::int AS month_num, COALESCE(SUM(amount), 0) AS total
         FROM expenditure_records
         WHERE status = 'approved'
           AND COALESCE(is_reversed, FALSE) = FALSE
           AND COALESCE(aip_year, EXTRACT(YEAR FROM date)::int) = $1
           ${deptCond2}
         GROUP BY EXTRACT(MONTH FROM date)::int`,
        [currentYear, ...deptParam]
      ),
      db.all(
        `SELECT department AS name, SUM(allocated_amount) AS value
         FROM budget_items
         WHERE aip_year = $1 AND status != 'cancelled'
           ${req.user.role === 'resident' ? "AND approval_status = 'Approved'" : ''}
           ${deptCond2}
         GROUP BY department`,
        [currentYear, ...deptParam]
      ),
      db.all(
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
      )
    ]);

    const [recentIncome, recentExp, sdgBreakdown] = await Promise.all([
      db.all(
        `SELECT 'income' AS tx_type, i.source AS description, i.amount, i.date, i.department, i.reference_number, i.id, i.created_at
         FROM income_records i
         LEFT JOIN users u_rec ON i.recorded_by = u_rec.id
         WHERE COALESCE(i.fiscal_year, EXTRACT(YEAR FROM i.date)::int) = $1
           AND COALESCE(i.is_reversed, FALSE) = FALSE
           ${deptCond2 ? deptCond2.replace('department', 'i.department') : ''}
           ${creatorActivityFilter}
         ORDER BY i.date DESC, i.created_at DESC
         LIMIT 10`,
        [currentYear, ...deptParam]
      ),
      db.all(
        `SELECT 'expenditure' AS tx_type, e.description, e.amount, e.date, e.department, e.voucher_number AS reference_number, e.id, e.created_at
         FROM expenditure_records e
         LEFT JOIN users u_rec ON e.recorded_by = u_rec.id
         WHERE e.status = 'approved'
           AND COALESCE(e.is_reversed, FALSE) = FALSE
           AND COALESCE(e.aip_year, EXTRACT(YEAR FROM e.date)::int) = $1
           ${deptCond2 ? deptCond2.replace('department', 'e.department') : ''}
           ${creatorActivityFilter}
         ORDER BY e.date DESC, e.created_at DESC
         LIMIT 10`,
        [currentYear, ...deptParam]
      ),
      getSdgDashboardSummary(currentYear, {
        approvedOnly: req.user.role === 'resident'
      })
    ]);

    const incByMonth = new Map(monthlyIncRows.map(r => [Number(r.month_num), Number(r.total || 0)]));
    const expByMonth = new Map(monthlyExpRows.map(r => [Number(r.month_num), Number(r.total || 0)]));
    const monthlyData = monthNames.map((name, idx) => ({
      month: name,
      Income: incByMonth.get(idx + 1) || 0,
      Expenditure: expByMonth.get(idx + 1) || 0
    }));

    const combined = [...recentIncome, ...recentExp]
      .sort((a, b) => new Date(b.date) - new Date(a.date) || new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 10);

    res.json({
      monthlyComparison: monthlyData,
      budgetByDepartment: deptBudgetData,
      expenditureBreakdown: deptExpData,
      recentActivity: combined,
      sdgBreakdown
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving chart data.' });
  }
});

// GET /api/dashboard/sdg-summary
router.get('/sdg-summary', authenticateToken, async (req, res) => {
  try {
    const summary = await getSdgDashboardSummary(req.query.year || null, {
      approvedOnly: req.user.role === 'resident'
    });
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

    const allResults = await Promise.all(queries.map((q) => db.all(q)));
    for (const rows of allResults) {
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
    const approvedFilter = req.user.role === 'resident' ? " AND approval_status = 'Approved'" : '';
    const deptRows = await db.all(
      `SELECT DISTINCT department
       FROM budget_items
       WHERE aip_year = $1 AND status != 'cancelled' ${approvedFilter} AND department IS NOT NULL AND TRIM(department) != ''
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
       WHERE aip_year = $1 AND status != 'cancelled' ${approvedFilter} ${deptFilter}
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
