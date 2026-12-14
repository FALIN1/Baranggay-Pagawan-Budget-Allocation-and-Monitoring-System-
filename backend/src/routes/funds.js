const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { ROLES, getCreatorIdSet, redactCreatorMetadata } = require('../config/security');
const { getAllowedRoles } = require('../config/permissions');
const {
  round2,
  getFundAliases,
  ensureZeroCashFundBucket,
  syncFundLedger,
  computeAipFundingStatus,
  getApprovedAipYears,
  hasApprovedAipForYear
} = require('../utils/accounting');

const FINANCE_ADMIN_ROLES = getAllowedRoles('FUNDS_MANAGE');

// GET /api/funds/releases
router.get('/releases', authenticateToken, async (req, res) => {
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
      params.push(parseInt(year, 10));
      query += ` AND fr.fiscal_year = $${params.length}`;
    }
    query += ' ORDER BY fr.release_date DESC, fr.id DESC';
    const [creatorIds, rows] = await Promise.all([
      getCreatorIdSet(db),
      db.all(query, params)
    ]);
    res.json(rows.map((r) => redactCreatorMetadata(r, creatorIds, req.user.role)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving fund releases.' });
  }
});

// POST /api/funds/releases
router.post('/releases', authenticateToken, roleCheck(FINANCE_ADMIN_ROLES), async (req, res) => {
  const { funding_source, fiscal_year, amount, release_date, reference_number, remarks } = req.body;
  const yr = parseInt(fiscal_year, 10);
  const amt = round2(parseFloat(String(amount ?? '').replace(/,/g, '')));
  const cleanSource = funding_source ? String(funding_source).trim() : '';

  if (!cleanSource || !yr || !release_date || !Number.isFinite(amt) || amt <= 0) {
    return res.status(400).json({ message: 'Funding source, fiscal year, release date, and positive release amount are required.' });
  }
  if (!(await hasApprovedAipForYear(yr))) {
    return res.status(400).json({
      message: `No approved AIP found for FY ${yr}. Fund releases can only be recorded for fiscal years with an approved AIP.`
    });
  }

  try {
    if (reference_number && String(reference_number).trim()) {
      const dup = await db.get(
        'SELECT id FROM fund_releases WHERE LOWER(TRIM(reference_number)) = LOWER($1) AND fiscal_year = $2 LIMIT 1',
        [String(reference_number).trim(), yr]
      );
      if (dup) {
        return res.status(400).json({ message: `Duplicate fund release reference "${reference_number}" already exists for FY ${yr}.` });
      }
    }

    const { releaseId, fund } = await db.withTransaction(async (tx) => {
      const { fund: targetFund } = await ensureZeroCashFundBucket(cleanSource, yr, req.user.id, tx);
      const r = await tx.run(
        `INSERT INTO fund_releases (fund_id, funding_source, fiscal_year, amount, release_date, reference_number, remarks, recorded_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [
          targetFund.id,
          targetFund.fund_name,
          yr,
          amt,
          release_date,
          reference_number ? String(reference_number).trim() : '',
          remarks ? String(remarks).trim() : '',
          req.user.id
        ]
      );

      const synced = await syncFundLedger(targetFund.id, req.user.id, tx);
      return { releaseId: r.id, fund: synced };
    });

    await logAudit(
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

// GET /api/funds
router.get('/', authenticateToken, async (req, res) => {
  const { year, include_unapproved } = req.query;
  try {
    let query = 'SELECT f.*, u.full_name AS updated_by_name FROM fund_status f LEFT JOIN users u ON f.updated_by = u.id';
    const params = [];
    if (year) {
      params.push(parseInt(year, 10));
      query += ` WHERE f.fiscal_year = $${params.length}`;
    }
    query += ' ORDER BY f.fiscal_year DESC, f.id DESC';

    const [approvedYears, rawFunds, creatorIds] = await Promise.all([
      getApprovedAipYears(),
      db.all(query, params),
      getCreatorIdSet(db)
    ]);
    const approvedYearSet = new Set(approvedYears);

    const isResident = req.user.role === ROLES.RESIDENT;
    const funds = (isResident || String(include_unapproved || '').toLowerCase() !== 'true')
      ? rawFunds.filter(f => approvedYearSet.has(Number(f.fiscal_year)))
      : rawFunds;

    if (funds.length === 0) {
      return res.json([]);
    }

    const distinctYears = [...new Set(funds.map(f => Number(f.fiscal_year)).filter(Boolean))];
    const subRows = await db.all(
      'SELECT aip_year, status FROM aip_submissions WHERE aip_year = ANY($1::int[])',
      [distinctYears]
    );
    const subMap = new Map(subRows.map(s => [Number(s.aip_year), s.status]));
    const fundingStatusCache = new Map();

    const enrichedFunds = await Promise.all(
      funds.map(async (fund) => {
        const aliasList = getFundAliases(fund);
        const [syncedRow, agg] = await Promise.all([
          syncFundLedger(fund.id),
          db.get(
            `SELECT
               COALESCE(SUM(allocated_amount), 0) AS proposed_aip_allocated,
               COALESCE(SUM(CASE WHEN approval_status = 'Approved' THEN allocated_amount ELSE 0 END), 0) AS approved_aip_allocated,
               COUNT(id)::int AS aip_project_count
             FROM budget_items
             WHERE aip_year = $1
               AND status != 'cancelled'
               AND LOWER(TRIM(COALESCE(funding_source, ''))) = ANY($2::text[])`,
            [fund.fiscal_year, aliasList]
          )
        ]);

        const synced = syncedRow || fund;
        const proposedAipAllocated = round2(agg ? agg.proposed_aip_allocated : 0);
        const approvedAipAllocated = round2(agg ? agg.approved_aip_allocated : 0);
        const aipAllocated = approvedAipAllocated > 0 ? approvedAipAllocated : proposedAipAllocated;
        const aipProjectCount = agg ? Number(agg.aip_project_count) : 0;
        const totalAmt = round2(synced.total_amount);
        const remainingAllocation = round2(aipAllocated - round2(synced.used_amount));
        const cashUtilization = aipAllocated > 0 ? round2((round2(synced.used_amount) / aipAllocated) * 100) : 0;
        const unallocatedBalance = round2(totalAmt - approvedAipAllocated);
        const unfundedAipGap = round2(Math.max(0, approvedAipAllocated - totalAmt));
        const effectiveAipStatus = subMap.get(Number(fund.fiscal_year)) || (approvedAipAllocated > 0 ? 'Approved' : 'Draft');
        const fsKey = `${fund.fiscal_year}:${effectiveAipStatus}:${fund.fund_name || ''}`;
        if (!fundingStatusCache.has(fsKey)) {
          fundingStatusCache.set(fsKey, computeAipFundingStatus(fund.fiscal_year, effectiveAipStatus, fund.fund_name));
        }
        const fundingStatus = await fundingStatusCache.get(fsKey);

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
          funding_status: fundingStatus
        };
      })
    );

    res.json(enrichedFunds.map((f) => redactCreatorMetadata(f, creatorIds, req.user.role)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving fund status.' });
  }
});

// POST /api/funds
router.post('/', authenticateToken, roleCheck(FINANCE_ADMIN_ROLES), async (req, res) => {
  const { fund_name, opening_balance, total_amount, funding_type, fiscal_year } = req.body;
  const yr = parseInt(fiscal_year, 10) || new Date().getFullYear();
  const opening = round2(parseFloat(opening_balance ?? total_amount ?? 0));

  if (!fund_name || !funding_type || !yr) {
    return res.status(400).json({ message: 'Fund name, funding type, and fiscal year are required.' });
  }
  if (!Number.isFinite(opening) || opening < 0) {
    return res.status(400).json({ message: 'Opening fund balance must be 0 or greater.' });
  }
  if (!(await hasApprovedAipForYear(yr))) {
    return res.status(400).json({
      message: `No approved AIP found for FY ${yr}. Fund accounts can only be created for fiscal years with an approved AIP.`
    });
  }

  try {
    const duplicate = await db.get(
      'SELECT id FROM fund_status WHERE LOWER(fund_name) = LOWER($1) AND fiscal_year = $2',
      [String(fund_name).trim(), yr]
    );
    if (duplicate) {
      return res.status(400).json({ message: `Fund account "${fund_name}" already exists for FY ${yr}.` });
    }

    const newFundId = await db.withTransaction(async (tx) => {
      const result = await tx.run(
        `INSERT INTO fund_status (
           fund_name, total_amount, available_amount, used_amount,
           opening_balance, released_amount, received_amount,
           funding_type, fiscal_year, updated_by
         )
         VALUES ($1, $2, $3, 0, $4, 0, 0, $5, $6, $7)
         RETURNING id`,
        [String(fund_name).trim(), opening, opening, opening, String(funding_type).trim(), yr, req.user.id]
      );

      await syncFundLedger(result.id, req.user.id, tx);
      return result.id;
    });

    await logAudit(req.user.id, 'FUND_CREATE', 'fund_status', newFundId, `Created fund "${fund_name}" (Opening Balance: ₱${opening.toLocaleString()}) for FY ${yr}`, req.ip);
    res.status(201).json({ message: 'Fund account created successfully.', id: newFundId });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error creating fund.' });
  }
});

// PUT /api/funds/:id
router.put('/:id', authenticateToken, roleCheck(FINANCE_ADMIN_ROLES), async (req, res) => {
  const { fund_name, opening_balance, total_amount, funding_type, fiscal_year } = req.body;

  try {
    const fund = await db.get('SELECT * FROM fund_status WHERE id = $1', [req.params.id]);
    if (!fund) return res.status(404).json({ message: 'Fund not found.' });

    const nextOpening = opening_balance !== undefined
      ? round2(parseFloat(opening_balance))
      : (total_amount !== undefined ? round2(Math.max(0, parseFloat(total_amount) - (fund.received_amount || 0) - (fund.released_amount || 0))) : round2(fund.opening_balance || 0));

    if (!Number.isFinite(nextOpening) || nextOpening < 0) {
      return res.status(400).json({ message: 'Opening balance must be 0 or greater.' });
    }

    const synced = await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE fund_status
         SET fund_name = $1,
             opening_balance = $2,
             funding_type = $3,
             fiscal_year = $4,
             updated_by = $5,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $6`,
        [
          fund_name ? String(fund_name).trim() : fund.fund_name,
          nextOpening,
          funding_type ? String(funding_type).trim() : fund.funding_type,
          fiscal_year !== undefined ? parseInt(fiscal_year, 10) : fund.fiscal_year,
          req.user.id,
          fund.id
        ]
      );

      return syncFundLedger(fund.id, req.user.id, tx);
    });

    await logAudit(req.user.id, 'FUND_UPDATE', 'fund_status', fund.id, `Updated fund "${synced.fund_name}" (Opening: ₱${nextOpening.toLocaleString()}, Available: ₱${synced.available_amount.toLocaleString()})`, req.ip);
    res.json({ message: 'Fund updated and reconciled successfully.', fund: synced });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating fund.' });
  }
});

// DELETE /api/funds/:id
router.delete('/:id', authenticateToken, roleCheck(FINANCE_ADMIN_ROLES), async (req, res) => {
  try {
    const fund = await db.get('SELECT * FROM fund_status WHERE id = $1', [req.params.id]);
    if (!fund) return res.status(404).json({ message: 'Fund not found.' });

    const projRow = await db.get(
      `SELECT COUNT(*)::int AS cnt FROM budget_items
       WHERE aip_year = $1 AND LOWER(funding_source) = LOWER($2) AND status != 'cancelled'`,
      [fund.fiscal_year, fund.fund_name]
    );
    if (Number(projRow?.cnt || 0) > 0) {
      return res.status(400).json({ message: `Cannot delete "${fund.fund_name}" because ${projRow.cnt} AIP project(s) for FY ${fund.fiscal_year} reference it.` });
    }

    const synced = await syncFundLedger(fund.id);
    if ((synced.received_amount || 0) > 0 || (synced.released_amount || 0) > 0 || (synced.used_amount || 0) > 0) {
      return res.status(400).json({ message: `Cannot delete "${fund.fund_name}" because it has recorded income, fund releases, or expenditures.` });
    }

    await db.run('DELETE FROM fund_status WHERE id = $1', [req.params.id]);
    await logAudit(req.user.id, 'FUND_DELETE', 'fund_status', req.params.id, `Deleted unused fund: ${fund.fund_name} (FY ${fund.fiscal_year})`, req.ip);
    res.json({ message: 'Fund deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting fund.' });
  }
});

module.exports = router;
