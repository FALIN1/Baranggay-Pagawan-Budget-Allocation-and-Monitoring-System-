const express = require('express');
const router = express.Router();
const fs = require('fs');
const path = require('path');
const { db, logAudit, notifyAdmins } = require('../db/database');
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
const {
  supportingUpload,
  SUPPORTING_ALLOWED_EXTS,
  cleanupUploadedFiles,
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

function computeAipMissingRequirements(aipYear) {
  const projects = db.prepare(`
    SELECT * FROM budget_items
    WHERE aip_year = ? AND status != 'cancelled'
    ORDER BY id ASC
  `).all(aipYear);

  const missingList = [];
  let totalOriginal = 0;
  let totalAllocated = 0;

  for (const p of projects) {
    totalOriginal += Number(p.original_allocated_amount ?? p.allocated_amount ?? 0);
    totalAllocated += Number(p.allocated_amount ?? 0);
    const summary = getProjectDocSummary(p);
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

function ensureAipSubmissionHeader(aipYear, userId = null) {
  const existing = db.prepare('SELECT * FROM aip_submissions WHERE aip_year = ?').get(aipYear);
  if (existing) return existing;

  const res = db.prepare(`
    INSERT INTO aip_submissions (aip_year, title, status, submitted_by)
    VALUES (?, ?, 'Draft', ?)
  `).run(aipYear, `FY ${aipYear} Annual Investment Program (AIP)`, userId);

  return db.prepare('SELECT * FROM aip_submissions WHERE id = ?').get(res.lastInsertRowid);
}

// GET /api/budget - list all budget items
router.get('/', authenticateToken, (req, res) => {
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

    if (department) {
      query += ' AND b.department = ?';
      params.push(department);
    }
    if (status) {
      const normalizedFilter = String(status).trim().toLowerCase();
      if (normalizedFilter === 'not_yet_started' || normalizedFilter === 'not yet started' || normalizedFilter === 'planned') {
        query += " AND b.status IN ('pending_documents', 'planned')";
      } else {
        query += ' AND b.status = ?';
        params.push(normalizedFilter);
      }
    }
    if (approval_status) {
      query += " AND COALESCE(b.approval_status, 'Draft') = ?";
      params.push(approval_status);
    }
    if (String(approved_only).toLowerCase() === 'true' || approved_only === '1') {
      query += " AND b.approval_status = 'Approved' AND b.status != 'cancelled'";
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
    const revCounts = db.prepare(`
      SELECT budget_item_id,
             COUNT(CASE WHEN status IN ('Submitted','Under Review','In Progress','Return for Compliance','Returned for Correction') THEN 1 END) AS pending_revisions,
             COUNT(CASE WHEN status = 'Approved' THEN 1 END) AS approved_revisions
      FROM aip_budget_revisions
      GROUP BY budget_item_id
    `).all();
    const revMap = new Map(revCounts.map(r => [r.budget_item_id, r]));

    const enriched = attachSdgsToProjects(items).map(item => {
      const docSummary = getProjectDocSummary(item);
      const revInfo = revMap.get(item.id) || { pending_revisions: 0, approved_revisions: 0 };
      const approvalStatus = item.approval_status || 'Draft';
      return {
        ...item,
        ...docSummary,
        implementation_status: formatImplementationStatus(item.status),
        funding_status: computeAipFundingStatus(item.aip_year, approvalStatus, item.funding_source),
        pending_revisions_count: Number(revInfo.pending_revisions || 0),
        approved_revisions_count: Number(revInfo.approved_revisions || 0)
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
        SUM(COALESCE(original_allocated_amount, allocated_amount)) AS total_original_allocated,
        SUM(used_amount) AS total_used,
        SUM(allocated_amount - used_amount) AS total_remaining,
        COUNT(id) AS project_count
      FROM budget_items
      WHERE aip_year = ? AND status != 'cancelled'
      GROUP BY department
    `).all(parseInt(year, 10));

    res.json(summary);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget summary.' });
  }
});

// =====================================================
// AIP APPROVAL & RESUBMISSION WORKFLOW ENDPOINTS
// =====================================================

// GET /api/budget/aip-submissions - list all FY AIP submissions with live metrics & history
router.get('/aip-submissions', authenticateToken, (req, res) => {
  try {
    // Auto-ensure submission header exists for every aip_year in budget_items
    const years = db.prepare('SELECT DISTINCT aip_year FROM budget_items WHERE aip_year IS NOT NULL ORDER BY aip_year DESC').all();
    for (const { aip_year } of years) {
      ensureAipSubmissionHeader(aip_year);
    }

    const submissions = db.prepare(`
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
      ORDER BY s.aip_year DESC
    `).all();

    const historyRows = db.prepare(`
      SELECT h.*, u.full_name AS acted_by_name
      FROM aip_approval_history h
      LEFT JOIN users u ON h.acted_by = u.id
      ORDER BY h.acted_at DESC, h.id DESC
    `).all();
    const histMap = new Map();
    for (const h of historyRows) {
      if (!histMap.has(h.aip_submission_id)) histMap.set(h.aip_submission_id, []);
      histMap.get(h.aip_submission_id).push(h);
    }

    const hydrated = submissions.map(s => {
      const live = computeAipMissingRequirements(s.aip_year);
      let storedMissing = [];
      try {
        storedMissing = JSON.parse(s.missing_requirements || '[]');
      } catch {
        storedMissing = [];
      }
      return {
        ...s,
        funding_status: computeAipFundingStatus(s.aip_year, s.status),
        project_count: live.projectCount,
        total_original_allocated: live.totalOriginal,
        total_allocated: live.totalAllocated,
        incomplete_projects_count: live.missingCount,
        live_missing_requirements: live.missingList,
        missing_requirements_parsed: storedMissing,
        history: histMap.get(s.id) || []
      };
    });

    res.json(hydrated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving AIP submissions.' });
  }
});

// POST /api/budget/aip/:year/submit - Submit Draft or Resubmit Returned/Rejected AIP for review
router.post('/aip/:year/submit', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const aipYear = parseInt(req.params.year, 10);
  const { remarks } = req.body || {};

  if (!aipYear || isNaN(aipYear)) {
    return res.status(400).json({ message: 'Valid AIP Fiscal Year is required.' });
  }

  try {
    const live = computeAipMissingRequirements(aipYear);
    if (live.projectCount === 0) {
      return res.status(400).json({ message: `Cannot submit FY ${aipYear} AIP because there are no projects recorded for that year.` });
    }

    const header = ensureAipSubmissionHeader(aipYear, req.user.id);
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

    db.transaction(() => {
      db.prepare(`
        UPDATE aip_submissions
        SET status = ?,
            submitted_by = ?,
            submitted_at = CURRENT_TIMESTAMP,
            remarks = COALESCE(NULLIF(?, ''), remarks),
            missing_requirements = ?,
            revision_count = CASE WHEN ? = 'Resubmitted' THEN revision_count + 1 ELSE revision_count END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        nextStatus,
        req.user.id,
        remarks ? String(remarks).trim() : '',
        JSON.stringify(live.missingList),
        nextStatus,
        header.id
      );

      db.prepare(`
        UPDATE budget_items
        SET approval_status = ?, updated_at = CURRENT_TIMESTAMP
        WHERE aip_year = ? AND status != 'cancelled' AND COALESCE(approval_status, 'Draft') != 'Approved'
      `).run(nextStatus, aipYear);

      db.prepare(`
        INSERT INTO aip_approval_history (
          aip_submission_id, aip_year, action, from_status, to_status, remarks,
          missing_requirements, project_count, total_allocated, snapshot_json, acted_by
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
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
      );
    })();

    notifyAdmins(
      `FY ${aipYear} Annual Investment Program (${live.projectCount} projects, ₱${live.totalAllocated.toLocaleString()}) has been ${nextStatus.toLowerCase()} for Barangay Captain review.`,
      'approval',
      ['captain']
    );

    logAudit(req.user.id, 'AIP_SUBMIT', 'aip_submissions', header.id, `${nextStatus} FY ${aipYear} AIP (${live.projectCount} projects, Total: ₱${live.totalAllocated.toLocaleString()})`, req.ip);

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

// POST /api/budget/aip/:year/review - Barangay Captain evaluates, marks in progress, returns for compliance, or approves FY AIP
router.post('/aip/:year/review', authenticateToken, roleCheck(['captain']), (req, res) => {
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
    const header = ensureAipSubmissionHeader(aipYear);
    if (header.status === 'Approved') {
      return res.status(400).json({ message: `FY ${aipYear} AIP is already Approved.` });
    }
    if (header.status === 'Draft' && action === 'approve') {
      return res.status(400).json({ message: 'Please submit the Draft AIP first before final approval.' });
    }

    const live = computeAipMissingRequirements(aipYear);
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

    db.transaction(() => {
      db.prepare(`
        UPDATE aip_submissions
        SET status = ?,
            reviewed_by = ?,
            reviewed_at = CURRENT_TIMESTAMP,
            approved_by = CASE WHEN ? = 'Approved' THEN ? ELSE approved_by END,
            approved_at = CASE WHEN ? = 'Approved' THEN CURRENT_TIMESTAMP ELSE approved_at END,
            remarks = ?,
            missing_requirements = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        targetStatus,
        req.user.id,
        targetStatus, req.user.id,
        targetStatus,
        cleanRemarks || `AIP marked as ${targetStatus}`,
        JSON.stringify(live.missingList),
        header.id
      );

      db.prepare(`
        UPDATE budget_items
        SET approval_status = ?,
            approved_by = CASE WHEN ? = 'Approved' THEN ? ELSE approved_by END,
            approved_at = CASE WHEN ? = 'Approved' THEN CURRENT_TIMESTAMP ELSE approved_at END,
            rejection_reason = CASE WHEN ? = 'Return for Compliance' THEN ? ELSE NULL END,
            updated_at = CURRENT_TIMESTAMP
        WHERE aip_year = ? AND status != 'cancelled'
      `).run(
        targetStatus,
        targetStatus, req.user.id,
        targetStatus,
        targetStatus, cleanRemarks || null,
        aipYear
      );

      // Note: AIP Approval NEVER adds income or released cash to fund_status.
      // It only ensures zero-cash fund buckets exist for tracking.
      const distinctSources = new Set(live.projects.map(p => (p.funding_source || 'General Fund').trim()));
      for (const src of distinctSources) {
        ensureZeroCashFundBucket(src, aipYear, req.user.id);
      }

      db.prepare(`
        INSERT INTO aip_approval_history (
          aip_submission_id, aip_year, action, from_status, to_status, remarks,
          missing_requirements, project_count, total_allocated, snapshot_json, acted_by
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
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
      );
    })();

    if (header.submitted_by && header.submitted_by !== req.user.id) {
      notifyAdmins(
        `FY ${aipYear} AIP has been updated to "${targetStatus}" by Barangay Captain.${cleanRemarks ? ` Remarks: ${cleanRemarks}` : ''}`,
        targetStatus === 'Approved' ? 'success' : 'warning',
        ['treasurer', 'secretary']
      );
    }

    logAudit(
      req.user.id,
      `AIP_${targetStatus.replace(/\s+/g, '_').toUpperCase()}`,
      'aip_submissions',
      header.id,
      `FY ${aipYear} AIP ${header.status} -> ${targetStatus} (${live.projectCount} projects, ₱${live.totalAllocated.toLocaleString()}).${cleanRemarks ? ` Remarks: ${cleanRemarks}` : ''}`,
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

// =====================================================
// AIP BUDGET REVISION & PRICE ADJUSTMENT ENDPOINTS
// =====================================================

// GET /api/budget/revisions - list all budget revision requests with supporting docs & history
router.get('/revisions', authenticateToken, (req, res) => {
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

    if (year) {
      query += ' AND r.aip_year = ?';
      params.push(parseInt(year, 10));
    }
    if (status) {
      query += ' AND r.status = ?';
      params.push(status);
    }
    if (budget_item_id) {
      query += ' AND r.budget_item_id = ?';
      params.push(parseInt(budget_item_id, 10));
    }

    query += ' ORDER BY r.created_at DESC, r.id DESC';
    const revisions = db.prepare(query).all(...params);

    const isResident = req.user.role === 'resident';
    const attMap = isResident ? new Map() : loadAttachmentsMap('revision_id', revisions.map(r => r.id), false);

    const revIds = revisions.map(r => r.id);
    const histMap = new Map();
    if (revIds.length > 0) {
      const ph = revIds.map(() => '?').join(',');
      const histRows = db.prepare(`
        SELECT h.*, u.full_name AS acted_by_name
        FROM aip_revision_history h
        LEFT JOIN users u ON h.acted_by = u.id
        WHERE h.revision_id IN (${ph})
        ORDER BY h.acted_at DESC, h.id DESC
      `).all(...revIds);
      for (const h of histRows) {
        if (!histMap.has(h.revision_id)) histMap.set(h.revision_id, []);
        histMap.get(h.revision_id).push(h);
      }
    }

    const hydrated = revisions.map(r => {
      const fund = findFundRow(r.funding_source, r.aip_year);
      const syncedFund = fund ? syncFundLedger(fund.id) : null;
      return {
        ...r,
        fund_available_cash: syncedFund ? syncedFund.available_amount : 0,
        fund_total_cash: syncedFund ? syncedFund.total_amount : 0,
        attachments: attMap.get(r.id) || [],
        history: histMap.get(r.id) || []
      };
    });

    res.json(hydrated);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget revisions.' });
  }
});

// POST /api/budget/revisions - submit or draft a price adjustment / budget revision request
router.post(
  '/revisions',
  authenticateToken,
  roleCheck(['captain', 'treasurer']),
  supportingUpload.array('files', 10),
  (req, res) => {
    const files = req.files || [];
    const scanCheck = scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Supporting attachment rejected: ${scanCheck.reason}` });
    }
    const { budget_item_id, requested_amount, reason, submit_now, attachment_category } = req.body;

    const projectId = parseInt(budget_item_id, 10);
    const reqAmt = round2(parseFloat(requested_amount));
    const cleanReason = reason ? String(reason).trim() : '';

    if (!projectId || !Number.isFinite(reqAmt) || reqAmt <= 0 || !cleanReason) {
      cleanupUploadedFiles(files);
      return res.status(400).json({ message: 'Project, positive requested amount, and explanation are required.' });
    }

    try {
      const project = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(projectId);
      if (!project) {
        cleanupUploadedFiles(files);
        return res.status(404).json({ message: 'Selected AIP project not found.' });
      }
      if (project.status === 'cancelled') {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: 'Cannot request a budget revision for a cancelled project.' });
      }
      if (reqAmt < round2(project.used_amount)) {
        cleanupUploadedFiles(files);
        return res.status(400).json({
          message: `Requested revised amount (₱${reqAmt.toLocaleString()}) cannot be lower than already disbursed amount (₱${Number(project.used_amount).toLocaleString()}).`
        });
      }

      const origAmt = round2(project.original_allocated_amount ?? project.allocated_amount);
      const prevAmt = round2(project.allocated_amount);
      const diffAmt = round2(reqAmt - prevAmt);
      if (diffAmt === 0) {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: 'Requested amount is identical to the current project budget.' });
      }

      const initialStatus = submit_now === false || String(submit_now) === 'false' || submit_now === '0'
        ? 'Draft'
        : 'Submitted';

      const { revId, attachments } = db.transaction(() => {
        // Ensure original_allocated_amount is frozen
        if (project.original_allocated_amount === null || project.original_allocated_amount === undefined) {
          db.prepare('UPDATE budget_items SET original_allocated_amount = allocated_amount WHERE id = ?').run(project.id);
        }

        const result = db.prepare(`
          INSERT INTO aip_budget_revisions (
            budget_item_id, aip_year, original_amount, previous_amount, requested_amount,
            difference_amount, reason, status, requested_by
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          project.id,
          project.aip_year,
          origAmt,
          prevAmt,
          reqAmt,
          diffAmt,
          cleanReason,
          initialStatus,
          req.user.id
        );

        const id = result.lastInsertRowid;
        const savedAtts = saveTransactionAttachments(files, {
          userId: req.user.id,
          department: project.department,
          type: 'AIP Revision Supporting Document',
          attachmentCategory: attachment_category || 'Quotation / Cost Estimate',
          revisionId: id
        });

        db.prepare(`
          INSERT INTO aip_revision_history (revision_id, action, from_status, to_status, remarks, requested_amount, acted_by)
          VALUES (?, ?, NULL, ?, ?, ?, ?)
        `).run(id, initialStatus, initialStatus, cleanReason, reqAmt, req.user.id);

        return { revId: id, attachments: savedAtts };
      })();

      if (initialStatus === 'Submitted') {
        notifyAdmins(
          `Budget revision request for "${project.title}" (FY ${project.aip_year}): ₱${prevAmt.toLocaleString()} -> ₱${reqAmt.toLocaleString()} awaits Barangay Captain approval.`,
          'approval',
          ['captain']
        );
      }

      logAudit(
        req.user.id,
        'AIP_REVISION_CREATE',
        'aip_budget_revisions',
        revId,
        `Created ${initialStatus} budget revision #${revId} for "${project.title}" (FY ${project.aip_year}): Original ₱${origAmt.toLocaleString()}, Current ₱${prevAmt.toLocaleString()} -> Requested ₱${reqAmt.toLocaleString()} (${diffAmt >= 0 ? '+' : ''}₱${diffAmt.toLocaleString()}). Official allocation NOT yet changed.`,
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
      cleanupUploadedFiles(files);
      res.status(500).json({ message: 'Error creating budget revision request.' });
    }
  }
);

// PUT /api/budget/revisions/:revId - update Draft or Returned revision & optionally attach extra documents
router.put(
  '/revisions/:revId',
  authenticateToken,
  roleCheck(['captain', 'treasurer']),
  supportingUpload.array('files', 10),
  (req, res) => {
    const files = req.files || [];
    const scanCheck = scanFilesOrReject(files, { allowedExts: SUPPORTING_ALLOWED_EXTS, userId: req.user.id, ip: req.ip });
    if (!scanCheck.ok) {
      return res.status(400).json({ message: `Supporting attachment rejected: ${scanCheck.reason}` });
    }
    const { requested_amount, reason, resubmit, attachment_category } = req.body;

    try {
      const rev = db.prepare(`
        SELECT r.*, b.department, b.title AS project_title, b.used_amount, b.allocated_amount AS current_budget
        FROM aip_budget_revisions r
        INNER JOIN budget_items b ON r.budget_item_id = b.id
        WHERE r.id = ?
      `).get(req.params.revId);

      if (!rev) {
        cleanupUploadedFiles(files);
        return res.status(404).json({ message: 'Budget revision request not found.' });
      }
      if (!['Draft', 'Returned for Correction'].includes(rev.status)) {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: `Revision cannot be edited while status is "${rev.status}".` });
      }

      const nextReqAmt = requested_amount !== undefined ? round2(parseFloat(requested_amount)) : rev.requested_amount;
      const nextReason = reason !== undefined ? String(reason).trim() : rev.reason;
      const nextDiff = round2(nextReqAmt - rev.current_budget);

      if (!Number.isFinite(nextReqAmt) || nextReqAmt <= 0 || !nextReason) {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: 'Valid requested amount and explanation are required.' });
      }
      if (nextReqAmt < round2(rev.used_amount)) {
        cleanupUploadedFiles(files);
        return res.status(400).json({ message: 'Requested amount cannot be below already disbursed expenditures.' });
      }

      const shouldSubmit = resubmit === true || String(resubmit) === 'true' || resubmit === '1';
      const nextStatus = shouldSubmit ? 'Submitted' : rev.status;

      const addedAtts = db.transaction(() => {
        db.prepare(`
          UPDATE aip_budget_revisions
          SET requested_amount = ?,
              difference_amount = ?,
              reason = ?,
              status = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(nextReqAmt, nextDiff, nextReason, nextStatus, rev.id);

        const saved = saveTransactionAttachments(files, {
          userId: req.user.id,
          department: rev.department,
          type: 'AIP Revision Supporting Document',
          attachmentCategory: attachment_category || 'Quotation / Cost Estimate',
          revisionId: rev.id
        });

        db.prepare(`
          INSERT INTO aip_revision_history (revision_id, action, from_status, to_status, remarks, requested_amount, acted_by)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(rev.id, shouldSubmit ? 'Resubmitted' : 'Updated', rev.status, nextStatus, nextReason, nextReqAmt, req.user.id);

        return saved;
      })();

      logAudit(
        req.user.id,
        'AIP_REVISION_UPDATE',
        'aip_budget_revisions',
        rev.id,
        `Updated revision #${rev.id} for "${rev.project_title}": ₱${rev.requested_amount} -> ₱${nextReqAmt} (${nextStatus})`,
        req.ip
      );

      res.json({
        message: shouldSubmit ? 'Revision corrected and resubmitted for approval.' : 'Revision draft updated.',
        status: nextStatus,
        added_attachments: addedAtts
      });
    } catch (err) {
      console.error(err);
      cleanupUploadedFiles(files);
      res.status(500).json({ message: 'Error updating budget revision.' });
    }
  }
);

// POST /api/budget/revisions/:revId/action - review, return, reject, or approve revision
router.post('/revisions/:revId/action', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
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

  if (action !== 'submit' && req.user.role !== 'captain') {
    return res.status(403).json({ message: 'Only the Barangay Captain can review, return, reject, or approve budget revisions.' });
  }

  const cleanRemarks = remarks ? String(remarks).trim() : '';
  if (['return', 'reject'].includes(action) && !cleanRemarks) {
    return res.status(400).json({ message: `Reviewer remarks are required when choosing to ${action} a budget revision.` });
  }

  try {
    const rev = db.prepare(`
      SELECT r.*, b.title AS project_title, b.allocated_amount AS current_allocated, b.original_allocated_amount,
             b.used_amount, b.funding_source, b.aip_year AS item_year
      FROM aip_budget_revisions r
      INNER JOIN budget_items b ON r.budget_item_id = b.id
      WHERE r.id = ?
    `).get(req.params.revId);

    if (!rev) {
      return res.status(404).json({ message: 'Budget revision request not found.' });
    }
    if (['Approved', 'Rejected'].includes(rev.status)) {
      return res.status(400).json({ message: `This revision request is already finalized (${rev.status}).` });
    }

    if (action === 'approve') {
      if (rev.requested_amount < round2(rev.used_amount)) {
        return res.status(400).json({
          message: `Cannot approve revision to ₱${rev.requested_amount.toLocaleString()} because ₱${Number(rev.used_amount).toLocaleString()} has already been spent.`
        });
      }

      const fund = findFundRow(rev.funding_source, rev.aip_year);
      const syncedFund = fund ? syncFundLedger(fund.id) : null;
      const diffFromCurrent = round2(rev.requested_amount - rev.current_allocated);

      // If increasing budget, verify available cash if funding_verified isn't explicitly acknowledged or check if fund cash covers delta
      if (diffFromCurrent > 0 && syncedFund && syncedFund.total_amount > 0) {
        const currentAipSumRow = db.prepare(`
          SELECT COALESCE(SUM(allocated_amount), 0) AS total
          FROM budget_items
          WHERE aip_year = ? AND status != 'cancelled' AND LOWER(funding_source) = LOWER(?)
        `).get(rev.aip_year, rev.funding_source);
        const projectedAipTotal = round2(currentAipSumRow.total + diffFromCurrent);
        if (projectedAipTotal > syncedFund.total_amount && funding_verified !== true && String(funding_verified) !== 'true') {
          return res.status(400).json({
            message: `Funding availability check warning: Revised AIP total for "${rev.funding_source}" (₱${projectedAipTotal.toLocaleString()}) exceeds current received/released fund cash (₱${syncedFund.total_amount.toLocaleString()}). Confirm funding source verification before approving.`
          });
        }
      }

      db.transaction(() => {
        // Never overwrite original_allocated_amount!
        db.prepare(`
          UPDATE budget_items
          SET original_allocated_amount = COALESCE(original_allocated_amount, allocated_amount),
              allocated_amount = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(rev.requested_amount, rev.budget_item_id);

        db.prepare(`
          UPDATE aip_budget_revisions
          SET status = 'Approved',
              previous_amount = ?,
              difference_amount = ?,
              funding_verified = 1,
              reviewer_remarks = COALESCE(NULLIF(?, ''), reviewer_remarks),
              reviewed_by = ?,
              reviewed_at = CURRENT_TIMESTAMP,
              approved_by = ?,
              approved_at = CURRENT_TIMESTAMP,
              final_approved_amount = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(
          rev.current_allocated,
          diffFromCurrent,
          cleanRemarks,
          req.user.id,
          req.user.id,
          rev.requested_amount,
          rev.id
        );

        db.prepare(`
          INSERT INTO aip_revision_history (revision_id, action, from_status, to_status, remarks, requested_amount, acted_by)
          VALUES (?, 'Approved', ?, 'Approved', ?, ?, ?)
        `).run(
          rev.id,
          rev.status,
          cleanRemarks || `Approved revised allocation ₱${rev.requested_amount.toLocaleString()} (Original ₱${rev.original_amount.toLocaleString()} preserved)`,
          rev.requested_amount,
          req.user.id
        );
      })();

      logAudit(
        req.user.id,
        'AIP_REVISION_APPROVE',
        'aip_budget_revisions',
        rev.id,
        `Approved revision #${rev.id} on "${rev.project_title}" (FY ${rev.aip_year}): Original ₱${rev.original_amount.toLocaleString()} preserved; Official allocation updated ₱${rev.current_allocated.toLocaleString()} -> ₱${rev.requested_amount.toLocaleString()}.`,
        req.ip
      );

      if (rev.requested_by && rev.requested_by !== req.user.id) {
        notifyAdmins(
          `Budget revision for "${rev.project_title}" was APPROVED at ₱${rev.requested_amount.toLocaleString()}.`,
          'success',
          ['treasurer']
        );
      }

      return res.json({
        message: `Revision approved! Official project allocation updated to ₱${rev.requested_amount.toLocaleString()} while original amount ₱${rev.original_amount.toLocaleString()} remains preserved.`,
        final_approved_amount: rev.requested_amount
      });
    }

    // submit, under_review, return, reject
    db.transaction(() => {
      db.prepare(`
        UPDATE aip_budget_revisions
        SET status = ?,
            reviewer_remarks = COALESCE(NULLIF(?, ''), reviewer_remarks),
            reviewed_by = CASE WHEN ? != 'Submitted' THEN ? ELSE reviewed_by END,
            reviewed_at = CASE WHEN ? != 'Submitted' THEN CURRENT_TIMESTAMP ELSE reviewed_at END,
            rejected_by = CASE WHEN ? = 'Rejected' THEN ? ELSE rejected_by END,
            rejected_at = CASE WHEN ? = 'Rejected' THEN CURRENT_TIMESTAMP ELSE rejected_at END,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        targetStatus,
        cleanRemarks,
        targetStatus, req.user.id,
        targetStatus,
        targetStatus, req.user.id,
        targetStatus,
        rev.id
      );

      db.prepare(`
        INSERT INTO aip_revision_history (revision_id, action, from_status, to_status, remarks, requested_amount, acted_by)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(rev.id, targetStatus, rev.status, targetStatus, cleanRemarks || `Moved to ${targetStatus}`, rev.requested_amount, req.user.id);
    })();

    logAudit(
      req.user.id,
      `AIP_REVISION_${targetStatus.replace(/\s+/g, '_').toUpperCase()}`,
      'aip_budget_revisions',
      rev.id,
      `Revision #${rev.id} on "${rev.project_title}": ${rev.status} -> ${targetStatus}.${cleanRemarks ? ` Remarks: ${cleanRemarks}` : ''}`,
      req.ip
    );

    if (rev.requested_by && rev.requested_by !== req.user.id) {
      notifyAdmins(
        `Budget revision for "${rev.project_title}" is now "${targetStatus}".${cleanRemarks ? ` Remarks: ${cleanRemarks}` : ''}`,
        targetStatus === 'Rejected' || targetStatus === 'Returned for Correction' ? 'warning' : 'info',
        ['treasurer']
      );
    }

    res.json({ message: `Budget revision marked as "${targetStatus}".`, status: targetStatus });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error updating budget revision status.' });
  }
});

// Helper to build normalized checklist and ensure zero-cash fund bucket + AIP submission header
// IMPORTANT: AIP creation/approval NEVER adds fake cash or income to fund_status.
function insertBudgetItemsWithSync(rows, yearNum, userId) {
  const insertStmt = db.prepare(`
    INSERT INTO budget_items (
      title, department, category, allocated_amount, original_allocated_amount, used_amount,
      status, approval_status, funding_source, aip_year, description, required_documents, created_by
    )
    VALUES (?, ?, ?, ?, ?, 0, 'pending_documents', 'Draft', ?, ?, ?, ?, ?)
  `);

  const createdIds = [];
  let totalAllocation = 0;
  const distinctSources = new Set();
  const syncedFunds = { created: [], updated: [] };

  const tx = db.transaction((entries) => {
    ensureAipSubmissionHeader(yearNum, userId);

    for (const row of entries) {
      const amt = round2(parseFloat(row.allocated_amount));
      totalAllocation += amt;
      const sourceLabel = (row.funding_source && String(row.funding_source).trim()) || 'General Fund';
      distinctSources.add(sourceLabel);

      let checklist = parseChecklist(row.required_documents, true);
      if (checklist.length === 0) {
        checklist = DEFAULT_REQUIRED_DOCUMENTS.map(label => ({ label, checked: false }));
      }

      const result = insertStmt.run(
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
      );
      const newId = result.lastInsertRowid;
      createdIds.push(newId);

      if (row._validatedSdgIds && row._validatedSdgIds.length > 0) {
        replaceProjectSdgs(newId, row._validatedSdgIds);
      }
    }

    for (const src of distinctSources) {
      const { fund, created } = ensureZeroCashFundBucket(src, yearNum, userId);
      if (created) {
        syncedFunds.created.push(fund.fund_name);
      } else {
        syncedFunds.updated.push(fund.fund_name);
      }
    }
  });

  tx(rows);
  return { createdIds, totalAllocation: round2(totalAllocation), syncedFunds };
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
    const existingSub = db.prepare('SELECT status FROM aip_submissions WHERE aip_year = ?').get(yearNum);
    if (existingSub && existingSub.status === 'Approved') {
      return res.status(400).json({ message: `FY ${yearNum} AIP is already Approved and locked. Use Budget Revisions or prepare a supplemental AIP.` });
    }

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
router.post('/bulk', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  const { aip_year, items } = req.body;

  const yearNum = parseInt(aip_year, 10);
  if (!yearNum || isNaN(yearNum)) {
    return res.status(400).json({ message: 'Valid Fiscal Year (AIP Year) is required.' });
  }

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ message: 'Please include at least one project in the Annual Investment Program.' });
  }

  const existingSub = db.prepare('SELECT status FROM aip_submissions WHERE aip_year = ?').get(yearNum);
  if (existingSub && existingSub.status === 'Approved') {
    return res.status(400).json({
      message: `FY ${yearNum} AIP is already Approved. Approved AIP amounts cannot be overwritten directly.`
    });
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
      `Created FY ${yearNum} AIP Draft with ${items.length} projects (Total Proposed Allocation: ₱${totalAllocation.toLocaleString()}) — no cash auto-credited to income/funds.`,
      req.ip
    );

    res.status(201).json({
      message: `Saved FY ${yearNum} AIP Draft with ${items.length} project(s) (${syncedFunds.created.length} fund bucket(s) initialized at ₱0 cash). Submit for review once supporting documents are attached.`,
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

// GET /api/budget/:id - retrieve a single AIP project with doc checklist, aligned SDGs, and revision history
router.get('/:id', authenticateToken, (req, res) => {
  try {
    const item = db.prepare(`
      SELECT b.*,
             COALESCE(b.original_allocated_amount, b.allocated_amount) AS original_allocated_amount,
             COALESCE(b.approval_status, 'Draft') AS approval_status,
             u.full_name AS created_by_name,
             u2.full_name AS approved_by_name
      FROM budget_items b
      LEFT JOIN users u ON b.created_by = u.id
      LEFT JOIN users u2 ON b.approved_by = u2.id
      WHERE b.id = ?
    `).get(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Budget item not found.' });
    }
    const [withSdgs] = attachSdgsToProjects([item]);
    const summary = getProjectDocSummary(withSdgs);
    const revisions = db.prepare('SELECT * FROM aip_budget_revisions WHERE budget_item_id = ? ORDER BY created_at DESC').all(item.id);
    res.json({
      ...withSdgs,
      ...summary,
      revisions
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error retrieving budget item.' });
  }
});

// GET /api/budget/:id/documents - get supporting document checklist & uploads for a project
router.get('/:id/documents', authenticateToken, (req, res) => {
  if (req.user.role === 'resident') {
    return res.status(403).json({ message: 'Forbidden. Internal project supporting documents are not public.' });
  }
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
      checklist.push({ label: trimmedLabel, checked: false });
    } else if (action === 'toggle') {
      const idx = checklist.findIndex(c => c.label.toLowerCase() === targetLower);
      if (idx === -1) {
        return res.status(404).json({ message: 'Checklist item not found.' });
      }
      const nextChecked = checked !== undefined ? Boolean(checked) : !checklist[idx].checked;
      const attachedFile = db.prepare(
        'SELECT id FROM documents WHERE budget_item_id = ? AND COALESCE(is_archived, 0) = 0 AND LOWER(requirement_label) = LOWER(?) LIMIT 1'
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
        ? `Checklist complete! "${item.title}" documents verified and marked Not Yet Started (ready for implementation).`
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

// PUT /api/budget/:id - update budget item (protects Approved AIP amounts!)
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

    const docSummary = getProjectDocSummary({
      ...item,
      required_documents: JSON.stringify(nextChecklist)
    });

    const requestedStatus = status ? normalizeProjectDbStatus(status) : item.status;
    if (!['pending_documents', 'planned', 'ongoing', 'completed', 'cancelled'].includes(requestedStatus)) {
      return res.status(400).json({ message: 'Invalid implementation status.' });
    }
    if (['planned', 'ongoing', 'completed'].includes(requestedStatus) && !docSummary.documents_complete) {
      return res.status(400).json({
        message: `Cannot set implementation status to "${formatImplementationStatus(requestedStatus)}" until all required document checklist items are checked (${docSummary.checked_count}/${docSummary.required_count}). Missing: ${docSummary.missing_documents.join(', ')}.`
      });
    }

    const nextAlloc = isApprovedProject
      ? item.allocated_amount
      : (allocated_amount !== undefined ? round2(allocated_amount) : item.allocated_amount);

    db.transaction(() => {
      db.prepare(`
        UPDATE budget_items
        SET title = ?, department = ?, category = ?, allocated_amount = ?,
            original_allocated_amount = CASE WHEN ? THEN original_allocated_amount ELSE COALESCE(?, allocated_amount) END,
            status = ?, funding_source = ?, aip_year = ?, description = ?, required_documents = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(
        title || item.title,
        department || item.department,
        category || item.category,
        nextAlloc,
        isApprovedProject ? 1 : 0,
        nextAlloc,
        requestedStatus,
        isApprovedProject ? item.funding_source : (funding_source || item.funding_source),
        isApprovedProject ? item.aip_year : (aip_year !== undefined ? parseInt(aip_year, 10) : item.aip_year),
        description !== undefined ? description : item.description,
        JSON.stringify(nextChecklist),
        req.params.id
      );

      if (sdgValidation.provided) {
        replaceProjectSdgs(req.params.id, sdgValidation.ids);
      }
    })();

    syncBudgetItemDocumentStatus(req.params.id);

    const updatedItem = db.prepare(`
      SELECT b.*, COALESCE(b.original_allocated_amount, b.allocated_amount) AS original_allocated_amount,
             COALESCE(b.approval_status, 'Draft') AS approval_status,
             u.full_name AS created_by_name
      FROM budget_items b LEFT JOIN users u ON b.created_by = u.id WHERE b.id = ?
    `).get(req.params.id);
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

// DELETE /api/budget/:id - delete budget item (protected if approved or has expenditures)
router.delete('/:id', authenticateToken, roleCheck(['captain', 'treasurer']), (req, res) => {
  try {
    const item = db.prepare('SELECT * FROM budget_items WHERE id = ?').get(req.params.id);
    if (!item) {
      return res.status(404).json({ message: 'Budget item not found.' });
    }
    if (item.approval_status === 'Approved') {
      return res.status(400).json({ message: 'Cannot delete an Approved AIP project.' });
    }

    const expendituresCount = db.prepare('SELECT COUNT(*) AS count FROM expenditure_records WHERE budget_item_id = ?').get(req.params.id).count;
    if (expendituresCount > 0) {
      return res.status(400).json({ message: 'Cannot delete budget item because it has associated expenditures.' });
    }

    db.transaction(() => {
      db.prepare(`
        UPDATE documents
        SET is_archived = 1, archived_at = CURRENT_TIMESTAMP, archived_by = ?
        WHERE budget_item_id = ? AND COALESCE(is_archived, 0) = 0
      `).run(req.user.id, req.params.id);
      db.prepare('DELETE FROM budget_items WHERE id = ?').run(req.params.id);
    })();

    logAudit(req.user.id, 'BUDGET_DELETE', 'budget_items', req.params.id, `Deleted unapproved budget item: ${item.title} (FY ${item.aip_year}, ₱${item.allocated_amount})`, req.ip);

    res.json({ message: 'Budget item deleted successfully.' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: 'Error deleting budget item.' });
  }
});

module.exports = router;
