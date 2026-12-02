const express = require('express');
const router = express.Router();
const { db, logAudit, createNotification, notifyAdmins } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');

// GET /api/expenditures - list expenditures with filters
router.get('/', authenticateToken, (req, res) => {
  const { department, status, startDate, endDate, budget_item_id, search } = req.query;

  try {
    let query = `
      SELECT e.*, b.title AS budget_item_title, b.funding_source,
             u1.full_name AS recorded_by_name, u2.full_name AS approved_by_name
      FROM expenditure_records e
      LEFT JOIN budget_items b ON e.budget_item_id = b.id
      LEFT JOIN users u1 ON e.recorded_by = u1.id
      LEFT JOIN users u2 ON e.approved_by = u2.id
      WHERE 1=1
    `;
    const params = [];

    if (department) {
      query += ' AND e.department = ?';
      params.push(department);
    }
    if (status) {
      query += ' AND e.status = ?';
      params.push(status);
    }
    if (startDate) {
      query += ' AND e.date >= ?';
      params.push(startDate);
    }
    if (endDate) {
      query += ' AND e.date <= ?';
      params.push(endDate);
    }
    if (budget_item_id) {
      query += ' AND e.budget_item_id = ?';
      params.push(parseInt(budget_item_id, 10));
    }
    if (search) {
      query += ' AND (e.description LIKE ? OR e.payee LIKE ? OR e.voucher_number LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    query += ' ORDER BY e.date DESC, e.id DESC';
    const records = db.prepare(query).all(...params);
    res.json(records);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving expenditures.' });
  }
});

// GET /api/expenditures/summary
router.get('/summary', authenticateToken, (req, res) => {
  const year = req.query.year || new Date().getFullYear();
  try {
    const summary = db.prepare(`
      SELECT 
        status,
        SUM(amount) AS total_amount,
        COUNT(id) AS count
      FROM expenditure_records
      WHERE strftime('%Y', date) = ?
      GROUP BY status
    `).all(String(year));

    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving expenditure summary.' });
  }
});

// POST /api/expenditures - record expenditure (treasurer or captain)
router.post('/', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { budget_item_id, description, amount, date, department, payee, voucher_number } = req.body;

  if (!budget_item_id || !description || amount === undefined || !date || !department || !payee || !voucher_number) {
    return res.status(400).json({ message: 'All expenditure details are required.' });
  }

  try {
    // Verify budget item exists, has complete documents, and has enough remaining allocation
    const budgetItem = db.prepare('SELECT title, allocated_amount, used_amount, funding_source, aip_year, status FROM budget_items WHERE id = ?').get(budget_item_id);
    if (!budgetItem) {
      return res.status(404).json({ message: 'Linked budget item not found.' });
    }
    if (budgetItem.status === 'pending_documents') {
      return res.status(400).json({ message: `Cannot charge expenditure to "${budgetItem.title}" because its required supporting documents are not yet complete.` });
    }

    const remainingBudget = budgetItem.allocated_amount - budgetItem.used_amount;
    if (amount > remainingBudget) {
      return res.status(400).json({ 
        message: `Insufficient budget in this category. Remaining allocation is ₱${remainingBudget.toLocaleString()}, but expenditure is ₱${amount.toLocaleString()}.` 
      });
    }

    // Verify fund exists and has enough available amount
    const fund = db.prepare('SELECT id, fund_name, available_amount FROM fund_status WHERE (fund_name = ? OR funding_type = ?) AND fiscal_year = ?')
      .get(budgetItem.funding_source, budgetItem.funding_source, budgetItem.aip_year);
    if (!fund) {
      return res.status(400).json({ message: `Funding source '${budgetItem.funding_source}' for fiscal year ${budgetItem.aip_year} not found in fund status. Please add it first.` });
    }

    if (amount > fund.available_amount) {
      return res.status(400).json({ 
        message: `Insufficient available funds in '${fund.fund_name}'. Available balance is ₱${fund.available_amount.toLocaleString()}, but expenditure is ₱${amount.toLocaleString()}.` 
      });
    }

    // Insert expenditure (default is 'pending' status)
    const stmt = db.prepare(`
      INSERT INTO expenditure_records (budget_item_id, description, amount, date, department, payee, voucher_number, status, recorded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `);

    const result = stmt.run(
      budget_item_id,
      description,
      amount,
      date,
      department,
      payee,
      voucher_number,
      req.user.id
    );

    const newExpId = result.lastInsertRowid;

    // Notify Captain that a new expenditure is awaiting approval
    notifyAdmins(
      `New expenditure of ₱${amount.toLocaleString()} for ${department} department requires approval.`,
      'approval',
      ['captain']
    );

    // Audit log
    logAudit(req.user.id, 'EXPENDITURE_CREATE', 'expenditure_records', newExpId, `Created expenditure: ${description} (₱${amount.toLocaleString()}), pending approval`, req.ip);

    res.status(201).json({ message: 'Expenditure recorded successfully, pending Captain approval.', id: newExpId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error recording expenditure.' });
  }
});

// PUT /api/expenditures/:id/approve - Captain approves or rejects expenditure
router.put('/:id/approve', authenticateToken, roleCheck(['captain']), (req, res) => {
  const { decision } = req.body; // 'approved' or 'rejected'

  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ message: "Decision must be 'approved' or 'rejected'." });
  }

  try {
    const expenditure = db.prepare('SELECT * FROM expenditure_records WHERE id = ?').get(req.params.id);
    if (!expenditure) {
      return res.status(404).json({ message: 'Expenditure record not found.' });
    }

    if (expenditure.status !== 'pending') {
      return res.status(400).json({ message: `This expenditure has already been ${expenditure.status}.` });
    }

    if (decision === 'rejected') {
      db.prepare('UPDATE expenditure_records SET status = ?, approved_by = ? WHERE id = ?')
        .run('rejected', req.user.id, req.params.id);

      // Log Audit
      logAudit(req.user.id, 'EXPENDITURE_REJECT', 'expenditure_records', req.params.id, `Rejected expenditure: ${expenditure.description}`, req.ip);
      
      // Notify Treasurer
      createNotification(expenditure.recorded_by, `Your expenditure voucher #${expenditure.voucher_number} (₱${expenditure.amount.toLocaleString()}) was rejected.`, 'warning');

      return res.json({ message: 'Expenditure has been rejected.' });
    }

    // decision === 'approved' -> execute transaction to update status, budget used, and fund available
    const budgetItem = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(expenditure.budget_item_id);
    if (!budgetItem) {
      return res.status(400).json({ message: 'Associated budget item not found.' });
    }

    // Double check budget item remaining allocation
    const remainingBudget = budgetItem.allocated_amount - budgetItem.used_amount;
    if (expenditure.amount > remainingBudget) {
      return res.status(400).json({ message: 'Cannot approve. Expenditure exceeds remaining budget item allocation.' });
    }

    // Double check fund available balance
    const fund = db.prepare('SELECT * FROM fund_status WHERE (fund_name = ? OR funding_type = ?) AND fiscal_year = ?')
      .get(budgetItem.funding_source, budgetItem.funding_source, budgetItem.aip_year);
    if (!fund) {
      return res.status(400).json({ message: `Funding source '${budgetItem.funding_source}' not found.` });
    }

    if (expenditure.amount > fund.available_amount) {
      return res.status(400).json({ message: 'Cannot approve. Expenditure exceeds available fund balance.' });
    }

    // Transaction execution
    const approveTransaction = db.transaction(() => {
      // 1. Update expenditure record status to approved
      db.prepare('UPDATE expenditure_records SET status = ?, approved_by = ? WHERE id = ?')
        .run('approved', req.user.id, req.params.id);

      // 2. Increase budget item used_amount
      db.prepare('UPDATE budget_items SET used_amount = used_amount + ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(expenditure.amount, expenditure.budget_item_id);

      // 3. Deduct fund available_amount and increase fund used_amount
      db.prepare('UPDATE fund_status SET available_amount = available_amount - ?, used_amount = used_amount + ? WHERE id = ?')
        .run(expenditure.amount, expenditure.amount, fund.id);
    });

    approveTransaction();

    // Log Audits
    logAudit(req.user.id, 'EXPENDITURE_APPROVE', 'expenditure_records', req.params.id, `Approved expenditure: ${expenditure.description}`, req.ip);
    logAudit(req.user.id, 'BUDGET_UTILIZE', 'budget_items', expenditure.budget_item_id, `Used ₱${expenditure.amount.toLocaleString()} from budget item: ${budgetItem.title}`, req.ip);
    logAudit(req.user.id, 'FUND_DECREASE', 'fund_status', fund.id, `Deducted ₱${expenditure.amount.toLocaleString()} from fund: ${fund.fund_name}`, req.ip);

    // Notify Treasurer
    createNotification(expenditure.recorded_by, `Your expenditure voucher #${expenditure.voucher_number} (₱${expenditure.amount.toLocaleString()}) was approved and processed.`, 'success');

    res.json({ message: 'Expenditure approved and budget/fund utilization updated.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error processing expenditure approval.' });
  }
});

// PUT /api/expenditures/:id - edit expenditure record
router.put('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { description, payee, voucher_number } = req.body;

  try {
    const expenditure = db.prepare('SELECT * FROM expenditure_records WHERE id = ?').get(req.params.id);
    if (!expenditure) {
      return res.status(404).json({ message: 'Expenditure record not found.' });
    }

    if (expenditure.status === 'approved') {
      return res.status(400).json({ message: 'Cannot edit an approved expenditure.' });
    }

    db.prepare(`
      UPDATE expenditure_records 
      SET description = ?, payee = ?, voucher_number = ?
      WHERE id = ?
    `).run(
      description || expenditure.description,
      payee || expenditure.payee,
      voucher_number || expenditure.voucher_number,
      req.params.id
    );

    // Log Audit
    logAudit(req.user.id, 'EXPENDITURE_UPDATE', 'expenditure_records', req.params.id, `Updated pending expenditure: ${description || expenditure.description}`, req.ip);

    res.json({ message: 'Expenditure updated successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating expenditure.' });
  }
});

// DELETE /api/expenditures/:id - delete expenditure (cannot delete approved ones)
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  try {
    const expenditure = db.prepare('SELECT * FROM expenditure_records WHERE id = ?').get(req.params.id);
    if (!expenditure) {
      return res.status(404).json({ message: 'Expenditure record not found.' });
    }

    if (expenditure.status === 'approved') {
      return res.status(400).json({ message: 'Cannot delete an approved expenditure.' });
    }

    db.prepare('DELETE FROM expenditure_records WHERE id = ?').run(req.params.id);

    // Log Audit
    logAudit(req.user.id, 'EXPENDITURE_DELETE', 'expenditure_records', req.params.id, `Deleted pending expenditure: ${expenditure.description}`, req.ip);

    res.json({ message: 'Expenditure deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting expenditure.' });
  }
});

module.exports = router;
