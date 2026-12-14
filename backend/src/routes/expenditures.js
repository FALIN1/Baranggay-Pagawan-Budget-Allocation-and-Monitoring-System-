const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { ROLES, getCreatorIdSet, redactCreatorMetadata } = require('../config/security');
const { getAllowedRoles } = require('../config/permissions');
const {
  supportingUpload,
  SUPPORTING_ALLOWED_EXTS,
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

const FINANCE_ROLES = getAllowedRoles('EXPENDITURES_RECORD');
const APPROVE_ROLES = getAllowedRoles('EXPENDITURES_APPROVE');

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
  const isApproved = budgetItem.approval_status === 'Approved';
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

// GET /api/expenditures
router.get('/', authenticateToken, async (req, res) => {
  const { department, status, year, category, funding_source, startDate, endDate, budget_item_id, search, include_reversed } = req.query;

  try {
    let query = `
      SELECT e.*,
             b.title AS budget_item_title,
             COALESCE(e.funding_source, b.funding_source) AS funding_source,
             COALESCE(e.aip_year, b.aip_year, EXTRACT(YEAR FROM e.date)::int) AS aip_year,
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

    const isResident = req.user.role === ROLES.RESIDENT;
    if (isResident) {
      query += " AND e.status = 'approved' AND COALESCE(e.is_reversed, FALSE) = FALSE";
    } else if (String(include_reversed) !== '1' && String(include_reversed) !== 'true') {
      query += ' AND COALESCE(e.is_reversed, FALSE) = FALSE';
    }
    if (department) {
      params.push(department);
      query += ` AND e.department = $${params.length}`;
    }
    if (status) {
      params.push(status);
      query += ` AND e.status = $${params.length}`;
    }
    if (year) {
      params.push(parseInt(year, 10));
      query += ` AND COALESCE(e.aip_year, b.aip_year, EXTRACT(YEAR FROM e.date)::int) = $${params.length}`;
    }
    if (category) {
      params.push(category);
      query += ` AND COALESCE(e.expense_category, b.category) = $${params.length}`;
    }
    if (funding_source) {
      params.push(String(funding_source).trim());
      query += ` AND LOWER(COALESCE(e.funding_source, b.funding_source)) = LOWER($${params.length})`;
    }
    if (startDate) {
      params.push(startDate);
      query += ` AND e.date >= $${params.length}`;
    }
    if (endDate) {
      params.push(endDate);
      query += ` AND e.date <= $${params.length}`;
    }
    if (budget_item_id) {
      params.push(parseInt(budget_item_id, 10));
      query += ` AND e.budget_item_id = $${params.length}`;
    }
    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      query += ` AND (e.description ILIKE ${p} OR COALESCE(e.payee, '') ILIKE ${p} OR COALESCE(e.voucher_number, '') ILIKE ${p} OR COALESCE(b.title, '') ILIKE ${p})`;
    }

    query += ' ORDER BY e.date DESC, e.id DESC';
    const [records, creatorIds] = await Promise.all([
      db.all(query, params),
      getCreatorIdSet(db)
    ]);

    const attMap = isResident ? new Map() : await loadAttachmentsMap('expenditure_record_id', records.map(r => r.id), false);

    res.json(records.map(r => ({
      ...redactCreatorMetadata(r, creatorIds, req.user.role),
      attachments: (attMap.get(r.id) || []).map(a => redactCreatorMetadata(a, creatorIds, req.user.role))
    })));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving expenditures.' });
  }
});

// GET /api/expenditures/summary
router.get('/summary', authenticateToken, async (req, res) => {
  const year = parseInt(req.query.year, 10) || new Date().getFullYear();
  const isResident = req.user.role === ROLES.RESIDENT;
  try {
    const summary = await db.all(
      `SELECT
         status,
         COALESCE(SUM(amount), 0) AS total_amount,
         COUNT(id)::int AS count
       FROM expenditure_records
       WHERE COALESCE(aip_year, EXTRACT(YEAR FROM date)::int) = $1
         AND COALESCE(is_reversed, FALSE) = FALSE
         ${isResident ? "AND status = 'approved'" : ''}
       GROUP BY status`,
      [year]
    );
    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving expenditure summary.' });
  }
});

// GET /api/expenditures/:id
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const record = await db.get(
      `SELECT e.*,
              b.title AS budget_item_title,
              COALESCE(e.funding_source, b.funding_source) AS funding_source,
              COALESCE(e.aip_year, b.aip_year, EXTRACT(YEAR FROM e.date)::int) AS aip_year,
              COALESCE(e.expense_category, b.category) AS expense_category,
              u1.full_name AS recorded_by_name,
              u2.full_name AS approved_by_name,
              u3.full_name AS reversed_by_name
       FROM expenditure_records e
       LEFT JOIN budget_items b ON e.budget_item_id = b.id
       LEFT JOIN users u1 ON e.recorded_by = u1.id
       LEFT JOIN users u2 ON e.approved_by = u2.id
       LEFT JOIN users u3 ON e.reversed_by = u3.id
       WHERE e.id = $1`,
      [req.params.id]
    );

    if (!record) return res.status(404).json({ message: 'Expenditure record not found.' });

    const isResident = req.user.role === ROLES.RESIDENT;
    if (isResident && (record.status !== 'approved' || record.is_reversed)) {
      return res.status(403).json({ message: 'Forbidden. Unapproved or reversed expenditure records are not public.' });
    }
    const allAtts = isResident ? [] : ((await loadAttachmentsMap('expenditure_record_id', [record.id], true)).get(record.id) || []);
    const creatorIds = await getCreatorIdSet(db);
    const redactedAtts = allAtts.map(a => redactCreatorMetadata(a, creatorIds, req.user.role));

    res.json({
      ...redactCreatorMetadata(record, creatorIds, req.user.role),
      attachments: redactedAtts.filter(a => !a.is_archived),
      archived_attachments: redactedAtts.filter(a => a.is_archived)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving expenditure details.' });
  }
});

// POST /api/expenditures
router.post(
  '/',
  authenticateToken,
  roleCheck(FINANCE_ROLES),
  supportingUpload.array('files', 10),
  async (req, res) => {
    const files = req.files || [];
    const scanCheck = await scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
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
      return res.status(400).json({
        message: 'Linked AIP project, description, valid date, and payee are required.'
      });
    }
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      return res.status(400).json({ message: 'Expenditure amount must be greater than ₱0.00.' });
    }

    try {
      if (cleanVoucher) {
        const dupVoucher = await db.get(
          `SELECT id, description, status FROM expenditure_records
           WHERE LOWER(TRIM(voucher_number)) = LOWER($1)
             AND status != 'rejected'
             AND COALESCE(is_reversed, FALSE) = FALSE
           LIMIT 1`,
          [cleanVoucher]
        );
        if (dupVoucher) {
          return res.status(400).json({
            message: `Duplicate disbursement reference number "${cleanVoucher}" already exists (${dupVoucher.status}).`
          });
        }
      }

      const budgetItem = await db.get('SELECT * FROM budget_items WHERE id = $1', [parsedBudgetId]);
      const eligibility = isProjectEligibleForExpenditure(budgetItem);
      if (!eligibility.ok) {
        return res.status(400).json({ message: eligibility.message });
      }

      const resolvedYear = parseInt(aip_year, 10) || budgetItem.aip_year || parseInt(cleanDate.slice(0, 4), 10);
      const resolvedFundSource = (funding_source && String(funding_source).trim()) || budgetItem.funding_source;
      const resolvedCategory = (expense_category && String(expense_category).trim()) || budgetItem.category;
      const resolvedDept = (department && String(department).trim()) || budgetItem.department;

      const pendingProjRow = await db.get(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM expenditure_records
         WHERE budget_item_id = $1 AND status = 'pending' AND COALESCE(is_reversed, FALSE) = FALSE`,
        [parsedBudgetId]
      );
      const remainingProjectAlloc = round2(budgetItem.allocated_amount - budgetItem.used_amount - (pendingProjRow?.total || 0));

      if (parsedAmt > remainingProjectAlloc) {
        return res.status(400).json({
          message: `Insufficient remaining allocation for "${budgetItem.title}". Available project allocation (after approved & pending disbursements) is ₱${Math.max(0, remainingProjectAlloc).toLocaleString()}, but requested disbursement is ₱${parsedAmt.toLocaleString()}.`
        });
      }

      const { fund } = await ensureZeroCashFundBucket(resolvedFundSource, resolvedYear, req.user.id);
      const syncedFund = await syncFundLedger(fund.id);
      const effectiveFundCash = round2(syncedFund.available_amount - syncedFund.pending_obligated);
      const fySummary = await getFiscalYearFinancialSummary(resolvedYear);
      const overallFyCash = round2(fySummary.unobligatedFundBalance);
      const cashReadyForApproval = parsedAmt <= effectiveFundCash || parsedAmt <= overallFyCash;

      const { newExpId, attachments } = await db.withTransaction(async (tx) => {
        const result = await tx.run(
          `INSERT INTO expenditure_records (
             budget_item_id, description, amount, date, department, payee, voucher_number,
             aip_year, expense_category, funding_source, status, recorded_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11)
           RETURNING id`,
          [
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
          ]
        );

        const expId = result.id;
        const savedAtts = await saveTransactionAttachments(
          files,
          {
            userId: req.user.id,
            department: resolvedDept,
            type: 'Expenditure Supporting Document',
            attachmentCategory: attachment_category || 'Disbursement Voucher (DV)',
            expenditureRecordId: expId
          },
          tx
        );

        return { newExpId: expId, attachments: savedAtts };
      });

      // Notify Barangay Captain
      const captains = await db.all(
        "SELECT id FROM users WHERE role = ANY($1::text[]) AND status = 'active'",
        [[ROLES.CAPTAIN, ROLES.CREATOR]]
      );
      for (const cap of captains) {
        await db.run(
          `INSERT INTO notifications (user_id, message, type) VALUES ($1, $2, 'approval')`,
          [cap.id, `New disbursement request${cleanVoucher ? ` #${cleanVoucher}` : ''} (₱${parsedAmt.toLocaleString()}) for ${resolvedDept} awaits Barangay Captain approval.`]
        );
      }

      await logAudit(
        req.user.id,
        'EXPENDITURE_CREATE',
        'expenditure_records',
        newExpId,
        `Recorded pending disbursement${cleanVoucher ? ` #${cleanVoucher}` : ''} for "${budgetItem.title}" (FY ${resolvedYear}, ${resolvedFundSource}): ₱${parsedAmt.toLocaleString()}`,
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
      res.status(500).json({ message: 'Error recording expenditure.' });
    }
  }
);

// PUT /api/expenditures/:id/approve
router.put('/:id/approve', authenticateToken, roleCheck(APPROVE_ROLES), async (req, res) => {
  const { decision, rejection_reason } = req.body || {};

  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ message: "Decision must be 'approved' or 'rejected'." });
  }

  try {
    const expenditure = await db.get('SELECT * FROM expenditure_records WHERE id = $1', [req.params.id]);
    if (!expenditure) return res.status(404).json({ message: 'Expenditure record not found.' });
    if (expenditure.is_reversed) return res.status(400).json({ message: 'Cannot process a reversed expenditure.' });
    if (expenditure.status !== 'pending') return res.status(400).json({ message: `This expenditure has already been ${expenditure.status}.` });

    if (decision === 'rejected') {
      const reasonText = rejection_reason ? String(rejection_reason).trim() : 'Rejected by reviewing official';
      await db.run(
        `UPDATE expenditure_records
         SET status = 'rejected',
             approved_by = $1,
             rejection_reason = $2,
             updated_by = $3,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4`,
        [req.user.id, reasonText, req.user.id, expenditure.id]
      );

      await logAudit(req.user.id, 'EXPENDITURE_REJECT', 'expenditure_records', expenditure.id, `Rejected disbursement #${expenditure.voucher_number || expenditure.id}: ${expenditure.description}. Reason: ${reasonText}`, req.ip);
      if (expenditure.recorded_by) {
        await db.run(
          `INSERT INTO notifications (user_id, message, type) VALUES ($1, $2, 'warning')`,
          [expenditure.recorded_by, `Your disbursement request (₱${expenditure.amount.toLocaleString()}) was rejected. Reason: ${reasonText}`]
        );
      }

      return res.json({ message: 'Expenditure has been rejected without deducting any balances.' });
    }

    const budgetItem = await db.get('SELECT * FROM budget_items WHERE id = $1', [expenditure.budget_item_id]);
    const eligibility = isProjectEligibleForExpenditure(budgetItem);
    if (!eligibility.ok) return res.status(400).json({ message: eligibility.message });

    const expYear = expenditure.aip_year || budgetItem.aip_year;
    const expFundSource = expenditure.funding_source || budgetItem.funding_source;
    const fund = await findFundRow(expFundSource, expYear);
    if (!fund) {
      return res.status(400).json({ message: `Funding source "${expFundSource}" (FY ${expYear}) not found.` });
    }

    const resultSummary = await db.withTransaction(async (tx) => {
      const freshItem = await tx.get('SELECT * FROM budget_items WHERE id = $1', [budgetItem.id]);
      const remainingBudget = round2(freshItem.allocated_amount - freshItem.used_amount);
      if (expenditure.amount > remainingBudget) {
        throw Object.assign(new Error(`Cannot approve. Remaining allocation on "${freshItem.title}" is ₱${remainingBudget.toLocaleString()}.`), { statusCode: 400 });
      }

      const freshFund = await syncFundLedger(fund.id, null, tx);
      if (expenditure.amount > freshFund.available_amount) {
        throw Object.assign(
          new Error(`Cannot approve. Available balance in "${fund.fund_name}" (FY ${expYear}) is ₱${Math.max(0, freshFund.available_amount).toLocaleString()}.`),
          { statusCode: 400 }
        );
      }

      const updRes = await tx.run(
        `UPDATE expenditure_records
         SET status = 'approved',
             approved_by = $1,
             approved_at = CURRENT_TIMESTAMP,
             updated_by = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3 AND status = 'pending'`,
        [req.user.id, req.user.id, expenditure.id]
      );
      if (!updRes.rowCount) {
        throw Object.assign(new Error('This expenditure has already been processed.'), { statusCode: 409 });
      }

      const util = await syncBudgetItemUtilization(budgetItem.id, tx);
      const updatedFund = await syncFundLedger(fund.id, req.user.id, tx);
      const gf = await findFundRow('General Fund', expYear, tx);
      if (gf && gf.id !== fund.id) {
        await syncFundLedger(gf.id, req.user.id, tx);
      }
      return { util, updatedFund };
    });

    await logAudit(req.user.id, 'EXPENDITURE_APPROVE', 'expenditure_records', expenditure.id, `Approved disbursement: ${expenditure.description} (₱${expenditure.amount.toLocaleString()})`, req.ip);
    await logAudit(req.user.id, 'BUDGET_UTILIZE', 'budget_items', budgetItem.id, `Used ₱${expenditure.amount.toLocaleString()} from "${budgetItem.title}"`, req.ip);
    await logAudit(req.user.id, 'FUND_DECREASE', 'fund_status', fund.id, `Deducted ₱${expenditure.amount.toLocaleString()} from "${fund.fund_name}" (Available: ₱${resultSummary.updatedFund.available_amount.toLocaleString()})`, req.ip);

    if (expenditure.recorded_by) {
      await db.run(
        `INSERT INTO notifications (user_id, message, type) VALUES ($1, $2, 'success')`,
        [expenditure.recorded_by, `Your disbursement request (₱${expenditure.amount.toLocaleString()}) was approved and posted.`]
      );
    }

    res.json({
      message: 'Expenditure approved and balances deducted.',
      project_utilization: resultSummary.util,
      fund: resultSummary.updatedFund
    });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ message: err.message });
    console.error(err);
    res.status(500).json({ message: 'Error processing expenditure approval.' });
  }
});

// PUT /api/expenditures/:id
router.put(
  '/:id',
  authenticateToken,
  roleCheck(FINANCE_ROLES),
  supportingUpload.array('files', 10),
  async (req, res) => {
    const files = req.files || [];
    const scanCheck = await scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Supporting attachment rejected: ${scanCheck.reason}` });
    }
    const { description, payee, voucher_number, amount, date, expense_category, attachment_category } = req.body;

    try {
      const expenditure = await db.get('SELECT * FROM expenditure_records WHERE id = $1', [req.params.id]);
      if (!expenditure) return res.status(404).json({ message: 'Expenditure record not found.' });
      if (expenditure.status === 'approved' || expenditure.is_reversed) {
        return res.status(400).json({ message: 'Approved or reversed expenditures cannot be edited. Use a documented reversal instead.' });
      }

      const nextDesc = description !== undefined ? String(description).trim() : expenditure.description;
      const nextPayee = payee !== undefined ? String(payee).trim() : expenditure.payee;
      const nextVoucher = voucher_number !== undefined ? String(voucher_number).trim() : expenditure.voucher_number;
      const nextDate = date !== undefined ? parseValidDate(date) : String(expenditure.date).slice(0, 10);
      const nextAmt = amount !== undefined ? round2(parseFloat(String(amount).replace(/,/g, ''))) : round2(expenditure.amount);
      const nextCategory = expense_category !== undefined ? String(expense_category).trim() : expenditure.expense_category;

      if (!nextDesc || !nextPayee || !nextDate) {
        return res.status(400).json({ message: 'Description, payee, and valid date are required.' });
      }
      if (!Number.isFinite(nextAmt) || nextAmt <= 0) {
        return res.status(400).json({ message: 'Amount must be greater than ₱0.00.' });
      }

      if (nextVoucher) {
        const dupVoucher = await db.get(
          `SELECT id FROM expenditure_records
           WHERE id != $1 AND LOWER(TRIM(voucher_number)) = LOWER($2) AND status != 'rejected' AND COALESCE(is_reversed, FALSE) = FALSE
           LIMIT 1`,
          [expenditure.id, nextVoucher]
        );
        if (dupVoucher) {
          return res.status(400).json({ message: `Disbursement Reference Number "${nextVoucher}" is already used by another active record.` });
        }
      }

      if (expenditure.budget_item_id) {
        const budgetItem = await db.get('SELECT * FROM budget_items WHERE id = $1', [expenditure.budget_item_id]);
        const otherPendingRow = await db.get(
          `SELECT COALESCE(SUM(amount), 0) AS total
           FROM expenditure_records
           WHERE budget_item_id = $1 AND id != $2 AND status = 'pending' AND COALESCE(is_reversed, FALSE) = FALSE`,
          [expenditure.budget_item_id, expenditure.id]
        );
        const maxAllowed = round2(budgetItem.allocated_amount - budgetItem.used_amount - (otherPendingRow?.total || 0));
        if (nextAmt > maxAllowed) {
          return res.status(400).json({
            message: `Updated amount ₱${nextAmt.toLocaleString()} exceeds remaining project allocation (₱${Math.max(0, maxAllowed).toLocaleString()}).`
          });
        }
      }

      const addedAtts = await db.withTransaction(async (tx) => {
        await tx.run(
          `UPDATE expenditure_records
           SET description = $1, payee = $2, voucher_number = $3, amount = $4, date = $5,
               expense_category = $6, updated_by = $7, updated_at = CURRENT_TIMESTAMP
           WHERE id = $8`,
          [nextDesc, nextPayee, nextVoucher, nextAmt, nextDate, nextCategory, req.user.id, expenditure.id]
        );

        return saveTransactionAttachments(
          files,
          {
            userId: req.user.id,
            department: expenditure.department,
            type: 'Expenditure Supporting Document',
            attachmentCategory: attachment_category || 'Supporting Document',
            expenditureRecordId: expenditure.id
          },
          tx
        );
      });

      await logAudit(req.user.id, 'EXPENDITURE_UPDATE', 'expenditure_records', expenditure.id, `Updated expenditure #${expenditure.id}`, req.ip);
      res.json({ message: 'Expenditure updated successfully.', added_attachments: addedAtts });
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: 'Error updating expenditure.' });
    }
  }
);

// POST /api/expenditures/:id/reverse
router.post('/:id/reverse', authenticateToken, roleCheck(APPROVE_ROLES), async (req, res) => {
  const { reason } = req.body || {};
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ message: 'A documented explanation/reason is required to reverse an approved expenditure.' });
  }

  try {
    const expenditure = await db.get('SELECT * FROM expenditure_records WHERE id = $1', [req.params.id]);
    if (!expenditure) return res.status(404).json({ message: 'Expenditure record not found.' });
    if (expenditure.is_reversed) return res.status(400).json({ message: 'This expenditure has already been reversed.' });
    if (expenditure.status !== 'approved') return res.status(400).json({ message: 'Only approved expenditures require a financial reversal.' });

    const budgetItem = expenditure.budget_item_id
      ? await db.get('SELECT * FROM budget_items WHERE id = $1', [expenditure.budget_item_id])
      : null;
    const expYear = expenditure.aip_year || budgetItem?.aip_year;
    const expFundSource = expenditure.funding_source || budgetItem?.funding_source;
    const fund = expFundSource && expYear ? await findFundRow(expFundSource, expYear) : null;

    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE expenditure_records
         SET is_reversed = TRUE,
             reversed_at = CURRENT_TIMESTAMP,
             reversed_by = $1,
             reversal_reason = $2,
             updated_by = $3,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4`,
        [req.user.id, String(reason).trim(), req.user.id, expenditure.id]
      );

      if (expenditure.budget_item_id) {
        await syncBudgetItemUtilization(expenditure.budget_item_id, tx);
      }
      if (fund) {
        await syncFundLedger(fund.id, req.user.id, tx);
        const gf = await findFundRow('General Fund', expYear, tx);
        if (gf && gf.id !== fund.id) {
          await syncFundLedger(gf.id, req.user.id, tx);
        }
      }
    });

    await logAudit(req.user.id, 'EXPENDITURE_REVERSE', 'expenditure_records', expenditure.id, `Reversed approved disbursement #${expenditure.id} (₱${expenditure.amount.toLocaleString()}). Reason: ${String(reason).trim()}`, req.ip);
    res.json({ message: 'Approved expenditure reversed and project/fund balances restored cleanly.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error reversing expenditure.' });
  }
});

// DELETE /api/expenditures/:id
router.delete('/:id', authenticateToken, roleCheck(FINANCE_ROLES), async (req, res) => {
  try {
    const expenditure = await db.get('SELECT * FROM expenditure_records WHERE id = $1', [req.params.id]);
    if (!expenditure) return res.status(404).json({ message: 'Expenditure record not found.' });
    if (expenditure.status === 'approved') {
      return res.status(400).json({ message: 'Cannot delete an approved expenditure. Use documented reversal instead.' });
    }

    await db.withTransaction(async (tx) => {
      await tx.run(
        'UPDATE documents SET is_archived = TRUE WHERE expenditure_record_id = $1 AND COALESCE(is_archived, FALSE) = FALSE',
        [expenditure.id]
      );
      await tx.run('DELETE FROM expenditure_records WHERE id = $1', [expenditure.id]);
    });

    await logAudit(req.user.id, 'EXPENDITURE_DELETE', 'expenditure_records', expenditure.id, `Deleted ${expenditure.status} expenditure #${expenditure.id}`, req.ip);
    res.json({ message: 'Expenditure record deleted cleanly.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting expenditure.' });
  }
});

module.exports = router;
