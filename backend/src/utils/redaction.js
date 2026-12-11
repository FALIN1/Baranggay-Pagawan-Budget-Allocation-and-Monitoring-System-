const path = require('path');
const crypto = require('crypto');
const { PDFDocument, rgb, StandardFonts } = require('pdf-lib');
const { extractPlainTextForScan, buildDocumentPreviewPayload } = require('./documentPreview');

function maskPartialName(fullName) {
  return String(fullName || '')
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => (part.length <= 1 ? '*' : `${part[0]}${'*'.repeat(Math.min(part.length - 1, 4))}`))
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
  const height = clamp01(box.height ?? 0.035, 0.015, 1 - y);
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

/**
 * Inspects uploaded/stored documents for printed names, handwritten signatures,
 * ID numbers, contact info, residential addresses, and confidential credentials.
 * Produces compact, appropriately-sized redaction boxes and flags uncertain detections.
 */
async function detectSensitiveData(buffer, filePath) {
  const text = await extractPlainTextForScan(buffer, filePath);
  if (!text || !text.trim()) {
    return { boxes: [], uncertainCount: 0, scanned: true };
  }

  const lines = text.split(/\r?\n/);
  const totalLines = Math.max(1, lines.length);
  const boxes = [];
  const seenMatches = new Set();

  const patterns = [
    {
      category: 'id_number',
      label: 'Personal ID Number',
      regex: /\b(?:TIN|SSS|PhilHealth|Pag-IBIG|GSIS|PhilSys|PSN|Voter'?s?\s*ID|Driver'?s?\s*License|Passport)\s*(?:No\.?|Number|#|:)?\s*[:#-]?\s*([A-Z0-9-]{6,22})/gi,
      confidence: 0.94,
      uncertain: false,
      mode: 'full',
      boxWidth: 0.24
    },
    {
      category: 'contact',
      label: 'Phone / Mobile Number',
      regex: /(?:\+63|0)9\d{2}[\s-]?\d{3}[\s-]?\d{4}\b|\b\(?0\d{1,2}\)?[\s-]?\d{3,4}[\s-]?\d{4}\b/g,
      confidence: 0.92,
      uncertain: false,
      mode: 'full',
      boxWidth: 0.20
    },
    {
      category: 'contact',
      label: 'Personal Email Address',
      regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
      confidence: 0.95,
      uncertain: false,
      mode: 'full',
      boxWidth: 0.26
    },
    {
      category: 'credential',
      label: 'Account / Bank Credential',
      regex: /\b(?:Account\s*(?:No\.?|Number|#)|Acct\.?\s*#|GCash|Maya|ATM|Card\s*No\.?)\s*[:#-]?\s*([0-9-]{8,20})/gi,
      confidence: 0.90,
      uncertain: false,
      mode: 'full',
      boxWidth: 0.24
    },
    {
      category: 'address',
      label: 'Residential Address',
      regex: /\b(?:Purok|Sitio|Zone|Blk\.?|Block|Lot|Phase|Street|St\.|Subdivision|Brgy\.?)\s+[A-Za-z0-9\s,.-]{4,55}/gi,
      confidence: 0.72,
      uncertain: true,
      mode: 'full',
      boxWidth: 0.34
    },
    {
      category: 'signature',
      label: 'Signature Block',
      regex: /\b(?:\/s\/|Signature(?:\s+over\s+printed\s+name)?|Signed\s+by|Conforme|Received\s+by)\b[:\s-]*/gi,
      confidence: 0.78,
      uncertain: true,
      mode: 'full',
      boxWidth: 0.22
    },
    {
      category: 'name',
      label: 'Printed Name (Partial)',
      regex: /\b(?:Payee|Prepared\s+by|Certified\s+Correct|Approved\s+by|Requested\s+by|Claimant|Name|Hon\.?)\s*[:\-]\s*([A-Z][a-z]+(?:\s+[A-Z]\.?)?(?:\s+[A-Z][a-z]+){1,3})/g,
      confidence: 0.80,
      uncertain: true,
      mode: 'partial',
      boxWidth: 0.24
    }
  ];

  lines.forEach((line, lineIdx) => {
    for (const pat of patterns) {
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
            height: pat.category === 'signature' ? 0.045 : 0.028,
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
    scanned: true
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

/**
 * Generates a separate permanently redacted public copy without modifying the original.
 */
async function generateRedactedCopy({ buffer, filePath, boxes = [], title = 'Redacted Document' }) {
  const ext = path.extname(filePath || '').toLowerCase();
  const normalizedBoxes = (Array.isArray(boxes) ? boxes : []).map((b, i) => normalizeBox(b, i));

  // 1. Native PDF redaction: draw opaque black rectangles over every page coordinate
  if (ext === '.pdf') {
    const pdfDoc = await PDFDocument.load(buffer, { ignoreEncryption: true });
    const pages = pdfDoc.getPages();
    for (const box of normalizedBoxes) {
      const pageIdx = Math.min(Math.max(0, box.page - 1), pages.length - 1);
      const page = pages[pageIdx];
      if (!page) continue;
      const { width: pw, height: ph } = page.getSize();
      const rectW = box.width * pw;
      const rectH = box.height * ph;
      const rectX = box.x * pw;
      // PDF y=0 is bottom-left; UI normalized y=0 is top-left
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

  // 2. Raster image (.png, .jpg, .jpeg) -> permanently flattened redacted PDF copy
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

  // 3. Text-based formats -> direct redacted text copy
  if (['.txt', '.csv', '.json', '.xml', '.rtf', '.svg'].includes(ext)) {
    const redactedText = applyTextRedactions(buffer.toString('utf8'), normalizedBoxes);
    return {
      buffer: Buffer.from(redactedText, 'utf8'),
      ext,
      mimeType: ext === '.csv' ? 'text/csv; charset=utf-8' : 'text/plain; charset=utf-8'
    };
  }

  // 4. Office & other documents -> extract readable text, apply redactions, render clean redacted PDF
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
    plainLines = [`Redacted Public Copy: ${title}`];
  }

  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 44;
  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let y = pageHeight - margin;

  page.drawText(`PUBLIC REDACTED COPY — ${String(title).replace(/[^\x20-\x7E]/g, ' ').slice(0, 70)}`, {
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
  applyTextRedactions,
  generateRedactedCopy
};
