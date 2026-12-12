const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const { db, logAudit } = require('../db/database');
const { scanAndValidateUploadedFile, securityBlockedProcessError } = require('./fileScanner');
const { uploadPrivateObject, DEFAULT_BUCKET } = require('./storage');
const { generateRedactedCopy, verifyRedactedOutput } = require('./redaction');
const { buildDocumentPreviewPayload } = require('./documentPreview');

/**
 * Builds the initial verified servant copy (zero manual boxes) for a freshly
 * stored original and uploads it privately. Throws on failure (fail closed).
 */
async function buildInitialServantCopy(buffer, origName, title, folder, bucket) {
  const baseName = path.basename(origName, path.extname(origName)) || 'document';
  const redacted = await generateRedactedCopy({ buffer, filePath: origName, boxes: [], title });
  await verifyRedactedOutput({ boxes: [], redactedBuffer: redacted.buffer, redactedExt: redacted.ext });
  const redactedKey = generatePrivateObjectKey(folder, `${baseName}${redacted.ext}`);
  await uploadPrivateObject({
    buffer: redacted.buffer, objectPath: redactedKey,
    contentType: redacted.mimeType, bucket
  });
  return { buffer: redacted.buffer, ext: redacted.ext, mimeType: redacted.mimeType, key: redactedKey };
}
const { SAFE_DOCUMENT_COLUMNS, sanitizeDocumentsForClient } = require('./documentSerializer');

const ARCHIVE_EXTS = new Set(['.zip', '.rar', '.7z']);
const SUPPORTING_ALLOWED_EXTS = new Set([
  '.pdf', '.doc', '.docx', '.txt', '.rtf', '.odt',
  '.xls', '.xlsx', '.csv', '.ods',
  '.ppt', '.pptx', '.odp',
  '.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg',
  '.json', '.xml'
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
    if (ARCHIVE_EXTS.has(ext)) {
      return cb(new Error('Archive uploads (ZIP/RAR/7Z) are not accepted because archive contents cannot be safely inspected and redacted. Upload the documents individually.'));
    }
    if (!SUPPORTING_ALLOWED_EXTS.has(ext)) {
      return cb(new Error('Invalid supporting document type. Allowed formats: PDF, Office/OpenDocument, TXT, RTF, CSV, images (JPG/PNG/GIF/WEBP/SVG), JSON, and XML.'));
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
    if (scan.blocked) {
      // STRICT ORIGINAL-CONTENT RULE: active content is never sanitized into
      // a served copy. The exact upload is preserved privately as a
      // quarantined, blocked document (see saveTransactionAttachments) and
      // preview/download stay blocked with a security warning. Other files
      // in the batch are NOT silently dropped — the caller stores every
      // file, marking only the unsafe ones blocked.
      file.securityBlocked = true;
      file.securityActions = scan.sanitizedActions || [];
      file.buffer = scan.originalBuffer;
      file.originalBuffer = scan.originalBuffer;
      file.size = scan.originalBuffer.length;
      continue;
    }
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
      file.originalBuffer = scan.originalBuffer || scan.buffer;
      file.size = scan.buffer.length;
    }
  }
  return { ok: true };
}

/** Maps process_status to the user-facing stage label. */
function processingStageLabel(status) {
  switch (String(status || '').toLowerCase()) {
    case 'pending': return 'Uploaded';
    case 'processing': return 'Processing';
    case 'redacting': return 'Redacting';
    case 'verifying': return 'Verifying';
    case 'completed': return 'Ready';
    case 'failed': return 'Failed';
    default: return 'Processing';
  }
}

/**
 * Stores the original privately and registers it as a completed manual-redaction
 * row with ZERO boxes. The redacted copy is generated immediately at insert time
 * (see routes/documents.js upload handlers) — this helper only stores the
 * original and returns the initial metadata. Nothing is guessed or burned here.
 */
async function storeOriginalAndRegisterProcessing({
  buffer,
  originalFilename,
  mimeType,
  bucket = DEFAULT_BUCKET
}) {
  const cleanOrig = path.basename(originalFilename || 'document');
  const ext = path.extname(cleanOrig).toLowerCase();
  if (ARCHIVE_EXTS.has(ext)) {
    const err = new Error('Archive uploads cannot be safely inspected and redacted.');
    err.statusCode = 400;
    throw err;
  }
  const originalKey = generatePrivateObjectKey('private-originals', cleanOrig);
  // `buffer` here is the exact as-uploaded bytes for the immutable original
  // (callers pass the pre-sanitization upload; see scanAndValidateUploadedFile).
  await uploadPrivateObject({ buffer, objectPath: originalKey, contentType: mimeType, bucket });
  return {
    // 'completed' = the servable (redacted) copy exists and is verified. Fresh
    // uploads insert with zero boxes, so completion is immediate and truthful.
    redactionStatus: 'completed',
    processStatus: 'completed',
    redactionBoxes: [],
    originalFilePath: originalKey,
    filePath: originalKey,
    redactedFilePath: null,
    mimeType,
    fileSize: buffer.length
  };
}

/**
 * Stores the original privately and creates a verified servant copy with ZERO
 * boxes (manual redaction: nothing is guessed or burned at upload time).
 * Used for Resident Valid IDs, where no editor workflow exists — the creator
 * can still edit boxes later via the documents editor if the file is also
 * registered as a document. Fails closed (status 'failed') when generation or
 * verification fails so no unverified copy is ever served.
 */
async function processAndStoreRedactedDocument({
  buffer,
  originalBuffer = null,
  securityBlocked = false,
  securityActions = [],
  originalFilename,
  mimeType,
  folderPrefix = 'library',
  title = 'Document',
  bucket = DEFAULT_BUCKET
}) {
  const cleanOrig = path.basename(originalFilename || 'document');
  const ext = path.extname(cleanOrig).toLowerCase();
  if (ARCHIVE_EXTS.has(ext)) {
    const err = new Error('Archive uploads cannot be safely inspected and redacted.');
    err.statusCode = 400;
    throw err;
  }
  const originalKey = generatePrivateObjectKey('private-originals', cleanOrig);
  // Immutable original = exact as-uploaded bytes (`originalBuffer` when the
  // caller scanned/sanitized a served-copy source; falls back to `buffer`).
  const storedOriginalBuffer = originalBuffer || buffer;

  await uploadPrivateObject({
    buffer: storedOriginalBuffer,
    objectPath: originalKey,
    contentType: mimeType,
    bucket
  });

  // STRICT ORIGINAL-CONTENT RULE: quarantined upload (active content). The
  // exact original above is the ONLY stored object — no served copy is
  // generated from it, sanitized or otherwise.
  if (securityBlocked) {
    return {
      redactionStatus: 'failed',
      redactionBoxes: [],
      originalFilePath: originalKey,
      filePath: originalKey,
      redactedFilePath: null,
      mimeType,
      fileSize: storedOriginalBuffer.length,
      securityBlocked: true,
      processError: securityBlockedProcessError(securityActions)
    };
  }

  try {
    // MANUAL REDACTION: zero boxes at upload. The servant copy mirrors the
    // original format with metadata stripped; users burn boxes via the editor.
    const baseName = path.basename(cleanOrig, path.extname(cleanOrig)) || 'document';
    const redacted = await generateRedactedCopy({
      buffer,
      filePath: cleanOrig,
      boxes: [],
      title
    });
    await verifyRedactedOutput({
      boxes: [],
      redactedBuffer: redacted.buffer,
      redactedExt: redacted.ext
    });
    const redactedKey = generatePrivateObjectKey(folderPrefix, `${baseName}${redacted.ext}`);

    await uploadPrivateObject({
      buffer: redacted.buffer,
      objectPath: redactedKey,
      contentType: redacted.mimeType,
      bucket
    });

    return {
      redactionStatus: 'completed',
      redactionBoxes: [],
      originalFilePath: originalKey,
      filePath: redactedKey,
      redactedFilePath: redactedKey,
      mimeType: redacted.mimeType,
      fileSize: redacted.buffer.length
    };
  } catch (err) {
    console.error('Initial servant-copy generation failed for upload:', err.message);
    // Fail closed: status 'failed' blocks preview/download (423). file_path must stay
    // non-null (schema), but redactedFilePath stays null so no unverified copy is served.
    return {
      redactionStatus: 'failed',
      redactionBoxes: [],
      originalFilePath: originalKey,
      filePath: originalKey,
      redactedFilePath: null,
      mimeType,
      fileSize: storedOriginalBuffer.length
    };
  }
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
    const title = requirementLabel
      ? `${attachmentCategory || cleanOrig}`
      : cleanOrig;

    // STRICT ORIGINAL-CONTENT RULE: a quarantined file (active content) is
    // stored ONLY as its exact original — no served copy is generated,
    // sanitized or otherwise — and the row is marked blocked with the
    // security warning so every preview/download path stays blocked.
    if (file.securityBlocked) {
      const stored = await storeOriginalAndRegisterProcessing({
        buffer: file.originalBuffer || file.buffer,
        originalFilename: cleanOrig,
        mimeType: mime,
        bucket: DEFAULT_BUCKET
      });
      const info = await executor.run(
        `INSERT INTO documents (
          title, type, file_path, storage_bucket, file_size, is_public, visibility,
          department, budget_item_id, requirement_label,
          income_record_id, expenditure_record_id, revision_id,
          attachment_category, original_filename, mime_type,
          redaction_status, redaction_boxes, original_file_path,
          redacted_file_path, redacted_mime_type, redacted_file_size, redacted_at, redacted_by,
          process_status, process_error, process_updated_at,
          is_archived, uploaded_by
        )
        VALUES ($1, $2, $3, $4, $5, FALSE, 'internal', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, CURRENT_TIMESTAMP, FALSE, $25)
        RETURNING *`,
        [
          title,
          type,
          stored.originalFilePath,
          DEFAULT_BUCKET,
          stored.fileSize,
          department,
          budgetItemId,
          requirementLabel,
          incomeRecordId,
          expenditureRecordId,
          revisionId,
          attachmentCategory || 'Supporting Document',
          cleanOrig,
          mime,
          'failed',
          JSON.stringify([]),
          stored.originalFilePath,
          null,
          null,
          null,
          null,
          null,
          'failed',
          securityBlockedProcessError(file.securityActions || []),
          userId
        ]
      );
      created.push(info.rows[0]);
      continue;
    }

    // SPEED: storing the original and generating the zero-box servant copy are
    // independent — run concurrently (image re-encode dominates serial time).
    const [stored, servant] = await Promise.all([
      storeOriginalAndRegisterProcessing({
        buffer: file.originalBuffer || file.buffer,
        originalFilename: cleanOrig,
        mimeType: mime,
        bucket: DEFAULT_BUCKET
      }),
      buildInitialServantCopy(file.buffer, cleanOrig, title, 'attachments', DEFAULT_BUCKET)
    ]);

    const info = await executor.run(
      `INSERT INTO documents (
        title, type, file_path, storage_bucket, file_size, is_public, visibility,
        department, budget_item_id, requirement_label,
        income_record_id, expenditure_record_id, revision_id,
        attachment_category, original_filename, mime_type,
        redaction_status, redaction_boxes, original_file_path,
        redacted_file_path, redacted_mime_type, redacted_file_size, redacted_at, redacted_by,
        process_status, process_updated_at,
        is_archived, uploaded_by
      )
      VALUES ($1, $2, $3, $4, $5, FALSE, 'internal', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, CURRENT_TIMESTAMP, $21, $22, CURRENT_TIMESTAMP, FALSE, $23)
      RETURNING *`,
      [
        title,
        type,
        servant.key,
        DEFAULT_BUCKET,
        servant.buffer.length,
        department,
        budgetItemId,
        requirementLabel,
        incomeRecordId,
        expenditureRecordId,
        revisionId,
        attachmentCategory || 'Supporting Document',
        cleanOrig,
        servant.mimeType,
        'completed',
        JSON.stringify([]),
        stored.originalFilePath,
        servant.key,
        servant.mimeType,
        servant.buffer.length,
        userId,
        'completed',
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
  const rows = sanitizeDocumentsForClient(await db.all(
    `SELECT ${SAFE_DOCUMENT_COLUMNS}, u.full_name AS uploaded_by_name
     FROM documents d
     LEFT JOIN users u ON d.uploaded_by = u.id
     WHERE d.${fkColumn} = ANY($1::int[]) ${archivedClause}
     ORDER BY d.is_archived ASC, d.created_at DESC, d.id DESC`,
    [uniqueIds]
  ));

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
  processAndStoreRedactedDocument,
  buildInitialServantCopy,
  storeOriginalAndRegisterProcessing,
  processingStageLabel,
  saveTransactionAttachments,
  loadAttachmentsMap
};
