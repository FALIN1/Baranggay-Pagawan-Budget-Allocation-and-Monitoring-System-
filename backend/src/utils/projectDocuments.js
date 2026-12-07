const { db } = require('../db/database');

const DEFAULT_REQUIRED_DOCUMENTS = [
  'Project Proposal',
  'Program of Works / Cost Estimate'
];

/**
 * Normalizes required_documents into an array of { label: string, checked: boolean }.
 * When forceUnchecked is true (e.g. on project creation), all items start unchecked.
 */
function parseChecklist(raw, forceUnchecked = false) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        list = parsed;
      }
    } catch {
      list = String(raw).split(',').map(s => s.trim()).filter(Boolean);
    }
  }

  const seen = new Set();
  const normalized = [];

  for (const entry of list) {
    let label = '';
    let checked = false;

    if (typeof entry === 'string') {
      label = entry.trim();
      checked = false;
    } else if (entry && typeof entry === 'object' && entry.label) {
      label = String(entry.label).trim();
      checked = forceUnchecked ? false : Boolean(entry.checked);
    }

    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    normalized.push({
      label,
      checked: forceUnchecked ? false : checked
    });
  }

  return normalized;
}

function getProjectDocSummary(budgetItem) {
  const checklist = parseChecklist(budgetItem.required_documents, false);
  const attachedDocs = db.prepare(`
    SELECT d.*, u.full_name AS uploaded_by_name
    FROM documents d
    LEFT JOIN users u ON d.uploaded_by = u.id
    WHERE d.budget_item_id = ? AND COALESCE(d.is_archived, 0) = 0
    ORDER BY d.created_at DESC
  `).all(budgetItem.id);

  if (checklist.length === 0) {
    return {
      required_documents: [],
      checklist: [],
      attached_documents: attachedDocs,
      required_count: 0,
      checked_count: 0,
      uploaded_count: attachedDocs.length,
      missing_documents: [],
      documents_complete: false
    };
  }

  // Checklist item can only be checked when a physical supporting document file is attached
  const hydratedChecklist = checklist.map(item => {
    const targetLower = item.label.toLowerCase();
    const attached = attachedDocs.find(
      d => d.requirement_label && d.requirement_label.trim().toLowerCase() === targetLower
    );
    const isChecked = Boolean(attached);
    return {
      label: item.label,
      checked: isChecked,
      attached_document: attached || null
    };
  });

  const missingDocuments = hydratedChecklist.filter(i => !i.checked).map(i => i.label);
  const checkedCount = hydratedChecklist.filter(i => i.checked).length;
  const isComplete = hydratedChecklist.length > 0 && missingDocuments.length === 0;

  return {
    required_documents: hydratedChecklist.map(i => i.label),
    checklist: hydratedChecklist,
    attached_documents: attachedDocs,
    required_count: hydratedChecklist.length,
    checked_count: checkedCount,
    uploaded_count: checkedCount,
    missing_documents: missingDocuments,
    documents_complete: isComplete
  };
}

function syncBudgetItemDocumentStatus(budgetItemId) {
  if (!budgetItemId) return null;
  const item = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(budgetItemId);
  if (!item) return null;

  const summary = getProjectDocSummary(item);
  let nextStatus = item.status;

  if (summary.checklist.length > 0) {
    if (summary.documents_complete && item.status === 'pending_documents') {
      nextStatus = 'planned';
      db.prepare('UPDATE budget_items SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(nextStatus, item.id);
    } else if (!summary.documents_complete && item.status === 'planned') {
      nextStatus = 'pending_documents';
      db.prepare('UPDATE budget_items SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(nextStatus, item.id);
    }
  }

  return {
    ...summary,
    status: nextStatus
  };
}

module.exports = {
  DEFAULT_REQUIRED_DOCUMENTS,
  parseChecklist,
  getProjectDocSummary,
  syncBudgetItemDocumentStatus
};
