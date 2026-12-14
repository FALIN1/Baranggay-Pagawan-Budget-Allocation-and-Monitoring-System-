const express = require('express');
const router = express.Router();
const { db, logAudit } = require('../db/database');
const authenticateToken = require('../middleware/auth');
const roleCheck = require('../middleware/roleCheck');
const { ROLES, getCreatorIdSet, redactCreatorMetadata } = require('../config/security');
const { getAllowedRoles, hasPermission, requirePermission } = require('../config/permissions');
const {
  DEFAULT_REQUIRED_DOCUMENTS,
  parseChecklist,
  getProjectDocSummary,
  getProjectDocSummaryMap,
  syncBudgetItemDocumentStatus
} = require('../utils/projectDocuments');
const { sortByAipPriority } = require('../utils/aipPriority');
const {
  validateSdgIds,
  replaceProjectSdgs,
  attachSdgsToProjects
} = require('../utils/sdgs');
const {
  supportingUpload,
  SUPPORTING_ALLOWED_EXTS,
  scanFilesOrReject,
  saveTransactionAttachments,
  loadAttachmentsMap
} = require('../utils/attachments');
const {
  round2,
  ensureZeroCashFundBucket,
  findFundRow,
  syncFundLedger,
  computeAipFundingStatus,
  formatImplementationStatus,
  normalizeProjectDbStatus
} = require('../utils/accounting');

const FINANCE_ROLES = getAllowedRoles('AIP_DRAFT_MANAGE');
const STAFF_ROLES = getAllowedRoles('PROJECT_CHECKLIST_MANAGE');
const APPROVE_ROLES = getAllowedRoles('AIP_REVIEW_APPROVE');

async function notifyRoles(roles, message, type = 'info') {
  const targets = await db.all(
    "SELECT id FROM users WHERE role = ANY($1::text[]) AND status = 'active'",
    [roles]
  );
  for (const t of targets) {
    await db.run('INSERT INTO notifications (user_id, message, type) VALUES ($1, $2, $3)', [t.id, message, type]);
  }
}

async function computeAipMissingRequirements(aipYear) {
  const projects = await db.all(
    `SELECT * FROM budget_items
     WHERE aip_year = $1 AND status != 'cancelled'
     ORDER BY id ASC`,
    [aipYear]
  );

  const docMap = await getProjectDocSummaryMap(projects);
  const missingList = [];
  let totalOriginal = 0;
  let totalAllocated = 0;

  for (const p of projects) {
    totalOriginal += Number(p.original_allocated_amount ?? p.allocated_amount ?? 0);
    totalAllocated += Number(p.allocated_amount ?? 0);
    const summary = docMap.get(p.id) || { documents_complete: false, missing_documents: [] };
    if (!summary.documents_complete) {
      missingList.push({
        budget_item_id: p.id,
        title: p.title,
        department: p.department,
        missing_documents: summary.missing_documents.length > 0
          ? summary.missing_documents
          : ['Supporting Document Checklist Incomplete']
      });
    }
  }

  return {
    projects,
    projectCount: projects.length,
    totalOriginal: round2(totalOriginal),
    totalAllocated: round2(totalAllocated),
    missingCount: missingList.length,
    missingList
  };
}

async function ensureAipSubmissionHeader(aipYear, userId = null, executor = db) {
  const existing = await executor.get('SELECT * FROM aip_submissions WHERE aip_year = $1', [aipYear]);
  if (existing) return existing;

  const res = await executor.run(
    `INSERT INTO aip_submissions (aip_year, title, status, submitted_by)
     VALUES ($1, $2, 'Draft', $3)
     RETURNING *`,
    [aipYear, `FY ${aipYear} Annual Investment Program (AIP)`, userId]
  );
  return res.rows[0];
}

// GET /api/budget
router.get('/', authenticateToken, async (req, res) => {
  const { department, status, approval_status, year, search, sdg_id, approved_only } = req.query;

  try {
    let query = `
      SELECT b.*,
             COALESCE(b.original_allocated_amount, b.allocated_amount) AS original_allocated_amount,
             COALESCE(b.approval_status, 'Draft') AS approval_status,
             u.full_name AS created_by_name,
             u2.full_name AS approved_by_name
      FROM budget_items b
      LEFT JOIN users u ON b.created_by = u.id
      LEFT JOIN users u2 ON b.approved_by = u2.id
      WHERE 1=1
    `;
    const params = [];

    const isResident = req.user.role === ROLES.RESIDENT;
    if (isResident) {
      query += " AND b.approval_status = 'Approved' AND b.status != 'cancelled'";
    }
    if (department && String(department).trim() !== '' && String(department).trim().toLowerCase() !== 'all') {
      params.push(String(department).trim());
      query += ` AND LOWER(TRIM(COALESCE(b.department, ''))) = LOWER($${params.length})`;
    }
    if (status && String(status).trim() !== '' && String(status).trim().toLowerCase() !== 'all') {
      const normalizedFilter = String(status).trim().toLowerCase();
      if (normalizedFilter === 'not_yet_started' || normalizedFilter === 'not yet started' || normalizedFilter === 'planned') {
        query += " AND LOWER(TRIM(COALESCE(b.status, ''))) IN ('pending_documents', 'planned')";
      } else {
        params.push(normalizedFilter);
        query += ` AND LOWER(TRIM(COALESCE(b.status, ''))) = $${params.length}`;
      }
    }
    if (approval_status && String(approval_status).trim() !== '' && String(approval_status).trim().toLowerCase() !== 'all') {
      params.push(String(approval_status).trim());
      query += ` AND LOWER(TRIM(COALESCE(b.approval_status, 'Draft'))) = LOWER($${params.length})`;
    }
    if (String(approved_only).toLowerCase() === 'true' || approved_only === '1') {
      query += " AND b.approval_status = 'Approved' AND b.status != 'cancelled'";
    }
    if (year !== undefined && String(year).trim() !== '' && String(year).trim().toLowerCase() !== 'all') {
      const parsedYear = parseInt(String(year).trim(), 10);
      if (!Number.isNaN(parsedYear)) {
        params.push(parsedYear);
        query += ` AND b.aip_year = $${params.length}`;
      }
    }
    if (search && String(search).trim() !== '') {
      params.push(`%${String(search).trim()}%`);
      const p = `$${params.length}`;
      query += ` AND (COALESCE(b.aip_reference_code, '') ILIKE ${p} OR COALESCE(b.title, '') ILIKE ${p} OR COALESCE(b.department, '') ILIKE ${p} OR COALESCE(b.category, '') ILIKE ${p} OR COALESCE(b.funding_source, '') ILIKE ${p} OR COALESCE(b.description, '') ILIKE ${p})`;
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
        params.push(checkSdg.ids[0]);
        query += ` AND EXISTS (SELECT 1 FROM project_sdgs ps WHERE ps.budget_item_id = b.id AND ps.sdg_id = $${params.length})`;
      }
    }

    // Fetch in a deterministic creation order. The AIP priority arrangement
    // (approved+complete, then not-yet-approved+complete, then incomplete;
    // oldest first within each group) is applied in memory below, once the
    // existing document-completeness summaries are known. This ordering-only
    // change touches no records, statuses, amounts, or dates.
    query += `
      ORDER BY
        b.created_at ASC,
        b.id ASC
    `;

    const items = await db.all(query, params);
    if (items.length === 0) {
      return res.json([]);
    }

    const itemIds = items.map(i => i.id);
    const [revCounts, creatorIds, withSdgs, docSummaryMap] = await Promise.all([
      db.all(
        `SELECT budget_item_id,
                COUNT(CASE WHEN status IN ('Submitted','Under Review','In Progress','Return for Compliance','Returned for Correction') THEN 1 END)::int AS pending_revisions,
                COUNT(CASE WHEN status = 'Approved' THEN 1 END)::int AS approved_revisions
         FROM aip_budget_revisions
         WHERE budget_item_id = ANY($1::int[])
         GROUP BY budget_item_id`,
        [itemIds]
      ),
      getCreatorIdSet(db),
      attachSdgsToProjects(items),
      getProjectDocSummaryMap(items)
    ]);
    const revMap = new Map(revCounts.map(r => [r.budget_item_id, r]));

    // Memoize funding status per (aip_year, approval_status, funding_source) within this request
    const fundingStatusCache = new Map();
    const getCachedFundingStatus = (yr, appStatus, src) => {
      const key = `${yr}:${appStatus}:${src || ''}`;
      if (!fundingStatusCache.has(key)) {
        fundingStatusCache.set(key, computeAipFundingStatus(yr, appStatus, src));
      }
      return fundingStatusCache.get(key);
    };

    const enriched = await Promise.all(
      withSdgs.map(async (item) => {
        const docSummary = docSummaryMap.get(item.id) || {
          required_documents: [],
          checklist: [],
          attached_documents: [],
          required_count: 0,
          checked_count: 0,
          uploaded_count: 0,
          missing_documents: [],
          documents_complete: false
        };
        const revInfo = revMap.get(item.id) || { pending_revisions: 0, approved_revisions: 0 };
        const approvalStatus = item.approval_status || 'Draft';
        return {
          ...item,
          ...docSummary,
          implementation_status: formatImplementationStatus(item.status),
          funding_status: await getCachedFundingStatus(item.aip_year, approvalStatus, item.funding_source),
          pending_revisions_count: Number(revInfo.pending_revisions || 0),
          approved_revisions_count: Number(revInfo.approved_revisions || 0)
        };
      })
    );

    // AIP priority arrangement: approved + complete documents first, then
    // not-yet-approved + complete, then incomplete — oldest first within
    // each group. Applied after enrichment (so `documents_complete` and
    // `approval_status` are final) and before creator-metadata redaction;
    // sorting reads only those two fields plus created_at/id, so redaction
    // cannot affect the result. This is the single list ordering consumed
    // by both the AIP list and Budget Management, so eligible projects
    // shown there follow the same arrangement with their existing
    // eligibility filters (resident / approved_only / year / ...) unchanged.
    // Because the order is recomputed from live approval/document state on
    // every request, it stays consistent after submission, document
    // upload, and approval updates. Redaction only nulls metadata fields
    // and never alters these sort keys or the records themselves.
    const prioritized = sortByAipPriority(enriched);

    res.json(prioritized.map(item => redactCreatorMetadata(item, creatorIds, req.user.role)));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget items.' });
  }
});

// GET /api/budget/summary
router.get('/summary', authenticateToken, async (req, res) => {
  const year = parseInt(req.query.year, 10) || new Date().getFullYear();
  const isResident = req.user.role === ROLES.RESIDENT;
  try {
    const summary = await db.all(
      `SELECT
         department,
         SUM(allocated_amount) AS total_allocated,
         SUM(COALESCE(original_allocated_amount, allocated_amount)) AS total_original_allocated,
         SUM(used_amount) AS total_used,
         SUM(allocated_amount - used_amount) AS total_remaining,
         COUNT(id)::int AS project_count
       FROM budget_items
       WHERE aip_year = $1 AND status != 'cancelled'
         ${isResident ? "AND approval_status = 'Approved'" : ''}
       GROUP BY department`,
      [year]
    );
    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget summary.' });
  }
});

// GET /api/budget/aip-submissions
router.get('/aip-submissions', authenticateToken, async (req, res) => {
  try {
    const years = await db.all('SELECT DISTINCT aip_year FROM budget_items WHERE aip_year IS NOT NULL ORDER BY aip_year DESC');
    for (const { aip_year } of years) {
      await ensureAipSubmissionHeader(aip_year);
    }

    const isResident = req.user.role === ROLES.RESIDENT;
    const submissions = await db.all(`
      SELECT s.*,
             u1.full_name AS submitted_by_name,
             u2.full_name AS reviewed_by_name,
             u3.full_name AS approved_by_name,
             u4.full_name AS rejected_by_name
      FROM aip_submissions s
      LEFT JOIN users u1 ON s.submitted_by = u1.id
      LEFT JOIN users u2 ON s.reviewed_by = u2.id
      LEFT JOIN users u3 ON s.approved_by = u3.id
      LEFT JOIN users u4 ON s.rejected_by = u4.id
      ${isResident ? "WHERE s.status = 'Approved'" : ''}
      ORDER BY s.aip_year DESC
    `);

    const historyRows = await db.all(`
      SELECT h.*, u.full_name AS acted_by_name
      FROM aip_approval_history h
      LEFT JOIN users u ON h.acted_by = u.id
      ORDER BY h.acted_at DESC, h.id DESC
    `);
    const creatorIds = await getCreatorIdSet(db);
    const histMap = new Map();
    for (const h of historyRows) {
      if (!histMap.has(h.aip_submission_id)) histMap.set(h.aip_submission_id, []);
      histMap.get(h.aip_submission_id).push(redactCreatorMetadata(h, creatorIds, req.user.role));
    }

    const hydrated = await Promise.all(
      submissions.map(async (s) => {
        const [live, fundingStatus] = await Promise.all([
          computeAipMissingRequirements(s.aip_year),
          computeAipFundingStatus(s.aip_year, s.status)
        ]);
        let storedMissing = [];
        try {
          storedMissing = JSON.parse(s.missing_requirements || '[]');
        } catch {
          storedMissing = [];
        }
        return {
          ...redactCreatorMetadata(s, creatorIds, req.user.role),
          funding_status: fundingStatus,
          project_count: live.projectCount,
          total_original_allocated: live.totalOriginal,
          total_allocated: live.totalAllocated,
          incomplete_projects_count: live.missingCount,
          live_missing_requirements: live.missingList,
          missing_requirements_parsed: storedMissing,
          history: histMap.get(s.id) || []
        };
      })
    );

    res.json(hydrated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving AIP submissions.' });
  }
});

// POST /api/budget/aip/:year/submit
router.post('/aip/:year/submit', authenticateToken, roleCheck(FINANCE_ROLES), async (req, res) => {
  const aipYear = parseInt(req.params.year, 10);
  const { remarks } = req.body || {};

  if (!aipYear || isNaN(aipYear)) {
    return res.status(400).json({ message: 'Valid AIP Fiscal Year is required.' });
  }

  try {
    const live = await computeAipMissingRequirements(aipYear);
    if (live.projectCount === 0) {
      return res.status(400).json({ message: `Cannot submit FY ${aipYear} AIP because there are no projects recorded for that year.` });
    }

    const header = await ensureAipSubmissionHeader(aipYear, req.user.id);
    if (header.status === 'Approved') {
      return res.status(400).json({ message: `FY ${aipYear} AIP is already Approved. Use Budget Revision requests for post-approval cost changes.` });
    }

    const isResubmit = header.status === 'Return for Compliance';
    const nextStatus = isResubmit ? 'Resubmitted' : 'Submitted';
    if (!['Draft', 'Return for Compliance'].includes(header.status)) {
      return res.status(400).json({ message: `FY ${aipYear} AIP cannot be submitted from status "${header.status}".` });
    }

    const snapshot = live.projects.map(p => ({
      id: p.id,
      title: p.title,
      department: p.department,
      allocated_amount: p.allocated_amount,
      funding_source: p.funding_source,
      status: p.status
    }));

    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE aip_submissions
         SET status = $1,
             submitted_by = $2,
             submitted_at = CURRENT_TIMESTAMP,
             remarks = COALESCE(NULLIF($3, ''), remarks),
             missing_requirements = $4,
             revision_count = CASE WHEN $5 = 'Resubmitted' THEN revision_count + 1 ELSE revision_count END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $6`,
        [nextStatus, req.user.id, remarks ? String(remarks).trim() : '', JSON.stringify(live.missingList), nextStatus, header.id]
      );

      await tx.run(
        `UPDATE budget_items
         SET approval_status = $1, updated_at = CURRENT_TIMESTAMP
         WHERE aip_year = $2 AND status != 'cancelled' AND COALESCE(approval_status, 'Draft') != 'Approved'`,
        [nextStatus, aipYear]
      );

      await tx.run(
        `INSERT INTO aip_approval_history (
           aip_submission_id, aip_year, action, from_status, to_status, remarks,
           missing_requirements, project_count, total_allocated, snapshot_json, acted_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          header.id,
          aipYear,
          nextStatus,
          header.status,
          nextStatus,
          remarks ? String(remarks).trim() : `${nextStatus} FY ${aipYear} AIP for review`,
          JSON.stringify(live.missingList),
          live.projectCount,
          live.totalAllocated,
          JSON.stringify(snapshot),
          req.user.id
        ]
      );
    });

    await notifyRoles(
      [ROLES.CAPTAIN, ROLES.CREATOR],
      `FY ${aipYear} Annual Investment Program (${live.projectCount} projects, ₱${live.totalAllocated.toLocaleString()}) has been ${nextStatus.toLowerCase()} for Barangay Captain review.`,
      'approval'
    );

    await logAudit(req.user.id, 'AIP_SUBMIT', 'aip_submissions', header.id, `${nextStatus} FY ${aipYear} AIP (${live.projectCount} projects, Total: ₱${live.totalAllocated.toLocaleString()})`, req.ip);

    res.json({
      message: `FY ${aipYear} AIP ${nextStatus.toLowerCase()} successfully.`,
      status: nextStatus,
      incomplete_projects_count: live.missingCount,
      missing_requirements: live.missingList
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error submitting FY AIP.' });
  }
});

// POST /api/budget/aip/:year/review
router.post('/aip/:year/review', authenticateToken, roleCheck(APPROVE_ROLES), async (req, res) => {
  const aipYear = parseInt(req.params.year, 10);
  const { action, remarks } = req.body || {};

  const actionMap = {
    under_review: 'Under Review',
    in_progress: 'In Progress',
    return: 'Return for Compliance',
    approve: 'Approved'
  };

  const targetStatus = actionMap[action];
  if (!targetStatus) {
    return res.status(400).json({ message: "Action must be 'under_review', 'in_progress', 'return', or 'approve'." });
  }

  const cleanRemarks = remarks ? String(remarks).trim() : '';
  if (action === 'return' && !cleanRemarks) {
    return res.status(400).json({ message: 'Remarks explaining the compliance requirements are required when returning an AIP.' });
  }

  try {
    const header = await ensureAipSubmissionHeader(aipYear);
    if (header.status === 'Approved') {
      return res.status(400).json({ message: `FY ${aipYear} AIP is already Approved.` });
    }
    if (header.status === 'Draft') {
      return res.status(400).json({ message: 'Please submit the Draft AIP first before reviewing or approving.' });
    }
    if (header.status === 'Return for Compliance' && action === 'approve') {
      return res.status(400).json({ message: 'Returned AIP must be resubmitted before it can be approved.' });
    }

    const live = await computeAipMissingRequirements(aipYear);
    if (live.projectCount === 0) {
      return res.status(400).json({ message: `FY ${aipYear} AIP has no projects to evaluate.` });
    }

    const snapshot = live.projects.map(p => ({
      id: p.id,
      title: p.title,
      department: p.department,
      allocated_amount: p.allocated_amount,
      funding_source: p.funding_source,
      status: p.status
    }));

    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE aip_submissions
         SET status = $1,
             reviewed_by = $2,
             reviewed_at = CURRENT_TIMESTAMP,
             approved_by = CASE WHEN $3 = 'Approved' THEN $4 ELSE approved_by END,
             approved_at = CASE WHEN $5 = 'Approved' THEN NOW() ELSE approved_at END,
             remarks = $6,
             missing_requirements = $7,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $8`,
        [
          targetStatus,
          req.user.id,
          targetStatus,
          req.user.id,
          targetStatus,
          cleanRemarks || `AIP marked as ${targetStatus}`,
          JSON.stringify(live.missingList),
          header.id
        ]
      );

      await tx.run(
        `UPDATE budget_items
         SET approval_status = $1,
             approved_by = CASE WHEN $2 = 'Approved' THEN $3 ELSE approved_by END,
             approved_at = CASE WHEN $4 = 'Approved' THEN NOW() ELSE approved_at END,
             rejection_reason = CASE WHEN $5 = 'Return for Compliance' THEN $6 ELSE NULL END,
             updated_at = CURRENT_TIMESTAMP
         WHERE aip_year = $7 AND status != 'cancelled'`,
        [targetStatus, targetStatus, req.user.id, targetStatus, targetStatus, cleanRemarks || null, aipYear]
      );

      const distinctSources = new Set(live.projects.map(p => (p.funding_source || 'General Fund').trim()));
      for (const src of distinctSources) {
        await ensureZeroCashFundBucket(src, aipYear, req.user.id, tx);
      }

      await tx.run(
        `INSERT INTO aip_approval_history (
           aip_submission_id, aip_year, action, from_status, to_status, remarks,
           missing_requirements, project_count, total_allocated, snapshot_json, acted_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          header.id,
          aipYear,
          targetStatus,
          header.status,
          targetStatus,
          cleanRemarks || `Status updated to ${targetStatus}`,
          JSON.stringify(live.missingList),
          live.projectCount,
          live.totalAllocated,
          JSON.stringify(snapshot),
          req.user.id
        ]
      );
    });

    if (header.submitted_by && header.submitted_by !== req.user.id) {
      await notifyRoles(
        [ROLES.TREASURER, ROLES.SECRETARY],
        `FY ${aipYear} AIP has been updated to "${targetStatus}" by Barangay Captain.${cleanRemarks ? ` Remarks: ${cleanRemarks}` : ''}`,
        targetStatus === 'Approved' ? 'success' : 'warning'
      );
    }

    await logAudit(
      req.user.id,
      `AIP_${targetStatus.replace(/\s+/g, '_').toUpperCase()}`,
      'aip_submissions',
      header.id,
      `FY ${aipYear} AIP ${header.status} -> ${targetStatus} (${live.projectCount} projects, ₱${live.totalAllocated.toLocaleString()})`,
      req.ip
    );

    res.json({
      message: `FY ${aipYear} AIP updated to "${targetStatus}".`,
      status: targetStatus,
      incomplete_projects_count: live.missingCount,
      missing_requirements: live.missingList
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error reviewing FY AIP.' });
  }
});

// GET /api/budget/revisions
router.get('/revisions', authenticateToken, async (req, res) => {
  const { year, status, budget_item_id } = req.query;

  try {
    let query = `
      SELECT r.*,
             b.title AS project_title,
             b.department,
             b.funding_source,
             b.used_amount AS project_used_amount,
             b.approval_status AS project_approval_status,
             u1.full_name AS requested_by_name,
             u2.full_name AS reviewed_by_name,
             u3.full_name AS approved_by_name,
             u4.full_name AS rejected_by_name
      FROM aip_budget_revisions r
      INNER JOIN budget_items b ON r.budget_item_id = b.id
      LEFT JOIN users u1 ON r.requested_by = u1.id
      LEFT JOIN users u2 ON r.reviewed_by = u2.id
      LEFT JOIN users u3 ON r.approved_by = u3.id
      LEFT JOIN users u4 ON r.rejected_by = u4.id
      WHERE 1=1
    `;
    const params = [];

    const isResident = req.user.role === ROLES.RESIDENT;
    if (isResident) {
      query += " AND r.status = 'Approved'";
    }
    if (year) {
      params.push(parseInt(year, 10));
      query += ` AND r.aip_year = $${params.length}`;
    }
    if (status) {
      params.push(status);
      query += ` AND r.status = $${params.length}`;
    }
    if (budget_item_id) {
      params.push(parseInt(budget_item_id, 10));
      query += ` AND r.budget_item_id = $${params.length}`;
    }

    query += ' ORDER BY r.created_at DESC, r.id DESC';
    const revisions = await db.all(query, params);

    const attMap = isResident ? new Map() : await loadAttachmentsMap('revision_id', revisions.map(r => r.id), false);

    const revIds = revisions.map(r => Number(r.id)).filter(Boolean);
    const histMap = new Map();
    if (revIds.length > 0) {
      const histRows = await db.all(
        `SELECT h.*, u.full_name AS acted_by_name
         FROM aip_revision_history h
         LEFT JOIN users u ON h.acted_by = u.id
         WHERE h.revision_id = ANY($1::int[])
         ORDER BY h.acted_at DESC, h.id DESC`,
        [revIds]
      );
      for (const h of histRows) {
        if (!histMap.has(h.revision_id)) histMap.set(h.revision_id, []);
        histMap.get(h.revision_id).push(h);
      }
    }

    const creatorIds = await getCreatorIdSet(db);
    const filteredRevs = isResident
      ? revisions.filter((r) => r.status === 'Approved')
      : revisions;

    const hydrated = [];
    for (const r of filteredRevs) {
      const fund = await findFundRow(r.funding_source, r.aip_year);
      const syncedFund = fund ? await syncFundLedger(fund.id) : null;
      const cleanHist = (histMap.get(r.id) || []).map((h) => {
        const redacted = redactCreatorMetadata(h, creatorIds, req.user.role);
        if (creatorIds.has(Number(h.acted_by)) && req.user.role !== ROLES.CREATOR) {
          redacted.acted_by = null;
          redacted.acted_by_name = 'System Official';
          redacted.acted_at = null;
        }
        return redacted;
      });
      const baseRev = redactCreatorMetadata(r, creatorIds, req.user.role);
      if (req.user.role !== ROLES.CREATOR) {
        if (creatorIds.has(Number(r.requested_by))) {
          baseRev.requested_by = null;
          baseRev.requested_by_name = 'System Official';
        }
        if (creatorIds.has(Number(r.reviewed_by))) {
          baseRev.reviewed_by = null;
          baseRev.reviewed_by_name = 'System Official';
          baseRev.reviewed_at = null;
        }
        if (creatorIds.has(Number(r.approved_by))) {
          baseRev.approved_by = null;
          baseRev.approved_by_name = 'System Official';
          baseRev.approved_at = null;
        }
        if (creatorIds.has(Number(r.rejected_by))) {
          baseRev.rejected_by = null;
          baseRev.rejected_by_name = 'System Official';
          baseRev.rejected_at = null;
        }
      }
      hydrated.push({
        ...baseRev,
        ...(isResident ? { reviewer_remarks: null, fund_available_cash: undefined, fund_total_cash: undefined } : {
          fund_available_cash: syncedFund ? syncedFund.available_amount : 0,
          fund_total_cash: syncedFund ? syncedFund.total_amount : 0,
        }),
        attachments: isResident ? [] : (attMap.get(r.id) || []),
        history: isResident ? [] : cleanHist
      });
    }

    res.json(hydrated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget revisions.' });
  }
});

// POST /api/budget/revisions
router.post(
  '/revisions',
  authenticateToken,
  roleCheck(FINANCE_ROLES),
  supportingUpload.array('files', 10),
  async (req, res) => {
    const files = req.files || [];
    const scanCheck = await scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Supporting attachment rejected: ${scanCheck.reason}` });
    }
    const { budget_item_id, requested_amount, reason, submit_now, attachment_category } = req.body;

    const projectId = parseInt(budget_item_id, 10);
    const reqAmt = round2(parseFloat(String(requested_amount || '').replace(/,/g, '')));
    const cleanReason = reason ? String(reason).trim() : '';

    if (!projectId || !Number.isFinite(reqAmt) || reqAmt <= 0 || !cleanReason) {
      return res.status(400).json({ message: 'Project, positive requested amount, and explanation are required.' });
    }

    try {
      const project = await db.get('SELECT * FROM budget_items WHERE id = $1', [projectId]);
      if (!project) return res.status(404).json({ message: 'Selected AIP project not found.' });
      if (project.status === 'cancelled') return res.status(400).json({ message: 'Cannot request a budget revision for a cancelled project.' });
      if (reqAmt < round2(project.used_amount)) {
        return res.status(400).json({
          message: `Requested revised amount (₱${reqAmt.toLocaleString()}) cannot be lower than already disbursed amount (₱${Number(project.used_amount).toLocaleString()}).`
        });
      }

      const origAmt = round2(project.original_allocated_amount ?? project.allocated_amount);
      const prevAmt = round2(project.allocated_amount);
      const diffAmt = round2(reqAmt - prevAmt);
      if (diffAmt === 0) {
        return res.status(400).json({ message: 'Requested amount is identical to the current project budget.' });
      }

      const initialStatus = submit_now === false || String(submit_now) === 'false' || submit_now === '0'
        ? 'Draft'
        : 'Submitted';

      const { revId, attachments } = await db.withTransaction(async (tx) => {
        if (project.original_allocated_amount === null || project.original_allocated_amount === undefined) {
          await tx.run('UPDATE budget_items SET original_allocated_amount = allocated_amount WHERE id = $1', [project.id]);
        }

        const result = await tx.run(
          `INSERT INTO aip_budget_revisions (
             budget_item_id, aip_year, original_amount, previous_amount, requested_amount,
             difference_amount, reason, status, requested_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id`,
          [project.id, project.aip_year, origAmt, prevAmt, reqAmt, diffAmt, cleanReason, initialStatus, req.user.id]
        );

        const id = result.id;
        const savedAtts = await saveTransactionAttachments(
          files,
          {
            userId: req.user.id,
            department: project.department,
            type: 'AIP Revision Supporting Document',
            attachmentCategory: attachment_category || 'Quotation / Cost Estimate',
            revisionId: id
          },
          tx
        );

        await tx.run(
          `INSERT INTO aip_revision_history (revision_id, action, from_status, to_status, remarks, requested_amount, acted_by)
           VALUES ($1, $2, NULL, $3, $4, $5, $6)`,
          [id, initialStatus, initialStatus, cleanReason, reqAmt, req.user.id]
        );

        return { revId: id, attachments: savedAtts };
      });

      if (initialStatus === 'Submitted') {
        await notifyRoles(
          [ROLES.CAPTAIN, ROLES.CREATOR],
          `Budget revision request for "${project.title}" (FY ${project.aip_year}): ₱${prevAmt.toLocaleString()} -> ₱${reqAmt.toLocaleString()} awaits Barangay Captain approval.`,
          'approval'
        );
      }

      await logAudit(
        req.user.id,
        'AIP_REVISION_CREATE',
        'aip_budget_revisions',
        revId,
        `Created ${initialStatus} budget revision #${revId} for "${project.title}" (FY ${project.aip_year}): Original ₱${origAmt.toLocaleString()}, Current ₱${prevAmt.toLocaleString()} -> Requested ₱${reqAmt.toLocaleString()}`,
        req.ip
      );

      res.status(201).json({
        message: initialStatus === 'Submitted'
          ? 'Budget revision request submitted for review. Original project budget remains unchanged until approved.'
          : 'Budget revision saved as Draft.',
        id: revId,
        attachments
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: 'Error creating budget revision request.' });
    }
  }
);

// PUT /api/budget/revisions/:revId
router.put(
  '/revisions/:revId',
  authenticateToken,
  roleCheck(FINANCE_ROLES),
  supportingUpload.array('files', 10),
  async (req, res) => {
    const files = req.files || [];
    const scanCheck = await scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Supporting attachment rejected: ${scanCheck.reason}` });
    }
    const { requested_amount, reason, resubmit, attachment_category } = req.body;

    try {
      const rev = await db.get(
        `SELECT r.*, b.department, b.title AS project_title, b.used_amount, b.allocated_amount AS current_budget
         FROM aip_budget_revisions r
         INNER JOIN budget_items b ON r.budget_item_id = b.id
         WHERE r.id = $1`,
        [req.params.revId]
      );

      if (!rev) return res.status(404).json({ message: 'Budget revision request not found.' });
      if (!['Draft', 'Returned for Correction'].includes(rev.status)) {
        return res.status(400).json({ message: `Revision cannot be edited while status is "${rev.status}".` });
      }

      const nextReqAmt = requested_amount !== undefined ? round2(parseFloat(String(requested_amount).replace(/,/g, ''))) : rev.requested_amount;
      const nextReason = reason !== undefined ? String(reason).trim() : rev.reason;
      const nextDiff = round2(nextReqAmt - rev.current_budget);

      if (!Number.isFinite(nextReqAmt) || nextReqAmt <= 0 || !nextReason) {
        return res.status(400).json({ message: 'Valid requested amount and explanation are required.' });
      }
      if (nextReqAmt < round2(rev.used_amount)) {
        return res.status(400).json({ message: 'Requested amount cannot be below already disbursed expenditures.' });
      }

      const shouldSubmit = resubmit === true || String(resubmit) === 'true' || resubmit === '1';
      const nextStatus = shouldSubmit ? 'Submitted' : rev.status;

      const addedAtts = await db.withTransaction(async (tx) => {
        await tx.run(
          `UPDATE aip_budget_revisions
           SET requested_amount = $1,
               difference_amount = $2,
               reason = $3,
               status = $4,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $5`,
          [nextReqAmt, nextDiff, nextReason, nextStatus, rev.id]
        );

        const saved = await saveTransactionAttachments(
          files,
          {
            userId: req.user.id,
            department: rev.department,
            type: 'AIP Revision Supporting Document',
            attachmentCategory: attachment_category || 'Quotation / Cost Estimate',
            revisionId: rev.id
          },
          tx
        );

        await tx.run(
          `INSERT INTO aip_revision_history (revision_id, action, from_status, to_status, remarks, requested_amount, acted_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [rev.id, shouldSubmit ? 'Resubmitted' : 'Updated', rev.status, nextStatus, nextReason, nextReqAmt, req.user.id]
        );

        return saved;
      });

      await logAudit(req.user.id, 'AIP_REVISION_UPDATE', 'aip_budget_revisions', rev.id, `Updated revision #${rev.id} (${nextStatus})`, req.ip);

      res.json({
        message: shouldSubmit ? 'Revision corrected and resubmitted for approval.' : 'Revision draft updated.',
        status: nextStatus,
        added_attachments: addedAtts
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ message: 'Error updating budget revision.' });
    }
  }
);

// POST /api/budget/revisions/:revId/action
router.post('/revisions/:revId/action', authenticateToken, roleCheck([ROLES.CREATOR, ROLES.CAPTAIN, ROLES.TREASURER]), async (req, res) => {
  const { action, remarks, funding_verified } = req.body || {};
  const actionMap = {
    submit: 'Submitted',
    under_review: 'Under Review',
    return: 'Returned for Correction',
    reject: 'Rejected',
    approve: 'Approved'
  };
  const targetStatus = actionMap[action];
  if (!targetStatus) {
    return res.status(400).json({ message: "Action must be 'submit', 'under_review', 'return', 'reject', or 'approve'." });
  }

  if (action === 'submit' && !hasPermission(req.user.role, 'AIP_DRAFT_MANAGE')) {
    return res.status(403).json({ message: 'Only the Creator or Barangay Treasurer can submit budget revisions.' });
  }
  if (action !== 'submit' && !hasPermission(req.user.role, 'AIP_REVIEW_APPROVE')) {
    return res.status(403).json({ message: 'Only the Creator or Barangay Captain can review, return, reject, or approve budget revisions.' });
  }

  const cleanRemarks = remarks ? String(remarks).trim() : '';
  if (['return', 'reject'].includes(action) && !cleanRemarks) {
    return res.status(400).json({ message: `Reviewer remarks are required when choosing to ${action} a budget revision.` });
  }

  try {
    const rev = await db.get(
      `SELECT r.*, b.title AS project_title, b.allocated_amount AS current_allocated, b.original_allocated_amount,
              b.used_amount, b.funding_source, b.aip_year AS item_year
       FROM aip_budget_revisions r
       INNER JOIN budget_items b ON r.budget_item_id = b.id
       WHERE r.id = $1`,
      [req.params.revId]
    );

    if (!rev) return res.status(404).json({ message: 'Budget revision request not found.' });
    if (['Approved', 'Rejected'].includes(rev.status)) {
      return res.status(400).json({ message: `This revision request is already finalized (${rev.status}).` });
    }

    if (action === 'approve') {
      if (rev.requested_amount < round2(rev.used_amount)) {
        return res.status(400).json({
          message: `Cannot approve revision to ₱${rev.requested_amount.toLocaleString()} because ₱${Number(rev.used_amount).toLocaleString()} has already been spent.`
        });
      }

      const fund = await findFundRow(rev.funding_source, rev.aip_year);
      const syncedFund = fund ? await syncFundLedger(fund.id) : null;
      const diffFromCurrent = round2(rev.requested_amount - rev.current_allocated);

      if (diffFromCurrent > 0 && syncedFund && syncedFund.total_amount > 0) {
        const currentAipSumRow = await db.get(
          `SELECT COALESCE(SUM(allocated_amount), 0) AS total
           FROM budget_items
           WHERE aip_year = $1 AND status != 'cancelled' AND LOWER(funding_source) = LOWER($2)`,
          [rev.aip_year, rev.funding_source]
        );
        const projectedAipTotal = round2(Number(currentAipSumRow?.total || 0) + diffFromCurrent);
        if (projectedAipTotal > syncedFund.total_amount && funding_verified !== true && String(funding_verified) !== 'true') {
          return res.status(400).json({
            message: `Funding availability check warning: Revised AIP total for "${rev.funding_source}" (₱${projectedAipTotal.toLocaleString()}) exceeds current received/released fund cash (₱${syncedFund.total_amount.toLocaleString()}). Confirm funding source verification before approving.`
          });
        }
      }

      await db.withTransaction(async (tx) => {
        await tx.run(
          `UPDATE budget_items
           SET original_allocated_amount = COALESCE(original_allocated_amount, allocated_amount),
               allocated_amount = $1,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [rev.requested_amount, rev.budget_item_id]
        );

        await tx.run(
          `UPDATE aip_budget_revisions
           SET status = 'Approved',
               previous_amount = $1,
               difference_amount = $2,
               funding_verified = TRUE,
               reviewer_remarks = COALESCE(NULLIF($3, ''), reviewer_remarks),
               reviewed_by = $4,
               reviewed_at = CURRENT_TIMESTAMP,
               approved_by = $5,
               approved_at = CURRENT_TIMESTAMP,
               final_approved_amount = $6,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $7`,
          [rev.current_allocated, diffFromCurrent, cleanRemarks, req.user.id, req.user.id, rev.requested_amount, rev.id]
        );

        await tx.run(
          `INSERT INTO aip_revision_history (revision_id, action, from_status, to_status, remarks, requested_amount, acted_by)
           VALUES ($1, 'Approved', $2, 'Approved', $3, $4, $5)`,
          [
            rev.id,
            rev.status,
            cleanRemarks || `Approved revised allocation ₱${rev.requested_amount.toLocaleString()} (Original ₱${rev.original_amount.toLocaleString()} preserved)`,
            rev.requested_amount,
            req.user.id
          ]
        );
      });

      await logAudit(
        req.user.id,
        'AIP_REVISION_APPROVE',
        'aip_budget_revisions',
        rev.id,
        `Approved revision #${rev.id} on "${rev.project_title}" (FY ${rev.aip_year}): Original ₱${rev.original_amount.toLocaleString()} preserved; Official allocation updated ₱${rev.current_allocated.toLocaleString()} -> ₱${rev.requested_amount.toLocaleString()}.`,
        req.ip
      );

      if (rev.requested_by && rev.requested_by !== req.user.id) {
        await notifyRoles([ROLES.TREASURER], `Budget revision for "${rev.project_title}" was APPROVED at ₱${rev.requested_amount.toLocaleString()}.`, 'success');
      }

      return res.json({
        message: `Revision approved! Official project allocation updated to ₱${rev.requested_amount.toLocaleString()} while original amount ₱${rev.original_amount.toLocaleString()} remains preserved.`,
        final_approved_amount: rev.requested_amount
      });
    }

    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE aip_budget_revisions
         SET status = $1,
             reviewer_remarks = COALESCE(NULLIF($2, ''), reviewer_remarks),
             reviewed_by = CASE WHEN $3 != 'Submitted' THEN $4 ELSE reviewed_by END,
             reviewed_at = CASE WHEN $5 != 'Submitted' THEN CURRENT_TIMESTAMP ELSE reviewed_at END,
             rejected_by = CASE WHEN $6 = 'Rejected' THEN $7 ELSE rejected_by END,
             rejected_at = CASE WHEN $8 = 'Rejected' THEN CURRENT_TIMESTAMP ELSE rejected_at END,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $9`,
        [targetStatus, cleanRemarks, targetStatus, req.user.id, targetStatus, targetStatus, req.user.id, targetStatus, rev.id]
      );

      await tx.run(
        `INSERT INTO aip_revision_history (revision_id, action, from_status, to_status, remarks, requested_amount, acted_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [rev.id, targetStatus, rev.status, targetStatus, cleanRemarks || `Moved to ${targetStatus}`, rev.requested_amount, req.user.id]
      );
    });

    await logAudit(req.user.id, `AIP_REVISION_${targetStatus.replace(/\s+/g, '_').toUpperCase()}`, 'aip_budget_revisions', rev.id, `Revision #${rev.id}: ${rev.status} -> ${targetStatus}`, req.ip);

    res.json({ message: `Budget revision marked as "${targetStatus}".`, status: targetStatus });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating budget revision status.' });
  }
});

async function insertBudgetItemsWithSync(rows, yearNum, userId) {
  const createdIds = [];
  let totalAllocation = 0;
  const distinctSources = new Set();
  const syncedFunds = { created: [], updated: [] };

  await db.withTransaction(async (tx) => {
    await ensureAipSubmissionHeader(yearNum, userId, tx);

    for (const row of rows) {
      const amt = round2(parseFloat(row.allocated_amount));
      totalAllocation += amt;
      const sourceLabel = (row.funding_source && String(row.funding_source).trim()) || 'General Fund';
      distinctSources.add(sourceLabel);

      let checklist = parseChecklist(row.required_documents, true);
      if (checklist.length === 0) {
        checklist = DEFAULT_REQUIRED_DOCUMENTS.map(label => ({ label, checked: false }));
      }

      const refCode = row.aip_reference_code !== undefined && row.aip_reference_code !== null
        ? (String(row.aip_reference_code).trim() || null)
        : null;

      const result = await tx.run(
        `INSERT INTO budget_items (
           aip_reference_code, title, department, category, allocated_amount, original_allocated_amount, used_amount,
           status, approval_status, funding_source, aip_year, description, required_documents, created_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, 0, 'pending_documents', 'Draft', $7, $8, $9, $10, $11)
         RETURNING id`,
        [
          refCode,
          String(row.title).trim(),
          row.department,
          row.category,
          amt,
          amt,
          sourceLabel,
          yearNum,
          row.description ? String(row.description).trim() : '',
          JSON.stringify(checklist),
          userId
        ]
      );
      const newId = result.id;
      createdIds.push(newId);

      if (row._validatedSdgIds && row._validatedSdgIds.length > 0) {
        await replaceProjectSdgs(newId, row._validatedSdgIds, tx);
      }
    }

    for (const src of distinctSources) {
      const { fund, created } = await ensureZeroCashFundBucket(src, yearNum, userId, tx);
      if (created) {
        syncedFunds.created.push(fund.fund_name);
      } else {
        syncedFunds.updated.push(fund.fund_name);
      }
    }
  });

  return { createdIds, totalAllocation: round2(totalAllocation), syncedFunds };
}

// POST /api/budget
router.post('/', authenticateToken, roleCheck(FINANCE_ROLES), async (req, res) => {
  const { aip_reference_code, title, department, category, allocated_amount, funding_source, aip_year, description, required_documents, sdg_ids } = req.body;
  const yearNum = parseInt(aip_year, 10);
  if (!yearNum || isNaN(yearNum)) return res.status(400).json({ message: 'Valid Fiscal Year (AIP Year) is required.' });
  if (!title || !String(title).trim()) return res.status(400).json({ message: 'Project title is required.' });
  if (!department || !category) return res.status(400).json({ message: 'Department and category are required.' });
  const amt = parseFloat(allocated_amount);
  if (isNaN(amt) || amt <= 0) return res.status(400).json({ message: 'Allocated amount must be greater than 0.' });

  const sdgValidation = validateSdgIds(sdg_ids);
  if (!sdgValidation.valid) return res.status(400).json({ message: sdgValidation.error });

  try {
    const existingSub = await db.get('SELECT status FROM aip_submissions WHERE aip_year = $1', [yearNum]);
    if (existingSub && existingSub.status === 'Approved') {
      return res.status(400).json({ message: `FY ${yearNum} AIP is already Approved and locked. Use Budget Revisions or prepare a supplemental AIP.` });
    }

    const { createdIds } = await insertBudgetItemsWithSync(
      [{ aip_reference_code, title, department, category, allocated_amount: amt, funding_source, description, required_documents, _validatedSdgIds: sdgValidation.ids }],
      yearNum,
      req.user.id
    );
    const newId = createdIds[0];
    await logAudit(req.user.id, 'BUDGET_CREATE', 'budget_items', newId, `Created AIP project: ${String(title).trim()} (FY ${yearNum})`, req.ip);
    res.status(201).json({ message: 'AIP project created successfully.', id: newId, sdg_ids: sdgValidation.ids });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error creating AIP project.' });
  }
});

// POST /api/budget/bulk
router.post('/bulk', authenticateToken, roleCheck(FINANCE_ROLES), async (req, res) => {
  const { aip_year, items } = req.body;
  const yearNum = parseInt(aip_year, 10);
  if (!yearNum || isNaN(yearNum)) return res.status(400).json({ message: 'Valid Fiscal Year (AIP Year) is required.' });
  if (!Array.isArray(items) || items.length === 0) return res.status(400).json({ message: 'Please include at least one project in the Annual Investment Program.' });

  const existingSub = await db.get('SELECT status FROM aip_submissions WHERE aip_year = $1', [yearNum]);
  if (existingSub && existingSub.status === 'Approved') {
    return res.status(400).json({ message: `FY ${yearNum} AIP is already Approved. Approved AIP amounts cannot be overwritten directly.` });
  }

  const normalizedItems = [];
  for (let i = 0; i < items.length; i++) {
    const row = items[i];
    if (!row.title || !String(row.title).trim()) return res.status(400).json({ message: `Row ${i + 1}: Project title is required.` });
    if (!row.department || !row.category) return res.status(400).json({ message: `Row ${i + 1}: Department and category are required.` });
    const amt = parseFloat(row.allocated_amount);
    if (isNaN(amt) || amt <= 0) return res.status(400).json({ message: `Row ${i + 1}: Allocated amount must be greater than 0.` });
    const sdgCheck = validateSdgIds(row.sdg_ids);
    if (!sdgCheck.valid) return res.status(400).json({ message: `Row ${i + 1}: ${sdgCheck.error}` });
    normalizedItems.push({ ...row, _validatedSdgIds: sdgCheck.ids });
  }

  try {
    const { createdIds, totalAllocation, syncedFunds } = await insertBudgetItemsWithSync(normalizedItems, yearNum, req.user.id);
    await logAudit(req.user.id, 'BUDGET_BULK_CREATE', 'budget_items', createdIds[0] || null, `Created FY ${yearNum} AIP Draft with ${items.length} projects (Total: ₱${totalAllocation.toLocaleString()})`, req.ip);
    res.status(201).json({
      message: `Saved FY ${yearNum} AIP Draft with ${items.length} project(s). Submit for review once supporting documents are attached.`,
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

// GET /api/budget/:id
router.get('/:id', authenticateToken, async (req, res) => {
  try {
    const item = await db.get(
      `SELECT b.*,
              COALESCE(b.original_allocated_amount, b.allocated_amount) AS original_allocated_amount,
              COALESCE(b.approval_status, 'Draft') AS approval_status,
              u.full_name AS created_by_name,
              u2.full_name AS approved_by_name
       FROM budget_items b
       LEFT JOIN users u ON b.created_by = u.id
       LEFT JOIN users u2 ON b.approved_by = u2.id
       WHERE b.id = $1`,
      [req.params.id]
    );
    if (!item) return res.status(404).json({ message: 'Budget item not found.' });
    const isResident = req.user.role === ROLES.RESIDENT;
    if (isResident && (item.approval_status !== 'Approved' || item.status === 'cancelled')) {
      return res.status(403).json({ message: 'Forbidden. Unapproved or cancelled projects are not public.' });
    }
    const [withSdgs] = await attachSdgsToProjects([item]);
    const creatorIds = await getCreatorIdSet(db);
    const redactedItem = redactCreatorMetadata(withSdgs, creatorIds, req.user.role);
    const summary = isResident ? { documents: [] } : await getProjectDocSummary(withSdgs);
    const revisions = await db.all(
      `SELECT * FROM aip_budget_revisions WHERE budget_item_id = $1 ${isResident ? "AND status = 'Approved'" : ''} ORDER BY created_at DESC`,
      [item.id]
    );
    res.json({
      ...redactedItem,
      ...summary,
      revisions: revisions.map(r => redactCreatorMetadata(r, creatorIds, req.user.role))
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget item.' });
  }
});

// GET /api/budget/:id/documents
router.get('/:id/documents', authenticateToken, async (req, res) => {
  if (req.user.role === ROLES.RESIDENT) {
    return res.status(403).json({ message: 'Forbidden. Internal project supporting documents are not public.' });
  }
  try {
    const item = await db.get('SELECT * FROM budget_items WHERE id = $1', [req.params.id]);
    if (!item) return res.status(404).json({ message: 'Budget item not found.' });
    const [withSdgs] = await attachSdgsToProjects([item]);
    const summary = await getProjectDocSummary(withSdgs);
    res.json({ project: withSdgs, ...summary });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving project supporting documents.' });
  }
});

// POST /api/budget/:id/checklist
router.post('/:id/checklist', authenticateToken, roleCheck(STAFF_ROLES), async (req, res) => {
  const { action, label, checked } = req.body;
  if (!['add', 'toggle', 'remove'].includes(action)) return res.status(400).json({ message: 'Invalid checklist action. Must be add, toggle, or remove.' });
  if (!label || !String(label).trim()) return res.status(400).json({ message: 'Checklist item label is required.' });

  const trimmedLabel = String(label).trim();
  const targetLower = trimmedLabel.toLowerCase();

  try {
    const item = await db.get('SELECT * FROM budget_items WHERE id = $1', [req.params.id]);
    if (!item) return res.status(404).json({ message: 'Budget item not found.' });

    let checklist = parseChecklist(item.required_documents, false);

    const isChecklistOnlyProj = checklist.length > 0 && checklist.every(c => Boolean(c.checklist_only));

    if (action === 'add') {
      if (checklist.some(c => c.label.toLowerCase() === targetLower)) {
        return res.status(400).json({ message: `"${trimmedLabel}" is already in this project's checklist.` });
      }
      checklist.push({
        label: trimmedLabel,
        checked: false,
        ...(isChecklistOnlyProj ? { checklist_only: true } : {})
      });
    } else if (action === 'toggle') {
      const idx = checklist.findIndex(c => c.label.toLowerCase() === targetLower);
      if (idx === -1) return res.status(404).json({ message: 'Checklist item not found.' });
      const nextChecked = checked !== undefined ? Boolean(checked) : !checklist[idx].checked;
      if (!checklist[idx].checklist_only && !isChecklistOnlyProj) {
        const attachedFile = await db.get(
          'SELECT id FROM documents WHERE budget_item_id = $1 AND COALESCE(is_archived, FALSE) = FALSE AND LOWER(requirement_label) = LOWER($2) LIMIT 1',
          [item.id, checklist[idx].label]
        );
        if (nextChecked && !attachedFile) {
          return res.status(400).json({ message: `Cannot check "${checklist[idx].label}" until a supporting document file is attached to it.` });
        }
      }
      checklist[idx] = { ...checklist[idx], checked: nextChecked };
    } else if (action === 'remove') {
      if (checklist.length <= 1) return res.status(400).json({ message: 'At least 1 required document checklist item must remain on a project.' });
      checklist = checklist.filter(c => c.label.toLowerCase() !== targetLower);
    }

    await db.run('UPDATE budget_items SET required_documents = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [JSON.stringify(checklist), item.id]);
    const summary = await syncBudgetItemDocumentStatus(item.id);
    await logAudit(req.user.id, 'BUDGET_CHECKLIST_UPDATE', 'budget_items', item.id, `Updated checklist (${action}: ${trimmedLabel}) for "${item.title}"`, req.ip);

    res.json({
      message: summary.status === 'planned' && summary.documents_complete
        ? `Checklist complete! "${item.title}" documents verified and marked Not Yet Started.`
        : 'Required documents checklist updated.',
      summary
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating required documents checklist.' });
  }
});

// PUT /api/budget/:id/sdgs
router.put('/:id/sdgs', authenticateToken, roleCheck(FINANCE_ROLES), async (req, res) => {
  const sdgValidation = validateSdgIds(req.body?.sdg_ids ?? []);
  if (!sdgValidation.valid) return res.status(400).json({ message: sdgValidation.error });

  try {
    const item = await db.get('SELECT id, title FROM budget_items WHERE id = $1', [req.params.id]);
    if (!item) return res.status(404).json({ message: 'Budget item not found.' });

    await db.withTransaction(async (tx) => {
      await replaceProjectSdgs(item.id, sdgValidation.ids, tx);
      await tx.run('UPDATE budget_items SET updated_at = CURRENT_TIMESTAMP WHERE id = $1', [item.id]);
    });

    const [updated] = await attachSdgsToProjects([item]);
    await logAudit(req.user.id, 'BUDGET_SDG_UPDATE', 'project_sdgs', item.id, `Updated SDG alignments for "${item.title}": [${sdgValidation.ids.join(', ')}]`, req.ip);

    res.json({ message: 'Project SDG alignments updated successfully.', sdgs: updated.sdgs, sdg_ids: updated.sdg_ids });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating project SDG alignments.' });
  }
});

// PATCH /api/budget/:id/reference-code
// Reference-code-only update allowed even after AIP approval without touching financial/approval data.
router.patch('/:id/reference-code', authenticateToken, requirePermission('AIP_REFERENCE_CODE_EDIT'), async (req, res) => {
  const { aip_reference_code } = req.body || {};
  if (aip_reference_code !== undefined && aip_reference_code !== null && typeof aip_reference_code !== 'string') {
    return res.status(400).json({ message: 'AIP Reference Code must be a text value.' });
  }

  const nextRefCode = aip_reference_code !== undefined && aip_reference_code !== null
    ? (aip_reference_code.trim() || null)
    : null;

  if (nextRefCode && nextRefCode.length > 100) {
    return res.status(400).json({ message: 'AIP Reference Code must be 100 characters or fewer.' });
  }

  try {
    const item = await db.get('SELECT * FROM budget_items WHERE id = $1', [req.params.id]);
    if (!item) return res.status(404).json({ message: 'Budget item not found.' });

    const prevRefCode = item.aip_reference_code || null;

    await db.run(
      'UPDATE budget_items SET aip_reference_code = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [nextRefCode, item.id]
    );

    const [updatedItem, creatorIds] = await Promise.all([
      db.get(
        `SELECT b.*, COALESCE(b.original_allocated_amount, b.allocated_amount) AS original_allocated_amount,
                COALESCE(b.approval_status, 'Draft') AS approval_status,
                u.full_name AS created_by_name,
                u2.full_name AS approved_by_name
         FROM budget_items b
         LEFT JOIN users u ON b.created_by = u.id
         LEFT JOIN users u2 ON b.approved_by = u2.id
         WHERE b.id = $1`,
        [item.id]
      ),
      getCreatorIdSet(db)
    ]);
    const [withSdgs] = await attachSdgsToProjects(updatedItem ? [updatedItem] : []);
    let hydratedItem = null;
    if (withSdgs) {
      const approvalStatus = withSdgs.approval_status || 'Draft';
      const [docSummary, fundingStatus] = await Promise.all([
        getProjectDocSummary(withSdgs),
        computeAipFundingStatus(withSdgs.aip_year, approvalStatus, withSdgs.funding_source)
      ]);
      hydratedItem = redactCreatorMetadata({
        ...withSdgs,
        ...docSummary,
        implementation_status: formatImplementationStatus(withSdgs.status),
        funding_status: fundingStatus
      }, creatorIds, req.user.role);
    }

    await logAudit(
      req.user.id,
      'BUDGET_REF_CODE_UPDATE',
      'budget_items',
      item.id,
      `Updated AIP Reference Code for "${item.title}" (FY ${item.aip_year}): "${prevRefCode || '—'}" -> "${nextRefCode || '—'}"`,
      req.ip
    );

    res.json({
      message: 'AIP Reference Code updated successfully.',
      item: hydratedItem
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating AIP Reference Code.' });
  }
});

// PUT /api/budget/:id
router.put('/:id', authenticateToken, roleCheck(FINANCE_ROLES), async (req, res) => {
  const {
    aip_reference_code, title, department, category, allocated_amount,
    status, funding_source, aip_year, description, required_documents, sdg_ids
  } = req.body;

  const sdgValidation = validateSdgIds(sdg_ids);
  if (!sdgValidation.valid) return res.status(400).json({ message: sdgValidation.error });

  try {
    const item = await db.get('SELECT * FROM budget_items WHERE id = $1', [req.params.id]);
    if (!item) return res.status(404).json({ message: 'Budget item not found.' });

    const isApprovedProject = item.approval_status === 'Approved';
    if (isApprovedProject) {
      const amtChanged = allocated_amount !== undefined && round2(allocated_amount) !== round2(item.allocated_amount);
      const sourceChanged = funding_source !== undefined && String(funding_source).trim() !== String(item.funding_source).trim();
      const yearChanged = aip_year !== undefined && parseInt(aip_year, 10) !== parseInt(item.aip_year, 10);
      if (amtChanged || sourceChanged || yearChanged) {
        return res.status(400).json({
          message: 'This project is already Approved in the AIP. Original approved amounts, funding source, and fiscal year cannot be changed directly; please submit a Budget Revision request instead.'
        });
      }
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

    const docSummary = await getProjectDocSummary({
      ...item,
      required_documents: JSON.stringify(nextChecklist)
    });

    const requestedStatus = status ? normalizeProjectDbStatus(status) : item.status;
    if (!['pending_documents', 'planned', 'ongoing', 'completed', 'cancelled'].includes(requestedStatus)) {
      return res.status(400).json({ message: 'Invalid implementation status.' });
    }
    if (['planned', 'ongoing', 'completed'].includes(requestedStatus) && !docSummary.documents_complete) {
      return res.status(400).json({
        message: `Cannot set implementation status to "${formatImplementationStatus(requestedStatus)}" until all required document checklist items are checked (${docSummary.checked_count}/${docSummary.required_count}).`
      });
    }

    const nextAlloc = isApprovedProject
      ? item.allocated_amount
      : (allocated_amount !== undefined ? round2(allocated_amount) : item.allocated_amount);

    const nextRefCode = aip_reference_code !== undefined
      ? (aip_reference_code !== null ? (String(aip_reference_code).trim() || null) : null)
      : item.aip_reference_code;

    const nextOriginalAlloc = isApprovedProject
      ? item.original_allocated_amount
      : (nextAlloc !== null && nextAlloc !== undefined ? nextAlloc : item.allocated_amount);

    await db.withTransaction(async (tx) => {
      await tx.run(
        `UPDATE budget_items
         SET aip_reference_code = $1, title = $2, department = $3, category = $4, allocated_amount = $5,
             original_allocated_amount = $6,
             status = $7, funding_source = $8, aip_year = $9, description = $10, required_documents = $11,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $12`,
        [
          nextRefCode,
          title || item.title,
          department || item.department,
          category || item.category,
          nextAlloc,
          nextOriginalAlloc,
          requestedStatus,
          isApprovedProject ? item.funding_source : (funding_source || item.funding_source),
          isApprovedProject ? item.aip_year : (aip_year !== undefined ? parseInt(aip_year, 10) : item.aip_year),
          description !== undefined ? description : item.description,
          JSON.stringify(nextChecklist),
          req.params.id
        ]
      );

      if (sdgValidation.provided) {
        await replaceProjectSdgs(req.params.id, sdgValidation.ids, tx);
      }
    });

    await syncBudgetItemDocumentStatus(req.params.id);

    const updatedItem = await db.get(
      `SELECT b.*, COALESCE(b.original_allocated_amount, b.allocated_amount) AS original_allocated_amount,
              COALESCE(b.approval_status, 'Draft') AS approval_status,
              u.full_name AS created_by_name
       FROM budget_items b LEFT JOIN users u ON b.created_by = u.id WHERE b.id = $1`,
      [req.params.id]
    );
    const [withSdgs] = await attachSdgsToProjects(updatedItem ? [updatedItem] : []);
    const hydratedItem = withSdgs ? { ...withSdgs, ...(await getProjectDocSummary(withSdgs)) } : null;

    await logAudit(req.user.id, 'BUDGET_UPDATE', 'budget_items', req.params.id, `Updated budget item: ${title || item.title}`, req.ip);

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

// DELETE /api/budget/:id
router.delete('/:id', authenticateToken, roleCheck(FINANCE_ROLES), async (req, res) => {
  try {
    const item = await db.get('SELECT * FROM budget_items WHERE id = $1', [req.params.id]);
    if (!item) return res.status(404).json({ message: 'Budget item not found.' });
    if (item.approval_status === 'Approved') return res.status(400).json({ message: 'Cannot delete an Approved AIP project.' });

    const expRow = await db.get('SELECT COUNT(*)::int AS count FROM expenditure_records WHERE budget_item_id = $1', [req.params.id]);
    if (Number(expRow?.count || 0) > 0) {
      return res.status(400).json({ message: 'Cannot delete budget item because it has associated expenditures.' });
    }

    await db.withTransaction(async (tx) => {
      await tx.run('UPDATE documents SET is_archived = TRUE WHERE budget_item_id = $1 AND COALESCE(is_archived, FALSE) = FALSE', [req.params.id]);
      await tx.run('DELETE FROM budget_items WHERE id = $1', [req.params.id]);
    });

    await logAudit(req.user.id, 'BUDGET_DELETE', 'budget_items', req.params.id, `Deleted unapproved budget item: ${item.title}`, req.ip);
    res.json({ message: 'Budget item deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting budget item.' });
  }
});

module.exports = router;
