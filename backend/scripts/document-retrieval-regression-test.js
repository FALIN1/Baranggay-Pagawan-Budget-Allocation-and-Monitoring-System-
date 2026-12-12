#!/usr/bin/env node
/**
 * Document preview/download regression checks (READ-ONLY retrieval).
 * Seeds synthetic EXISTING-document shapes (pg-mem + tmp storage), then
 * exercises only GET preview-data/preview/download. Verifies servable
 * rows return 200 with exact bytes and rows/objects are unchanged.
 * No production DB/storage access.
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { newDb } = require('pg-mem');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex');
process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.PORT = '0';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.VERCEL;

const mem = newDb({ autoCreateForeignKeyIndices: true });
mem.public.registerFunction({ name: 'pg_try_advisory_lock', args: ['int4'], returns: 'bool', implementation: () => true });
mem.public.registerFunction({ name: 'pg_advisory_unlock', args: ['int4'], returns: 'bool', implementation: () => true });
mem.public.registerFunction({ name: 'trim', args: ['text'], returns: 'text', implementation: (s) => (s == null ? null : String(s).trim()) });
mem.public.registerFunction({
  name: 'nullif', args: ['text', 'text'], returns: 'text', allowNullArguments: true,
  implementation: (a, b) => (a === b ? null : a)
});
const { Pool: MemPool } = mem.adapters.createPg();
const { setTestPool, initDatabase, db } = require('../src/db/database');
setTestPool(new MemPool());
const { app } = require('../src/app');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}: ${e.message}`); }
}

async function req(baseUrl, method, urlPath, { token, body } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, headers: res.headers, data, text };
}
(async () => {
  await initDatabase();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const bcrypt = require('bcryptjs');
  const hash = await bcrypt.hash('RetrievalPass123!', 10);
  const mkUser = async (u, role) => {
    const r = await db.run(
      `INSERT INTO users (username, password, full_name, role, status, email) VALUES ($1, $2, $3, $4, 'active', $5) RETURNING id`,
      [u, hash, u, role, `${u}@test.local`]
    );
    return r.id;
  };
  const creatorId = await mkUser('r_creator', 'creator');
  const residentId = await mkUser('r_resident', 'resident');
  const login = async (u) => (await req(baseUrl, 'POST', '/api/auth/login', { body: { username: u, password: 'RetrievalPass123!' } })).data.token;
  const creatorToken = await login('r_creator');
  const residentToken = await login('r_resident');
  assert(creatorToken && residentToken, 'logins must succeed');

  const seeded = await seedFixtures({ baseUrl, creatorId, residentId, creatorToken, residentToken });
  const helpers = await runRetrievalChecks({ ...seeded, baseUrl, creatorToken, residentToken });
  await runRetrievalChecksPart2({ ...seeded, ...helpers, baseUrl, creatorToken, residentToken });

  console.log(`\n=== DOCUMENT RETRIEVAL REGRESSION SUMMARY: ${passed} passed, ${failed} failed ===`);
  await new Promise((r) => server.close(r));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

async function seedFixtures({ creatorId, residentId }) {
  const { uploadPrivateObject } = require('../src/utils/storage');
  const { generatePrivateObjectKey } = require('../src/utils/attachments');

  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  pdf.addPage([600, 800]).drawText('Existing Public Ordinance', { x: 50, y: 700, size: 12, font, color: rgb(0, 0, 0) });
  const pdfBytes = Buffer.from(await pdf.save());

  const originalKey = generatePrivateObjectKey('private-originals', 'existing.pdf');
  const servantKey = generatePrivateObjectKey('library', 'existing.pdf');
  await uploadPrivateObject({ buffer: pdfBytes, objectPath: originalKey, contentType: 'application/pdf' });
  await uploadPrivateObject({ buffer: pdfBytes, objectPath: servantKey, contentType: 'application/pdf' });

  async function seedDoc(overrides = {}) {
    const base = {
      title: 'Existing Ordinance',
      type: 'Ordinance',
      department: 'General Administration',
      original_filename: 'existing.pdf',
      file_path: servantKey,
      redacted_file_path: servantKey,
      original_file_path: originalKey,
      mime_type: 'application/pdf',
      redacted_mime_type: 'application/pdf',
      file_size: pdfBytes.length,
      redacted_file_size: pdfBytes.length,
      is_public: true,
      visibility: 'public',
      uploaded_by: residentId,
      redaction_status: 'completed',
      process_status: 'completed',
      redaction_boxes: '[]',
      redacted_at: '2026-12-12T00:00:00.000Z'
    };
    const doc = { ...base, ...overrides };
    const r = await db.run(
      `INSERT INTO documents (title, type, department, original_filename, file_path, redacted_file_path, original_file_path,
         mime_type, redacted_mime_type, file_size, redacted_file_size, is_public, visibility, uploaded_by,
         redaction_status, process_status, redaction_boxes, redacted_at, process_attempts)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::timestamptz,$19) RETURNING id`,
      [
        doc.title, doc.type, doc.department, doc.original_filename, doc.file_path,
        doc.redacted_file_path, doc.original_file_path, doc.mime_type, doc.redacted_mime_type,
        doc.file_size, doc.redacted_file_size, doc.is_public, doc.visibility, doc.uploaded_by,
        doc.redaction_status, doc.process_status, doc.redaction_boxes, doc.redacted_at,
        doc.process_attempts ?? 0
      ]
    );
    return { id: r.id, ...doc };
  }

  return { pdfBytes, originalKey, servantKey, seedDoc, creatorId, residentId };
}
async function runRetrievalChecks(ctx) {
  const { baseUrl, creatorToken, residentToken } = ctx;
  const { pdfBytes, originalKey, servantKey, seedDoc, creatorId } = ctx;
  const { downloadPrivateObjectBuffer } = require('../src/utils/storage');

  async function rowSnapshot(id) {
    const r = await db.get(
      `SELECT file_path, redacted_file_path, original_file_path, mime_type, redacted_mime_type,
              redaction_status, process_status, redaction_boxes, preview_payload, preview_updated_at,
              process_attempts, process_claimed_at, redacted_at
       FROM documents WHERE id = $1`,
      [id]
    );
    return { ...r, redacted_at: r.redacted_at ? new Date(r.redacted_at).toISOString() : null };
  }

  async function expectReadOnlyServable(name, seeded, token = residentToken) {
    await check(name, async () => {
      const before = await rowSnapshot(seeded.id);
      const pd = await req(baseUrl, 'GET', `/api/documents/${seeded.id}/preview-data`, { token });
      assert.strictEqual(pd.status, 200, `preview-data status ${pd.status}: ${JSON.stringify(pd.data)}`);
      assert.strictEqual(pd.data.preview.kind, 'pdf');
      const prev = await fetch(`${baseUrl}/api/documents/${seeded.id}/preview`, { headers: { Authorization: `Bearer ${token}` } });
      assert.strictEqual(prev.status, 200, `preview status ${prev.status}`);
      assert.strictEqual(prev.headers.get('content-type'), 'application/pdf');
      const prevBuf = Buffer.from(await prev.arrayBuffer());
      assert(prevBuf.equals(pdfBytes), 'preview bytes must equal existing servable bytes exactly');
      const dl = await fetch(`${baseUrl}/api/documents/${seeded.id}/download`, { headers: { Authorization: `Bearer ${token}` } });
      assert.strictEqual(dl.status, 200, `download status ${dl.status}`);
      assert.strictEqual(dl.headers.get('content-type'), 'application/pdf');
      assert(String(dl.headers.get('content-disposition') || '').includes('existing.pdf'), 'original filename must be preserved');
      const dlBuf = Buffer.from(await dl.arrayBuffer());
      assert(dlBuf.equals(pdfBytes), 'download bytes must equal existing servable bytes exactly');
      const after = await rowSnapshot(seeded.id);
      assert.deepStrictEqual(after, before, 'document row path/status/box columns must be unchanged by reads');
    });
  }

  const ready = await seedDoc();
  await expectReadOnlyServable('R1 ready completed doc previews/downloads read-only', ready);

  const preCutoff = await seedDoc({ title: 'Existing Pre-Cutoff', redacted_at: '2026-12-01T00:00:00.000Z' });
  await expectReadOnlyServable('R2 pre-cutoff completed doc previews/downloads read-only', preCutoff);

  const legacyBoxesJson = JSON.stringify([
    { id: 'old-1', page: 1, x: 0.08, y: 0.13, width: 0.45, height: 0.035, category: 'name', label: 'Named Person', mode: 'partial', textMatch: 'Existing' }
  ]);
  const legacyBoxDoc = await seedDoc({ title: 'Existing Legacy Boxes', redaction_boxes: legacyBoxesJson });
  await expectReadOnlyServable('R3 completed doc with legacy unverified boxes previews/downloads read-only', legacyBoxDoc);
  await check('R3b legacy boxes hidden from resident preview-data', async () => {
    const pd = await req(baseUrl, 'GET', `/api/documents/${legacyBoxDoc.id}/preview-data`, { token: residentToken });
    assert.strictEqual(pd.status, 200);
    assert.deepStrictEqual(pd.data.redaction_boxes, []);
    assert.strictEqual(pd.data.can_view_original, false);
  });

  return { rowSnapshot, expectReadOnlyServable, legacyBoxesJson };
}
async function runRetrievalChecksPart2(state) {
  const { baseUrl, creatorToken, residentToken, pdfBytes, originalKey, servantKey, seedDoc, creatorId, rowSnapshot, expectReadOnlyServable, legacyBoxesJson } = state;
  const { downloadPrivateObjectBuffer } = require('../src/utils/storage');

  const aliased = await seedDoc({
    title: 'Existing Aliased Original',
    original_file_path: servantKey,
    redaction_boxes: legacyBoxesJson
  });
  await expectReadOnlyServable('R4 completed doc with aliased original path previews/downloads read-only', aliased);

  const failedServable = await seedDoc({ title: 'Existing Failed Status', redaction_status: 'failed', process_status: 'failed' });
  await expectReadOnlyServable('R5 completed-servable doc poisoned to failed previews/downloads read-only', failedServable);

  const neverServed = await seedDoc({
    title: 'Existing Never-Served',
    redacted_file_path: null,
    redacted_mime_type: null,
    redacted_file_size: null,
    file_path: originalKey,
    file_size: pdfBytes.length,
    redaction_status: 'none',
    process_status: null,
    redacted_at: null
  });
  await check('R6 never-served pre-v4 row previews/downloads existing untouched file', async () => {
    const before = await rowSnapshot(neverServed.id);
    const pd = await req(baseUrl, 'GET', `/api/documents/${neverServed.id}/preview-data`, { token: residentToken });
    assert.strictEqual(pd.status, 200, `preview-data ${pd.status}: ${JSON.stringify(pd.data)}`);
    assert.strictEqual(pd.data.preview.kind, 'pdf');
    const dl = await fetch(`${baseUrl}/api/documents/${neverServed.id}/download`, { headers: { Authorization: `Bearer ${residentToken}` } });
    assert.strictEqual(dl.status, 200, `download ${dl.status}`);
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    assert(dlBuf.equals(pdfBytes), 'must serve the existing untouched file bytes exactly');
    const after = await rowSnapshot(neverServed.id);
    assert.strictEqual(after.file_path, before.file_path, 'file_path must not be rewritten by a read');
    assert.strictEqual(after.original_file_path, before.original_file_path, 'original ref must not be rewritten by a read');
    assert.strictEqual(after.redacted_file_path, before.redacted_file_path, 'no new servant ref may be created by a read');
  });

  await check('R7 pending process row with servable copy previews/downloads read-only for resident', async () => {
    const pendingDoc = await seedDoc({ title: 'Existing Pending Row', process_status: 'pending', redaction_status: 'completed' });
    const before = await rowSnapshot(pendingDoc.id);
    const dl = await fetch(`${baseUrl}/api/documents/${pendingDoc.id}/download`, { headers: { Authorization: `Bearer ${residentToken}` } });
    assert.strictEqual(dl.status, 200, `download ${dl.status}`);
    const after = await rowSnapshot(pendingDoc.id);
    assert.strictEqual(after.process_attempts, before.process_attempts, 'resident read must not claim/increment attempts');
    assert.strictEqual(after.file_path, before.file_path);
  });

  await check('R8 authorization unchanged: resident blocked from private doc, anonymous blocked', async () => {
    const privateDoc = await seedDoc({ title: 'Existing Private', is_public: false, visibility: 'internal', uploaded_by: creatorId });
    const resPd = await req(baseUrl, 'GET', `/api/documents/${privateDoc.id}/preview-data`, { token: residentToken });
    assert.strictEqual(resPd.status, 403, `resident preview-data ${resPd.status}`);
    const resDl = await fetch(`${baseUrl}/api/documents/${privateDoc.id}/download`, { headers: { Authorization: `Bearer ${residentToken}` } });
    assert.strictEqual(resDl.status, 403, `resident download ${resDl.status}`);
    const anonDl = await fetch(`${baseUrl}/api/documents/${privateDoc.id}/download`);
    assert.strictEqual(anonDl.status, 401, `anonymous download ${anonDl.status}`);
    const creatorDl = await fetch(`${baseUrl}/api/documents/${privateDoc.id}/download`, { headers: { Authorization: `Bearer ${creatorToken}` } });
    assert.strictEqual(creatorDl.status, 200, `creator download ${creatorDl.status}`);
  });

  await check('R9 seeded storage objects byte-identical after all reads', async () => {
    const o = await downloadPrivateObjectBuffer(originalKey);
    const s = await downloadPrivateObjectBuffer(servantKey);
    assert(o.equals(pdfBytes), 'original object bytes changed');
    assert(s.equals(pdfBytes), 'servant object bytes changed');
  });
}

