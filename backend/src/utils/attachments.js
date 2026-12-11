const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const { db, logAudit } = require('../db/database');
const { scanAndValidateUploadedFile } = require('./fileScanner');
const { uploadPrivateObject, DEFAULT_BUCKET } = require('./storage');
const { detectSensitiveData } = require('./redaction');

const SUPPORTING_ALLOWED_EXTS = new Set([
  '.pdf', '.doc', '.docx', '.txt', '.rtf', '.odt',
  '.xls', '.xlsx', '.csv', '.ods',
  '.ppt', '.pptx', '.odp',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg',
  '.zip', '.rar', '.7z', '.json', '.xml'
]);
const SUPPORTING_ALLOWED_MIMES = new Set([
  'application/pdf',
  'application/x-pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'application/rtf',
  'text/rtf',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'application/csv',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.presentation',
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/svg+xml',
  'application/zip',
  'application/x-zip-compressed',
  'application/vnd.rar',
  'application/x-rar-compressed',
  'application/x-7z-compressed',
  'application/json',
  'application/xml',
  'text/xml'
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
      return cb(new Error('Invalid supporting document type. Allowed formats: PDF, Office/OpenDocument, TXT, RTF, CSV, images (JPG/PNG/GIF/WEBP/SVG), ZIP/RAR/7Z, JSON, and XML.'));
    }
    if (mime && mime !== 'application/octet-stream' && !SUPPORTING_ALLOWED_MIMES.has(mime)) {
      return cb(new Error('Invalid file MIME type for the selected document extension.'));
    }
    cb(null, true);
  }
});

const MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain; charset=utf-8',
  '.rtf': 'application/rtf',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv; charset=utf-8',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

function inferMimeType(filePath, providedMime) {
  if (providedMime && providedMime !== 'application/octet-stream') return providedMime;
  const ext = path.extname(filePath || '').toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function setContentDispositionHeader(res, disposition, filename) {
  const safeName = String(filename || 'download').replace(/[\r\n"]/g, '_').trim() || 'download';
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, '_') || 'download';
  const encoded = encodeURIComponent(safeName).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  res.setHeader('Content-Disposition', `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`);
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

    const scanResult = await detectSensitiveData(file.buffer, cleanOrig);
    const redactionStatus = scanResult.boxes.length > 0 ? 'pending_review' : 'not_required';

    const info = await executor.run(
      `INSERT INTO documents (
        title, type, file_path, storage_bucket, file_size, is_public, visibility,
        department, budget_item_id, requirement_label,
        income_record_id, expenditure_record_id, revision_id,
        attachment_category, original_filename, mime_type,
        redaction_status, redaction_boxes,
        is_archived, uploaded_by
      )
      VALUES ($1, $2, $3, $4, $5, FALSE, 'internal', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, FALSE, $17)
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
        redactionStatus,
        JSON.stringify(scanResult.boxes || []),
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
