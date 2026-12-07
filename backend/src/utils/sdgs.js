const { db } = require('../db/database');
const { UN_SDGS } = require('./sdgConstants');

const VALID_SDG_IDS = new Set(UN_SDGS.map(s => s.id));

/**
 * Validate and deduplicate an array of SDG IDs (1..17).
 * Allows undefined, null, or empty array because SDG alignment is optional.
 */
function validateSdgIds(input) {
  if (input === undefined || input === null) {
    return { valid: true, provided: false, ids: [] };
  }
  if (!Array.isArray(input)) {
    return { valid: false, provided: true, ids: [], error: 'sdg_ids must be an array of SDG IDs (1 to 17).' };
  }

  const seen = new Set();
  const ids = [];

  for (const raw of input) {
    const parsed = typeof raw === 'number' ? raw : parseInt(String(raw), 10);
    if (!Number.isInteger(parsed) || String(parsed) !== String(raw).trim() && typeof raw !== 'number' || !VALID_SDG_IDS.has(parsed)) {
      return { valid: false, provided: true, ids: [], error: `Invalid SDG ID "${raw}". Valid SDG IDs are integers 1 through 17.` };
    }
    if (!seen.has(parsed)) {
      seen.add(parsed);
      ids.push(parsed);
    }
  }

  ids.sort((a, b) => a - b);
  return { valid: true, provided: true, ids };
}

/**
 * Replace all SDG alignments for a budget item inside the active transaction or standalone.
 */
function replaceProjectSdgs(budgetItemId, sdgIds) {
  const { ids } = validateSdgIds(sdgIds);
  db.prepare('DELETE FROM project_sdgs WHERE budget_item_id = ?').run(budgetItemId);
  if (ids.length === 0) return;

  const insertStmt = db.prepare('INSERT OR IGNORE INTO project_sdgs (budget_item_id, sdg_id) VALUES (?, ?)');
  for (const sdgId of ids) {
    insertStmt.run(budgetItemId, sdgId);
  }
}

/**
 * Batch-load aligned SDGs onto an array of budget_items.
 */
function attachSdgsToProjects(projects) {
  if (!Array.isArray(projects) || projects.length === 0) {
    return projects || [];
  }

  const ids = projects.map(p => p.id).filter(Boolean);
  if (ids.length === 0) {
    return projects.map(p => ({ ...p, sdgs: [], sdg_ids: [] }));
  }

  const placeholders = ids.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT ps.budget_item_id, s.id, s.number, s.name, s.color, s.icon
    FROM project_sdgs ps
    INNER JOIN sdgs s ON s.id = ps.sdg_id
    WHERE ps.budget_item_id IN (${placeholders})
    ORDER BY s.number ASC
  `).all(...ids);

  const byProject = new Map();
  for (const row of rows) {
    if (!byProject.has(row.budget_item_id)) {
      byProject.set(row.budget_item_id, []);
    }
    byProject.get(row.budget_item_id).push({
      id: row.id,
      number: row.number,
      name: row.name,
      color: row.color,
      icon: row.icon
    });
  }

  return projects.map(project => {
    const projectSdgs = byProject.get(project.id) || [];
    return {
      ...project,
      sdgs: projectSdgs,
      sdg_ids: projectSdgs.map(s => s.id)
    };
  });
}

/**
 * Compute real SDG statistics for a fiscal year (or all years when year is null/empty).
 * Overall barangay totals are computed directly from DISTINCT budget_items rows
 * so projects tagged with multiple SDGs are NEVER double-counted in the barangay total.
 */
function getSdgDashboardSummary(year) {
  const parsedYear = year ? parseInt(year, 10) : null;
  const hasYear = Number.isInteger(parsedYear) && parsedYear > 0;
  const yearParams = hasYear ? [parsedYear] : [];
  const biYearFilter = hasYear ? 'AND bi.aip_year = ?' : '';
  const plainYearWhere = hasYear ? 'WHERE aip_year = ?' : '';
  const approvedCond = "bi.approval_status = 'Approved' AND bi.status != 'cancelled'";
  const plainApprovedCond = "approval_status = 'Approved' AND status != 'cancelled'";

  const overallRow = db.prepare(`
    SELECT COUNT(id) AS total_projects, COALESCE(SUM(allocated_amount), 0) AS total_budget
    FROM budget_items
    ${plainYearWhere}
  `).get(...yearParams);

  const approvedOverallRow = db.prepare(`
    SELECT COUNT(id) AS approved_projects, COALESCE(SUM(allocated_amount), 0) AS approved_budget
    FROM budget_items
    WHERE ${plainApprovedCond} ${hasYear ? 'AND aip_year = ?' : ''}
  `).get(...yearParams);

  const alignedRow = db.prepare(`
    SELECT COUNT(DISTINCT bi.id) AS aligned_projects_count,
           COALESCE(SUM(bi.allocated_amount), 0) AS aligned_budget_total
    FROM budget_items bi
    WHERE EXISTS (SELECT 1 FROM project_sdgs ps WHERE ps.budget_item_id = bi.id)
      ${biYearFilter}
  `).get(...yearParams);

  const approvedAlignedRow = db.prepare(`
    SELECT COUNT(DISTINCT bi.id) AS aligned_projects_count,
           COALESCE(SUM(bi.allocated_amount), 0) AS aligned_budget_total
    FROM budget_items bi
    WHERE ${approvedCond}
      AND EXISTS (SELECT 1 FROM project_sdgs ps WHERE ps.budget_item_id = bi.id)
      ${biYearFilter}
  `).get(...yearParams);

  const sdgRows = db.prepare(`
    SELECT s.id, s.number, s.name, s.color, s.icon,
           COUNT(DISTINCT bi.id) AS project_count,
           COALESCE(SUM(bi.allocated_amount), 0) AS total_budget,
           COUNT(DISTINCT CASE WHEN ${approvedCond} THEN bi.id END) AS approved_project_count,
           COALESCE(SUM(CASE WHEN ${approvedCond} THEN bi.allocated_amount ELSE 0 END), 0) AS approved_budget
    FROM sdgs s
    LEFT JOIN project_sdgs ps ON ps.sdg_id = s.id
    LEFT JOIN budget_items bi ON bi.id = ps.budget_item_id ${biYearFilter}
    GROUP BY s.id, s.number, s.name, s.color, s.icon
    ORDER BY s.number ASC
  `).all(...yearParams);

  const activeSdgsCount = sdgRows.filter(r => r.project_count > 0).length;
  const approvedActiveSdgsCount = sdgRows.filter(r => r.approved_project_count > 0).length;

  return {
    year: hasYear ? parsedYear : null,
    overallTotalProjects: overallRow.total_projects || 0,
    overallTotalBudget: overallRow.total_budget || 0,
    alignedProjectsCount: alignedRow.aligned_projects_count || 0,
    alignedBudgetTotal: alignedRow.aligned_budget_total || 0,
    activeSdgsCount,
    approvedTotalProjects: approvedOverallRow.approved_projects || 0,
    approvedTotalBudget: approvedOverallRow.approved_budget || 0,
    approvedAlignedProjectsCount: approvedAlignedRow.aligned_projects_count || 0,
    approvedAlignedBudgetTotal: approvedAlignedRow.aligned_budget_total || 0,
    approvedActiveSdgsCount,
    sdgs: sdgRows
  };
}

module.exports = {
  UN_SDGS,
  validateSdgIds,
  replaceProjectSdgs,
  attachSdgsToProjects,
  getSdgDashboardSummary
};
