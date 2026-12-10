const { db } = require('../db/database');
const { UN_SDGS } = require('./sdgConstants');

const VALID_SDG_IDS = new Set(UN_SDGS.map(s => s.id));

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
    if (!Number.isInteger(parsed) || (typeof raw !== 'number' && String(parsed) !== String(raw).trim()) || !VALID_SDG_IDS.has(parsed)) {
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

async function replaceProjectSdgs(budgetItemId, sdgIds, executor = db) {
  const { ids } = validateSdgIds(sdgIds);
  await executor.run('DELETE FROM project_sdgs WHERE budget_item_id = $1', [budgetItemId]);
  if (ids.length === 0) return;

  for (const sdgId of ids) {
    await executor.run(
      'INSERT INTO project_sdgs (budget_item_id, sdg_id) VALUES ($1, $2) ON CONFLICT (budget_item_id, sdg_id) DO NOTHING',
      [budgetItemId, sdgId]
    );
  }
}

async function attachSdgsToProjects(projects) {
  if (!Array.isArray(projects) || projects.length === 0) {
    return projects || [];
  }

  const ids = projects.map(p => Number(p.id)).filter(Boolean);
  if (ids.length === 0) {
    return projects.map(p => ({ ...p, sdgs: [], sdg_ids: [] }));
  }

  const rows = await db.all(
    `SELECT ps.budget_item_id, s.id, s.number, s.name, s.color, s.icon
     FROM project_sdgs ps
     INNER JOIN sdgs s ON s.id = ps.sdg_id
     WHERE ps.budget_item_id = ANY($1::int[])
     ORDER BY s.number ASC`,
    [ids]
  );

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

async function getSdgDashboardSummary(year) {
  const parsedYear = year ? parseInt(year, 10) : null;
  const hasYear = Number.isInteger(parsedYear) && parsedYear > 0;
  const yearParams = hasYear ? [parsedYear] : [];
  const biYearFilter = hasYear ? 'AND bi.aip_year = $1' : '';
  const plainYearWhere = hasYear ? 'WHERE aip_year = $1' : '';
  const approvedCond = "bi.approval_status = 'Approved' AND bi.status != 'cancelled'";
  const plainApprovedCond = "approval_status = 'Approved' AND status != 'cancelled'";

  const overallRow = await db.get(
    `SELECT COUNT(id)::int AS total_projects, COALESCE(SUM(allocated_amount), 0) AS total_budget
     FROM budget_items
     ${plainYearWhere}`,
    yearParams
  );

  const approvedOverallRow = await db.get(
    `SELECT COUNT(id)::int AS approved_projects, COALESCE(SUM(allocated_amount), 0) AS approved_budget
     FROM budget_items
     WHERE ${plainApprovedCond} ${hasYear ? 'AND aip_year = $1' : ''}`,
    yearParams
  );

  const alignedRow = await db.get(
    `SELECT COUNT(DISTINCT bi.id)::int AS aligned_projects_count,
            COALESCE(SUM(bi.allocated_amount), 0) AS aligned_budget_total
     FROM budget_items bi
     WHERE bi.id IN (SELECT DISTINCT budget_item_id FROM project_sdgs)
       ${biYearFilter}`,
    yearParams
  );

  const approvedAlignedRow = await db.get(
    `SELECT COUNT(DISTINCT bi.id)::int AS aligned_projects_count,
            COALESCE(SUM(bi.allocated_amount), 0) AS aligned_budget_total
     FROM budget_items bi
     WHERE ${approvedCond}
       AND bi.id IN (SELECT DISTINCT budget_item_id FROM project_sdgs)
       ${biYearFilter}`,
    yearParams
  );

  const rawSdgJoins = await db.all(
    `SELECT s.id, s.number, s.name, s.color, s.icon,
            bi.id AS project_id, bi.allocated_amount, bi.approval_status, bi.status
     FROM sdgs s
     LEFT JOIN project_sdgs ps ON ps.sdg_id = s.id
     LEFT JOIN budget_items bi ON bi.id = ps.budget_item_id ${biYearFilter}
     ORDER BY s.number ASC`,
    yearParams
  );

  const sdgMap = new Map();
  for (const row of rawSdgJoins) {
    if (!sdgMap.has(row.id)) {
      sdgMap.set(row.id, {
        id: row.id,
        number: row.number,
        name: row.name,
        color: row.color,
        icon: row.icon,
        _projIds: new Set(),
        _appProjIds: new Set(),
        project_count: 0,
        total_budget: 0,
        approved_project_count: 0,
        approved_budget: 0
      });
    }
    const bucket = sdgMap.get(row.id);
    if (row.project_id && !bucket._projIds.has(row.project_id)) {
      bucket._projIds.add(row.project_id);
      bucket.project_count += 1;
      bucket.total_budget += Number(row.allocated_amount || 0);
      if (row.approval_status === 'Approved' && row.status !== 'cancelled') {
        bucket._appProjIds.add(row.project_id);
        bucket.approved_project_count += 1;
        bucket.approved_budget += Number(row.allocated_amount || 0);
      }
    }
  }
  const sdgRows = Array.from(sdgMap.values()).map(({ _projIds, _appProjIds, ...rest }) => rest);

  const activeSdgsCount = sdgRows.filter(r => Number(r.project_count) > 0).length;
  const approvedActiveSdgsCount = sdgRows.filter(r => Number(r.approved_project_count) > 0).length;

  return {
    year: hasYear ? parsedYear : null,
    overallTotalProjects: Number(overallRow?.total_projects || 0),
    overallTotalBudget: Number(overallRow?.total_budget || 0),
    alignedProjectsCount: Number(alignedRow?.aligned_projects_count || 0),
    alignedBudgetTotal: Number(alignedRow?.aligned_budget_total || 0),
    activeSdgsCount,
    approvedTotalProjects: Number(approvedOverallRow?.approved_projects || 0),
    approvedTotalBudget: Number(approvedOverallRow?.approved_budget || 0),
    approvedAlignedProjectsCount: Number(approvedAlignedRow?.aligned_projects_count || 0),
    approvedAlignedBudgetTotal: Number(approvedAlignedRow?.approved_budget_total || 0),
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
