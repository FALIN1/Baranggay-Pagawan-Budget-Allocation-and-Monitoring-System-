/**
 * Role-aware document serialization (C-2 remediation).
 *
 * Internal-only columns that must NEVER reach API consumers:
 *  - preview_payload   (cached preview text/HTML)
 *  - redaction_boxes   (contains `textMatch`: full unredacted OCR strings)
 *  - original_file_path / redacted_file_path (private storage keys)
 *  - process_error     (internal engine/storage error detail)
 *
 * `sanitizeDocumentForClient` strips them for everyone (staff included):
 * preview/download endpoints already expose redacted content through their
 * own authorized paths, so list/attachment payloads never need these fields.
 * Internal backend code must read rows directly from the DB, never via
 * serialized copies.
 */
const FORBIDDEN_DOC_FIELDS = [
  'preview_payload',
  'redaction_boxes',
  'original_file_path',
  'redacted_file_path',
  'process_error'
];

function sanitizeDocumentForClient(doc) {
  if (!doc || typeof doc !== 'object') return doc;
  const out = { ...doc };
  for (const f of FORBIDDEN_DOC_FIELDS) delete out[f];
  return out;
}

function sanitizeDocumentsForClient(docs) {
  return Array.isArray(docs) ? docs.map(sanitizeDocumentForClient) : docs;
}

/** Explicit safe column list for `SELECT` of documents exposed to clients. */
const SAFE_DOCUMENT_COLUMNS = [
  'd.id', 'd.title', 'd.type', 'd.file_path', 'd.storage_bucket', 'd.file_size',
  'd.is_public', 'd.visibility', 'd.department', 'd.budget_item_id', 'd.requirement_label',
  'd.income_record_id', 'd.expenditure_record_id', 'd.revision_id', 'd.attachment_category',
  'd.original_filename', 'd.mime_type', 'd.is_archived', 'd.replaced_by_id',
  'd.uploaded_by', 'd.created_at', 'd.redaction_status', 'd.redacted_mime_type',
  'd.redacted_file_size', 'd.redacted_at', 'd.redacted_by', 'd.process_status',
  'd.process_attempts', 'd.process_claimed_at', 'd.process_updated_at',
  // Security-blocked (quarantined active-content) documents carry the
  // SECURITY_BLOCKED sentinel in process_error (which stays forbidden/stripped
  // above); this derived boolean is the only client-safe signal.
  `(d.process_error LIKE 'SECURITY_BLOCKED:%') AS security_blocked`
].join(', ');

module.exports = {
  FORBIDDEN_DOC_FIELDS,
  sanitizeDocumentForClient,
  sanitizeDocumentsForClient,
  SAFE_DOCUMENT_COLUMNS
};
