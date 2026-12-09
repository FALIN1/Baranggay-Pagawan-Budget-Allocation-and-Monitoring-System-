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

/**
 * Resolves the target fund account name for an income category or explicit funding source.
 */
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

/**
 * Finds a matching fund_status row for a given funding source and fiscal year.
 */
function findFundRow(fundingSource, fiscalYear) {
  const yr = parseInt(fiscalYear, 10);
  const src = String(fundingSource || '').trim();
  if (!yr || !src) return null;

  let fund = db.prepare(`
    SELECT * FROM fund_status
    WHERE fiscal_year = ?
      AND (LOWER(fund_name) = LOWER(?) OR LOWER(funding_type) = LOWER(?))
    LIMIT 1
  `).get(yr, src, src);

  if (!fund && ['ira', 'nta', 'national tax allotment (nta)'].includes(src.toLowerCase())) {
    fund = db.prepare(`
      SELECT * FROM fund_status
      WHERE fiscal_year = ?
        AND (LOWER(fund_name) IN ('general fund', 'ira') OR LOWER(funding_type) IN ('general fund', 'ira'))
      LIMIT 1
    `).get(yr);
  }

  return fund || null;
}

/**
 * Ensures a zero-cash fund_status bucket exists for an AIP funding source (never adds fake cash!).
 */
function ensureZeroCashFundBucket(fundingSource, fiscalYear, userId) {
  const yr = parseInt(fiscalYear, 10);
  const src = String(fundingSource || 'General Fund').trim() || 'General Fund';
  let fund = findFundRow(src, yr);
  if (fund) return { fund, created: false };

  const res = db.prepare(`
    INSERT INTO fund_status (
      fund_name, total_amount, available_amount, used_amount,
      released_amount, received_amount, opening_balance,
      funding_type, fiscal_year, updated_by
    )
    VALUES (?, 0, 0, 0, 0, 0, 0, ?, ?, ?)
  `).run(src, src, yr, userId || null);

  fund = db.prepare('SELECT * FROM fund_status WHERE id = ?').get(res.lastInsertRowid);
  return { fund, created: true };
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

function getFundOwnCash(fund) {
  const aliasList = getFundAliases(fund);
  const placeholders = aliasList.map(() => '?').join(',');
  const receivedRow = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM income_records
    WHERE COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
      AND COALESCE(is_reversed, 0) = 0
      AND LOWER(COALESCE(NULLIF(TRIM(funding_source), ''), category)) IN (${placeholders})
  `).get(fund.fiscal_year, ...aliasList);

  const releasedRow = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM fund_releases
    WHERE (fund_id = ? OR (fiscal_year = ? AND LOWER(funding_source) IN (${placeholders})))
  `).get(fund.id, fund.fiscal_year, ...aliasList);

  const opening = round2(fund.opening_balance || 0);
  const received = round2(receivedRow.total);
  const released = round2(releasedRow.total);
  return {
    aliasList,
    placeholders,
    opening,
    received,
    released,
    totalCash: round2(opening + received + released)
  };
}

/**
 * Recomputes a fund_status ledger row deterministically from underlying posted transactions.
 * Statutory buckets with ₱0 dedicated cash draw from General Fund / NTA cash so General Fund
 * and Fund Status stay consistent with overall Fiscal Year cash.
 */
function syncFundLedger(fundId, userId = null) {
  const fund = db.prepare('SELECT * FROM fund_status WHERE id = ?').get(fundId);
  if (!fund) return null;

  const { aliasList, placeholders, opening, received, released, totalCash } = getFundOwnCash(fund);

  const expRow = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN e.status = 'approved' THEN e.amount ELSE 0 END), 0) AS approved_used,
      COALESCE(SUM(CASE WHEN e.status = 'pending' THEN e.amount ELSE 0 END), 0) AS pending_obligated
    FROM expenditure_records e
    LEFT JOIN budget_items b ON e.budget_item_id = b.id
    WHERE COALESCE(e.is_reversed, 0) = 0
      AND COALESCE(e.aip_year, b.aip_year, CAST(strftime('%Y', e.date) AS INTEGER)) = ?
      AND LOWER(COALESCE(NULLIF(TRIM(e.funding_source), ''), b.funding_source, 'General Fund')) IN (${placeholders})
  `).get(fund.fiscal_year, ...aliasList);

  const isGeneralFund = aliasList.includes('general fund') || aliasList.includes('ira');
  let used = round2(expRow.approved_used);
  let pendingObligated = round2(expRow.pending_obligated);
  let available;

  if (isGeneralFund) {
    // Include expenditures from statutory sub-funds in the same FY that have ₱0 dedicated cash
    const otherFunds = db.prepare('SELECT * FROM fund_status WHERE fiscal_year = ? AND id != ?').all(fund.fiscal_year, fund.id);
    const coveredByOwnCashAliases = new Set(aliasList);
    for (const other of otherFunds) {
      const own = getFundOwnCash(other);
      if (own.totalCash > 0) {
        for (const a of own.aliasList) coveredByOwnCashAliases.add(a);
      }
    }
    const coveredList = Array.from(coveredByOwnCashAliases);
    const notInPlaceholders = coveredList.map(() => '?').join(',');
    const overflowRow = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN e.status = 'approved' THEN e.amount ELSE 0 END), 0) AS approved_used,
        COALESCE(SUM(CASE WHEN e.status = 'pending' THEN e.amount ELSE 0 END), 0) AS pending_obligated
      FROM expenditure_records e
      LEFT JOIN budget_items b ON e.budget_item_id = b.id
      WHERE COALESCE(e.is_reversed, 0) = 0
        AND COALESCE(e.aip_year, b.aip_year, CAST(strftime('%Y', e.date) AS INTEGER)) = ?
        AND LOWER(COALESCE(NULLIF(TRIM(e.funding_source), ''), b.funding_source, 'General Fund')) NOT IN (${notInPlaceholders})
    `).get(fund.fiscal_year, ...coveredList);

    used = round2(used + (overflowRow.approved_used || 0));
    pendingObligated = round2(pendingObligated + (overflowRow.pending_obligated || 0));
    available = round2(totalCash - used);
  } else {
    if (totalCash === 0 && used > 0) {
      const gf = findFundRow('General Fund', fund.fiscal_year);
      const gfHasCash = gf && getFundOwnCash(gf).totalCash > 0;
      available = gfHasCash ? 0 : round2(totalCash - used);
    } else {
      available = round2(totalCash - used);
    }
  }

  db.prepare(`
    UPDATE fund_status
    SET received_amount = ?,
        released_amount = ?,
        total_amount = ?,
        used_amount = ?,
        available_amount = ?,
        updated_by = COALESCE(?, updated_by),
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(received, released, totalCash, used, available, userId, fund.id);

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

/**
 * Recomputes budget_items.used_amount deterministically from approved non-reversed expenditures.
 */
function syncBudgetItemUtilization(budgetItemId) {
  if (!budgetItemId) return null;
  const row = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'approved' THEN amount ELSE 0 END), 0) AS approved_used,
      COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0) AS pending_amount
    FROM expenditure_records
    WHERE budget_item_id = ? AND COALESCE(is_reversed, 0) = 0
  `).get(budgetItemId);

  const used = round2(row.approved_used);
  db.prepare('UPDATE budget_items SET used_amount = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(used, budgetItemId);

  return { used_amount: used, pending_amount: round2(row.pending_amount) };
}

/**
 * Single source of truth for Dashboard & Financial Reports calculations.
 */
function getFiscalYearFinancialSummary(year, quarter = null) {
  const yr = parseInt(year, 10) || new Date().getFullYear();
  const qtr = quarter ? parseInt(quarter, 10) : null;

  let monthFilterIncome = '';
  let monthFilterExp = '';
  let monthFilterRelease = '';
  const incomeParams = [yr];
  const expParams = [yr];
  const releaseParams = [yr];

  if (qtr && qtr >= 1 && qtr <= 4) {
    const qMap = { 1: ['01', '03'], 2: ['04', '06'], 3: ['07', '09'], 4: ['10', '12'] };
    const [startM, endM] = qMap[qtr];
    monthFilterIncome = " AND strftime('%m', date) BETWEEN ? AND ?";
    monthFilterExp = " AND strftime('%m', date) BETWEEN ? AND ?";
    monthFilterRelease = " AND strftime('%m', release_date) BETWEEN ? AND ?";
    incomeParams.push(startM, endM);
    expParams.push(startM, endM);
    releaseParams.push(startM, endM);
  }

  const incomeSum = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM income_records
    WHERE COALESCE(fiscal_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
      AND COALESCE(is_reversed, 0) = 0
      ${monthFilterIncome}
  `).get(...incomeParams);

  const releaseSum = db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS total
    FROM fund_releases
    WHERE fiscal_year = ? ${monthFilterRelease}
  `).get(...releaseParams);

  const budgetAgg = db.prepare(`
    SELECT
      COALESCE(SUM(allocated_amount), 0) AS total_proposed,
      COALESCE(SUM(CASE WHEN approval_status = 'Approved' THEN allocated_amount ELSE 0 END), 0) AS total_approved,
      COALESCE(SUM(COALESCE(original_allocated_amount, allocated_amount)), 0) AS total_original,
      COALESCE(SUM(used_amount), 0) AS project_used,
      COUNT(id) AS total_projects,
      COUNT(CASE WHEN approval_status = 'Approved' THEN 1 END) AS approved_projects,
      COUNT(CASE WHEN status = 'ongoing' THEN 1 END) AS active_projects
    FROM budget_items
    WHERE aip_year = ? AND status != 'cancelled'
  `).get(yr);

  const expAgg = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'approved' THEN amount ELSE 0 END), 0) AS total_approved_exp,
      COALESCE(SUM(CASE WHEN status = 'pending' THEN amount ELSE 0 END), 0) AS total_pending_exp,
      COUNT(CASE WHEN status = 'pending' THEN 1 END) AS pending_vouchers_count
    FROM expenditure_records
    WHERE COALESCE(aip_year, CAST(strftime('%Y', date) AS INTEGER)) = ?
      AND COALESCE(is_reversed, 0) = 0
      ${monthFilterExp}
  `).get(...expParams);

  const fundAgg = db.prepare(`
    SELECT
      COALESCE(SUM(opening_balance), 0) AS total_opening,
      COALESCE(SUM(total_amount), 0) AS total_fund_cash,
      COALESCE(SUM(available_amount), 0) AS total_available
    FROM fund_status
    WHERE fiscal_year = ?
  `).get(yr);

  const revAgg = db.prepare(`
    SELECT
      COUNT(CASE WHEN status IN ('Submitted', 'Under Review', 'Returned for Correction') THEN 1 END) AS pending_revisions_count,
      COUNT(CASE WHEN status = 'Approved' THEN 1 END) AS approved_revisions_count,
      COALESCE(SUM(CASE WHEN status = 'Approved' THEN difference_amount ELSE 0 END), 0) AS approved_revisions_delta
    FROM aip_budget_revisions
    WHERE aip_year = ?
  `).get(yr);

  const aipSub = db.prepare('SELECT * FROM aip_submissions WHERE aip_year = ?').get(yr);

  const actualIncomeReceived = round2(incomeSum.total);
  const totalReleasedFunds = round2(releaseSum.total);
  const openingBalances = round2(fundAgg.total_opening);
  const totalActualExpenditures = round2(expAgg.total_approved_exp);
  const pendingExpenditures = round2(expAgg.total_pending_exp);
  const approvedAipAllocation = round2(budgetAgg.total_approved);
  const totalProposedBudget = round2(budgetAgg.total_proposed);
  const originalAipAllocation = round2(budgetAgg.total_original);
  const actualAvailableFundBalance = round2(openingBalances + actualIncomeReceived + totalReleasedFunds - totalActualExpenditures);
  const remainingProjectAllocation = round2(approvedAipAllocation - round2(budgetAgg.project_used));
  const resolvedAipStatus = aipSub?.status || (budgetAgg.total_projects > 0 ? 'Draft' : 'Not Created');
  const aipFundingStatus = computeAipFundingStatus(yr, resolvedAipStatus);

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
    pendingVouchersCount: Number(expAgg.pending_vouchers_count || 0),
    remainingProjectAllocation,
    actualAvailableFundBalance,
    unobligatedFundBalance: round2(actualAvailableFundBalance - pendingExpenditures),
    totalProjects: Number(budgetAgg.total_projects || 0),
    approvedProjects: Number(budgetAgg.approved_projects || 0),
    activeProjects: Number(budgetAgg.active_projects || 0),
    pendingRevisionsCount: Number(revAgg.pending_revisions_count || 0),
    approvedRevisionsCount: Number(revAgg.approved_revisions_count || 0),
    approvedRevisionsDelta: round2(revAgg.approved_revisions_delta),
    aipStatus: resolvedAipStatus,
    aipFundingStatus
  };
}

/**
 * Computes AIP Funding Status strictly separately from AIP Approval Status and Expenditures.
 * Returns 'Released' if Approved and at least one valid fund_releases record exists,
 * 'Pending Release' if Approved without a fund release record, or null if not yet Approved.
 */
function computeAipFundingStatus(fiscalYear, aipApprovalStatus, fundingSource = null) {
  if (aipApprovalStatus !== 'Approved') return null;
  const yr = parseInt(fiscalYear, 10);
  if (!yr) return 'Pending Release';
  if (fundingSource && String(fundingSource).trim()) {
    const row = db.prepare(`
      SELECT COUNT(id) AS cnt, COALESCE(SUM(amount), 0) AS total
      FROM fund_releases
      WHERE fiscal_year = ? AND LOWER(TRIM(funding_source)) = LOWER(?) AND amount > 0
    `).get(yr, String(fundingSource).trim());
    if (row && Number(row.cnt) > 0 && Number(row.total) > 0) {
      return 'Released';
    }
    // Also check if a general/any FY fund release exists at FY level
    const yrRow = db.prepare('SELECT COUNT(id) AS cnt, COALESCE(SUM(amount), 0) AS total FROM fund_releases WHERE fiscal_year = ? AND amount > 0').get(yr);
    return (yrRow && Number(yrRow.cnt) > 0 && Number(yrRow.total) > 0) ? 'Released' : 'Pending Release';
  }
  const yrRow = db.prepare('SELECT COUNT(id) AS cnt, COALESCE(SUM(amount), 0) AS total FROM fund_releases WHERE fiscal_year = ? AND amount > 0').get(yr);
  return (yrRow && Number(yrRow.cnt) > 0 && Number(yrRow.total) > 0) ? 'Released' : 'Pending Release';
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
  findFundRow,
  ensureZeroCashFundBucket,
  syncFundLedger,
  syncBudgetItemUtilization,
  getFiscalYearFinancialSummary,
  computeAipFundingStatus,
  formatImplementationStatus,
  normalizeProjectDbStatus
};
