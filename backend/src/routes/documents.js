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
const { DISALLOWED_EXTS, scanAndValidateUploadedFile, securityBlockedProcessError, securityBlockedWarning, isSecurityBlockedDoc } = require('../utils/fileScanner');
const {
  supportingUpload,
  SUPPORTING_ALLOWED_EXTS,
  scanFilesOrReject,
  processAndStoreRedactedDocument,
  buildInitialServantCopy,
  storeOriginalAndRegisterProcessing,
  processingStageLabel,
  saveTransactionAttachments,
  generatePrivateObjectKey,
  inferMimeType
} = require('../utils/attachments');
const { processDocumentById, processPendingJobs, retryDocument } = require('../utils/documentProcessor');
const { SAFE_DOCUMENT_COLUMNS, sanitizeDocumentsForClient } = require('../utils/documentSerializer');
const STAFF_PROCESS_ROLES = [ROLES.CREATOR, ROLES.CAPTAIN, ROLES.TREASURER, ROLES.SECRETARY];
const {
  uploadPrivateObject,
  downloadPrivateObjectBuffer,
  deletePrivateObject,
  DEFAULT_BUCKET
} = require('../utils/storage');
const { buildDocumentPreviewPayload, previewRequiresBuffer, renderDocxPreviewPdf, resolveDocxPreviewConverter } = require('../utils/documentPreview');
const {
  normalizeBox,
  generateRedactedCopy,
  verifyRedactedOutput
} = require('../utils/redaction');
const { stampManualBox, verifiedManualBoxes } = require('../utils/manualProvenance');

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
      cb(new Error('Disallowed file type. Supported formats: PDF, Office/OpenDocument, TXT, RTF, CSV, images (JPG/PNG/GIF/WEBP/SVG), JSON, and XML.'));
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
      SELECT ${SAFE_DOCUMENT_COLUMNS}
      FROM documents d
      WHERE 1=1
    `;
    const params = [];

    if (String(include_archived) !== '1' && String(include_archived) !== 'true') {
      query += ' AND (d.is_archived IS NULL OR d.is_archived = FALSE)';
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
      query += ` AND (d.title ILIKE ${p} OR d.budget_item_id IN (SELECT b.id FROM budget_items b WHERE b.title ILIKE ${p}))`;
    }

    query += ' ORDER BY COALESCE(d.is_archived, FALSE) ASC, d.created_at DESC, d.id DESC';
    const docs = await db.all(query, params);
    const uploaderIds = [...new Set(docs.map((d) => Number(d.uploaded_by)).filter((n) => Number.isInteger(n) && n > 0))];
    const budgetIds = [...new Set(docs.map((d) => Number(d.budget_item_id)).filter((n) => Number.isInteger(n) && n > 0))];
    const [uploaderRows, budgetRows, creatorIds] = await Promise.all([
      uploaderIds.length ? db.all('SELECT id, full_name FROM users WHERE id = ANY($1::int[])', [uploaderIds]) : [],
      budgetIds.length ? db.all('SELECT id, title, aip_year FROM budget_items WHERE id = ANY($1::int[])', [budgetIds]) : [],
      getCreatorIdSet(db)
    ]);
    const uploaderMap = new Map(uploaderRows.map((u) => [Number(u.id), u.full_name]));
    const budgetMap = new Map(budgetRows.map((b) => [Number(b.id), b]));
    const hydrated = docs.map((doc) => {
      const b = doc.budget_item_id ? budgetMap.get(Number(doc.budget_item_id)) : null;
      return redactCreatorMetadata({
        ...doc,
        uploaded_by_name: doc.uploaded_by ? (uploaderMap.get(Number(doc.uploaded_by)) || null) : null,
        budget_item_title: b?.title || null,
        budget_item_year: b?.aip_year || null
      }, creatorIds, req.user.role);
    });
    res.json(sanitizeDocumentsForClient(hydrated));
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

      // MANUAL REDACTION: attachments are stored completed with zero boxes.
      // Authorized staff place boxes later via the editor; nothing is guessed.

      const anyBlocked = saved.some((d) => isSecurityBlockedDoc(d));
      if (!anyBlocked && budgetId && requirement_label && String(requirement_label).trim()) {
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
        anyBlocked ? 'SECURITY_FILE_BLOCKED' : 'ATTACHMENT_UPLOAD',
        'documents',
        saved[0]?.id || null,
        anyBlocked
          ? `Quarantined active-content attachment(s) (${docType})`
          : `Uploaded ${saved.length} private attachment(s) (${docType})`,
        req.ip
      );

      res.status(201).json({
        message: anyBlocked
          ? (saved.find((d) => isSecurityBlockedDoc(d))?.process_error || 'Security warning: active content blocked.')
          : `Uploaded ${saved.length} supporting document(s). Use Edit Redaction to place black boxes.`,
        attachments: saved,
        security_blocked: anyBlocked,
        ready: !anyBlocked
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

      const isInternal = Boolean(oldDoc.budget_item_id || oldDoc.income_record_id || oldDoc.expenditure_record_id || oldDoc.revision_id);
      if (!isInternal && !hasPermission(req.user.role, 'DOCUMENTS_LIBRARY_UPLOAD')) {
        return res.status(403).json({ message: 'Only Creator, Barangay Captain, or Barangay Secretary can replace Document Library files.' });
      }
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
      const newBlocked = isSecurityBlockedDoc(newDoc);

      if (!newBlocked) {
        await db.run(
          'UPDATE documents SET is_archived = TRUE, replaced_by_id = $1 WHERE id = $2',
          [newDoc.id, oldDoc.id]
        );
      }

      if (oldDoc.budget_item_id) {
        await syncBudgetItemDocumentStatus(oldDoc.budget_item_id);
      }

      await logAudit(
        req.user.id,
        newBlocked ? 'SECURITY_FILE_BLOCKED' : 'DOCUMENT_REPLACE',
        'documents',
        oldDoc.id,
        newBlocked
          ? `Quarantined active-content replacement #${newDoc.id} for #${oldDoc.id}`
          : `Replaced document #${oldDoc.id} ("${oldDoc.title}") with #${newDoc.id}`,
        req.ip
      );

      res.status(201).json({
        message: newBlocked
          ? (newDoc.process_error || 'Security warning: replacement contains active content and was blocked.')
          : 'Document replaced. Use Edit Redaction to place black boxes on the new version.',
        document: newDoc,
        security_blocked: newBlocked,
        ready: !newBlocked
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
  if (!scan.safe && !scan.blocked) {
    await logAudit(req.user.id, 'SECURITY_FILE_REJECTED', 'documents', null, `Blocked document "${path.basename(req.file.originalname || 'unknown')}": ${scan.reason}`, req.ip);
    return res.status(400).json({ message: `Document rejected by security scan: ${scan.reason}` });
  }

  try {
    if (parsedBudgetItemId) {
      const project = await db.get('SELECT id, required_documents FROM budget_items WHERE id = $1', [parsedBudgetItemId]);
      if (!project) return res.status(404).json({ message: 'Linked AIP project not found.' });
      const projChecklist = parseChecklist(project.required_documents, false);
      if (projChecklist.length > 0 && projChecklist.every((c) => Boolean(c.checklist_only))) {
        return res.status(400).json({ message: 'Infrastructure projects use compliance checklists only and do not accept PDF file attachments.' });
      }
    }

    const isPublicVal = !parsedBudgetItemId && (is_public === 'true' || is_public === '1');
    const visibilityVal = isPublicVal ? 'public' : 'internal';
    const cleanOrig = path.basename(req.file.originalname || 'document');
    const inferredMime = inferMimeType(cleanOrig, req.file.mimetype);
    const finalBuffer = scan.buffer || req.file.buffer;
    // Exact as-uploaded bytes for the immutable stored original.
    const uploadedBuffer = scan.originalBuffer || req.file.buffer || finalBuffer;
    // STRICT ORIGINAL-CONTENT RULE: active-content upload. Preserved privately
    // as a quarantined, blocked document below — no served copy (sanitized or
    // otherwise) is generated, and preview/download stay blocked.
    const securityBlocked = Boolean(scan.blocked);

    // Store original privately. MANUAL REDACTION: immediately create a verified
    // ZERO-box servant copy (nothing guessed/burned) so preview/download work
    // instantly; the original is never served. Fail closed if generation fails.
    let stored;
    let servant;
    try {
      if (securityBlocked) {
        stored = await storeOriginalAndRegisterProcessing({
          buffer: uploadedBuffer,
          originalFilename: cleanOrig,
          mimeType: inferredMime,
          bucket: DEFAULT_BUCKET
        });
        servant = null;
      } else {
        // SPEED: storing the original and generating the zero-box servant copy are
        // independent — run them concurrently, then a single metadata insert.
        [stored, servant] = await Promise.all([
          storeOriginalAndRegisterProcessing({
            buffer: uploadedBuffer,
            originalFilename: cleanOrig,
            mimeType: inferredMime,
            bucket: DEFAULT_BUCKET
          }),
          buildInitialServantCopy(
            finalBuffer, cleanOrig, title,
            parsedBudgetItemId ? 'attachments' : 'library',
            DEFAULT_BUCKET
          )
        ]);
      }
    } catch (storageErr) {
      console.error('Document storage failed:', storageErr.message);
      if (stored?.originalFilePath) {
        try { await deletePrivateObject(stored.originalFilePath, DEFAULT_BUCKET); } catch {}
      }
      const e = new Error('Document storage is currently unavailable. Please try again later.');
      e.statusCode = 503;
      return res.status(503).json({ message: e.message });
    }

    let result;
    try {
      if (securityBlocked) {
        // Quarantined row: original preserved privately, NO served copy,
        // status failed + security warning. Retrieval refuses it (see
        // resolveRedactedOnlyTarget); it never counts as a usable attachment.
        result = await db.run(
          `INSERT INTO documents (
            title, type, file_path, storage_bucket, file_size, is_public, visibility,
            department, budget_item_id, requirement_label, original_filename, mime_type,
            redaction_status, redaction_boxes, original_file_path,
            redacted_file_path, redacted_mime_type, redacted_file_size, redacted_at, redacted_by,
            process_status, process_error, process_updated_at,
            is_archived, uploaded_by
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, NULL, NULL, NULL, NULL, NULL, $16, $17, CURRENT_TIMESTAMP, FALSE, $18)
          RETURNING id`,
          [
            title,
            type,
            stored.originalFilePath,
            DEFAULT_BUCKET,
            uploadedBuffer.length,
            false,
            'internal',
            department,
            parsedBudgetItemId,
            requirement_label ? String(requirement_label).trim() : null,
            cleanOrig,
            inferredMime,
            'failed',
            JSON.stringify([]),
            stored.originalFilePath,
            'failed',
            securityBlockedProcessError(scan.sanitizedActions),
            req.user.id
          ]
        );
      } else {
        result = await db.run(
          `INSERT INTO documents (
            title, type, file_path, storage_bucket, file_size, is_public, visibility,
            department, budget_item_id, requirement_label, original_filename, mime_type,
            redaction_status, redaction_boxes, original_file_path,
            redacted_file_path, redacted_mime_type, redacted_file_size, redacted_at, redacted_by,
            process_status, process_updated_at,
            is_archived, uploaded_by
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, CURRENT_TIMESTAMP, $19, $20, CURRENT_TIMESTAMP, FALSE, $21)
          RETURNING id`,
          [
            title,
            type,
            servant.key,
            DEFAULT_BUCKET,
            servant.buffer.length,
            isPublicVal,
            visibilityVal,
            department,
            parsedBudgetItemId,
            requirement_label ? String(requirement_label).trim() : null,
            cleanOrig,
            servant.mimeType,
            'completed',
            JSON.stringify([]),
            stored.originalFilePath,
            servant.key,
            servant.mimeType,
            servant.buffer.length,
            req.user.id,
            'completed',
            req.user.id
          ]
        );
      }
    } catch (insertErr) {
      // Metadata insert failed after objects were stored: remove the orphaned
      // private objects so failed uploads never leave misleading storage behind.
      try { await deletePrivateObject(stored.originalFilePath, DEFAULT_BUCKET); } catch {}
      try { if (servant?.key) await deletePrivateObject(servant.key, DEFAULT_BUCKET); } catch {}
      const wrapped = new Error('Error saving document details.');
      wrapped.statusCode = 500;
      wrapped.cause = insertErr;
      throw wrapped;
    }

    const newDocId = result.id;

    // MANUAL REDACTION: the verified zero-box copy is already stored and the row
    // is 'completed'. No automatic detection runs. Staff place boxes via the
    // editor (PUT /redactions), which regenerates a new verified copy.
    // (Blocked uploads skip the checklist completion below: a quarantined
    // file is not a usable supporting document.)

    let projectSummary = null;
    if (parsedBudgetItemId && !securityBlocked) {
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

    if (securityBlocked) {
      await logAudit(req.user.id, 'SECURITY_FILE_BLOCKED', 'documents', newDocId, `Quarantined active-content upload "${cleanOrig}": ${securityBlockedWarning(scan.sanitizedActions)}`, req.ip);
      const warn = securityBlockedWarning(scan.sanitizedActions);
      return res.status(201).json({
        message: warn,
        warning: warn,
        security_blocked: true,
        id: newDocId,
        document_id: newDocId,
        ready: false,
        projectSummary
      });
    }

    await logAudit(req.user.id, 'DOCUMENT_UPLOAD', 'documents', newDocId, `Uploaded document: ${title} (${type})${parsedBudgetItemId ? ` for project #${parsedBudgetItemId}` : ''}`, req.ip);

    res.status(201).json({
      message: 'Document uploaded. Use Edit Redaction to place black boxes before sharing.',
      id: newDocId,
      document_id: newDocId,
      ready: true,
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
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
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

/**
 * STRICT MANUAL-ONLY provenance: a box is burnable/displayable ONLY when it
 * carries a server HMAC proof (manualProvenance) issued by the save endpoint
 * for THIS document/actor/geometry. `category: 'manual'` alone is NOT
 * trusted — legacy automatic boxes have been found stored with that category,
 * and trusting it would display/re-burn rectangles nobody drew. Everything
 * without a valid proof (legacy OCR categories, manual-stamped legacy boxes,
 * tampered/copied boxes) is excluded from the editor and from burning;
 * `droppedLegacy` counts excluded boxes so first-read cleanup can rewrite
 * the row and rebuild the served copy from the pristine original.
 */
function storedManualBoxes(docId, raw) {
  return verifiedManualBoxes(docId, parseRedactionBoxes(raw));
}

function manualBoxesOnly(docId, boxes) {
  return verifiedManualBoxes(docId, Array.isArray(boxes) ? boxes : []);
}

/**
 * Strips server provenance (`proof`, `placedBy`, ...) from boxes before they
 * are returned to clients. The proof is a server secret derivative and must
 * never be exposed; the editor only needs geometry. DB storage keeps them.
 */
function publicManualBoxes(boxes) {
  return (Array.isArray(boxes) ? boxes : []).map(({ proof, placedBy, source, provenanceVersion, ...rest }) => rest);
}

/**
 * A row has a usable PRISTINE source only when `original_file_path` exists
 * and is distinct from the served servant (`redacted_file_path`/`file_path`).
 * Historical rows frequently have `original_file_path === file_path` (or no
 * original at all) because the old pipeline persisted the already-burned
 * servant as the "original" — regenerating from it can never remove the
 * burned rectangles. The single safe exception is a never-served pre-v4 row
 * (`redaction_status` unset/'none' with no servant ever created): its
 * `file_path` is the untouched upload, so first-read regeneration is safe.
 */
function isPristineSourceRow(doc) {
  if (!doc) return false;
  const original = doc.original_file_path ? String(doc.original_file_path) : '';
  const servant = doc.redacted_file_path ? String(doc.redacted_file_path) : '';
  const served = doc.file_path ? String(doc.file_path) : '';
  if (original && original !== servant && original !== served) return true;
  // Never-served rows (freshly stored original awaiting first processing, or
  // pre-v4 rows): no servant exists yet, so nothing has ever been burned or
  // served from `file_path` — it is still the untouched upload. Once a
  // servant exists (completed/approved), aliasing means poisoned bytes.
  const status = String(doc.redaction_status || 'none').toLowerCase();
  return !servant && !['completed', 'approved'].includes(status);
}

function pristineOriginalUnavailableError() {
  const err = new Error(
    'A pristine original is unavailable for this document, so automatic rectangles burned by the legacy pipeline cannot be removed safely. ' +
    'Please re-upload the document; no automatic boxes will be created.'
  );
  err.statusCode = 423;
  err.code = 'PRISTINE_ORIGINAL_UNAVAILABLE';
  return err;
}

async function resolvePristineOriginalBuffer(doc, prefetchedBuffer = null) {
  if (!isPristineSourceRow(doc)) throw pristineOriginalUnavailableError();
  if (prefetchedBuffer) return { buffer: prefetchedBuffer, sourcePath: doc.original_file_path || doc.file_path };
  const sourcePath = doc.original_file_path || doc.file_path;
  if (!sourcePath) throw pristineOriginalUnavailableError();
  const buffer = await downloadPrivateObjectBuffer(sourcePath, doc.storage_bucket || DEFAULT_BUCKET);
  return { buffer, sourcePath };
}

/**
 * Strict validation for USER-PLACED manual redaction boxes.
 * Rejects (never silently clamps) anything out of bounds or non-finite, strips
 * detection-only fields (textMatch etc.), and forces solid full coverage.
 * Returns { boxes } or { error }.
 */
const MANUAL_BOX_LIMIT = 200;
function validateManualBoxes(rawBoxes, docId, actorUserId) {
  if (!Array.isArray(rawBoxes)) return { error: 'Expected an array of redaction boxes.' };
  if (rawBoxes.length > MANUAL_BOX_LIMIT) return { error: `Too many redaction boxes (max ${MANUAL_BOX_LIMIT}).` };
  const out = [];
  for (let i = 0; i < rawBoxes.length; i++) {
    const b = rawBoxes[i] || {};
    const page = Number(b.page);
    const x = Number(b.x), y = Number(b.y), width = Number(b.width), height = Number(b.height);
    if (!Number.isInteger(page) || page < 1) return { error: `Box ${i + 1}: invalid page.` };
    if (![x, y, width, height].every(Number.isFinite)) return { error: `Box ${i + 1}: coordinates must be numbers.` };
    if (x < 0 || y < 0 || width <= 0 || height <= 0) return { error: `Box ${i + 1}: coordinates must be within the page.` };
    if (x + width > 1.0001 || y + height > 1.0001) return { error: `Box ${i + 1}: extends beyond the page edge.` };
    if (width < 0.001 || height < 0.001) return { error: `Box ${i + 1}: box is too small.` };
    // Stamp server-verifiable provenance. Only boxes carrying this proof are
    // honored on later reads/regeneration; the client-supplied category or
    // any detection fields (`textMatch`, `searchOnly`, ...) are discarded.
    out.push(stampManualBox(docId, actorUserId, {
      id: b.id ? String(b.id).slice(0, 80) : `manual-${i + 1}`,
      page,
      x: Number(x.toFixed(6)), y: Number(y.toFixed(6)),
      width: Number(width.toFixed(6)), height: Number(height.toFixed(6)),
      category: 'manual',
      label: 'Manual Redaction',
      confidence: 1,
      uncertain: false,
      mode: 'full',
      textMatch: '',
      replacement: '[REDACTED]',
      placedBy: actorUserId != null ? Number(actorUserId) : null
    }));
  }
  return { boxes: out };
}

/**
 * Page bound check for manual boxes: PDFs must have enough pages; images are
 * single-page (page 1 only). Downloads the original to count PDF pages.
 */
async function validateBoxPages(doc, boxes) {
  if (!boxes.length) return { boxes };
  const ext = path.extname(doc.original_filename || doc.original_file_path || doc.file_path || '').toLowerCase();
  if (ext !== '.pdf') {
    if (boxes.some((b) => b.page !== 1)) return { error: 'Image documents only have page 1 for redactions.' };
    return { boxes };
  }
  // Never validate (or later burn) against a servant copy: only a pristine
  // original may be the regeneration source.
  const { buffer: buf } = await resolvePristineOriginalBuffer(doc);
  const { PDFDocument } = require('pdf-lib');
  const pdfDoc = await PDFDocument.load(buf, { ignoreEncryption: true });
  const pageCount = pdfDoc.getPageCount();
  const bad = boxes.find((b) => b.page > pageCount);
  if (bad) return { error: `Box references page ${bad.page}, but the document has ${pageCount} page(s).` };
  // SPEED: return the already-downloaded buffer so regenerate does not re-download.
  return { boxes, originalBuffer: buf };
}

async function regenerateRedactedFromOriginal(doc, boxes, actorUserId, prefetchedBuffer = null) {
  // ROOT-CAUSE GUARD: regeneration must start from the pristine private
  // original. Falling back to `file_path` here previously treated an
  // already-burned servant as the original (and persisted it back as
  // `original_file_path`), permanently preserving legacy automatic
  // rectangles. Fail closed instead when no pristine source exists.
  const { buffer: originalBuf, sourcePath } = await resolvePristineOriginalBuffer(doc, prefetchedBuffer);
  const origName = doc.original_filename || path.basename(sourcePath);

  // Preserve original privately if this was a pre-v4 legacy record whose
  // untouched upload is still only referenced by `file_path`.
  let originalKey = doc.original_file_path;
  if (!originalKey || originalKey === doc.redacted_file_path || originalKey === doc.file_path) {
    originalKey = generatePrivateObjectKey('private-originals', origName);
    await uploadPrivateObject({
      buffer: originalBuf,
      objectPath: originalKey,
      contentType: inferMimeType(origName, doc.mime_type),
      bucket: doc.storage_bucket || DEFAULT_BUCKET
    });
  }

  // Burn ONLY proof-verified manual boxes. Legacy automatic boxes — including
  // any incorrectly stamped category:'manual' without a valid server proof —
  // are dropped here and never re-burned or reclassified.
  const verified = manualBoxesOnly(doc.id, Array.isArray(boxes) ? boxes : []).boxes;
  // Persist the EXACT stamped geometry: normalizeBox() rounds to 4 decimals,
  // which would invalidate the HMAC (computed over 6-decimal geometry) and
  // cause genuine boxes to be dropped on reopen. Burn/verify normalize
  // internally (identically in both), so permanence checks still agree.
  const normalized = verified.slice(0, 200).map((b) => ({
    id: b.id,
    page: b.page,
    x: Number(b.x), y: Number(b.y), width: Number(b.width), height: Number(b.height),
    category: 'manual',
    label: 'Manual Redaction',
    confidence: 1,
    uncertain: false,
    mode: 'full',
    textMatch: '',
    replacement: '[REDACTED]',
    source: b.source,
    provenanceVersion: b.provenanceVersion,
    placedBy: b.placedBy,
    proof: b.proof,
  }));
  const redacted = await generateRedactedCopy({
    buffer: originalBuf,
    filePath: origName,
    boxes: normalized,
    title: doc.title
  });
  // Permanent-redaction verification gate: never store an unverified copy.
  await verifyRedactedOutput({ boxes: normalized, redactedBuffer: redacted.buffer, redactedExt: redacted.ext });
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

  const updatedRow = await db.get(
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
         redacted_by = $6,
         preview_payload = NULL,
         preview_updated_at = NULL,
         process_status = 'completed',
         process_error = NULL,
         process_claimed_at = NULL
     WHERE id = $7
     RETURNING *`,
    [redactedKey, redacted.mimeType, redacted.buffer.length, originalKey, JSON.stringify(normalized), actorUserId || null, doc.id]
  );

  return {
    ...(updatedRow || doc),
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
 * redacted copy. STRICT MANUAL-ONLY: a missing/stale copy is rebuilt from VERIFIED
 * MANUAL boxes only (category='manual'). Legacy AUTOMATIC boxes stored by the old
 * OCR pipeline are NEVER honored, displayed, or re-burned — when present they are
 * dropped (and the row is rewritten with manual-only boxes via regenerate).
 */
/**
 * READ-ONLY retrieval target for preview/download.
 *
 * Serves the EXISTING stored object exactly as-is. A read NEVER uploads,
 * regenerates, converts, or overwrites any object and NEVER updates the
 * document row. This preserves every existing uploaded file byte-for-byte
 * and guarantees preview/download cannot fail merely because a background
 * rebuild is needed (or its pristine-source/provenance rules reject the row).
 *
 * Servable-object precedence (private storage only; authorization already
 * enforced by every caller):
 *   1. `redacted_file_path` — the servants produced by manual-save/upload
 *      processing. `failed/pending/*` status labels do NOT block serving:
 *      a transient processing state must not hide an existing stored copy.
 *   2. `file_path` when it is not the private original — legacy rows whose
 *      public reference still points at the served copy.
 *   3. `file_path`/`original_file_path` for never-served pre-v4 rows — the
 *      untouched upload itself (there is no servant to prefer).
 *
 * The private original is returned ONLY in case (3). When the original and
 * the servant are aliased, case (1)/(2) already wins, so no new behavior
 * leaks an unredacted original for rows that have a servant.
 *
 * Manual-redaction provenance still governs the EDITOR: preview-data
 * exposes only proof-verified boxes (see storedManualBoxes at the call
 * site) and PUT /redactions remains the sole write path that burns new
 * copies. Rebuild/cleanup writes now happen only through explicit staff
 * editor saves and the background processor — never as a side effect of
 * viewing or downloading.
 */
/**
 * STRICT ORIGINAL-CONTENT RULE (quarantine): a document whose upload
 * contained active content is preserved privately but NEVER served — not as
 * the original (would execute active content) and not as a silently
 * sanitized/modified copy. Keyed on the SECURITY_BLOCKED sentinel in
 * process_error, NOT on the generic 'failed' label: legacy rows carrying
 * 'failed' with an existing servable copy must keep serving read-only
 * (document-retrieval regression R5).
 */
function securityBlockedError(doc) {
  const stored = String((doc && doc.process_error) || '');
  const warning = stored.startsWith('SECURITY_BLOCKED: ')
    ? stored.slice('SECURITY_BLOCKED: '.length)
    : 'This file contains active content and has been blocked.';
  const err = new Error(`Security warning: preview/download blocked. ${warning}`);
  err.statusCode = 403;
  err.code = 'SECURITY_BLOCKED';
  return err;
}

async function resolveRedactedOnlyTarget(doc, actorUserId = null, actorRole = null) {
  if (isSecurityBlockedDoc(doc)) throw securityBlockedError(doc);
  const { droppedLegacy } = storedManualBoxes(doc.id, doc.redaction_boxes);
  const redactedPath = doc.redacted_file_path ? String(doc.redacted_file_path) : '';
  const servedPath = doc.file_path ? String(doc.file_path) : '';
  const originalPath = doc.original_file_path ? String(doc.original_file_path) : '';

  let current = doc;
  let objectPath = '';
  if (redactedPath) {
    objectPath = redactedPath;
  } else if (servedPath && servedPath !== originalPath) {
    objectPath = servedPath;
    // Legacy row without a servant column: the served copy is file_path.
    current = { ...doc, redacted_file_path: servedPath };
  } else {
    // Never-served row: file_path IS the untouched upload. Serve it as-is;
    // do not manufacture a servant on a read.
    objectPath = servedPath || originalPath;
  }

  if (!objectPath) {
    const err = new Error('Redacted document file is unavailable in storage.');
    err.statusCode = 404;
    throw err;
  }

  // In-memory only (no DB write): a servable existing file whose stored
  // label is unset/'none' is reported as completed so preview-data keeps
  // its established contract for legacy never-served rows.
  const rawStatus = String(doc.redaction_status || '').toLowerCase();
  if (!rawStatus || rawStatus === 'none') {
    current = { ...current, redaction_status: 'completed' };
  }

  return {
    doc: current,
    objectPath,
    mimeType: current.redacted_mime_type || current.mime_type || inferMimeType(objectPath),
    variant: 'redacted',
    // Monotonic version token: changes whenever a new verified copy is stored
    // by an explicit save/processing run. Clients use it to bust caches.
    redactionVersion: current.redacted_at ? new Date(current.redacted_at).getTime() : 0,
    legacyBoxesDropped: droppedLegacy
  };
}

// GET /api/documents/:id/status - lightweight processing status for polling (no file access)
router.get('/:id/status', authenticateToken, async (req, res) => {
  try {
    const doc = await db.get(
      'SELECT id, title, redaction_status, process_status, process_error, process_attempts, process_updated_at, redacted_file_path, is_public, budget_item_id, income_record_id, expenditure_record_id, revision_id, uploaded_by, is_archived FROM documents WHERE id = $1',
      [req.params.id]
    );
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (!authorizeDocAccess(doc, req.user)) {
      return res.status(403).json({ message: 'Access denied.' });
    }
    let status = String(doc.process_status || '').toLowerCase();
    const legacyReady = !status && ['completed', 'approved'].includes(String(doc.redaction_status || '').toLowerCase()) && Boolean(doc.redacted_file_path);
    if (legacyReady) status = 'completed';
    // Lazy claim (H-3): ONLY staff may trigger processing. Residents get a pure
    // read-only status — a Resident poll must never invoke OCR/redaction/claims.
    // Attempt cap (H-2): exhausted jobs are never re-claimed by polling.
    const isStaff = STAFF_PROCESS_ROLES.includes(req.user.role);
    const attempts = Number(doc.process_attempts || 0);
    const exhausted = attempts >= 3;
    if (isStaff && !exhausted && (['pending'].includes(status) || (['processing', 'redacting', 'verifying'].includes(status) && doc.process_updated_at && (Date.now() - new Date(doc.process_updated_at).getTime() > 10 * 60 * 1000)))) {
      const r = await processDocumentById(doc.id, { actorUserId: req.user.id }).catch(() => null);
      if (r && r.ok) status = 'completed';
      else if (r && r.reason === 'failed') status = 'failed';
      else if (r && r.reason === 'attempts_exhausted') status = 'failed';
    } else if (exhausted && status !== 'completed') {
      status = 'failed';
    }
    const fresh = status === doc.process_status ? doc : await db.get('SELECT process_status, process_error, redaction_status FROM documents WHERE id = $1', [doc.id]).catch(() => doc);
    const finalStatus = String((fresh && fresh.process_status) || status || '').toLowerCase() || (legacyReady ? 'completed' : 'pending');
    const blocked = isSecurityBlockedDoc(fresh && fresh.process_error ? fresh : doc);
    res.json({
      id: doc.id,
      title: doc.title,
      process_status: blocked ? 'failed' : finalStatus,
      redaction_status: (fresh && fresh.redaction_status) || doc.redaction_status,
      process_error: (fresh && fresh.process_error) || doc.process_error || null,
      ready: blocked ? false : finalStatus === 'completed',
      security_blocked: blocked,
      warning: blocked ? securityBlockedWarning([]) : null,
      has_redacted_copy: blocked ? false : (Boolean(doc.redacted_file_path) || finalStatus === 'completed')
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error loading document status.' });
  }
});

// POST /api/documents/:id/process - claim + process this document now (worker trigger)
router.post('/:id/process', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
    if (!authorizeDocAccess(doc, req.user)) return res.status(403).json({ message: 'Access denied.' });
    const result = await processDocumentById(doc.id, { actorUserId: req.user.id, force: req.body?.force === true });
    const fresh = await db.get('SELECT process_status, process_error, redaction_status, redacted_file_path FROM documents WHERE id = $1', [doc.id]);
    res.json({
      id: doc.id,
      result,
      process_status: fresh?.process_status || 'pending',
      redaction_status: fresh?.redaction_status,
      process_error: fresh?.process_error || null,
      ready: fresh?.process_status === 'completed'
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error processing document.' });
  }
});

// POST /api/documents/:id/retry-processing - reset failed job to pending for safe retry
router.post('/:id/retry-processing', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
    if (!authorizeDocAccess(doc, req.user)) return res.status(403).json({ message: 'Access denied.' });
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
    await retryDocument(doc.id);
    await logAudit(req.user.id, 'DOCUMENT_REDACTION_RETRY', 'documents', doc.id, `Queued retry for "${doc.title}"`, req.ip);
    res.json({ message: 'Retry queued. Processing will resume automatically.', process_status: 'pending',  });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error queuing retry.' });
  }
});

// POST /api/documents/process-next - worker entrypoint: process claimable queued jobs.
// Auth: staff JWT, OR Vercel Cron via `Authorization: Bearer <CRON_SECRET>` header
// (verified timing-safely server-side; the secret is never exposed to clients).
const cryptoMod = require('crypto');
function requireCronOrStaff(req, res, next) {
  const cronSecret = String(process.env.CRON_SECRET || '');
  const authHeader = String(req.headers.authorization || '');
  if (cronSecret && authHeader.startsWith('Bearer ')) {
    const presented = Buffer.from(authHeader.slice(7));
    const expected = Buffer.from(cronSecret);
    if (presented.length === expected.length && cryptoMod.timingSafeEqual(presented, expected)) {
      return next();
    }
  }
  return authenticateToken(req, res, () => roleCheck(STAFF_ROLES)(req, res, next));
}
async function drainProcessingQueue(req, res) {
  try {
    const rawLimit = (req.method === 'GET' ? req.query?.limit : req.body?.limit);
    const limit = Math.max(1, Math.min(10, parseInt(rawLimit, 10) || 5));
    const results = await processPendingJobs(limit);
    res.json({ processed: results.length, results });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error processing queued documents.' });
  }
}
router.post('/process-next', requireCronOrStaff, drainProcessingQueue);
// Vercel Cron invokes GET with the CRON_SECRET bearer — same gate, same drain.
router.get('/process-next', requireCronOrStaff, drainProcessingQueue);

// GET /api/documents/:id/preview-data - redacted-only structured preview & redaction metadata
router.get('/:id/preview-data', authenticateToken, async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
    if (!authorizeDocAccess(doc, req.user)) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'documents', doc.id, `Blocked unauthorized preview of "${doc.title}"`, req.ip);
      return res.status(403).json({ message: 'Access denied. You are not authorized to preview this document.' });
    }

    const isResident = req.user.role === ROLES.RESIDENT;
    const target = await resolveRedactedOnlyTarget(doc, req.user.id, req.user.role);
    // STRICT MANUAL-ONLY: editor/preview metadata exposes ONLY boxes with a
    // valid server proof for this document. Legacy automatic boxes (incl.
    // manual-stamped fakes) are never shown as manual.
    const { boxes: manualOnlyBoxes } = storedManualBoxes(target.doc.id, target.doc.redaction_boxes);
    const boxes = manualOnlyBoxes;
    const droppedLegacy = target.legacyBoxesDropped || 0;

    // Reuse prebuilt cached preview payload when available (no re-download/re-parse).
    let preview = null;
    let buf = null;
    if (target.doc.preview_payload) {
      try { preview = JSON.parse(target.doc.preview_payload); } catch { preview = null; }
    }
    // Legacy cached DOCX HTML payloads (pre-fidelity-fix mammoth output) are
    // stale by definition: regenerate the faithful PDF derivative once.
    // (Read-only for storage either way — regeneration writes nothing.)
    if (preview && preview.kind === 'html' && /\.docx$/i.test(target.objectPath || '')) {
      preview = null;
    }
    if (!preview) {
      buf = previewRequiresBuffer(target.objectPath, null)
        ? await downloadPrivateObjectBuffer(target.objectPath, target.doc.storage_bucket || DEFAULT_BUCKET)
        : null;
      preview = await buildDocumentPreviewPayload(buf, target.objectPath, target.mimeType, null);
      // Cache ONLY the expensive DOCX PDF derivative so repeated previews
      // reuse it without reconverting (invalidated whenever a new redacted
      // copy is stored: preview_payload=NULL on save). All other payloads
      // stay uncached on read — reads must not rewrite the row
      // (document-retrieval regression contract).
      if (preview && preview.derivative === 'docx-pdf') {
        await db.run(
          'UPDATE documents SET preview_payload = $1, preview_updated_at = CURRENT_TIMESTAMP WHERE id = $2',
          [JSON.stringify(preview), target.doc.id]
        ).catch(() => {});
      }
    }

    const canEditRedaction =
      !isResident &&
      [ROLES.CREATOR, ROLES.CAPTAIN, ROLES.SECRETARY, ROLES.TREASURER].includes(req.user.role) &&
      /\.(pdf|png|jpe?g)$/i.test(target.doc.original_filename || target.objectPath || '');

    await logAudit(req.user.id, 'DOCUMENT_PREVIEW', 'documents', doc.id, `Opened redacted preview: ${doc.title}`, req.ip);
    res.json({
      id: target.doc.id,
      title: target.doc.title,
      type: target.doc.type,
      file_path: target.objectPath,
      original_filename: target.doc.original_filename || target.doc.title,
      mime_type: target.mimeType,
      file_size: target.doc.redacted_file_size || buf?.length || target.doc.file_size || 0,
      is_public: Boolean(target.doc.is_public),
      redaction_status: target.doc.redaction_status || 'completed',
      redaction_boxes: isResident ? [] : publicManualBoxes(boxes),
      has_redacted_copy: true,
      can_view_original: false,
      can_edit_redaction: canEditRedaction,
      redaction_version: target.redactionVersion || 0,
      legacy_auto_boxes_dropped: droppedLegacy,
      variant: 'redacted',
      process_status: target.doc.process_status || 'completed',
      ready: true,
      preview
    });
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({ message: err.message || 'Error loading document preview.' });
  }
});

// PUT /api/documents/:id/redactions - save user-placed boxes, burn permanently, verify
router.put('/:id/redactions', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
    if (!authorizeDocAccess(doc, req.user)) {
      return res.status(403).json({ message: 'Access denied.' });
    }
    if (!/\.(pdf|png|jpe?g)$/i.test(doc.original_filename || doc.file_path || '')) {
      return res.status(400).json({ message: 'Manual redaction is supported for PDF, PNG, JPG, and JPEG documents.' });
    }
    if (req.user.role === ROLES.TREASURER && !doc.budget_item_id && !doc.income_record_id && !doc.expenditure_record_id && !doc.revision_id && Number(doc.uploaded_by) !== Number(req.user.id)) {
      return res.status(403).json({ message: 'Barangay Treasurer cannot edit redactions on Document Library files.' });
    }
    if (req.user.role === ROLES.SECRETARY && (doc.income_record_id || doc.expenditure_record_id || doc.revision_id)) {
      return res.status(403).json({ message: 'Barangay Secretary cannot edit redactions on financial or budget revision attachments.' });
    }
    // Strict coordinate validation (reject, never clamp): fractions in [0,1],
    // positive sizes, integral page >= 1, max 200 boxes.
    const validated = validateManualBoxes(req.body?.boxes, doc.id, req.user.id);
    if (validated.error) {
      return res.status(400).json({ message: `Invalid redaction boxes: ${validated.error}` });
    }
    // Page bound: boxes must reference existing pages (PDFs); images are page 1.
    const checked = await validateBoxPages(doc, validated.boxes);
    if (checked.error) {
      return res.status(400).json({ message: `Invalid redaction boxes: ${checked.error}` });
    }
    const updated = await regenerateRedactedFromOriginal(doc, checked.boxes, req.user.id, checked.originalBuffer || null);
    const normalized = parseRedactionBoxes(updated.redaction_boxes);
    const redactionVersion = updated.redacted_at ? new Date(updated.redacted_at).getTime() : 0;
    await logAudit(req.user.id, 'DOCUMENT_REDACTION_EDIT', 'documents', doc.id, `Saved ${normalized.length} manual redaction box(es) and burned verified copy for "${doc.title}"`, req.ip);

    res.json({
      message: 'Redactions saved and burned permanently into the document.',
      redaction_status: updated.redaction_status,
      redaction_boxes: publicManualBoxes(normalized),
      redaction_version: redactionVersion,
      has_redacted_copy: true
    });
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({ message: err.message || 'Error saving redactions.' });
  }
});

// POST /api/documents/:id/redactions/rescan - RETIRED (manual redaction only).
// Automatic OCR guessing was removed; this endpoint no longer detects anything.
router.post('/:id/redactions/rescan', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  res.status(410).json({ message: 'Automatic scanning has been removed. Place redaction boxes manually in the editor and save.' });
});

// POST /api/documents/:id/redactions/approve - RETIRED (superseded by PUT /redactions).
router.post('/:id/redactions/approve', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  res.status(410).json({ message: 'This endpoint is retired. Save redactions with PUT /api/documents/:id/redactions.' });
});

// GET /api/documents/:id/editor-source - staff-only editing rendition.
// Serves the better-quality source (original bytes, falling back to the current
// redacted copy) so staff can place boxes precisely. STRICTLY gated:
// STAFF_ROLES + authorizeDocAccess + audit + private/no-store. Residents: 403.
// NEVER reachable through preview/download routes, which always serve the
// verified redacted copy only.
router.get('/:id/editor-source', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
    if (!authorizeDocAccess(doc, req.user)) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'documents', doc.id, `Blocked unauthorized editor access to "${doc.title}"`, req.ip);
      return res.status(403).json({ message: 'Access denied.' });
    }
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
    if (!/\.(pdf|png|jpe?g)$/i.test(doc.original_filename || doc.file_path || '')) {
      return res.status(400).json({ message: 'Manual redaction editor is supported for PDF, PNG, JPG, and JPEG documents.' });
    }
    if (req.user.role === ROLES.TREASURER && !doc.budget_item_id && !doc.income_record_id && !doc.expenditure_record_id && !doc.revision_id && Number(doc.uploaded_by) !== Number(req.user.id)) {
      return res.status(403).json({ message: 'Barangay Treasurer cannot open editor source for Document Library files.' });
    }
    if (req.user.role === ROLES.SECRETARY && (doc.income_record_id || doc.expenditure_record_id || doc.revision_id)) {
      return res.status(403).json({ message: 'Barangay Secretary cannot open editor source for financial or budget revision attachments.' });
    }
    const sourcePath = doc.original_file_path || doc.redacted_file_path || doc.file_path;
    if (!sourcePath) return res.status(404).json({ message: 'Document source is unavailable.' });
    const buf = await downloadPrivateObjectBuffer(sourcePath, doc.storage_bucket || DEFAULT_BUCKET);
    await logAudit(req.user.id, 'DOCUMENT_EDITOR_OPEN', 'documents', doc.id, `Opened redaction editor for "${doc.title}"`, req.ip);
    const mimeType = (doc.original_file_path ? inferMimeType(doc.original_filename || sourcePath, doc.mime_type) : null)
      || doc.redacted_mime_type || inferMimeType(sourcePath);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', String(buf.length));
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(buf);
  } catch (err) {
    console.error(err);
    res.status(err.statusCode || 500).json({ message: err.message || 'Error loading editor source.' });
  }
});

// GET /api/documents/:id/preview
router.get('/:id/preview', authenticateToken, async (req, res) => {
  try {
    const doc = await db.get('SELECT * FROM documents WHERE id = $1', [req.params.id]);
    if (!doc) return res.status(404).json({ message: 'Document not found.' });
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }
    if (!authorizeDocAccess(doc, req.user)) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'documents', doc.id, `Blocked unauthorized preview of private document "${doc.title}"`, req.ip);
      return res.status(403).json({ message: 'Access denied. Internal supporting documents cannot be viewed by unauthorized users.' });
    }

    const target = await resolveRedactedOnlyTarget(doc, req.user.id, req.user.role);
    let buf = await downloadPrivateObjectBuffer(target.objectPath, target.doc.storage_bucket || DEFAULT_BUCKET);
    let previewMimeType = target.mimeType;
    // DOCX display preview: serve the faithful PDF derivative (cached
    // preview_payload when present, else render now). This affects ONLY
    // inline display — /download always returns the exact stored bytes.
    // Authorization + security-blocked checks above already applied.
    if (/\.docx$/i.test(target.objectPath || '') || /\.docx$/i.test(target.doc.original_filename || '')) {
      let derivative = null;
      if (target.doc.preview_payload) {
        try {
          const cached = JSON.parse(target.doc.preview_payload);
          if (cached && cached.kind === 'pdf' && cached.derivative === 'docx-pdf' && cached.pdfBase64) {
            derivative = Buffer.from(cached.pdfBase64, 'base64');
          }
        } catch { derivative = null; }
      }
      if (!derivative && resolveDocxPreviewConverter()) {
        derivative = await renderDocxPreviewPdf(buf);
      }
      if (derivative) {
        buf = derivative;
        previewMimeType = 'application/pdf';
      }
    }
    await logAudit(req.user.id, 'DOCUMENT_PREVIEW', 'documents', doc.id, `Previewed redacted document: ${doc.title}`, req.ip);

    const previewName = buildSafeDownloadFilename({ ...target.doc, file_path: target.objectPath });
    res.setHeader('Content-Type', previewMimeType);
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
    if (isSecurityBlockedDoc(doc)) {
      const err = securityBlockedError(doc);
      return res.status(err.statusCode).json({ message: err.message, code: err.code });
    }

    if (!authorizeDocAccess(doc, req.user)) {
      await logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'documents', doc.id, `Blocked unauthorized download of private document "${doc.title}"`, req.ip);
      return res.status(403).json({ message: 'Access denied. Document is not public.' });
    }

    const target = await resolveRedactedOnlyTarget(doc, req.user.id, req.user.role);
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

    // Library document: delete BOTH stored objects (servant copy + private
    // original) so nothing sensitive remains in storage. Shared keys are never
    // deleted: each save generates a unique key, and we only remove keys that
    // belong to THIS row and differ from each other.
    const bucket = doc.storage_bucket || DEFAULT_BUCKET;
    const objectsToDelete = Array.from(new Set(
      [doc.file_path, doc.redacted_file_path, doc.original_file_path].filter(Boolean)
    ));
    for (const key of objectsToDelete) {
      try { await deletePrivateObject(key, bucket); } catch (e) {
        console.warn(`Storage cleanup warning for doc ${doc.id} (${key}): ${e.message}`);
      }
    }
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
        const target = await resolveRedactedOnlyTarget(doc, req.user.id, req.user.role);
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
