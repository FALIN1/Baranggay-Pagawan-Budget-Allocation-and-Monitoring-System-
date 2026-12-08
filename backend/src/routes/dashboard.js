const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const { getSdgDashboardSummary } = require('../utils/sdgs');
const { getFiscalYearFinancialSummary } = require('../utils/accounting');

// GET /api/dashboard/stats - single-source-of-truth financial KPIs
router.get('/stats', authenticateToken, (req, res) => {
  const currentYear = req.query.year || new Date().getFullYear();

  try {
    const summary = getFiscalYearFinancialSummary(currentYear);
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
    `);
    const expByMonthStmt = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM expenditure_records
      WHERE status = 'approved'
        AND COALESCE(is_reversed, 0) = 0
        AND COALESCE(aip_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        AND strftime('%m', date) = ?
    `);

    for (const m of months) {
      const inc = incomeByMonthStmt.get(currentYear, m.val).total || 0;
      const exp = expByMonthStmt.get(currentYear, m.val).total || 0;
      monthlyData.push({
        month: m.name,
        Income: inc,
        Expenditure: exp
      });
    }

    const deptBudgetData = db.prepare(`
      SELECT department AS name, SUM(allocated_amount) AS value
      FROM budget_items
      WHERE aip_year = ? AND status != 'cancelled'
      GROUP BY department
    `).all(currentYear);

    const deptExpData = db.prepare(`
      SELECT department AS category, SUM(amount) AS value
      FROM expenditure_records
      WHERE status = 'approved'
        AND COALESCE(is_reversed, 0) = 0
        AND COALESCE(aip_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
      GROUP BY department
      ORDER BY value DESC
      LIMIT 5
    `).all(currentYear);

    const recentIncome = db.prepare(`
      SELECT 'income' AS tx_type, source AS description, amount, date, department, reference_number, id, created_at
      FROM income_records
      WHERE COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        AND COALESCE(is_reversed, 0) = 0
    `).all(currentYear);

    const recentExp = db.prepare(`
      SELECT 'expenditure' AS tx_type, description, amount, date, department, voucher_number AS reference_number, id, created_at
      FROM expenditure_records
      WHERE status = 'approved'
        AND COALESCE(is_reversed, 0) = 0
        AND COALESCE(aip_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
    `).all(currentYear);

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

module.exports = router;
