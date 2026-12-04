const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const {
  DEFAULT_REQUIRED_DOCUMENTS,
  parseChecklist,
  getProjectDocSummary,
  syncBudgetItemDocumentStatus
} = require('../utils/projectDocuments');
const {
  validateSdgIds,
  replaceProjectSdgs,
  attachSdgsToProjects
} = require('../utils/sdgs');

// GET /api/budget - list all budget items, prioritized so planned/complete-document projects appear at the top
router.get('/', authenticateToken, (req, res) => {
  const { department, status, year, search, sdg_id, approved_only } = req.query;

  try {
    let query = 'SELECT b.*, u.full_name AS created_by_name FROM budget_items b LEFT JOIN users u ON b.created_by = u.id WHERE 1=1';
    const params = [];

    if (department) {
      query += ' AND b.department = ?';
      params.push(department);
    }
    if (status) {
      query += ' AND b.status = ?';
      params.push(status);
    }
    if (String(approved_only).toLowerCase() === 'true' || approved_only === '1') {
      query += " AND b.status IN ('planned', 'ongoing', 'completed')";
    }
    if (year) {
      query += ' AND b.aip_year = ?';
      params.push(parseInt(year, 10));
    }
    if (search) {
      query += ' AND (b.title LIKE ? OR b.description LIKE ? OR b.funding_source LIKE ?)';
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    if (sdg_id !== undefined && String(sdg_id).trim() !== '') {
      const sdgStr = String(sdg_id).trim().toLowerCase();
      if (sdgStr === 'none') {
        query += ' AND NOT EXISTS (SELECT 1 FROM project_sdgs ps WHERE ps.budget_item_id = b.id)';
      } else {
        const checkSdg = validateSdgIds([sdgStr]);
        if (!checkSdg.valid || checkSdg.ids.length !== 1) {
          return res.status(400).json({ message: 'Invalid sdg_id filter parameter. Must be 1 through 17 or "none".' });
        }
        query += ' AND EXISTS (SELECT 1 FROM project_sdgs ps WHERE ps.budget_item_id = b.id AND ps.sdg_id = ?)';
        params.push(checkSdg.ids[0]);
      }
    }

    query += `
      ORDER BY
        CASE
          WHEN b.status = 'planned' THEN 0
          WHEN b.status = 'ongoing' THEN 1
          WHEN b.status = 'completed' THEN 2
          WHEN b.status = 'pending_documents' THEN 3
          ELSE 4
        END ASC,
        b.aip_year DESC,
        b.updated_at DESC,
        b.id DESC
    `;

    const items = db.prepare(query).all(...params);

    const enriched = attachSdgsToProjects(items).map(item => {
      const docSummary = getProjectDocSummary(item);
      return {
        ...item,
        ...docSummary
      };
    });

    res.json(enriched);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget items.' });
  }
});

// GET /api/budget/summary - totals by department
router.get('/summary', authenticateToken, (req, res) => {
  const year = req.query.year || new Date().getFullYear();
  try {
    const summary = db.prepare(`
      SELECT 
        department,
        SUM(allocated_amount) AS total_allocated,
        SUM(used_amount) AS total_used,
        SUM(allocated_amount - used_amount) AS total_remaining,
        COUNT(id) AS project_count
      FROM budget_items
      WHERE aip_year = ?
      GROUP BY department
    `).all(parseInt(year, 10));
    
    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget summary.' });
  }
});

// GET /api/budget/:id - retrieve a single AIP project with doc checklist and aligned SDGs
router.get('/:id', authenticateToken, (req, res) => {
  try {
    const item = db.prepare('SELECT b.*, u.full_name AS created_by_name FROM budget_items b LEFT JOIN users u ON b.created_by = u.id WHERE b.id = ?').get(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Budget item not found.' });
    }
    const [withSdgs] = attachSdgsToProjects([item]);
    const summary = getProjectDocSummary(withSdgs);
    res.json({
      ...withSdgs,
      ...summary
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget item.' });
  }
});

// GET /api/budget/:id/documents - get supporting document checklist & uploads for a project
router.get('/:id/documents', authenticateToken, (req, res) => {
  try {
    const item = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Budget item not found.' });
    }
    const [withSdgs] = attachSdgsToProjects([item]);
    const summary = getProjectDocSummary(withSdgs);
    res.json({
      project: withSdgs,
      ...summary
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving project supporting documents.' });
  }
});

// Helper to build normalized checklist and sync Fund Status for newly inserted project(s)
function insertBudgetItemsWithSync(rows, yearNum, userId) {
  const insertStmt = db.prepare(`
    INSERT INTO budget_items (
      title, department, category, allocated_amount, used_amount, status,
      funding_source, aip_year, description, required_documents, created_by
    )
    VALUES (?, ?, ?, ?, 0, 'pending_documents', ?, ?, ?, ?, ?)
  `);
  const findFundStmt = db.prepare(`
    SELECT id, fund_name, total_amount
    FROM fund_status
    WHERE (LOWER(fund_name) = LOWER(?) OR LOWER(funding_type) = LOWER(?)) AND fiscal_year = ?
    LIMIT 1
  `);
  const insertFundStmt = db.prepare(`
    INSERT INTO fund_status (fund_name, total_amount, available_amount, used_amount, funding_type, fiscal_year, updated_by)
    VALUES (?, ?, ?, 0, ?, ?, ?)
  `);
  const touchFundStmt = db.prepare(`
    UPDATE fund_status SET updated_by = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
  `);

  const createdIds = [];
  let totalAllocation = 0;
  const fundingTotals = new Map();
  const syncedFunds = { created: [], updated: [] };

  const tx = db.transaction((entries) => {
    for (const row of entries) {
      const amt = parseFloat(row.allocated_amount);
      totalAllocation += amt;
      const sourceLabel = (row.funding_source && String(row.funding_source).trim()) || 'General Fund';
      const sourceKey = sourceLabel.toLowerCase();
      const existingGroup = fundingTotals.get(sourceKey);
      if (existingGroup) {
        existingGroup.amount += amt;
      } else {
        fundingTotals.set(sourceKey, { label: sourceLabel, amount: amt });
      }

      let checklist = parseChecklist(row.required_documents, true);
      if (checklist.length === 0) {
        checklist = DEFAULT_REQUIRED_DOCUMENTS.map(label => ({ label, checked: false }));
      }

      const result = insertStmt.run(
        String(row.title).trim(),
        row.department,
        row.category,
        amt,
        sourceLabel,
        yearNum,
        row.description ? String(row.description).trim() : '',
        JSON.stringify(checklist),
        userId
      );
      const newId = result.lastInsertRowid;
      createdIds.push(newId);

      if (row._validatedSdgIds && row._validatedSdgIds.length > 0) {
        replaceProjectSdgs(newId, row._validatedSdgIds);
      }
    }

    for (const { label, amount } of fundingTotals.values()) {
      const existingFund = findFundStmt.get(label, label, yearNum);
      if (!existingFund) {
        insertFundStmt.run(label, amount, amount, label, yearNum, userId);
        syncedFunds.created.push(label);
      } else {
        touchFundStmt.run(userId, existingFund.id);
        syncedFunds.updated.push(existingFund.fund_name);
      }
    }
  });

  tx(rows);
  return { createdIds, totalAllocation, syncedFunds };
}

// POST /api/budget - create a single AIP project (captain/treasurer)
router.post('/', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { title, department, category, allocated_amount, funding_source, aip_year, description, required_documents, sdg_ids } = req.body;
  const yearNum = parseInt(aip_year, 10);
  if (!yearNum || isNaN(yearNum)) {
    return res.status(400).json({ message: 'Valid Fiscal Year (AIP Year) is required.' });
  }
  if (!title || !String(title).trim()) {
    return res.status(400).json({ message: 'Project title is required.' });
  }
  if (!department || !category) {
    return res.status(400).json({ message: 'Department and category are required.' });
  }
  const amt = parseFloat(allocated_amount);
  if (isNaN(amt) || amt <= 0) {
    return res.status(400).json({ message: 'Allocated amount must be greater than 0.' });
  }

  const sdgValidation = validateSdgIds(sdg_ids);
  if (!sdgValidation.valid) {
    return res.status(400).json({ message: sdgValidation.error });
  }

  try {
    const { createdIds } = insertBudgetItemsWithSync(
      [{ title, department, category, allocated_amount: amt, funding_source, description, required_documents, _validatedSdgIds: sdgValidation.ids }],
      yearNum,
      req.user.id
    );
    const newId = createdIds[0];
    logAudit(req.user.id, 'BUDGET_CREATE', 'budget_items', newId, `Created AIP project: ${String(title).trim()} (FY ${yearNum})`, req.ip);
    res.status(201).json({
      message: 'AIP project created successfully.',
      id: newId,
      sdg_ids: sdgValidation.ids
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error creating AIP project.' });
  }
});

// POST /api/budget/bulk - create full Fiscal Year AIP with multiple projects in 1 go
// All required document checklist items start UNCHECKED (status = 'pending_documents')
router.post('/bulk', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { aip_year, items } = req.body;

  const yearNum = parseInt(aip_year, 10);
  if (!yearNum || isNaN(yearNum)) {
    return res.status(400).json({ message: 'Valid Fiscal Year (AIP Year) is required.' });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: 'Please include at least one project in the Annual Investment Program.' });
  }

  const normalizedItems = [];
  for (let i = 0; i < items.length; i++) {
    const row = items[i];
    if (!row.title || !String(row.title).trim()) {
      return res.status(400).json({ message: `Row ${i + 1}: Project title is required.` });
    }
    if (!row.department || !row.category) {
      return res.status(400).json({ message: `Row ${i + 1}: Department and category are required.` });
    }
    const amt = parseFloat(row.allocated_amount);
    if (isNaN(amt) || amt <= 0) {
      return res.status(400).json({ message: `Row ${i + 1}: Allocated amount must be greater than 0.` });
    }
    const sdgCheck = validateSdgIds(row.sdg_ids);
    if (!sdgCheck.valid) {
      return res.status(400).json({ message: `Row ${i + 1}: ${sdgCheck.error}` });
    }
    normalizedItems.push({ ...row, _validatedSdgIds: sdgCheck.ids });
  }

  try {
    const { createdIds, totalAllocation, syncedFunds } = insertBudgetItemsWithSync(normalizedItems, yearNum, req.user.id);

    logAudit(
      req.user.id,
      'BUDGET_BULK_CREATE',
      'budget_items',
      createdIds[0] || null,
      `Created FY ${yearNum} AIP with ${items.length} projects (Total: ₱${totalAllocation.toLocaleString()}) - Fund Status synced (${syncedFunds.created.length} created, ${syncedFunds.updated.length} matched)`,
      req.ip
    );

    res.status(201).json({
      message: `Saved FY ${yearNum} AIP with ${items.length} project(s) and synced Fund Status (${syncedFunds.created.length} fund account(s) created, ${syncedFunds.updated.length} updated). All required document checklist items start unchecked (Pending Documents).`,
      count: createdIds.length,
      ids: createdIds,
      totalAllocation,
      syncedFunds
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error creating bulk AIP budget items.' });
  }
});

// POST /api/budget/:id/checklist - add, check/uncheck, or remove a required document checklist item
router.post('/:id/checklist', authenticateToken, roleCheck(['captain', 'treasurer', 'secretary']), (req, res) => {
  const { action, label, checked } = req.body;

  if (!['add', 'toggle', 'remove'].includes(action)) {
    return res.status(400).json({ message: 'Invalid checklist action. Must be add, toggle, or remove.' });
  }
  if (!label || !String(label).trim()) {
    return res.status(400).json({ message: 'Checklist item label is required.' });
  }

  const trimmedLabel = String(label).trim();
  const targetLower = trimmedLabel.toLowerCase();

  try {
    const item = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Budget item not found.' });
    }

    let checklist = parseChecklist(item.required_documents, false);

    if (action === 'add') {
      if (checklist.some(c => c.label.toLowerCase() === targetLower)) {
        return res.status(400).json({ message: `"${trimmedLabel}" is already in this project's checklist.` });
      }
      // New checklist items always start unchecked
      checklist.push({ label: trimmedLabel, checked: false });
    } else if (action === 'toggle') {
      const idx = checklist.findIndex(c => c.label.toLowerCase() === targetLower);
      if (idx === -1) {
        return res.status(404).json({ message: 'Checklist item not found.' });
      }
      const nextChecked = checked !== undefined ? Boolean(checked) : !checklist[idx].checked;
      const attachedFile = db.prepare(
        'SELECT id FROM documents WHERE budget_item_id = ? AND LOWER(requirement_label) = LOWER(?) LIMIT 1'
      ).get(item.id, checklist[idx].label);

      if (nextChecked && !attachedFile) {
        return res.status(400).json({
          message: `Cannot check "${checklist[idx].label}" until a supporting document file is attached to it.`
        });
      }

      checklist[idx] = { ...checklist[idx], checked: nextChecked };
    } else if (action === 'remove') {
      if (checklist.length <= 1) {
        return res.status(400).json({ message: 'At least 1 required document checklist item must remain on a project.' });
      }
      checklist = checklist.filter(c => c.label.toLowerCase() !== targetLower);
    }

    db.prepare('UPDATE budget_items SET required_documents = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify(checklist), item.id);

    const summary = syncBudgetItemDocumentStatus(item.id);

    logAudit(
      req.user.id,
      'BUDGET_CHECKLIST_UPDATE',
      'budget_items',
      item.id,
      `Updated checklist (${action}: ${trimmedLabel}) for "${item.title}" -> status: ${summary.status}`,
      req.ip
    );

    res.json({
      message: summary.status === 'planned' && summary.documents_complete
        ? `Checklist complete! "${item.title}" is now PLANNED and moved to the top of the list.`
        : 'Required documents checklist updated.',
      summary
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating required documents checklist.' });
  }
});

// PUT /api/budget/:id/sdgs - replace SDG alignments for a budget item (treasurer/captain only)
router.put('/:id/sdgs', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const sdgValidation = validateSdgIds(req.body?.sdg_ids ?? []);
  if (!sdgValidation.valid) {
    return res.status(400).json({ message: sdgValidation.error });
  }

  try {
    const item = db.prepare('SELECT id, title FROM budget_items WHERE id = ?').get(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Budget item not found.' });
    }

    db.transaction(() => {
      replaceProjectSdgs(item.id, sdgValidation.ids);
      db.prepare('UPDATE budget_items SET updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(item.id);
    })();

    const [updated] = attachSdgsToProjects([item]);
    logAudit(req.user.id, 'BUDGET_SDG_UPDATE', 'project_sdgs', item.id, `Updated SDG alignments for "${item.title}": [${sdgValidation.ids.join(', ')}]`, req.ip);

    res.json({
      message: 'Project SDG alignments updated successfully.',
      sdgs: updated.sdgs,
      sdg_ids: updated.sdg_ids
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating project SDG alignments.' });
  }
});

// PUT /api/budget/:id - update budget item (treasurer/captain only)
router.put('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const {
    title, department, category, allocated_amount, used_amount,
    status, funding_source, aip_year, description, required_documents, sdg_ids
  } = req.body;

  const sdgValidation = validateSdgIds(sdg_ids);
  if (!sdgValidation.valid) {
    return res.status(400).json({ message: sdgValidation.error });
  }

  try {
    const item = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Budget item not found.' });
    }

    const existingChecklist = parseChecklist(item.required_documents, false);
    const checkedMap = new Map(existingChecklist.map(c => [c.label.toLowerCase(), c.checked]));

    let nextChecklist = existingChecklist;
    if (required_documents !== undefined) {
      const parsed = parseChecklist(required_documents, false);
      nextChecklist = parsed.map(entry => ({
        label: entry.label,
        checked: checkedMap.has(entry.label.toLowerCase()) ? checkedMap.get(entry.label.toLowerCase()) : entry.checked
      }));
    }

    const docSummary = getProjectDocSummary({
      ...item,
      required_documents: JSON.stringify(nextChecklist)
    });

    const requestedStatus = status || item.status;
    if (!['pending_documents', 'planned', 'ongoing', 'completed'].includes(requestedStatus)) {
      return res.status(400).json({ message: 'Invalid status. Allowed statuses are pending_documents, planned, ongoing, and completed.' });
    }
    if (['planned', 'ongoing', 'completed'].includes(requestedStatus) && !docSummary.documents_complete) {
      return res.status(400).json({
        message: `Cannot set status to "${requestedStatus}" until all required document checklist items are checked (${docSummary.checked_count}/${docSummary.required_count}). Missing: ${docSummary.missing_documents.join(', ')}.`
      });
    }

    const stmt = db.prepare(`
      UPDATE budget_items 
      SET title = ?, department = ?, category = ?, allocated_amount = ?, used_amount = ?,
          status = ?, funding_source = ?, aip_year = ?, description = ?, required_documents = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);

    db.transaction(() => {
      stmt.run(
        title || item.title,
        department || item.department,
        category || item.category,
        allocated_amount !== undefined ? allocated_amount : item.allocated_amount,
        used_amount !== undefined ? used_amount : item.used_amount,
        requestedStatus,
        funding_source || item.funding_source,
        aip_year !== undefined ? parseInt(aip_year, 10) : item.aip_year,
        description !== undefined ? description : item.description,
        JSON.stringify(nextChecklist),
        req.params.id
      );

      if (sdgValidation.provided) {
        replaceProjectSdgs(req.params.id, sdgValidation.ids);
      }
    })();

    syncBudgetItemDocumentStatus(req.params.id);

    const updatedItem = db.prepare('SELECT b.*, u.full_name AS created_by_name FROM budget_items b LEFT JOIN users u ON b.created_by = u.id WHERE b.id = ?').get(req.params.id);
    const [withSdgs] = attachSdgsToProjects(updatedItem ? [updatedItem] : []);
    const hydratedItem = withSdgs ? { ...withSdgs, ...getProjectDocSummary(withSdgs) } : null;

    logAudit(req.user.id, 'BUDGET_UPDATE', 'budget_items', req.params.id, `Updated budget item: ${title || item.title}`, req.ip);

    res.json({
      message: 'Budget item updated successfully.',
      sdgs: withSdgs?.sdgs || [],
      sdg_ids: withSdgs?.sdg_ids || [],
      item: hydratedItem
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating budget item.' });
  }
});

// DELETE /api/budget/:id - delete budget item (treasurer/captain only)
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  try {
    const item = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Budget item not found.' });
    }

    const expendituresCount = db.prepare('SELECT COUNT(*) AS count FROM expenditure_records WHERE budget_item_id = ?').get(req.params.id).count;
    if (expendituresCount > 0) {
      return res.status(400).json({ message: 'Cannot delete budget item because it has associated expenditures.' });
    }

    const projectDocs = db.prepare('SELECT file_path FROM documents WHERE budget_item_id = ?').all(req.params.id);

    db.transaction(() => {
      db.prepare('DELETE FROM documents WHERE budget_item_id = ?').run(req.params.id);
      db.prepare('DELETE FROM budget_items WHERE id = ?').run(req.params.id);
    })();

    const uploadsDir = path.join(__dirname, '../../uploads');
    for (const d of projectDocs) {
      const fpath = path.join(uploadsDir, d.file_path);
      if (fs.existsSync(fpath)) {
        try { fs.unlinkSync(fpath); } catch {}
      }
    }

    logAudit(req.user.id, 'BUDGET_DELETE', 'budget_items', req.params.id, `Deleted budget item: ${item.title}`, req.ip);

    res.json({ message: 'Budget item deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting budget item.' });
  }
});

module.exports = router;
