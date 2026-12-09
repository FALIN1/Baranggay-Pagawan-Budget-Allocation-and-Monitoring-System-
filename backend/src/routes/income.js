const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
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
  resolveFundingSource,
  ensureZeroCashFundBucket,
  syncFundLedger,
  hasApprovedAipForYear,
  getApprovedAipYears
} = require('../utils/accounting');

function parseValidDate(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr).trim())) return null;
  const d = new Date(`${String(dateStr).trim()}T00:00:00Z`);
  return isNaN(d.getTime()) ? null : String(dateStr).trim();
}

// GET /api/income/eligible-years - only fiscal years with an Approved AIP
router.get('/eligible-years', authenticateToken, (req, res) => {
  try {
    res.json(getApprovedAipYears());
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving eligible AIP fiscal years.' });
  }
});

// GET /api/income - list income records with filters & supporting attachments
router.get('/', authenticateToken, (req, res) => {
  const { category, department, year, funding_source, startDate, endDate, search, include_reversed } = req.query;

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

    if (String(include_reversed) !== '1' && String(include_reversed) !== 'true') {
      query += ' AND COALESCE(i.is_reversed, 0) = 0';
    }
    if (year) {
      query += " AND COALESCE(i.fiscal_year, CAST(strftime('%Y', i.date) AS INTEGER)) = ?";
      params.push(parseInt(year, 10));
    }
    if (category) {
      query += ' AND i.category = ?';
      params.push(category);
    }
    if (funding_source) {
      query += ' AND LOWER(COALESCE(NULLIF(TRIM(i.funding_source), \'\'), i.category)) = LOWER(?)';
      params.push(String(funding_source).trim());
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

    const isResident = req.user.role === 'resident';
    const attMap = isResident ? new Map() : loadAttachmentsMap('income_record_id', records.map(r => r.id), false);

    const hydrated = records.map(r => ({
      ...r,
      fiscal_year: r.fiscal_year || (r.date ? parseInt(String(r.date).slice(0, 4), 10) : new Date().getFullYear()),
      funding_source: r.funding_source || resolveFundingSource(r.category),
      attachments: attMap.get(r.id) || []
    }));

    res.json(hydrated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving income records.' });
  }
});

// GET /api/income/summary - accurate income statistics from actual non-reversed income records
router.get('/summary', authenticateToken, (req, res) => {
  const currentYear = parseInt(req.query.year, 10) || new Date().getFullYear();
  const currentMonth = String(new Date().getMonth() + 1).padStart(2, '0');
  const currentQuarter = Math.floor((new Date().getMonth() + 3) / 3);

  try {
    const yearData = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM income_records
      WHERE COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        AND COALESCE(is_reversed, 0) = 0
    `).get(currentYear);

    const monthData = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM income_records
      WHERE COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        AND strftime('%m', date) = ?
        AND COALESCE(is_reversed, 0) = 0
    `).get(currentYear, currentMonth);

    const qRanges = { 1: ['01', '03'], 2: ['04', '06'], 3: ['07', '09'], 4: ['10', '12'] };
    const [startM, endM] = qRanges[currentQuarter];
    const quarterData = db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS total
      FROM income_records
      WHERE COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
        AND strftime('%m', date) BETWEEN ? AND ?
        AND COALESCE(is_reversed, 0) = 0
    `).get(currentYear, startM, endM);

    res.json({
      year: currentYear,
      thisMonth: round2(monthData.total),
      thisQuarter: round2(quarterData.total),
      thisYear: round2(yearData.total)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving income summary.' });
  }
});

// GET /api/income/:id - single income record detail including attachment history
router.get('/:id', authenticateToken, (req, res) => {
  try {
    const record = db.prepare(`
      SELECT i.*, u.full_name AS recorded_by_name, u2.full_name AS updated_by_name, u3.full_name AS reversed_by_name
      FROM income_records i
      LEFT JOIN users u ON i.recorded_by = u.id
      LEFT JOIN users u2 ON i.updated_by = u2.id
      LEFT JOIN users u3 ON i.reversed_by = u3.id
      WHERE i.id = ?
    `).get(req.params.id);

    if (!record) {
      return res.status(404).json({ message: 'Income record not found.' });
    }

    const isResident = req.user.role === 'resident';
    const allAtts = isResident ? [] : (loadAttachmentsMap('income_record_id', [record.id], true).get(record.id) || []);

    res.json({
      ...record,
      fiscal_year: record.fiscal_year || (record.date ? parseInt(String(record.date).slice(0, 4), 10) : new Date().getFullYear()),
      funding_source: record.funding_source || resolveFundingSource(record.category),
      attachments: allAtts.filter(a => !a.is_archived),
      archived_attachments: allAtts.filter(a => a.is_archived)
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving income record details.' });
  }
});

// POST /api/income - record actual income received (supports optional multiple PDF/JPG/PNG attachments)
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
      cleanupUploadedFiles(files);
      return res.status(400).json({ message: 'Valid income source, date, fiscal year, and category are required.' });
    }
    if (!hasApprovedAipForYear(parsedYear)) {
      cleanupUploadedFiles(files);
      return res.status(400).json({
        message: 'No approved AIP found for this fiscal year. Income records can only be recorded for fiscal years with an approved AIP.'
      });
    }
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      cleanupUploadedFiles(files);
      return res.status(400).json({ message: 'Amount received must be greater than ₱0.00.' });
    }

    const resolvedFund = resolveFundingSource(cleanCategory, funding_source);

    try {
      if (cleanRef) {
        const dup = db.prepare(`
          SELECT id, source FROM income_records
          WHERE LOWER(TRIM(reference_number)) = LOWER(?)
            AND COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
            AND COALESCE(is_reversed, 0) = 0
          LIMIT 1
        `).get(cleanRef, parsedYear);
        if (dup) {
          cleanupUploadedFiles(files);
          return res.status(400).json({
            message: `Duplicate transaction reference "${cleanRef}" already exists for FY ${parsedYear} (${dup.source}).`
          });
        }
      }

      const { newRecordId, attachments, fund } = db.transaction(() => {
        const result = db.prepare(`
          INSERT INTO income_records (
            source, amount, date, category, funding_source, fiscal_year,
            description, reference_number, department, recorded_by
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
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
        );

        const recId = result.lastInsertRowid;
        const savedAtts = saveTransactionAttachments(files, {
          userId: req.user.id,
          department: cleanDept,
          type: 'Income Supporting Document',
          attachmentCategory: attachment_category || 'Proof of Income / Receipt',
          incomeRecordId: recId
        });

        const { fund: targetFund } = ensureZeroCashFundBucket(resolvedFund, parsedYear, req.user.id);
        const updatedFund = syncFundLedger(targetFund.id, req.user.id);

        return { newRecordId: recId, attachments: savedAtts, fund: updatedFund };
      })();

      logAudit(
        req.user.id,
        'INCOME_CREATE',
        'income_records',
        newRecordId,
        `Recorded income FY ${parsedYear} from ${cleanSource} (${cleanCategory} -> ${resolvedFund}): ₱${parsedAmt.toLocaleString()}${cleanRef ? ` [Ref: ${cleanRef}]` : ''}${attachments.length ? ` with ${attachments.length} attachment(s)` : ''}`,
        req.ip
      );

      res.status(201).json({
        message: 'Income record created and fund balance updated.',
        id: newRecordId,
        attachments,
        fund
      });
    } catch (err) {
      console.error(err);
      cleanupUploadedFiles(files);
      res.status(500).json({ message: 'Error creating income record.' });
    }
  }
);

// PUT /api/income/:id - update income record & optionally append supporting files (preserves existing files)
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
      const record = db.prepare('SELECT * FROM income_records WHERE id = ?').get(req.params.id);
      if (!record) {
        cleanupUploadedFiles(files);
        return res.status(404).json({ message: 'Income record not found.' });
      }
      if (record.is_reversed) {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: 'Reversed income records cannot be modified.' });
      }

      const nextSource = source !== undefined ? String(source).trim() : record.source;
      const nextDate = date !== undefined ? parseValidDate(date) : record.date;
      const nextAmt = amount !== undefined ? round2(parseFloat(amount)) : round2(record.amount);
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
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: 'Valid source, date, category, and fiscal year are required.' });
      }
      if (!hasApprovedAipForYear(nextYear)) {
        cleanupUploadedFiles(files);
        return res.status(400).json({
          message: 'No approved AIP found for this fiscal year. Income records can only be recorded for fiscal years with an approved AIP.'
        });
      }
      if (!Number.isFinite(nextAmt) || nextAmt <= 0) {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: 'Amount must be greater than ₱0.00.' });
      }

      if (nextRef) {
        const dup = db.prepare(`
          SELECT id, source FROM income_records
          WHERE id != ?
            AND LOWER(TRIM(reference_number)) = LOWER(?)
            AND COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
            AND COALESCE(is_reversed, 0) = 0
          LIMIT 1
        `).get(record.id, nextRef, nextYear);
        if (dup) {
          cleanupUploadedFiles(files);
          return res.status(400).json({
            message: `Duplicate reference number "${nextRef}" already exists for FY ${nextYear}.`
          });
        }
      }

      const oldFundSource = record.funding_source || resolveFundingSource(record.category);
      const oldYear = record.fiscal_year || parseInt(String(record.date).slice(0, 4), 10);

      const newAttachments = db.transaction(() => {
        db.prepare(`
          UPDATE income_records
          SET source = ?, amount = ?, date = ?, category = ?, funding_source = ?, fiscal_year = ?,
              description = ?, reference_number = ?, department = ?,
              updated_by = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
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
        );

        const saved = saveTransactionAttachments(files, {
          userId: req.user.id,
          department: nextDept || 'General Administration',
          type: 'Income Supporting Document',
          attachmentCategory: attachment_category || 'Proof of Income / Receipt',
          incomeRecordId: record.id
        });

        // Re-sync old fund if changed, plus target fund
        const { fund: oldFund } = ensureZeroCashFundBucket(oldFundSource, oldYear, req.user.id);
        syncFundLedger(oldFund.id, req.user.id);
        const { fund: newFund } = ensureZeroCashFundBucket(nextFundSource, nextYear, req.user.id);
        syncFundLedger(newFund.id, req.user.id);

        return saved;
      })();

      logAudit(
        req.user.id,
        'INCOME_UPDATE',
        'income_records',
        record.id,
        `Updated income #${record.id}: [Previous: ${record.source}, ₱${record.amount}, FY ${oldYear}, ${oldFundSource}] -> [New: ${nextSource}, ₱${nextAmt}, FY ${nextYear}, ${nextFundSource}]${newAttachments.length ? ` (+${newAttachments.length} attachment)` : ''}`,
        req.ip
      );

      res.json({
        message: 'Income record updated successfully.',
        added_attachments: newAttachments
      });
    } catch (err) {
      console.error(err);
      cleanupUploadedFiles(files);
      res.status(500).json({ message: 'Error updating income record.' });
    }
  }
);

// POST /api/income/:id/reverse - documented reversal instead of silent deletion
router.post('/:id/reverse', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { reason } = req.body || {};
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ message: 'A reversal explanation/reason is required.' });
  }

  try {
    const record = db.prepare('SELECT * FROM income_records WHERE id = ?').get(req.params.id);
    if (!record) {
      return res.status(404).json({ message: 'Income record not found.' });
    }
    if (record.is_reversed) {
      return res.status(400).json({ message: 'Income record is already reversed.' });
    }

    const fundSource = record.funding_source || resolveFundingSource(record.category);
    const fy = record.fiscal_year || parseInt(String(record.date).slice(0, 4), 10);

    db.transaction(() => {
      db.prepare(`
        UPDATE income_records
        SET is_reversed = 1,
            reversed_at = CURRENT_TIMESTAMP,
            reversed_by = ?,
            reversal_reason = ?
        WHERE id = ?
      `).run(req.user.id, String(reason).trim(), record.id);

      const { fund } = ensureZeroCashFundBucket(fundSource, fy, req.user.id);
      syncFundLedger(fund.id, req.user.id);
    })();

    logAudit(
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

// DELETE /api/income/:id - delete eligible income record cleanly inside transaction & preserve attachment history
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  try {
    const record = db.prepare('SELECT * FROM income_records WHERE id = ?').get(req.params.id);
    if (!record) {
      return res.status(404).json({ message: 'Income record not found.' });
    }

    const fundSource = record.funding_source || resolveFundingSource(record.category);
    const fy = record.fiscal_year || parseInt(String(record.date).slice(0, 4), 10);

    db.transaction(() => {
      db.prepare(`
        UPDATE documents
        SET is_archived = 1,
            archived_at = CURRENT_TIMESTAMP,
            archived_by = ?
        WHERE income_record_id = ? AND COALESCE(is_archived, 0) = 0
      `).run(req.user.id, record.id);

      db.prepare('DELETE FROM income_records WHERE id = ?').run(record.id);

      const { fund } = ensureZeroCashFundBucket(fundSource, fy, req.user.id);
      syncFundLedger(fund.id, req.user.id);
    })();

    logAudit(
      req.user.id,
      'INCOME_DELETE',
      'income_records',
      record.id,
      `Deleted income record #${record.id} (${record.source}, ₱${record.amount.toLocaleString()}, FY ${fy}, Ref: ${record.reference_number || 'N/A'})`,
      req.ip
    );

    res.json({ message: 'Income record deleted and fund balances synchronized.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting income record.' });
  }
});

module.exports = router;
