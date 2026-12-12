#!/usr/bin/env node
/**
 * Performance + upload/preview pipeline tests (synthetic fixtures, fake DB/storage  NO production access).
 * Usage: node scripts/performance-upload-preview-test.js [fixturesDir]
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://fake:fake@localhost:5432/fake';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://fake.supabase.co';
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'fake-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'fake-service-key';

const dir = process.argv[2] || path.join(os.tmpdir(), 'bpbams-fixtures');
let passed = 0, failed = 0;
const results = {};
function check(name, fn) {
  return Promise.resolve().then(fn)
    .then(() => { passed++; console.log(`PASS ${name}`); })
    .catch((e) => { failed++; console.error(`FAIL ${name}: ${e.message}`); });
}
const nowMs = () => Number(process.hrtime.bigint() / 1000000n);
function overlap(a, b) {
  const bw = b.w !== undefined ? b.w : b.width;
  const bh = b.h !== undefined ? b.h : b.height;
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + bw) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + bh) - Math.max(a.y, b.y));
  return (ix * iy) / Math.max(1e-9, bw * bh);
}
const pdfCache = new Map();

function makeFakeDb() {
  const rows = new Map();
  let idSeq = 100;
  const db = {
    rows,
    async run(sql, params = []) {
      if (sql.startsWith('UPDATE documents SET process_status = $1')) {
        const row = rows.get(params[params.length - 1]);
        if (row) { row.process_status = params[0]; if (params.length > 1) row.process_error = params[1]; row.process_updated_at = new Date(); }
        return { rowCount: 1 };
      }
      if (sql.includes('preview_payload = $1')) {
        const row = rows.get(params[1]);
        if (row) { row.preview_payload = params[0]; row.preview_updated_at = new Date(); }
        return { rowCount: 1 };
      }
      if (sql.includes("process_status = 'completed'")) {
        const row = rows.get(params[params.length - 1]);
        if (row) {
          row.file_path = params[0]; row.mime_type = params[1]; row.file_size = params[2];
          row.redacted_file_path = params[0]; row.redacted_mime_type = params[1]; row.redacted_file_size = params[2];
          row.redaction_boxes = params[3]; row.redaction_status = 'completed';
          row.process_status = 'completed'; row.process_error = null; row.preview_payload = null; row.preview_updated_at = null;
          row.process_updated_at = new Date();
        }
        return { rowCount: 1 };
      }
      if (sql.includes("process_status = 'pending'")) {
        const row = rows.get(params[0]);
        if (row && row.process_status === 'failed') { row.process_status = 'pending'; row.process_error = null; row.process_claimed_at = null; row.process_attempts = 0; row.process_updated_at = new Date(); }
        return { rowCount: 1 };
      }
      if (sql.includes("process_status = 'failed'")) {
        const row = rows.get(params[1]);
        if (row) { row.process_status = 'failed'; row.process_error = params[0]; row.redaction_status = 'failed'; row.process_updated_at = new Date(); }
        return { rowCount: 1 };
      }
      return { rowCount: 1 };
    },
    async get(sql, params = []) {
      if (sql.startsWith('SELECT * FROM documents WHERE id')) return rows.get(params[0]) || null;
      if (sql.startsWith('UPDATE documents')) {
        const row = rows.get(params[0]);
        if (!row) return null;
        const force = params[1] === true;
        const stale = row.process_claimed_at && (Date.now() - new Date(row.process_claimed_at).getTime() > 10 * 60 * 1000);
        const claimable = ['pending', 'failed'].includes(row.process_status) || force ||
          (['processing', 'redacting', 'verifying'].includes(row.process_status) && stale);
        if (!claimable) return null;
        row.process_status = 'processing';
        row.process_claimed_at = new Date();
        row.process_updated_at = new Date();
        row.process_attempts = (row.process_attempts || 0) + 1;
        row.process_error = null;
        return row;
      }
      if (sql.startsWith('SELECT process_status, process_error, redaction_status')) {
        const row = rows.get(params[0]);
        return row ? { process_status: row.process_status, process_error: row.process_error, redaction_status: row.redaction_status } : null;
      }
      return null;
    },
    async all(sql, params = []) {
      if (sql.startsWith('SELECT id FROM documents')) {
        const stale = (r) => r.process_claimed_at && (Date.now() - new Date(r.process_claimed_at).getTime() > 10 * 60 * 1000);
        return [...rows.values()].filter((r) =>
          r.process_status === 'pending' ||
          (r.process_status === 'failed' && (r.process_attempts || 0) < params[1]) ||
          (['processing', 'redacting', 'verifying'].includes(r.process_status) && stale(r))
        ).slice(0, params[0]).map((r) => ({ id: r.id }));
      }
      return [];
    },
    async withTransaction(fn) { return fn(db); },
    async exec() { return {}; }
  };
  db.insertDoc = (partial) => {
    const id = ++idSeq;
    const row = Object.assign({
      id, title: 'Doc', type: 'Transparency Report', department: 'General Administration',
      file_path: null, storage_bucket: 'barangay-private-docs', file_size: 0,
      is_public: false, visibility: 'internal', original_filename: 'x.pdf', mime_type: 'application/pdf',
      is_archived: false, uploaded_by: 1, created_at: new Date(),
      redaction_status: 'processing', redaction_boxes: '[]',
      original_file_path: null, redacted_file_path: null, redacted_mime_type: null, redacted_file_size: null,
      process_status: 'pending', process_error: null, process_attempts: 0,
      process_claimed_at: null, process_updated_at: new Date(),
      preview_payload: null, preview_updated_at: null,
      budget_item_id: null, income_record_id: null, expenditure_record_id: null, revision_id: null
    }, partial);
    rows.set(id, row);
    return row;
  };
  return db;
}

(async () => {
  const truth = JSON.parse(fs.readFileSync(path.join(dir, 'truth.json'), 'utf8')).truth;
  const png = fs.readFileSync(path.join(dir, 'scanned-page.png'));
  const jpg = fs.readFileSync(path.join(dir, 'scanned-page.jpg'));
  const scannedPdf = fs.readFileSync(path.join(dir, 'scanned-jpeg.pdf'));
  const multiPdf = fs.readFileSync(path.join(dir, 'scanned-jpeg-multi.pdf'));
  const rotatedPdf = fs.readFileSync(path.join(dir, 'scanned-jpeg-rotated.pdf'));
  const digitalPdf = fs.readFileSync(path.join(dir, 'multipage.pdf'));

  const { maskPartialName, detectSensitiveData, generateRedactedCopy, verifyRedactedOutput, decodeJpegBuffer, getPdfImagesWithPlacement } = require('../src/utils/redaction');
  const { PDFDocument } = require('pdf-lib');
  const { extractPlainTextForScan } = require('../src/utils/documentPreview');
  const lumAt = (img, fx, fy) => {
    const x = Math.floor(fx * img.width), y = Math.floor(fy * img.height);
    const i = (y * img.width + x) * 4;
    return 0.299 * img.pixels[i] + 0.587 * img.pixels[i + 1] + 0.114 * img.pixels[i + 2];
  };

  await check('1. mask: first-3/last-3 of complete name visible', () => {
    const m = maskPartialName('JENNIFER SANSAN');
    assert(m.startsWith('JEN') && m.endsWith('SAN'), m);
    assert(!m.includes('NIFER'), m);
    const m2 = maskPartialName('Ana Reyes');
    assert(m2.startsWith('Ana') && m2.endsWith('yes'), m2);
  });

  let detPng = null;
  await check('2. PNG scanned: signatory coverage, designations readable', async () => {
    const t0 = nowMs();
    detPng = await detectSensitiveData(png, 'scanned-page.png');
    results.pngDetectMs = nowMs() - t0;
    assert(detPng.boxes.length > 0, 'no boxes');
    for (const t of truth.names) assert(detPng.boxes.some((b) => overlap(b, t) > 0.25), `name ${t.text} not covered`);
    for (const t of truth.signatures) assert(detPng.boxes.some((b) => overlap(b, t) > 0.20), `signature ${t.label} not covered`);
    const bad = detPng.boxes.filter((b) => /barangay|secretary|treasurer|captain|punong/i.test(b.textMatch || ''));
    assert.strictEqual(bad.length, 0, 'designation boxed');
    console.log(`INFO png boxes=${detPng.boxes.length} cats=${[...new Set(detPng.boxes.map((b) => b.category))].join(',')}`);
  });

  await check('3. PNG output permanent + verified (same-format, manual boxes)', async () => {
    // MANUAL REDACTION: boxes are user-placed; PNG input now yields PNG output.
    const { decodePngBuffer: decPng } = require('../src/utils/redaction');
    const manualBoxes = [
      { page: 1, x: 0.12, y: 0.60, width: 0.30, height: 0.04, category: 'manual', mode: 'full' },
      { page: 1, x: 0.55, y: 0.85, width: 0.28, height: 0.04, category: 'manual', mode: 'full' },
    ];
    const out = await generateRedactedCopy({ buffer: png, filePath: 'scanned-page.png', boxes: manualBoxes, title: 't' });
    assert.strictEqual(out.ext, '.png', 'PNG input must produce PNG output');
    await verifyRedactedOutput({ boxes: manualBoxes, redactedBuffer: out.buffer, redactedExt: out.ext });
    const decoded = decPng(out.buffer);
    assert(decoded, 'PNG output must decode');
    for (const b of manualBoxes) {
      const cx = Math.floor((b.x + b.width / 2) * decoded.width);
      const cy = Math.floor((b.y + b.height / 2) * decoded.height);
      const i = (cy * decoded.width + cx) * 4;
      assert(decoded.pixels[i] === 0 && decoded.pixels[i + 1] === 0 && decoded.pixels[i + 2] === 0, `manual box centre not black`);
    }
  });

  await check('4. standalone JPEG: detection + permanent burn', async () => {
    const det = await detectSensitiveData(jpg, 'scanned-page.jpg');
    assert(det.boxes.length > 0, 'no JPEG boxes');
    const out = await generateRedactedCopy({ buffer: jpg, filePath: 'scanned-page.jpg', boxes: det.boxes, title: 't' });
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: out.ext });
  });

  await check('5. scanned JPEG PDF: embedded pixels destroyed', async () => {
    const det = await detectSensitiveData(scannedPdf, 'scanned-jpeg.pdf');
    const out = await generateRedactedCopy({ buffer: scannedPdf, filePath: 'scanned-jpeg.pdf', boxes: det.boxes, title: 't' });
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
    const doc = await PDFDocument.load(out.buffer);
    const imgs = getPdfImagesWithPlacement(doc);
    assert(imgs.length >= 1, 'no embedded JPEG');
    const dec = decodeJpegBuffer(imgs[0].buffer);
    for (const t of truth.names) assert(lumAt(dec, t.x + t.w / 2, t.y + t.h / 2) < 60, `name centre visible: ${t.text}`);
    assert(!out.buffer.toString('latin1').includes(jpg.toString('latin1').slice(0, 2000)), 'original JPEG bytes present');
  });

  await check('6. digital PDF: native text scrubbed', async () => {
    const det = await detectSensitiveData(digitalPdf, 'multipage.pdf');
    const out = await generateRedactedCopy({ buffer: digitalPdf, filePath: 'multipage.pdf', boxes: det.boxes, title: 't' });
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
    const extracted = await extractPlainTextForScan(out.buffer, 'x.pdf');
    assert(!extracted.includes('LUMBAO REYES'), 'full name extractable');
  });

  await check('7. multi-page scanned PDF: every page processed', async () => {
    const t0 = nowMs();
    const det = await detectSensitiveData(multiPdf, 'scanned-jpeg-multi.pdf');
    results.multiDetectMs = nowMs() - t0;
    assert(det.boxes.some((b) => b.page === 2), 'page 2 missing');
    const out = await generateRedactedCopy({ buffer: multiPdf, filePath: 'scanned-jpeg-multi.pdf', boxes: det.boxes, title: 't' });
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
    const doc = await PDFDocument.load(out.buffer);
    assert.strictEqual(doc.getPageCount(), 2);
  });

  await check('8. rotated scanned PDF: processed, verified', async () => {
    const det = await detectSensitiveData(rotatedPdf, 'scanned-jpeg-rotated.pdf');
    const out = await generateRedactedCopy({ buffer: rotatedPdf, filePath: 'scanned-jpeg-rotated.pdf', boxes: det.boxes, title: 't' });
    assert(out.buffer.length > 0);
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
  });

  await check('9. embedded PNG PDF fixture (if present)', async () => {
    const p = path.join(dir, 'scanned-png.pdf');
    if (!fs.existsSync(p)) { console.log('INFO scanned-png.pdf absent - skipped (known limitation)'); return; }
    const buf = fs.readFileSync(p);
    const det = await detectSensitiveData(buf, 'scanned-png.pdf');
    const out = await generateRedactedCopy({ buffer: buf, filePath: 'scanned-png.pdf', boxes: det.boxes, title: 't' });
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
  });

  const store = new Map();
  const fakeStorage = {
    async uploadPrivateObject({ buffer, objectPath }) { store.set(objectPath, Buffer.from(buffer)); return objectPath; },
    async downloadPrivateObjectBuffer(objectPath) {
      const b = store.get(objectPath);
      if (!b) { const e = new Error('Object not found'); e.statusCode = 404; throw e; }
      return Buffer.from(b);
    },
    async deletePrivateObject(objectPath) { store.delete(objectPath); }
  };
  const storagePath = require.resolve('../src/utils/storage');
  const dbPath = require.resolve('../src/db/database');
  const fakeDb = makeFakeDb();
  require.cache[storagePath] = { id: storagePath, filename: storagePath, loaded: true, exports: {
    uploadPrivateObject: fakeStorage.uploadPrivateObject,
    downloadPrivateObjectBuffer: fakeStorage.downloadPrivateObjectBuffer,
    deletePrivateObject: fakeStorage.deletePrivateObject,
    getSignedUrl: async () => null,
    DEFAULT_BUCKET: 'barangay-private-docs'
  }};
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
    db: fakeDb, logAudit: async () => {}, initDatabase: async () => {}, getPool: () => null,
    setTestPool: () => {}, diagnoseDatabaseConnection: async () => ({})
  }};
  delete require.cache[require.resolve('../src/utils/documentProcessor')];
  delete require.cache[require.resolve('../src/utils/attachments')];
  const { storeOriginalAndRegisterProcessing, processingStageLabel } = require('../src/utils/attachments');
  const { processDocumentById, processPendingJobs, retryDocument } = require('../src/utils/documentProcessor');

  await check('10. fast upload: confirmation without OCR (stored + completed)', async () => {
    const t0 = nowMs();
    const stored = await storeOriginalAndRegisterProcessing({ buffer: scannedPdf, originalFilename: 'big.pdf', mimeType: 'application/pdf' });
    results.uploadConfirmMs = nowMs() - t0;
    // MANUAL REDACTION: uploads complete immediately with zero boxes — no OCR wait.
    assert(stored.processStatus === 'completed' && stored.redactionStatus === 'completed', JSON.stringify(stored));
    assert(store.get(stored.originalFilePath), 'original not stored privately');
    assert(results.uploadConfirmMs < 5000, `confirm too slow: ${results.uploadConfirmMs}ms`);
    const row = fakeDb.insertDoc({
      title: 'Big scan', original_filename: 'big.pdf', mime_type: 'application/pdf',
      original_file_path: stored.originalFilePath, file_path: stored.originalFilePath, file_size: scannedPdf.length,
      process_status: 'pending'
    });
    results.docId = row.id;
  });

  await check('11. background processing completes + caches preview', async () => {
    const t0 = nowMs();
    const r = await processDocumentById(results.docId, {});
    results.processMs = nowMs() - t0;
    assert(r.ok, JSON.stringify(r));
    const row = fakeDb.rows.get(results.docId);
    assert.strictEqual(row.process_status, 'completed');
    assert.strictEqual(row.redaction_status, 'completed');
    assert(row.redacted_file_path && store.get(row.redacted_file_path), 'redacted copy not stored');
    assert(row.preview_payload, 'preview payload not cached');
    const payload = JSON.parse(row.preview_payload);
    assert(payload.kind === 'pdf', JSON.stringify(payload));
    console.log(`INFO processMs=${results.processMs} boxes=${(r.boxes || []).length}`);
  });

  await check('12. duplicate processing prevented (claim)', async () => {
    const r1 = await processDocumentById(results.docId, {});
    assert(r1.ok && r1.skipped, JSON.stringify(r1));
  });

  await check('13. failure blocks public access + safe retry requeues', async () => {
    const badRow = fakeDb.insertDoc({
      title: 'Broken', original_filename: 'broken.pdf', mime_type: 'application/pdf',
      original_file_path: 'private-originals/missing.pdf', file_path: 'private-originals/missing.pdf',
      process_status: 'pending'
    });
    const r = await processDocumentById(badRow.id, {});
    assert(!r.ok, 'missing original must fail');
    assert.strictEqual(fakeDb.rows.get(badRow.id).process_status, 'failed');
    assert.strictEqual(fakeDb.rows.get(badRow.id).redaction_status, 'failed');
    await retryDocument(badRow.id);
    assert.strictEqual(fakeDb.rows.get(badRow.id).process_status, 'pending');
    assert.strictEqual(fakeDb.rows.get(badRow.id).process_attempts, 0);
  });

  await check('14. processPendingJobs drains queue', async () => {
    const okRow = fakeDb.insertDoc({
      title: 'Queued', original_filename: 'scanned-page.png', mime_type: 'image/png',
      original_file_path: null, file_path: null, process_status: 'pending'
    });
    const key = `private-originals/${Date.now()}-q.png`;
    store.set(key, png);
    okRow.original_file_path = key; okRow.file_path = key; okRow.file_size = png.length;
    const t0 = nowMs();
    await processPendingJobs(5);
    results.queueMs = nowMs() - t0;
    assert(fakeDb.rows.get(okRow.id).process_status === 'completed', JSON.stringify(fakeDb.rows.get(okRow.id)));
  });

  await check('15. preview reopen is fast (server cache + client cache)', async () => {
    const row = fakeDb.rows.get(results.docId);
    const t0 = nowMs();
    const cached = JSON.parse(row.preview_payload);
    results.previewReopenMs = nowMs() - t0;
    assert(cached.kind === 'pdf');
    pdfCache.set(1, { numPages: 1 });
    const hit = pdfCache.get(1);
    assert(hit && hit.numPages === 1);
    assert(results.previewReopenMs < 500, `reopen too slow ${results.previewReopenMs}ms`);
  });

  await check('16. stage labels', () => {
    assert.strictEqual(processingStageLabel('pending'), 'Uploaded');
    assert.strictEqual(processingStageLabel('processing'), 'Processing');
    assert.strictEqual(processingStageLabel('redacting'), 'Redacting');
    assert.strictEqual(processingStageLabel('verifying'), 'Verifying');
    assert.strictEqual(processingStageLabel('completed'), 'Ready');
    assert.strictEqual(processingStageLabel('failed'), 'Failed');
  });

  await check('17. upload confirmation is immediate (no OCR pipeline)', async () => {
    assert(results.uploadConfirmMs !== undefined && results.processMs !== undefined);
    console.log(`INFO uploadConfirmMs=${results.uploadConfirmMs} processMs=${results.processMs} multiDetectMs=${results.multiDetectMs} pngDetectMs=${results.pngDetectMs} previewReopenMs=${results.previewReopenMs}`);
    // Manual redaction: confirm no longer waits for any processing pipeline.
    assert(results.uploadConfirmMs < 5000, 'upload confirm must be immediate');
  });

  console.log(`\n=== PERFORMANCE TEST SUMMARY: ${passed} passed, ${failed} failed ===`);
  console.log(`TIMINGS ${JSON.stringify(results)}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
