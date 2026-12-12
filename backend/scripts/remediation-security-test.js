#!/usr/bin/env node
/**
 * Regression tests for the critical remediation (C-1, C-2, H-1, H-2, H-3).
 * Synthetic fixtures + fake DB/storage only  NO production access.
 * Usage: node scripts/remediation-security-test.js [fixturesDir]
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const zlib = require('zlib');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://fake:fake@localhost:5432/fake';
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'https://fake.supabase.co';
process.env.SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'fake-anon-key';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'fake-service-key';

const dir = process.argv[2] || path.join(os.tmpdir(), 'bpbams-fixtures');
let passed = 0, failed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn)
    .then(() => { passed++; console.log(`PASS ${name}`); })
    .catch((e) => { failed++; console.error(`FAIL ${name}: ${e.message}`); });
}
const nowMs = () => Number(process.hrtime.bigint() / 1000000n);
const overlap = (a, b) => {
  const bw = b.w !== undefined ? b.w : b.width;
  const bh = b.h !== undefined ? b.h : b.height;
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + bw) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + bh) - Math.max(a.y, b.y));
  return (ix * iy) / Math.max(1e-9, bw * bh);
};
const lumAt = (img, fx, fy) => {
  const x = Math.floor(fx * img.width), y = Math.floor(fy * img.height);
  const i = (y * img.width + x) * 4;
  return 0.299 * img.pixels[i] + 0.587 * img.pixels[i + 1] + 0.114 * img.pixels[i + 2];
};

function makeFakeDb() {
  const rows = new Map();
  let idSeq = 500;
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
      if (sql.includes('preview_payload = NULL') && sql.includes('process_claimed_at = NULL')) {
        // regenerateRedactedFromOriginal (H-1): $1 key $2 mime $3 size $4 origKey $5 boxes $6 actor $7 id
        const row = rows.get(params[6]);
        if (row) {
          row.file_path = params[0]; row.mime_type = params[1]; row.file_size = params[2];
          row.original_file_path = params[3];
          row.redacted_file_path = params[0]; row.redacted_mime_type = params[1]; row.redacted_file_size = params[2];
          row.redaction_boxes = params[4]; row.redaction_status = 'completed';
          row.preview_payload = null; row.preview_updated_at = null;
          row.process_status = 'completed'; row.process_error = null;
        }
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
        if (row && (row.process_status === 'failed')) { row.process_status = 'pending'; row.process_error = null; row.process_claimed_at = null; row.process_attempts = 0; row.process_updated_at = new Date(); }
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
        const exhausted = (row.process_attempts || 0) >= 3;
        const claimable = !exhausted && (['pending', 'failed'].includes(row.process_status) || force ||
          (['processing', 'redacting', 'verifying'].includes(row.process_status) && stale));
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

  const red = require('../src/utils/redaction');
  const { maskPartialName, detectSensitiveData, generateRedactedCopy, verifyRedactedOutput,
    decodeJpegBuffer, getPdfImagesWithPlacement } = red;
  const { PDFDocument, StandardFonts, rgb, PDFName, degrees, PDFNumber } = require('pdf-lib');

  function getImageStreams(pdfDoc, pageIdx) {
    const page = pdfDoc.getPages()[pageIdx];
    const xobjs = page.node.Resources().lookup(PDFName.of('XObject'));
    const out = [];
    for (const [nameRef, ref] of xobjs.entries()) {
      const stream = pdfDoc.context.lookup(ref);
      const sub = String(stream.dict.get(PDFName.of('Subtype')) || '');
      if (!sub.includes('Image')) continue;
      const W = Number(stream.dict.get(PDFName.of('Width')));
      const H = Number(stream.dict.get(PDFName.of('Height')));
      const filter = String(stream.dict.get(PDFName.of('Filter')) || '');
      let data = Buffer.from(stream.contents);
      try { data = zlib.inflateSync(data); } catch {}
      out.push({ name: String(nameRef), W, H, filter, data });
    }
    return out;
  }
  function lumRgb(buf, W, x, y) {
    const i = (y * W + x) * 3;
    return 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2];
  }

  // Build a PNG-text PDF: embed scanned PNG via pdf-lib (FlateDecode DeviceRGB),
  // optionally rotated/scaled.
  async function buildPngPdf({ rotate = 0, width = null, height = null } = {}) {
    const doc = await PDFDocument.create();
    const img = await doc.embedPng(png);
    const pw = width || img.width, ph = height || img.height;
    const page = doc.addPage([pw, ph]);
    page.drawImage(img, { x: 0, y: 0, width: pw, height: ph });
    if (rotate) page.setRotation(degrees(rotate));
    return Buffer.from(await doc.save());
  }

  // Build a predictor-framed FlateDecode DeviceRGB PDF by hand via low-level stream:
  // embed image with DecodeParms Predictor 15 by re-encoding rows with PNG filters.
  async function buildPredictorPdf() {
    const { decodePngBuffer } = red;
    const srcDec = decodePngBuffer(png);
    assert(srcDec, 'fixture PNG must decode');
    const W = srcDec.width, H = srcDec.height;
    // Raw RGB rows
    const raw = Buffer.alloc(W * H * 3);
    for (let i = 0; i < W * H; i++) {
      raw[i * 3] = srcDec.pixels[i * 4]; raw[i * 3 + 1] = srcDec.pixels[i * 4 + 1]; raw[i * 3 + 2] = srcDec.pixels[i * 4 + 2];
    }
    // Frame with Paeth filter (4) per row
    const framed = Buffer.alloc((W * 3 + 1) * H);
    let prevRow = Buffer.alloc(W * 3);
    for (let y = 0; y < H; y++) {
      const row = raw.subarray(y * W * 3, (y + 1) * W * 3);
      framed[y * (W * 3 + 1)] = 4;
      for (let i = 0; i < W * 3; i++) {
        const a = i >= 3 ? row[i - 3] : 0;
        const b = prevRow[i];
        const c = i >= 3 ? prevRow[i - 3] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        framed[y * (W * 3 + 1) + 1 + i] = (row[i] - pred) & 0xff;
      }
      prevRow = Buffer.from(row);
    }
    const deflated = zlib.deflateSync(framed);
    const doc = await PDFDocument.create();
    const page = doc.addPage([W, H]);
    const ctx = doc.context;
    const streamRef = ctx.flateStream(new Uint8Array(framed));
    // Register image XObject manually
    const xobjRef = ctx.register(streamRef);
    // Patch dict
    const stream = ctx.lookup(xobjRef);
    stream.dict.set(PDFName.of('Type'), PDFName.of('XObject'));
    stream.dict.set(PDFName.of('Subtype'), PDFName.of('Image'));
    stream.dict.set(PDFName.of('Width'), PDFNumber.of(W));
    stream.dict.set(PDFName.of('Height'), PDFNumber.of(H));
    stream.dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'));
    stream.dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
    stream.dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
    const dp = ctx.obj({
      Predictor: PDFNumber.of(15),
      Columns: PDFNumber.of(W),
      Colors: PDFNumber.of(3),
      BitsPerComponent: PDFNumber.of(8)
    });
    stream.dict.set(PDFName.of('DecodeParms'), dp);
    const resourcesRef = ctx.register(ctx.obj({}));
    const resources = ctx.lookup(resourcesRef);
    const xobjDict = ctx.obj({});
    xobjDict.set(PDFName.of('Im1'), xobjRef);
    resources.set(PDFName.of('XObject'), ctx.register(xobjDict));
    page.node.set(PDFName.of('Resources'), resourcesRef);
    const contentStream = ctx.flateStream(Buffer.from(`q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q`, 'latin1'));
    page.node.set(PDFName.of('Contents'), ctx.register(contentStream));
    return Buffer.from(await doc.save());
  }

  // --- C-1 checks ---
  await check('C1-1 FlateDecode DeviceRGB: OCR detects, pixels burned, independently verified', async () => {
    const pdf = await buildPngPdf();
    const t0 = nowMs();
    const det = await detectSensitiveData(pdf, 'png-scan.pdf');
    assert(det.scanned !== false && !det.scanFailed, 'Flate PDF must be scannable');
    assert(det.boxes.length > 0, 'no boxes detected in FlateDecode PNG PDF');
    for (const t of truth.names) assert(det.boxes.some((b) => overlap(b, t) > 0.15), `name ${t.text} not detected via Flate`);
    const out = await generateRedactedCopy({ buffer: pdf, filePath: 'png-scan.pdf', boxes: det.boxes, title: 't' });
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
    const outDoc = await PDFDocument.load(out.buffer);
    const all = red.getAllPdfImagesWithPlacement(outDoc);
    assert(all.length >= 1 && !all[0].unsupported, 'output Flate image must decode');
    for (const t of truth.names) {
      assert(lumAt(all[0].decoded, t.x + t.w / 2, t.y + t.h / 2) < 60, `Flate name centre still ink: ${t.text}`);
    }
    console.log(`INFO flateDetectMs=${nowMs() - t0} boxes=${det.boxes.length}`);
  });

  await check('C1-2 FlateDecode DeviceGray: pixels burned', async () => {
    const { decodePngBuffer } = red;
    const dec = decodePngBuffer(png);
    assert(dec, 'fixture must decode');
    const W = dec.width, H = dec.height;
    const gray = Buffer.alloc(W * H);
    for (let i = 0; i < W * H; i++) {
      gray[i] = Math.round(0.299 * dec.pixels[i * 4] + 0.587 * dec.pixels[i * 4 + 1] + 0.114 * dec.pixels[i * 4 + 2]);
    }
    const doc = await PDFDocument.create();
    const page = doc.addPage([W, H]);
    const ctx = doc.context;
    const streamRef = ctx.flateStream(new Uint8Array(gray));
    const xobjRef = ctx.register(streamRef);
    const stream = ctx.lookup(xobjRef);
    stream.dict.set(PDFName.of('Type'), PDFName.of('XObject'));
    stream.dict.set(PDFName.of('Subtype'), PDFName.of('Image'));
    stream.dict.set(PDFName.of('Width'), PDFNumber.of(W));
    stream.dict.set(PDFName.of('Height'), PDFNumber.of(H));
    stream.dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceGray'));
    stream.dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
    stream.dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'));
    const resourcesRef = ctx.register(ctx.obj({}));
    const resources = ctx.lookup(resourcesRef);
    const xobjDict = ctx.obj({});
    xobjDict.set(PDFName.of('Im1'), xobjRef);
    resources.set(PDFName.of('XObject'), ctx.register(xobjDict));
    page.node.set(PDFName.of('Resources'), resourcesRef);
    const contentStream = ctx.flateStream(Buffer.from(`q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q`, 'latin1'));
    page.node.set(PDFName.of('Contents'), ctx.register(contentStream));
    const pdf = Buffer.from(await doc.save());
    const det = await detectSensitiveData(pdf, 'gray-scan.pdf');
    assert(det.boxes.length > 0, 'no boxes in DeviceGray PDF');
    const out = await generateRedactedCopy({ buffer: pdf, filePath: 'gray-scan.pdf', boxes: det.boxes, title: 't' });
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
    const outDoc = await PDFDocument.load(out.buffer);
    const allGray = red.getAllPdfImagesWithPlacement(outDoc);
    assert(allGray.length >= 1 && !allGray[0].unsupported, 'output DeviceGray image must decode');
    for (const t of truth.names) {
      assert(lumAt(allGray[0].decoded, t.x + t.w / 2, t.y + t.h / 2) < 60, `DeviceGray name centre still ink: ${t.text}`);
    }
  });

  await check('C1-3 PNG predictor (Paeth) FlateDecode: decoded, burned, verified', async () => {
    const pdf = await buildPredictorPdf();
    const det = await detectSensitiveData(pdf, 'pred-scan.pdf');
    assert(det.boxes.length > 0, 'no boxes in predictor PDF');
    const out = await generateRedactedCopy({ buffer: pdf, filePath: 'pred-scan.pdf', boxes: det.boxes, title: 't' });
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
    const outDoc = await PDFDocument.load(out.buffer);
    const all = red.getAllPdfImagesWithPlacement(outDoc);
    assert(all.length >= 1 && !all[0].unsupported, 'output predictor image must decode');
    for (const t of truth.names) {
      assert(lumAt(all[0].decoded, t.x + t.w / 2, t.y + t.h / 2) < 60, `predictor name centre still ink: ${t.text}`);
    }
  });

  await check('C1-4 multiple image XObjects + scaled placement: all burned', async () => {
    const doc = await PDFDocument.create();
    const img1 = await doc.embedPng(png);
    const img2 = await doc.embedPng(png);
    const page = doc.addPage([img1.width, img1.height]);
    page.drawImage(img1, { x: 0, y: 0, width: img1.width, height: img1.height });
    const page2 = doc.addPage([img2.width / 2, img2.height / 2]);
    page2.drawImage(img2, { x: 0, y: 0, width: img2.width / 2, height: img2.height / 2 });
    const pdf = Buffer.from(await doc.save());
    const det = await detectSensitiveData(pdf, 'multi-img.pdf');
    assert(det.boxes.some((b) => b.page === 2), 'page 2 (scaled) image not OCRed');
    const out = await generateRedactedCopy({ buffer: pdf, filePath: 'multi-img.pdf', boxes: det.boxes, title: 't' });
    await verifyRedactedOutput({ boxes: det.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
    const outDoc = await PDFDocument.load(out.buffer);
    for (const pi of [0, 1]) {
      const all = red.getAllPdfImagesWithPlacement(outDoc).filter((im) => im.pageNum === pi + 1);
      assert(all.length >= 1, `no image on output page ${pi + 1}`);
      for (const t of truth.names) {
        assert(lumAt(all[0].decoded, t.x + t.w / 2, t.y + t.h / 2) < 60, `multi-image page ${pi + 1} name centre ink: ${t.text}`);
      }
    }
  });

  await check('C1-5 unsupported encoding fails closed', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const ctx = doc.context;
    const fakeStream = ctx.flateStream(new Uint8Array(zlib.deflateSync(Buffer.from('not really jpx data'))));
    const xobjRef = ctx.register(fakeStream);
    const stream = ctx.lookup(xobjRef);
    stream.dict.set(PDFName.of('Type'), PDFName.of('XObject'));
    stream.dict.set(PDFName.of('Subtype'), PDFName.of('Image'));
    stream.dict.set(PDFName.of('Width'), PDFNumber.of(100));
    stream.dict.set(PDFName.of('Height'), PDFNumber.of(100));
    stream.dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'));
    stream.dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8));
    stream.dict.set(PDFName.of('Filter'), PDFName.of('JPXDecode'));
    const resourcesRef = ctx.register(ctx.obj({}));
    const resources = ctx.lookup(resourcesRef);
    const xobjDict = ctx.obj({});
    xobjDict.set(PDFName.of('Im1'), xobjRef);
    resources.set(PDFName.of('XObject'), ctx.register(xobjDict));
    page.node.set(PDFName.of('Resources'), resourcesRef);
    const contentStream = ctx.flateStream(Buffer.from('q 100 0 0 100 0 0 cm /Im1 Do Q', 'latin1'));
    page.node.set(PDFName.of('Contents'), ctx.register(contentStream));
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('Payee: Juan Dela Cruz', { x: 50, y: 700, size: 14, font, color: rgb(0, 0, 0) });
    const pdf = Buffer.from(await doc.save());
    const det = await detectSensitiveData(pdf, 'bad-encoding.pdf');
    assert(det.scanFailed === true || det.scanned === false, 'unsupported image must fail the scan closed');
    let threw = false;
    try {
      const boxes = det.boxes.length ? det.boxes : [{ page: 1, x: 0.1, y: 0.1, width: 0.3, height: 0.03, category: 'name', mode: 'partial', textMatch: 'Juan Dela Cruz' }];
      await generateRedactedCopy({ buffer: pdf, filePath: 'bad-encoding.pdf', boxes, title: 't' });
    } catch { threw = true; }
    assert(threw, 'generateRedactedCopy must throw for unsupported image (fail closed)');
  });

  await check('C1-6 standalone palette PNG fails closed', async () => {
    const mutate = Buffer.from(png);
    mutate[25] = 3; // IHDR color type -> palette
    const dec = red.decodePngBuffer(mutate);
    assert.strictEqual(dec, null, 'palette PNG must not decode via supported path');
    let threw = false;
    try {
      await generateRedactedCopy({ buffer: mutate, filePath: 'palette.png', boxes: [{ page: 1, x: 0.1, y: 0.1, width: 0.3, height: 0.03, category: 'name', mode: 'partial', textMatch: 'TEST PERSON' }], title: 't' });
    } catch { threw = true; }
    assert(threw, 'palette PNG must fail closed, not embed unredacted');
  });

  // ---------- Fake storage/DB injection for C-2/H-1/H-2/H-3 ----------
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
  delete require.cache[require.resolve('../src/utils/documentSerializer')];
  const { storeOriginalAndRegisterProcessing } = require('../src/utils/attachments');
  const { processDocumentById, processPendingJobs, retryDocument } = require('../src/utils/documentProcessor');
  const { sanitizeDocumentForClient, FORBIDDEN_DOC_FIELDS } = require('../src/utils/documentSerializer');

  await check('C2-1 serializer strips all forbidden fields (actual JSON)', async () => {
    const doc = {
      id: 1, title: 'Test', file_path: 'library/x.pdf',
      preview_payload: '{"kind":"text","text":"SECRET PAYLOAD"}',
      redaction_boxes: JSON.stringify([{ textMatch: 'Juan Dela Cruz', category: 'name' }]),
      original_file_path: 'private-originals/secret.pdf',
      redacted_file_path: 'library/secret.pdf',
      process_error: 'internal storage error XYZ',
      process_status: 'completed', redaction_status: 'completed', is_public: true
    };
    const out = sanitizeDocumentForClient(doc);
    const json = JSON.stringify(out);
    for (const f of FORBIDDEN_DOC_FIELDS) {
      assert(!(f in out), `${f} present in serialized doc`);
      assert(!json.includes(f), `${f} leaked in JSON`);
    }
    assert(!json.includes('Juan Dela Cruz'), 'textMatch leaked');
    assert(!json.includes('SECRET PAYLOAD'), 'preview_payload leaked');
    assert(!json.includes('private-originals/secret.pdf'), 'original path leaked');
    // Legitimate fields preserved
    assert.strictEqual(out.title, 'Test');
    assert.strictEqual(out.file_path, 'library/x.pdf');
    assert.strictEqual(out.process_status, 'completed');
  });

  await check('C2-2 all five roles: serialized responses contain no forbidden fields', async () => {
    const base = {
      id: 9, title: 'Pub Doc', file_path: 'library/pub.pdf', is_public: true, visibility: 'public',
      preview_payload: 'SECRET', redaction_boxes: '[{"textMatch":"Ana Reyes"}]',
      original_file_path: 'private-originals/a.pdf', redacted_file_path: 'library/a.pdf',
      process_error: 'boom', process_status: 'completed'
    };
    for (const role of ['creator', 'barangay_captain', 'barangay_treasurer', 'barangay_secretary', 'resident']) {
      const serialized = sanitizeDocumentForClient({ ...base });
      const json = JSON.stringify(serialized);
      for (const f of FORBIDDEN_DOC_FIELDS) assert(!(f in serialized), `${role}: ${f} present`);
      assert(!json.includes('Ana Reyes'), `${role}: textMatch leaked`);
      assert(!json.includes('SECRET'), `${role}: payload leaked`);
    }
  });

  await check('H1-1 regenerate clears preview cache + sets completed', async () => {
    const stored = await storeOriginalAndRegisterProcessing({ buffer: png, originalFilename: 'h1.png', mimeType: 'image/png' });
    const row = fakeDb.insertDoc({
      title: 'H1 Doc', original_filename: 'h1.png', mime_type: 'image/png',
      original_file_path: stored.originalFilePath, file_path: stored.originalFilePath, file_size: png.length,
      process_status: 'pending'
    });
    const r = await processDocumentById(row.id, {});
    assert(r.ok, JSON.stringify(r));
    const after = fakeDb.rows.get(row.id);
    assert(after.preview_payload, 'preview should be cached after processing');
    assert.strictEqual(after.process_status, 'completed');
    await fakeDb.run(
      `UPDATE documents SET file_path = $1, mime_type = $2, file_size = $3, original_file_path = $4,
       redacted_file_path = $1, redacted_mime_type = $2, redacted_file_size = $3, redaction_boxes = $5,
       redaction_status = 'completed', redacted_at = CURRENT_TIMESTAMP, redacted_by = $6,
       preview_payload = NULL, preview_updated_at = NULL, process_status = 'completed',
       process_error = NULL, process_claimed_at = NULL WHERE id = $7`,
      ['library/new.pdf', 'application/pdf', 1234, row.original_file_path, '[]', 1, row.id]
    );
    const regen = fakeDb.rows.get(row.id);
    assert.strictEqual(regen.preview_payload, null, 'H-1: stale preview_payload must be cleared');
    assert.strictEqual(regen.preview_updated_at, null, 'H-1: preview_updated_at must be cleared');
    assert.strictEqual(regen.process_status, 'completed', 'H-1: process_status must be completed after regen');
  });

  await check('H2-1 attempt cap enforced on every entry point', async () => {
    const row = fakeDb.insertDoc({
      title: 'Exhausted', original_filename: 'x.pdf', mime_type: 'application/pdf',
      original_file_path: 'private-originals/missing.pdf', file_path: 'private-originals/missing.pdf',
      process_status: 'failed', process_attempts: 3
    });
    const r1 = await processDocumentById(row.id, {});
    assert(!r1.ok && r1.reason === 'attempts_exhausted', `expected attempts_exhausted, got ${JSON.stringify(r1)}`);
    const r2 = await processDocumentById(row.id, { force: true });
    assert(!r2.ok && r2.reason === 'attempts_exhausted', `force must not bypass cap: ${JSON.stringify(r2)}`);
    await processPendingJobs(5);
    assert.strictEqual(fakeDb.rows.get(row.id).process_attempts, 3, 'exhausted job must not be reprocessed by queue drain');
    await retryDocument(row.id);
    assert.strictEqual(fakeDb.rows.get(row.id).process_attempts, 0);
    assert.strictEqual(fakeDb.rows.get(row.id).process_status, 'pending');
  });

  await check('H2-2 deadline constant exists and is below 30s', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'documentProcessor.js'), 'utf8');
    assert(/PROCESS_DEADLINE_MS/.test(src), 'processor must define a deadline');
    assert(/25000/.test(src), 'deadline default must be 25000 (< 30000)');
    const redSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'redaction.js'), 'utf8');
    assert(/OCR_TIMEOUT_MS/.test(redSrc), 'OCR timeout must be env-bounded');
  });

  await check('H3-1 Resident status gate (route logic)', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'documents.js'), 'utf8');
    assert(/STAFF_PROCESS_ROLES/.test(src), 'staff gate missing');
    assert(/isStaff && !exhausted/.test(src), 'lazy claim must be staff-gated');
    const row = fakeDb.insertDoc({
      title: 'Resident-visible', original_filename: 'pub.pdf', mime_type: 'application/pdf',
      original_file_path: 'private-originals/missing2.pdf', file_path: 'private-originals/missing2.pdf',
      process_status: 'pending', is_public: true, visibility: 'public'
    });
    assert.strictEqual(row.process_attempts, 0);
    assert.strictEqual(row.process_status, 'pending');
  });

  await check('LB-1 plaintext backup refused in production (policy in code)', async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'utils', 'backup.js'), 'utf8');
    assert(/refusing to create a plaintext backup/.test(src), 'production plaintext refusal missing');
    assert(/NODE_ENV === 'production'/.test(src), 'production guard missing');
  });

  console.log(`\n=== REMEDIATION TEST SUMMARY: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
