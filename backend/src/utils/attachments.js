const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const { db, logAudit } = require('../db/database');
const { scanAndValidateUploadedFile } = require('./fileScanner');
const { uploadPrivateObject, DEFAULT_BUCKET } = require('./storage');

const SUPPORTING_ALLOWED_EXTS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx', '.xls', '.xlsx']);
const SUPPORTING_ALLOWED_MIMES = new Set([
  'application/pdf',
  'application/x-pdf',
  'image/jpeg',
  'image/png',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]);
const MAX_SUPPORTING_FILE_MB = Math.max(1, Number(process.env.MAX_UPLOAD_FILE_MB || 20));
const MAX_SUPPORTING_FILE_BYTES = MAX_SUPPORTING_FILE_MB * 1024 * 1024;

const supportingUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_SUPPORTING_FILE_BYTES, files: 10 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    if (!SUPPORTING_ALLOWED_EXTS.has(ext)) {
      return cb(new Error('Invalid supporting document type. Allowed formats: PDF, JPG, JPEG, PNG, DOC, DOCX, XLS, and XLSX.'));
    }
    if (mime && mime !== 'application/octet-stream' && !SUPPORTING_ALLOWED_MIMES.has(mime)) {
      return cb(new Error('Invalid file MIME type for the selected document extension.'));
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
  if (ext === '.doc') return 'application/msword';
  if (ext === '.docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  if (ext === '.xls') return 'application/vnd.ms-excel';
  if (ext === '.xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  return 'application/octet-stream';
}

function generatePrivateObjectKey(prefix, originalname) {
  const ext = path.extname(originalname || '').toLowerCase();
  const randomToken = crypto.randomBytes(16).toString('hex');
  return `${prefix}/${Date.now()}-${randomToken}${ext}`;
}

async function scanFilesOrReject(files, { allowedExts = SUPPORTING_ALLOWED_EXTS, userId = null, ip = '127.0.0.1' } = {}) {
  if (!Array.isArray(files) || files.length === 0) {
    return { ok: true };
  }
  for (const file of files) {
    const scan = scanAndValidateUploadedFile(file, { allowedExts });
    if (!scan.safe) {
      await logAudit(
        userId,
        'SECURITY_FILE_REJECTED',
        'documents',
        null,
        `Blocked uploaded file "${path.basename(file.originalname || 'unknown')}": ${scan.reason}`,
        ip
      );
      return { ok: false, reason: scan.reason };
    }
    if (scan.buffer) {
      file.buffer = scan.buffer;
      file.size = scan.buffer.length;
    }
  }
  return { ok: true };
}

async function saveTransactionAttachments(files, {
  userId,
  department = 'General Administration',
  type = 'Financial Attachment',
  attachmentCategory = 'Supporting Document',
  incomeRecordId = null,
  expenditureRecordId = null,
  revisionId = null,
  budgetItemId = null,
  requirementLabel = null
}, executor = db) {
  if (!Array.isArray(files) || files.length === 0) return [];

  const created = [];
  for (const file of files) {
    const cleanOrig = path.basename(file.originalname || 'attachment');
    const mime = inferMimeType(cleanOrig, file.mimetype);
    const objectKey = generatePrivateObjectKey('attachments', cleanOrig);

    await uploadPrivateObject({
      buffer: file.buffer,
      objectPath: objectKey,
      contentType: mime,
      bucket: DEFAULT_BUCKET
    });

    const title = requirementLabel
      ? `${attachmentCategory || cleanOrig}`
      : cleanOrig;

    const info = await executor.run(
      `INSERT INTO documents (
        title, type, file_path, storage_bucket, file_size, is_public, visibility,
        department, budget_item_id, requirement_label,
        income_record_id, expenditure_record_id, revision_id,
        attachment_category, original_filename, mime_type,
        is_archived, uploaded_by
      )
      VALUES ($1, $2, $3, $4, $5, FALSE, 'internal', $6, $7, $8, $9, $10, $11, $12, $13, $14, FALSE, $15)
      RETURNING *`,
      [
        title,
        type,
        objectKey,
        DEFAULT_BUCKET,
        file.size || file.buffer?.length || 0,
        department,
        budgetItemId,
        requirementLabel,
        incomeRecordId,
        expenditureRecordId,
        revisionId,
        attachmentCategory || 'Supporting Document',
        cleanOrig,
        mime,
        userId
      ]
    );
    created.push(info.rows[0]);
  }
  return created;
}

async function loadAttachmentsMap(fkColumn, ids, includeArchived = false) {
  const validCols = new Set(['income_record_id', 'expenditure_record_id', 'revision_id', 'budget_item_id']);
  if (!validCols.has(fkColumn) || !Array.isArray(ids) || ids.length === 0) {
    return new Map();
  }
  const uniqueIds = Array.from(new Set(ids.map(n => Number(n)).filter(Boolean)));
  if (uniqueIds.length === 0) return new Map();

  const archivedClause = includeArchived ? '' : 'AND COALESCE(d.is_archived, FALSE) = FALSE';
  const rows = await db.all(
    `SELECT d.*, u.full_name AS uploaded_by_name
     FROM documents d
     LEFT JOIN users u ON d.uploaded_by = u.id
     WHERE d.${fkColumn} = ANY($1::int[]) ${archivedClause}
     ORDER BY d.is_archived ASC, d.created_at DESC, d.id DESC`,
    [uniqueIds]
  );

  const map = new Map();
  for (const row of rows) {
    const key = row[fkColumn];
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

module.exports = {
  SUPPORTING_ALLOWED_EXTS,
  MAX_SUPPORTING_FILE_BYTES,
  supportingUpload,
  inferMimeType,
  generatePrivateObjectKey,
  scanFilesOrReject,
  saveTransactionAttachments,
  loadAttachmentsMap
};
