const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { ROLES, getCreatorIdSet, redactCreatorMetadata } = require('../config/security');
const { getAllowedRoles } = require('../config/permissions');
const { getFiscalYearFinancialSummary, computeAipFundingStatus, formatImplementationStatus, round2 } = require('../utils/accounting');
const { scanAndValidateUploadedFile } = require('../utils/fileScanner');
const {
  uploadPrivateObject,
  downloadPrivateObjectBuffer,
  deletePrivateObject,
  DEFAULT_BUCKET
} = require('../utils/storage');
const { buildDocumentPreviewPayload } = require('../utils/documentPreview');

const STAFF_ROLES = getAllowedRoles('REPORTS_CREATE');
const REPORT_UPLOAD_ROLES = [ROLES.CREATOR, ROLES.TREASURER];

const FINANCIAL_REPORT_CATEGORIES = [
  'Budget Report',
  'Budget Utilization Report',
  'Financial Performance Report',
  'Statement of Receipts and Expenditures (SRE)',
  'Other'
];

const REPORT_UPLOAD_EXTS = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.jpg', '.jpeg', '.png']);
const MAX_REPORT_FILE_MB = Math.max(1, Number(process.env.MAX_UPLOAD_FILE_MB || 20));
const MAX_REPORT_FILE_BYTES = MAX_REPORT_FILE_MB * 1024 * 1024;

const reportUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_REPORT_FILE_BYTES },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (REPORT_UPLOAD_EXTS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file format. Allowed formats: PDF, DOC, DOCX, XLS, XLSX, CSV, JPG, JPEG, PNG.'));
    }
  }
});

function buildReportContentDisposition(dispositionType, filename) {
  const safeAscii = String(filename || 'financial-report')
    .replace(/[\r\n"]/g, '_')
    .replace(/[^\x20-\x7E]/g, '_')
    .trim() || 'financial-report';
  const encoded = encodeURIComponent(String(filename || 'financial-report')).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${dispositionType}; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

async function buildLiveBreakdown(year, quarter = null, filters = {}) {
  const yr = parseInt(year, 10) || new Date().getFullYear();
  const qtr = quarter ? parseInt(quarter, 10) : null;

  let qFilterIncome = '';
  let qFilterExp = '';
  const incParams = [yr];
  const expParams = [yr];
  const deptBudgetParams = [yr];
  const projParams = [yr];

  if (qtr && qtr >= 1 && qtr <= 4) {
    const qMap = { 1: [1, 3], 2: [4, 6], 3: [7, 9], 4: [10, 12] };
    const [sM, eM] = qMap[qtr];
    incParams.push(sM, eM);
    qFilterIncome = ` AND EXTRACT(MONTH FROM date)::int BETWEEN $${incParams.length - 1} AND $${incParams.length}`;
    expParams.push(sM, eM);
    qFilterExp = ` AND EXTRACT(MONTH FROM e.date)::int BETWEEN $${expParams.length - 1} AND $${expParams.length}`;
  }

  let incExtra = '';
  if (filters.department) {
    incParams.push(filters.department);
    incExtra += ` AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(TRIM($${incParams.length}))`;
    deptBudgetParams.push(filters.department);
    projParams.push(filters.department);
    expParams.push(filters.department);
  }
  if (filters.startDate) {
    incParams.push(filters.startDate);
    incExtra += ` AND date >= $${incParams.length}`;
  }
  if (filters.endDate) {
    incParams.push(filters.endDate);
    incExtra += ` AND date <= $${incParams.length}`;
  }
  if (filters.income_source) {
    incParams.push(`%${filters.income_source}%`);
    incExtra += ` AND (source ILIKE $${incParams.length} OR category ILIKE $${incParams.length})`;
  }
  if (filters.funding_source) {
    incParams.push(filters.funding_source);
    incExtra += ` AND LOWER(COALESCE(NULLIF(TRIM(funding_source), ''), category, '')) = LOWER($${incParams.length})`;
  }

  let bDeptFilter = '';
  if (filters.department) bDeptFilter += ' AND LOWER(TRIM(department)) = LOWER(TRIM($2))';
  if (filters.funding_source) {
    deptBudgetParams.push(filters.funding_source);
    bDeptFilter += ` AND LOWER(COALESCE(funding_source, '')) = LOWER($${deptBudgetParams.length})`;
  }
  if (filters.approval_status) {
    deptBudgetParams.push(filters.approval_status);
    bDeptFilter += ` AND LOWER(COALESCE(approval_status, 'Draft')) = LOWER($${deptBudgetParams.length})`;
  }

  const fundParams = [yr];
  let fundFilter = '';
  if (filters.funding_source) {
    fundParams.push(filters.funding_source);
    fundFilter = ` AND LOWER(fund_name) = LOWER($${fundParams.length})`;
  }

  let expExtra = '';
  if (filters.department) {
    expExtra += ` AND LOWER(TRIM(e.department)) = LOWER(TRIM($${expParams.length}))`;
  }
  if (filters.funding_source) {
    expParams.push(filters.funding_source);
    expExtra += ` AND LOWER(COALESCE(e.funding_source, b.funding_source, '')) = LOWER($${expParams.length})`;
  }
  if (filters.expense_category) {
    expParams.push(filters.expense_category);
    expExtra += ` AND LOWER(COALESCE(e.expense_category, b.category, '')) = LOWER($${expParams.length})`;
  }
  if (filters.approval_status) {
    expParams.push(filters.approval_status);
    expExtra += ` AND LOWER(COALESCE(e.status, '')) = LOWER($${expParams.length})`;
  }
  if (filters.startDate) {
    expParams.push(filters.startDate);
    expExtra += ` AND e.date >= $${expParams.length}`;
  }
  if (filters.endDate) {
    expParams.push(filters.endDate);
    expExtra += ` AND e.date <= $${expParams.length}`;
  }

  let pExtra = '';
  if (filters.department) pExtra += ' AND LOWER(TRIM(b.department)) = LOWER(TRIM($2))';
  if (filters.funding_source) {
    projParams.push(filters.funding_source);
    pExtra += ` AND LOWER(COALESCE(b.funding_source, '')) = LOWER($${projParams.length})`;
  }
  if (filters.expense_category) {
    projParams.push(filters.expense_category);
    pExtra += ` AND LOWER(COALESCE(b.category, '')) = LOWER($${projParams.length})`;
  }
  if (filters.approval_status) {
    projParams.push(filters.approval_status);
    pExtra += ` AND LOWER(COALESCE(b.approval_status, 'Draft')) = LOWER($${projParams.length})`;
  }

  const [
    summary,
    byIncomeSource,
    byDepartment,
    byFundingSource,
    byExpenseCategory,
    rawProjects,
    revisions
  ] = await Promise.all([
    getFiscalYearFinancialSummary(yr, qtr, filters.department || null),
    db.all(
      `SELECT source, category, COALESCE(NULLIF(TRIM(funding_source), ''), category) AS funding_source,
              COUNT(id)::int AS transaction_count,
              COALESCE(SUM(amount), 0) AS total_amount
       FROM income_records
       WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
         AND COALESCE(is_reversed, FALSE) = FALSE
         ${qFilterIncome}
         ${incExtra}
       GROUP BY source, category, COALESCE(NULLIF(TRIM(funding_source), ''), category)
       ORDER BY total_amount DESC`,
      incParams
    ),
    db.all(
      `SELECT department,
              COUNT(id)::int AS project_count,
              COALESCE(SUM(COALESCE(original_allocated_amount, allocated_amount)), 0) AS original_allocated,
              COALESCE(SUM(allocated_amount), 0) AS current_allocated,
              COALESCE(SUM(CASE WHEN approval_status = 'Approved' THEN allocated_amount ELSE 0 END), 0) AS approved_allocated,
              COALESCE(SUM(used_amount), 0) AS actual_spent,
              COALESCE(SUM(allocated_amount - used_amount), 0) AS remaining_allocation
       FROM budget_items
       WHERE aip_year = $1 AND status != 'cancelled' ${bDeptFilter}
       GROUP BY department
       ORDER BY current_allocated DESC`,
      deptBudgetParams
    ),
    db.all(
      `SELECT fund_name, funding_type, opening_balance, received_amount, released_amount,
              total_amount, used_amount, available_amount
       FROM fund_status
       WHERE fiscal_year = $1 ${fundFilter}
       ORDER BY total_amount DESC, fund_name ASC`,
      fundParams
    ),
    db.all(
      `SELECT COALESCE(e.expense_category, b.category, 'Uncategorized') AS expense_category,
              e.status AS approval_status,
              COUNT(e.id)::int AS voucher_count,
              COALESCE(SUM(e.amount), 0) AS total_amount
       FROM expenditure_records e
       LEFT JOIN budget_items b ON e.budget_item_id = b.id
       WHERE COALESCE(e.aip_year, b.aip_year, EXTRACT(YEAR FROM e.date)::int) = $1
         AND COALESCE(e.is_reversed, FALSE) = FALSE
         ${qFilterExp}
         ${expExtra}
       GROUP BY COALESCE(e.expense_category, b.category, 'Uncategorized'), e.status
       ORDER BY total_amount DESC`,
      expParams
    ),
    db.all(
      `SELECT b.id, b.title, b.department, b.category, b.funding_source, b.status,
              COALESCE(b.approval_status, 'Draft') AS approval_status,
              COALESCE(b.original_allocated_amount, b.allocated_amount) AS original_allocated_amount,
              b.allocated_amount,
              b.used_amount,
              (b.allocated_amount - b.used_amount) AS remaining_allocation
       FROM budget_items b
       WHERE b.aip_year = $1 AND b.status != 'cancelled' ${pExtra}
       ORDER BY b.allocated_amount DESC`,
      projParams
    ),
    db.all(
      `SELECT r.*, b.title AS project_title, b.department, b.funding_source
       FROM aip_budget_revisions r
       INNER JOIN budget_items b ON r.budget_item_id = b.id
       WHERE r.aip_year = $1
       ORDER BY r.created_at DESC`,
      [yr]
    )
  ]);

  const distinctStatuses = [...new Set(rawProjects.map(p => String(p.approval_status || 'Draft')))];
  const statusEntries = await Promise.all(
    distinctStatuses.map(async (st) => {
      if (st === summary.aipStatus && summary.aipFundingStatus) {
        return [st, summary.aipFundingStatus];
      }
      return [st, await computeAipFundingStatus(yr, st)];
    })
  );
  const fundingStatusCache = new Map(statusEntries);
  const byProject = rawProjects.map((p) => ({
    ...p,
    implementation_status: formatImplementationStatus(p.status),
    funding_status: fundingStatusCache.get(String(p.approval_status || 'Draft')) ?? null
  }));

  const hasSubFilters = Boolean(
    filters.funding_source || filters.income_source || filters.expense_category || filters.startDate || filters.endDate
  );
  const filteredIncomeTotal = round2(byIncomeSource.reduce((s, r) => s + Number(r.total_amount || 0), 0));
  const filteredApprovedExpTotal = round2(
    byExpenseCategory
      .filter((r) => r.approval_status === 'approved')
      .reduce((s, r) => s + Number(r.total_amount || 0), 0)
  );
  const finalSummary = hasSubFilters
    ? {
        ...summary,
        actualIncomeReceived: filteredIncomeTotal,
        totalActualExpenditures: filteredApprovedExpTotal
      }
    : summary;

  return {
    summary: finalSummary,
    byIncomeSource,
    byDepartment,
    byFundingSource,
    byExpenseCategory,
    byProject,
    revisions
  };
}

// GET /api/reports/live-summary
router.get('/live-summary', authenticateToken, async (req, res) => {
  const { year, quarter, department, funding_source, income_source, expense_category, approval_status, startDate, endDate } = req.query;
  const isResident = req.user.role === ROLES.RESIDENT;
  try {
    const data = await buildLiveBreakdown(year, quarter, {
      department,
      funding_source,
      income_source,
      expense_category,
      approval_status: isResident ? 'Approved' : approval_status,
      startDate,
      endDate,
      approvedOnly: isResident
    });
    if (isResident) {
      data.summary = {
        ...data.summary,
        totalProposedBudget: data.summary.approvedAipAllocation,
        pendingExpenditures: 0,
        pendingVouchersCount: 0,
        pendingRevisionsCount: 0,
        aipStatus: data.summary.aipStatus === 'Approved' ? 'Approved' : null
      };
      data.byProject = (data.byProject || []).filter((p) => p.approval_status === 'Approved' && p.status !== 'cancelled');
      data.revisions = (data.revisions || [])
        .filter((r) => r.status === 'Approved')
        .map((r) => ({ ...r, reviewer_remarks: null }));
    }
    res.json(data);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error generating live financial breakdown.' });
  }
});

// GET /api/reports
router.get('/', authenticateToken, async (req, res) => {
  const isResident = req.user.role === ROLES.RESIDENT;
  const { category, year, period, quarter, status, search } = req.query;
  try {
    let query = `
      SELECT r.*,
             COALESCE(r.category, 'Budget Report') AS category,
             COALESCE(r.report_source, 'generated') AS report_source,
             u1.full_name AS published_by_name,
             u2.full_name AS uploaded_by_name
      FROM budget_reports r
      LEFT JOIN users u1 ON r.published_by = u1.id
      LEFT JOIN users u2 ON r.uploaded_by = u2.id
      WHERE 1=1
    `;
    const params = [];

    if (isResident) {
      query += " AND r.status = 'published'";
    } else if (status && String(status).trim() !== '' && String(status).trim().toLowerCase() !== 'all') {
      params.push(String(status).trim().toLowerCase());
      query += ` AND LOWER(COALESCE(r.status, 'draft')) = $${params.length}`;
    }

    if (category && String(category).trim() !== '' && String(category).trim().toLowerCase() !== 'all') {
      params.push(String(category).trim());
      query += ` AND LOWER(TRIM(COALESCE(r.category, 'Budget Report'))) = LOWER($${params.length})`;
    }

    if (year !== undefined && String(year).trim() !== '' && String(year).trim().toLowerCase() !== 'all') {
      const parsedYr = parseInt(String(year).trim(), 10);
      if (!Number.isNaN(parsedYr)) {
        params.push(parsedYr);
        query += ` AND r.year = $${params.length}`;
      }
    }

    if (quarter !== undefined && String(quarter).trim() !== '' && String(quarter).trim().toLowerCase() !== 'all') {
      const qStr = String(quarter).trim().toLowerCase();
      if (qStr === 'annual') {
        query += ' AND r.quarter IS NULL';
      } else {
        const parsedQ = parseInt(qStr, 10);
        if (!Number.isNaN(parsedQ)) {
          params.push(parsedQ);
          query += ` AND r.quarter = $${params.length}`;
        }
      }
    }

    if (period && String(period).trim() !== '' && String(period).trim().toLowerCase() !== 'all') {
      params.push(`%${String(period).trim()}%`);
      query += ` AND COALESCE(r.period, '') ILIKE $${params.length}`;
    }

    if (search && String(search).trim() !== '') {
      params.push(`%${String(search).trim()}%`);
      const p = `$${params.length}`;
      query += ` AND (COALESCE(r.title, '') ILIKE ${p} OR COALESCE(r.category, '') ILIKE ${p} OR COALESCE(r.period, '') ILIKE ${p} OR COALESCE(r.description, '') ILIKE ${p} OR COALESCE(r.file_name, '') ILIKE ${p})`;
    }

    query += ' ORDER BY r.year DESC, r.quarter DESC NULLS LAST, r.created_at DESC, r.id DESC';
    const [rows, creatorIds] = await Promise.all([
      db.all(query, params),
      getCreatorIdSet(db)
    ]);
    res.json(rows.map(row => redactCreatorMetadata(row, creatorIds, req.user.role)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving reports.' });
  }
});

// GET /api/reports/:id/preview-data
router.get('/:id/preview-data', authenticateToken, async (req, res) => {
  try {
    const report = await db.get(
      `SELECT r.*, u1.full_name AS published_by_name, u2.full_name AS uploaded_by_name
       FROM budget_reports r
       LEFT JOIN users u1 ON r.published_by = u1.id
       LEFT JOIN users u2 ON r.uploaded_by = u2.id
       WHERE r.id = $1`,
      [req.params.id]
    );
    if (!report) return res.status(404).json({ message: 'Report not found.' });
    if (req.user.role === ROLES.RESIDENT && report.status !== 'published') {
      return res.status(403).json({ message: 'Access denied. Report is not published.' });
    }
    if (!report.file_path) {
      return res.status(400).json({ message: 'This generated report does not have an uploaded file attachment.' });
    }

    const buffer = await downloadPrivateObjectBuffer(report.file_path, report.storage_bucket || DEFAULT_BUCKET);
    const preview = await buildDocumentPreviewPayload({
      buffer,
      filePath: report.file_name || report.file_path,
      mimeType: report.mime_type
    });

    res.json({
      id: report.id,
      title: report.title,
      type: report.category || 'Budget Report',
      file_path: report.file_path,
      original_filename: report.file_name || path.basename(report.file_path),
      mime_type: report.mime_type || 'application/octet-stream',
      file_size: report.file_size || buffer.length,
      is_public: report.status === 'published',
      redaction_status: 'not_required',
      redaction_boxes: [],
      has_redacted_copy: false,
      can_view_original: true,
      can_edit_redaction: false,
      variant: 'original',
      preview
    });
  } catch (err) {
    console.error('Report preview-data error:', err);
    res.status(500).json({ message: 'Error loading report preview.' });
  }
});

// GET /api/reports/:id/preview
router.get('/:id/preview', authenticateToken, async (req, res) => {
  try {
    const report = await db.get('SELECT * FROM budget_reports WHERE id = $1', [req.params.id]);
    if (!report) return res.status(404).json({ message: 'Report not found.' });
    if (req.user.role === ROLES.RESIDENT && report.status !== 'published') {
      return res.status(403).json({ message: 'Access denied. Report is not published.' });
    }
    if (!report.file_path) {
      return res.status(404).json({ message: 'No uploaded file attached to this report.' });
    }

    const buffer = await downloadPrivateObjectBuffer(report.file_path, report.storage_bucket || DEFAULT_BUCKET);
    const fileName = report.file_name || path.basename(report.file_path);
    res.setHeader('Content-Type', report.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', buildReportContentDisposition('inline', fileName));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buffer);
  } catch (err) {
    console.error('Report preview stream error:', err);
    res.status(500).json({ message: 'Error streaming report file.' });
  }
});

// GET /api/reports/:id/download
router.get('/:id/download', authenticateToken, async (req, res) => {
  try {
    const report = await db.get('SELECT * FROM budget_reports WHERE id = $1', [req.params.id]);
    if (!report) return res.status(404).json({ message: 'Report not found.' });
    if (req.user.role === ROLES.RESIDENT && report.status !== 'published') {
      return res.status(403).json({ message: 'Access denied. Report is not published.' });
    }
    if (!report.file_path) {
      return res.status(404).json({ message: 'No uploaded file attached to this report.' });
    }

    const buffer = await downloadPrivateObjectBuffer(report.file_path, report.storage_bucket || DEFAULT_BUCKET);
    const fileName = report.file_name || path.basename(report.file_path);
    res.setHeader('Content-Type', report.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition', buildReportContentDisposition('attachment', fileName));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buffer);
  } catch (err) {
    console.error('Report download error:', err);
    res.status(500).json({ message: 'Error downloading report file.' });
  }
});

// GET /api/reports/:id
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const report = await db.get(
      `SELECT r.*,
              COALESCE(r.category, 'Budget Report') AS category,
              COALESCE(r.report_source, 'generated') AS report_source,
              u1.full_name AS published_by_name,
              u2.full_name AS uploaded_by_name
       FROM budget_reports r
       LEFT JOIN users u1 ON r.published_by = u1.id
       LEFT JOIN users u2 ON r.uploaded_by = u2.id
       WHERE r.id = $1`,
      [req.params.id]
    );
    if (!report) return res.status(404).json({ message: 'Report not found.' });
    if (req.user.role === ROLES.RESIDENT && report.status !== 'published') {
      return res.status(403).json({ message: 'Access denied. Report is not published.' });
    }
    const creatorIds = await getCreatorIdSet(db);
    res.json(redactCreatorMetadata(report, creatorIds, req.user.role));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving report.' });
  }
});

// POST /api/reports/upload (Externally prepared financial report — Treasurer & Creator)
router.post('/upload', authenticateToken, roleCheck(REPORT_UPLOAD_ROLES), (req, res, next) => {
  reportUpload.single('file')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ message: err.message || 'Invalid uploaded file.' });
    }
    next();
  });
}, async (req, res) => {
  const { title, category, year, period, quarter, description } = req.body;
  const cleanTitle = String(title || '').trim();
  const cleanCategory = String(category || '').trim();
  const cleanPeriod = String(period || '').trim();
  const yr = parseInt(year, 10);
  const qtr = quarter && String(quarter).trim() !== '' ? parseInt(quarter, 10) : null;

  if (!cleanTitle || !cleanCategory || !cleanPeriod || !yr || Number.isNaN(yr)) {
    return res.status(400).json({ message: 'Report title, category, fiscal year, and reporting period are required.' });
  }
  if (!FINANCIAL_REPORT_CATEGORIES.includes(cleanCategory)) {
    return res.status(400).json({
      message: `Invalid report category. Must be one of: ${FINANCIAL_REPORT_CATEGORIES.join(', ')}.`
    });
  }
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ message: 'Report file attachment is required.' });
  }

  let uploadedStorageKey = null;
  const bucket = DEFAULT_BUCKET;

  try {
    const scan = scanAndValidateUploadedFile(req.file, { allowedExts: REPORT_UPLOAD_EXTS });
    if (!scan.safe) {
      return res.status(400).json({ message: scan.reason || 'File failed security validation.' });
    }

    const sha256Hash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');

    // Duplicate protection (same metadata or identical file hash for same year & category)
    const dup = await db.get(
      `SELECT id FROM budget_reports
       WHERE year = $1
         AND LOWER(TRIM(COALESCE(category, ''))) = LOWER($2)
         AND (
           (LOWER(TRIM(title)) = LOWER($3) AND LOWER(TRIM(period)) = LOWER($4))
           OR sha256_hash = $5
         )
       LIMIT 1`,
      [yr, cleanCategory, cleanTitle, cleanPeriod, sha256Hash]
    );
    if (dup) {
      return res.status(409).json({
        message: 'A matching financial report with the same title/period or identical file already exists for this category and fiscal year.'
      });
    }

    const ext = path.extname(req.file.originalname || '').toLowerCase();
    const safeName = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${ext}`;
    uploadedStorageKey = `reports/${yr}/${safeName}`;

    await uploadPrivateObject({
      buffer: req.file.buffer,
      objectPath: uploadedStorageKey,
      contentType: req.file.mimetype || 'application/octet-stream',
      bucket
    });

    const result = await db.run(
      `INSERT INTO budget_reports (
         title, category, report_source, period, year, quarter,
         description, content, status,
         file_name, file_path, storage_bucket, mime_type, file_size, sha256_hash,
         uploaded_by
       )
       VALUES ($1, $2, 'uploaded', $3, $4, $5, $6, $7, 'draft', $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [
        cleanTitle,
        cleanCategory,
        cleanPeriod,
        yr,
        qtr,
        description ? String(description).trim() : '',
        description ? String(description).trim() : '',
        req.file.originalname,
        uploadedStorageKey,
        bucket,
        req.file.mimetype || 'application/octet-stream',
        req.file.buffer.length,
        sha256Hash,
        req.user.id
      ]
    );

    await logAudit(
      req.user.id,
      'REPORT_UPLOAD',
      'budget_reports',
      result.id,
      `Uploaded ${cleanCategory}: "${cleanTitle}" (${cleanPeriod}, FY ${yr}) [${req.file.originalname}]`,
      req.ip
    );

    res.status(201).json({
      message: 'Financial report uploaded and stored securely.',
      id: result.id
    });
  } catch (err) {
    if (uploadedStorageKey) {
      try {
        await deletePrivateObject(uploadedStorageKey, bucket);
      } catch {
        // Best-effort storage cleanup on failed DB save
      }
    }
    console.error('Report upload error:', err);
    res.status(500).json({ message: 'Error uploading financial report.' });
  }
});

// POST /api/reports (Generate Official Financial Report from live database records)
router.post('/', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  const { title, category, period, year, quarter, content, description } = req.body;
  const cleanTitle = String(title || '').trim();
  const cleanPeriod = String(period || '').trim();
  const cleanCategory = category && String(category).trim() !== '' ? String(category).trim() : 'Budget Report';

  if (!cleanTitle || !cleanPeriod || !year) {
    return res.status(400).json({ message: 'Title, period, and year are required.' });
  }
  if (!FINANCIAL_REPORT_CATEGORIES.includes(cleanCategory)) {
    return res.status(400).json({
      message: `Invalid report category. Must be one of: ${FINANCIAL_REPORT_CATEGORIES.join(', ')}.`
    });
  }

  const yr = parseInt(year, 10);
  const qtr = quarter ? parseInt(quarter, 10) : null;

  try {
    const live = await buildLiveBreakdown(yr, qtr);
    const s = live.summary;

    const totalBudgetVal = round2(s.approvedAipAllocation || s.totalProposedBudget);
    const totalIncomeVal = round2(s.actualIncomeReceived);
    const totalExpVal = round2(s.totalActualExpenditures);

    // Duplicate protection for repeated identical submissions
    const dup = await db.get(
      `SELECT id FROM budget_reports
       WHERE year = $1
         AND COALESCE(report_source, 'generated') = 'generated'
         AND LOWER(TRIM(COALESCE(category, 'Budget Report'))) = LOWER($2)
         AND LOWER(TRIM(title)) = LOWER($3)
         AND LOWER(TRIM(period)) = LOWER($4)
         AND COALESCE(total_budget, 0) = $5
         AND COALESCE(total_income, 0) = $6
         AND COALESCE(total_expenditure, 0) = $7
       LIMIT 1`,
      [yr, cleanCategory, cleanTitle, cleanPeriod, totalBudgetVal, totalIncomeVal, totalExpVal]
    );
    if (dup) {
      return res.status(409).json({
        message: 'An identical generated report with the same title, category, period, and financial totals already exists.'
      });
    }

    const result = await db.run(
      `INSERT INTO budget_reports (
         title, category, report_source, period, year, quarter,
         total_income, total_expenditure, total_budget,
         total_released, available_balance, pending_expenditure,
         status, description, content, uploaded_by
       )
       VALUES ($1, $2, 'generated', $3, $4, $5, $6, $7, $8, $9, $10, $11, 'draft', $12, $13, $14)
       RETURNING id`,
      [
        cleanTitle,
        cleanCategory,
        cleanPeriod,
        yr,
        qtr,
        totalIncomeVal,
        totalExpVal,
        totalBudgetVal,
        round2(s.totalReleasedFunds),
        round2(s.actualAvailableFundBalance),
        round2(s.pendingExpenditures),
        description ? String(description).trim() : '',
        content || '',
        req.user.id
      ]
    );

    const newReportId = result.id;
    await logAudit(
      req.user.id,
      'REPORT_CREATE',
      'budget_reports',
      newReportId,
      `Compiled ${cleanCategory} draft: ${cleanTitle} for ${cleanPeriod}`,
      req.ip
    );

    res.status(201).json({
      message: 'Report draft compiled accurately from live database records.',
      id: newReportId,
      data: s
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error compiling report.' });
  }
});

// PUT /api/reports/:id (Edit report metadata — Treasurer & Creator)
router.put('/:id', authenticateToken, roleCheck(REPORT_UPLOAD_ROLES), async (req, res) => {
  const { title, category, period, year, quarter, description, content } = req.body;
  try {
    const existing = await db.get('SELECT * FROM budget_reports WHERE id = $1', [req.params.id]);
    if (!existing) return res.status(404).json({ message: 'Report not found.' });

    const nextTitle = title !== undefined ? String(title).trim() : existing.title;
    const nextCategory = category !== undefined ? String(category).trim() : (existing.category || 'Budget Report');
    const nextPeriod = period !== undefined ? String(period).trim() : existing.period;
    const nextYear = year !== undefined ? parseInt(year, 10) : existing.year;
    const nextQuarter = quarter !== undefined
      ? (quarter === '' || quarter === null ? null : parseInt(quarter, 10))
      : existing.quarter;
    const nextDesc = description !== undefined ? String(description).trim() : (existing.description || '');
    const nextContent = content !== undefined ? String(content) : (existing.content || '');

    if (!nextTitle || !nextPeriod || !nextYear || Number.isNaN(nextYear)) {
      return res.status(400).json({ message: 'Report title, period, and valid fiscal year are required.' });
    }
    if (!FINANCIAL_REPORT_CATEGORIES.includes(nextCategory)) {
      return res.status(400).json({
        message: `Invalid report category. Must be one of: ${FINANCIAL_REPORT_CATEGORIES.join(', ')}.`
      });
    }

    await db.run(
      `UPDATE budget_reports
       SET title = $1, category = $2, period = $3, year = $4, quarter = $5,
           description = $6, content = $7, updated_at = CURRENT_TIMESTAMP
       WHERE id = $8`,
      [nextTitle, nextCategory, nextPeriod, nextYear, nextQuarter, nextDesc, nextContent, req.params.id]
    );

    await logAudit(
      req.user.id,
      'REPORT_UPDATE',
      'budget_reports',
      req.params.id,
      `Updated financial report metadata: "${nextTitle}" (${nextCategory}, FY ${nextYear})`,
      req.ip
    );

    res.json({ message: 'Report information updated successfully.' });
  } catch (err) {
    console.error('Report update error:', err);
    res.status(500).json({ message: 'Error updating report information.' });
  }
});

// PUT /api/reports/:id/publish
router.put('/:id/publish', authenticateToken, roleCheck([ROLES.CREATOR, ROLES.CAPTAIN]), async (req, res) => {
  try {
    const report = await db.get('SELECT * FROM budget_reports WHERE id = $1', [req.params.id]);
    if (!report) return res.status(404).json({ message: 'Report not found.' });

    await db.run(
      "UPDATE budget_reports SET status = 'published', published_by = $1, published_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
      [req.user.id, req.params.id]
    );

    await logAudit(req.user.id, 'REPORT_PUBLISH', 'budget_reports', req.params.id, `Published report: ${report.title}`, req.ip);
    res.json({ message: 'Report published and is now visible to residents.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error publishing report.' });
  }
});

// PUT /api/reports/:id/unpublish
router.put('/:id/unpublish', authenticateToken, roleCheck([ROLES.CREATOR, ROLES.CAPTAIN]), async (req, res) => {
  try {
    const report = await db.get('SELECT * FROM budget_reports WHERE id = $1', [req.params.id]);
    if (!report) return res.status(404).json({ message: 'Report not found.' });

    await db.run(
      "UPDATE budget_reports SET status = 'draft', published_by = NULL, published_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
      [req.params.id]
    );

    await logAudit(req.user.id, 'REPORT_UNPUBLISH', 'budget_reports', req.params.id, `Unpublished report: ${report.title}`, req.ip);
    res.json({ message: 'Report unpublished and hidden from public view.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error unpublishing report.' });
  }
});

// DELETE /api/reports/:id
router.delete('/:id', authenticateToken, roleCheck([ROLES.CREATOR, ROLES.CAPTAIN, ROLES.TREASURER]), async (req, res) => {
  try {
    const report = await db.get('SELECT * FROM budget_reports WHERE id = $1', [req.params.id]);
    if (!report) return res.status(404).json({ message: 'Report not found.' });

    await db.run('DELETE FROM budget_reports WHERE id = $1', [req.params.id]);

    if (report.file_path) {
      const refCheck = await db.get('SELECT COUNT(*)::int AS cnt FROM budget_reports WHERE file_path = $1', [report.file_path]);
      if ((refCheck?.cnt || 0) === 0) {
        try {
          await deletePrivateObject(report.file_path, report.storage_bucket || DEFAULT_BUCKET);
        } catch {
          // Storage object may already be absent
        }
      }
    }

    await logAudit(req.user.id, 'REPORT_DELETE', 'budget_reports', req.params.id, `Deleted report: ${report.title}`, req.ip);
    res.json({ message: 'Report deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting report.' });
  }
});

module.exports = router;
