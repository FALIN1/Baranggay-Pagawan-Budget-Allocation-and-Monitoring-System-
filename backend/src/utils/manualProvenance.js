const crypto = require('crypto');
const { getJwtSecret } = require('../config/security');

/**
 * Server-verifiable provenance for USER-PLACED manual redaction boxes.
 *
 * `category: 'manual'` alone is NOT provenance: legacy automatic boxes have
 * been observed stored with that category, and trusting the string would
 * display/re-burn rectangles the user never drew. The save endpoint
 * (PUT /api/documents/:id/redactions) stamps every accepted box with an
 * HMAC-SHA256 proof keyed by the server JWT secret over the document id,
 * the saving actor and the exact geometry. A stored box is honored
 * (displayed in the editor / burned) ONLY when its proof verifies.
 * Anything else — legacy OCR categories, manual-stamped legacy boxes,
 * tampered geometry, boxes copied from another document — is dropped,
 * counted as legacy, and never re-burned or reclassified.
 */

const MANUAL_SOURCE = 'manual-editor';
const MANUAL_PROOF_VERSION = 1;

function manualBoxPayload(docId, actorUserId, b) {
  return [
    'manual-redaction-v1',
    String(docId),
    String(actorUserId || ''),
    String(b.page),
    Number(b.x).toFixed(6),
    Number(b.y).toFixed(6),
    Number(b.width).toFixed(6),
    Number(b.height).toFixed(6),
  ].join('|');
}

function computeManualProof(docId, actorUserId, b) {
  return crypto.createHmac('sha256', getJwtSecret()).update(manualBoxPayload(docId, actorUserId, b)).digest('hex');
}

function signaturesEqual(a, b) {
  if (!a || !b) return false;
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Stamps a validated editor box with server provenance. Geometry must already
 * have passed strict validation (finite fractions in-bounds, positive size).
 */
function stampManualBox(docId, actorUserId, box) {
  return {
    ...box,
    source: MANUAL_SOURCE,
    provenanceVersion: MANUAL_PROOF_VERSION,
    proof: computeManualProof(docId, actorUserId, box),
  };
}

function hasValidManualProof(docId, b) {
  if (!b || typeof b !== 'object') return false;
  if (b.category !== 'manual' || b.mode !== 'full') return false;
  if (b.uncertain || b.searchOnly || b.unlocated) return false;
  if (b.source !== MANUAL_SOURCE || Number(b.provenanceVersion) !== MANUAL_PROOF_VERSION) return false;
  if (!b.proof || typeof b.proof !== 'string') return false;
  const page = Number(b.page);
  const x = Number(b.x), y = Number(b.y), width = Number(b.width), height = Number(b.height);
  if (!Number.isInteger(page) || page < 1) return false;
  if (![x, y, width, height].every(Number.isFinite)) return false;
  if (x < 0 || y < 0 || width <= 0 || height <= 0) return false;
  if (x + width > 1.0001 || y + height > 1.0001) return false;
  // Detection leftovers can never carry editor provenance.
  if (b.textMatch && String(b.textMatch).trim()) return false;
  const expected = computeManualProof(docId, b.placedBy, b);
  return signaturesEqual(b.proof, expected);
}

/**
 * Returns only the stored boxes whose server proof verifies for this document.
 * `droppedLegacy` counts every excluded box (automatic, manual-stamped legacy,
 * tampered, or malformed) so cleanup can be reported and the row rewritten.
 * Coordinates are re-normalized to the exact validated shape but the proof is
 * checked against the stored geometry first.
 */
function verifiedManualBoxes(docId, boxes) {
  const all = Array.isArray(boxes) ? boxes : [];
  const mine = [];
  for (const b of all) {
    if (!hasValidManualProof(docId, b)) continue;
    mine.push({
      id: String(b.id || `manual-${mine.length + 1}`).slice(0, 80),
      page: Number(b.page),
      x: Number(b.x), y: Number(b.y), width: Number(b.width), height: Number(b.height),
      category: 'manual',
      label: 'Manual Redaction',
      confidence: 1,
      uncertain: false,
      mode: 'full',
      textMatch: '',
      replacement: '[REDACTED]',
      source: MANUAL_SOURCE,
      provenanceVersion: MANUAL_PROOF_VERSION,
      placedBy: b.placedBy != null ? Number(b.placedBy) : null,
      proof: b.proof,
    });
  }
  return { boxes: mine, droppedLegacy: all.length - mine.length };
}

module.exports = {
  MANUAL_SOURCE,
  MANUAL_PROOF_VERSION,
  stampManualBox,
  hasValidManualProof,
  verifiedManualBoxes,
};
