const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const yazl = require('yazl');
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { parseChecklist, syncBudgetItemDocumentStatus } = require('../utils/projectDocuments');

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
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, 'doc-' + uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB limit
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const disallowed = ['.exe', '.bat', '.cmd', '.sh', '.msi', '.vbs', '.com', '.scr', '.ps1'];
    if (!disallowed.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Executable and script files are not allowed. Please upload documents only.'));
    }
  }
});

// GET /api/documents - list documents
router.get('/', authenticateToken, (req, res) => {
  const { department, type, search, budget_item_id } = req.query;
  const isResident = req.user.role === 'resident';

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

    if (isResident) {
      query += ' AND d.is_public = 1';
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
    } else {
      // AIP project supporting documents stay isolated within their project only
      query += ' AND d.budget_item_id IS NULL';
    }

    if (search) {
      query += ' AND (d.title LIKE ? OR b.title LIKE ?)';
      params.push(`%${search}%`, `%${search}%`);
    }

    query += ' ORDER BY d.created_at DESC';
    const docs = db.prepare(query).all(...params);
    res.json(docs);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving documents.' });
  }
});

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

  if (parsedBudgetItemId) {
    const project = db.prepare('SELECT id FROM budget_items WHERE id = ?').get(parsedBudgetItemId);
    if (!project) {
      fs.unlinkSync(req.file.path);
      return res.status(404).json({ message: 'Linked AIP project not found.' });
    }
  }

  // Supporting files added inside an AIP project remain strictly private to that project
  const isPublicVal = !parsedBudgetItemId && (is_public === 'true' || is_public === '1') ? 1 : 0;

  try {
    const stmt = db.prepare(`
      INSERT INTO documents (title, type, file_path, file_size, is_public, department, budget_item_id, requirement_label, uploaded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = stmt.run(
      title,
      type,
      req.file.filename,
      req.file.size,
      isPublicVal,
      department,
      parsedBudgetItemId,
      requirement_label ? String(requirement_label).trim() : null,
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
        ? 'Document uploaded! All supporting documents are now complete and project status updated to "Planned".'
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
    if (doc.budget_item_id) {
      return res.status(400).json({ message: 'AIP project supporting documents remain stored within that project and cannot be published elsewhere.' });
    }

    const newPublicState = doc.is_public === 1 ? 0 : 1;
    db.prepare('UPDATE documents SET is_public = ? WHERE id = ?').run(newPublicState, req.params.id);

    const actionText = newPublicState === 1 ? 'Published' : 'Unpublished';

    logAudit(req.user.id, `DOCUMENT_${actionText.toUpperCase()}`, 'documents', req.params.id, `${actionText} document: ${doc.title}`, req.ip);

    res.json({ message: `Document has been ${actionText.toLowerCase()} successfully.`, is_public: newPublicState });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error publishing document.' });
  }
});

// GET /api/documents/:id/download - download file
router.get('/:id/download', authenticateToken, (req, res) => {
  try {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
    if (!doc) {
      return res.status(404).json({ message: 'Document not found.' });
    }

    if (req.user.role === 'resident' && (doc.is_public !== 1 || doc.budget_item_id)) {
      return res.status(403).json({ message: 'Access denied. Document is not public.' });
    }

    const filePath = path.join(uploadsDir, doc.file_path);
    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ message: 'Physical file not found on server.' });
    }

    const ext = path.extname(doc.file_path);
    const cleanTitle = (doc.title || 'document').replace(/[/\\?%*:|"<>]/g, '_');
    const downloadName = cleanTitle.toLowerCase().endsWith(ext.toLowerCase()) ? cleanTitle : cleanTitle + ext;
    res.download(filePath, downloadName);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error downloading document.' });
  }
});

// DELETE /api/documents/:id - delete document
router.delete('/:id', authenticateToken, roleCheck(['captain', 'secretary', 'treasurer']), (req, res) => {
  try {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(req.params.id);
    if (!doc) {
      return res.status(404).json({ message: 'Document not found.' });
    }

    if (req.user.role === 'treasurer' && !doc.budget_item_id) {
      return res.status(403).json({ message: 'Treasurers can only delete supporting documents linked to a budget project.' });
    }

    const filePath = path.join(uploadsDir, doc.file_path);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    const linkedBudgetItemId = doc.budget_item_id;
    const deletedReqLabel = doc.requirement_label;
    db.prepare('DELETE FROM documents WHERE id = ?').run(req.params.id);

    if (linkedBudgetItemId) {
      if (deletedReqLabel) {
        const remainingForLabel = db.prepare(
          'SELECT COUNT(*) AS count FROM documents WHERE budget_item_id = ? AND LOWER(requirement_label) = LOWER(?)'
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

    logAudit(req.user.id, 'DOCUMENT_DELETE', 'documents', req.params.id, `Deleted document: ${doc.title}`, req.ip);

    res.json({ message: 'Document deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting document.' });
  }
});

// GET /api/documents/export-zip - Download all documents as a zip file (Admin only)
router.get('/export-zip', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  try {
    const docs = db.prepare('SELECT * FROM documents WHERE budget_item_id IS NULL').all();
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
