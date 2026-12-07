const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { db, logAudit } = require('../db/database');
const { scanAndValidateUploadedFile } = require('./fileScanner');

const uploadsDir = path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const SUPPORTING_ALLOWED_EXTS = new Set(['.pdf', '.jpg', '.jpeg', '.png']);
const SUPPORTING_ALLOWED_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'application/x-pdf']);
const MAX_SUPPORTING_FILE_BYTES = 20 * 1024 * 1024; // 20MB per supporting file

const supportingStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const randomToken = crypto.randomBytes(16).toString('hex');
    cb(null, `att-${Date.now()}-${randomToken}${ext}`);
  }
});

/**
 * Multer uploader restricted strictly to PDF, JPG, JPEG, and PNG supporting attachments.
 */
const supportingUpload = multer({
  storage: supportingStorage,
  limits: { fileSize: MAX_SUPPORTING_FILE_BYTES, files: 10 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    if (!SUPPORTING_ALLOWED_EXTS.has(ext)) {
      return cb(new Error('Invalid supporting document type. Only PDF, JPG, JPEG, and PNG files are allowed.'));
    }
    if (mime && mime !== 'application/octet-stream' && !SUPPORTING_ALLOWED_MIMES.has(mime)) {
      return cb(new Error('Invalid file MIME type. Only PDF, JPG, JPEG, and PNG are allowed.'));
    }
    cb(null, true);
  }
});

function inferMimeType(filePath, providedMime) {
  if (providedMime && providedMime !== 'application/octet-stream') return providedMime;
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.pdf') return 'application/pdf';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  return 'application/octet-stream';
}

function cleanupUploadedFiles(files) {
  if (!Array.isArray(files)) return;
  for (const f of files) {
    if (f && f.path && fs.existsSync(f.path)) {
      try { fs.unlinkSync(f.path); } catch {}
    }
  }
}

/**
 * Runs signature, active-content, and optional ClamAV malware scanning on every uploaded file.
 * Quarantines failing files, cleans up remaining files in the batch, and logs a security audit entry.
 */
function scanFilesOrReject(files, { allowedExts = SUPPORTING_ALLOWED_EXTS, userId = null, ip = '127.0.0.1' } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: true };
  }
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const scan = scanAndValidateUploadedFile(file, { allowedExts, userId });
    if (!scan.safe) {
      cleanupUploadedFiles(files.filter((_, idx) => idx !== i));
      logAudit(
        userId,
        'SECURITY_FILE_QUARANTINED',
        'documents',
        null,
        `Blocked & quarantined uploaded file "${path.basename(file.originalname || 'unknown')}": ${scan.reason}`,
        ip
      );
      return { ok: false, reason: scan.reason };
    }
  }
  return { ok: true };
}

/**
 * Persists uploaded private supporting documents linked to a parent record
 * (income_record_id, expenditure_record_id, revision_id, or budget_item_id).
 * Never publishes internal supporting attachments to the public portal.
 */
function saveTransactionAttachments(files, {
  userId,
  department = 'General Administration',
  type = 'Financial Attachment',
  attachmentCategory = 'Supporting Document',
  incomeRecordId = null,
  expenditureRecordId = null,
  revisionId = null,
  budgetItemId = null,
  requirementLabel = null
}) {
  if (!Array.isArray(files) || files.length === 0) return [];

  const insertStmt = db.prepare(`
    INSERT INTO documents (
      title, type, file_path, file_size, is_public, visibility,
      department, budget_item_id, requirement_label,
      income_record_id, expenditure_record_id, revision_id,
      attachment_category, original_filename, mime_type,
      is_archived, uploaded_by
    )
    VALUES (?, ?, ?, ?, 0, 'internal', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `);

  const created = [];
  for (const file of files) {
    const rawName = (file.originalname || file.filename || 'attachment').trim();
    const mime = inferMimeType(file.filename, file.mimetype);
    const res = insertStmt.run(
      rawName,
      type,
      file.filename,
      file.size || 0,
      department || 'General Administration',
      budgetItemId,
      requirementLabel,
      incomeRecordId,
      expenditureRecordId,
      revisionId,
      attachmentCategory,
      rawName,
      mime,
      userId
    );
    created.push({
      id: res.lastInsertRowid,
      title: rawName,
      file_path: file.filename,
      file_size: file.size || 0,
      attachment_category: attachmentCategory,
      mime_type: mime,
      is_public: 0,
      visibility: 'internal'
    });
  }
  return created;
}

/**
 * Loads active attachments mapped by foreign key column name (income_record_id, expenditure_record_id, revision_id).
 */
function loadAttachmentsMap(fkColumn, ids, includeArchived = false) {
  const validCols = new Set(['income_record_id', 'expenditure_record_id', 'revision_id', 'budget_item_id']);
  if (!validCols.has(fkColumn) || !Array.isArray(ids) || ids.length === 0) {
    return new Map();
  }
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (uniqueIds.length === 0) return new Map();

  const placeholders = uniqueIds.map(() => '?').join(',');
  const archiveFilter = includeArchived ? '' : 'AND COALESCE(d.is_archived, 0) = 0';
  const rows = db.prepare(`
    SELECT d.*, u.full_name AS uploaded_by_name, u2.full_name AS archived_by_name
    FROM documents d
    LEFT JOIN users u ON d.uploaded_by = u.id
    LEFT JOIN users u2 ON d.archived_by = u2.id
    WHERE d.${fkColumn} IN (${placeholders}) ${archiveFilter}
    ORDER BY COALESCE(d.is_archived, 0) ASC, d.created_at DESC, d.id DESC
  `).all(...uniqueIds);

  const map = new Map();
  for (const row of rows) {
    const key = row[fkColumn];
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

module.exports = {
  uploadsDir,
  SUPPORTING_ALLOWED_EXTS,
  supportingUpload,
  cleanupUploadedFiles,
  scanFilesOrReject,
  saveTransactionAttachments,
  loadAttachmentsMap,
  inferMimeType
};
