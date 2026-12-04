const express = require('express');
const router = express.Router();
const { db } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const { getSdgDashboardSummary } = require('../utils/sdgs');

// GET /api/dashboard/stats - summary cards
router.get('/stats', authenticateToken, (req, res) => {
  const currentYear = req.query.year || new Date().getFullYear();

  try {
    // Total budget allocated (AIP)
    const budgetData = db.prepare('SELECT SUM(allocated_amount) AS total FROM budget_items WHERE aip_year = ?').get(parseInt(currentYear, 10));
    
    // Total income
    const incomeData = db.prepare("SELECT SUM(amount) AS total FROM income_records WHERE strftime('%Y', date) = ?").get(String(currentYear));

    // Total expenditure (approved)
    const expData = db.prepare("SELECT SUM(amount) AS total FROM expenditure_records WHERE status = 'approved' AND strftime('%Y', date) = ?").get(String(currentYear));

    // Available funds (sum of available balances)
    const fundsData = db.prepare('SELECT SUM(available_amount) AS total FROM fund_status WHERE fiscal_year = ?').get(parseInt(currentYear, 10));

    // Pending approvals count (expenditures pending captain approval)
    const pendingData = db.prepare("SELECT COUNT(*) AS count FROM expenditure_records WHERE status = 'pending'").get();

    // Active projects count (ongoing budget items)
    const activeProjectsData = db.prepare("SELECT COUNT(*) AS count FROM budget_items WHERE status = 'ongoing' AND aip_year = ?").get(parseInt(currentYear, 10));

    res.json({
      totalBudget: budgetData.total || 0,
      totalIncome: incomeData.total || 0,
      totalExpenditure: expData.total || 0,
      availableFunds: fundsData.total || 0,
      pendingApprovals: pendingData.count || 0,
      activeProjects: activeProjectsData.count || 0
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving dashboard stats.' });
  }
});

// GET /api/dashboard/charts - chart data (monthly, department breakdown, category breakdown)
router.get('/charts', authenticateToken, (req, res) => {
  const currentYear = req.query.year || new Date().getFullYear();

  try {
    // 1. Monthly income vs expenditure (12 months)
    const monthlyData = [];
    const months = [
      { name: 'Jan', val: '01' }, { name: 'Feb', val: '02' }, { name: 'Mar', val: '03' },
      { name: 'Apr', val: '04' }, { name: 'May', val: '05' }, { name: 'Jun', val: '06' },
      { name: 'Jul', val: '07' }, { name: 'Aug', val: '08' }, { name: 'Sep', val: '09' },
      { name: 'Oct', val: '10' }, { name: 'Nov', val: '11' }, { name: 'Dec', val: '12' }
    ];

    const incomeByMonthStmt = db.prepare("SELECT SUM(amount) AS total FROM income_records WHERE strftime('%Y', date) = ? AND strftime('%m', date) = ?");
    const expByMonthStmt = db.prepare("SELECT SUM(amount) AS total FROM expenditure_records WHERE status = 'approved' AND strftime('%Y', date) = ? AND strftime('%m', date) = ?");

    for (const m of months) {
      const inc = incomeByMonthStmt.get(String(currentYear), m.val).total || 0;
      const exp = expByMonthStmt.get(String(currentYear), m.val).total || 0;
      monthlyData.push({
        month: m.name,
        Income: inc,
        Expenditure: exp
      });
    }

    // 2. Budget Allocation by Department
    const deptBudgetData = db.prepare(`
      SELECT department AS name, SUM(allocated_amount) AS value
      FROM budget_items
      WHERE aip_year = ?
      GROUP BY department
    `).all(parseInt(currentYear, 10));

    // 3. Top 5 Expenditure Categories / Departments
    const deptExpData = db.prepare(`
      SELECT department AS category, SUM(amount) AS value
      FROM expenditure_records
      WHERE status = 'approved' AND strftime('%Y', date) = ?
      GROUP BY department
      ORDER BY value DESC
      LIMIT 5
    `).all(String(currentYear));

    // 4. Recent transactions (Last 10 - combining income and expenditure records)
    const recentIncome = db.prepare(`
      SELECT 'income' AS tx_type, source AS description, amount, date, department, reference_number, id, created_at
      FROM income_records
      WHERE strftime('%Y', date) = ?
    `).all(String(currentYear));

    const recentExp = db.prepare(`
      SELECT 'expenditure' AS tx_type, description, amount, date, department, voucher_number AS reference_number, id, created_at
      FROM expenditure_records
      WHERE status = 'approved' AND strftime('%Y', date) = ?
    `).all(String(currentYear));

    // Combine and sort by date/created_at desc, limit 10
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

// GET /api/dashboard/sdg-summary - SDG project & budget statistics for dashboard & resident portal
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
      "SELECT DISTINCT CAST(strftime('%Y', date) AS INTEGER) AS yr FROM income_records WHERE date IS NOT NULL",
      "SELECT DISTINCT CAST(strftime('%Y', date) AS INTEGER) AS yr FROM expenditure_records WHERE date IS NOT NULL"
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
