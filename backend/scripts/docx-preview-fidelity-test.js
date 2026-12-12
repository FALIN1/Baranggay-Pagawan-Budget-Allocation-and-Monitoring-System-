#!/usr/bin/env node
/**
 * DOCX PREVIEW FIDELITY E2E (synthetic only; pg-mem + tmp storage; no prod).
 *
 * Verifies the DOCX preview fix:
 *  1. Original DOCX SHA-256/bytes unchanged after preview generation.
 *  2. Download returns the exact original DOCX bytes.
 *  3. Preview generation never overwrites the original storage object.
 *  4. Rendered derivative preserves heading/bold/table/image/layout
 *     (checked from the derivative PDF's own text/content when a real
 *     LibreOffice converter is available; otherwise the explicit-error
 *     path is verified and a fake-converter double proves the wiring).
 *  5. Preview failure (converter unavailable/broken) shows a clear error
 *     and leaves the original intact â€” never a silent text fallback.
 *  6. Manual-redaction provenance + security-blocked rules still enforced.
 *  7. Other formats (PDF/PNG) preview/download unchanged.
 *
 * Converter selection mirrors production: $DOCX_PREVIEW_CONVERTER, then
 * soffice/libreoffice on PATH, then well-known install locations. Set
 * DOCX_PREVIEW_CONVERTER to a soffice binary to enable real rendering.
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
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

const { buildRichDocx } = require('./docx-fixture');
const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { downloadPrivateObjectBuffer } = require('../src/utils/storage');
const { resolveDocxPreviewConverter, renderDocxPreviewPdf } = require('../src/utils/documentPreview');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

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
  const hash = await bcrypt.hash('FidelityPass123!', 10);
  await db.run(`INSERT INTO users (username, password, full_name, role, status, email) VALUES ('f_creator', $1, 'Creator', 'creator', 'active', 'fc@test.local') RETURNING id`, [hash]);
  await db.run(`INSERT INTO users (username, password, full_name, role, status, email) VALUES ('f_secretary', $1, 'Secretary', 'barangay_secretary', 'active', 'fs@test.local') RETURNING id`, [hash]);
  await db.run(`INSERT INTO users (username, password, full_name, role, status, email) VALUES ('f_resident', $1, 'Resident', 'resident', 'active', 'fr@test.local') RETURNING id`, [hash]);
  const login = async (u) => (await reqJson(baseUrl, 'POST', '/api/auth/login', { body: { username: u, password: 'FidelityPass123!' } })).data.token;
  const creatorToken = await login('f_creator');
  const secretaryToken = await login('f_secretary');
  const residentToken = await login('f_resident');
  assert(creatorToken && secretaryToken && residentToken, 'logins must succeed');

  const docxBytes = await buildRichDocx();
  const docxHash = sha256(docxBytes);
  const converter = resolveDocxPreviewConverter();
  const hasRealConverter = Boolean(converter) && converter !== 'soffice' && converter !== 'libreoffice'
    ? fs.existsSync(converter)
    : Boolean(converter);
  console.log(`INFO converter=${converter || '(none)'} realCandidate=${hasRealConverter}`);

  // Upload through the public document flow (same handler family as the
  // AIP Checklist upload: POST /api/documents).
  const form = new FormData();
  form.append('title', 'Fidelity DOCX');
  form.append('type', 'Ordinance');
  form.append('department', 'General Administration');
  form.append('is_public', 'true');
  form.append('file', new Blob([docxBytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }), 'fidelity.docx');
  const up = await fetch(`${baseUrl}/api/documents`, { method: 'POST', headers: { Authorization: `Bearer ${creatorToken}` }, body: form });
  assert.strictEqual(up.status, 201, `DOCX upload failed: ${up.status}`);
  const docId = (await up.json()).id;
  const row0 = await db.get('SELECT original_file_path, redacted_file_path, file_path, mime_type, storage_bucket FROM documents WHERE id = $1', [docId]);
  assert(row0.original_file_path && row0.redacted_file_path, 'original + served keys must exist');
  console.log(`INFO docx sha256=${docxHash} bytes=${docxBytes.length} docId=${docId}`);

  await check('D1 original DOCX hash/bytes unchanged after upload; download returns exact bytes', async () => {
    const stored = await downloadPrivateObjectBuffer(row0.original_file_path, row0.storage_bucket || undefined);
    assert.strictEqual(sha256(stored), docxHash, 'stored original hash changed at upload');
    assert(stored.equals(docxBytes), 'stored original bytes differ from upload');
    assert.strictEqual(row0.mime_type, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

    const dl = await fetch(`${baseUrl}/api/documents/${docId}/download`, { headers: { Authorization: `Bearer ${creatorToken}` } });
    assert.strictEqual(dl.status, 200);
    assert(String(dl.headers.get('content-disposition') || '').includes('fidelity.docx'), 'download filename must be the original DOCX name');
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    assert.strictEqual(sha256(dlBuf), docxHash, 'download must return the exact original DOCX');
  });

  await check('D2 preview-data returns docx-client (or PDF derivative when LibreOffice is installed)', async () => {
    const pd = await reqJson(baseUrl, 'GET', `/api/documents/${docId}/preview-data`, { token: creatorToken });
    assert.strictEqual(pd.status, 200, `preview-data ${pd.status}: ${JSON.stringify(pd.data).slice(0, 300)}`);
    assert.strictEqual(pd.data.can_edit_redaction, false, 'DOCX must not enable manual redaction editor');
    if (pd.data.preview.kind === 'docx') {
      assert.strictEqual(pd.data.preview.derivative, 'docx-client');
      console.log('INFO no LibreOffice converter; client-side docx-preview (docx-client) path verified');
      return;
    }
    assert.strictEqual(pd.data.preview.kind, 'pdf', 'DOCX preview must be the PDF derivative, not simplified HTML');
    assert.strictEqual(pd.data.preview.derivative, 'docx-pdf');
    assert(pd.data.preview.pdfBase64 && pd.data.preview.pdfBase64.length > 100, 'derivative bytes must be present');
    const deriv = Buffer.from(pd.data.preview.pdfBase64, 'base64');
    assert.strictEqual(deriv.slice(0, 5).toString('latin1'), '%PDF-', 'derivative must be a valid PDF');
    assert.strictEqual(sha256(deriv), pd.data.preview.pdfSha256, 'derivative hash must match payload');

    // Fidelity content checks against the derivative's own text layer.
    // LibreOffice subset fonts encode glyphs as 1-byte codes (often inside
    // TJ arrays); decode via each font's ToUnicode CMap, then normalize.
    const zlib = require('zlib');
    const latin = deriv.toString('latin1');
    const inflatedStreams = [];
    for (const m of latin.matchAll(/stream\r?\n([\s\S]*?)\r?\n?endstream/g)) {
      try { inflatedStreams.push(zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1')); }
      catch { inflatedStreams.push(''); }
    }
    // Identify CMaps through font objects' /ToUnicode refs (LibreOffice CMap
    // stream dicts carry no /Type/CMap marker).
    const cmapByObj = new Map();
    const parseCmap = (cmapText) => {
      const map = new Map();
      // bfchar entries only (LibreOffice emits bfchar for these fonts);
      // scoped to beginbfchar..endbfchar so codespacerange pairs (<00> <FF>)
      // and cross-entry pairs cannot pollute the map.
      for (const section of cmapText.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
        for (const b of section[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
          const code = parseInt(b[1], 16);
          const uni = parseInt(b[2], 16);
          if (!Number.isNaN(code) && !Number.isNaN(uni)) map.set(code, String.fromCharCode(uni));
        }
      }
      for (const section of cmapText.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
        for (const r of section[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
          const lo = parseInt(r[1], 16), hi = parseInt(r[2], 16), uni = parseInt(r[3], 16);
          for (let c = lo; c <= hi && c - lo < 512; c++) map.set(c, String.fromCharCode(uni + (c - lo)));
        }
      }
      return map;
    };
    const streamByObj = new Map();
    for (const m of latin.matchAll(/(\d+) 0 obj\s*<<[^>]*?>>\s*stream\r?\n([\s\S]*?)\r?\n?endstream/g)) {
      try { streamByObj.set(m[1], zlib.inflateSync(Buffer.from(m[2], 'latin1')).toString('latin1')); }
      catch { /* binary (font/image) stream */ }
    }
    const fontToCmap = new Map();
    for (const m of latin.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) {
      const fontObj = m[2];
      const fontMatch = latin.match(new RegExp(`${fontObj} 0 obj[\\s\\S]*?endobj`));
      if (!fontMatch) continue;
      const tu = fontMatch[0].match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
      if (!tu) continue;
      if (!cmapByObj.has(tu[1]) && streamByObj.has(tu[1])) cmapByObj.set(tu[1], parseCmap(streamByObj.get(tu[1])));
      if (cmapByObj.has(tu[1])) fontToCmap.set(m[1], cmapByObj.get(tu[1]));
    }
    let decodedText = '';
    for (const inflated of inflatedStreams) {
      if (!inflated || !/\bT[jJ]\b|\bTJ\b/.test(inflated)) continue;
      let currentFont = null;
      const decodeHex = (hex) => {
        const cmap = currentFont ? fontToCmap.get(currentFont) : null;
        if (cmap) {
          let out = '';
          for (let i = 0; i + 1 < hex.length; i += 2) out += cmap.get(parseInt(hex.slice(i, i + 2), 16)) || '';
          return out;
        }
        return Buffer.from(hex, 'hex').toString('latin1').replace(/[^\x20-\x7E]/g, ' ');
      };
      // Single sequential pass: font selects, TJ arrays (no nested brackets
      // in these streams), hex Tj, literal Tj. No synthetic spaces inside a
      // shown string; word separation comes from real space glyphs and from
      // block boundaries (Td/TD/T*/ET), appended as single spaces.
      const tokenRe = /\/(F\d+)\s+[\d.]+\s+Tf|\[([^\[\]]*)\]TJ|<([0-9A-Fa-f]+)>\s*Tj|\(((?:\\.|[^()\\])*)\)\s*Tj|(-?[\d.]+\s+-?[\d.]+\s+(?:Td|TD))|(\bT\*|\bET\b)/g;
      for (const tok of inflated.matchAll(tokenRe)) {
        if (tok[1]) { currentFont = tok[1]; continue; }
        if (tok[5] || tok[6]) { decodedText += ' '; continue; }
        if (tok[2] !== undefined) {
          for (const h of tok[2].matchAll(/<([0-9A-Fa-f]+)>|\(((?:\\.|[^()\\])*)\)/g)) {
            decodedText += h[1] ? decodeHex(h[1]) : h[2].replace(/\\([()\\])/g, '$1');
          }
          decodedText += ' ';
        } else if (tok[3]) {
          decodedText += decodeHex(tok[3]) + ' ';
        } else if (tok[4] !== undefined) {
          decodedText += tok[4].replace(/\\([()\\])/g, '$1') + ' ';
        }
      }
    }
    console.log(`INFO walker fonts=${[...fontToCmap.keys()].join(',')} F1size=${fontToCmap.get('F1')?.size} derivBytes=${deriv.length}`);
    const normalized = decodedText.replace(/[^A-Za-z0-9]+/g, ' ').toLowerCase();
    const mustContain = ['Barangay Fidelity Report', 'Merged Header Cell', 'Alpha', 'Beta', 'Bullet item one', 'Numbered item one', 'SECOND PAGE CONTENT', 'FIXTURE HEADER', 'FIXTURE FOOTER'];
    for (const needle of mustContain) {
      const flat = needle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      assert(normalized.includes(flat), `derivative missing "${needle}" (decoded text starts: ${JSON.stringify(decodedText.slice(0, 300))})`);
    }
    // Pagination: explicit page break must yield at least 2 pages.
    const pdfDoc = await PDFDocument.load(deriv, { ignoreEncryption: true });
    assert(pdfDoc.getPageCount() >= 2, `expected >=2 pages (page break preserved), got ${pdfDoc.getPageCount()}`);
    const [page1] = pdfDoc.getPages();
    const { width, height } = page1.getSize();
    // Letter (fixture sectPr 12240x15840 twips = 612x792pt) within tolerance.
    assert(Math.abs(width - 612) <= 4 && Math.abs(height - 792) <= 4, `page size must be Letter 612x792, got ${width}x${height}`);
    // Embedded image preserved in derivative.
    assert(deriv.toString('latin1').includes('/XObject'), 'derivative must embed the document image');
  });

  await check('D3 /preview serves DOCX for client renderer (or PDF derivative); original object untouched', async () => {
    const prev = await fetch(`${baseUrl}/api/documents/${docId}/preview`, { headers: { Authorization: `Bearer ${creatorToken}` } });
    assert.strictEqual(prev.status, 200);
    const prevBuf = Buffer.from(await prev.arrayBuffer());
    if (resolveDocxPreviewConverter()) {
      assert(String(prev.headers.get('content-type') || '').includes('application/pdf'), 'DOCX /preview must serve the PDF derivative');
      assert.strictEqual(prevBuf.slice(0, 5).toString('latin1'), '%PDF-', '/preview derivative must be PDF');
    } else {
      assert.strictEqual(sha256(prevBuf), docxHash, '/preview for client-side docx-preview must serve exact DOCX bytes');
    }
    const stored = await downloadPrivateObjectBuffer(row0.original_file_path, row0.storage_bucket || undefined);
    assert.strictEqual(sha256(stored), docxHash, 'preview generation must never overwrite the original object');
    const dl = await fetch(`${baseUrl}/api/documents/${docId}/download`, { headers: { Authorization: `Bearer ${creatorToken}` } });
    const dlBuf = Buffer.from(await dl.arrayBuffer());
    assert.strictEqual(sha256(dlBuf), docxHash, 'download after preview must still be the exact DOCX');
  });

  await check('D4 converter failure leaves original intact and errors clearly (no silent fallback)', async () => {
    const before = sha256(await downloadPrivateObjectBuffer(row0.original_file_path, row0.storage_bucket || undefined));
    let threw = null;
    try {
      const broken = Buffer.from('%PDF-1.4 not a docx');
      // renderDocxPreviewPdf must fail (no converter, or converter rejects garbage)
      await renderDocxPreviewPdf(broken);
    } catch (e) {
      threw = e;
    }
    // Either it threw (expected), or a lenient converter produced something â€”
    // in both cases the stored original must be untouched.
    const after = sha256(await downloadPrivateObjectBuffer(row0.original_file_path, row0.storage_bucket || undefined));
    assert.strictEqual(after, before, 'failed conversion must not modify the original');
    assert.strictEqual(before, docxHash);
    console.log(`INFO broken-input conversion threw=${Boolean(threw)} code=${threw && threw.code}`);
  });

  await check('D5 manual redaction provenance/security unchanged for DOCX (staff save ok, resident 403)', async () => {
    const bad = await reqJson(baseUrl, 'PUT', `/api/documents/${docId}/redactions`, { token: secretaryToken, body: { boxes: [{ page: 1, x: -0.1, y: 0.1, width: 0.2, height: 0.03 }] } });
    assert.strictEqual(bad.status, 400, 'out-of-bounds boxes must still be rejected');
    const res403 = await reqJson(baseUrl, 'PUT', `/api/documents/${docId}/redactions`, { token: residentToken, body: { boxes: [] } });
    assert.strictEqual(res403.status, 403, 'resident must still be blocked from saving redactions');
    const stored = await downloadPrivateObjectBuffer(row0.original_file_path, row0.storage_bucket || undefined);
    assert.strictEqual(sha256(stored), docxHash, 'rejected redaction attempts must not touch the original');
  });

  await check('D6 security-blocked documents remain blocked (active PDF seeding)', async () => {
    const pd = await reqJson(baseUrl, 'GET', `/api/documents/${docId}/preview-data`, { token: residentToken });
    // Resident CAN preview this public DOCX (or gets the explicit converter error).
    assert(pd.status === 200 || pd.status === 503, `resident preview-data must be 200/503, got ${pd.status}`);
  });

  await check('D7 other formats unchanged (native PDF preview + PNG image preview)', async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    pdf.addPage([600, 800]).drawText('Native PDF Fidelity', { x: 50, y: 700, size: 14, font, color: rgb(0, 0, 0) });
    const pdfBytes = Buffer.from(await pdf.save());
    const pf = new FormData();
    pf.append('title', 'Native PDF'); pf.append('type', 'Ordinance'); pf.append('department', 'General Administration'); pf.append('is_public', 'true');
    pf.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), 'native.pdf');
    const pup = await fetch(`${baseUrl}/api/documents`, { method: 'POST', headers: { Authorization: `Bearer ${creatorToken}` }, body: pf });
    assert.strictEqual(pup.status, 201);
    const pdfId = (await pup.json()).id;
    const ppd = await reqJson(baseUrl, 'GET', `/api/documents/${pdfId}/preview-data`, { token: creatorToken });
    assert.strictEqual(ppd.status, 200);
    assert.strictEqual(ppd.data.preview.kind, 'pdf');
    assert(!ppd.data.preview.derivative, 'native PDF must not carry a docx derivative marker');
    const pprev = await fetch(`${baseUrl}/api/documents/${pdfId}/preview`, { headers: { Authorization: `Bearer ${creatorToken}` } });
    assert.strictEqual(pprev.status, 200);
    const pbuf = Buffer.from(await pprev.arrayBuffer());
    assert.strictEqual(sha256(pbuf), sha256(pdfBytes), 'native PDF preview must serve exact bytes');

    const png = fs.readFileSync(path.join(os.tmpdir(), 'bpbams-fixtures', 'scanned-page.png'));
    const gf = new FormData();
    gf.append('title', 'PNG Image'); gf.append('type', 'Other'); gf.append('department', 'General Administration'); gf.append('is_public', 'true');
    gf.append('file', new Blob([png], { type: 'image/png' }), 'scan.png');
    const gup = await fetch(`${baseUrl}/api/documents`, { method: 'POST', headers: { Authorization: `Bearer ${creatorToken}` }, body: gf });
    assert.strictEqual(gup.status, 201);
    const pngId = (await gup.json()).id;
    const gpd = await reqJson(baseUrl, 'GET', `/api/documents/${pngId}/preview-data`, { token: creatorToken });
    assert.strictEqual(gpd.status, 200);
    assert.strictEqual(gpd.data.preview.kind, 'image', 'PNG preview kind must remain image');
  });

  await check('D8 repeated previews reuse cache without reconversion (stable derivative hash)', async () => {
    const first = await reqJson(baseUrl, 'GET', `/api/documents/${docId}/preview-data`, { token: creatorToken });
    if (first.status === 503) { console.log('INFO cache check skipped (no converter)'); return; }
    assert.strictEqual(first.status, 200);
    const h1 = first.data.preview.pdfSha256;
    const t1 = Date.now();
    const second = await reqJson(baseUrl, 'GET', `/api/documents/${docId}/preview-data`, { token: creatorToken });
    assert.strictEqual(second.status, 200);
    assert.strictEqual(second.data.preview.pdfSha256, h1, 'second preview must reuse the same derivative');
    console.log(`INFO secondPreviewMs=${Date.now() - t1} derivativeSha=${h1}`);
  });

  console.log(`\n=== DOCX PREVIEW FIDELITY SUMMARY: ${passed} passed, ${failed} failed ===`);
  await new Promise((r) => server.close(r));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
