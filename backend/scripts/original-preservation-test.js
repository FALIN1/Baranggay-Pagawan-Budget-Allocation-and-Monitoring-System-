#!/usr/bin/env node
/**
 * ORIGINAL PRESERVATION E2E (synthetic files only, pg-mem + local tmp storage,
 * NODE_ENV=test, Supabase env stripped â€” NO production DB/storage access).
 *
 * Exercises the exact AIP Checklist upload flow used by the frontend
 * (Budget.tsx handleUploadProjectDoc -> POST /api/documents with
 * budget_item_id + requirement_label) for PDF, scanned PDF, DOCX, PNG, JPEG:
 * SHA-256 before upload must equal the stored original after retrieval, and
 * preview/download must serve those exact bytes with zero boxes. Manual
 * redaction must create a SEPARATE burned copy while the original hash stays
 * unchanged; a zero-box save regenerates from the untouched original.
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { newDb } = require('pg-mem');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex');
process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.PORT = '0';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

const mem = newDb({ autoCreateForeignKeyIndices: true });
mem.public.registerFunction({ name: 'pg_try_advisory_lock', args: ['int4'], returns: 'bool', implementation: () => true });
mem.public.registerFunction({ name: 'pg_advisory_unlock', args: ['int4'], returns: 'bool', implementation: () => true });
mem.public.registerFunction({ name: 'trim', args: ['text'], returns: 'text', implementation: (s) => (s == null ? null : String(s).trim()) });
mem.public.registerFunction({ name: 'nullif', args: ['text', 'text'], returns: 'text', allowNullArguments: true, implementation: (a, b) => (a === b ? null : a) });
const { Pool: MemPool } = mem.adapters.createPg();
const { setTestPool, initDatabase, db } = require('../src/db/database');
setTestPool(new MemPool());
const { app } = require('../src/app');

const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const JSZip = require('jszip');
const { downloadPrivateObjectBuffer } = require('../src/utils/storage');
const { decodePngBuffer } = require('../src/utils/redaction');

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`PASS ${name}`); }
  catch (e) { failed++; console.error(`FAIL ${name}: ${e.message}`); }
}

async function reqJson(baseUrl, method, urlPath, { token, body } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, headers: res.headers, data };
}

(async () => {
  await initDatabase();
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const bcrypt = require('bcryptjs');
  const hash = await bcrypt.hash('PreservePass123!', 10);
  await db.run(`INSERT INTO users (username, password, full_name, role, status, email) VALUES ('p_creator', $1, 'Creator', 'creator', 'active', 'pc@test.local') RETURNING id`, [hash]);
  await db.run(`INSERT INTO users (username, password, full_name, role, status, email) VALUES ('p_secretary', $1, 'Secretary', 'barangay_secretary', 'active', 'ps@test.local') RETURNING id`, [hash]);
  const login = async (u) => (await reqJson(baseUrl, 'POST', '/api/auth/login', { body: { username: u, password: 'PreservePass123!' } })).data.token;
  const creatorToken = await login('p_creator');
  const secretaryToken = await login('p_secretary');
  assert(creatorToken && secretaryToken, 'logins must succeed');

  // AIP project with a required-documents checklist (the affected flow).
  const projectIns = await db.run(
    `INSERT INTO budget_items (title, department, category, allocated_amount, funding_source, aip_year, required_documents, created_by)
     VALUES ('Preservation AIP Project', 'General Administration', 'MOOE', 100000, 'General Fund', 2026, $1, 1) RETURNING id`,
    [JSON.stringify([{ label: 'Barangay Resolution', checked: false }])]
  );
  const projectId = projectIns.id;
  assert(projectId, 'project insert must succeed');

  // ---- Synthetic fixtures -------------------------------------------------
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const p1 = pdf.addPage([600, 800]);
  p1.drawText('AIP Checklist Synthetic PDF\nPayee: Juan Dela Cruz\nAmount: 50000', { x: 50, y: 700, size: 12, font, color: rgb(0, 0, 0) });
  const pdfBytes = Buffer.from(await pdf.save());

  const fixturesDir = path.join(require('os').tmpdir(), 'bpbams-fixtures');
  const scannedPdfBytes = fs.readFileSync(path.join(fixturesDir, 'scanned-jpeg.pdf'));
  const pngBytes = fs.readFileSync(path.join(fixturesDir, 'scanned-page.png'));
  const jpgBytes = fs.readFileSync(path.join(fixturesDir, 'scanned-page.jpg'));

  // Valid DOCX (full part set) so the LibreOffice preview converter accepts it.
  const { buildRichDocx } = require('./docx-fixture');
  const docxBytes = await buildRichDocx();

  // PDF carrying an active-content trigger the scanner neutralizes in the
  // served copy (must NOT rewrite the stored original).
  const activePdfBytes = Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction 3 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [4 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /S /JavaScript /JS (app.alert(1)) >>\nendobj\n4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF',
    'latin1'
  );

  const cases = [
    { name: 'digital PDF', filename: 'aip-checklist.pdf', mime: 'application/pdf', bytes: pdfBytes },
    { name: 'scanned PDF', filename: 'aip-scanned.pdf', mime: 'application/pdf', bytes: scannedPdfBytes },
    { name: 'DOCX', filename: 'aip-checklist.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', bytes: docxBytes },
    { name: 'PNG', filename: 'aip-scan.png', mime: 'image/png', bytes: pngBytes },
    { name: 'JPEG', filename: 'aip-scan.jpg', mime: 'image/jpeg', bytes: jpgBytes },
  ];


  async function checklistUpload(c) {
    const form = new FormData();
    form.append('title', 'Preservation AIP Project - Barangay Resolution');
    form.append('type', 'AIP');
    form.append('department', 'General Administration');
    form.append('is_public', 'false');
    form.append('budget_item_id', String(projectId));
    form.append('requirement_label', 'Barangay Resolution');
    form.append('file', new Blob([c.bytes], { type: c.mime }), c.filename);
    const up = await fetch(`${baseUrl}/api/documents`, { method: 'POST', headers: { Authorization: `Bearer ${creatorToken}` }, body: form });
    assert.strictEqual(up.status, 201, `upload failed: ${up.status}`);
    return (await up.json()).id;
  }

  const uploaded = {};
  for (const c of cases) {
    await check(`P1 ${c.name}: checklist upload preserves exact bytes (stored original + preview + download)`, async () => {
      const beforeHash = sha256(c.bytes);
      const docId = await checklistUpload(c);
      uploaded[c.name] = { ...c, docId, beforeHash };

      const row = await db.get('SELECT original_filename, mime_type, file_path, original_file_path, redacted_file_path, redacted_mime_type, file_size, storage_bucket FROM documents WHERE id = $1', [docId]);
      assert.strictEqual(row.original_filename, c.filename, 'original filename must be preserved');
      assert(row.original_file_path && row.redacted_file_path, 'original + served copy keys must both exist');
      assert(row.original_file_path !== row.redacted_file_path, 'served copy must be a SEPARATE object from the original');
      assert.strictEqual(row.file_path, row.redacted_file_path, 'served pointer must reference the separate copy');

      const storedOriginal = await downloadPrivateObjectBuffer(row.original_file_path, row.storage_bucket || undefined);
      assert.strictEqual(sha256(storedOriginal), beforeHash, `stored original hash changed (${c.name})`);
      assert.strictEqual(row.mime_type, c.mime, `served MIME must stay original (${c.name}): ${row.mime_type}`);
      assert.strictEqual(row.redacted_mime_type, c.mime, `redacted MIME must stay original (${c.name}): ${row.redacted_mime_type}`);
      assert.strictEqual(row.file_size, c.bytes.length, `served size must equal upload size (${c.name})`);

      const pd = await reqJson(baseUrl, 'GET', `/api/documents/${docId}/preview-data`, { token: creatorToken });
      const isDocx = /\.docx$/i.test(c.filename);
      assert.strictEqual(pd.status, 200, `preview-data ${pd.status}`);
      assert.strictEqual(pd.data.original_filename, c.filename);
      assert.strictEqual(pd.data.redaction_boxes.length, 0, 'no automatic boxes may exist');
      if (isDocx) {
        assert.strictEqual(pd.data.can_edit_redaction, false, 'DOCX must not expose manual redaction editor');
        assert(
          pd.data.preview.kind === 'docx' || pd.data.preview.kind === 'pdf',
          `DOCX preview must be docx-client or docx-pdf, got ${pd.data.preview.kind}`
        );
      }

      const prev = await fetch(`${baseUrl}/api/documents/${docId}/preview`, { headers: { Authorization: `Bearer ${creatorToken}` } });
      assert.strictEqual(prev.status, 200);
      const prevBuf = Buffer.from(await prev.arrayBuffer());
      if (isDocx && pd.data.preview.kind === 'pdf') {
        // LibreOffice PDF derivative — must be PDF, must NOT be the DOCX bytes.
        assert.strictEqual(prevBuf.slice(0, 5).toString('latin1'), '%PDF-', 'DOCX /preview must serve the PDF derivative');
        assert.notStrictEqual(sha256(prevBuf), beforeHash, 'DOCX preview derivative must differ from DOCX bytes');
      } else {
        assert.strictEqual(sha256(prevBuf), beforeHash, `preview bytes changed (${c.name})`);
      }

      const dl = await fetch(`${baseUrl}/api/documents/${docId}/download`, { headers: { Authorization: `Bearer ${creatorToken}` } });
      assert.strictEqual(dl.status, 200);
      assert(String(dl.headers.get('content-disposition') || '').includes(c.filename), `filename must be preserved (${c.name})`);
      const dlBuf = Buffer.from(await dl.arrayBuffer());
      assert.strictEqual(sha256(dlBuf), beforeHash, `download bytes changed (${c.name})`);

      const storedOriginalAfter = await downloadPrivateObjectBuffer(row.original_file_path, row.storage_bucket || undefined);
      assert.strictEqual(sha256(storedOriginalAfter), beforeHash, `stored original changed after reads (${c.name})`);
      console.log(`INFO ${c.name}: sha256=${beforeHash} bytes=${c.bytes.length} docId=${docId}`);
    });
  }

  await check('P2 manual redaction creates a SEPARATE burned copy; original hash unchanged (PDF)', async () => {
    const entry = uploaded['digital PDF'];
    assert(entry, 'digital PDF upload must have completed');
    const rowBefore = await db.get('SELECT original_file_path, redacted_file_path FROM documents WHERE id = $1', [entry.docId]);
    const save = await reqJson(baseUrl, 'PUT', `/api/documents/${entry.docId}/redactions`, {
      token: secretaryToken,
      body: { boxes: [{ page: 1, x: 0.08, y: 0.10, width: 0.45, height: 0.04 }] },
    });
    assert.strictEqual(save.status, 200, JSON.stringify(save.data));
    const rowAfter = await db.get('SELECT original_file_path, redacted_file_path, storage_bucket FROM documents WHERE id = $1', [entry.docId]);
    assert.strictEqual(rowAfter.original_file_path, rowBefore.original_file_path, 'original key must never move');
    assert(rowAfter.redacted_file_path && rowAfter.redacted_file_path !== rowBefore.redacted_file_path, 'redaction must store a NEW separate copy');

    const dl = await fetch(`${baseUrl}/api/documents/${entry.docId}/download`, { headers: { Authorization: `Bearer ${creatorToken}` } });
    assert.strictEqual(dl.status, 200);
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    assert(!dlBuf.equals(entry.bytes), 'redacted download must be the burned derivative, not the upload');

    const storedOriginal = await downloadPrivateObjectBuffer(rowAfter.original_file_path, rowAfter.storage_bucket || undefined);
    assert.strictEqual(sha256(storedOriginal), entry.beforeHash, 'original hash must be unchanged after manual redaction');
  });

  await check('P3 zero-box save regenerates from untouched original (exact bytes restored)', async () => {
    const entry = uploaded['digital PDF'];
    const save0 = await reqJson(baseUrl, 'PUT', `/api/documents/${entry.docId}/redactions`, { token: secretaryToken, body: { boxes: [] } });
    assert.strictEqual(save0.status, 200, JSON.stringify(save0.data));
    const dl = await fetch(`${baseUrl}/api/documents/${entry.docId}/download`, { headers: { Authorization: `Bearer ${creatorToken}` } });
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    assert.strictEqual(sha256(dlBuf), entry.beforeHash, 'zero-box download must equal the exact upload again');
    const row = await db.get('SELECT original_file_path, storage_bucket FROM documents WHERE id = $1', [entry.docId]);
    const storedOriginal = await downloadPrivateObjectBuffer(row.original_file_path, row.storage_bucket || undefined);
    assert.strictEqual(sha256(storedOriginal), entry.beforeHash, 'original must remain untouched');
  });

  await check('P4 PNG manual redaction burns pixels in a separate copy; original unchanged', async () => {
    const entry = uploaded['PNG'];
    assert(entry, 'PNG upload must have completed');
    const save = await reqJson(baseUrl, 'PUT', `/api/documents/${entry.docId}/redactions`, {
      token: secretaryToken,
      body: { boxes: [{ page: 1, x: 0.10, y: 0.10, width: 0.40, height: 0.05 }] },
    });
    assert.strictEqual(save.status, 200, JSON.stringify(save.data));
    const dl = await fetch(`${baseUrl}/api/documents/${entry.docId}/download`, { headers: { Authorization: `Bearer ${creatorToken}` } });
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    assert.strictEqual(dlBuf.slice(1, 4).toString('latin1'), 'PNG', 'PNG derivative must stay PNG');
    const dec = decodePngBuffer(dlBuf);
    assert(dec, 'derivative PNG must decode');
    const cx = Math.floor(0.30 * dec.width), cy = Math.floor(0.125 * dec.height);
    const i = (cy * dec.width + cx) * 4;
    assert(dec.pixels[i] === 0 && dec.pixels[i + 1] === 0 && dec.pixels[i + 2] === 0, 'manual box center must be black');
    const row = await db.get('SELECT original_file_path, storage_bucket FROM documents WHERE id = $1', [entry.docId]);
    const storedOriginal = await downloadPrivateObjectBuffer(row.original_file_path, row.storage_bucket || undefined);
    assert.strictEqual(sha256(storedOriginal), entry.beforeHash, 'PNG original hash must be unchanged');
  });

  await check('P5 active-content PDF: exact original quarantined privately; preview/download/editor blocked with warning (never sanitized-and-served)', async () => {
    const beforeHash = sha256(activePdfBytes);
    const docId = await checklistUpload({ bytes: activePdfBytes, mime: 'application/pdf', filename: 'aip-active.pdf' });
    const row = await db.get('SELECT original_file_path, redacted_file_path, file_path, storage_bucket, process_status, process_error FROM documents WHERE id = $1', [docId]);
    assert(!row.redacted_file_path, 'no served copy may be generated for a blocked upload');
    assert.strictEqual(row.file_path, row.original_file_path, 'only the preserved original object may exist');
    assert.strictEqual(row.process_status, 'failed');
    assert(String(row.process_error || '').startsWith('SECURITY_BLOCKED:'), 'row must carry the quarantine sentinel');
    const storedOriginal = await downloadPrivateObjectBuffer(row.original_file_path, row.storage_bucket || undefined);
    assert.strictEqual(sha256(storedOriginal), beforeHash, 'stored original must be the EXACT upload (never rewritten/sanitized)');

    for (const route of ['download', 'preview', 'preview-data', 'editor-source']) {
      const res = await fetch(`${baseUrl}/api/documents/${docId}/${route}`, { headers: { Authorization: `Bearer ${creatorToken}` } });
      assert.strictEqual(res.status, 403, `${route} must be blocked (got ${res.status})`);
      const body = await res.text();
      assert(body.includes('Security warning'), `${route} must show the security warning`);
      assert(!body.includes('app.alert'), `${route} must never serve the active content`);
    }

    const st = await reqJson(baseUrl, 'GET', `/api/documents/${docId}/status`, { token: creatorToken });
    assert.strictEqual(st.status, 200);
    assert.strictEqual(st.data.security_blocked, true, 'status must flag the quarantine');
    assert.strictEqual(st.data.ready, false);

    const putRes = await reqJson(baseUrl, 'PUT', `/api/documents/${docId}/redactions`, {
      token: secretaryToken,
      body: { boxes: [{ page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.03 }] },
    });
    assert.strictEqual(putRes.status, 403, 'redaction save on a blocked document must be refused');

    const storedOriginalAfter = await downloadPrivateObjectBuffer(row.original_file_path, row.storage_bucket || undefined);
    assert.strictEqual(sha256(storedOriginalAfter), beforeHash, 'blocked original must remain byte-identical');
    console.log(`INFO active PDF quarantined sha256=${beforeHash}`);
  });

  console.log(`\n=== ORIGINAL PRESERVATION SUMMARY: ${passed} passed, ${failed} failed ===`);
  await new Promise((r) => server.close(r));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
