const { db } = require('../db/database');
const { sanitizeDocumentsForClient, SAFE_DOCUMENT_COLUMNS } = require('./documentSerializer');

const DEFAULT_REQUIRED_DOCUMENTS = [
  'Project Proposal',
  'Program of Works / Cost Estimate'
];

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
    let checklistOnly = false;

    if (typeof entry === 'string') {
      label = entry.trim();
      checked = false;
    } else if (entry && typeof entry === 'object' && entry.label) {
      label = String(entry.label).trim();
      checked = forceUnchecked ? false : Boolean(entry.checked);
      checklistOnly = Boolean(entry.checklist_only);
    }

    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    normalized.push({
      label,
      checked: forceUnchecked ? false : checked,
      ...(checklistOnly ? { checklist_only: true } : {})
    });
  }

  return normalized;
}

function buildDocSummaryFromDocs(budgetItem, attachedDocs) {
  const checklist = parseChecklist(budgetItem.required_documents, false);
  // STRICT ORIGINAL-CONTENT RULE: a quarantined (active-content) attachment
  // is preserved privately but is NOT a usable supporting document, so it
  // cannot satisfy a checklist item. (Safe documents are unaffected.)
  const usableDocs = (attachedDocs || []).filter((d) => !d.security_blocked);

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

  const checklistOnlyMode = checklist.length > 0 && checklist.every((i) => Boolean(i.checklist_only));

  const hydratedChecklist = checklist.map(item => {
    if (item.checklist_only || checklistOnlyMode) {
      return {
        label: item.label,
        checked: Boolean(item.checked),
        checklist_only: true,
        attached_document: null
      };
    }
    const targetLower = item.label.toLowerCase();
    const attached = usableDocs.find(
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
    checklist_only_mode: checklistOnlyMode,
    attached_documents: checklistOnlyMode ? [] : attachedDocs,
    required_count: hydratedChecklist.length,
    checked_count: checkedCount,
    uploaded_count: checklistOnlyMode ? 0 : checkedCount,
    missing_documents: missingDocuments,
    documents_complete: isComplete
  };
}

async function getProjectDocSummary(budgetItem) {
  const attachedDocs = await db.all(
    `SELECT ${SAFE_DOCUMENT_COLUMNS}, u.full_name AS uploaded_by_name
     FROM documents d
     LEFT JOIN users u ON d.uploaded_by = u.id
     WHERE d.budget_item_id = $1 AND COALESCE(d.is_archived, FALSE) = FALSE
     ORDER BY d.created_at DESC`,
    [budgetItem.id]
  );
  return buildDocSummaryFromDocs(budgetItem, sanitizeDocumentsForClient(attachedDocs));
}

/**
 * Bulk-loads attached documents for many budget items in a single SQL query
 * to eliminate N+1 query overhead.
 */
async function getProjectDocSummaryMap(budgetItems) {
  const map = new Map();
  if (!Array.isArray(budgetItems) || budgetItems.length === 0) return map;

  const ids = [...new Set(budgetItems.map(b => Number(b.id)).filter(Number.isFinite))].sort((a, b) => a - b);
  // Parameterized IN-list instead of `= ANY($1::int[])`: identical semantics
  // on PostgreSQL, and it also works under the pg-mem harness used by the
  // test suites (whose ANY(array) handling returns no rows). Values stay
  // bound parameters; only the $n placeholders are generated.
  const docs = ids.length > 0
    ? sanitizeDocumentsForClient(await db.all(
        `SELECT ${SAFE_DOCUMENT_COLUMNS}, u.full_name AS uploaded_by_name
         FROM documents d
         LEFT JOIN users u ON d.uploaded_by = u.id
         WHERE d.budget_item_id IN (${ids.map((_, idx) => `$${idx + 1}`).join(', ')}) AND COALESCE(d.is_archived, FALSE) = FALSE
         ORDER BY d.created_at DESC`,
        ids
      ))
    : [];

  const docsByItem = new Map();
  for (const doc of docs) {
    if (!docsByItem.has(doc.budget_item_id)) docsByItem.set(doc.budget_item_id, []);
    docsByItem.get(doc.budget_item_id).push(doc);
  }

  for (const item of budgetItems) {
    map.set(item.id, buildDocSummaryFromDocs(item, docsByItem.get(item.id) || []));
  }
  return map;
}

async function syncBudgetItemDocumentStatus(budgetItemId) {
  if (!budgetItemId) return null;
  const item = await db.get('SELECT * FROM budget_items WHERE id = $1', [budgetItemId]);
  if (!item) return null;

  const summary = await getProjectDocSummary(item);
  let nextStatus = item.status;

  if (summary.checklist.length > 0 && !summary.checklist_only_mode) {
    if (summary.documents_complete && item.status === 'pending_documents') {
      nextStatus = 'planned';
      await db.run(
        'UPDATE budget_items SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [nextStatus, item.id]
      );
    } else if (!summary.documents_complete && item.status === 'planned') {
      nextStatus = 'pending_documents';
      await db.run(
        'UPDATE budget_items SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [nextStatus, item.id]
      );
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
  getProjectDocSummaryMap,
  syncBudgetItemDocumentStatus
};
