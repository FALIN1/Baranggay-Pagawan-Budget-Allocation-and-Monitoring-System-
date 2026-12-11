const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const yazl = require('yazl');
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { parseChecklist, syncBudgetItemDocumentStatus } = require('../utils/projectDocuments');
const { ROLES, getCreatorIdSet, redactCreatorMetadata } = require('../config/security');
const { hasPermission, requirePermission } = require('../config/permissions');
const { DISALLOWED_EXTS, scanAndValidateUploadedFile } = require('../utils/fileScanner');
const {
  supportingUpload,
  SUPPORTING_ALLOWED_EXTS,
  scanFilesOrReject,
  processAndStoreRedactedDocument,
  saveTransactionAttachments,
  generatePrivateObjectKey,
  inferMimeType
} = require('../utils/attachments');
const {
  uploadPrivateObject,
  downloadPrivateObjectBuffer,
  deletePrivateObject,
  DEFAULT_BUCKET
} = require('../utils/storage');
const { buildDocumentPreviewPayload } = require('../utils/documentPreview');
const {
  normalizeBox,
  detectSensitiveData,
  applyTextRedactions,
  generateRedactedCopy
} = require('../utils/redaction');

const DOC_LIBRARY_ALLOWED_EXTS = SUPPORTING_ALLOWED_EXTS;
const STAFF_ROLES = [ROLES.CREATOR, ROLES.CAPTAIN, ROLES.TREASURER, ROLES.SECRETARY];

const MAX_LIBRARY_FILE_BYTES = Math.max(1, Number(process.env.MAX_LIBRARY_FILE_MB || 50)) * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_LIBRARY_FILE_BYTES },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!DISALLOWED_EXTS.has(ext) && DOC_LIBRARY_ALLOWED_EXTS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Disallowed file type. Supported formats: PDF, Office/OpenDocument, TXT, RTF, CSV, images (JPG/PNG/GIF/WEBP/SVG), ZIP/RAR/7Z, JSON, and XML.'));
    }
  }
});

// GET /api/documents
router.get('/', authenticateToken, async (req, res) => {
  const {
    department,
    type,
    search,
    budget_item_id,
    income_record_id,
    expenditure_record_id,
    revision_id,
    include_archived
  } = req.query;
  const isResident = req.user.role === ROLES.RESIDENT;

  if (isResident && (budget_item_id || income_record_id || expenditure_record_id || revision_id)) {
    return res.status(403).json({ message: 'Forbidden. Residents cannot access internal supporting attachments.' });
  }

  try {
    let query = `
      SELECT d.*, u.full_name AS uploaded_by_name,
             b.title AS budget_item_title, b.aip_year AS budget_item_year
      FROM documents d
      LEFT JOIN users u ON d.uploaded_by = u.id
      LEFT JOIN budget_items b ON d.budget_item_id = b.id
      WHERE 1=1
    `;
    const params = [];

    if (String(include_archived) !== '1' && String(include_archived) !== 'true') {
      query += ' AND COALESCE(d.is_archived, FALSE) = FALSE';
    }

    if (isResident) {
      query += " AND d.is_public = TRUE AND COALESCE(d.visibility, 'internal') = 'public'";
    }

    if (department) {
      params.push(department);
      query += ` AND d.department = $${params.length}`;
    }

    if (type) {
      params.push(type);
      query += ` AND d.type = $${params.length}`;
    }

    if (budget_item_id) {
      params.push(parseInt(budget_item_id, 10));
      query += ` AND d.budget_item_id = $${params.length}`;
    } else if (income_record_id) {
      params.push(parseInt(income_record_id, 10));
      query += ` AND d.income_record_id = $${params.length}`;
    } else if (expenditure_record_id) {
      params.push(parseInt(expenditure_record_id, 10));
      query += ` AND d.expenditure_record_id = $${params.length}`;
    } else if (revision_id) {
      params.push(parseInt(revision_id, 10));
      query += ` AND d.revision_id = $${params.length}`;
    } else {
      query += ' AND d.budget_item_id IS NULL AND d.income_record_id IS NULL AND d.expenditure_record_id IS NULL AND d.revision_id IS NULL';
    }

    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      query += ` AND (d.title ILIKE ${p} OR COALESCE(b.title, '') ILIKE ${p})`;
    }

    query += ' ORDER BY COALESCE(d.is_archived, FALSE) ASC, d.created_at DESC, d.id DESC';
    const docs = await db.all(query, params);
    const creatorIds = await getCreatorIdSet(db);
    res.json(docs.map(doc => redactCreatorMetadata(doc, creatorIds, req.user.role)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving documents.' });
  }
});

// POST /api/documents/attachments - upload multiple private supporting files to Supabase private storage
router.post(
  '/attachments',
  authenticateToken,
  roleCheck(STAFF_ROLES),
  supportingUpload.array('files', 10),
  async (req, res) => {
    const files = req.files || [];
    const {
      income_record_id,
      expenditure_record_id,
      revision_id,
      budget_item_id,
      requirement_label,
      attachment_category,
      department
    } = req.body;

    const incomeId = income_record_id ? parseInt(income_record_id, 10) : null;
    const expId = expenditure_record_id ? parseInt(expenditure_record_id, 10) : null;
    const revId = revision_id ? parseInt(revision_id, 10) : null;
    const budgetId = budget_item_id ? parseInt(budget_item_id, 10) : null;

    if (files.length === 0) {
      return res.status(400).json({ message: 'Please select at least one PDF, JPG, JPEG, or PNG file.' });
    }

    const scanCheck = await scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Upload rejected by security scan: ${scanCheck.reason}` });
    }

    if (!incomeId && !expId && !revId && !budgetId) {
      return res.status(400).json({ message: 'Target transaction, revision, or project ID is required.' });
    }

    if ((incomeId || expId) && !hasPermission(req.user.role, 'DOCUMENTS_FINANCIAL_ATTACH')) {
      return res.status(403).json({ message: 'Only the Creator or Barangay Treasurer can attach financial transaction documents.' });
    }

    try {
      let resolvedDept = department || 'General Administration';
      let docType = 'Financial Attachment';

      if (incomeId) {
        const rec = await db.get('SELECT id, department FROM income_records WHERE id = $1', [incomeId]);
        if (!rec) return res.status(404).json({ message: 'Income record not found.' });
        resolvedDept = rec.department || resolvedDept;
        docType = 'Income Supporting Document';
      } else if (expId) {
        const rec = await db.get('SELECT id, department FROM expenditure_records WHERE id = $1', [expId]);
        if (!rec) return res.status(404).json({ message: 'Expenditure record not found.' });
        resolvedDept = rec.department || resolvedDept;
        docType = 'Expenditure Supporting Document';
      } else if (revId) {
        const rec = await db.get(
          'SELECT r.id, b.department FROM aip_budget_revisions r LEFT JOIN budget_items b ON r.budget_item_id = b.id WHERE r.id = $1',
          [revId]
        );
        if (!rec) return res.status(404).json({ message: 'Budget revision request not found.' });
        resolvedDept = rec.department || resolvedDept;
        docType = 'AIP Revision Supporting Document';
      } else if (budgetId) {
        const rec = await db.get('SELECT id, department FROM budget_items WHERE id = $1', [budgetId]);
        if (!rec) return res.status(404).json({ message: 'AIP project not found.' });
        resolvedDept = rec.department || resolvedDept;
        docType = 'AIP Project Document';
      }

      const saved = await saveTransactionAttachments(files, {
        userId: req.user.id,
        department: resolvedDept,
        type: docType,
        attachmentCategory: attachment_category || 'Supporting Document',
        incomeRecordId: incomeId,
        expenditureRecordId: expId,
        revisionId: revId,
        budgetItemId: budgetId,
        requirementLabel: requirement_label ? String(requirement_label).trim() : null
      });

      if (budgetId && requirement_label && String(requirement_label).trim()) {
        const proj = await db.get('SELECT required_documents FROM budget_items WHERE id = $1', [budgetId]);
        if (proj) {
          const reqLabelLower = String(requirement_label).trim().toLowerCase();
          const checklist = parseChecklist(proj.required_documents, false).map(c =>
            c.label.toLowerCase() === reqLabelLower ? { ...c, checked: true } : c
          );
          await db.run('UPDATE budget_items SET required_documents = $1 WHERE id = $2', [JSON.stringify(checklist), budgetId]);
        }
        await syncBudgetItemDocumentStatus(budgetId);
      }

      await logAudit(
        req.user.id,
        'ATTACHMENT_UPLOAD',
        'documents',
        saved[0]?.id || null,
        `Uploaded ${saved.length} private attachment(s) (${docType})`,
        req.ip
      );

      res.status(201).json({
        message: `Uploaded ${saved.length} supporting document(s).`,
        attachments: saved
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: 'Error saving supporting attachments.' });
    }
  }
);

// POST /api/documents/:id/replace - replace supporting attachment while preserving history
router.post(
  '/:id/replace',
  authenticateToken,
  roleCheck(STAFF_ROLES),
  supportingUpload.single('file'),
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({ message: 'Replacement PDF, JPG, JPEG, or PNG file is required.' });
    }
    const scanCheck = await scanFilesOrReject([req.file], { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Replacement rejected by security scan: ${scanCheck.reason}` });
    }
    try {
      const oldDoc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
      if (!oldDoc) return res.status(404).json({ message: 'Document not found.' });

      if ((oldDoc.income_record_id || oldDoc.expenditure_record_id) && !hasPermission(req.user.role, 'DOCUMENTS_FINANCIAL_ATTACH')) {
        return res.status(403).json({ message: 'Only the Creator or Barangay Treasurer can replace financial attachments.' });
      }

      const createdList = await saveTransactionAttachments([req.file], {
        userId: req.user.id,
        department: oldDoc.department || 'General Administration',
        type: oldDoc.type || 'Supporting Document',
        attachmentCategory: req.body?.attachment_category || oldDoc.attachment_category || 'Supporting Document',
        incomeRecordId: oldDoc.income_record_id,
        expenditureRecordId: oldDoc.expenditure_record_id,
        revisionId: oldDoc.revision_id,
        budgetItemId: oldDoc.budget_item_id,
        requirementLabel: oldDoc.requirement_label
      });
      const newDoc = createdList[0];

      await db.run(
        'UPDATE documents SET is_archived = TRUE, replaced_by_id = $1 WHERE id = $2',
        [newDoc.id, oldDoc.id]
      );

      if (oldDoc.budget_item_id) {
        await syncBudgetItemDocumentStatus(oldDoc.budget_item_id);
      }

      await logAudit(
        req.user.id,
        'DOCUMENT_REPLACE',
        'documents',
        oldDoc.id,
        `Replaced document #${oldDoc.id} ("${oldDoc.title}") with #${newDoc.id}`,
        req.ip
      );

      res.status(201).json({
        message: 'Document replaced cleanly. Previous version preserved in history.',
        document: newDoc
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: 'Error replacing supporting document.' });
    }
  }
);

// POST /api/documents - upload document to Supabase private storage
router.post('/', authenticateToken, roleCheck(STAFF_ROLES), upload.single('file'), async (req, res) => {
  const { title, type, department, is_public, budget_item_id, requirement_label } = req.body;
  const parsedBudgetItemId = budget_item_id ? parseInt(budget_item_id, 10) : null;

  if (req.user.role === ROLES.TREASURER && !parsedBudgetItemId) {
    return res.status(403).json({ message: 'Barangay Treasurer can only upload supporting documents attached to an AIP project.' });
  }
  if (!title || !type || !department) {
    return res.status(400).json({ message: 'Title, document type, and department are required.' });
  }
  if (!req.file) {
    return res.status(400).json({ message: 'A document file is required for upload.' });
  }

  const scan = scanAndValidateUploadedFile(req.file, { allowedExts: DOC_LIBRARY_ALLOWED_EXTS });
  if (!scan.safe) {
    await logAudit(req.user.id, 'SECURITY_FILE_REJECTED', 'documents', null, `Blocked document "${path.basename(req.file.originalname || 'unknown')}": ${scan.reason}`, req.ip);
    return res.status(400).json({ message: `Document rejected by security scan: ${scan.reason}` });
  }

  try {
    if (parsedBudgetItemId) {
      const project = await db.get('SELECT id FROM budget_items WHERE id = $1', [parsedBudgetItemId]);
      if (!project) return res.status(404).json({ message: 'Linked AIP project not found.' });
    }

    const isPublicVal = !parsedBudgetItemId && (is_public === 'true' || is_public === '1');
    const visibilityVal = isPublicVal ? 'public' : 'internal';
    const cleanOrig = path.basename(req.file.originalname || 'document');
    const inferredMime = inferMimeType(cleanOrig, req.file.mimetype);
    const finalBuffer = scan.buffer || req.file.buffer;

    const stored = await processAndStoreRedactedDocument({
      buffer: finalBuffer,
      originalFilename: cleanOrig,
      mimeType: inferredMime,
      folderPrefix: 'library',
      title,
      bucket: DEFAULT_BUCKET
    });

    const result = await db.run(
      `INSERT INTO documents (
        title, type, file_path, storage_bucket, file_size, is_public, visibility,
        department, budget_item_id, requirement_label, original_filename, mime_type,
        redaction_status, redaction_boxes, original_file_path,
        redacted_file_path, redacted_mime_type, redacted_file_size, redacted_at, redacted_by,
        is_archived, uploaded_by
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, CURRENT_TIMESTAMP, $19, FALSE, $20)
      RETURNING id`,
      [
        title,
        type,
        stored.filePath,
        DEFAULT_BUCKET,
        stored.fileSize,
        isPublicVal,
        visibilityVal,
        department,
        parsedBudgetItemId,
        requirement_label ? String(requirement_label).trim() : null,
        cleanOrig,
        stored.mimeType,
        stored.redactionStatus,
        JSON.stringify(stored.redactionBoxes || []),
        stored.originalFilePath,
        stored.redactedFilePath,
        stored.redactedFilePath ? stored.mimeType : null,
        stored.redactedFilePath ? stored.fileSize : null,
        req.user.id,
        req.user.id
      ]
    );

    const newDocId = result.id;

    let projectSummary = null;
    if (parsedBudgetItemId) {
      if (requirement_label && String(requirement_label).trim()) {
        const proj = await db.get('SELECT required_documents FROM budget_items WHERE id = $1', [parsedBudgetItemId]);
        if (proj) {
          const reqLabelLower = String(requirement_label).trim().toLowerCase();
          const checklist = parseChecklist(proj.required_documents, false).map(c =>
            c.label.toLowerCase() === reqLabelLower ? { ...c, checked: true } : c
          );
          await db.run('UPDATE budget_items SET required_documents = $1 WHERE id = $2', [JSON.stringify(checklist), parsedBudgetItemId]);
        }
      }
      projectSummary = await syncBudgetItemDocumentStatus(parsedBudgetItemId);
    }

    await logAudit(req.user.id, 'DOCUMENT_UPLOAD', 'documents', newDocId, `Uploaded document: ${title} (${type})${parsedBudgetItemId ? ` for project #${parsedBudgetItemId}` : ''}`, req.ip);

    res.status(201).json({
      message: projectSummary && projectSummary.status === 'planned' && projectSummary.documents_complete
        ? 'Document uploaded! All supporting documents are now complete and project status updated to "Not Yet Started".'
        : 'Document uploaded successfully.',
      id: newDocId,
      projectSummary
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error saving document details.' });
  }
});

// PUT /api/documents/:id/publish
router.put('/:id/publish', authenticateToken, roleCheck([ROLES.CREATOR, ROLES.CAPTAIN, ROLES.SECRETARY]), async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (doc.budget_item_id || doc.income_record_id || doc.expenditure_record_id || doc.revision_id) {
      return res.status(400).json({ message: 'Internal supporting attachments cannot be published to the public Document Library.' });
    }

    const newPublicState = !Boolean(doc.is_public);
    const newVisibility = newPublicState ? 'public' : 'internal';
    await db.run('UPDATE documents SET is_public = $1, visibility = $2 WHERE id = $3', [newPublicState, newVisibility, req.params.id]);

    const actionText = newPublicState ? 'Published' : 'Unpublished';
    await logAudit(req.user.id, `DOCUMENT_${actionText.toUpperCase()}`, 'documents', req.params.id, `${actionText} document: ${doc.title}`, req.ip);

    res.json({ message: `Document has been ${actionText.toLowerCase()} successfully.`, is_public: newPublicState });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error publishing document.' });
  }
});

function authorizeDocAccess(doc, user) {
  const isInternalAttachment = Boolean(
    doc.budget_item_id || doc.income_record_id || doc.expenditure_record_id || doc.revision_id
  );
  const isPublic = doc.is_public === true || doc.is_public === 1 || String(doc.is_public).toLowerCase() === 'true';
  const visOk = !doc.visibility || String(doc.visibility).toLowerCase() === 'public';
  const isArchived = doc.is_archived === true || doc.is_archived === 1;

  if (user.role === ROLES.CREATOR || user.role === ROLES.CAPTAIN) {
    return true;
  }

  if (user.role === ROLES.TREASURER) {
    // Treasurer: public docs, project/financial/revision attachments, or own uploads
    return isPublic || isInternalAttachment || Number(doc.uploaded_by) === Number(user.id);
  }

  if (user.role === ROLES.SECRETARY) {
    // Secretary: public docs, administrative/library/AIP project docs, or own uploads;
    // confidential income/expenditure transaction attachments remain restricted to Creator/Treasurer/Captain
    const isFinanceTxnAttachment = Boolean(doc.income_record_id || doc.expenditure_record_id);
    if (isFinanceTxnAttachment && !isPublic && Number(doc.uploaded_by) !== Number(user.id)) {
      return false;
    }
    return true;
  }

  // Resident: strictly public, non-archived, non-internal documents
  if (isInternalAttachment || !isPublic || !visOk || isArchived) {
    return false;
  }
  return true;
}

function buildSafeDownloadFilename(doc) {
  const ext = path.extname(doc.file_path || '');
  const cleanTitle = (doc.original_filename || doc.title || 'document').replace(/[/\\?%*:|"<>]/g, '_').trim() || 'document';
  if (ext && !cleanTitle.toLowerCase().endsWith(ext.toLowerCase())) {
    return `${cleanTitle}${ext}`;
  }
  return cleanTitle;
}

function setContentDispositionHeader(res, dispositionType, filename) {
  const asciiFallback = String(filename)
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\]/g, '_');
  const utf8Encoded = encodeURIComponent(String(filename))
    .replace(/['()]/g, escape)
    .replace(/\*/g, '%2A');
  res.setHeader(
    'Content-Disposition',
    `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`
  );
}

function parseRedactionBoxes(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '[]') : (Array.isArray(raw) ? raw : []);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function regenerateRedactedFromOriginal(doc, boxes, actorUserId) {
  const sourcePath = doc.original_file_path || doc.file_path;
  const originalBuf = await downloadPrivateObjectBuffer(sourcePath, doc.storage_bucket || DEFAULT_BUCKET);
  const origName = doc.original_filename || path.basename(sourcePath);

  // Preserve original privately if this was a pre-v4 legacy record
  let originalKey = doc.original_file_path;
  if (!originalKey) {
    originalKey = generatePrivateObjectKey('private-originals', origName);
    await uploadPrivateObject({
      buffer: originalBuf,
      objectPath: originalKey,
      contentType: inferMimeType(origName, doc.mime_type),
      bucket: doc.storage_bucket || DEFAULT_BUCKET
    });
  }

  const normalized = (Array.isArray(boxes) ? boxes : []).slice(0, 100).map((b, i) => normalizeBox(b, i));
  const redacted = await generateRedactedCopy({
    buffer: originalBuf,
    filePath: origName,
    boxes: normalized,
    title: doc.title
  });
  const baseName = path.basename(origName, path.extname(origName)) || 'document';
  const redactedKey = generatePrivateObjectKey(
    doc.budget_item_id || doc.income_record_id || doc.expenditure_record_id || doc.revision_id ? 'attachments' : 'library',
    `${baseName}${redacted.ext}`
  );

  await uploadPrivateObject({
    buffer: redacted.buffer,
    objectPath: redactedKey,
    contentType: redacted.mimeType,
    bucket: doc.storage_bucket || DEFAULT_BUCKET
  });

  await db.run(
    `UPDATE documents
     SET file_path = $1,
         mime_type = $2,
         file_size = $3,
         original_file_path = $4,
         redacted_file_path = $1,
         redacted_mime_type = $2,
         redacted_file_size = $3,
         redaction_boxes = $5,
         redaction_status = 'completed',
         redacted_at = CURRENT_TIMESTAMP,
         redacted_by = $6
     WHERE id = $7`,
    [redactedKey, redacted.mimeType, redacted.buffer.length, originalKey, JSON.stringify(normalized), actorUserId || null, doc.id]
  );

  return {
    ...doc,
    file_path: redactedKey,
    mime_type: redacted.mimeType,
    file_size: redacted.buffer.length,
    original_file_path: originalKey,
    redacted_file_path: redactedKey,
    redacted_mime_type: redacted.mimeType,
    redacted_file_size: redacted.buffer.length,
    redaction_boxes: JSON.stringify(normalized),
    redaction_status: 'completed'
  };
}

/**
 * Enforces that EVERY preview and download across ALL 5 roles serves ONLY the permanently
 * redacted copy, automatically processing legacy pre-v4 records and never falling back to original.
 */
async function resolveRedactedOnlyTarget(doc, actorUserId = null) {
  const status = String(doc.redaction_status || 'none').toLowerCase();
  if (status === 'failed' || status === 'processing') {
    const err = new Error('Document is processing or failed automatic redaction. Unredacted original cannot be accessed.');
    err.statusCode = 423;
    throw err;
  }

  let current = doc;
  if (!current.redacted_file_path || !['completed', 'approved'].includes(status)) {
    try {
      const sourcePath = current.original_file_path || current.file_path;
      const buf = await downloadPrivateObjectBuffer(sourcePath, current.storage_bucket || DEFAULT_BUCKET);
      const scan = await detectSensitiveData(buf, current.original_filename || sourcePath);
      current = await regenerateRedactedFromOriginal(current, scan.boxes, actorUserId);
    } catch (err) {
      await db.run("UPDATE documents SET redaction_status = 'failed' WHERE id = $1", [current.id]).catch(() => {});
      const blockErr = new Error(
        err.statusCode === 404
          ? 'Redacted document file is unavailable in storage.'
          : 'Document failed automatic redaction processing. Unredacted original cannot be served.'
      );
      blockErr.statusCode = err.statusCode === 404 ? 404 : 423;
      throw blockErr;
    }
  }

  if (!current.redacted_file_path) {
    const err = new Error('Redacted copy is unavailable. Unredacted original cannot be served.');
    err.statusCode = 423;
    throw err;
  }

  return {
    doc: current,
    objectPath: current.redacted_file_path,
    mimeType: current.redacted_mime_type || inferMimeType(current.redacted_file_path),
    variant: 'redacted'
  };
}

// GET /api/documents/:id/preview-data - redacted-only structured preview & redaction metadata
router.get('/:id/preview-data', authenticateToken, async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (!authorizeDocAccess(doc, req.user)) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'documents', doc.id, `Blocked unauthorized preview of "${doc.title}"`, req.ip);
      return res.status(403).json({ message: 'Access denied. You are not authorized to preview this document.' });
    }

    const isResident = req.user.role === ROLES.RESIDENT;
    const target = await resolveRedactedOnlyTarget(doc, req.user.id);
    const buf = await downloadPrivateObjectBuffer(target.objectPath, target.doc.storage_bucket || DEFAULT_BUCKET);
    const boxes = parseRedactionBoxes(target.doc.redaction_boxes);

    const preview = await buildDocumentPreviewPayload(
      buf,
      target.objectPath,
      target.mimeType,
      null
    );

    const canEditRedaction = !isResident && [ROLES.CREATOR, ROLES.CAPTAIN, ROLES.SECRETARY, ROLES.TREASURER].includes(req.user.role);

    await logAudit(req.user.id, 'DOCUMENT_PREVIEW', 'documents', doc.id, `Opened redacted preview: ${doc.title}`, req.ip);

    res.json({
      id: target.doc.id,
      title: target.doc.title,
      type: target.doc.type,
      file_path: target.objectPath,
      original_filename: target.doc.original_filename || target.doc.title,
      mime_type: target.mimeType,
      file_size: target.doc.redacted_file_size || buf.length,
      is_public: Boolean(target.doc.is_public),
      redaction_status: target.doc.redaction_status || 'completed',
      redaction_boxes: isResident ? [] : boxes,
      has_redacted_copy: true,
      can_view_original: false,
      can_edit_redaction: canEditRedaction,
      variant: 'redacted',
      preview
    });
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({ message: err.message || 'Error loading document preview.' });
  }
});

// PUT /api/documents/:id/redactions - save edited boxes and immediately regenerate permanently redacted copy
router.put('/:id/redactions', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (!authorizeDocAccess(doc, req.user)) {
      return res.status(403).json({ message: 'Access denied.' });
    }
    const rawBoxes = Array.isArray(req.body?.boxes) ? req.body.boxes : [];
    const updated = await regenerateRedactedFromOriginal(doc, rawBoxes, req.user.id);
    const normalized = parseRedactionBoxes(updated.redaction_boxes);
    await logAudit(req.user.id, 'DOCUMENT_REDACTION_EDIT', 'documents', doc.id, `Updated ${normalized.length} redaction box(es) and regenerated redacted copy for "${doc.title}"`, req.ip);

    res.json({
      message: 'Redaction corrections applied permanently to the default document copy.',
      redaction_status: updated.redaction_status,
      redaction_boxes: normalized,
      has_redacted_copy: true
    });
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({ message: err.message || 'Error updating redactions.' });
  }
});

// POST /api/documents/:id/redactions/rescan - re-run automatic OCR/PII detection & regenerate redacted copy
router.post('/:id/redactions/rescan', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (!authorizeDocAccess(doc, req.user)) {
      return res.status(403).json({ message: 'Access denied.' });
    }
    const sourcePath = doc.original_file_path || doc.file_path;
    const buf = await downloadPrivateObjectBuffer(sourcePath, doc.storage_bucket || DEFAULT_BUCKET);
    const scanResult = await detectSensitiveData(buf, doc.original_filename || sourcePath);
    const updated = await regenerateRedactedFromOriginal(doc, scanResult.boxes, req.user.id);
    await logAudit(req.user.id, 'DOCUMENT_REDACTION_SCAN', 'documents', doc.id, `Re-scanned "${doc.title}": ${scanResult.boxes.length} sensitive item(s) redacted`, req.ip);

    res.json({
      message: `Scan complete and permanently applied: ${scanResult.boxes.length} sensitive item(s) detected.`,
      redaction_status: updated.redaction_status,
      redaction_boxes: scanResult.boxes,
      uncertain_count: scanResult.uncertainCount
    });
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({ message: err.message || 'Error scanning document.' });
  }
});

// POST /api/documents/:id/redactions/approve - regenerate permanently redacted copy with submitted boxes
router.post('/:id/redactions/approve', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (!authorizeDocAccess(doc, req.user)) {
      return res.status(403).json({ message: 'Access denied.' });
    }

    const rawBoxes = Array.isArray(req.body?.boxes) ? req.body.boxes : parseRedactionBoxes(doc.redaction_boxes);
    const updated = await regenerateRedactedFromOriginal(doc, rawBoxes, req.user.id);
    const normalized = parseRedactionBoxes(updated.redaction_boxes);

    await logAudit(req.user.id, 'DOCUMENT_REDACTION_APPROVED', 'documents', doc.id, `Regenerated permanent redacted copy for "${doc.title}" (${normalized.length} box(es))`, req.ip);

    res.json({
      message: 'Permanent redacted document copy updated.',
      redaction_status: updated.redaction_status,
      redaction_boxes: normalized,
      redacted_file_path: updated.redacted_file_path,
      has_redacted_copy: true
    });
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({ message: err.message || 'Error generating redacted copy.' });
  }
});

// GET /api/documents/:id/preview
router.get('/:id/preview', authenticateToken, async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (!authorizeDocAccess(doc, req.user)) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'documents', doc.id, `Blocked unauthorized preview of private document "${doc.title}"`, req.ip);
      return res.status(403).json({ message: 'Access denied. Internal supporting documents cannot be viewed by unauthorized users.' });
    }

    const target = await resolveRedactedOnlyTarget(doc, req.user.id);
    const buf = await downloadPrivateObjectBuffer(target.objectPath, target.doc.storage_bucket || DEFAULT_BUCKET);
    await logAudit(req.user.id, 'DOCUMENT_PREVIEW', 'documents', doc.id, `Previewed redacted document: ${doc.title}`, req.ip);

    const previewName = buildSafeDownloadFilename({ ...target.doc, file_path: target.objectPath });
    res.setHeader('Content-Type', target.mimeType);
    res.setHeader('Content-Length', String(buf.length));
    setContentDispositionHeader(res, 'inline', previewName);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buf);
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({ message: err.message || 'Error previewing document.' });
  }
});

// GET /api/documents/:id/download
router.get('/:id/download', authenticateToken, async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });

    if (!authorizeDocAccess(doc, req.user)) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'documents', doc.id, `Blocked unauthorized download of private document "${doc.title}"`, req.ip);
      return res.status(403).json({ message: 'Access denied. Document is not public.' });
    }

    const target = await resolveRedactedOnlyTarget(doc, req.user.id);
    const buf = await downloadPrivateObjectBuffer(target.objectPath, target.doc.storage_bucket || DEFAULT_BUCKET);
    await logAudit(req.user.id, 'DOCUMENT_DOWNLOAD', 'documents', doc.id, `Downloaded redacted document: ${doc.title}`, req.ip);

    const downloadName = buildSafeDownloadFilename({ ...target.doc, file_path: target.objectPath });
    res.setHeader('Content-Type', target.mimeType);
    res.setHeader('Content-Length', String(buf.length));
    setContentDispositionHeader(res, 'attachment', downloadName);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buf);
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({ message: err.message || 'Error downloading document.' });
  }
});

// DELETE /api/documents/:id
router.delete('/:id', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });

    const isLinkedFinance = Boolean(doc.income_record_id || doc.expenditure_record_id || doc.revision_id);
    if (req.user.role === ROLES.TREASURER && !doc.budget_item_id && !isLinkedFinance) {
      return res.status(403).json({ message: 'Barangay Treasurer can only manage supporting documents linked to projects or financial records.' });
    }
    if (req.user.role === ROLES.SECRETARY && (doc.income_record_id || doc.expenditure_record_id)) {
      return res.status(403).json({ message: 'Only Creator, Barangay Captain, or Barangay Treasurer can remove income/expenditure supporting files.' });
    }

    const linkedBudgetItemId = doc.budget_item_id;
    const deletedReqLabel = doc.requirement_label;

    if (isLinkedFinance || linkedBudgetItemId) {
      await db.run('UPDATE documents SET is_archived = TRUE WHERE id = $1', [req.params.id]);

      if (linkedBudgetItemId) {
        if (deletedReqLabel) {
          const remRow = await db.get(
            'SELECT COUNT(*)::int AS count FROM documents WHERE budget_item_id = $1 AND COALESCE(is_archived, FALSE) = FALSE AND LOWER(requirement_label) = LOWER($2)',
            [linkedBudgetItemId, deletedReqLabel]
          );
          if (Number(remRow?.count || 0) === 0) {
            const proj = await db.get('SELECT required_documents FROM budget_items WHERE id = $1', [linkedBudgetItemId]);
            if (proj) {
              const targetLower = deletedReqLabel.trim().toLowerCase();
              const checklist = parseChecklist(proj.required_documents, false).map(c =>
                c.label.toLowerCase() === targetLower ? { ...c, checked: false } : c
              );
              await db.run('UPDATE budget_items SET required_documents = $1 WHERE id = $2', [JSON.stringify(checklist), linkedBudgetItemId]);
            }
          }
        }
        await syncBudgetItemDocumentStatus(linkedBudgetItemId);
      }

      await logAudit(req.user.id, 'DOCUMENT_ARCHIVE', 'documents', req.params.id, `Archived supporting document: ${doc.title}`, req.ip);
      return res.json({ message: 'Supporting document removed from active list (preserved in document history).' });
    }

    await deletePrivateObject(doc.file_path, doc.storage_bucket || DEFAULT_BUCKET);
    await db.run('DELETE FROM documents WHERE id = $1', [req.params.id]);

    await logAudit(req.user.id, 'DOCUMENT_DELETE', 'documents', req.params.id, `Deleted document: ${doc.title}`, req.ip);
    res.json({ message: 'Document deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting document.' });
  }
});

// GET /api/documents/export-zip
router.get('/export-zip', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  try {
    const docs = (await db.all(
      `SELECT * FROM documents
       WHERE budget_item_id IS NULL
         AND income_record_id IS NULL
         AND expenditure_record_id IS NULL
         AND revision_id IS NULL
         AND COALESCE(is_archived, FALSE) = FALSE`
    )).filter((doc) => authorizeDocAccess(doc, req.user));
    if (docs.length === 0) {
      return res.status(400).json({ message: 'No documents to export.' });
    }

    const zipfile = new yazl.ZipFile();
    const usedNames = new Set();
    let addedFiles = 0;

    for (const doc of docs) {
      let buf;
      let targetPath = doc.file_path;
      try {
        const target = await resolveRedactedOnlyTarget(doc, req.user.id);
        targetPath = target.objectPath;
        buf = await downloadPrivateObjectBuffer(target.objectPath, doc.storage_bucket || DEFAULT_BUCKET);
      } catch {
        continue;
      }

      const ext = path.extname(targetPath);
      const baseTitle = String(doc.title || 'document').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'document';
      let entryName = `${baseTitle}${ext}`;
      let counter = 2;
      while (usedNames.has(entryName.toLowerCase())) {
        entryName = `${baseTitle} (${counter})${ext}`;
        counter++;
      }
      usedNames.add(entryName.toLowerCase());
      zipfile.addBuffer(buf, entryName);
      addedFiles++;
    }

    if (addedFiles === 0) {
      return res.status(404).json({ message: 'Document files could not be found in private storage.' });
    }

    res.attachment('barangay-documents-export.zip');
    zipfile.outputStream.on('error', (err) => {
      console.error('Zip stream error:', err);
      if (!res.headersSent) res.status(500).json({ message: 'Error creating zip archive.' });
    });

    zipfile.outputStream.pipe(res);
    zipfile.end();
  } catch (err) {
    console.error(err);
    if (!res.headersSent) res.status(500).json({ message: 'Error creating zip archive.' });
  }
});

module.exports = router;
