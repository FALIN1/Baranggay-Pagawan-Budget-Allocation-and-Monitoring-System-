const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const { getSdgDashboardSummary } = require('../utils/sdgs');
const { getFiscalYearFinancialSummary } = require('../utils/accounting');

// GET /api/dashboard/stats - single-source-of-truth financial KPIs
router.get('/stats', authenticateToken, (req, res) => {
  const currentYear = req.query.year || new Date().getFullYear();
  const department = req.query.department ? String(req.query.department).trim() : null;

  try {
    const summary = getFiscalYearFinancialSummary(currentYear, null, department);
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

// GET /api/dashboard/charts - chart data (monthly, department breakdown, category breakdown)
router.get('/charts', authenticateToken, (req, res) => {
  const currentYear = parseInt(req.query.year, 10) || new Date().getFullYear();
  const department = req.query.department ? String(req.query.department).trim() : null;
  const deptCond = department ? ' AND LOWER(TRIM(department)) = LOWER(TRIM(?))' : '';
  const deptParam = department ? [department] : [];

  try {
    const monthlyData = [];
    const months = [
      { name: 'Jan', val: '01' }, { name: 'Feb', val: '02' }, { name: 'Mar', val: '03' },
      { name: 'Apr', val: '04' }, { name: 'May', val: '05' }, { name: 'Jun', val: '06' },
      { name: 'Jul', val: '07' }, { name: 'Aug', val: '08' }, { name: 'Sep', val: '09' },
      { name: 'Oct', val: '10' }, { name: 'Nov', val: '11' }, { name: 'Dec', val: '12' }
    ];

    const incomeByMonthStmt = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM income_records
      WHERE COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        AND strftime('%m', date) = ?
        AND COALESCE(is_reversed, 0) = 0
        ${deptCond}
    `);
    const expByMonthStmt = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM expenditure_records
      WHERE status = 'approved'
        AND COALESCE(is_reversed, 0) = 0
        AND COALESCE(aip_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        AND strftime('%m', date) = ?
        ${deptCond}
    `);

    for (const m of months) {
      const inc = incomeByMonthStmt.get(currentYear, m.val, ...deptParam).total || 0;
      const exp = expByMonthStmt.get(currentYear, m.val, ...deptParam).total || 0;
      monthlyData.push({
        month: m.name,
        Income: inc,
        Expenditure: exp
      });
    }

    const deptBudgetData = db.prepare(`
      SELECT department AS name, SUM(allocated_amount) AS value
      FROM budget_items
      WHERE aip_year = ? AND status != 'cancelled' ${deptCond}
      GROUP BY department
    `).all(currentYear, ...deptParam);

    const deptExpData = db.prepare(`
      SELECT department AS category, SUM(amount) AS value
      FROM expenditure_records
      WHERE status = 'approved'
        AND COALESCE(is_reversed, 0) = 0
        AND COALESCE(aip_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        ${deptCond}
      GROUP BY department
      ORDER BY value DESC
      LIMIT 5
    `).all(currentYear, ...deptParam);

    const recentIncome = db.prepare(`
      SELECT 'income' AS tx_type, source AS description, amount, date, department, reference_number, id, created_at
      FROM income_records
      WHERE COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        AND COALESCE(is_reversed, 0) = 0
        ${deptCond}
    `).all(currentYear, ...deptParam);

    const recentExp = db.prepare(`
      SELECT 'expenditure' AS tx_type, description, amount, date, department, voucher_number AS reference_number, id, created_at
      FROM expenditure_records
      WHERE status = 'approved'
        AND COALESCE(is_reversed, 0) = 0
        AND COALESCE(aip_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        ${deptCond}
    `).all(currentYear, ...deptParam);

    const combined = [...recentIncome, ...recentExp]
      .sort((a, b) => new Date(b.date) - new Date(a.date) || new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 10);

    res.json({
      monthlyComparison: monthlyData,
      budgetByDepartment: deptBudgetData,
      expenditureBreakdown: deptExpData,
      recentActivity: combined,
      sdgBreakdown: getSdgDashboardSummary(currentYear)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving chart data.' });
  }
});

// GET /api/dashboard/sdg-summary
router.get('/sdg-summary', authenticateToken, (req, res) => {
  try {
    const summary = getSdgDashboardSummary(req.query.year || null);
    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving SDG dashboard summary.' });
  }
});

// GET /api/dashboard/years - return all fiscal years in DB merged with standard range
router.get('/years', authenticateToken, (req, res) => {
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
      "SELECT DISTINCT COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) AS yr FROM income_records WHERE date IS NOT NULL",
      "SELECT DISTINCT COALESCE(aip_year, CAST(strftime('%Y', date) AS INTEGER)) AS yr FROM expenditure_records WHERE date IS NOT NULL"
    ];

    for (const q of queries) {
      const rows = db.prepare(q).all();
      for (const r of rows) {
        if (r.yr && !isNaN(Number(r.yr))) {
          yearSet.add(Number(r.yr));
        }
      }
    }

    const years = Array.from(yearSet).sort((a, b) => a - b);
    res.json(years);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving fiscal years.' });
  }
});

// GET /api/dashboard/aip-context - departments, AIP projects, and ledger accounts linked to an AIP Fiscal Year (and optional department)
router.get('/aip-context', authenticateToken, (req, res) => {
  const yr = parseInt(req.query.year, 10) || new Date().getFullYear();
  const department = req.query.department ? String(req.query.department).trim() : null;

  try {
    const deptRows = db.prepare(`
      SELECT DISTINCT department
      FROM budget_items
      WHERE aip_year = ? AND status != 'cancelled' AND department IS NOT NULL AND TRIM(department) != ''
      ORDER BY department ASC
    `).all(yr);

    const projectParams = [yr];
    let deptFilter = '';
    if (department) {
      deptFilter = ' AND LOWER(TRIM(department)) = LOWER(TRIM(?))';
      projectParams.push(department);
    }

    const projects = db.prepare(`
      SELECT id, title, department, category, funding_source, allocated_amount, used_amount,
             COALESCE(approval_status, 'Draft') AS approval_status, status
      FROM budget_items
      WHERE aip_year = ? AND status != 'cancelled' ${deptFilter}
      ORDER BY department ASC, title ASC
    `).all(...projectParams);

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
