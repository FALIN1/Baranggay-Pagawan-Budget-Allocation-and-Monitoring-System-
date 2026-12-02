const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');

// GET /api/income - list income records with filters
router.get('/', authenticateToken, (req, res) => {
  const { category, department, startDate, endDate, search } = req.query;

  try {
    let query = 'SELECT i.*, u.full_name AS recorded_by_name FROM income_records i LEFT JOIN users u ON i.recorded_by = u.id WHERE 1=1';
    const params = [];

    if (category) {
      query += ' AND i.category = ?';
      params.push(category);
    }
    if (department) {
      query += ' AND i.department = ?';
      params.push(department);
    }
    if (startDate) {
      query += ' AND i.date >= ?';
      params.push(startDate);
    }
    if (endDate) {
      query += ' AND i.date <= ?';
      params.push(endDate);
    }
    if (search) {
      query += ' AND (i.source LIKE ? OR i.description LIKE ? OR i.reference_number LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    query += ' ORDER BY i.date DESC, i.id DESC';
    const records = db.prepare(query).all(...params);
    res.json(records);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving income records.' });
  }
});

// GET /api/income/summary - income statistics
router.get('/summary', authenticateToken, (req, res) => {
  const currentYear = new Date().getFullYear();
  const currentMonth = String(new Date().getMonth() + 1).padStart(2, '0');
  const currentQuarter = Math.floor((new Date().getMonth() + 3) / 3);

  try {
    // Total income this year
    const yearData = db.prepare("SELECT SUM(amount) AS total FROM income_records WHERE strftime('%Y', date) = ?").get(String(currentYear));
    
    // Total income this month
    const monthData = db.prepare("SELECT SUM(amount) AS total FROM income_records WHERE strftime('%Y', date) = ? AND strftime('%m', date) = ?").get(String(currentYear), currentMonth);
    
    // Total income this quarter
    let startMonthOfQuarter, endMonthOfQuarter;
    if (currentQuarter === 1) { startMonthOfQuarter = '01'; endMonthOfQuarter = '03'; }
    else if (currentQuarter === 2) { startMonthOfQuarter = '04'; endMonthOfQuarter = '06'; }
    else if (currentQuarter === 3) { startMonthOfQuarter = '07'; endMonthOfQuarter = '09'; }
    else { startMonthOfQuarter = '10'; endMonthOfQuarter = '12'; }

    const quarterData = db.prepare(`
      SELECT SUM(amount) AS total 
      FROM income_records 
      WHERE strftime('%Y', date) = ? 
      AND strftime('%m', date) BETWEEN ? AND ?
    `).get(String(currentYear), startMonthOfQuarter, endMonthOfQuarter);

    res.json({
      thisMonth: monthData.total || 0,
      thisQuarter: quarterData.total || 0,
      thisYear: yearData.total || 0
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving income summary.' });
  }
});

// POST /api/income - create income record (treasurer/captain only)
router.post('/', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { source, amount, date, category, description, reference_number, department } = req.body;

  if (!source || amount === undefined || !date || !category || !department) {
    return res.status(400).json({ message: 'Source, amount, date, category, and department are required.' });
  }

  try {
    const stmt = db.prepare(`
      INSERT INTO income_records (source, amount, date, category, description, reference_number, department, recorded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = stmt.run(
      source,
      amount,
      date,
      category,
      description || '',
      reference_number || '',
      department,
      req.user.id
    );

    const newRecordId = result.lastInsertRowid;

    // Log Audit
    logAudit(req.user.id, 'INCOME_CREATE', 'income_records', newRecordId, `Recorded income from ${source}: ₱${amount.toLocaleString()}`, req.ip);

    // Automatically add to corresponding fund if applicable (e.g. IRA, SEF, or general fund)
    // Find a fund that matches the category or funding type
    const fund = db.prepare('SELECT id, total_amount, available_amount FROM fund_status WHERE funding_type = ? AND fiscal_year = ?').get(category, new Date(date).getFullYear());
    if (fund) {
      db.prepare('UPDATE fund_status SET total_amount = total_amount + ?, available_amount = available_amount + ? WHERE id = ?')
        .run(amount, amount, fund.id);
      logAudit(req.user.id, 'FUND_UPDATE', 'fund_status', fund.id, `Automatically added income of ₱${amount.toLocaleString()} to ${category} fund`, req.ip);
    } else {
      // Add to general IRA fund if category doesn't match a specific fund type
      const defaultFund = db.prepare("SELECT id FROM fund_status WHERE funding_type = 'IRA' AND fiscal_year = ?").get(new Date(date).getFullYear());
      if (defaultFund) {
        db.prepare('UPDATE fund_status SET total_amount = total_amount + ?, available_amount = available_amount + ? WHERE id = ?')
          .run(amount, amount, defaultFund.id);
      }
    }

    res.status(201).json({ message: 'Income record created successfully.', id: newRecordId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error creating income record.' });
  }
});

// PUT /api/income/:id - update income record (treasurer/captain only)
router.put('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { source, amount, date, category, description, reference_number, department } = req.body;

  try {
    const record = db.prepare('SELECT * FROM income_records WHERE id = ?').get(req.params.id);
    if (!record) {
      return res.status(404).json({ message: 'Income record not found.' });
    }

    const stmt = db.prepare(`
      UPDATE income_records 
      SET source = ?, amount = ?, date = ?, category = ?, description = ?, reference_number = ?, department = ?
      WHERE id = ?
    `);

    stmt.run(
      source || record.source,
      amount !== undefined ? amount : record.amount,
      date || record.date,
      category || record.category,
      description !== undefined ? description : record.description,
      reference_number !== undefined ? reference_number : record.reference_number,
      department || record.department,
      req.params.id
    );

    // If amount changed, adjust the funds
    if (amount !== undefined && amount !== record.amount) {
      const diff = amount - record.amount;
      const fund = db.prepare('SELECT id FROM fund_status WHERE funding_type = ? AND fiscal_year = ?').get(category || record.category, new Date(date || record.date).getFullYear());
      if (fund) {
        db.prepare('UPDATE fund_status SET total_amount = total_amount + ?, available_amount = available_amount + ? WHERE id = ?')
          .run(diff, diff, fund.id);
      }
    }

    // Audit log
    logAudit(req.user.id, 'INCOME_UPDATE', 'income_records', req.params.id, `Updated income record from ${source || record.source}`, req.ip);

    res.json({ message: 'Income record updated successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating income record.' });
  }
});

// DELETE /api/income/:id - delete income record (treasurer/captain only)
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  try {
    const record = db.prepare('SELECT * FROM income_records WHERE id = ?').get(req.params.id);
    if (!record) {
      return res.status(404).json({ message: 'Income record not found.' });
    }

    // Adjust the fund
    const fund = db.prepare('SELECT id FROM fund_status WHERE funding_type = ? AND fiscal_year = ?').get(record.category, new Date(record.date).getFullYear());
    if (fund) {
      db.prepare('UPDATE fund_status SET total_amount = total_amount - ?, available_amount = available_amount - ? WHERE id = ?')
        .run(record.amount, record.amount, fund.id);
    }

    db.prepare('DELETE FROM income_records WHERE id = ?').run(req.params.id);

    // Audit log
    logAudit(req.user.id, 'INCOME_DELETE', 'income_records', req.params.id, `Deleted income record from ${record.source} of ₱${record.amount.toLocaleString()}`, req.ip);

    res.json({ message: 'Income record deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting income record.' });
  }
});

module.exports = router;
