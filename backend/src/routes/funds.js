const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const {
  round2,
  getFundAliases,
  ensureZeroCashFundBucket,
  syncFundLedger,
  computeAipFundingStatus,
  getApprovedAipYears,
  hasApprovedAipForYear
} = require('../utils/accounting');

// GET /api/funds/releases - list documented fund releases
router.get('/releases', authenticateToken, (req, res) => {
  const { year } = req.query;
  try {
    let query = `
      SELECT fr.*, u.full_name AS recorded_by_name
      FROM fund_releases fr
      LEFT JOIN users u ON fr.recorded_by = u.id
      WHERE 1=1
    `;
    const params = [];
    if (year) {
      query += ' AND fr.fiscal_year = ?';
      params.push(parseInt(year, 10));
    }
    query += ' ORDER BY fr.release_date DESC, fr.id DESC';
    res.json(db.prepare(query).all(...params));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving fund releases.' });
  }
});

// POST /api/funds/releases - record an actual fund release/allotment into a fund account
router.post('/releases', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { funding_source, fiscal_year, amount, release_date, reference_number, remarks } = req.body;
  const yr = parseInt(fiscal_year, 10);
  const amt = round2(parseFloat(String(amount ?? '').replace(/,/g, '')));
  const cleanSource = funding_source ? String(funding_source).trim() : '';

  if (!cleanSource || !yr || !release_date || !Number.isFinite(amt) || amt <= 0) {
    return res.status(400).json({ message: 'Funding source, fiscal year, release date, and positive release amount are required.' });
  }
  if (!hasApprovedAipForYear(yr)) {
    return res.status(400).json({
      message: `No approved AIP found for FY ${yr}. Fund releases can only be recorded for fiscal years with an approved AIP.`
    });
  }

  try {
    if (reference_number && String(reference_number).trim()) {
      const dup = db.prepare('SELECT id FROM fund_releases WHERE LOWER(TRIM(reference_number)) = LOWER(?) AND fiscal_year = ? LIMIT 1')
        .get(String(reference_number).trim(), yr);
      if (dup) {
        return res.status(400).json({ message: `Duplicate fund release reference "${reference_number}" already exists for FY ${yr}.` });
      }
    }

    const { releaseId, fund } = db.transaction(() => {
      const { fund: targetFund } = ensureZeroCashFundBucket(cleanSource, yr, req.user.id);
      const r = db.prepare(`
        INSERT INTO fund_releases (fund_id, funding_source, fiscal_year, amount, release_date, reference_number, remarks, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        targetFund.id,
        targetFund.fund_name,
        yr,
        amt,
        release_date,
        reference_number ? String(reference_number).trim() : '',
        remarks ? String(remarks).trim() : '',
        req.user.id
      );

      const synced = syncFundLedger(targetFund.id, req.user.id);
      return { releaseId: r.lastInsertRowid, fund: synced };
    })();

    logAudit(
      req.user.id,
      'FUND_RELEASE',
      'fund_releases',
      releaseId,
      `Recorded fund release of ₱${amt.toLocaleString()} into "${fund.fund_name}" (FY ${yr})${reference_number ? ` [Ref: ${reference_number}]` : ''}`,
      req.ip
    );

    res.status(201).json({
      message: `Fund release of ₱${amt.toLocaleString()} recorded and available cash balance updated.`,
      id: releaseId,
      fund
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error recording fund release.' });
  }
});

// GET /api/funds - list all funds with exact Cash vs Approved AIP vs Proposed AIP vs Obligated metrics
router.get('/', authenticateToken, (req, res) => {
  const { year, include_unapproved } = req.query;
  try {
    const approvedYears = getApprovedAipYears();
    const approvedYearSet = new Set(approvedYears);

    let query = 'SELECT f.*, u.full_name AS updated_by_name FROM fund_status f LEFT JOIN users u ON f.updated_by = u.id';
    const params = [];
    if (year) {
      query += ' WHERE f.fiscal_year = ?';
      params.push(parseInt(year, 10));
    }
    query += ' ORDER BY f.fiscal_year DESC, f.id DESC';
    let funds = db.prepare(query).all(...params);
    if (String(include_unapproved || '').toLowerCase() !== 'true') {
      funds = funds.filter(f => approvedYearSet.has(Number(f.fiscal_year)));
    }

    const enrichedFunds = funds.map(fund => {
      const synced = syncFundLedger(fund.id) || fund;
      const aliasList = getFundAliases(fund);
      const placeholders = aliasList.map(() => '?').join(',');
      const agg = db.prepare(`
        SELECT
          COALESCE(SUM(allocated_amount), 0) AS proposed_aip_allocated,
          COALESCE(SUM(CASE WHEN approval_status = 'Approved' THEN allocated_amount ELSE 0 END), 0) AS approved_aip_allocated,
          COUNT(id) AS aip_project_count
        FROM budget_items
        WHERE aip_year = ?
          AND status != 'cancelled'
          AND LOWER(TRIM(COALESCE(funding_source, ''))) IN (${placeholders})
      `).get(fund.fiscal_year, ...aliasList);

      const proposedAipAllocated = round2(agg ? agg.proposed_aip_allocated : 0);
      const approvedAipAllocated = round2(agg ? agg.approved_aip_allocated : 0);
      const aipAllocated = approvedAipAllocated > 0 ? approvedAipAllocated : proposedAipAllocated;
      const aipProjectCount = agg ? Number(agg.aip_project_count) : 0;
      const totalAmt = round2(synced.total_amount);
      const remainingAllocation = round2(aipAllocated - round2(synced.used_amount));
      const cashUtilization = aipAllocated > 0 ? round2((round2(synced.used_amount) / aipAllocated) * 100) : 0;
      const unallocatedBalance = round2(totalAmt - approvedAipAllocated);
      const unfundedAipGap = round2(Math.max(0, approvedAipAllocated - totalAmt));
      const aipSub = db.prepare('SELECT status FROM aip_submissions WHERE aip_year = ?').get(fund.fiscal_year);
      const effectiveAipStatus = aipSub?.status || (approvedAipAllocated > 0 ? 'Approved' : 'Draft');
      const fundingStatus = computeAipFundingStatus(fund.fiscal_year, effectiveAipStatus, fund.fund_name);

      return {
        ...fund,
        opening_balance: round2(synced.opening_balance),
        received_amount: round2(synced.received_amount),
        released_amount: round2(synced.released_amount),
        total_amount: totalAmt,
        available_amount: round2(synced.available_amount),
        used_amount: round2(synced.used_amount),
        pending_obligated: round2(synced.pending_obligated),
        unobligated_cash: round2(synced.unobligated_cash),
        proposed_aip_allocated: proposedAipAllocated,
        approved_aip_allocated: approvedAipAllocated,
        aip_allocated: aipAllocated,
        remaining_allocation: remainingAllocation,
        cash_utilization: cashUtilization,
        aip_project_count: aipProjectCount,
        unallocated_balance: unallocatedBalance,
        unfunded_aip_gap: unfundedAipGap,
        is_over_allocated: unallocatedBalance < 0,
        funding_status: fundingStatus
      };
    });

    res.json(enrichedFunds);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving funds.' });
  }
});

// POST /api/funds - create fund account (total_amount treated as documented opening balance, recalculated with actual income/expenditures)
router.post('/', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { fund_name, total_amount, opening_balance, funding_type, fiscal_year } = req.body;
  const yr = parseInt(fiscal_year, 10);
  const opening = round2(opening_balance !== undefined ? parseFloat(opening_balance) : parseFloat(total_amount || 0));

  if (!fund_name || !funding_type || !yr || isNaN(yr)) {
    return res.status(400).json({ message: 'Fund name, funding type, and valid fiscal year are required.' });
  }
  if (!Number.isFinite(opening) || opening < 0) {
    return res.status(400).json({ message: 'Opening fund balance must be 0 or greater.' });
  }
  if (!hasApprovedAipForYear(yr)) {
    return res.status(400).json({
      message: `No approved AIP found for FY ${yr}. Fund accounts can only be created for fiscal years with an approved AIP.`
    });
  }

  try {
    const duplicate = db.prepare('SELECT id FROM fund_status WHERE LOWER(fund_name) = LOWER(?) AND fiscal_year = ?')
      .get(String(fund_name).trim(), yr);
    if (duplicate) {
      return res.status(400).json({ message: `Fund account "${fund_name}" already exists for FY ${yr}.` });
    }

    const newFundId = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO fund_status (
          fund_name, total_amount, available_amount, used_amount,
          opening_balance, released_amount, received_amount,
          funding_type, fiscal_year, updated_by
        )
        VALUES (?, ?, ?, 0, ?, 0, 0, ?, ?, ?)
      `).run(String(fund_name).trim(), opening, opening, opening, String(funding_type).trim(), yr, req.user.id);

      syncFundLedger(result.lastInsertRowid, req.user.id);
      return result.lastInsertRowid;
    })();

    logAudit(req.user.id, 'FUND_CREATE', 'fund_status', newFundId, `Created fund "${fund_name}" (Opening Balance: ₱${opening.toLocaleString()}) for FY ${yr}`, req.ip);

    res.status(201).json({ message: 'Fund account created successfully.', id: newFundId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error creating fund.' });
  }
});

// PUT /api/funds/:id - update fund metadata / opening balance and recalculate cash ledger cleanly
router.put('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { fund_name, opening_balance, total_amount, funding_type, fiscal_year } = req.body;

  try {
    const fund = db.prepare('SELECT * FROM fund_status WHERE id = ?').get(req.params.id);
    if (!fund) {
      return res.status(404).json({ message: 'Fund not found.' });
    }

    const nextOpening = opening_balance !== undefined
      ? round2(parseFloat(opening_balance))
      : (total_amount !== undefined ? round2(Math.max(0, parseFloat(total_amount) - (fund.received_amount || 0) - (fund.released_amount || 0))) : round2(fund.opening_balance || 0));

    if (!Number.isFinite(nextOpening) || nextOpening < 0) {
      return res.status(400).json({ message: 'Opening balance must be 0 or greater.' });
    }

    const synced = db.transaction(() => {
      db.prepare(`
        UPDATE fund_status
        SET fund_name = ?,
            opening_balance = ?,
            funding_type = ?,
            fiscal_year = ?,
            updated_by = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        fund_name ? String(fund_name).trim() : fund.fund_name,
        nextOpening,
        funding_type ? String(funding_type).trim() : fund.funding_type,
        fiscal_year !== undefined ? parseInt(fiscal_year, 10) : fund.fiscal_year,
        req.user.id,
        fund.id
      );

      return syncFundLedger(fund.id, req.user.id);
    })();

    logAudit(req.user.id, 'FUND_UPDATE', 'fund_status', fund.id, `Updated fund "${synced.fund_name}" (Opening: ₱${nextOpening.toLocaleString()}, Available: ₱${synced.available_amount.toLocaleString()})`, req.ip);

    res.json({ message: 'Fund updated and reconciled successfully.', fund: synced });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating fund.' });
  }
});

// DELETE /api/funds/:id - delete fund (blocked if used by active AIP projects or recorded transactions)
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  try {
    const fund = db.prepare('SELECT * FROM fund_status WHERE id = ?').get(req.params.id);
    if (!fund) {
      return res.status(404).json({ message: 'Fund not found.' });
    }

    const projectUse = db.prepare(`
      SELECT COUNT(*) AS cnt FROM budget_items
      WHERE aip_year = ? AND LOWER(funding_source) = LOWER(?) AND status != 'cancelled'
    `).get(fund.fiscal_year, fund.fund_name).cnt;
    if (projectUse > 0) {
      return res.status(400).json({ message: `Cannot delete "${fund.fund_name}" because ${projectUse} AIP project(s) for FY ${fund.fiscal_year} reference it.` });
    }

    const synced = syncFundLedger(fund.id);
    if ((synced.received_amount || 0) > 0 || (synced.released_amount || 0) > 0 || (synced.used_amount || 0) > 0) {
      return res.status(400).json({ message: `Cannot delete "${fund.fund_name}" because it has recorded income, fund releases, or expenditures.` });
    }

    db.prepare('DELETE FROM fund_status WHERE id = ?').run(req.params.id);
    logAudit(req.user.id, 'FUND_DELETE', 'fund_status', req.params.id, `Deleted unused fund: ${fund.fund_name} (FY ${fund.fiscal_year})`, req.ip);

    res.json({ message: 'Fund deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting fund.' });
  }
});

module.exports = router;
