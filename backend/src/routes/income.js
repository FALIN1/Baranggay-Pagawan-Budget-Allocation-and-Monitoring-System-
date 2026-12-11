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
  resolveFundingSource,
  ensureZeroCashFundBucket,
  syncFundLedger,
  hasApprovedAipForYear,
  getApprovedAipYears
} = require('../utils/accounting');

const FINANCE_ROLES = getAllowedRoles('INCOME_MANAGE');

function parseValidDate(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr).trim())) return null;
  const d = new Date(`${String(dateStr).trim()}T00:00:00Z`);
  return isNaN(d.getTime()) ? null : String(dateStr).trim();
}

// GET /api/income/eligible-years - only fiscal years with an Approved AIP
router.get('/eligible-years', authenticateToken, async (req, res) => {
  try {
    res.json(await getApprovedAipYears());
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving eligible AIP fiscal years.' });
  }
});

// GET /api/income
router.get('/', authenticateToken, async (req, res) => {
  const { category, department, year, funding_source, startDate, endDate, search, include_reversed } = req.query;
  const isResident = req.user.role === ROLES.RESIDENT;

  try {
    let query = `
      SELECT i.*, u.full_name AS recorded_by_name, u2.full_name AS updated_by_name, u3.full_name AS reversed_by_name
      FROM income_records i
      LEFT JOIN users u ON i.recorded_by = u.id
      LEFT JOIN users u2 ON i.updated_by = u2.id
      LEFT JOIN users u3 ON i.reversed_by = u3.id
      WHERE 1=1
    `;
    const params = [];

    if (isResident || (String(include_reversed) !== '1' && String(include_reversed) !== 'true')) {
      query += ' AND COALESCE(i.is_reversed, FALSE) = FALSE';
    }
    if (category) {
      params.push(category);
      query += ` AND i.category = $${params.length}`;
    }
    if (department) {
      params.push(department);
      query += ` AND i.department = $${params.length}`;
    }
    if (funding_source) {
      params.push(funding_source);
      query += ` AND LOWER(COALESCE(i.funding_source, '')) = LOWER($${params.length})`;
    }
    if (year) {
      params.push(parseInt(year, 10));
      query += ` AND COALESCE(i.fiscal_year, EXTRACT(YEAR FROM i.date)::int) = $${params.length}`;
    }
    if (startDate) {
      params.push(startDate);
      query += ` AND i.date >= $${params.length}`;
    }
    if (endDate) {
      params.push(endDate);
      query += ` AND i.date <= $${params.length}`;
    }
    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      query += ` AND (i.source ILIKE ${p} OR COALESCE(i.description, '') ILIKE ${p} OR COALESCE(i.reference_number, '') ILIKE ${p})`;
    }

    query += ' ORDER BY i.date DESC, i.created_at DESC';
    const records = await db.all(query, params);
    const attMap = isResident ? new Map() : await loadAttachmentsMap('income_record_id', records.map(r => r.id), false);
    const creatorIds = await getCreatorIdSet(db);

    res.json(
      records.map(r => {
        const redacted = redactCreatorMetadata(r, creatorIds, req.user.role);
        const atts = isResident ? [] : (attMap.get(r.id) || []).map(a => redactCreatorMetadata(a, creatorIds, req.user.role));
        return {
          ...redacted,
          fiscal_year: r.fiscal_year || (r.date ? parseInt(String(r.date).slice(0, 4), 10) : new Date().getFullYear()),
          funding_source: r.funding_source || resolveFundingSource(r.category),
          attachments: atts
        };
      })
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving income records.' });
  }
});

// GET /api/income/summary
router.get('/summary', authenticateToken, async (req, res) => {
  const { year } = req.query;
  const manilaNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Manila' }));
  const calYear = manilaNow.getFullYear();
  const currentMonth = manilaNow.getMonth() + 1;
  const currentQuarter = Math.floor(manilaNow.getMonth() / 3) + 1;
  const qRanges = { 1: [1, 3], 2: [4, 6], 3: [7, 9], 4: [10, 12] };
  const [startM, endM] = qRanges[currentQuarter];

  try {
    let targetYear = parseInt(year, 10);
    if (!Number.isInteger(targetYear) || targetYear <= 0) {
      const calCheck = await db.get(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM income_records
         WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
           AND COALESCE(is_reversed, FALSE) = FALSE`,
        [calYear]
      );
      if (Number(calCheck?.total || 0) > 0) {
        targetYear = calYear;
      } else {
        const latestRow = await db.get(
          `SELECT COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) AS fy
           FROM income_records
           WHERE COALESCE(is_reversed, FALSE) = FALSE
           ORDER BY fy DESC
           LIMIT 1`
        );
        targetYear = latestRow?.fy ? Number(latestRow.fy) : calYear;
      }
    }

    const [yearData, monthData, quarterData] = await Promise.all([
      db.get(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM income_records
         WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
           AND COALESCE(is_reversed, FALSE) = FALSE`,
        [targetYear]
      ),
      db.get(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM income_records
         WHERE (
           COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
           OR EXTRACT(YEAR FROM date)::int = $2
         )
           AND EXTRACT(MONTH FROM date)::int = $3
           AND COALESCE(is_reversed, FALSE) = FALSE`,
        [targetYear, calYear, currentMonth]
      ),
      db.get(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM income_records
         WHERE (
           COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
           OR EXTRACT(YEAR FROM date)::int = $2
         )
           AND EXTRACT(MONTH FROM date)::int BETWEEN $3 AND $4
           AND COALESCE(is_reversed, FALSE) = FALSE`,
        [targetYear, calYear, startM, endM]
      )
    ]);

    res.json({
      year: targetYear,
      thisMonth: round2(monthData?.total || 0),
      thisQuarter: round2(quarterData?.total || 0),
      thisYear: round2(yearData?.total || 0)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving income summary.' });
  }
});

// GET /api/income/:id
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const record = await db.get(
      `SELECT i.*, u.full_name AS recorded_by_name, u2.full_name AS updated_by_name, u3.full_name AS reversed_by_name
       FROM income_records i
       LEFT JOIN users u ON i.recorded_by = u.id
       LEFT JOIN users u2 ON i.updated_by = u2.id
       LEFT JOIN users u3 ON i.reversed_by = u3.id
       WHERE i.id = $1`,
      [req.params.id]
    );

    if (!record) return res.status(404).json({ message: 'Income record not found.' });

    const isResident = req.user.role === ROLES.RESIDENT;
    if (isResident && record.is_reversed) {
      return res.status(404).json({ message: 'Income record not found.' });
    }
    const allAtts = isResident ? [] : ((await loadAttachmentsMap('income_record_id', [record.id], true)).get(record.id) || []);
    const creatorIds = await getCreatorIdSet(db);
    const redactedRecord = redactCreatorMetadata(record, creatorIds, req.user.role);
    const redactedAtts = allAtts.map(a => redactCreatorMetadata(a, creatorIds, req.user.role));

    res.json({
      ...redactedRecord,
      fiscal_year: record.fiscal_year || (record.date ? parseInt(String(record.date).slice(0, 4), 10) : new Date().getFullYear()),
      funding_source: record.funding_source || resolveFundingSource(record.category),
      attachments: redactedAtts.filter(a => !a.is_archived),
      archived_attachments: redactedAtts.filter(a => a.is_archived)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving income record details.' });
  }
});

// POST /api/income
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
      source,
      amount,
      date,
      category,
      funding_source,
      fiscal_year,
      description,
      reference_number,
      department,
      attachment_category
    } = req.body;

    const cleanSource = source ? String(source).trim() : '';
    const cleanDate = parseValidDate(date);
    const parsedAmt = round2(parseFloat(String(amount ?? '').replace(/,/g, '')));
    const parsedYear = parseInt(fiscal_year, 10) || (cleanDate ? parseInt(cleanDate.slice(0, 4), 10) : NaN);
    const cleanCategory = category ? String(category).trim() : '';
    const cleanDept = department && String(department).trim() ? String(department).trim() : null;
    const cleanRef = reference_number ? String(reference_number).trim() : '';

    if (!cleanSource || !cleanDate || !cleanCategory || isNaN(parsedYear) || parsedYear < 1900 || parsedYear > 9999) {
      return res.status(400).json({ message: 'Valid income source, date, fiscal year, and category are required.' });
    }
    if (!(await hasApprovedAipForYear(parsedYear))) {
      return res.status(400).json({
        message: 'No approved AIP found for this fiscal year. Income records can only be recorded for fiscal years with an approved AIP.'
      });
    }
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      return res.status(400).json({ message: 'Amount received must be greater than ₱0.00.' });
    }

    const resolvedFund = resolveFundingSource(cleanCategory, funding_source);

    try {
      if (cleanRef) {
        const dup = await db.get(
          `SELECT id, source FROM income_records
           WHERE LOWER(TRIM(reference_number)) = LOWER($1)
             AND COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $2
             AND COALESCE(is_reversed, FALSE) = FALSE
           LIMIT 1`,
          [cleanRef, parsedYear]
        );
        if (dup) {
          return res.status(400).json({
            message: `Duplicate transaction reference "${cleanRef}" already exists for FY ${parsedYear} (${dup.source}).`
          });
        }
      }

      const { newRecordId, attachments, fund } = await db.withTransaction(async (tx) => {
        const result = await tx.run(
          `INSERT INTO income_records (
             source, amount, date, category, funding_source, fiscal_year,
             description, reference_number, department, recorded_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING id`,
          [
            cleanSource,
            parsedAmt,
            cleanDate,
            cleanCategory,
            resolvedFund,
            parsedYear,
            description ? String(description).trim() : '',
            cleanRef,
            cleanDept,
            req.user.id
          ]
        );

        const recId = result.id;
        const savedAtts = await saveTransactionAttachments(
          files,
          {
            userId: req.user.id,
            department: cleanDept || 'General Administration',
            type: 'Income Supporting Document',
            attachmentCategory: attachment_category || 'Proof of Income / Receipt',
            incomeRecordId: recId
          },
          tx
        );

        const { fund: targetFund } = await ensureZeroCashFundBucket(resolvedFund, parsedYear, req.user.id, tx);
        const synced = await syncFundLedger(targetFund.id, req.user.id, tx);

        return { newRecordId: recId, attachments: savedAtts, fund: synced };
      });

      await logAudit(
        req.user.id,
        'INCOME_CREATE',
        'income_records',
        newRecordId,
        `Recorded income FY ${parsedYear} from ${cleanSource} (${cleanCategory} -> ${resolvedFund}): ₱${parsedAmt.toLocaleString()}${cleanRef ? ` [Ref: ${cleanRef}]` : ''} with ${attachments.length} attachment(s)`,
        req.ip
      );

      res.status(201).json({
        message: 'Income recorded successfully and fund balance updated.',
        id: newRecordId,
        attachments,
        fund
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: 'Error recording income.' });
    }
  }
);

// PUT /api/income/:id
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
    const {
      source,
      amount,
      date,
      category,
      funding_source,
      fiscal_year,
      description,
      reference_number,
      department,
      attachment_category
    } = req.body;

    try {
      const record = await db.get('SELECT * FROM income_records WHERE id = $1', [req.params.id]);
      if (!record) return res.status(404).json({ message: 'Income record not found.' });
      if (record.is_reversed) return res.status(400).json({ message: 'Reversed income records cannot be modified.' });

      const nextSource = source !== undefined ? String(source).trim() : record.source;
      const nextDate = date !== undefined ? parseValidDate(date) : String(record.date).slice(0, 10);
      const nextAmt = amount !== undefined ? round2(parseFloat(String(amount).replace(/,/g, ''))) : round2(record.amount);
      const nextCategory = category !== undefined ? String(category).trim() : record.category;
      const nextYear = fiscal_year !== undefined
        ? parseInt(fiscal_year, 10)
        : (nextDate ? parseInt(String(nextDate).slice(0, 4), 10) : record.fiscal_year);
      const nextFundSource = resolveFundingSource(
        nextCategory,
        funding_source !== undefined ? funding_source : record.funding_source
      );
      const nextRef = reference_number !== undefined ? String(reference_number).trim() : (record.reference_number || '');
      const nextDept = department !== undefined ? (String(department).trim() || null) : record.department;

      if (!nextSource || !nextDate || !nextCategory || isNaN(nextYear)) {
        return res.status(400).json({ message: 'Valid source, date, category, and fiscal year are required.' });
      }
      if (!(await hasApprovedAipForYear(nextYear))) {
        return res.status(400).json({
          message: 'No approved AIP found for this fiscal year. Income records can only be recorded for fiscal years with an approved AIP.'
        });
      }
      if (!Number.isFinite(nextAmt) || nextAmt <= 0) {
        return res.status(400).json({ message: 'Amount must be greater than ₱0.00.' });
      }

      if (nextRef) {
        const dup = await db.get(
          `SELECT id, source FROM income_records
           WHERE id != $1
             AND LOWER(TRIM(reference_number)) = LOWER($2)
             AND COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $3
             AND COALESCE(is_reversed, FALSE) = FALSE
           LIMIT 1`,
          [record.id, nextRef, nextYear]
        );
        if (dup) {
          return res.status(400).json({ message: `Duplicate reference number "${nextRef}" already exists for FY ${nextYear}.` });
        }
      }

      const oldFundSource = record.funding_source || resolveFundingSource(record.category);
      const oldYear = record.fiscal_year || parseInt(String(record.date).slice(0, 4), 10);

      const newAttachments = await db.withTransaction(async (tx) => {
        await tx.run(
          `UPDATE income_records
           SET source = $1, amount = $2, date = $3, category = $4, funding_source = $5, fiscal_year = $6,
               description = $7, reference_number = $8, department = $9,
               updated_by = $10, updated_at = CURRENT_TIMESTAMP
           WHERE id = $11`,
          [
            nextSource,
            nextAmt,
            nextDate,
            nextCategory,
            nextFundSource,
            nextYear,
            description !== undefined ? String(description).trim() : record.description,
            nextRef,
            nextDept,
            req.user.id,
            record.id
          ]
        );

        const saved = await saveTransactionAttachments(
          files,
          {
            userId: req.user.id,
            department: nextDept || 'General Administration',
            type: 'Income Supporting Document',
            attachmentCategory: attachment_category || 'Proof of Income / Receipt',
            incomeRecordId: record.id
          },
          tx
        );

        const { fund: oldFund } = await ensureZeroCashFundBucket(oldFundSource, oldYear, req.user.id, tx);
        await syncFundLedger(oldFund.id, req.user.id, tx);
        const { fund: newFund } = await ensureZeroCashFundBucket(nextFundSource, nextYear, req.user.id, tx);
        await syncFundLedger(newFund.id, req.user.id, tx);

        return saved;
      });

      await logAudit(
        req.user.id,
        'INCOME_UPDATE',
        'income_records',
        record.id,
        `Updated income #${record.id}: [Previous: ${record.source}, ₱${record.amount}, FY ${oldYear}] -> [New: ${nextSource}, ₱${nextAmt}, FY ${nextYear}]`,
        req.ip
      );

      res.json({
        message: 'Income record updated successfully.',
        added_attachments: newAttachments
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: 'Error updating income record.' });
    }
  }
);

// POST /api/income/:id/reverse
router.post('/:id/reverse', authenticateToken, roleCheck(FINANCE_ROLES), async (req, res) => {
  const { reason } = req.body || {};
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ message: 'A reversal explanation/reason is required.' });
  }

  try {
    const record = await db.get('SELECT * FROM income_records WHERE id = $1', [req.params.id]);
    if (!record) return res.status(404).json({ message: 'Income record not found.' });
    if (record.is_reversed) return res.status(400).json({ message: 'Income record is already reversed.' });

    const fundSource = record.funding_source || resolveFundingSource(record.category);
    const fy = record.fiscal_year || parseInt(String(record.date).slice(0, 4), 10);

    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE income_records
         SET is_reversed = TRUE,
             reversed_at = CURRENT_TIMESTAMP,
             reversed_by = $1,
             reversal_reason = $2
         WHERE id = $3`,
        [req.user.id, String(reason).trim(), record.id]
      );

      const { fund } = await ensureZeroCashFundBucket(fundSource, fy, req.user.id, tx);
      await syncFundLedger(fund.id, req.user.id, tx);
    });

    await logAudit(
      req.user.id,
      'INCOME_REVERSE',
      'income_records',
      record.id,
      `Reversed income #${record.id} from ${record.source} (₱${record.amount.toLocaleString()}, FY ${fy}). Reason: ${String(reason).trim()}`,
      req.ip
    );

    res.json({ message: 'Income record reversed cleanly and fund balances recalculated.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error reversing income record.' });
  }
});

// DELETE /api/income/:id
router.delete('/:id', authenticateToken, roleCheck(FINANCE_ROLES), async (req, res) => {
  try {
    const record = await db.get('SELECT * FROM income_records WHERE id = $1', [req.params.id]);
    if (!record) return res.status(404).json({ message: 'Income record not found.' });

    const fundSource = record.funding_source || resolveFundingSource(record.category);
    const fy = record.fiscal_year || parseInt(String(record.date).slice(0, 4), 10);

    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE documents
         SET is_archived = TRUE
         WHERE income_record_id = $1 AND COALESCE(is_archived, FALSE) = FALSE`,
        [record.id]
      );

      await tx.run('DELETE FROM income_records WHERE id = $1', [record.id]);

      const { fund } = await ensureZeroCashFundBucket(fundSource, fy, req.user.id, tx);
      await syncFundLedger(fund.id, req.user.id, tx);
    });

    await logAudit(
      req.user.id,
      'INCOME_DELETE',
      'income_records',
      record.id,
      `Deleted income record #${record.id} (${record.source}, ₱${record.amount.toLocaleString()}, FY ${fy})`,
      req.ip
    );

    res.json({ message: 'Income record deleted and fund balances synchronized.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting income record.' });
  }
});

module.exports = router;
