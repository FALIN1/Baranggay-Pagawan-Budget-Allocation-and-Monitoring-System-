const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const yazl = require('yazl');
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { parseChecklist, syncBudgetItemDocumentStatus } = require('../utils/projectDocuments');
const { assertSafeUploadPath } = require('../config/security');
const { DISALLOWED_EXTS, scanAndValidateUploadedFile } = require('../utils/fileScanner');
const {
  supportingUpload,
  SUPPORTING_ALLOWED_EXTS,
  cleanupUploadedFiles,
  scanFilesOrReject,
  saveTransactionAttachments,
  inferMimeType
} = require('../utils/attachments');

const DOC_LIBRARY_ALLOWED_EXTS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.gif', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.csv']);

// Setup multer storage for document upload
const uploadsDir = path.join(__dirname, '../../uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const randomId = crypto.randomBytes(16).toString('hex');
    cb(null, `doc-${Date.now()}-${randomId}${ext}`);
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB limit
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!DISALLOWED_EXTS.has(ext) && DOC_LIBRARY_ALLOWED_EXTS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Disallowed file type. Only PDF, Office documents, images, TXT, and CSV are permitted.'));
    }
  }
});

// GET /api/documents - list documents (public repository separated from internal attachments)
router.get('/', authenticateToken, (req, res) => {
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
  const isResident = req.user.role === 'resident';

  if (isResident && (budget_item_id || income_record_id || expenditure_record_id || revision_id)) {
    return res.status(403).json({ message: 'Forbidden. Residents cannot access internal supporting attachments.' });
  }

  try {
    let query = `
      SELECT d.*, u.full_name AS uploaded_by_name, u2.full_name AS archived_by_name,
             b.title AS budget_item_title, b.aip_year AS budget_item_year
      FROM documents d
      LEFT JOIN users u ON d.uploaded_by = u.id
      LEFT JOIN users u2 ON d.archived_by = u2.id
      LEFT JOIN budget_items b ON d.budget_item_id = b.id
      WHERE 1=1
    `;
    const params = [];

    if (String(include_archived) !== '1' && String(include_archived) !== 'true') {
      query += ' AND COALESCE(d.is_archived, 0) = 0';
    }

    if (isResident) {
      query += " AND d.is_public = 1 AND COALESCE(d.visibility, 'internal') = 'public'";
    }

    if (department) {
      query += ' AND d.department = ?';
      params.push(department);
    }

    if (type) {
      query += ' AND d.type = ?';
      params.push(type);
    }

    if (budget_item_id) {
      query += ' AND d.budget_item_id = ?';
      params.push(parseInt(budget_item_id, 10));
    } else if (income_record_id) {
      query += ' AND d.income_record_id = ?';
      params.push(parseInt(income_record_id, 10));
    } else if (expenditure_record_id) {
      query += ' AND d.expenditure_record_id = ?';
      params.push(parseInt(expenditure_record_id, 10));
    } else if (revision_id) {
      query += ' AND d.revision_id = ?';
      params.push(parseInt(revision_id, 10));
    } else {
      // Internal supporting attachments stay strictly separated from Official Document Library
      query += ' AND d.budget_item_id IS NULL AND d.income_record_id IS NULL AND d.expenditure_record_id IS NULL AND d.revision_id IS NULL';
    }

    if (search) {
      query += ' AND (d.title LIKE ? OR b.title LIKE ?)';
      params.push(`%${search}%`, `%${search}%`);
    }

    query += ' ORDER BY COALESCE(d.is_archived, 0) ASC, d.created_at DESC, d.id DESC';
    const docs = db.prepare(query).all(...params);
    res.json(docs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving documents.' });
  }
});

// POST /api/documents/attachments - upload multiple private supporting files (PDF, JPG, JPEG, PNG)
router.post(
  '/attachments',
  authenticateToken,
  roleCheck(['captain', 'treasurer', 'secretary']),
  supportingUpload.array('files', 10),
  (req, res) => {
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

    const scanCheck = scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Upload rejected by security scan: ${scanCheck.reason}` });
    }

    if (!incomeId && !expId && !revId && !budgetId) {
      cleanupUploadedFiles(files);
      return res.status(400).json({ message: 'Target transaction, revision, or project ID is required.' });
    }

    if (req.user.role === 'secretary' && (incomeId || expId)) {
      cleanupUploadedFiles(files);
      return res.status(403).json({ message: 'Only Barangay Captain or Barangay Treasurer can attach financial transaction documents.' });
    }

    try {
      let resolvedDept = department || 'General Administration';
      let docType = 'Financial Attachment';

      if (incomeId) {
        const rec = db.prepare('SELECT id, department FROM income_records WHERE id = ?').get(incomeId);
        if (!rec) {
          cleanupUploadedFiles(files);
          return res.status(404).json({ message: 'Income record not found.' });
        }
        resolvedDept = rec.department || resolvedDept;
        docType = 'Income Supporting Document';
      } else if (expId) {
        const rec = db.prepare('SELECT id, department FROM expenditure_records WHERE id = ?').get(expId);
        if (!rec) {
          cleanupUploadedFiles(files);
          return res.status(404).json({ message: 'Expenditure record not found.' });
        }
        resolvedDept = rec.department || resolvedDept;
        docType = 'Expenditure Supporting Document';
      } else if (revId) {
        const rec = db.prepare('SELECT r.id, b.department FROM aip_budget_revisions r LEFT JOIN budget_items b ON r.budget_item_id = b.id WHERE r.id = ?').get(revId);
        if (!rec) {
          cleanupUploadedFiles(files);
          return res.status(404).json({ message: 'Budget revision request not found.' });
        }
        resolvedDept = rec.department || resolvedDept;
        docType = 'AIP Revision Supporting Document';
      } else if (budgetId) {
        const rec = db.prepare('SELECT id, department FROM budget_items WHERE id = ?').get(budgetId);
        if (!rec) {
          cleanupUploadedFiles(files);
          return res.status(404).json({ message: 'AIP project not found.' });
        }
        resolvedDept = rec.department || resolvedDept;
        docType = 'AIP Project Document';
      }

      const saved = db.transaction(() => {
        const created = saveTransactionAttachments(files, {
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
          const proj = db.prepare('SELECT required_documents FROM budget_items WHERE id = ?').get(budgetId);
          if (proj) {
            const reqLabelLower = String(requirement_label).trim().toLowerCase();
            const checklist = parseChecklist(proj.required_documents, false).map(c =>
              c.label.toLowerCase() === reqLabelLower ? { ...c, checked: true } : c
            );
            db.prepare('UPDATE budget_items SET required_documents = ? WHERE id = ?')
              .run(JSON.stringify(checklist), budgetId);
          }
          syncBudgetItemDocumentStatus(budgetId);
        }

        return created;
      })();

      logAudit(
        req.user.id,
        'ATTACHMENT_UPLOAD',
        'documents',
        saved[0]?.id || null,
        `Uploaded ${saved.length} internal attachment(s) (${docType})`,
        req.ip
      );

      res.status(201).json({
        message: `Uploaded ${saved.length} supporting document(s).`,
        attachments: saved
      });
    } catch (err) {
      console.error(err);
      cleanupUploadedFiles(files);
      res.status(500).json({ message: 'Error saving supporting attachments.' });
    }
  }
);

// POST /api/documents/:id/replace - replace a supporting attachment while preserving history
router.post(
  '/:id/replace',
  authenticateToken,
  roleCheck(['captain', 'treasurer', 'secretary']),
  supportingUpload.single('file'),
  (req, res) => {
    if (!req.file) {
      return res.status(400).json({ message: 'Replacement PDF, JPG, JPEG, or PNG file is required.' });
    }
    const scanCheck = scanFilesOrReject([req.file], { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Replacement rejected by security scan: ${scanCheck.reason}` });
    }
    try {
      const oldDoc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
      if (!oldDoc) {
        cleanupUploadedFiles([req.file]);
        return res.status(404).json({ message: 'Document not found.' });
      }
      if (req.user.role === 'secretary' && (oldDoc.income_record_id || oldDoc.expenditure_record_id)) {
        cleanupUploadedFiles([req.file]);
        return res.status(403).json({ message: 'Only Barangay Captain or Barangay Treasurer can replace financial attachments.' });
      }

      const newDoc = db.transaction(() => {
        const created = saveTransactionAttachments([req.file], {
          userId: req.user.id,
          department: oldDoc.department || 'General Administration',
          type: oldDoc.type || 'Supporting Document',
          attachmentCategory: req.body?.attachment_category || oldDoc.attachment_category || 'Supporting Document',
          incomeRecordId: oldDoc.income_record_id,
          expenditureRecordId: oldDoc.expenditure_record_id,
          revisionId: oldDoc.revision_id,
          budgetItemId: oldDoc.budget_item_id,
          requirementLabel: oldDoc.requirement_label
        })[0];

        db.prepare(`
          UPDATE documents
          SET is_archived = 1,
              replaced_by_doc_id = ?,
              archived_at = CURRENT_TIMESTAMP,
              archived_by = ?
          WHERE id = ?
        `).run(created.id, req.user.id, oldDoc.id);

        if (oldDoc.budget_item_id) {
          syncBudgetItemDocumentStatus(oldDoc.budget_item_id);
        }
        return created;
      })();

      logAudit(
        req.user.id,
        'DOCUMENT_REPLACE',
        'documents',
        oldDoc.id,
        `Replaced document #${oldDoc.id} ("${oldDoc.title}") with #${newDoc.id} ("${newDoc.title}") — previous version preserved in archive history`,
        req.ip
      );

      res.status(201).json({
        message: 'Document replaced cleanly. Previous version has been preserved in document history.',
        document: newDoc
      });
    } catch (err) {
      console.error(err);
      cleanupUploadedFiles([req.file]);
      res.status(500).json({ message: 'Error replacing supporting document.' });
    }
  }
);

// POST /api/documents - upload a document (captain/secretary, or treasurer for project supporting docs)
router.post('/', authenticateToken, roleCheck(['captain', 'secretary', 'treasurer']), upload.single('file'), (req, res) => {
  const { title, type, department, is_public, budget_item_id, requirement_label } = req.body;

  const parsedBudgetItemId = budget_item_id ? parseInt(budget_item_id, 10) : null;

  if (req.user.role === 'treasurer' && !parsedBudgetItemId) {
    if (req.file) fs.unlinkSync(req.file.path);
    return res.status(403).json({ message: 'Treasurers can only upload supporting documents attached to a specific AIP project.' });
  }

  if (!title || !type || !department) {
    if (req.file) fs.unlinkSync(req.file.path);
    return res.status(400).json({ message: 'Title, document type, and department are required.' });
  }

  if (!req.file) {
    return res.status(400).json({ message: 'A document file is required for upload.' });
  }

  const scan = scanAndValidateUploadedFile(req.file, { allowedExts: DOC_LIBRARY_ALLOWED_EXTS, userId: req.user.id });
  if (!scan.safe) {
    logAudit(req.user.id, 'SECURITY_FILE_QUARANTINED', 'documents', null, `Quarantined document "${path.basename(req.file.originalname || 'unknown')}": ${scan.reason}`, req.ip);
    return res.status(400).json({ message: `Document rejected by security scan: ${scan.reason}` });
  }

  if (parsedBudgetItemId) {
    const project = db.prepare('SELECT id FROM budget_items WHERE id = ?').get(parsedBudgetItemId);
    if (!project) {
      fs.unlinkSync(req.file.path);
      return res.status(404).json({ message: 'Linked AIP project not found.' });
    }
  }

  // Supporting files added inside an AIP project remain strictly private to that project
  const isPublicVal = !parsedBudgetItemId && (is_public === 'true' || is_public === '1') ? 1 : 0;
  const visibilityVal = isPublicVal === 1 ? 'public' : 'internal';
  const inferredMime = inferMimeType(req.file.filename, req.file.mimetype);

  try {
    const stmt = db.prepare(`
      INSERT INTO documents (title, type, file_path, file_size, is_public, visibility, department, budget_item_id, requirement_label, original_filename, mime_type, is_archived, uploaded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `);

    const result = stmt.run(
      title,
      type,
      req.file.filename,
      req.file.size,
      isPublicVal,
      visibilityVal,
      department,
      parsedBudgetItemId,
      requirement_label ? String(requirement_label).trim() : null,
      req.file.originalname || req.file.filename,
      inferredMime,
      req.user.id
    );

    const newDocId = result.lastInsertRowid;

    let projectSummary = null;
    if (parsedBudgetItemId) {
      if (requirement_label && String(requirement_label).trim()) {
        const proj = db.prepare('SELECT required_documents FROM budget_items WHERE id = ?').get(parsedBudgetItemId);
        if (proj) {
          const reqLabelLower = String(requirement_label).trim().toLowerCase();
          const checklist = parseChecklist(proj.required_documents, false).map(c =>
            c.label.toLowerCase() === reqLabelLower ? { ...c, checked: true } : c
          );
          db.prepare('UPDATE budget_items SET required_documents = ? WHERE id = ?')
            .run(JSON.stringify(checklist), parsedBudgetItemId);
        }
      }
      projectSummary = syncBudgetItemDocumentStatus(parsedBudgetItemId);
    }

    logAudit(req.user.id, 'DOCUMENT_UPLOAD', 'documents', newDocId, `Uploaded document: ${title} (${type})${parsedBudgetItemId ? ` for project #${parsedBudgetItemId}` : ''}`, req.ip);

    res.status(201).json({
      message: projectSummary && projectSummary.status === 'planned' && projectSummary.documents_complete
        ? 'Document uploaded! All supporting documents are now complete and project status updated to "Not Yet Started".'
        : 'Document uploaded successfully.',
      id: newDocId,
      projectSummary
    });
  } catch (err) {
    console.error(err);
    if (req.file && fs.existsSync(req.file.path)) {
      fs.unlinkSync(req.file.path);
    }
    res.status(500).json({ message: 'Error saving document details.' });
  }
});

// PUT /api/documents/:id/publish - toggle document public status (secretary/captain only)
router.put('/:id/publish', authenticateToken, roleCheck(['captain', 'secretary']), (req, res) => {
  try {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
    if (!doc) {
      return res.status(404).json({ message: 'Document not found.' });
    }
    if (doc.budget_item_id || doc.income_record_id || doc.expenditure_record_id || doc.revision_id) {
      return res.status(400).json({ message: 'Internal supporting attachments cannot be published to the public Document Library.' });
    }

    const newPublicState = doc.is_public === 1 ? 0 : 1;
    const newVisibility = newPublicState === 1 ? 'public' : 'internal';
    db.prepare('UPDATE documents SET is_public = ?, visibility = ? WHERE id = ?').run(newPublicState, newVisibility, req.params.id);

    const actionText = newPublicState === 1 ? 'Published' : 'Unpublished';

    logAudit(req.user.id, `DOCUMENT_${actionText.toUpperCase()}`, 'documents', req.params.id, `${actionText} document: ${doc.title}`, req.ip);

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
  if (user.role === 'resident') {
    if (isInternalAttachment || doc.is_public !== 1 || (doc.visibility && doc.visibility !== 'public')) {
      return false;
    }
  }
  return true;
}

// GET /api/documents/:id/preview - inline file preview for authorized users
router.get('/:id/preview', authenticateToken, (req, res) => {
  try {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
    if (!doc) {
      return res.status(404).json({ message: 'Document not found.' });
    }
    if (!authorizeDocAccess(doc, req.user)) {
      logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'documents', doc.id, `Blocked unauthorized preview of private document "${doc.title}"`, req.ip);
      return res.status(403).json({ message: 'Access denied. Internal supporting documents cannot be viewed by unauthorized users.' });
    }

    const filePath = assertSafeUploadPath(uploadsDir, doc.file_path);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ message: 'Physical file not found on server.' });
    }

    logAudit(req.user.id, 'DOCUMENT_PREVIEW', 'documents', doc.id, `Previewed document: ${doc.title}`, req.ip);
    const ext = path.extname(doc.file_path);
    const cleanTitle = (doc.original_filename || doc.title || 'document').replace(/[/\\?%*:|"<>]/g, '_');
    const previewName = cleanTitle.toLowerCase().endsWith(ext.toLowerCase()) ? cleanTitle : cleanTitle + ext;
    res.setHeader('Content-Type', inferMimeType(doc.file_path, doc.mime_type));
    res.setHeader('Content-Disposition', `inline; filename="${previewName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.sendFile(filePath);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error previewing document.' });
  }
});

// GET /api/documents/:id/download - download file
router.get('/:id/download', authenticateToken, (req, res) => {
  try {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
    if (!doc) {
      return res.status(404).json({ message: 'Document not found.' });
    }

    if (!authorizeDocAccess(doc, req.user)) {
      logAudit(req.user.id, 'UNAUTHORIZED_ACCESS_ATTEMPT', 'documents', doc.id, `Blocked unauthorized download of private document "${doc.title}"`, req.ip);
      return res.status(403).json({ message: 'Access denied. Document is not public.' });
    }

    const filePath = assertSafeUploadPath(uploadsDir, doc.file_path);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ message: 'Physical file not found on server.' });
    }

    logAudit(req.user.id, 'DOCUMENT_DOWNLOAD', 'documents', doc.id, `Downloaded document: ${doc.title}`, req.ip);
    const ext = path.extname(doc.file_path);
    const cleanTitle = (doc.original_filename || doc.title || 'document').replace(/[/\\?%*:|"<>]/g, '_');
    const downloadName = cleanTitle.toLowerCase().endsWith(ext.toLowerCase()) ? cleanTitle : cleanTitle + ext;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.download(filePath, downloadName);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error downloading document.' });
  }
});

// DELETE /api/documents/:id - delete standalone document or archive transaction/project attachment
router.delete('/:id', authenticateToken, roleCheck(['captain', 'secretary', 'treasurer']), (req, res) => {
  try {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
    if (!doc) {
      return res.status(404).json({ message: 'Document not found.' });
    }

    const isLinkedFinance = Boolean(doc.income_record_id || doc.expenditure_record_id || doc.revision_id);
    if (req.user.role === 'treasurer' && !doc.budget_item_id && !isLinkedFinance) {
      return res.status(403).json({ message: 'Treasurers can only manage supporting documents linked to projects or financial records.' });
    }
    if (req.user.role === 'secretary' && (doc.income_record_id || doc.expenditure_record_id)) {
      return res.status(403).json({ message: 'Only Barangay Captain or Barangay Treasurer can remove income/expenditure supporting files.' });
    }

    const linkedBudgetItemId = doc.budget_item_id;
    const deletedReqLabel = doc.requirement_label;

    if (isLinkedFinance || linkedBudgetItemId) {
      // Preserve document history on removal of private transaction/project/revision supporting documents
      db.prepare(`
        UPDATE documents
        SET is_archived = 1,
            archived_at = CURRENT_TIMESTAMP,
            archived_by = ?
        WHERE id = ?
      `).run(req.user.id, req.params.id);

      if (linkedBudgetItemId) {
        if (deletedReqLabel) {
          const remainingForLabel = db.prepare(
            'SELECT COUNT(*) AS count FROM documents WHERE budget_item_id = ? AND COALESCE(is_archived, 0) = 0 AND LOWER(requirement_label) = LOWER(?)'
          ).get(linkedBudgetItemId, deletedReqLabel).count;
          if (remainingForLabel === 0) {
            const proj = db.prepare('SELECT required_documents FROM budget_items WHERE id = ?').get(linkedBudgetItemId);
            if (proj) {
              const targetLower = deletedReqLabel.trim().toLowerCase();
              const checklist = parseChecklist(proj.required_documents, false).map(c =>
                c.label.toLowerCase() === targetLower ? { ...c, checked: false } : c
              );
              db.prepare('UPDATE budget_items SET required_documents = ? WHERE id = ?')
                .run(JSON.stringify(checklist), linkedBudgetItemId);
            }
          }
        }
        syncBudgetItemDocumentStatus(linkedBudgetItemId);
      }

      logAudit(req.user.id, 'DOCUMENT_ARCHIVE', 'documents', req.params.id, `Archived supporting document (history preserved): ${doc.title}`, req.ip);
      return res.json({ message: 'Supporting document removed from active list (preserved in document history).' });
    }

    const filePath = path.join(uploadsDir, doc.file_path);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    db.prepare('DELETE FROM documents WHERE id = ?').run(req.params.id);

    logAudit(req.user.id, 'DOCUMENT_DELETE', 'documents', req.params.id, `Deleted document: ${doc.title}`, req.ip);

    res.json({ message: 'Document deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting document.' });
  }
});

// GET /api/documents/export-zip - Download all standalone documents as a zip file (Admin only)
router.get('/export-zip', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  try {
    const docs = db.prepare(`
      SELECT * FROM documents
      WHERE budget_item_id IS NULL
        AND income_record_id IS NULL
        AND expenditure_record_id IS NULL
        AND revision_id IS NULL
        AND COALESCE(is_archived, 0) = 0
    `).all();
    if (docs.length === 0) {
      return res.status(400).json({ message: 'No documents to export.' });
    }

    const zipfile = new yazl.ZipFile();
    const usedNames = new Set();
    let addedFiles = 0;

    for (const doc of docs) {
      const filePath = path.join(uploadsDir, doc.file_path);
      if (!fs.existsSync(filePath)) continue;

      const ext = path.extname(doc.file_path);
      const baseTitle = String(doc.title || 'document').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'document';
      let entryName = `${baseTitle}${ext}`;
      let counter = 2;
      while (usedNames.has(entryName.toLowerCase())) {
        entryName = `${baseTitle} (${counter})${ext}`;
        counter++;
      }
      usedNames.add(entryName.toLowerCase());
      zipfile.addFile(filePath, entryName);
      addedFiles++;
    }

    if (addedFiles === 0) {
      return res.status(404).json({ message: 'Document files could not be found on server storage.' });
    }

    res.attachment('barangay-documents-export.zip');
    zipfile.outputStream.on('error', (err) => {
      console.error('Zip stream error:', err);
      if (!res.headersSent) {
        res.status(500).json({ message: 'Error creating zip archive.' });
      } else {
        res.destroy(err);
      }
    });

    zipfile.outputStream.pipe(res);
    zipfile.end();
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      res.status(500).json({ message: 'Error creating zip archive.' });
    }
  }
});

module.exports = router;
