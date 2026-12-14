const { db } = require('../db/database');

function round2(n) {
  const r = Math.round((Number(n) || 0) * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

function parseMoneyAmount(val) {
  if (typeof val === 'number') return round2(val);
  const raw = String(val ?? '').replace(/,/g, '').trim();
  const num = parseFloat(raw);
  return Number.isFinite(num) ? round2(num) : NaN;
}

function resolveFundingSource(category, explicitFundingSource) {
  if (explicitFundingSource && String(explicitFundingSource).trim()) {
    return String(explicitFundingSource).trim();
  }
  const cat = String(category || '').trim();
  const lower = cat.toLowerCase();
  if (lower.includes('national tax allotment') || lower === 'nta' || lower === 'ira') {
    return 'General Fund';
  }
  if (lower.includes('special education') || lower === 'sef') return 'SEF';
  if (lower.includes('bdf')) return '20% BDF';
  if (lower.includes('bdrrmf') || lower.includes('calamity')) return 'BDRRMF 5%';
  if (lower.includes('sk')) return 'SK Fund 10%';
  return 'General Fund';
}

function getFundAliases(fund) {
  const aliases = new Set(
    [fund.fund_name, fund.funding_type]
      .filter(Boolean)
      .map(s => String(s).trim().toLowerCase())
  );
  if (aliases.has('general fund') || aliases.has('ira')) {
    aliases.add('general fund');
    aliases.add('ira');
    aliases.add('nta');
    aliases.add('national tax allotment (nta)');
  }
  return Array.from(aliases);
}

async function findFundRow(fundingSource, fiscalYear, executor = db) {
  const yr = parseInt(fiscalYear, 10);
  const src = String(fundingSource || '').trim();
  if (!yr || !src) return null;

  let fund = await executor.get(
    `SELECT * FROM fund_status
     WHERE fiscal_year = $1
       AND (LOWER(fund_name) = LOWER($2) OR LOWER(funding_type) = LOWER($2))
     ORDER BY id ASC LIMIT 1`,
    [yr, src]
  );

  if (!fund) {
    const resolved = resolveFundingSource(src);
    fund = await executor.get(
      `SELECT * FROM fund_status
       WHERE fiscal_year = $1
         AND (LOWER(fund_name) = LOWER($2) OR LOWER(funding_type) = LOWER($2))
       ORDER BY id ASC LIMIT 1`,
      [yr, resolved]
    );
  }
  return fund || null;
}

async function ensureZeroCashFundBucket(fundingSource, fiscalYear, userId = null, executor = db) {
  const yr = parseInt(fiscalYear, 10);
  const src = resolveFundingSource(fundingSource, fundingSource);
  let fund = await findFundRow(src, yr, executor);
  if (fund) return { fund, created: false };

  const res = await executor.run(
    `INSERT INTO fund_status (
      fund_name, total_amount, available_amount, used_amount,
      opening_balance, released_amount, received_amount,
      funding_type, fiscal_year, updated_by
    )
    VALUES ($1, 0, 0, 0, 0, 0, 0, $2, $3, $4)
    RETURNING *`,
    [src, src, yr, userId || null]
  );

  fund = res.rows[0];
  return { fund, created: true };
}

async function getFundOwnCash(fund, executor = db) {
  const aliasList = getFundAliases(fund);
  const [receivedRow, releasedRow] = await Promise.all([
    executor.get(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM income_records
       WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
         AND COALESCE(is_reversed, FALSE) = FALSE
         AND LOWER(COALESCE(NULLIF(TRIM(funding_source), ''), category)) = ANY($2::text[])`,
      [fund.fiscal_year, aliasList]
    ),
    executor.get(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM fund_releases
       WHERE (fund_id = $1 OR (fiscal_year = $2 AND LOWER(funding_source) = ANY($3::text[])))`,
      [fund.id, fund.fiscal_year, aliasList]
    )
  ]);

  const opening = round2(fund.opening_balance || 0);
  const received = round2(receivedRow?.total || 0);
  const released = round2(releasedRow?.total || 0);
  return {
    aliasList,
    opening,
    received,
    released,
    totalCash: round2(opening + received + released)
  };
}

async function syncFundLedger(fundId, userId = null, executor = db) {
  const fund = await executor.get('SELECT * FROM fund_status WHERE id = $1', [fundId]);
  if (!fund) return null;

  const aliasList = getFundAliases(fund);
  const [receivedRow, releasedRow, expRow] = await Promise.all([
    executor.get(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM income_records
       WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
         AND COALESCE(is_reversed, FALSE) = FALSE
         AND LOWER(COALESCE(NULLIF(TRIM(funding_source), ''), category)) = ANY($2::text[])`,
      [fund.fiscal_year, aliasList]
    ),
    executor.get(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM fund_releases
       WHERE (fund_id = $1 OR (fiscal_year = $2 AND LOWER(funding_source) = ANY($3::text[])))`,
      [fund.id, fund.fiscal_year, aliasList]
    ),
    executor.get(
      `SELECT
         COALESCE(SUM(CASE WHEN e.status = 'approved' THEN e.amount ELSE 0 END), 0) AS approved_used,
         COALESCE(SUM(CASE WHEN e.status = 'pending' THEN e.amount ELSE 0 END), 0) AS pending_obligated
       FROM expenditure_records e
       LEFT JOIN budget_items b ON e.budget_item_id = b.id
       WHERE COALESCE(e.is_reversed, FALSE) = FALSE
         AND COALESCE(e.aip_year, b.aip_year, EXTRACT(YEAR FROM e.date)::int) = $1
         AND LOWER(COALESCE(NULLIF(TRIM(e.funding_source), ''), b.funding_source, 'General Fund')) = ANY($2::text[])`,
      [fund.fiscal_year, aliasList]
    )
  ]);

  const opening = round2(fund.opening_balance || 0);
  const received = round2(receivedRow?.total || 0);
  const released = round2(releasedRow?.total || 0);
  const totalCash = round2(opening + received + released);
  const used = round2(expRow?.approved_used || 0);
  const pendingObligated = round2(expRow?.pending_obligated || 0);
  const available = round2(totalCash - used);

  const alreadySynced =
    round2(fund.received_amount || 0) === received &&
    round2(fund.released_amount || 0) === released &&
    round2(fund.total_amount || 0) === totalCash &&
    round2(fund.used_amount || 0) === used &&
    round2(fund.available_amount || 0) === available &&
    !userId;

  if (!alreadySynced) {
    await executor.run(
      `UPDATE fund_status
       SET received_amount = $1,
           released_amount = $2,
           total_amount = $3,
           used_amount = $4,
           available_amount = $5,
           updated_by = COALESCE($6, updated_by),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $7`,
      [received, released, totalCash, used, available, userId, fund.id]
    );
  }

  return {
    ...fund,
    opening_balance: opening,
    received_amount: received,
    released_amount: released,
    total_amount: totalCash,
    used_amount: used,
    available_amount: available,
    pending_obligated: pendingObligated,
    unobligated_cash: round2(available - pendingObligated)
  };
}

async function syncBudgetItemUtilization(budgetItemId, executor = db) {
  if (!budgetItemId) return null;
  const row = await executor.get(
    `SELECT
       COALESCE(SUM(CASE WHEN status = 'approved' THEN amount ELSE 0 END), 0) AS approved_used,
       COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0) AS pending_amount
     FROM expenditure_records
     WHERE budget_item_id = $1 AND COALESCE(is_reversed, FALSE) = FALSE`,
    [budgetItemId]
  );

  const used = round2(row?.approved_used || 0);
  await executor.run(
    'UPDATE budget_items SET used_amount = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
    [used, budgetItemId]
  );

  return { used_amount: used, pending_amount: round2(row?.pending_amount || 0) };
}

async function computeAipFundingStatus(fiscalYear, aipApprovalStatus, fundingSource = null, executor = db) {
  if (aipApprovalStatus !== 'Approved') return null;
  const yr = parseInt(fiscalYear, 10);
  if (!yr) return 'Pending Release';

  if (fundingSource && String(fundingSource).trim()) {
    const src = String(fundingSource).trim();
    const srcLower = src.toLowerCase();
    const isGf = srcLower === 'general fund' || srcLower === 'gf';
    const [relRow, incRow, ntaRow] = await Promise.all([
      executor.get(
        `SELECT COUNT(id)::int AS cnt, COALESCE(SUM(amount), 0) AS total
         FROM fund_releases
         WHERE fiscal_year = $1 AND LOWER(TRIM(funding_source)) = LOWER($2) AND amount > 0`,
        [yr, src]
      ),
      executor.get(
        `SELECT COUNT(id)::int AS cnt, COALESCE(SUM(amount), 0) AS total
         FROM income_records
         WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
           AND COALESCE(is_reversed, FALSE) = FALSE
           AND amount > 0
           AND (
             LOWER(TRIM(COALESCE(funding_source, ''))) = LOWER($2)
             OR LOWER(TRIM(COALESCE(category, ''))) = LOWER($2)
           )`,
        [yr, src]
      ),
      isGf
        ? executor.get(
            `SELECT COUNT(id)::int AS cnt, COALESCE(SUM(amount), 0) AS total
             FROM income_records
             WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
               AND COALESCE(is_reversed, FALSE) = FALSE
               AND amount > 0
               AND (
                 LOWER(TRIM(COALESCE(category, ''))) LIKE '%national tax allotment%'
                 OR LOWER(TRIM(COALESCE(category, ''))) = 'nta'
                 OR LOWER(TRIM(COALESCE(funding_source, ''))) = 'general fund'
               )`,
            [yr]
          )
        : Promise.resolve(null)
    ]);

    if (relRow && Number(relRow.cnt) > 0 && Number(relRow.total) > 0) return 'Released';
    if (incRow && Number(incRow.cnt) > 0 && Number(incRow.total) > 0) return 'Released';
    if (isGf && ntaRow && Number(ntaRow.cnt) > 0 && Number(ntaRow.total) > 0) return 'Released';
    return 'Pending Release';
  }

  const [yrRelRow, yrIncRow] = await Promise.all([
    executor.get(
      'SELECT COUNT(id)::int AS cnt, COALESCE(SUM(amount), 0) AS total FROM fund_releases WHERE fiscal_year = $1 AND amount > 0',
      [yr]
    ),
    executor.get(
      `SELECT COUNT(id)::int AS cnt, COALESCE(SUM(amount), 0) AS total
       FROM income_records
       WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
         AND COALESCE(is_reversed, FALSE) = FALSE
         AND amount > 0`,
      [yr]
    )
  ]);
  if ((yrRelRow && Number(yrRelRow.cnt) > 0 && Number(yrRelRow.total) > 0) ||
      (yrIncRow && Number(yrIncRow.cnt) > 0 && Number(yrIncRow.total) > 0)) {
    return 'Released';
  }
  return 'Pending Release';
}

async function getFiscalYearFinancialSummary(year, quarter = null, department = null) {
  const yr = parseInt(year, 10) || new Date().getFullYear();
  const qtr = quarter ? parseInt(quarter, 10) : null;
  const dept = department && String(department).trim() ? String(department).trim() : null;

  let monthFilterIncome = '';
  let monthFilterExp = '';
  let monthFilterRelease = '';
  const incomeParams = [yr];
  const expParams = [yr];
  const releaseParams = [yr];
  const budgetParams = [yr];

  if (qtr && qtr >= 1 && qtr <= 4) {
    const qMap = { 1: [1, 3], 2: [4, 6], 3: [7, 9], 4: [10, 12] };
    const [startM, endM] = qMap[qtr];
    incomeParams.push(startM, endM);
    monthFilterIncome = ` AND EXTRACT(MONTH FROM date)::int BETWEEN $${incomeParams.length - 1} AND $${incomeParams.length}`;
    expParams.push(startM, endM);
    monthFilterExp = ` AND EXTRACT(MONTH FROM date)::int BETWEEN $${expParams.length - 1} AND $${expParams.length}`;
    releaseParams.push(startM, endM);
    monthFilterRelease = ` AND EXTRACT(MONTH FROM release_date)::int BETWEEN $${releaseParams.length - 1} AND $${releaseParams.length}`;
  }

  let deptFilterIncome = '';
  let deptFilterExp = '';
  let deptFilterBudget = '';
  if (dept) {
    incomeParams.push(dept);
    deptFilterIncome = ` AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(TRIM($${incomeParams.length}))`;
    expParams.push(dept);
    deptFilterExp = ` AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(TRIM($${expParams.length}))`;
    budgetParams.push(dept);
    deptFilterBudget = ` AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(TRIM($${budgetParams.length}))`;
  }

  const [incomeSum, releaseSum, budgetAgg, expAgg, fundAgg, revAgg, aipSub] = await Promise.all([
    db.get(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM income_records
       WHERE COALESCE(fiscal_year, EXTRACT(YEAR FROM date)::int) = $1
         AND COALESCE(is_reversed, FALSE) = FALSE
         ${monthFilterIncome}
         ${deptFilterIncome}`,
      incomeParams
    ),
    dept
      ? Promise.resolve({ total: 0 })
      : db.get(
          `SELECT COALESCE(SUM(amount), 0) AS total
           FROM fund_releases
           WHERE fiscal_year = $1 ${monthFilterRelease}`,
          releaseParams
        ),
    db.get(
      `SELECT
         COALESCE(SUM(allocated_amount), 0) AS total_proposed,
         COALESCE(SUM(CASE WHEN approval_status = 'Approved' THEN allocated_amount ELSE 0 END), 0) AS total_approved,
         COALESCE(SUM(COALESCE(original_allocated_amount, allocated_amount)), 0) AS total_original,
         COALESCE(SUM(used_amount), 0) AS project_used,
         COUNT(id)::int AS total_projects,
         COUNT(CASE WHEN approval_status = 'Approved' THEN 1 END)::int AS approved_projects,
         COUNT(CASE WHEN status = 'ongoing' THEN 1 END)::int AS active_projects
       FROM budget_items
       WHERE aip_year = $1 AND status != 'cancelled' ${deptFilterBudget}`,
      budgetParams
    ),
    db.get(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'approved' THEN amount ELSE 0 END), 0) AS total_approved_exp,
         COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0) AS total_pending_exp,
         COUNT(CASE WHEN status = 'pending' THEN 1 END)::int AS pending_vouchers_count
       FROM expenditure_records
       WHERE COALESCE(aip_year, EXTRACT(YEAR FROM date)::int) = $1
         AND COALESCE(is_reversed, FALSE) = FALSE
         ${monthFilterExp}
         ${deptFilterExp}`,
      expParams
    ),
    dept
      ? Promise.resolve({ total_opening: 0, total_fund_cash: 0, total_available: 0 })
      : db.get(
          `SELECT
             COALESCE(SUM(opening_balance), 0) AS total_opening,
             COALESCE(SUM(total_amount), 0) AS total_fund_cash,
             COALESCE(SUM(available_amount), 0) AS total_available
           FROM fund_status
           WHERE fiscal_year = $1`,
          [yr]
        ),
    db.get(
      `SELECT
         COUNT(CASE WHEN status IN ('Submitted', 'Under Review', 'Returned for Correction') THEN 1 END)::int AS pending_revisions_count,
         COUNT(CASE WHEN status = 'Approved' THEN 1 END)::int AS approved_revisions_count,
         COALESCE(SUM(CASE WHEN status = 'Approved' THEN difference_amount ELSE 0 END), 0) AS approved_revisions_delta
       FROM aip_budget_revisions
       WHERE aip_year = $1`,
      [yr]
    ),
    db.get('SELECT * FROM aip_submissions WHERE aip_year = $1', [yr])
  ]);

  const actualIncomeReceived = round2(incomeSum?.total || 0);
  const totalReleasedFunds = round2(releaseSum?.total || 0);
  const openingBalances = round2(fundAgg?.total_opening || 0);
  const totalActualExpenditures = round2(expAgg?.total_approved_exp || 0);
  const pendingExpenditures = round2(expAgg?.total_pending_exp || 0);
  const approvedAipAllocation = round2(budgetAgg?.total_approved || 0);
  const totalProposedBudget = round2(budgetAgg?.total_proposed || 0);
  const originalAipAllocation = round2(budgetAgg?.total_original || 0);
  const actualAvailableFundBalance = round2(openingBalances + actualIncomeReceived + totalReleasedFunds - totalActualExpenditures);
  const remainingProjectAllocation = round2(approvedAipAllocation - round2(budgetAgg?.project_used || 0));
  const resolvedAipStatus = aipSub?.status || (Number(budgetAgg?.total_projects || 0) > 0 ? 'Draft' : 'Not Created');
  const aipFundingStatus =
    resolvedAipStatus === 'Approved' && !qtr && !dept && (totalReleasedFunds > 0 || actualIncomeReceived > 0)
      ? 'Released'
      : await computeAipFundingStatus(yr, resolvedAipStatus);

  return {
    year: yr,
    quarter: qtr || null,
    actualIncomeReceived,
    totalReleasedFunds,
    openingBalances,
    approvedAipAllocation,
    totalProposedBudget,
    originalAipAllocation,
    totalActualExpenditures,
    pendingExpenditures,
    pendingVouchersCount: Number(expAgg?.pending_vouchers_count || 0),
    remainingProjectAllocation,
    actualAvailableFundBalance,
    unobligatedFundBalance: round2(actualAvailableFundBalance - pendingExpenditures),
    totalProjects: Number(budgetAgg?.total_projects || 0),
    approvedProjects: Number(budgetAgg?.approved_projects || 0),
    activeProjects: Number(budgetAgg?.active_projects || 0),
    pendingRevisionsCount: Number(revAgg?.pending_revisions_count || 0),
    approvedRevisionsCount: Number(revAgg?.approved_revisions_count || 0),
    approvedRevisionsDelta: round2(revAgg?.approved_revisions_delta || 0),
    aipStatus: resolvedAipStatus,
    aipFundingStatus
  };
}

async function hasApprovedAipForYear(year, executor = db) {
  const yr = parseInt(year, 10);
  if (!yr || Number.isNaN(yr)) return false;
  const sub = await executor.get('SELECT status FROM aip_submissions WHERE aip_year = $1', [yr]);
  if (sub) {
    return String(sub.status || '').trim().toLowerCase() === 'approved';
  }
  const approvedItem = await executor.get(
    `SELECT 1 FROM budget_items
     WHERE aip_year = $1 AND status != 'cancelled' AND LOWER(TRIM(COALESCE(approval_status, ''))) = 'approved'
     LIMIT 1`,
    [yr]
  );
  return Boolean(approvedItem);
}

async function getApprovedAipYears(executor = db) {
  const rows = await executor.all(
    `SELECT DISTINCT yr FROM (
       SELECT aip_year AS yr FROM aip_submissions WHERE LOWER(TRIM(COALESCE(status, ''))) = 'approved'
       UNION
       SELECT b.aip_year AS yr
       FROM budget_items b
       LEFT JOIN aip_submissions s ON s.aip_year = b.aip_year
       WHERE b.aip_year IS NOT NULL
         AND b.status != 'cancelled'
         AND LOWER(TRIM(COALESCE(b.approval_status, ''))) = 'approved'
         AND s.id IS NULL
     ) t
     WHERE yr IS NOT NULL
     ORDER BY yr DESC`
  );
  return Array.from(new Set(rows.map(r => Number(r.yr)).filter(n => Number.isFinite(n) && n > 0))).sort((a, b) => b - a);
}

function formatImplementationStatus(dbStatus) {
  if (dbStatus === 'ongoing') return 'Ongoing';
  if (dbStatus === 'completed') return 'Completed';
  return 'Not Yet Started';
}

function normalizeProjectDbStatus(inputStatus) {
  const s = String(inputStatus || '').trim();
  const lower = s.toLowerCase();
  if (lower === 'not yet started' || lower === 'planned') return 'planned';
  if (lower === 'ongoing') return 'ongoing';
  if (lower === 'completed') return 'completed';
  if (lower === 'pending_documents' || lower === 'cancelled') return lower;
  return s;
}

module.exports = {
  round2,
  parseMoneyAmount,
  resolveFundingSource,
  getFundAliases,
  findFundRow,
  ensureZeroCashFundBucket,
  syncFundLedger,
  syncBudgetItemUtilization,
  getFiscalYearFinancialSummary,
  computeAipFundingStatus,
  hasApprovedAipForYear,
  getApprovedAipYears,
  formatImplementationStatus,
  normalizeProjectDbStatus
};
