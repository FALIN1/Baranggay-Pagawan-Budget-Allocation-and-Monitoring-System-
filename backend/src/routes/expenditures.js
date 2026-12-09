const express = require('express');
const router = express.Router();
const { db, logAudit, createNotification, notifyAdmins } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const {
  supportingUpload,
  SUPPORTING_ALLOWED_EXTS,
  cleanupUploadedFiles,
  scanFilesOrReject,
  saveTransactionAttachments,
  loadAttachmentsMap
} = require('../utils/attachments');
const {
  round2,
  findFundRow,
  ensureZeroCashFundBucket,
  syncFundLedger,
  syncBudgetItemUtilization,
  getFiscalYearFinancialSummary
} = require('../utils/accounting');

function parseValidDate(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr).trim())) return null;
  const d = new Date(`${String(dateStr).trim()}T00:00:00Z`);
  return isNaN(d.getTime()) ? null : String(dateStr).trim();
}

function isProjectEligibleForExpenditure(budgetItem) {
  if (!budgetItem) return { ok: false, message: 'Linked budget item not found.' };
  if (budgetItem.status === 'cancelled') {
    return { ok: false, message: `Project "${budgetItem.title}" is cancelled and cannot be charged.` };
  }
  const isApproved = budgetItem.approval_status === 'Approved' || ['planned', 'ongoing', 'completed'].includes(budgetItem.status);
  if (!isApproved) {
    return {
      ok: false,
      message: `Cannot charge expenditure to "${budgetItem.title}" because its AIP approval status is "${budgetItem.approval_status || 'Draft'}". The AIP must be Approved first.`
    };
  }
  if (budgetItem.status === 'pending_documents') {
    return {
      ok: false,
      message: `Cannot charge expenditure to "${budgetItem.title}" because its required supporting documents checklist is not yet complete.`
    };
  }
  return { ok: true };
}

// GET /api/expenditures - list expenditures with filters and private attachments
router.get('/', authenticateToken, (req, res) => {
  const { department, status, year, category, funding_source, startDate, endDate, budget_item_id, search, include_reversed } = req.query;

  try {
    let query = `
      SELECT e.*,
             b.title AS budget_item_title,
             COALESCE(e.funding_source, b.funding_source) AS funding_source,
             COALESCE(e.aip_year, b.aip_year, CAST(strftime('%Y', e.date) AS INTEGER)) AS aip_year,
             COALESCE(e.expense_category, b.category) AS expense_category,
             u1.full_name AS recorded_by_name,
             u2.full_name AS approved_by_name,
             u3.full_name AS reversed_by_name
      FROM expenditure_records e
      LEFT JOIN budget_items b ON e.budget_item_id = b.id
      LEFT JOIN users u1 ON e.recorded_by = u1.id
      LEFT JOIN users u2 ON e.approved_by = u2.id
      LEFT JOIN users u3 ON e.reversed_by = u3.id
      WHERE 1=1
    `;
    const params = [];

    if (String(include_reversed) !== '1' && String(include_reversed) !== 'true') {
      query += ' AND COALESCE(e.is_reversed, 0) = 0';
    }
    if (department) {
      query += ' AND e.department = ?';
      params.push(department);
    }
    if (status) {
      query += ' AND e.status = ?';
      params.push(status);
    }
    if (year) {
      query += " AND COALESCE(e.aip_year, b.aip_year, CAST(strftime('%Y', e.date) AS INTEGER)) = ?";
      params.push(parseInt(year, 10));
    }
    if (category) {
      query += ' AND COALESCE(e.expense_category, b.category) = ?';
      params.push(category);
    }
    if (funding_source) {
      query += ' AND LOWER(COALESCE(e.funding_source, b.funding_source)) = LOWER(?)';
      params.push(String(funding_source).trim());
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
      query += ' AND (e.description LIKE ? OR e.payee LIKE ? OR e.voucher_number LIKE ? OR b.title LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
    }

    query += ' ORDER BY e.date DESC, e.id DESC';
    const records = db.prepare(query).all(...params);

    const isResident = req.user.role === 'resident';
    const attMap = isResident ? new Map() : loadAttachmentsMap('expenditure_record_id', records.map(r => r.id), false);

    const hydrated = records.map(r => ({
      ...r,
      attachments: attMap.get(r.id) || []
    }));

    res.json(hydrated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving expenditures.' });
  }
});

// GET /api/expenditures/summary
router.get('/summary', authenticateToken, (req, res) => {
  const year = parseInt(req.query.year, 10) || new Date().getFullYear();
  try {
    const summary = db.prepare(`
      SELECT
        status,
        COALESCE(SUM(amount), 0) AS total_amount,
        COUNT(id) AS count
      FROM expenditure_records
      WHERE COALESCE(aip_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        AND COALESCE(is_reversed, 0) = 0
      GROUP BY status
    `).all(year);

    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving expenditure summary.' });
  }
});

// GET /api/expenditures/:id - view single expenditure detail with active & archived attachments
router.get('/:id', authenticateToken, (req, res) => {
  try {
    const record = db.prepare(`
      SELECT e.*,
             b.title AS budget_item_title,
             COALESCE(e.funding_source, b.funding_source) AS funding_source,
             COALESCE(e.aip_year, b.aip_year, CAST(strftime('%Y', e.date) AS INTEGER)) AS aip_year,
             COALESCE(e.expense_category, b.category) AS expense_category,
             u1.full_name AS recorded_by_name,
             u2.full_name AS approved_by_name,
             u3.full_name AS reversed_by_name
      FROM expenditure_records e
      LEFT JOIN budget_items b ON e.budget_item_id = b.id
      LEFT JOIN users u1 ON e.recorded_by = u1.id
      LEFT JOIN users u2 ON e.approved_by = u2.id
      LEFT JOIN users u3 ON e.reversed_by = u3.id
      WHERE e.id = ?
    `).get(req.params.id);

    if (!record) {
      return res.status(404).json({ message: 'Expenditure record not found.' });
    }

    const isResident = req.user.role === 'resident';
    const allAtts = isResident ? [] : (loadAttachmentsMap('expenditure_record_id', [record.id], true).get(record.id) || []);

    res.json({
      ...record,
      attachments: allAtts.filter(a => !a.is_archived),
      archived_attachments: allAtts.filter(a => a.is_archived)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving expenditure details.' });
  }
});

// POST /api/expenditures - record expenditure (treasurer or captain) with optional supporting documents
router.post(
  '/',
  authenticateToken,
  roleCheck(['captain', 'treasurer']),
  supportingUpload.array('files', 10),
  (req, res) => {
    const files = req.files || [];
    const scanCheck = scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Supporting attachment rejected: ${scanCheck.reason}` });
    }
    const {
      budget_item_id,
      description,
      amount,
      date,
      department,
      payee,
      voucher_number,
      expense_category,
      aip_year,
      funding_source,
      attachment_category
    } = req.body;

    const cleanDate = parseValidDate(date);
    const parsedAmt = round2(parseFloat(String(amount || '').replace(/,/g, '')));
    const cleanDesc = description ? String(description).trim() : '';
    const cleanPayee = payee ? String(payee).trim() : '';
    const cleanVoucher = voucher_number ? String(voucher_number).trim() : '';
    const parsedBudgetId = budget_item_id ? parseInt(budget_item_id, 10) : null;

    if (!parsedBudgetId || !cleanDesc || !cleanDate || !cleanPayee) {
      cleanupUploadedFiles(files);
      return res.status(400).json({
        message: 'Linked AIP project, description, valid date, and payee are required.'
      });
    }
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      cleanupUploadedFiles(files);
      return res.status(400).json({ message: 'Expenditure amount must be greater than ₱0.00.' });
    }

    try {
      // Prevent duplicate disbursement reference numbers when provided
      if (cleanVoucher) {
        const dupVoucher = db.prepare(`
          SELECT id, description, status FROM expenditure_records
          WHERE LOWER(TRIM(voucher_number)) = LOWER(?)
            AND status != 'rejected'
            AND COALESCE(is_reversed, 0) = 0
          LIMIT 1
        `).get(cleanVoucher);
        if (dupVoucher) {
          cleanupUploadedFiles(files);
          return res.status(400).json({
            message: `Duplicate disbursement reference number "${cleanVoucher}" already exists (${dupVoucher.status}).`
          });
        }
      }

      const budgetItem = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(parsedBudgetId);
      const eligibility = isProjectEligibleForExpenditure(budgetItem);
      if (!eligibility.ok) {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: eligibility.message });
      }

      const resolvedYear = parseInt(aip_year, 10) || budgetItem.aip_year || parseInt(cleanDate.slice(0, 4), 10);
      const resolvedFundSource = (funding_source && String(funding_source).trim()) || budgetItem.funding_source;
      const resolvedCategory = (expense_category && String(expense_category).trim()) || budgetItem.category;
      const resolvedDept = (department && String(department).trim()) || budgetItem.department;

      // Check remaining project allocation (deducting approved used_amount AND already pending vouchers)
      const pendingProjRow = db.prepare(`
        SELECT COALESCE(SUM(amount), 0) AS total
        FROM expenditure_records
        WHERE budget_item_id = ? AND status = 'pending' AND COALESCE(is_reversed, 0) = 0
      `).get(parsedBudgetId);
      const remainingProjectAlloc = round2(budgetItem.allocated_amount - budgetItem.used_amount - pendingProjRow.total);

      if (parsedAmt > remainingProjectAlloc) {
        cleanupUploadedFiles(files);
        return res.status(400).json({
          message: `Insufficient remaining allocation for "${budgetItem.title}". Available project allocation (after approved & pending disbursements) is ₱${Math.max(0, remainingProjectAlloc).toLocaleString()}, but requested disbursement is ₱${parsedAmt.toLocaleString()}.`
        });
      }

      // Ensure fund bucket exists; pending disbursement requests do not deduct cash until Barangay Captain approval
      const { fund } = ensureZeroCashFundBucket(resolvedFundSource, resolvedYear, req.user.id);
      const syncedFund = syncFundLedger(fund.id);
      const effectiveFundCash = round2(syncedFund.available_amount - syncedFund.pending_obligated);
      const fySummary = getFiscalYearFinancialSummary(resolvedYear);
      const overallFyCash = round2(fySummary.unobligatedFundBalance);
      const cashReadyForApproval = parsedAmt <= effectiveFundCash || parsedAmt <= overallFyCash;

      const { newExpId, attachments } = db.transaction(() => {
        const result = db.prepare(`
          INSERT INTO expenditure_records (
            budget_item_id, description, amount, date, department, payee, voucher_number,
            aip_year, expense_category, funding_source, status, recorded_by
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
        `).run(
          parsedBudgetId,
          cleanDesc,
          parsedAmt,
          cleanDate,
          resolvedDept,
          cleanPayee,
          cleanVoucher,
          resolvedYear,
          resolvedCategory,
          resolvedFundSource,
          req.user.id
        );

        const expId = result.lastInsertRowid;
        const savedAtts = saveTransactionAttachments(files, {
          userId: req.user.id,
          department: resolvedDept,
          type: 'Expenditure Supporting Document',
          attachmentCategory: attachment_category || 'Disbursement Voucher (DV)',
          expenditureRecordId: expId
        });

        return { newExpId: expId, attachments: savedAtts };
      })();

      notifyAdmins(
        `New disbursement request #${cleanVoucher} (₱${parsedAmt.toLocaleString()}) for ${resolvedDept} awaits Barangay Captain approval.`,
        'approval',
        ['captain']
      );

      logAudit(
        req.user.id,
        'EXPENDITURE_CREATE',
        'expenditure_records',
        newExpId,
        `Recorded pending disbursement #${cleanVoucher} for "${budgetItem.title}" (FY ${resolvedYear}, ${resolvedFundSource}): ₱${parsedAmt.toLocaleString()}${attachments.length ? ` with ${attachments.length} attachment(s)` : ''}`,
        req.ip
      );

      res.status(201).json({
        message: cashReadyForApproval
          ? 'Disbursement request recorded successfully and queued for Barangay Captain approval. Fund balances will be deducted upon approval.'
          : `Disbursement request recorded as Pending. Note: Record received income or a fund release for FY ${resolvedYear} before Barangay Captain approval so balances can be deducted.`,
        id: newExpId,
        attachments
      });
    } catch (err) {
      console.error(err);
      cleanupUploadedFiles(files);
      res.status(500).json({ message: 'Error recording expenditure.' });
    }
  }
);

// PUT /api/expenditures/:id/approve - Barangay Captain approves or rejects pending expenditure
router.put('/:id/approve', authenticateToken, roleCheck(['captain']), (req, res) => {
  const { decision, rejection_reason } = req.body || {};

  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ message: "Decision must be 'approved' or 'rejected'." });
  }

  try {
    const expenditure = db.prepare('SELECT * FROM expenditure_records WHERE id = ?').get(req.params.id);
    if (!expenditure) {
      return res.status(404).json({ message: 'Expenditure record not found.' });
    }
    if (expenditure.is_reversed) {
      return res.status(400).json({ message: 'Cannot process a reversed expenditure.' });
    }
    if (expenditure.status !== 'pending') {
      return res.status(400).json({ message: `This expenditure has already been ${expenditure.status}.` });
    }

    if (decision === 'rejected') {
      const reasonText = rejection_reason ? String(rejection_reason).trim() : 'Rejected by reviewing official';
      db.prepare(`
        UPDATE expenditure_records
        SET status = 'rejected',
            approved_by = ?,
            rejected_at = CURRENT_TIMESTAMP,
            rejection_reason = ?,
            updated_by = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(req.user.id, reasonText, req.user.id, expenditure.id);

      logAudit(
        req.user.id,
        'EXPENDITURE_REJECT',
        'expenditure_records',
        expenditure.id,
        `Rejected disbursement #${expenditure.voucher_number}: ${expenditure.description}. Reason: ${reasonText}`,
        req.ip
      );

      createNotification(
        expenditure.recorded_by,
        `Your disbursement request #${expenditure.voucher_number} (₱${expenditure.amount.toLocaleString()}) was rejected. Reason: ${reasonText}`,
        'warning'
      );

      return res.json({ message: 'Expenditure has been rejected without deducting any balances.' });
    }

    // decision === 'approved'
    const budgetItem = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(expenditure.budget_item_id);
    const eligibility = isProjectEligibleForExpenditure(budgetItem);
    if (!eligibility.ok) {
      return res.status(400).json({ message: eligibility.message });
    }

    const expYear = expenditure.aip_year || budgetItem.aip_year;
    const expFundSource = expenditure.funding_source || budgetItem.funding_source;

    const fund = findFundRow(expFundSource, expYear);
    if (!fund) {
      return res.status(400).json({ message: `Funding source "${expFundSource}" (FY ${expYear}) not found.` });
    }

    const resultSummary = db.transaction(() => {
      // Re-verify exact remaining project budget & fund available cash inside transaction lock
      const freshItem = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(budgetItem.id);
      const remainingBudget = round2(freshItem.allocated_amount - freshItem.used_amount);
      if (expenditure.amount > remainingBudget) {
        throw Object.assign(new Error(`Cannot approve. Remaining allocation on "${freshItem.title}" is ₱${remainingBudget.toLocaleString()}.`), { statusCode: 400 });
      }

      const freshFund = syncFundLedger(fund.id);
      const fySummary = getFiscalYearFinancialSummary(expYear);
      if (expenditure.amount > freshFund.available_amount && expenditure.amount > fySummary.actualAvailableFundBalance) {
        throw Object.assign(new Error(`Cannot approve. Available balance in "${fund.fund_name}" is ₱${Math.max(0, freshFund.available_amount).toLocaleString()} and overall FY ${expYear} available cash is ₱${Math.max(0, fySummary.actualAvailableFundBalance).toLocaleString()}.`), { statusCode: 400 });
      }

      db.prepare(`
        UPDATE expenditure_records
        SET status = 'approved',
            approved_by = ?,
            approved_at = CURRENT_TIMESTAMP,
            updated_by = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'
      `).run(req.user.id, req.user.id, expenditure.id);

      const util = syncBudgetItemUtilization(budgetItem.id);
      const updatedFund = syncFundLedger(fund.id, req.user.id);
      const gf = findFundRow('General Fund', expYear);
      if (gf && gf.id !== fund.id) {
        syncFundLedger(gf.id, req.user.id);
      }
      return { util, updatedFund };
    })();

    logAudit(req.user.id, 'EXPENDITURE_APPROVE', 'expenditure_records', expenditure.id, `Approved disbursement #${expenditure.voucher_number}: ${expenditure.description} (₱${expenditure.amount.toLocaleString()})`, req.ip);
    logAudit(req.user.id, 'BUDGET_UTILIZE', 'budget_items', budgetItem.id, `Used ₱${expenditure.amount.toLocaleString()} from "${budgetItem.title}"`, req.ip);
    logAudit(req.user.id, 'FUND_DECREASE', 'fund_status', fund.id, `Deducted ₱${expenditure.amount.toLocaleString()} from "${fund.fund_name}" (Available: ₱${resultSummary.updatedFund.available_amount.toLocaleString()})`, req.ip);

    createNotification(
      expenditure.recorded_by,
      `Your disbursement request #${expenditure.voucher_number} (₱${expenditure.amount.toLocaleString()}) was approved and posted.`,
      'success'
    );

    res.json({
      message: 'Expenditure approved and balances deducted.',
      project_utilization: resultSummary.util,
      fund: resultSummary.updatedFund
    });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ message: err.message });
    }
    console.error(err);
    res.status(500).json({ message: 'Error processing expenditure approval.' });
  }
});

// PUT /api/expenditures/:id - edit eligible (pending) expenditure record & optionally attach more files
router.put(
  '/:id',
  authenticateToken,
  roleCheck(['captain', 'treasurer']),
  supportingUpload.array('files', 10),
  (req, res) => {
    const files = req.files || [];
    const scanCheck = scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Supporting attachment rejected: ${scanCheck.reason}` });
    }
    const {
      description,
      payee,
      voucher_number,
      amount,
      date,
      expense_category,
      attachment_category
    } = req.body;

    try {
      const expenditure = db.prepare('SELECT * FROM expenditure_records WHERE id = ?').get(req.params.id);
      if (!expenditure) {
        cleanupUploadedFiles(files);
        return res.status(404).json({ message: 'Expenditure record not found.' });
      }
      if (expenditure.status === 'approved' || expenditure.is_reversed) {
        cleanupUploadedFiles(files);
        return res.status(400).json({
          message: 'Approved or reversed expenditures cannot be edited. Use a documented reversal if an approved transaction must be corrected.'
        });
      }

      const nextDesc = description !== undefined ? String(description).trim() : expenditure.description;
      const nextPayee = payee !== undefined ? String(payee).trim() : expenditure.payee;
      const nextVoucher = voucher_number !== undefined ? String(voucher_number).trim() : expenditure.voucher_number;
      const nextDate = date !== undefined ? parseValidDate(date) : expenditure.date;
      const nextAmt = amount !== undefined ? round2(parseFloat(String(amount).replace(/,/g, ''))) : round2(expenditure.amount);
      const nextCategory = expense_category !== undefined ? String(expense_category).trim() : expenditure.expense_category;

      if (!nextDesc || !nextPayee || !nextDate) {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: 'Description, payee, and valid date are required.' });
      }
      if (!Number.isFinite(nextAmt) || nextAmt <= 0) {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: 'Amount must be greater than ₱0.00.' });
      }

      if (nextVoucher) {
        const dupVoucher = db.prepare(`
          SELECT id FROM expenditure_records
          WHERE id != ? AND LOWER(TRIM(voucher_number)) = LOWER(?) AND status != 'rejected' AND COALESCE(is_reversed, 0) = 0
          LIMIT 1
        `).get(expenditure.id, nextVoucher);
        if (dupVoucher) {
          cleanupUploadedFiles(files);
          return res.status(400).json({ message: `Disbursement Reference Number "${nextVoucher}" is already used by another active record.` });
        }
      }

      if (expenditure.budget_item_id) {
        const budgetItem = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(expenditure.budget_item_id);
        const otherPending = db.prepare(`
          SELECT COALESCE(SUM(amount), 0) AS total
          FROM expenditure_records
          WHERE budget_item_id = ? AND id != ? AND status = 'pending' AND COALESCE(is_reversed, 0) = 0
        `).get(expenditure.budget_item_id, expenditure.id).total;
        const maxAllowed = round2(budgetItem.allocated_amount - budgetItem.used_amount - otherPending);
        if (nextAmt > maxAllowed) {
          cleanupUploadedFiles(files);
          return res.status(400).json({
            message: `Updated amount ₱${nextAmt.toLocaleString()} exceeds remaining project allocation (₱${Math.max(0, maxAllowed).toLocaleString()}).`
          });
        }
      }

      const addedAtts = db.transaction(() => {
        db.prepare(`
          UPDATE expenditure_records
          SET description = ?, payee = ?, voucher_number = ?, amount = ?, date = ?,
              expense_category = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(nextDesc, nextPayee, nextVoucher, nextAmt, nextDate, nextCategory, req.user.id, expenditure.id);

        return saveTransactionAttachments(files, {
          userId: req.user.id,
          department: expenditure.department,
          type: 'Expenditure Supporting Document',
          attachmentCategory: attachment_category || 'Supporting Document',
          expenditureRecordId: expenditure.id
        });
      })();

      logAudit(
        req.user.id,
        'EXPENDITURE_UPDATE',
        'expenditure_records',
        expenditure.id,
        `Updated expenditure #${expenditure.id}: [Previous: #${expenditure.voucher_number}, ₱${expenditure.amount}, ${expenditure.payee}] -> [New: #${nextVoucher}, ₱${nextAmt}, ${nextPayee}]${addedAtts.length ? ` (+${addedAtts.length} attachment)` : ''}`,
        req.ip
      );

      res.json({
        message: 'Expenditure updated successfully.',
        added_attachments: addedAtts
      });
    } catch (err) {
      console.error(err);
      cleanupUploadedFiles(files);
      res.status(500).json({ message: 'Error updating expenditure.' });
    }
  }
);

// POST /api/expenditures/:id/reverse - documented reversal of an approved expenditure (Captain only)
router.post('/:id/reverse', authenticateToken, roleCheck(['captain']), (req, res) => {
  const { reason } = req.body || {};
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ message: 'A documented explanation/reason is required to reverse an approved expenditure.' });
  }

  try {
    const expenditure = db.prepare('SELECT * FROM expenditure_records WHERE id = ?').get(req.params.id);
    if (!expenditure) {
      return res.status(404).json({ message: 'Expenditure record not found.' });
    }
    if (expenditure.is_reversed) {
      return res.status(400).json({ message: 'This expenditure has already been reversed.' });
    }
    if (expenditure.status !== 'approved') {
      return res.status(400).json({ message: 'Only approved expenditures require a financial reversal.' });
    }

    const budgetItem = expenditure.budget_item_id
      ? db.prepare('SELECT * FROM budget_items WHERE id = ?').get(expenditure.budget_item_id)
      : null;
    const expYear = expenditure.aip_year || budgetItem?.aip_year;
    const expFundSource = expenditure.funding_source || budgetItem?.funding_source;
    const fund = expFundSource && expYear ? findFundRow(expFundSource, expYear) : null;

    db.transaction(() => {
      db.prepare(`
        UPDATE expenditure_records
        SET is_reversed = 1,
            reversed_at = CURRENT_TIMESTAMP,
            reversed_by = ?,
            reversal_reason = ?,
            updated_by = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(req.user.id, String(reason).trim(), req.user.id, expenditure.id);

      if (expenditure.budget_item_id) {
        syncBudgetItemUtilization(expenditure.budget_item_id);
      }
      if (fund) {
        syncFundLedger(fund.id, req.user.id);
        const gf = findFundRow('General Fund', expYear);
        if (gf && gf.id !== fund.id) {
          syncFundLedger(gf.id, req.user.id);
        }
      }
    })();

    logAudit(
      req.user.id,
      'EXPENDITURE_REVERSE',
      'expenditure_records',
      expenditure.id,
      `Reversed approved disbursement #${expenditure.voucher_number} (₱${expenditure.amount.toLocaleString()}). Reason: ${String(reason).trim()}`,
      req.ip
    );

    res.json({ message: 'Approved expenditure reversed and project/fund balances restored cleanly.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error reversing expenditure.' });
  }
});

// DELETE /api/expenditures/:id - only pending or rejected vouchers can be deleted (approved ones require reversal)
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  try {
    const expenditure = db.prepare('SELECT * FROM expenditure_records WHERE id = ?').get(req.params.id);
    if (!expenditure) {
      return res.status(404).json({ message: 'Expenditure record not found.' });
    }

    if (expenditure.status === 'approved') {
      return res.status(400).json({ message: 'Cannot delete an approved expenditure. Use documented reversal instead.' });
    }

    db.transaction(() => {
      db.prepare(`
        UPDATE documents
        SET is_archived = 1,
            archived_at = CURRENT_TIMESTAMP,
            archived_by = ?
        WHERE expenditure_record_id = ? AND COALESCE(is_archived, 0) = 0
      `).run(req.user.id, expenditure.id);

      db.prepare('DELETE FROM expenditure_records WHERE id = ?').run(expenditure.id);
    })();

    logAudit(
      req.user.id,
      'EXPENDITURE_DELETE',
      'expenditure_records',
      expenditure.id,
      `Deleted ${expenditure.status} disbursement #${expenditure.voucher_number}: ${expenditure.description} (₱${expenditure.amount.toLocaleString()})`,
      req.ip
    );

    res.json({ message: 'Expenditure record deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting expenditure.' });
  }
});

module.exports = router;
