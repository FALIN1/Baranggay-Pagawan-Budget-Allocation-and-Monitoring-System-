/**
 * MANUAL REDACTION PIPELINE
 * -------------------------
 * Automatic OCR/signature guessing has been removed as the source of redaction
 * boxes. This module now:
 *  - stores the uploaded original privately and immediately creates a verified
 *    redacted copy with ZERO boxes (nothing guessed, nothing burned) so the
 *    document is previewable/downloadable right away; and
 *  - completes legacy queued jobs using only boxes ALREADY STORED on the row
 *    (never re-runs OCR detection).
 * Users place boxes explicitly in the editor; those boxes are burned by
 * regenerateRedactedFromOriginal() in routes/documents.js.
 */
const path = require('path');
const { db, logAudit } = require('../db/database');
const { downloadPrivateObjectBuffer, uploadPrivateObject, DEFAULT_BUCKET } = require('./storage');
const { generateRedactedCopy, verifyRedactedOutput } = require('./redaction');
const { buildDocumentPreviewPayload } = require('./documentPreview');
const { generatePrivateObjectKey } = require('./attachments');
const { verifiedManualBoxes } = require('./manualProvenance');
const { isSecurityBlockedDoc } = require('./fileScanner');

const MAX_ATTEMPTS = 3;
const CLAIM_TIMEOUT_MS = 10 * 60 * 1000;
// Processing deadline: on Vercel it must stay below the 30s function cap; in
// standalone Node there is no such cap, so a generous bound applies instead
// (a multi-page scan legitimately needs minutes, not 25s). Deadline expiries
// requeue WITHOUT consuming an attempt (see catch below) so the queue worker
// (standalone loop / Vercel Cron / staff lazy-claim) resumes automatically.
const IS_VERCEL = Boolean(process.env.VERCEL);
const PROCESS_DEADLINE_MS = IS_VERCEL
  ? Math.max(5000, Math.min(28000, Number(process.env.PROCESS_DEADLINE_MS || 25000)))
  : Math.max(60000, Number(process.env.PROCESS_DEADLINE_MS || 300000));

function checkDeadline(startedAt) {
  if (Date.now() - startedAt > PROCESS_DEADLINE_MS) {
    const err = new Error('Processing deadline exceeded; document will be retried by the queue worker.');
    err.code = 'PROCESS_DEADLINE';
    throw err;
  }
}

function isLinkedAttachment(doc) {
  return Boolean(doc.budget_item_id || doc.income_record_id || doc.expenditure_record_id || doc.revision_id);
}

/**
 * Same pristine-source rule as routes/documents.js: regeneration may only
 * start from `original_file_path` when it is distinct from the served
 * servant. The sole exception is a never-served pre-v4 row (no servant ever
 * created, status unset/'none') whose `file_path` is the untouched upload.
 * Anything else would re-burn an already-redacted servant and preserve
 * legacy automatic rectangles forever, so the job fails closed instead.
 */
function hasPristineSource(doc) {
  if (!doc) return false;
  const original = doc.original_file_path ? String(doc.original_file_path) : '';
  const servant = doc.redacted_file_path ? String(doc.redacted_file_path) : '';
  const served = doc.file_path ? String(doc.file_path) : '';
  if (original && original !== servant && original !== served) return true;
  // Never-served rows (freshly stored original awaiting first processing, or
  // pre-v4 rows): no servant exists yet, so nothing has ever been burned or
  // served from `file_path` — it is still the untouched upload. Once a
  // servant exists (completed/approved), aliasing means poisoned bytes.
  const status = String(doc.redaction_status || 'none').toLowerCase();
  return !servant && !['completed', 'approved'].includes(status);
}
function redactFolderFor(doc) {
  return isLinkedAttachment(doc) ? 'attachments' : 'library';
}

async function updateProcessStatus(docId, status, extra = {}) {
  const sets = ['process_status = $1', 'process_updated_at = CURRENT_TIMESTAMP'];
  const params = [status];
  if (extra.error !== undefined) { params.push(extra.error); sets.push(`process_error = $${params.length}`); }
  params.push(docId);
  await db.run(`UPDATE documents SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
}

function parseStoredBoxes(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '[]') : (Array.isArray(raw) ? raw : []);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function prebuildAndCachePreview(docRow, redactedBuffer, mimeType, redactedExt) {
  try {
    const payload = await buildDocumentPreviewPayload(redactedBuffer, `preview${redactedExt}`, mimeType, null);
    await db.run(
      'UPDATE documents SET preview_payload = $1, preview_updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [JSON.stringify(payload), docRow.id]
    );
  } catch (e) {
    console.warn(`Preview prebuild failed for doc ${docRow.id}:`, e.message);
  }
}


/**
 * Claims one pending/failed job atomically (prevents duplicate processing),
 * generates a verified redacted copy from the STORED manual boxes (zero boxes
 * for fresh uploads — nothing is guessed), stores it, prebuilds+caches the
 * preview payload, and marks the document Ready. Never runs OCR detection.
 */
async function processDocumentById(docId, { actorUserId = null, force = false } = {}) {
  const doc = await db.get('SELECT * FROM documents WHERE id = $1', [docId]);
  if (!doc) return { ok: false, reason: 'not_found' };
  // STRICT ORIGINAL-CONTENT RULE: a quarantined (active-content) document is
  // never processed into a served copy — sanitized or otherwise. The exact
  // original stays preserved privately and blocked.
  if (isSecurityBlockedDoc(doc)) return { ok: false, reason: 'security_blocked' };
  const currentStatus = String(doc.process_status || '').toLowerCase();
  // Preservation guard: an existing servable copy is NEVER regenerated by
  // the background/lazy queue. Only rows with no servant are processed;
  // replacing an existing stored object happens solely through an explicit
  // staff editor save (PUT /redactions) or a forced staff process call.
  const redactionStatus = String(doc.redaction_status || '').toLowerCase();
  if (!force && doc.redacted_file_path && (currentStatus === 'completed' || ['completed', 'approved'].includes(redactionStatus))) {
    return { ok: true, skipped: true };
  }
  // Attempt cap across ALL entry points (H-2): exhausted jobs are never re-claimed
  // by lazy polls, explicit process calls, or the claim SQL. Explicit staff retry
  // goes through retryDocument (resets attempts to 0).
  if (Number(doc.process_attempts || 0) >= MAX_ATTEMPTS && currentStatus !== 'completed') {
    return { ok: false, reason: 'attempts_exhausted' };
  }
  if (!force && ['processing', 'redacting', 'verifying'].includes(currentStatus)) {
    const claimedAgo = doc.process_claimed_at ? (Date.now() - new Date(doc.process_claimed_at).getTime()) : Infinity;
    if (claimedAgo < CLAIM_TIMEOUT_MS) return { ok: false, reason: 'already_processing' };
  }
  let claimed;
  try {
    claimed = await db.get(
      `UPDATE documents
       SET process_status = 'processing',
           process_claimed_at = CURRENT_TIMESTAMP,
           process_updated_at = CURRENT_TIMESTAMP,
           process_attempts = COALESCE(process_attempts, 0) + 1,
           process_error = NULL
       WHERE id = $1
         AND COALESCE(process_attempts, 0) < $3
         AND (process_status IN ('pending', 'failed')
              OR (process_status IN ('processing', 'redacting', 'verifying')
                  AND process_claimed_at < NOW() - INTERVAL '10 minutes')
              OR $2 = TRUE)
       RETURNING *`,
      [docId, force, MAX_ATTEMPTS]
    );
  } catch (e) {
    return { ok: false, reason: 'claim_failed', error: e.message };
  }
  if (!claimed) return { ok: false, reason: 'already_processing' };
  const work = claimed;
  const startedAt = Date.now();
  try {
    if (!hasPristineSource(work)) {
      throw new Error('A pristine original is unavailable for this document, so it cannot be safely rebuilt. Please re-upload the document; no automatic boxes will be created.');
    }
    const sourcePath = work.original_file_path || work.file_path;
    if (!sourcePath) throw new Error('Original document is missing in storage.');
    const buffer = await downloadPrivateObjectBuffer(sourcePath, work.storage_bucket || DEFAULT_BUCKET);
    const origName = work.original_filename || path.basename(sourcePath);
    checkDeadline(startedAt);
    // STRICT MANUAL-ONLY: boxes come ONLY from what was stored on the row AND
    // carry a valid server proof for this document (manualProvenance).
    // `category: 'manual'` alone is never trusted. Legacy AUTOMATIC boxes —
    // including manual-stamped fakes — are dropped here too and never
    // re-burned. Fresh uploads store [] so the initial copy burns nothing.
    // OCR is never run.
    const storedBoxes = verifiedManualBoxes(work.id, parseStoredBoxes(work.redaction_boxes)).boxes;
    await updateProcessStatus(work.id, 'redacting');
    checkDeadline(startedAt);
    const redacted = await generateRedactedCopy({
      buffer, filePath: origName, boxes: storedBoxes, title: work.title || 'Document'
    });
    checkDeadline(startedAt);
    await updateProcessStatus(work.id, 'verifying');
    await verifyRedactedOutput({ boxes: storedBoxes, redactedBuffer: redacted.buffer, redactedExt: redacted.ext });
    const baseName = path.basename(origName, path.extname(origName)) || 'document';
    const redactedKey = generatePrivateObjectKey(redactFolderFor(work), `${baseName}${redacted.ext}`);
    await uploadPrivateObject({
      buffer: redacted.buffer, objectPath: redactedKey,
      contentType: redacted.mimeType, bucket: work.storage_bucket || DEFAULT_BUCKET
    });
    await db.run(
      `UPDATE documents
       SET file_path = $1, mime_type = $2, file_size = $3,
           redacted_file_path = $1, redacted_mime_type = $2, redacted_file_size = $3,
           redaction_boxes = $4, redaction_status = 'completed',
           redacted_at = CURRENT_TIMESTAMP, redacted_by = $5,
           process_status = 'completed', process_error = NULL,
           preview_payload = NULL, preview_updated_at = NULL,
           process_updated_at = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [redactedKey, redacted.mimeType, redacted.buffer.length, JSON.stringify(storedBoxes),
       actorUserId || work.uploaded_by || null, work.id]
    );
    await prebuildAndCachePreview(work, redacted.buffer, redacted.mimeType, redacted.ext);
    await logAudit(actorUserId || work.uploaded_by || null, 'DOCUMENT_REDACTION_COMPLETED', 'documents', work.id,
      `Manual redaction copy prepared for "${work.title}" (${storedBoxes.length} box(es))`, null);
    return { ok: true, boxes: storedBoxes };
  } catch (err) {
    console.error(`Document processing failed for #${docId}:`, err.message);
    if (err.code === 'PROCESS_DEADLINE') {
      // Timeout ≠ failure: put the job straight back to pending WITHOUT marking
      // redaction failed and WITHOUT burning an attempt, so the standalone
      // worker / Cron / next staff view resumes it automatically.
      await db.run(
        `UPDATE documents SET process_status = 'pending', process_error = $1,
             process_claimed_at = NULL, process_attempts = GREATEST(COALESCE(process_attempts, 1) - 1, 0),
             process_updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [String(err.message || 'Processing deadline exceeded').slice(0, 500), docId]
      ).catch(() => {});
      return { ok: false, reason: 'deadline', error: err.message };
    }
    await db.run(
      `UPDATE documents SET process_status = 'failed', process_error = $1,
           redaction_status = 'failed', process_updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
      [String(err.message || 'Processing failed').slice(0, 500), docId]
    ).catch(() => {});
    return { ok: false, reason: 'failed', error: err.message };
  }
}

/** Processes all currently claimable jobs (pending / stale-claimed / retryable failed). */
async function processPendingJobs(limit = 5) {
  const rows = await db.all(
    `SELECT id FROM documents
     WHERE (process_status = 'pending'
            OR (process_status IN ('failed') AND COALESCE(process_attempts, 0) < $2)
            OR (process_status IN ('processing', 'redacting', 'verifying')
                AND process_claimed_at < NOW() - INTERVAL '10 minutes'))
       AND COALESCE(is_archived, FALSE) = FALSE
       AND COALESCE(process_error, '') NOT LIKE 'SECURITY_BLOCKED:%'
     ORDER BY process_updated_at ASC, created_at ASC, id ASC
     LIMIT $1`,
    [Math.max(1, Math.min(20, limit)), MAX_ATTEMPTS]
  );
  const results = [];
  for (const r of rows) {
    results.push(await processDocumentById(r.id).catch((e) => ({ ok: false, reason: 'error', error: e.message })));
  }
  return results;
}

/** Safe retry: resets a failed document to pending (exactly-once claim still applies). */
async function retryDocument(docId) {
  await db.run(
    `UPDATE documents
     SET process_status = 'pending', process_error = NULL,
         process_claimed_at = NULL, process_attempts = 0,
         process_updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND process_status = 'failed'`,
    [docId]
  );
}

module.exports = {
  processDocumentById,
  processPendingJobs,
  retryDocument,
  updateProcessStatus,
  MAX_ATTEMPTS
};
