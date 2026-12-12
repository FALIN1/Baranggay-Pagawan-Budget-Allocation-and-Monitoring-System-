#!/usr/bin/env node
/**
 * Targeted automatic-redaction tests (synthetic fixtures only, no real PII).
 * Usage: node scripts/redaction-test.js [fixturesDir]
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const {
  maskPartialName, detectSensitiveData, generateRedactedCopy, verifyRedactedOutput,
  imageFractionToPageRect, normalizedDisplayRectToPdfPoints, decodePngBuffer,
  decodeJpegBuffer, encodeJpegBuffer, getPdfImagesWithPlacement,
} = require('../src/utils/redaction');
const { extractPlainTextForScan } = require('../src/utils/documentPreview');

const dir = process.argv[2] || path.join(require('os').tmpdir(), 'bpbams-fixtures');
let passed = 0, failed = 0;
function check(name, fn) {
  return Promise.resolve().then(fn)
    .then(() => { passed++; console.log(`PASS ${name}`); })
    .catch((e) => { failed++; console.error(`FAIL ${name}: ${e.message}`); });
}
function overlap(a, b) {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.h) - Math.max(a.y, b.y));
  return (ix * iy) / Math.max(1e-9, b.w * b.h);
}

(async () => {
  const truth = JSON.parse(fs.readFileSync(path.join(dir, 'truth.json'), 'utf8')).truth;
  const png = fs.readFileSync(path.join(dir, 'scanned-page.png'));

  await check('maskPartialName required style (first-3/last-3)', () => {
    // Required standard: first 3 + last 3 letters of the COMPLETE name remain visible.
    const a = maskPartialName('JEROME DELA CRUZ');
    assert(a.startsWith('JER'), `first3: ${a}`);
    assert(a.endsWith('RUZ'), `last3: ${a}`);
    assert(!a.includes('OME'), `middle hidden: ${a}`);
    const b = maskPartialName('Maria Clara Santos');
    assert(b.startsWith('Mar') && b.endsWith('tos'), `Mar...tos: ${b}`);
    const c = maskPartialName('JENNIFER SANSAN');
    assert(c.startsWith('JEN') && c.endsWith('SAN'), `JEN...SAN: ${c}`);
  });

  await check('coordinate mapping: placement + rotation helpers', () => {
    const placement = { a: 1000, b: 0, c: 0, d: 1294.1176, e: 112, f: 120 };
    const r = imageFractionToPageRect({ x: 0.5, y: 0.25, width: 0.2, height: 0.1 }, placement, 1224, 1584);
    assert(Math.abs(r.x - 612 / 1224) < 0.002, `x ${r.x}`);
    assert(Math.abs(r.width - 200 / 1224) < 0.002, `w ${r.width}`);
    const rect = normalizedDisplayRectToPdfPoints(0.1, 0.2, 0.3, 0.1, 612, 792, 0);
    assert(Math.abs(rect.x - 61.2) < 0.01 && Math.abs(rect.y - 554.4) < 0.01, JSON.stringify(rect));
  });

  let det = null;
  await check('OCR name + signature detection on scanned fixture', async () => {
    det = await detectSensitiveData(png, 'scanned-page.png');
    assert(det.boxes.length > 0, 'no boxes detected');
    for (const t of truth.names) {
      const best = Math.max(0, ...det.boxes.filter((b) => ['name', 'signatory'].includes(b.category)).map((b) => overlap(b, t)));
      assert(best > 0.35, `name ${t.text} coverage ${best.toFixed(2)}`);
    }
    for (const t of truth.signatures) {
      // Merged signatory bars intentionally cover only the signature MIDDLE (outer strokes stay visible).
      const best = Math.max(0, ...det.boxes.filter((b) => ['signature', 'signatory'].includes(b.category)).map((b) => overlap(b, t)));
      assert(best > 0.15, `signature ${t.label} middle coverage ${best.toFixed(2)}`);
    }
    const ordinary = det.boxes.some((b) => /CERTIFY|BUDGET DOCUMENT|COMMITTEE/i.test(b.textMatch || ''));
    assert(!ordinary, 'ordinary body text must not be boxed as a name');
  });

  await check('image redaction output verifies (same-format pixels, manual boxes)', async () => {
    // MANUAL REDACTION: boxes are user-placed. Simulate two hand-drawn boxes.
    const manualBoxes = [
      { page: 1, x: 0.12, y: 0.60, width: 0.30, height: 0.04, category: 'manual', mode: 'full' },
      { page: 1, x: 0.55, y: 0.85, width: 0.28, height: 0.04, category: 'manual', mode: 'full' },
    ];
    const out = await generateRedactedCopy({ buffer: png, filePath: 'scanned-page.png', boxes: manualBoxes, title: 'test' });
    assert.strictEqual(out.ext, '.png', 'PNG input must produce PNG output (format retained)');
    assert.strictEqual(out.mimeType, 'image/png');
    await verifyRedactedOutput({ boxes: manualBoxes, redactedBuffer: out.buffer, redactedExt: out.ext });
    const reDecoded = decodePngBuffer(out.buffer);
    assert(reDecoded, 'PNG output must decode');
    for (const b of manualBoxes) {
      const cx = Math.floor((b.x + b.width / 2) * reDecoded.width);
      const cy = Math.floor((b.y + b.height / 2) * reDecoded.height);
      const i = (cy * reDecoded.width + cx) * 4;
      assert(reDecoded.pixels[i] === 0 && reDecoded.pixels[i + 1] === 0 && reDecoded.pixels[i + 2] === 0, 'manual box center not black in PNG output');
    }
  });

  await check('PNG decode/burn/encode round-trip', async () => {
    const decoded = decodePngBuffer(png);
    assert(decoded, 'fixture PNG must decode');
    const { burnBoxesIntoPixels, encodePngBuffer } = require('../src/utils/redaction');
    burnBoxesIntoPixels(decoded, [{ x0: 100, y0: 100, x1: 300, y1: 200 }]);
    const re = decodePngBuffer(encodePngBuffer(decoded.pixels, decoded.width, decoded.height));
    const i = (150 * re.width + 200) * 4;
    assert(re.pixels[i] === 0 && re.pixels[i + 1] === 0 && re.pixels[i + 2] === 0, 'burned pixel not black');
  });

  await check('native PDF text redaction scrubs extractable names', async () => {
    const pdf = fs.readFileSync(path.join(dir, 'multipage.pdf'));
    const d = await detectSensitiveData(pdf, 'multipage.pdf');
    const nameBox = d.boxes.find((b) => /LUMBAO|MARIA|JEROME/i.test(b.textMatch || ''));
    assert(nameBox, `native name not detected: ${JSON.stringify(d.boxes.map((b) => b.textMatch))}`);
    const out = await generateRedactedCopy({ buffer: pdf, filePath: 'multipage.pdf', boxes: d.boxes, title: 'test' });
    await verifyRedactedOutput({ boxes: d.boxes, redactedBuffer: out.buffer, redactedExt: out.ext });
    const extracted = await extractPlainTextForScan(out.buffer, 'x.pdf');
    assert(!extracted.includes('LUMBAO REYES'), 'full native name still extractable');
  });

  await check('archive formats fail closed', async () => {
    let threw = false;
    try { await generateRedactedCopy({ buffer: Buffer.from('PK fake'), filePath: 'evil.zip', boxes: [], title: 't' }); }
    catch { threw = true; }
    assert(threw, 'zip must throw');
  });

  await check('rotated page handling stays in bounds', async () => {
    const { PDFDocument, StandardFonts, degrees } = require('pdf-lib');
    const doc = await PDFDocument.create();
    const page = doc.addPage([612, 792]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText('PAYEE: TEST PERSON', { x: 72, y: 700, size: 16, font });
    page.setRotation(degrees(90));
    const bytes = Buffer.from(await doc.save());
    const out = await generateRedactedCopy({ buffer: bytes, filePath: 'rotated.pdf', boxes: [{ page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.05, category: 'name', mode: 'partial', textMatch: 'TEST PERSON', replacement: 'TE•• PE•••N' }], title: 't' });
    assert(out.ext === '.pdf' && out.buffer.length > 0);
  });

  const lumAt = (img, fx, fy) => {
    const x = Math.floor(fx * img.width), y = Math.floor(fy * img.height);
    const i = (y * img.width + x) * 4;
    return 0.299 * img.pixels[i] + 0.587 * img.pixels[i + 1] + 0.114 * img.pixels[i + 2];
  };

  await check('JPEG decode/burn/encode round-trip destroys pixels', async () => {
    const jpgPath = path.join(dir, 'scanned-page.jpg');
    assert(fs.existsSync(jpgPath), 'scanned-page.jpg fixture missing (run jpeg fixture generator first)');
    const jpg = fs.readFileSync(jpgPath);
    const decoded = decodeJpegBuffer(jpg);
    assert(decoded && decoded.width > 0, 'JPEG must decode');
    const { burnBoxesIntoPixels } = require('../src/utils/redaction');
    burnBoxesIntoPixels(decoded, [{ x0: 100, y0: 100, x1: 300, y1: 200 }]);
    const reEnc = encodeJpegBuffer(decoded.pixels, decoded.width, decoded.height, 92);
    assert(reEnc && reEnc.length > 0, 'JPEG re-encode failed');
    const re = decodeJpegBuffer(reEnc);
    assert(lumAt(re, 200 / re.width, 150 / re.height) < 40, 'burned JPEG pixel not black after round-trip');
    await verifyRedactedOutput({ boxes: [{ page: 1, x: 100 / re.width, y: 100 / re.height, width: 200 / re.width, height: 100 / re.height, category: 'name', mode: 'full', textMatch: '' }], redactedBuffer: reEnc, redactedExt: '.jpg' });
  });

  await check('scanned JPEG PDF: extracted images are permanently black', async () => {
    const { PDFDocument } = require('pdf-lib');
    const pdf = fs.readFileSync(path.join(dir, 'scanned-jpeg.pdf'));
    const d = await detectSensitiveData(pdf, 'scanned-jpeg.pdf');
    assert(d.boxes.length > 0, 'no boxes detected in scanned JPEG PDF');
    const out = await generateRedactedCopy({ buffer: pdf, filePath: 'scanned-jpeg.pdf', boxes: d.boxes, title: 'test' });
    await verifyRedactedOutput({ boxes: d.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
    const outDoc = await PDFDocument.load(out.buffer);
    const imgs = getPdfImagesWithPlacement(outDoc);
    assert(imgs.length >= 1, 'output PDF has no embedded JPEG to inspect');
    for (const im of imgs) {
      const dec = decodeJpegBuffer(im.buffer);
      assert(dec, 'extracted output JPEG must decode');
      assert.strictEqual(dec.width, 1700);
      assert.strictEqual(dec.height, 2200);
      for (const t of truth.names) {
        assert(lumAt(dec, t.x + t.w / 2, t.y + t.h / 2) < 40, `name centre not black in extracted JPEG: ${t.text}`);
      }
      for (const t of truth.signatures) {
        assert(lumAt(dec, t.x + t.w / 2, t.y + t.h / 2) < 60, `signature centre not black in extracted JPEG: ${t.label}`);
      }
    }
    assert(!out.buffer.toString('latin1').includes(fs.readFileSync(path.join(dir, 'scanned-page.jpg')).toString('latin1').slice(0, 2000)), 'original JPEG bytes still present verbatim');
  });

  await check('multi-page scanned JPEG PDF preserves order and burns every page', async () => {
    const { PDFDocument } = require('pdf-lib');
    const pdf = fs.readFileSync(path.join(dir, 'scanned-jpeg-multi.pdf'));
    const d = await detectSensitiveData(pdf, 'scanned-jpeg-multi.pdf');
    assert(d.boxes.some((b) => b.page === 2), 'page 2 must be detected');
    const out = await generateRedactedCopy({ buffer: pdf, filePath: 'scanned-jpeg-multi.pdf', boxes: d.boxes, title: 'test' });
    await verifyRedactedOutput({ boxes: d.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
    const outDoc = await PDFDocument.load(out.buffer);
    assert.strictEqual(outDoc.getPageCount(), 2, 'page count/order must be preserved');
    const imgs = getPdfImagesWithPlacement(outDoc);
    assert(imgs.length >= 2, `expected >=2 embedded JPEGs, got ${imgs.length}`);
    for (const im of imgs) {
      const dec = decodeJpegBuffer(im.buffer);
      for (const t of truth.names) {
        assert(lumAt(dec, t.x + t.w / 2, t.y + t.h / 2) < 40, `multi name not black page ${im.pageNum}`);
      }
    }
  });

  await check('rotated scanned JPEG PDF burns without crashing', async () => {
    const pdf = fs.readFileSync(path.join(dir, 'scanned-jpeg-rotated.pdf'));
    const d = await detectSensitiveData(pdf, 'scanned-jpeg-rotated.pdf');
    const out = await generateRedactedCopy({ buffer: pdf, filePath: 'scanned-jpeg-rotated.pdf', boxes: d.boxes, title: 'test' });
    assert(out.ext === '.pdf' && out.buffer.length > 0);
    await verifyRedactedOutput({ boxes: d.boxes, redactedBuffer: out.buffer, redactedExt: '.pdf' });
  });

  // ---- One-box-per-signatory standard + designations preserved ----
  await check('one horizontal rectangle per signatory block (merged)', async () => {
    const { mergeSignatoryIntoOneBox } = require('../src/utils/redaction');
    const nameBox = { page: 1, x: 0.20, y: 0.80, width: 0.30, height: 0.025, category: 'name', mode: 'partial', textMatch: 'JENNIFER SANSAN', confidence: 0.9 };
    const sigBox = { page: 1, x: 0.24, y: 0.715, width: 0.22, height: 0.055, category: 'signature', mode: 'full', confidence: 0.82 };
    const merged = mergeSignatoryIntoOneBox(nameBox, sigBox, [
      { text: 'JENNIFER', bbox: { x0: 200, y0: 800, x1: 350, y1: 825 } },
      { text: 'SANSAN', bbox: { x0: 360, y0: 800, x1: 500, y1: 825 } },
    ], 1000, 1000);
    assert(merged, 'close name+signature must merge into one box');
    assert.strictEqual(merged.category, 'signatory');
    // Merged spans the name middle (first-3/last-3 visible) and covers signature middle.
    const keepLeft = 3 / 14; // JENNIFER SANSAN = 14 letters
    assert(merged.x <= nameBox.x + nameBox.width * keepLeft + 0.001, 'merged starts at/before name middle');
    assert(merged.x + merged.width >= nameBox.x + nameBox.width * (1 - keepLeft) - 0.001, 'merged ends at/after name middle');
    const sigCx = sigBox.x + sigBox.width / 2;
    assert(merged.x <= sigCx && sigCx <= merged.x + merged.width, 'signature centre inside merged bar');
    // Far apart must NOT merge (would damage intervening content).
    const farSig = { ...sigBox, y: 0.40 };
    assert.strictEqual(mergeSignatoryIntoOneBox(nameBox, farSig), null, 'far pair must not merge');
    // Uncertain/search-only signature evidence must never merge into a burnable bar.
    assert.strictEqual(mergeSignatoryIntoOneBox(nameBox, { ...sigBox, uncertain: true }), null, 'uncertain signature must not merge');
    assert.strictEqual(mergeSignatoryIntoOneBox(nameBox, { ...sigBox, searchOnly: true }), null, 'search band must not merge');
  });

  await check('detected signatory blocks: single merged box, designations readable', async () => {
    assert(det && det.boxes.length > 0, 'detection missing');
    const signatory = det.boxes.filter((b) => b.category === 'signatory');
    const sigOnly = det.boxes.filter((b) => b.category === 'signature');
    // When ink was found, name+signature collapse into merged signatory boxes;
    // no name box should coexist overlapping a merged box on the same block.
    for (const m of signatory) {
      const overlapName = det.boxes.filter((b) => b.category === 'name' && overlap(b, m) > 0.3);
      assert.strictEqual(overlapName.length, 0, 'standalone name box overlaps merged signatory (duplicate)');
    }
    // Designations / ordinary content must never be redaction targets.
    const bad = det.boxes.filter((b) => /barangay|secretary|treasurer|captain|punong/i.test(b.textMatch || ''));
    assert.strictEqual(bad.length, 0, `designation boxed: ${JSON.stringify(bad.map((b) => b.textMatch))}`);
    console.log(`INFO boxes=${det.boxes.length} signatory=${signatory.length} signatureOnly=${sigOnly.length} cats=${[...new Set(det.boxes.map((b) => b.category))].join(',')}`);
  });

  await check('duplicate/overlapping boxes are deduplicated', async () => {
    const { dedupeBoxes } = require('../src/utils/redaction');
    const dup = [
      { page: 1, x: 0.1, y: 0.1, width: 0.2, height: 0.03, category: 'name', confidence: 0.9 },
      { page: 1, x: 0.12, y: 0.11, width: 0.18, height: 0.03, category: 'name', confidence: 0.7 },
      { page: 1, x: 0.6, y: 0.5, width: 0.2, height: 0.03, category: 'name', confidence: 0.8 },
    ];
    const out = dedupeBoxes(dup);
    assert.strictEqual(out.length, 2, `expected 2 after dedupe, got ${out.length}`);
  });

  console.log(`\n=== REDACTION TEST SUMMARY: ${passed} passed, ${failed} failed ===`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
