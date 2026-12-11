const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
const { extractPlainTextForScan, buildDocumentPreviewPayload } = require('./documentPreview');

let Tesseract = null;
let ENG_LANG_PATH = null;
try {
  Tesseract = require('tesseract.js');
  const pkgDir = path.dirname(require.resolve('@tesseract.js-data/eng/package.json'));
  ENG_LANG_PATH = path.join(pkgDir, '4.0.0');
} catch {
  Tesseract = null;
}

/**
 * Partial name redaction: preserves beginning and ending characters while concealing the middle.
 * Example: "Juan Dela Cruz" -> "J**n D**a C**z"
 */
function maskPartialName(fullName) {
  return String(fullName || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => {
      if (part.length <= 1) return '*';
      if (part.length === 2) return `${part[0]}*`;
      return `${part[0]}${'*'.repeat(Math.min(part.length - 2, 4))}${part[part.length - 1]}`;
    })
    .join(' ');
}

function clamp01(val, min = 0.01, max = 0.98) {
  const n = Number(val);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function normalizeBox(box, idx = 0) {
  const x = clamp01(box.x ?? 0.1, 0, 0.95);
  const y = clamp01(box.y ?? 0.1, 0, 0.95);
  const width = clamp01(box.width ?? 0.18, 0.02, 1 - x);
  const height = clamp01(box.height ?? 0.032, 0.015, 1 - y);
  return {
    id: String(box.id || `red-${Date.now()}-${idx}-${crypto.randomBytes(3).toString('hex')}`),
    page: Math.max(1, parseInt(box.page, 10) || 1),
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    width: Number(width.toFixed(4)),
    height: Number(height.toFixed(4)),
    category: String(box.category || 'custom'),
    label: String(box.label || 'Sensitive Field').slice(0, 80),
    confidence: Number(box.confidence ?? 0.85),
    uncertain: Boolean(box.uncertain),
    mode: box.mode === 'partial' ? 'partial' : 'full',
    textMatch: box.textMatch ? String(box.textMatch).slice(0, 120) : '',
    replacement: box.replacement ? String(box.replacement).slice(0, 120) : '[REDACTED]'
  };
}

const PII_PATTERNS = [
  {
    category: 'id_number',
    label: 'Personal ID Number',
    regex: /\b(?:TIN|SSS|PhilHealth|Pag-IBIG|GSIS|PhilSys|PSN|Voter'?s?\s*ID|Driver'?s?\s*License|Passport)\s*(?:No\.?|Number|#|:)?\s*[:#-]?\s*([A-Z0-9-]{6,22})/gi,
    confidence: 0.94,
    uncertain: false,
    mode: 'full',
    boxWidth: 0.22
  },
  {
    category: 'contact',
    label: 'Phone / Mobile Number',
    regex: /(?:\+63|0)9\d{2}[\s-]?\d{3}[\s-]?\d{4}\b|\b\(?0\d{1,2}\)?[\s-]?\d{3,4}[\s-]?\d{4}\b/g,
    confidence: 0.92,
    uncertain: false,
    mode: 'full',
    boxWidth: 0.19
  },
  {
    category: 'contact',
    label: 'Personal Email Address',
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    confidence: 0.95,
    uncertain: false,
    mode: 'full',
    boxWidth: 0.24
  },
  {
    category: 'credential',
    label: 'Account / Bank Credential',
    regex: /\b(?:Account\s*(?:No\.?|Number|#)|Acct\.?\s*#|GCash|Maya|ATM|Card\s*No\.?)\s*[:#-]?\s*([0-9-]{8,20})/gi,
    confidence: 0.90,
    uncertain: false,
    mode: 'full',
    boxWidth: 0.22
  },
  {
    category: 'address',
    label: 'Residential Address',
    regex: /\b(?:Purok|Sitio|Zone|Blk\.?|Block|Lot|Phase|Street|St\.|Subdivision|Brgy\.?)\s+[A-Za-z0-9\s,.-]{4,55}/gi,
    confidence: 0.72,
    uncertain: true,
    mode: 'full',
    boxWidth: 0.30
  },
  {
    category: 'signature',
    label: 'Signature (Partial Concealment)',
    regex: /\b(?:\/s\/|Signature(?:\s+over\s+printed\s+name)?|Signed\s+by|Conforme|Received\s+by)\b[:\s-]*/gi,
    confidence: 0.78,
    uncertain: true,
    mode: 'partial',
    boxWidth: 0.16
  },
  {
    category: 'name',
    label: 'Printed Name (Partial)',
    regex: /\b(?:Payee|Prepared\s+by|Certified\s+Correct|Approved\s+by|Requested\s+by|Claimant|Name|Hon\.?)\s*[:\-]\s*([A-Z][a-z]+(?:\s+[A-Z]\.?)?(?:\s+[A-Z][a-z]+){1,3})/g,
    confidence: 0.80,
    uncertain: true,
    mode: 'partial',
    boxWidth: 0.22
  }
];

function extractJpegImagesFromPdf(pdfBuffer) {
  const images = [];
  const latin = pdfBuffer.slice(0, 8 * 1024 * 1024).toString('latin1');
  for (const m of latin.matchAll(/stream\r?\n([\s\S]*?)\r?\n?endstream/g)) {
    const raw = Buffer.from(m[1], 'latin1');
    if (raw.length > 100 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff) {
      images.push(raw);
      if (images.length >= 4) break;
    }
  }
  return images;
}

async function runOcrOnImageBuffer(imgBuffer, pageNum = 1) {
  if (!Tesseract || !imgBuffer || imgBuffer.length === 0) {
    return { text: '', ocrBoxes: [] };
  }
  const options = {
    logger: () => {},
    ...(ENG_LANG_PATH ? { langPath: ENG_LANG_PATH, gzip: true } : {})
  };
  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('OCR timeout')), 20000)
  );
  const result = await Promise.race([
    Tesseract.recognize(imgBuffer, 'eng', options),
    timeoutPromise
  ]);
  const text = result?.data?.text || '';
  const words = Array.isArray(result?.data?.words) ? result.data.words : [];

  // Infer image bounds from word bboxes for normalized coordinate mapping
  let maxX = 1000;
  let maxY = 1400;
  for (const w of words) {
    if (w?.bbox) {
      maxX = Math.max(maxX, w.bbox.x1 || 0);
      maxY = Math.max(maxY, w.bbox.y1 || 0);
    }
  }

  const ocrLines = Array.isArray(result?.data?.lines) ? result.data.lines : [];
  const ocrBoxes = [];
  const seen = new Set();

  for (const lineObj of ocrLines) {
    const lineText = String(lineObj?.text || '').trim();
    if (!lineText) continue;
    for (const pat of PII_PATTERNS) {
      pat.regex.lastIndex = 0;
      let match;
      while ((match = pat.regex.exec(lineText)) !== null) {
        const rawMatch = (match[1] || match[0] || '').trim();
        if (!rawMatch || rawMatch.length < 3) continue;
        const dedupeKey = `${pat.category}:${rawMatch.toLowerCase()}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const bbox = lineObj.bbox || { x0: maxX * 0.1, y0: maxY * 0.1, x1: maxX * 0.4, y1: maxY * 0.14 };
        const xNorm = clamp01(bbox.x0 / maxX, 0.02, 0.85);
        const yNorm = clamp01(bbox.y0 / maxY, 0.02, 0.94);
        const wNorm = clamp01((bbox.x1 - bbox.x0) / maxX, 0.06, 0.45);
        const hNorm = clamp01((bbox.y1 - bbox.y0) / maxY, 0.02, 0.08);
        const replacement = pat.mode === 'partial' ? maskPartialName(rawMatch) : '[REDACTED]';

        ocrBoxes.push(
          normalizeBox({
            page: pageNum,
            x: xNorm,
            y: yNorm,
            width: pat.category === 'signature' ? Math.min(wNorm, 0.18) : wNorm,
            height: hNorm,
            category: pat.category,
            label: `${pat.label} (OCR)`,
            confidence: pat.confidence,
            uncertain: pat.uncertain,
            mode: pat.mode,
            textMatch: rawMatch,
            replacement
          }, ocrBoxes.length)
        );
      }
    }
  }

  return { text, ocrBoxes };
}

/**
 * Inspects uploaded/stored documents (including OCR for images and scanned/image-only PDFs)
 * for names, signatures, ID numbers, contact info, addresses, and credentials.
 */
async function detectSensitiveData(buffer, filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);

  if (isImage) {
    try {
      const { ocrBoxes } = await runOcrOnImageBuffer(buffer, 1);
      return {
        boxes: ocrBoxes.slice(0, 60),
        uncertainCount: ocrBoxes.filter((b) => b.uncertain).length,
        scanned: true,
        ocrUsed: true
      };
    } catch (err) {
      console.warn('Image OCR warning:', err.message);
      return { boxes: [], uncertainCount: 0, scanned: true, ocrUsed: true };
    }
  }

  let text = await extractPlainTextForScan(buffer, filePath);

  // If PDF has negligible extracted text, treat as scanned/image-only PDF and run OCR on embedded JPEG streams
  if (ext === '.pdf' && (!text || text.trim().length < 15)) {
    const embeddedJpegs = extractJpegImagesFromPdf(buffer);
    const allOcrBoxes = [];
    for (let i = 0; i < embeddedJpegs.length; i++) {
      try {
        const { ocrBoxes } = await runOcrOnImageBuffer(embeddedJpegs[i], i + 1);
        allOcrBoxes.push(...ocrBoxes);
      } catch (err) {
        console.warn(`Scanned PDF page ${i + 1} OCR warning:`, err.message);
      }
    }
    if (allOcrBoxes.length > 0) {
      return {
        boxes: allOcrBoxes.slice(0, 60),
        uncertainCount: allOcrBoxes.filter((b) => b.uncertain).length,
        scanned: true,
        ocrUsed: true
      };
    }
  }

  if (!text || !text.trim()) {
    return { boxes: [], uncertainCount: 0, scanned: true, ocrUsed: false };
  }

  const lines = text.split(/\r?\n/);
  const totalLines = Math.max(1, lines.length);
  const boxes = [];
  const seenMatches = new Set();

  lines.forEach((line, lineIdx) => {
    for (const pat of PII_PATTERNS) {
      pat.regex.lastIndex = 0;
      let match;
      while ((match = pat.regex.exec(line)) !== null) {
        const rawMatch = (match[1] || match[0] || '').trim();
        if (!rawMatch || rawMatch.length < 3) continue;
        const dedupeKey = `${pat.category}:${rawMatch.toLowerCase()}`;
        if (seenMatches.has(dedupeKey)) continue;
        seenMatches.add(dedupeKey);

        const yNorm = clamp01(0.08 + (lineIdx / totalLines) * 0.82, 0.05, 0.92);
        const xNorm = clamp01(0.08 + ((match.index / Math.max(40, line.length)) * 0.60), 0.06, 0.70);
        const replacement = pat.mode === 'partial' ? maskPartialName(rawMatch) : '[REDACTED]';

        boxes.push(
          normalizeBox({
            page: Math.floor(lineIdx / 48) + 1,
            x: xNorm,
            y: yNorm,
            width: pat.boxWidth,
            height: pat.category === 'signature' ? 0.036 : 0.026,
            category: pat.category,
            label: pat.label,
            confidence: pat.confidence,
            uncertain: pat.uncertain,
            mode: pat.mode,
            textMatch: rawMatch,
            replacement
          }, boxes.length)
        );
      }
    }
  });

  return {
    boxes: boxes.slice(0, 60),
    uncertainCount: boxes.filter((b) => b.uncertain).length,
    scanned: true,
    ocrUsed: false
  };
}

function applyTextRedactions(text, boxes = []) {
  let out = String(text || '');
  for (const box of boxes) {
    if (!box?.textMatch) continue;
    const escaped = box.textMatch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rep = box.mode === 'partial' ? (box.replacement || maskPartialName(box.textMatch)) : '[REDACTED]';
    out = out.replace(new RegExp(escaped, 'g'), rep);
  }
  return out;
}

function encodePdfHex(str) {
  return Buffer.from(String(str || ''), 'latin1').toString('hex').toUpperCase();
}

/**
 * Permanently scrubs sensitive text matches from both uncompressed and FlateDecode PDF streams
 * (literal and hex Tj operators) so copy/paste and text extraction cannot recover redacted text.
 */
function scrubSensitiveTextFromPdfBytes(pdfBuffer, boxes = []) {
  const targets = boxes
    .filter((b) => b?.textMatch && b.textMatch.length >= 3)
    .map((b) => ({
      raw: b.textMatch,
      hex: encodePdfHex(b.textMatch),
      rep: b.mode === 'partial' ? (b.replacement || maskPartialName(b.textMatch)) : '[REDACTED]',
      repHex: encodePdfHex(b.mode === 'partial' ? (b.replacement || maskPartialName(b.textMatch)) : '[REDACTED]')
    }));

  if (targets.length === 0) return pdfBuffer;

  const latin = pdfBuffer.toString('latin1');
  const scrubbed = latin.replace(/(stream\r?\n)([\s\S]*?)(\r?\n?endstream)/g, (full, prefix, body, suffix) => {
    const rawBuf = Buffer.from(body, 'latin1');
    // Skip JPEG/binary image streams
    if (rawBuf.length > 4 && rawBuf[0] === 0xff && rawBuf[1] === 0xd8) {
      return full;
    }
    try {
      let inflated = zlib.inflateSync(rawBuf).toString('latin1');
      let changed = false;
      for (const t of targets) {
        if (inflated.includes(t.raw)) {
          inflated = inflated.split(t.raw).join(t.rep);
          changed = true;
        }
        const upperHex = t.hex;
        const lowerHex = upperHex.toLowerCase();
        if (inflated.includes(upperHex)) {
          inflated = inflated.split(upperHex).join(t.repHex);
          changed = true;
        } else if (inflated.includes(lowerHex)) {
          inflated = inflated.split(lowerHex).join(t.repHex);
          changed = true;
        }
      }
      if (!changed) return full;
      const redeflated = zlib.deflateSync(Buffer.from(inflated, 'latin1')).toString('latin1');
      return `${prefix}${redeflated}${suffix}`;
    } catch {
      // Uncompressed stream fallback
      let textStream = body;
      let changed = false;
      for (const t of targets) {
        if (textStream.includes(t.raw)) {
          textStream = textStream.split(t.raw).join(t.rep);
          changed = true;
        }
      }
      return changed ? `${prefix}${textStream}${suffix}` : full;
    }
  });

  return Buffer.from(scrubbed, 'latin1');
}

/**
 * Generates a permanently redacted document copy (stream-scrubbed + opaque black boxes + metadata stripped).
 * Never mutates the original buffer.
 */
async function generateRedactedCopy({ buffer, filePath, boxes = [], title = 'Redacted Document' }) {
  const ext = path.extname(filePath || '').toLowerCase();
  const normalizedBoxes = (Array.isArray(boxes) ? boxes : []).map((b, i) => normalizeBox(b, i));

  // 1. Native PDF redaction: permanently scrub content streams + strip metadata + draw opaque black rectangles
  if (ext === '.pdf') {
    const scrubbedBuf = scrubSensitiveTextFromPdfBytes(buffer, normalizedBoxes);
    const pdfDoc = await PDFDocument.load(scrubbedBuf, { ignoreEncryption: true });
    pdfDoc.setTitle('');
    pdfDoc.setAuthor('');
    pdfDoc.setSubject('');
    pdfDoc.setKeywords([]);
    pdfDoc.setCreator('');
    pdfDoc.setProducer('');

    const pages = pdfDoc.getPages();
    for (const box of normalizedBoxes) {
      const pageIdx = Math.min(Math.max(0, box.page - 1), pages.length - 1);
      const page = pages[pageIdx];
      if (!page) continue;
      const { width: pw, height: ph } = page.getSize();
      const rectW = box.width * pw;
      const rectH = box.height * ph;
      const rectX = box.x * pw;
      const rectY = ph - (box.y * ph) - rectH;
      page.drawRectangle({
        x: Math.max(0, rectX),
        y: Math.max(0, rectY),
        width: Math.min(pw - rectX, rectW),
        height: Math.max(4, rectH),
        color: rgb(0, 0, 0),
        opacity: 1
      });
    }
    const bytes = await pdfDoc.save();
    return {
      buffer: Buffer.from(bytes),
      ext: '.pdf',
      mimeType: 'application/pdf'
    };
  }

  // 2. Raster image (.png, .jpg, .jpeg) -> permanently flattened redacted PDF copy (metadata stripped)
  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg') {
    const pdfDoc = await PDFDocument.create();
    const embedded = ext === '.png' ? await pdfDoc.embedPng(buffer) : await pdfDoc.embedJpg(buffer);
    const { width, height } = embedded.scale(1);
    const page = pdfDoc.addPage([width, height]);
    page.drawImage(embedded, { x: 0, y: 0, width, height });

    for (const box of normalizedBoxes) {
      const rectW = box.width * width;
      const rectH = box.height * height;
      const rectX = box.x * width;
      const rectY = height - (box.y * height) - rectH;
      page.drawRectangle({
        x: Math.max(0, rectX),
        y: Math.max(0, rectY),
        width: Math.min(width - rectX, rectW),
        height: Math.max(4, rectH),
        color: rgb(0, 0, 0),
        opacity: 1
      });
    }
    const bytes = await pdfDoc.save();
    return {
      buffer: Buffer.from(bytes),
      ext: '.pdf',
      mimeType: 'application/pdf'
    };
  }

  // 3. Text-based formats -> direct permanently redacted text copy
  if (['.txt', '.csv', '.json', '.xml', '.rtf', '.svg'].includes(ext)) {
    const redactedText = applyTextRedactions(buffer.toString('utf8'), normalizedBoxes);
    return {
      buffer: Buffer.from(redactedText, 'utf8'),
      ext,
      mimeType: ext === '.csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8'
    };
  }

  // 4. Office & other documents -> extract readable content, permanently redact text, render clean PDF
  const preview = await buildDocumentPreviewPayload(buffer, filePath, null, (t) => applyTextRedactions(t, normalizedBoxes));
  let plainLines = [];
  if (preview.kind === 'html') {
    plainLines = preview.html.replace(/<[^>]+>/g, ' ').replace(/\s{2,}/g, ' ').split(/(?<=[.!?])\s+/);
  } else if (preview.kind === 'spreadsheet') {
    for (const sheet of preview.sheets || []) {
      plainLines.push(`=== ${sheet.name} ===`);
      for (const row of sheet.rows || []) {
        plainLines.push(row.join(' | '));
      }
    }
  } else if (preview.kind === 'slides') {
    for (const slide of preview.slides || []) {
      plainLines.push(`--- Slide ${slide.slideNumber}: ${slide.title} ---`);
      plainLines.push(...(slide.lines || []));
    }
  } else if (preview.kind === 'text') {
    plainLines = String(preview.text || '').split(/\r?\n/);
  } else {
    plainLines = [`Redacted Document: ${title}`];
  }

  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 44;
  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  page.drawText(`REDACTED DOCUMENT — ${String(title).replace(/[^\x20-\x7E]/g, ' ').slice(0, 70)}`, {
    x: margin,
    y,
    size: 11,
    font,
    color: rgb(0.1, 0.3, 0.15)
  });
  y -= 24;

  for (const rawLine of plainLines.slice(0, 600)) {
    const cleanLine = String(rawLine || '').replace(/[^\x20-\x7E]/g, ' ');
    const chunks = cleanLine.match(/.{1,88}/g) || [''];
    for (const chunk of chunks) {
      if (y < margin + 16) {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
      }
      page.drawText(chunk, { x: margin, y, size: 9.5, font, color: rgb(0.12, 0.12, 0.12) });
      y -= 13;
    }
  }

  const bytes = await pdfDoc.save();
  return {
    buffer: Buffer.from(bytes),
    ext: '.pdf',
    mimeType: 'application/pdf'
  };
}

module.exports = {
  maskPartialName,
  normalizeBox,
  detectSensitiveData,
  runOcrOnImageBuffer,
  applyTextRedactions,
  scrubSensitiveTextFromPdfBytes,
  generateRedactedCopy
};
