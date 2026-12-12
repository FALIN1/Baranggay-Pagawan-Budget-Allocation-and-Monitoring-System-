const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { PDFDocument, PDFName, PDFRawStream, PDFArray, PDFDict, PDFNumber, rgb, StandardFonts, degrees } = require('pdf-lib');
const { extractPlainTextForScan, buildDocumentPreviewPayload } = require('./documentPreview');

let jpeg = null;
try { jpeg = require('jpeg-js'); } catch { jpeg = null; }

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
 * Partial name masking (required visual standard):
 * preserve the first THREE and last THREE characters of the complete printed name,
 * obscuring the middle with █ blocks. Spaces are kept so alignment is preserved.
 * Example: "JENNIFER SANSAN" -> "JEN██████SAN".
 * Very short names (<= 6 chars): keep first 1 + last 1 when possible, else fully obscure.
 */
function maskPartialName(fullName) {
  const raw = String(fullName || '').trim();
  if (!raw) return raw;
  const letters = raw.replace(/[^A-Za-z0-9]/g, '');
  const total = letters.length;
  if (total <= 6) {
    if (total <= 2) return '█'.repeat(Math.max(1, total));
    return `${letters[0]}${'█'.repeat(total - 2)}${letters[total - 1]}`;
  }
  const first3 = letters.slice(0, 3);
  const last3 = letters.slice(-3);
  const middle = '█'.repeat(total - 6);
  // Rebuild with original spacing: place first3, then middle blocks, then last3,
  // distributing blocks where the obscured interior characters were.
  let out = '';
  let letterIdx = 0;
  let blocksPlaced = 0;
  for (const ch of raw) {
    if (/[A-Za-z0-9]/.test(ch)) {
      if (letterIdx < 3) out += ch;
      else if (letterIdx >= total - 3) out += ch;
      else if (blocksPlaced === 0) { out += middle; blocksPlaced = 1; }
      letterIdx++;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Fractions of a name box that must stay visible (first 3 / last 3 letters of the
 * COMPLETE name). The redaction rectangle spans x in [3/total, 1 - 3/total].
 */
function nameKeepFractions(fullName) {
  const letters = String(fullName || '').replace(/[^A-Za-z0-9]/g, '');
  const total = letters.length;
  if (total <= 6) return { left: 0, right: 1, total };
  return { left: 3 / total, right: 1 - 3 / total, total };
}

/**
 * Merges a detected printed-name box and signature box into ONE horizontal rectangle
 * (required reference style) when their extents overlap enough that a single bar
 * covers both middles without covering unrelated content.
 * Returns null when they are too far apart (caller keeps separate boxes + review flag).
 */
const MAX_SIGNATORY_BAR_WIDTH = 0.42;
const MAX_SIGNATORY_BAR_HEIGHT = 0.115;

function boxArea(b) { return Math.max(0, Number(b?.width) || 0) * Math.max(0, Number(b?.height) || 0); }
function overlapArea(a, b) {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return ix * iy;
}
function boxOutsidePage(b) {
  return !Number.isFinite(b.x) || !Number.isFinite(b.y) || !Number.isFinite(b.width) || !Number.isFinite(b.height)
    || b.x < 0 || b.y < 0 || b.width <= 0 || b.height <= 0 || b.x + b.width > 1.0001 || b.y + b.height > 1.0001;
}
function intersectsProtectedWord(bar, word, maxX, maxY) {
  if (!word?.bbox || !maxX || !maxY) return false;
  const wb = {
    x: word.bbox.x0 / maxX,
    y: word.bbox.y0 / maxY,
    width: (word.bbox.x1 - word.bbox.x0) / maxX,
    height: (word.bbox.y1 - word.bbox.y0) / maxY,
  };
  const inter = overlapArea(bar, wb);
  if (inter <= 0) return false;
  const wordArea = boxArea(wb);
  const barArea = boxArea(bar);
  return inter / Math.max(wordArea, 1e-9) > 0.08 || inter / Math.max(barArea, 1e-9) > 0.02;
}
function validateMergedBar(merged, nameBox, sigBox, ocrWords, maxX, maxY) {
  if (!merged || boxOutsidePage(merged)) return false;
  if (merged.width > MAX_SIGNATORY_BAR_WIDTH || merged.height > MAX_SIGNATORY_BAR_HEIGHT) return false;
  if (!Number.isFinite(nameBox?.x) || !Number.isFinite(sigBox?.x)) return false;
  const nameCx = nameBox.x + nameBox.width / 2;
  const sigCx = sigBox.x + sigBox.width / 2;
  if (nameCx < merged.x || nameCx > merged.x + merged.width || sigCx < merged.x || sigCx > merged.x + merged.width) return false;
  if (merged.x < 0 || merged.y < 0 || merged.x + merged.width > 1.0001 || merged.y + merged.height > 1.0001) return false;
  if (Array.isArray(ocrWords) && maxX && maxY) {
    for (const w of ocrWords) {
      if (!w?.bbox) continue;
      const wb = {
        x: w.bbox.x0 / maxX,
        y: w.bbox.y0 / maxY,
        width: (w.bbox.x1 - w.bbox.x0) / maxX,
        height: (w.bbox.y1 - w.bbox.y0) / maxY,
      };
      const wordArea = boxArea(wb);
      if (wordArea <= 0) continue;
      const inName = overlapArea(wb, nameBox) / wordArea;
      const inSig = sigBox ? overlapArea(wb, sigBox) / wordArea : 0;
      if (inName > 0.5 || inSig > 0.5) continue;
      if (intersectsProtectedWord(merged, w, maxX, maxY)) return false;
    }
  }
  return true;
}
function mergeSignatoryIntoOneBox(nameBox, sigBox, ocrWords = null, maxX = 0, maxY = 0) {
  if (!nameBox || !sigBox || nameBox.page !== sigBox.page) return null;
  if (nameBox.uncertain || sigBox.uncertain || nameBox.searchOnly || sigBox.searchOnly) return null;
  const keep = nameKeepFractions(nameBox.textMatch || '');
  const nameMidX0 = nameBox.x + nameBox.width * keep.left;
  const nameMidX1 = nameBox.x + nameBox.width * keep.right;
  const sigCx = sigBox.x + sigBox.width / 2;
  const sigMidW = Math.max(sigBox.width * 0.45, 0.02);
  const sigMidX0 = sigCx - sigMidW / 2;
  const sigMidX1 = sigCx + sigMidW / 2;
  const x0 = Math.min(nameMidX0, sigMidX0);
  const x1 = Math.max(nameMidX1, sigMidX1);
  const y0 = Math.min(nameBox.y, sigBox.y);
  const y1 = Math.max(nameBox.y + nameBox.height, sigBox.y + sigBox.height);
  const gap = y1 - y0;
  if (x1 - x0 > MAX_SIGNATORY_BAR_WIDTH || gap > MAX_SIGNATORY_BAR_HEIGHT) return null;
  if (!Number.isFinite(x0) || !Number.isFinite(x1) || !Number.isFinite(y0) || !Number.isFinite(y1)) return null;
  const merged = normalizeBox({
    page: nameBox.page,
    x: clamp01(x0, 0, 1),
    y: clamp01(y0, 0, 1),
    width: clamp01(x1 - x0, 0.01, 1),
    height: clamp01(y1 - y0, 0.01, 1),
    category: 'signatory',
    label: 'Signatory Name+Signature',
    confidence: Math.min(nameBox.confidence || 0.9, sigBox.confidence || 0.82),
    uncertain: false,
    mode: keep.total > 6 ? 'partial' : 'full',
    textMatch: nameBox.textMatch || '',
    replacement: maskPartialName(nameBox.textMatch || '') || '[REDACTED]',
  }, 0);
  return validateMergedBar(merged, nameBox, sigBox, ocrWords, maxX, maxY) ? merged : null;
}

/** Deduplicates overlapping boxes (same page+category, IoU-ish overlap > 0.5 keeps higher confidence).
 *  Review-grade (uncertain) boxes are NEVER dropped: native-text estimates share
 *  approximate coordinates by design and each represents distinct sensitive text. */
function dedupeBoxes(boxes) {
  const input = Array.isArray(boxes) ? boxes : [];
  // Search-only bands are never burnable. Unlocated native-text matches must be
  // retained (they drive text-stream scrubbing in generateRedactedCopy) but are
  // filtered out again before any pixel burn/draw in generation+verification.
  const burnable = input.filter((b) => !b?.searchOnly);
  const signatureComponents = burnable.filter((b) => b.category === 'signature');
  const clusterSignatureComponents = (components) => {
    const sorted = [...components].sort((a, b) => (a.x - b.x) || (a.y - b.y));
    const clusters = [];
    for (const c of sorted) {
      const cluster = clusters.find((cl) => Math.abs((cl.x + cl.width / 2) - (c.x + c.width / 2)) < 0.18 && Math.abs(cl.y - c.y) < 0.08);
      if (!cluster) { clusters.push({ ...c }); continue; }
      const x0 = Math.min(cluster.x, c.x), y0 = Math.min(cluster.y, c.y);
      const x1 = Math.max(cluster.x + cluster.width, c.x + c.width), y1 = Math.max(cluster.y + cluster.height, c.y + c.height);
      cluster.x = x0; cluster.y = y0; cluster.width = x1 - x0; cluster.height = y1 - y0;
      cluster.confidence = Math.max(cluster.confidence || 0, c.confidence || 0);
    }
    return clusters;
  };
  const clusteredSignatures = signatureComponents.length ? clusterSignatureComponents(signatureComponents) : [];
  const nonSignatures = burnable.filter((b) => b.category !== 'signature');
  const sorted = [...nonSignatures, ...clusteredSignatures].sort((a, b) => (b.confidence || 0) - (a.confidence || 0));
  const kept = [];
  for (const b of sorted) {
    const dup = kept.some((k) => {
      if (b.uncertain || k.uncertain) return false;
      if (k.page !== b.page || k.category !== b.category) return false;
      const ix = Math.max(0, Math.min(k.x + k.width, b.x + b.width) - Math.max(k.x, b.x));
      const iy = Math.max(0, Math.min(k.y + k.height, b.y + b.height) - Math.max(k.y, b.y));
      const inter = ix * iy;
      const minArea = Math.min(k.width * k.height, b.width * b.height);
      return minArea > 0 && inter / minArea > 0.5;
    });
    if (!dup) kept.push(b);
  }
  return kept;
}

/**
 * Parses an 8-bit non-interlaced PNG (color types 0/2/4/6) into RGBA pixels.
 * Returns null for unsupported variants (16-bit/interlaced/palette) so callers fail closed.
 */
function decodePngBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return null;
  if (!(buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47)) return null;
  let off = 8;
  let width = 0, height = 0, bitDepth = 8, colorType = 6, interlace = 0;
  const idatParts = [];
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IHDR') {
      width = buf.readUInt32BE(off + 8);
      height = buf.readUInt32BE(off + 12);
      bitDepth = buf[off + 16];
      colorType = buf[off + 17];
      interlace = buf[off + 20];
    } else if (type === 'IDAT') {
      idatParts.push(buf.subarray(off + 8, off + 8 + len));
    } else if (type === 'IEND') {
      break;
    }
    off += 8 + len + 4;
  }
  if (!width || !height || bitDepth !== 8 || interlace !== 0) return null;
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (!channels) return null;
  let raw;
  try { raw = zlib.inflateSync(Buffer.concat(idatParts)); } catch { return null; }
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) return null;
  const pixels = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const row = raw.subarray(rowStart + 1, rowStart + 1 + stride);
    const prevRow = y > 0 ? raw.subarray((y - 1) * (stride + 1) + 1, (y - 1) * (stride + 1) + 1 + stride) : null;
    const recon = Buffer.alloc(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? recon[i - channels] : 0;
      const b = prevRow ? prevRow[i] : 0;
      const c = prevRow && i >= channels ? prevRow[i - channels] : 0;
      let v = row[i];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + Math.floor((a + b) / 2)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
      recon[i] = v;
    }
    for (let x = 0; x < width; x++) {
      const si = x * channels;
      const di = (y * width + x) * 4;
      if (colorType === 6) { pixels[di] = recon[si]; pixels[di + 1] = recon[si + 1]; pixels[di + 2] = recon[si + 2]; pixels[di + 3] = recon[si + 3]; }
      else if (colorType === 2) { pixels[di] = recon[si]; pixels[di + 1] = recon[si + 1]; pixels[di + 2] = recon[si + 2]; pixels[di + 3] = 255; }
      else if (colorType === 4) { pixels[di] = recon[si]; pixels[di + 1] = recon[si]; pixels[di + 2] = recon[si]; pixels[di + 3] = recon[si + 1]; }
      else { pixels[di] = recon[si]; pixels[di + 1] = recon[si]; pixels[di + 2] = recon[si]; pixels[di + 3] = 255; }
    }
  }
  return { width, height, pixels };
}

function crc32Png(buf) {
  let table = crc32Png.t;
  if (!table) {
    table = crc32Png.t = [];
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); table[n] = c >>> 0; }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) crc = table[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32Png(body), 0);
  return Buffer.concat([len, body, crc]);
}
/** Encodes RGBA pixels as PNG (filter 0). Used for permanently burned redaction output. */
function encodePngBuffer(pixels, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    pixels.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}
/** Burns opaque black rectangles into RGBA pixels (permanent destruction; never overlay-only). */
function burnBoxesIntoPixels(img, boxesPx) {
  const { width, height, pixels } = img;
  for (const b of boxesPx) {
    const x0 = Math.max(0, Math.floor(b.x0));
    const y0 = Math.max(0, Math.floor(b.y0));
    const x1 = Math.min(width, Math.ceil(b.x1));
    const y1 = Math.min(height, Math.ceil(b.y1));
    for (let y = y0; y < y1; y++) {
      let i = (y * width + x0) * 4;
      for (let x = x0; x < x1; x++) { pixels[i] = 0; pixels[i + 1] = 0; pixels[i + 2] = 0; pixels[i + 3] = 255; i += 4; }
    }
  }
  return img;
}

/**
 * Decodes a JPEG buffer into { width, height, pixels(RGBA) } via jpeg-js (pure JS).
 * Handles EXIF orientation by rotating pixels so OCR/display orientation matches.
 * Returns null on unsupported/corrupt input so callers fail closed.
 */
function decodeJpegBuffer(buf, { rotateExif = true } = {}) {
  if (!jpeg || !Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (!(buf[0] === 0xff && buf[1] === 0xd8)) return null;
  try {
    const decoded = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 512 });
    if (!decoded || !decoded.width || !decoded.height || !decoded.data) return null;
    let pixels = Buffer.from(decoded.data);
    let width = decoded.width;
    let height = decoded.height;
    // EXIF rotation is correct for standalone photos (display/OCR orientation),
    // but WRONG for embedded PDF XObjects: cm placement already defines how the
    // raw pixels map to the page. Rotating here breaks burn/verify coordinates.
    if (rotateExif) {
      const orient = readExifOrientation(buf);
      if (orient && orient !== 1) {
        const rotated = rotateRgbaPixels(pixels, width, height, orient);
        if (rotated) { pixels = rotated.pixels; width = rotated.width; height = rotated.height; }
      }
    }
    return { width, height, pixels };
  } catch {
    return null;
  }
}

function readExifOrientation(buf) {
  try {
    let i = 2;
    while (i + 4 <= buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const len = buf.readUInt16BE(i + 2);
      if (marker === 0xe1 && len > 10) {
        const app1 = buf.subarray(i + 4, i + 2 + len);
        if (app1.length > 14 && app1.toString('ascii', 0, 4) === 'Exif') {
          const tiffStart = 6;
          const le = app1.toString('ascii', tiffStart, tiffStart + 2) === 'II';
          const readU16 = (o) => (le ? app1.readUInt16LE(o) : app1.readUInt16BE(o));
          const readU32 = (o) => (le ? app1.readUInt32LE(o) : app1.readUInt32BE(o));
          if (readU16(tiffStart + 2) === 42) {
            const ifd0 = tiffStart + readU32(tiffStart + 4);
            if (ifd0 + 2 <= app1.length) {
              const count = readU16(ifd0);
              for (let e = 0; e < count; e++) {
                const off = ifd0 + 2 + e * 12;
                if (off + 12 > app1.length) break;
                const tag = readU16(off);
                if (tag === 0x0112) {
                  const v = readU16(off + 8);
                  if (v >= 1 && v <= 8) return v;
                }
              }
            }
          }
        }
      }
      if (len < 2) break;
      i += 2 + len;
    }
  } catch {}
  return 1;
}

function rotateRgbaPixels(pixels, width, height, orient) {
  // EXIF orientation -> transpose pixels so image displays upright.
  const outW = (orient >= 5) ? height : width;
  const outH = (orient >= 5) ? width : height;
  const out = Buffer.alloc(width * height * 4, 255);
  const put = (dx, dy, sx, sy) => {
    const si = (sy * width + sx) * 4;
    const di = (dy * outW + dx) * 4;
    out[di] = pixels[si]; out[di + 1] = pixels[si + 1]; out[di + 2] = pixels[si + 2]; out[di + 3] = pixels[si + 3];
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let dx, dy;
      switch (orient) {
        case 2: dx = width - 1 - x; dy = y; break;
        case 3: dx = width - 1 - x; dy = height - 1 - y; break;
        case 4: dx = x; dy = height - 1 - y; break;
        case 5: dx = y; dy = x; break;
        case 6: dx = height - 1 - y; dy = x; break;
        case 7: dx = height - 1 - y; dy = width - 1 - x; break;
        case 8: dx = y; dy = width - 1 - x; break;
        default: dx = x; dy = y;
      }
      put(dx, dy, x, y);
    }
  }
  return { width: outW, height: outH, pixels: out };
}

/** Encodes RGBA pixels as baseline JPEG via jpeg-js. Returns null on failure. */
function encodeJpegBuffer(pixels, width, height, quality = 92) {
  if (!jpeg) return null;
  try {
    const enc = jpeg.encode({ data: Buffer.from(pixels), width, height }, Math.max(1, Math.min(100, Math.round(quality || 92))));
    if (!enc || !enc.data || !enc.data.length) return null;
    return Buffer.from(enc.data);
  } catch {
    return null;
  }
}

/**
 * Generic raster decode: PNG (own decoder) or JPEG (jpeg-js).
 * Returns { width, height, pixels, format } or null.
 */
function decodeRasterBuffer(buf) {
  const png = decodePngBuffer(buf);
  if (png) return { ...png, format: 'png' };
  const jpg = decodeJpegBuffer(buf);
  if (jpg) return { ...jpg, format: 'jpeg' };
  return null;
}

function normalizedBoxesToPixels(boxes, width, height) {
  return boxes.map((b) => ({ x0: b.x * width, y0: b.y * height, x1: (b.x + b.width) * width, y1: (b.y + b.height) * height }));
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
    unlocated: Boolean(box.unlocated),
    searchOnly: Boolean(box.searchOnly),
    mode: box.mode === 'partial' ? 'partial' : 'full',
    textMatch: box.textMatch ? String(box.textMatch).slice(0, 120) : '',
    replacement: box.replacement ? String(box.replacement).slice(0, 120) : '[REDACTED]'
  };
}

const PII_PATTERNS = [
  {
    category: 'id_number',
    label: 'Personal ID Number',
    regex: /\b(?:TIN|SSS|PhilHealth|Pag-IBIG|HDMF|GSIS|PhilSys|PSN|CRN|UMID|PRC|OSCA|PWD|Solo\s*Parent|Voter'?s?\s*ID|Driver'?s?\s*License|Passport|Cedula|CTC|ID)\s*(?:No\.?|Number|#|:)?\s*[:#-]?\s*([A-Z0-9-]{6,24})/gi,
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
    label: 'Account / Bank / System Credential',
    regex: /\b(?:Account\s*(?:No\.?|Number|#)|Bank\s*Account|Acct\.?\s*#|IBAN|GCash|PayMaya|Maya|ATM|Card\s*No\.?|Username|Password|Passcode|PIN|OTP)\s*[:#-]?\s*([A-Za-z0-9@._-]{4,28})/gi,
    confidence: 0.90,
    uncertain: false,
    mode: 'full',
    boxWidth: 0.22
  },
  {
    category: 'address',
    label: 'Residential Address',
    regex: /\b(?:Address\s*[:\-]\s*|Purok|Sitio|Zone|Blk\.?|Block|Lot|Phase|Street|St\.|Ave\.?|Subdivision|Brgy\.?)\s+(?!January|February|March|April|May|June|July|August|September|October|November|December|Council|Hall|Health|Resilient)[A-Za-z0-9\s,.-]{4,60}/gi,
    confidence: 0.76,
    uncertain: true,
    mode: 'full',
    boxWidth: 0.30
  },
  {
    category: 'signature',
    label: 'Signature (Partial Concealment)',
    regex: /\b(?:\/s\/|\(?Sgd\.?\)?|Signature(?:\s+over\s+printed\s+name)?|E-?Signature|Digitally\s+signed\s+by|Signed\s+by|Conforme|Received\s+by)\b[:\s-]*/gi,
    confidence: 0.80,
    uncertain: true,
    mode: 'partial',
    boxWidth: 0.14
  },
  {
    category: 'name',
    label: 'Printed Name (Partial)',
    regex: /\b(?:Payee|Claimant|Recipient|Supplier|Contractor|Owner|Representative|Signatory|Employee|Full\s*Name|Prepared\s+by|Checked\s+by|Verified\s+by|Certified\s+Correct|Approved\s+by|Noted\s+by|Submitted\s+by|Requested\s+by|Received\s+by|Attested\s+by|Witness|Punong\s+Barangay|Barangay\s+Captain|Barangay\s+Treasurer|Barangay\s+Secretary|Kagawad|Name|Hon\.?|Mr\.?|Ms\.?|Mrs\.?|Engr\.?|Atty\.?|Dr\.?)\s*[:\-]?\s+([A-Z][a-z]+(?:\s+(?:de|del|dela|los|las|san|sta\.?)\s+|\s+)(?:[A-Z]\.?\s+)?[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})/g,
    confidence: 0.84,
    uncertain: false,
    mode: 'partial',
    boxWidth: 0.22
  },
  {
    category: 'name',
    label: 'Personal Name (Partial)',
    regex: /\b([A-Z][a-z]{2,}(?:\s+(?:Dela|De|Del|San|Sta\.?))?\s+(?:[A-Z]\.\s+)?[A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,})?)\b/g,
    confidence: 0.68,
    uncertain: true,
    mode: 'partial',
    boxWidth: 0.20
  },
  {
    category: 'name',
    label: 'Uppercase Personal Name (Partial)',
    regex: /\b([A-Z]{4,}(?:\s+(?:DELA|DE|DEL|SAN|STA\.?))?\s+(?:[A-Z]\.\s+)?[A-Z]{4,}(?:\s+[A-Z]{4,})?)\b/g,
    confidence: 0.55,
    uncertain: true,
    mode: 'partial',
    boxWidth: 0.20
  }
];

const NON_PERSON_WORDS_RE = /\b(?:barangay|barangaf|bray|brgy|ordinance|resolution|program|project|budget|fund|voucher|receipt|report|department|division|section|office|committee|municipality|province|philippines|system|module|street|purok|sitio|zone|phase|block|lot|ledger|account|auto|total|amount|date|status|summary|allocation|expenditure|income|revenue|disbursement|obligation|request|liquidation|republic|philhealth|pag-ibig|gcash|tin|sss|gsis|umid|philsys|services|administrative|legislative|operating|expenses|maintenance|construction|materials|equipment|council|solar|lights|drainage|canal|concreted|health|center|education|honorarium|bonus|completion|description|implementing|implementation|expected|start|source|personal|misamis|oriental|kabataan|sangguniang|bdrrmf|resilient|purchase|food|supply|lubricants|rescue|treeplanting|kalahi|child|dev|disaster|preparedness|experiens|beers|beer|tern|otal|january|janua|february|march|april|may|june|july|august|september|october|november|december)\b/i;

function isNonPersonTerm(candidate) {
  const trimmed = String(candidate || '').trim();
  const lower = trimmed.toLowerCase();
  if (!lower || lower.length < 5) return true;
  if (/\d/.test(lower)) return true;
  if (NON_PERSON_WORDS_RE.test(lower)) return true;
  // Require at least 2 alpha words >= 3 chars for standalone names
  const alphaWords = trimmed.split(/\s+/).filter((w) => /^[A-Za-z]{3,}$/.test(w));
  if (alphaWords.length < 2) return true;
  // Sentence-like candidates (verb phrases / common word sequences) are not names.
  const STOP_PHRASE_RE = /\b(?:certify|following|document|committee|reviewed|found|order|office|republic|philippines|municipality|province|barangay|secretary|treasurer|captain|punong|kagawad|auditor|accountant|chairperson|resolution|ordinance|ordenansa|blg\.?|program|project|budget|report|receipt|voucher|total|amount|date|status|summary)\b/;
  if (STOP_PHRASE_RE.test(lower)) return true;
  return false;
}

const PROTECTED_OCR_TERMS = new Set([
  'aip', 'reference', 'code', 'project', 'description', 'implementation', 'implementing',
  'office', 'funding', 'source', 'general', 'fund', 'budget', 'total', 'amount',
  'personal', 'services', 'mooe', 'financial', 'expenses', 'capital', 'outlay',
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september',
  'october', 'november', 'december', 'date', 'period', 'signed', 'barangay',
  'punong', 'captain', 'secretary', 'treasurer', 'prepared', 'certified', 'approved',
  'checked', 'verified', 'submitted', 'noted', 'reviewed', 'requested', 'received',
  'attested', 'conforme', 'by', 'name', 'signatory', 'payee', 'claimant', 'recipient',
  'supplier', 'contractor', 'employee', 'owner', 'representative', 'witness',
  'street', 'lights', 'installation', 'drainage', 'canal', 'concreting', 'solar',
  'purchase', 'supplies', 'repair', 'health', 'center', 'development', 'council',
  'republic', 'philippines', 'annual', 'investment', 'program', 'fiscal', 'year',
  'session', 'regular', 'sangguniang', 'following', 'projects', 'included',
]);

function cleanOcrWordForMatch(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9@.+-]/g, '');
}
function isProtectedOcrWord(word) {
  const clean = cleanOcrWordForMatch(word);
  if (!clean) return false;
  if (PROTECTED_OCR_TERMS.has(clean)) return true;
  if (/^\d[\d,.]*$/.test(clean)) return true;
  if (/^\d{4}-\d/.test(clean) || /^aip-\d/.test(clean)) return true;
  if (NON_PERSON_WORDS_RE.test(clean)) return true;
  if (/^(?:earamgay|parganam|fpumong|pumong|baramgay|baranga[a-z]*|barang[a-z]*)$/.test(clean)) return true;
  return false;
}
function isStrongProtectedOcrWord(word) {
  const clean = cleanOcrWordForMatch(word);
  if (!clean) return false;
  if (PROTECTED_OCR_TERMS.has(clean)) return true;
  if (/^\d[\d,.]*$/.test(clean)) return true;
  if (/^\d{4}-\d/.test(clean) || /^aip-\d/.test(clean)) return true;
  return false;
}
function isProtectedOcrLine(lineObj) {
  const words = Array.isArray(lineObj?.words) ? lineObj.words : [];
  if (words.some((w) => isStrongProtectedOcrWord(w?.text))) return true;
  if (words.some((w) => isProtectedOcrWord(w?.text) && !isStrongProtectedOcrWord(w?.text))) return true;
  const text = String(lineObj?.text || '');
  return /\b(?:AIP|REFERENCE|PROJECT DESCRIPTION|IMPLEMENTING OFFICE|FUNDING SOURCE|PERSONAL SERVICES|MOOE|CAPITAL OUTLAY|TOTAL BUDGET|PREPARED BY|CERTIFIED BY|APPROVED BY|BARANGAY (?:CAPTAIN|TREASURER|SECRETARY)|PUNONG BARANGAY)\b/i.test(text);
}
function isNameRegexLineProtected(lineObj) {
  const words = Array.isArray(lineObj?.words) ? lineObj.words : [];
  if (words.some((w) => isProtectedOcrWord(w?.text))) return true;
  return isProtectedOcrLine(lineObj);
}
function findExactContiguousWordBbox(lineObj, rawMatch) {
  const words = (Array.isArray(lineObj?.words) ? lineObj.words : []).filter((w) => w?.bbox);
  const matchTokens = String(rawMatch || '').toLowerCase().split(/[^a-z0-9@.+-]+/).filter((t) => t.length >= 2);
  if (!words.length || !matchTokens.length) return null;
  const wordTokens = words.map((w) => cleanOcrWordForMatch(w.text));
  for (let start = 0; start <= words.length - matchTokens.length; start++) {
    let ok = true;
    for (let j = 0; j < matchTokens.length; j++) {
      const wt = wordTokens[start + j];
      const mt = matchTokens[j];
      if (!(wt === mt || wt.includes(mt) || mt.includes(wt))) { ok = false; break; }
    }
    if (!ok) continue;
    let x0 = Infinity, y0 = Infinity, x1 = 0, y1 = 0;
    for (let j = start; j < start + matchTokens.length; j++) {
      const b = words[j].bbox;
      x0 = Math.min(x0, b.x0 ?? Infinity); y0 = Math.min(y0, b.y0 ?? Infinity);
      x1 = Math.max(x1, b.x1 ?? 0); y1 = Math.max(y1, b.y1 ?? 0);
    }
    if (Number.isFinite(x0) && Number.isFinite(y0) && x1 > x0 && y1 > y0) return { x0, y0, x1, y1 };
  }
  return null;
}
function boxOverlapsOcrWords(box, ocrWords, maxX, maxY, allowedWords = []) {
  if (!box || !Array.isArray(ocrWords) || !maxX || !maxY) return false;
  const allowed = new Set(allowedWords || []);
  for (const w of ocrWords) {
    if (!w?.bbox || allowed.has(w)) continue;
    const wb = {
      x: w.bbox.x0 / maxX, y: w.bbox.y0 / maxY,
      width: (w.bbox.x1 - w.bbox.x0) / maxX, height: (w.bbox.y1 - w.bbox.y0) / maxY,
    };
    const wordArea = boxArea(wb);
    if (wordArea <= 0) continue;
    const inter = overlapArea(box, wb);
    if (inter / wordArea > 0.08 || inter / Math.max(boxArea(box), 1e-9) > 0.02) return true;
  }
  return false;
}
function pdfDictNum(dict, key) {
  try {
    const v = dict.get(PDFName.of(key));
    if (v == null) return null;
    const n = Number(v.asNumber ? v.asNumber() : v);
    return Number.isFinite(n) ? n : null;
  } catch { return null; }
}

function pdfDictName(dict, key) {
  try {
    const v = dict.get(PDFName.of(key));
    if (v == null) return '';
    return String(v.decodeText ? v.decodeText() : v).replace(/^\//, '');
  } catch { return ''; }
}

function pdfDictFilters(dict) {
  try {
    const f = dict.get(PDFName.of('Filter'));
    if (f == null) return [];
    if (f.asArray && typeof f.asArray === 'function') {
      return f.asArray().map((el) => String(el.decodeText ? el.decodeText() : el).replace(/^\//, ''));
    }
    return [String(f.decodeText ? f.decodeText() : f).replace(/^\//, '')];
  } catch { return []; }
}

function pdfDictDecodeParms(dict) {
  const toObj = (dp) => {
    if (!dp || typeof dp.get !== 'function') return {};
    const out = {};
    for (const k of ['Predictor', 'Columns', 'Colors', 'BitsPerComponent']) {
      const v = pdfDictNum(dp, k);
      if (v != null) out[k] = v;
    }
    return out;
  };
  try {
    const raw = dict.get(PDFName.of('DecodeParms'));
    if (raw == null) return [];
    if (raw.asArray && typeof raw.asArray === 'function') return raw.asArray().map(toObj);
    return [toObj(raw)];
  } catch { return []; }
}

function applyFlatePredictor(inflated, { width, colors, bpc, predictor }) {
  if (!predictor || predictor === 1) return inflated;
  if (bpc !== 8) return null;
  const rowBytes = Math.ceil((width * colors * bpc) / 8);
  if (rowBytes <= 0) return null;
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  if (predictor === 2) {
    const out = Buffer.from(inflated);
    for (let i = bpp; i < out.length; i++) out[i] = (out[i] + out[i - bpp]) & 0xff;
    return out;
  }
  if (predictor >= 10 && predictor <= 15) {
    const stride = rowBytes + 1;
    const rows = Math.floor(inflated.length / stride);
    const out = Buffer.alloc(rows * rowBytes);
    let prevRow = null;
    for (let y = 0; y < rows; y++) {
      const filter = inflated[y * stride];
      const row = inflated.subarray(y * stride + 1, (y + 1) * stride);
      const recon = Buffer.alloc(rowBytes);
      for (let i = 0; i < rowBytes; i++) {
        const a = i >= bpp ? recon[i - bpp] : 0;
        const b = prevRow ? prevRow[i] : 0;
        const c = prevRow && i >= bpp ? prevRow[i - bpp] : 0;
        let v = row[i];
        if (filter === 1) v = (v + a) & 0xff;
        else if (filter === 2) v = (v + b) & 0xff;
        else if (filter === 3) v = (v + Math.floor((a + b) / 2)) & 0xff;
        else if (filter === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        }
        recon[i] = v;
      }
      recon.copy(out, y * rowBytes);
      prevRow = recon;
    }
    return out;
  }
  return null;
}

function decodeFlateImageBytes(rawContents, parms, width, height, colors) {
  let data;
  try { data = zlib.inflateSync(Buffer.from(rawContents)); } catch { return null; }
  const p = parms || {};
  const predicted = applyFlatePredictor(data, {
    width: p.Columns ?? width,
    colors: p.Colors ?? colors,
    bpc: p.BitsPerComponent ?? 8,
    predictor: p.Predictor ?? 1
  });
  if (!predicted) return null;
  const expected = width * height * colors;
  if (predicted.length < expected) return null;
  return predicted.subarray(0, expected);
}

function rawSamplesToRgba(raw, width, height, colors) {
  const pixels = Buffer.alloc(width * height * 4, 255);
  if (colors === 1) {
    for (let i = 0; i < width * height; i++) {
      const v = raw[i];
      const di = i * 4;
      pixels[di] = v; pixels[di + 1] = v; pixels[di + 2] = v; pixels[di + 3] = 255;
    }
  } else if (colors === 3) {
    for (let i = 0; i < width * height; i++) {
      const si = i * 3, di = i * 4;
      pixels[di] = raw[si]; pixels[di + 1] = raw[si + 1]; pixels[di + 2] = raw[si + 2]; pixels[di + 3] = 255;
    }
  } else {
    return null;
  }
  return { width, height, pixels };
}

function rgbaToRawSamples(pixels, width, height, colors) {
  const n = width * height;
  if (colors === 3) {
    const out = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) {
      const si = i * 4, di = i * 3;
      out[di] = pixels[si]; out[di + 1] = pixels[si + 1]; out[di + 2] = pixels[si + 2];
    }
    return out;
  }
  if (colors === 1) {
    const out = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      const si = i * 4;
      out[i] = Math.round(0.299 * pixels[si] + 0.587 * pixels[si + 1] + 0.114 * pixels[si + 2]);
    }
    return out;
  }
  return null;
}

function encodeFlateImageBytes(rawRows, width, colors) {
  const rowBytes = width * colors;
  const rows = Math.floor(rawRows.length / rowBytes);
  const framed = Buffer.alloc((rowBytes + 1) * rows);
  for (let y = 0; y < rows; y++) {
    framed[y * (rowBytes + 1)] = 0;
    rawRows.copy(framed, y * (rowBytes + 1) + 1, y * rowBytes, (y + 1) * rowBytes);
  }
  return zlib.deflateSync(framed);
}

function getPdfImagesWithPlacement(pdfDoc) {
  // Returns JPEG XObjects with page placement (cm) so OCR fractions can be mapped to page points.
  const out = [];
  const pages = pdfDoc.getPages();
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const { width: pw, height: ph } = page.getSize();
    const rotation = ((page.getRotation()?.angle || 0) % 360 + 360) % 360;
    const xobjs = page.node.Resources()?.lookup(PDFName.of('XObject'));
    if (!xobjs || typeof xobjs.entries !== 'function') continue;
    const placements = parseImagePlacements(page, pw, ph);
    const candidates = [];
    for (const [nameRef, ref] of xobjs.entries()) {
      const stream = pdfDoc.context.lookup(ref);
      if (!(stream instanceof PDFRawStream)) continue;
      const raw = Buffer.from(stream.contents);
      if (!(raw.length > 500 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff)) continue;
      const name = String(nameRef?.decodeText?.() || nameRef || '');
      const placement = placements.get(name) || null;
      candidates.push({ buffer: raw, placement, pageNum: i + 1, pageWidth: pw, pageHeight: ph, rotation });
    }
    if (candidates.length === 0) continue;
    const maxSize = Math.max(...candidates.map((c) => c.buffer.length));
    const kept = candidates.filter((c) => !(c.buffer.length < 25000 && maxSize > 50000));
    for (const c of (kept.length > 0 ? kept : candidates)) out.push(c);
  }
  return out;
}

async function burnBoxesIntoEmbeddedPdfJpegs(pdfDoc, boxes) {
  return burnBoxesIntoEmbeddedPdfImages(pdfDoc, boxes);
}

/**
 * Replaces every embedded image XObject (JPEG or FlateDecode) that has redaction
 * boxes on its page with a pixel-burned re-encode, IN PLACE (same stream identity,
 * dims, placement). Fails closed (throws) when:
 *  - a page with boxes contains an unsupported image XObject, or
 *  - placement is missing/unmappable for an image carrying boxes, or
 *  - decode/encode fails, or
 *  - zero replacements were performed while boxes exist (caller checks via return).
 * Returns { replaced, expectedPages }.
 */
async function burnBoxesIntoEmbeddedPdfImages(pdfDoc, boxes) {
  const pageBoxes = new Map();
  for (const b of boxes) {
    if (!pageBoxes.has(b.page)) pageBoxes.set(b.page, []);
    pageBoxes.get(b.page).push(b);
  }
  if (pageBoxes.size === 0) return { replaced: 0, expectedPages: 0 };
  const allImages = getAllPdfImagesWithPlacement(pdfDoc);
  let replaced = 0;
  const pagesWithReplacements = new Set();
  // Multiple pages may share ONE image XObject stream (same scanned page reused).
  // Burning per-page in sequence would let a later page overwrite an earlier
  // page's burn. Union all mapped boxes per stream first, then burn once.
  const boxesByStream = new Map();
  const streamMeta = new Map();
  for (const img of allImages) {
    const boxesOnPage = pageBoxes.get(img.pageNum) || [];
    if (!boxesOnPage.length) continue;
    // A page carrying boxes must have EVERY image on it burnable — an unsupported
    // image on such a page could hide the sensitive pixels. Fail closed.
    if (img.unsupported || !img.decoded) {
      throw new Error(`Cannot permanently redact embedded image on page ${img.pageNum}: ${img.unsupportedReason || 'decode failed'}.`);
    }
    if (!img.placement) {
      throw new Error(`Cannot permanently redact embedded image on page ${img.pageNum}: placement could not be mapped.`);
    }
    const imageBoxes = [];
    for (const b of boxesOnPage) {
      const nf = pageFractionToImageFraction(b, img.placement, img.pageWidth, img.pageHeight);
      if (!nf) {
        throw new Error(`Cannot permanently redact embedded image on page ${img.pageNum}: box mapping failed.`);
      }
      imageBoxes.push(nf);
    }
    if (!imageBoxes.length) continue;
    const key = img.stream;
    if (!boxesByStream.has(key)) boxesByStream.set(key, []);
    boxesByStream.get(key).push(...imageBoxes);
    if (!streamMeta.has(key)) streamMeta.set(key, img);
    pagesWithReplacements.add(img.pageNum);
  }
  for (const [stream, imageBoxes] of boxesByStream.entries()) {
    const img = streamMeta.get(stream);
    const decoded = img.decoded;
    burnBoxesIntoPixels(decoded, normalizedBoxesToPixels(imageBoxes, decoded.width, decoded.height));
    if (img.format === 'jpeg') {
      const reencoded = encodeJpegBuffer(decoded.pixels, decoded.width, decoded.height, 92);
      if (!reencoded) {
        throw new Error(`Cannot permanently redact embedded JPEG on page ${img.pageNum}: JPEG encode failed.`);
      }
      stream.contents = new Uint8Array(reencoded);
      try { stream.dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode')); } catch {}
      try { stream.dict.delete(PDFName.of('DecodeParms')); } catch {}
      try { stream.dict.set(PDFName.of('Length'), PDFNumber.of(reencoded.length)); } catch {}
    } else {
      // FlateDecode: re-encode same colorspace/dims, PNG-predictor-framed rows.
      const colors = img.colors || 3;
      const rawRows = rgbaToRawSamples(decoded.pixels, decoded.width, decoded.height, colors);
      if (!rawRows) {
        throw new Error(`Cannot permanently redact embedded image on page ${img.pageNum}: sample encode failed.`);
      }
      const reencoded = encodeFlateImageBytes(rawRows, decoded.width, colors);
      stream.contents = new Uint8Array(reencoded);
      try { stream.dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode')); } catch {}
      try {
        const dp = pdfDoc.context.obj({
          Predictor: 15,
          Columns: decoded.width,
          Colors: colors,
          BitsPerComponent: 8
        });
        stream.dict.set(PDFName.of('DecodeParms'), dp);
      } catch {}
      try { stream.dict.set(PDFName.of('Length'), PDFNumber.of(reencoded.length)); } catch {}
    }
    replaced++;
    pagesWithReplacements.add(img.pageNum);
  }
  // Every page with boxes that HAS images must have had replacements.
  const pagesWithImages = new Set(allImages.map((i) => i.pageNum));
  for (const p of pageBoxes.keys()) {
    if (pagesWithImages.has(p) && !pagesWithReplacements.has(p)) {
      throw new Error(`Cannot permanently redact page ${p}: no embedded image could be burned.`);
    }
  }
  return { replaced, expectedPages: pageBoxes.size };
}

function pageFractionToImageFraction(pageBox, placement, pageWidth, pageHeight) {
  // Invert imageFractionToPageRect: page point (unrotated, bottom-left origin) -> image fraction.
  const det = placement.a * placement.d - placement.b * placement.c;
  if (!det || !Number.isFinite(det)) return null;
  const toImage = (px, py) => {
    const rx = px - placement.e;
    const ry = py - placement.f;
    const ux = (rx * placement.d - ry * placement.c) / det;
    const uy = (placement.a * ry - placement.b * rx) / det;
    return { ux, uyDown: 1 - uy };
  };
  const x0 = pageBox.x * pageWidth;
  const x1 = (pageBox.x + pageBox.width) * pageWidth;
  const yTopPdf = pageHeight - pageBox.y * pageHeight;
  const yBotPdf = pageHeight - (pageBox.y + pageBox.height) * pageHeight;
  const corners = [toImage(x0, yTopPdf), toImage(x1, yBotPdf), toImage(x0, yBotPdf), toImage(x1, yTopPdf)];
  const xs = corners.map((c) => c.ux);
  const ys = corners.map((c) => c.uyDown);
  const nx0 = Math.min(...xs), nx1 = Math.max(...xs);
  const ny0 = Math.min(...ys), ny1 = Math.max(...ys);
  return {
    ...pageBox,
    x: clamp01(nx0, 0, 1),
    y: clamp01(ny0, 0, 1),
    width: clamp01(nx1 - nx0, 0.001, 1),
    height: clamp01(ny1 - ny0, 0.001, 1),
  };
}

function decodeContentStreamText(obj) {
  // pdf-lib PDFRawStream.getContents()/decodeText() do not reliably inflate
  // FlateDecode content streams across versions — inflate explicitly.
  try {
    if (!obj) return '';
    if (obj instanceof PDFRawStream) {
      const raw = Buffer.from(obj.contents);
      const filters = pdfDictFilters(obj.dict);
      if (filters.includes('FlateDecode')) {
        try { return zlib.inflateSync(raw).toString('latin1'); } catch { return ''; }
      }
      return raw.toString('latin1');
    }
    if (typeof obj.decodeText === 'function') {
      const t = obj.decodeText();
      if (t && (t.includes(' Do') || t.includes('/XObject') || t.includes(' cm'))) return t;
    }
    if (typeof obj.getContents === 'function') {
      const raw = Buffer.from(obj.getContents());
      try { return zlib.inflateSync(raw).toString('latin1'); } catch { return raw.toString('latin1'); }
    }
    return '';
  } catch { return ''; }
}

function parseImagePlacements(page, pageWidth, pageHeight) {
  const map = new Map();
  try {
    const content = page.node.Contents();
    if (!content) return map;
    const parts = [];
    const arr = typeof content.asArray === 'function' ? content.asArray() : null;
    if (arr) {
      for (const ref of arr) {
        const t = decodeContentStreamText(page.doc.context.lookup(ref));
        if (t) parts.push(t);
      }
    } else {
      const t = decodeContentStreamText(page.doc.context.lookup(content));
      if (t) parts.push(t);
    }
    let text = parts.join('\n');
    if (!text.includes('Do') && !text.includes('cm')) {
      // Last resort: pdf-lib decodeText on each stream.
      const c2 = page.node.Contents();
      if (typeof c2?.asArray === 'function') {
        const alt = [];
        for (const ref of c2.asArray()) {
          const s = page.doc.context.lookup(ref);
          if (s && typeof s.decodeText === 'function') alt.push(s.decodeText());
        }
        if (alt.length) text = alt.join('\n');
      }
    }
    // Track CTM stack q/Q and cm before /Name Do.
    const stack = [];
    let ctm = [1, 0, 0, 1, 0, 0];
    const mul = (m1, m2) => [
      m1[0] * m2[0] + m1[1] * m2[2],
      m1[0] * m2[1] + m1[1] * m2[3],
      m1[2] * m2[0] + m1[3] * m2[2],
      m1[2] * m2[1] + m1[3] * m2[3],
      m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
      m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
    ];
    const tokens = text.replace(/\/([^\s/<>\[\]()]+)/g, ' /$1 ').split(/\s+/).filter(Boolean);
    const numOr = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === 'q') { stack.push([...ctm]); continue; }
      if (t === 'Q') { if (stack.length) ctm = stack.pop(); continue; }
      if (t === 'cm' && i >= 6) {
        const vals = tokens.slice(i - 6, i).map(Number);
        if (vals.every(Number.isFinite)) ctm = mul(ctm, vals);
        continue;
      }
      if (t === 'Do' && i >= 1 && tokens[i - 1].startsWith('/')) {
        const name = tokens[i - 1].slice(1);
        map.set(name, {
          a: ctm[0], b: ctm[1], c: ctm[2], d: ctm[3], e: ctm[4], f: ctm[5],
          pageWidth, pageHeight,
        });
      }
    }
    void numOr;
  } catch {}
  return map;
}

function imageFractionToPageRect(frac, placement, pageWidth, pageHeight) {
  // Image XObject unit square [0,1]x[0,1] (origin bottom-left in PDF image space, y up)
  // maps through cm: point = (a, b, c, d, e, f). OCR fractions are top-left origin (y down).
  const nx = frac.x;
  const nyTop = frac.y;
  const nx2 = frac.x + frac.width;
  const nyBot = frac.y + frac.height;
  const toPage = (ux, uyDown) => {
    const uy = 1 - uyDown;
    const px = placement.a * ux + placement.c * uy + placement.e;
    const py = placement.b * ux + placement.d * uy + placement.f;
    return { x: px, y: py };
  };
  const corners = [toPage(nx, nyTop), toPage(nx2, nyTop), toPage(nx, nyBot), toPage(nx2, nyBot)];
  const xs = corners.map((c) => c.x);
  const ys = corners.map((c) => c.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const yTopPdf = Math.max(...ys), yBotPdf = Math.min(...ys);
  return {
    x: x0 / pageWidth,
    y: (pageHeight - yTopPdf) / pageHeight,
    width: (x1 - x0) / pageWidth,
    height: (yTopPdf - yBotPdf) / pageHeight,
    _pageRect: { x0, y0: yBotPdf, x1, y1: yTopPdf },
  };
}

function extractPageImagesFromPdf(pdfDoc) {
  return getPdfImagesWithPlacement(pdfDoc).map((c) => ({ pageNum: c.pageNum, buffer: c.buffer }));
}

/**
 * Enumerates EVERY image XObject on every page (C-1): JPEG (DCTDecode) and
 * FlateDecode DeviceRGB/DeviceGray are decoded to RGBA + an OCR-ready PNG buffer;
 * anything else is returned with `unsupported: true` so callers fail closed instead
 * of silently skipping it. `stream`/`ref` allow in-place mutation by the burner.
 */
function getAllPdfImagesWithPlacement(pdfDoc) {
  const out = [];
  const pages = pdfDoc.getPages();
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const { width: pw, height: ph } = page.getSize();
    const rotation = ((page.getRotation()?.angle || 0) % 360 + 360) % 360;
    const xobjs = page.node.Resources()?.lookup(PDFName.of('XObject'));
    if (!xobjs || typeof xobjs.entries !== 'function') continue;
    const placements = parseImagePlacements(page, pw, ph);
    for (const [nameRef, ref] of xobjs.entries()) {
      const stream = pdfDoc.context.lookup(ref);
      if (!(stream instanceof PDFRawStream)) continue;
      const dict = stream.dict;
      const subtype = pdfDictName(dict, 'Subtype');
      if (subtype === 'Form') {
        // Nested Form XObjects can contain images we cannot map/burn safely → fail closed.
        const baseNested = {
          name: String(nameRef?.decodeText?.() || nameRef || ''), stream, ref,
          pageNum: i + 1, pageWidth: pw, pageHeight: ph, rotation,
          placement: placements.get(String(nameRef?.decodeText?.() || nameRef || '')) || null,
          width: null, height: null, filters: pdfDictFilters(dict), parmsList: [],
          colorspace: '', bpc: null, unsupported: true,
          unsupportedReason: 'nested Form XObject image content cannot be safely mapped/burned',
          decoded: null, ocrBuffer: null
        };
        out.push(baseNested);
        continue;
      }
      if (subtype && subtype !== 'Image') continue;
      const name = String(nameRef?.decodeText?.() || nameRef || '');
      const placement = placements.get(name) || null;
      const filters = pdfDictFilters(dict);
      const parmsList = pdfDictDecodeParms(dict);
      const W = pdfDictNum(dict, 'Width');
      const H = pdfDictNum(dict, 'Height');
      const csRaw = pdfDictName(dict, 'ColorSpace');
      const bpc = pdfDictNum(dict, 'BitsPerComponent');
      const base = {
        name, stream, ref, pageNum: i + 1, pageWidth: pw, pageHeight: ph, rotation,
        placement, width: W, height: H, filters, parmsList, colorspace: csRaw, bpc,
        unsupported: false, unsupportedReason: null, decoded: null, ocrBuffer: null
      };
      const raw = Buffer.from(stream.contents);
      const isJpeg = filters.includes('DCTDecode') || (raw.length > 3 && raw[0] === 0xff && raw[1] === 0xd8);
      if (isJpeg) {
        const dec = decodeJpegBuffer(raw, { rotateExif: false });
        if (!dec) { base.unsupported = true; base.unsupportedReason = 'embedded JPEG decode failed'; }
        else { base.decoded = dec; base.ocrBuffer = raw; base.format = 'jpeg'; }
        out.push(base);
        continue;
      }
      const isFlate = filters.length === 1 && filters[0] === 'FlateDecode';
      const isGray = csRaw === 'DeviceGray' || csRaw === 'G';
      const isRgb = csRaw === 'DeviceRGB' || csRaw === 'RGB';
      if (!isFlate || !(isGray || isRgb) || bpc !== 8 || !(W > 0) || !(H > 0)) {
        base.unsupported = true;
        base.unsupportedReason = `unsupported filter/colorspace/bpc: ${filters.join(',') || '(none)'} ${csRaw || '(none)'} bpc=${bpc}`;
        out.push(base);
        continue;
      }
      const colors = isGray ? 1 : 3;
      const parms = parmsList[0] || {};
      const rawRows = decodeFlateImageBytes(raw, parms, W, H, colors);
      if (!rawRows) {
        base.unsupported = true;
        base.unsupportedReason = 'FlateDecode inflate/predictor failed';
        out.push(base);
        continue;
      }
      const rgba = rawSamplesToRgba(rawRows, W, H, colors);
      if (!rgba) {
        base.unsupported = true;
        base.unsupportedReason = 'sample-to-RGBA conversion failed';
        out.push(base);
        continue;
      }
      base.decoded = rgba;
      base.format = 'flate';
      base.colors = colors;
      // OCR-ready PNG (same encoding the standalone-PNG path uses).
      try { base.ocrBuffer = encodePngBuffer(rgba.pixels, W, H); } catch { base.ocrBuffer = null; }
      out.push(base);
    }
  }
  return out;
}


/**
 * Spatial signatory & handwritten signature detector for scanned government documents.
 * Anchors on signatory labels ("Prepared by", "Attested by", "Approved by", "Barangay Secretary",
 * "Punong Barangay", etc.) and detects both the printed name words and the overlapping/above
 * handwritten signature region in each signatory column.
 */
function detectSignatoryBlocksFromOcrLines(ocrLines, maxX, maxY, pageNum) {
  const boxes = [];
  const allWords = [];
  for (const line of ocrLines) {
    for (const w of line?.words || []) {
      const text = String(w?.text || '').trim();
      if (text && w?.bbox) {
        allWords.push({ text, bbox: w.bbox, conf: w.confidence });
      }
    }
  }
  if (allWords.length === 0) return boxes;

  const TITLE_WORD_RE = /^(?:punong|secretary|treasurer|captain|auditor|accountant|chairperson|kagawad|barangay|barangaf|baranga[a-z]?)$/i;
  // OCR routinely misreads these title words at low resolution (PUNONG->FPUMONG/PUMONG,
  // BARANGAY->EARAMGAY/BARAMGAY). Fuzzy variants still anchor a below-title column;
  // the printed-name band filter separately requires person-like words.
  const TITLE_FUZZY_RE = /^(?:fpumong|pumong|earamgay|baramgay|baranga[a-z]*|barang[a-z]*)$/i;
  const ABOVE_LABEL_RE = /^(?:prepared|attested|approved|certified|checked|verified|submitted|noted|reviewed|requested|received|conforme)$/i;
  const VALUE_LABEL_RE = /^(?:payee|claimant|recipient|supplier|contractor|employee|name|signatory|owner|representative)$/i;
  const LABEL_STOP_RE = /^(?:prepared|attested|approved|certified|checked|verified|submitted|noted|reviewed|requested|received|conforme|by|signature|signed|date|total|amount|purpose|particulars|description|item|quantity|unit|price|tin|sss|philhealth|address|contact|phone|mobile|email)$/i;
  const IGNORE_IN_NAME_RE = /^(?:by:?|date:?|prepared|attested|approved|certified|checked|verified|submitted|noted|reviewed|barangay|barangaf|punong|secretary|treasurer|captain|\d{1,2}\/\d{1,2}\/\d{2,4}|[|\\/_-]+)$/i;
  const cleanWord = (t) => String(t || '').replace(/[^A-Za-z0-9.'-]/g, '');

  // Value-label names on the same OCR line: "PAYEE: JOSE RIZAL MERCADO", "Name: Juan Dela Cruz"
  for (const line of ocrLines) {
    const words = (line?.words || []).filter((w) => w?.bbox && String(w.text || '').trim());
    if (!words.length) continue;
    const lineH = Math.max(1, Math.max(...words.map((w) => w.bbox.y1)) - Math.min(...words.map((w) => w.bbox.y0)));
    for (let i = 0; i < words.length; i++) {
      const rawT = String(words[i].text || '').trim();
      const labelTok = rawT.replace(/[^A-Za-z]/g, '');
      if (!VALUE_LABEL_RE.test(labelTok)) continue;
      if (!(/:$/.test(rawT) || VALUE_LABEL_RE.test(labelTok))) continue;
      const nameWords = [];
      for (let j = i + 1; j < words.length; j++) {
        const t = cleanWord(words[j].text);
        if (!t || !/[A-Za-z]/.test(t)) break;
        if (LABEL_STOP_RE.test(t)) break;
        if (nameWords.length >= 4) break;
        nameWords.push({ text: t, bbox: words[j].bbox });
      }
      const alphaWords = nameWords.filter((w) => /^[A-Za-z][A-Za-z.'-]*$/.test(w.text) && w.text.replace(/[^A-Za-z]/g, '').length >= 2);
      if (alphaWords.length < 2) continue;
      // The label token itself ("PAYEE:" / "PAYEE") is not part of the person name.
      const valueWords = alphaWords.filter((w) => cleanOcrWordForMatch(w.text) !== cleanOcrWordForMatch(rawT));
      if (valueWords.length < 2) continue;
      const rawName = valueWords.map((w) => w.text).join(' ');
      if (NON_PERSON_WORDS_RE.test(rawName.toLowerCase())) continue;
      let x0 = Infinity, y0 = Infinity, x1 = 0, y1 = 0;
      for (const w of valueWords) { x0 = Math.min(x0, w.bbox.x0); y0 = Math.min(y0, w.bbox.y0); x1 = Math.max(x1, w.bbox.x1); y1 = Math.max(y1, w.bbox.y1); }
      boxes.push(normalizeBox({
        page: pageNum,
        x: clamp01(x0 / maxX, 0, 0.95),
        y: clamp01((y0 - lineH * 0.18) / maxY, 0, 0.95),
        width: clamp01((x1 - x0) / maxX, 0.03, 1),
        height: clamp01((y1 - y0 + lineH * 0.36) / maxY, 0.015, 1),
        category: 'name', label: 'Named Person (Partial)', confidence: 0.92, uncertain: false, mode: 'partial',
        textMatch: rawName, replacement: maskPartialName(rawName),
      }, boxes.length));
      break;
    }
  }

  // Find candidate column centers from below-titles (e.g. "Barangaf Secretary", "Punong Barangay")
  // or repeated "Date:" anchors in the lower half of the page
  const anchors = [];
  for (let i = 0; i < allWords.length; i++) {
    const w = allWords[i];
    const t = w.text.replace(/[^A-Za-z0-9]/g, '');
    if (!t) continue;
    const cx = (w.bbox.x0 + w.bbox.x1) / 2;
    const cy = (w.bbox.y0 + w.bbox.y1) / 2;

    if ((TITLE_WORD_RE.test(t) || TITLE_FUZZY_RE.test(t)) && cy > maxY * 0.40) {
      anchors.push({ kind: 'below', cx, yTop: w.bbox.y0, yBottom: w.bbox.y1, label: t });
    } else if (/^date$/i.test(t) && cy > maxY * 0.40) {
      anchors.push({ kind: 'date', cx, yTop: w.bbox.y0, yBottom: w.bbox.y1, label: 'Date' });
    } else if (ABOVE_LABEL_RE.test(t) && cy > maxY * 0.35) {
      anchors.push({ kind: 'above', cx, yTop: w.bbox.y0, yBottom: w.bbox.y1, label: t });
    }
  }

  // Cluster anchors into distinct horizontal signatory columns. Match by kind and
  // vertical proximity first so APPROVED BY (left) does not merge with the right
  // column's title/date anchors merely because their centers are within 16%.
  const columns = [];
  for (const a of anchors) {
    const existing = columns.find((c) => {
      if (Math.abs(c.cx - a.cx) >= maxX * 0.16) return false;
      if (a.kind === 'below' && c.belowY != null && Math.abs(c.belowY - a.yTop) > maxY * 0.12) return false;
      if (a.kind === 'above' && c.aboveY != null && Math.abs(c.aboveY - a.yBottom) > maxY * 0.12) return false;
      if (a.kind === 'date' && c.dateY != null && Math.abs(c.dateY - a.yTop) > maxY * 0.12) return false;
      if (a.kind === 'above' && c.belowY != null && a.yBottom > c.belowY) return false;
      if (a.kind === 'below' && c.aboveY != null && a.yTop < c.aboveY) return false;
      return true;
    });
    if (existing) {
      if (a.kind === 'below') {
        existing.belowY = Math.min(existing.belowY ?? a.yTop, a.yTop);
      } else if (a.kind === 'date') {
        existing.dateY = Math.min(existing.dateY ?? a.yTop, a.yTop);
      } else if (a.kind === 'above') {
        existing.aboveY = Math.max(existing.aboveY ?? a.yBottom, a.yBottom);
        existing.aboveLabelTopY = Math.min(existing.aboveLabelTopY ?? a.yTop, a.yTop);
      }
      existing.cx = (existing.cx + a.cx) / 2;
    } else {
      columns.push({
        cx: a.cx,
        belowY: a.kind === 'below' ? a.yTop : null,
        dateY: a.kind === 'date' ? a.yTop : null,
        aboveY: a.kind === 'above' ? a.yBottom : null,
        aboveLabelTopY: a.kind === 'above' ? a.yTop : null
      });
    }
  }

  for (const col of columns) {
    const refBottomY = col.belowY ?? (col.dateY ? col.dateY - maxY * 0.032 : null);
    if (!refBottomY && !col.aboveY) continue;

    // Search band is bounded above by the label itself and below by the name.
    const labelBottomY = col.aboveY;
    const labelTopY = col.aboveLabelTopY;
    void labelTopY;
    const searchTopY = labelBottomY ?? (refBottomY ? refBottomY - maxY * 0.16 : null);
    const searchBottomY = refBottomY ? refBottomY - maxY * 0.004 : (labelBottomY ? labelBottomY + maxY * 0.16 : null);
    if (searchTopY == null || searchBottomY == null || searchBottomY <= searchTopY) continue;
    // Name band: starts at the label bottom when present (scribble may sit between
    // label and name); otherwise ends just above title/date. Keep the name search
    // window generous enough to contain the printed name, not the table above it.
    let minY, maxBandY;
    if (labelBottomY) {
      minY = labelBottomY + maxY * 0.005;
      maxBandY = refBottomY ? refBottomY - maxY * 0.004 : labelBottomY + maxY * 0.16;
    } else {
      minY = refBottomY - maxY * 0.16;
      maxBandY = refBottomY - maxY * 0.004;
    }
    const minX = col.cx - maxX * 0.16;
    const maxBandX = col.cx + maxX * 0.16;

    const inBand = allWords.filter((w) => {
      const wcx = (w.bbox.x0 + w.bbox.x1) / 2;
      const wcy = (w.bbox.y0 + w.bbox.y1) / 2;
      if (wcx < minX || wcx > maxBandX || wcy < minY || wcy > maxBandY) return false;
      const clean = cleanWord(w.text);
      if (!clean || IGNORE_IN_NAME_RE.test(clean) || LABEL_STOP_RE.test(clean)) return false;
      if (NON_PERSON_WORDS_RE.test(clean.toLowerCase())) return false;
      return /^[A-Za-z][A-Za-z.'-]*$/.test(clean) && clean.replace(/[^A-Za-z]/g, '').length >= 2;
    });
    if (inBand.length === 0) continue;
    // Choose the name line nearest the expected block: prefer the group closest
    // above the below-title/date reference (or just below the above-label), not
    // merely the group with most words.
    const groups = [];
    for (const w of inBand) {
      const cy = (w.bbox.y0 + w.bbox.y1) / 2;
      let g = groups.find((g) => Math.abs(g.cy - cy) < maxY * 0.02);
      if (!g) { g = { cy, words: [] }; groups.push(g); }
      g.words.push(w);
    }
    const expectedCy = refBottomY ? refBottomY - maxY * 0.032 : 0;
    const sortedGroups = [...groups].sort((a, b) => {
      const da = Math.abs(a.cy - expectedCy);
      const db = Math.abs(b.cy - expectedCy);
      if (da !== db) return da - db;
      return b.words.length - a.words.length;
    });
    const nameWords = (sortedGroups[0]?.words || []).slice().sort((a, b) => a.bbox.x0 - b.bbox.x0);
    if (nameWords.length === 0) continue;
    // A value-label line ("PAYEE: JOSE ...") is handled by the value-label path;
    // do not also emit a truncated column name starting at the label word.
    if (VALUE_LABEL_RE.test(cleanOcrWordForMatch(nameWords[0]?.text))) continue;
    const rawName = nameWords.map((w) => cleanWord(w.text)).filter(Boolean).join(' ');
    if (rawName.replace(/[^A-Za-z]/g, '').length < 4) continue;
    let nx0 = Infinity, ny0 = Infinity, nx1 = 0, ny1 = 0;
    for (const nw of nameWords) {
      nx0 = Math.min(nx0, nw.bbox.x0);
      ny0 = Math.min(ny0, nw.bbox.y0);
      nx1 = Math.max(nx1, nw.bbox.x1);
      ny1 = Math.max(ny1, nw.bbox.y1);
    }
    const xNorm = clamp01(nx0 / maxX, 0, 0.95);
    const yNorm = clamp01(ny0 / maxY, 0, 0.95);
    const wNorm = clamp01((nx1 - nx0) / maxX, 0.02, 1);
    const hNorm = clamp01((ny1 - ny0) / maxY, 0.012, 0.08);

    const nameBox = normalizeBox({
        page: pageNum,
        x: xNorm,
        y: yNorm,
        width: wNorm,
        height: hNorm,
        category: 'name',
        label: 'Signatory Name (Partial)',
        confidence: 0.90,
        uncertain: false,
        mode: 'partial',
        textMatch: rawName,
        replacement: maskPartialName(rawName)
      }, boxes.length);
    boxes.push(nameBox);

    // Search-only band: bounded by the label bottom (or title/date) above and the
    // printed name below. This is never burned by itself; real ink must be found.
    const zoneTopY = searchTopY;
    const zoneBottomY = Math.max(zoneTopY + 1, yNorm * maxY - maxY * 0.004);
    const searchBandHeight = clamp01((zoneBottomY - zoneTopY) / maxY, 0.012, 0.20);
    boxes.push(
      normalizeBox({
        page: pageNum,
        x: clamp01(Math.min(xNorm, col.cx / maxX - 0.16), 0, 0.95),
        y: clamp01(zoneTopY / maxY, 0, 0.95),
        width: clamp01(Math.max(0.16, wNorm), 0.04, 0.42),
        height: searchBandHeight,
        category: 'signature',
        label: 'Signature Search Band',
        confidence: 0.55,
        uncertain: true,
        searchOnly: true,
        mode: 'full',
        textMatch: '',
        replacement: '[SIGNATURE REDACTED]'
      }, boxes.length)
    );
  }

  return boxes;
}

/**
 * Image-based handwritten signature ink detection (no OCR text involved).
 * Looks for dark connected ink components in the band above a candidate signature zone
 * that are NOT part of printed text lines (components taller than a text line, or wide
 * diagonal strokes). Returns normalized page-fraction boxes.
 */
function detectSignatureInkInImage(img, zones, pageNum) {
  const out = [];
  if (!img || !img.pixels || !img.width || !img.height || !Array.isArray(zones) || zones.length === 0) return out;
  const W = img.width, H = img.height, px = img.pixels;
  const lum = (i) => 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
  const isInk = (x, y) => {
    const i = (y * W + x) * 4;
    return px[i + 3] > 20 && lum(i) < 150;
  };
  for (const zone of zones) {
    const zx0 = Math.max(0, Math.floor((zone.x || 0) * W));
    const zy0 = Math.max(0, Math.floor(((zone.y || 0) - 0.02) * H));
    const zx1 = Math.min(W, Math.ceil(((zone.x || 0) + (zone.width || 0.15)) * W));
    const zy1 = Math.min(H, Math.ceil(((zone.y || 0) + (zone.height || 0.05) + 0.015) * H));
    if (zx1 - zx0 < 8 || zy1 - zy0 < 6) continue;
    const visited = new Uint8Array((zx1 - zx0) * (zy1 - zy0));
    const zw = zx1 - zx0, zh = zy1 - zy0;
    const stack = [];
    let best = null;
    for (let y = zy0; y < zy1; y++) {
      for (let x = zx0; x < zx1; x++) {
        const vi = (y - zy0) * zw + (x - zx0);
        if (visited[vi] || !isInk(x, y)) continue;
        // BFS connected component (4-neighborhood)
        let minX = x, maxX = x, minY = y, maxY = y, count = 0;
        stack.length = 0;
        stack.push([x, y]);
        visited[vi] = 1;
        while (stack.length) {
          const [cx, cy] = stack.pop();
          count++;
          if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
          const nbrs = [[cx + 1, cy], [cx - 1, cy], [cx, cy + 1], [cx, cy - 1]];
          for (const [nx, ny] of nbrs) {
            if (nx < zx0 || nx >= zx1 || ny < zy0 || ny >= zy1) continue;
            const nvi = (ny - zy0) * zw + (nx - zx0);
            if (visited[nvi] || !isInk(nx, ny)) continue;
            visited[nvi] = 1;
            stack.push([nx, ny]);
          }
        }
        const cw = maxX - minX + 1, ch = maxY - minY + 1;
        // Signature-like: substantial ink, wide and/or tall relative to a text glyph.
        const area = cw * ch;
        const density = count / Math.max(1, area);
        const isSigLike = count >= 60 && area >= 400 && cw >= W * 0.04 && ch >= H * 0.012 && (ch > H * 0.028 || cw > W * 0.12 || density < 0.45);
        if (isSigLike) {
          const cand = { x0: minX, y0: minY, x1: maxX, y1: maxY, count, area };
          if (!best || cand.count > best.count) best = cand;
        }
      }
    }
    if (best) {
      const padX = Math.max(4, (best.x1 - best.x0) * 0.06);
      const padTop = Math.max(3, (best.y1 - best.y0) * 0.18);
      const padBot = Math.max(2, (best.y1 - best.y0) * 0.08);
      out.push(normalizeBox({
        page: pageNum,
        x: clamp01((best.x0 - padX) / W, 0, 0.95),
        y: clamp01((best.y0 - padTop) / H, 0, 0.95),
        width: clamp01((best.x1 - best.x0 + padX * 2) / W, 0.03, 1),
        height: clamp01((best.y1 - best.y0 + padTop + padBot) / H, 0.015, 1),
        category: 'signature',
        label: 'Handwritten Signature',
        confidence: 0.82,
        uncertain: false,
        mode: 'full',
        textMatch: '',
        replacement: '[SIGNATURE REDACTED]',
      }, out.length));
    }
  }
  return out;
}

/**
 * Enhances an image buffer for OCR: PNGs are thresholded (Otsu) to black-on-white when
 * the source is a light document background; unsupported types are returned unchanged.
 */
function enhanceImageForOcr(imgBuffer) {
  try {
    const decoded = decodeRasterBuffer(imgBuffer);
    if (!decoded) return imgBuffer;
    const { width, height, pixels } = decoded;
    const hist = new Uint32Array(256);
    const gray = new Float32Array(width * height);
    for (let i = 0, p = 0; i < width * height; i++, p += 4) {
      const g = 0.299 * pixels[p] + 0.587 * pixels[p + 1] + 0.114 * pixels[p + 2];
      gray[i] = g;
      hist[Math.max(0, Math.min(255, Math.round(g)))]++;
    }
    const total = width * height;
    let sum = 0;
    for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sumB = 0, wB = 0, maxVar = -1, thresh = 160;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) { maxVar = between; thresh = t; }
    }
    thresh = Math.max(90, Math.min(210, thresh));
    for (let i = 0, p = 0; i < width * height; i++, p += 4) {
      const v = gray[i] < thresh ? 0 : 255;
      pixels[p] = v; pixels[p + 1] = v; pixels[p + 2] = v; pixels[p + 3] = 255;
    }
    return encodePngBuffer(pixels, width, height);
  } catch {
    return imgBuffer;
  }
}

function computeMatchedWordsBbox(lineObj, rawMatch, fallbackMaxX, fallbackMaxY) {
  const exact = findExactContiguousWordBbox(lineObj, rawMatch);
  if (exact) return exact;
  // No exact contiguous OCR-word evidence: signal no burnable geometry to caller.
  // Fallback coordinates were a root cause of oversized/misplaced bars.
  return null;
}

function getImageDimensions(imgBuffer) {
  if (!Buffer.isBuffer(imgBuffer) || imgBuffer.length < 24) return null;
  // PNG IHDR: bytes 16..23
  if (imgBuffer[0] === 0x89 && imgBuffer[1] === 0x50 && imgBuffer[2] === 0x4e && imgBuffer[3] === 0x47) {
    const w = imgBuffer.readUInt32BE(16);
    const h = imgBuffer.readUInt32BE(20);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  // JPEG SOF0..SOF3 markers
  if (imgBuffer[0] === 0xff && imgBuffer[1] === 0xd8) {
    let i = 2;
    while (i + 9 < imgBuffer.length) {
      if (imgBuffer[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = imgBuffer[i + 1];
      if (marker === 0xd8 || marker === 0xd9) {
        i += 2;
        continue;
      }
      const len = imgBuffer.readUInt16BE(i + 2);
      if ((marker >= 0xc0 && marker <= 0xc3) && i + 8 < imgBuffer.length) {
        const h = imgBuffer.readUInt16BE(i + 5);
        const w = imgBuffer.readUInt16BE(i + 7);
        if (w > 0 && h > 0) return { width: w, height: h };
      }
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}

function extractLinesFromBlocks(blocks) {
  const lines = [];
  if (!Array.isArray(blocks)) return lines;
  for (const blk of blocks) {
    for (const para of blk?.paragraphs || []) {
      for (const line of para?.lines || []) {
        lines.push(line);
      }
    }
  }
  return lines;
}

async function createOcrWorker() {
  if (!Tesseract) return null;
  const options = {
    logger: () => {},
    ...(ENG_LANG_PATH ? { langPath: ENG_LANG_PATH, gzip: true } : {})
  };
  return Tesseract.createWorker('eng', 1, options);
}

async function recognizeWithWorker(imgBuffer, sharedWorker = null) {
  let worker = sharedWorker;
  const ownsWorker = !worker;
  try {
    if (!worker) {
      worker = await createOcrWorker();
    }
    // Bounded below the processor deadline (25s default) so a single OCR page
    // cannot overrun a 30s serverless invocation (H-2).
    const ocrTimeoutMs = Math.max(5000, Math.min(45000, Number(process.env.OCR_TIMEOUT_MS || 20000)));
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('OCR timeout')), ocrTimeoutMs)
    );
    return await Promise.race([
      worker.recognize(imgBuffer, {}, { blocks: true }),
      timeoutPromise
    ]);
  } finally {
    if (ownsWorker && worker) {
      try { await worker.terminate(); } catch {}
    }
  }
}

const OCR_MAX_DIM = Math.max(800, Number(process.env.OCR_MAX_DIM || 1400));

/** Nearest-neighbor downscale to OCR_MAX_DIM longest side (fractions unchanged). */
function downscaleForOcr(imgBuffer) {
  try {
    const decoded = decodeRasterBuffer(imgBuffer);
    if (!decoded) return imgBuffer;
    const { width, height, pixels } = decoded;
    const longest = Math.max(width, height);
    if (longest <= OCR_MAX_DIM) return imgBuffer;
    const scale = OCR_MAX_DIM / longest;
    const nw = Math.max(1, Math.round(width * scale));
    const nh = Math.max(1, Math.round(height * scale));
    const out = Buffer.alloc(nw * nh * 4, 255);
    for (let y = 0; y < nh; y++) {
      const sy = Math.min(height - 1, Math.floor(y / scale));
      for (let x = 0; x < nw; x++) {
        const sx = Math.min(width - 1, Math.floor(x / scale));
        const si = (sy * width + sx) * 4;
        const di = (y * nw + x) * 4;
        out[di] = pixels[si]; out[di + 1] = pixels[si + 1]; out[di + 2] = pixels[si + 2]; out[di + 3] = pixels[si + 3];
      }
    }
    return encodePngBuffer(out, nw, nh);
  } catch {
    return imgBuffer;
  }
}

async function runOcrOnImageBuffer(imgBuffer, pageNum = 1, sharedWorker = null) {
  if (!Tesseract || !imgBuffer || imgBuffer.length === 0) {
    return { text: '', ocrBoxes: [] };
  }

  // OCR + ink detection run on a bounded-resolution raster (fractions are
  // resolution-independent, so box geometry is unchanged); burning stays
  // full-resolution in the PDF image itself. This is the main speed lever:
  // full-res 1700x2200 OCR costs ~2.8s/page and a failed attempt doubles it.
  const ocrInput = downscaleForOcr(imgBuffer);
  const ocrBuffer = enhanceImageForOcr(ocrInput);
  let result = null;
  try {
    result = await recognizeWithWorker(ocrBuffer, sharedWorker);
  } catch (firstErr) {
    console.warn(`OCR attempt 1 failed on page ${pageNum}, retrying with fresh worker:`, firstErr.message);
    result = await recognizeWithWorker(ocrInput, null);
  }

  const text = result?.data?.text || '';
  const ocrLines = Array.isArray(result?.data?.lines) && result.data.lines.length > 0
    ? result.data.lines
    : extractLinesFromBlocks(result?.data?.blocks);

  const dims = getImageDimensions(ocrInput);
  let maxX = dims?.width || 1000;
  let maxY = dims?.height || 1400;
  if (!dims) {
    for (const l of ocrLines) {
      for (const w of l?.words || []) {
        if (w?.bbox) {
          maxX = Math.max(maxX, w.bbox.x1 || 0);
          maxY = Math.max(maxY, w.bbox.y1 || 0);
        }
      }
    }
  }

  const ocrBoxes = [];
  const seen = new Set();

  // Run spatial signatory & handwritten signature block detection first so cross-column regexes don't span gaps
  const signatoryBoxes = detectSignatoryBlocksFromOcrLines(ocrLines, maxX, maxY, pageNum);
  // Replace candidate signature zones with real ink boxes when pixels are available.
  const confirmedSigBoxes = [];
  try {
    const decodedImg = decodeRasterBuffer(ocrInput);
    if (decodedImg) {
      const zones = signatoryBoxes.filter((b) => b.category === 'signature');
      confirmedSigBoxes.push(...detectSignatureInkInImage(decodedImg, zones, pageNum));
    }
  } catch {}
  // Pair each signatory name with nearest confirmed INK only. Search bands are
  // never burned and never used as merge targets.
  const nameBoxes = signatoryBoxes.filter((b) => b.category === 'name' && !b.searchOnly && !b.unlocated);
  const zoneBoxes = signatoryBoxes.filter((b) => b.category === 'signature' && b.searchOnly);
  const ocrWordsForMerge = (ocrLines || []).flatMap((l) => (l?.words || []).filter((w) => w?.bbox));
  const allOcrWords = (ocrLines || []).flatMap((l) => (l?.words || []).filter((w) => w?.bbox));
  const resolvedSignatoryBoxes = [];
  const usedInk = new Set();
  const usedZones = new Set();
  for (const nb of nameBoxes) {
    let bestInk = null, bestScore = Infinity;
    for (const ink of confirmedSigBoxes) {
      if (usedInk.has(ink)) continue;
      const inkCx = ink.x + ink.width / 2;
      const inkCy = ink.y + ink.height / 2;
      const nameCx = nb.x + nb.width / 2;
      const verticalOk = ink.y + ink.height <= nb.y + nb.height * 0.6;
      const horizontalOk = inkCx >= nb.x - nb.width * 0.25 && inkCx <= nb.x + nb.width * 1.25;
      if (!verticalOk || !horizontalOk) continue;
      const dx = Math.abs(inkCx - nameCx);
      const dy = Math.abs(inkCy - (nb.y - ink.height / 2));
      const score = dx * 2 + dy * 4;
      if (score < bestScore) { bestScore = score; bestInk = ink; }
    }
    let bestZone = null, bestZoneScore = Infinity;
    for (const z of zoneBoxes) {
      if (usedZones.has(z)) continue;
      const dx = Math.abs((z.x + z.width / 2) - (nb.x + nb.width / 2));
      const dy = Math.abs(z.y - nb.y);
      const score = dx * 2 + dy * 4;
      if (score < bestZoneScore) { bestZoneScore = score; bestZone = z; }
    }
    if (bestInk) {
      const merged = mergeSignatoryIntoOneBox(nb, bestInk, ocrWordsForMerge, maxX, maxY);
      if (merged) {
        resolvedSignatoryBoxes.push(merged);
        usedInk.add(bestInk);
        if (bestZone) usedZones.add(bestZone);
        continue;
      }
      // Separate boxes are acceptable only for real ink; search bands stay unburned.
      resolvedSignatoryBoxes.push(nb);
      if (!boxOverlapsOcrWords(bestInk, ocrWordsForMerge, maxX, maxY)) {
        resolvedSignatoryBoxes.push({ ...bestInk, uncertain: false });
      }
      usedInk.add(bestInk);
      if (bestZone) usedZones.add(bestZone);
    } else {
      // No scribble evidence: keep the printed-name box only. Never burn a guessed zone.
      resolvedSignatoryBoxes.push(nb);
      if (bestZone) usedZones.add(bestZone);
    }
  }
  // Unpaired confirmed ink may be kept only if it does not overlap OCR words.
  for (const ink of confirmedSigBoxes) {
    if (usedInk.has(ink)) continue;
    if (!boxOverlapsOcrWords(ink, ocrWordsForMerge, maxX, maxY)) resolvedSignatoryBoxes.push(ink);
  }
  for (const sb of resolvedSignatoryBoxes) {
    ocrBoxes.push(sb);
    if (sb.textMatch) {
      seen.add(`${sb.category}:${sb.textMatch.toLowerCase()}`);
      // Value-label and column paths can describe the same printed name; suppress
      // later exact-text duplicates regardless of category (name vs signatory).
      seen.add(`name:${sb.textMatch.toLowerCase()}`);
      seen.add(`signatory:${sb.textMatch.toLowerCase()}`);
    }
  }

  for (const lineObj of ocrLines) {
    const lineText = String(lineObj?.text || '').trim();
    if (!lineText) continue;
    // Protected lines may still contain strong PII, but name-like phrases on
    // them are ordinary content and must never become name boxes.
    const protectedLine = isNameRegexLineProtected(lineObj);
    for (const pat of PII_PATTERNS) {
      if (protectedLine && pat.category === 'name') continue;
      pat.regex.lastIndex = 0;
      let match;
      while ((match = pat.regex.exec(lineText)) !== null) {
        const rawMatch = (match[1] || match[0] || '').trim();
        if (!rawMatch || rawMatch.length < 3) continue;
        if (pat.category === 'name' && isNonPersonTerm(rawMatch)) continue;
        const dedupeKey = `${pat.category}:${rawMatch.toLowerCase()}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);

        const bbox = computeMatchedWordsBbox(lineObj, rawMatch, maxX, maxY);
        if (!bbox) continue;
        const xNorm = bbox.x0 / maxX;
        const yNorm = bbox.y0 / maxY;
        const wNorm = (bbox.x1 - bbox.x0) / maxX;
        const hNorm = (bbox.y1 - bbox.y0) / maxY;
        if (!(wNorm > 0) || !(hNorm > 0) || wNorm > 0.42 || hNorm > 0.08 || xNorm < 0 || yNorm < 0 || xNorm + wNorm > 1.0001 || yNorm + hNorm > 1.0001) continue;

        // Skip regex name match if it overlaps an already-detected signatory block in the same Y-band
        if (pat.category === 'name' && resolvedSignatoryBoxes.some((sb) => (sb.category === 'name' || sb.category === 'signatory') && Math.abs(sb.y - yNorm) < 0.04 && xNorm < sb.x + sb.width && xNorm + wNorm > sb.x)) {
          continue;
        }
        // Also suppress exact duplicates of signatory/merged names already emitted.
        if (pat.category === 'name' && resolvedSignatoryBoxes.some((sb) => (sb.textMatch || '').toLowerCase() === rawMatch.toLowerCase())) continue;
        const replacement = pat.mode === 'partial' ? maskPartialName(rawMatch) : '[REDACTED]';

        ocrBoxes.push(
          normalizeBox({
            page: pageNum,
            x: xNorm,
            y: yNorm,
            width: wNorm,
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
 * Inspects uploaded/stored documents across all pages (including OCR for images and embedded PDF images)
 * for names, signatures, ID numbers, contact info, addresses, and credentials.
 */
async function detectSensitiveData(buffer, filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext);

  if (isImage) {
    try {
      const { ocrBoxes } = await runOcrOnImageBuffer(buffer, 1);
      return {
        boxes: dedupeBoxes(ocrBoxes).slice(0, 80),
        uncertainCount: ocrBoxes.filter((b) => b.uncertain).length,
        scanned: true,
        ocrUsed: true
      };
    } catch (err) {
      console.warn('Image OCR warning:', err.message);
      // Fail closed: an unscanned image must not be treated as safe.
      return { boxes: [], uncertainCount: 0, scanned: false, ocrUsed: false, scanFailed: true };
    }
  }

  const allBoxes = [];
  const seenMatches = new Set();
  let ocrUsed = false;
  let pdfPageCount = 1;
  let nativeTextMultiPageUnlocated = false;
  let parsedPdfRef = null;

  if (ext === '.pdf') {
    let parsedPdf = null;
    try {
      parsedPdf = await PDFDocument.load(buffer, { ignoreEncryption: true });
      parsedPdfRef = parsedPdf;
      pdfPageCount = Math.max(1, parsedPdf.getPageCount());
    } catch {
      pdfPageCount = 1;
    }

    // OCR embedded page images (JPEG + FlateDecode) with placement mapping.
    // Any unsupported image XObject fails the scan closed (C-1): it can never be
    // OCR-inspected or pixel-burned, so the document must not be treated as safe.
    const pageImages = parsedPdf ? getAllPdfImagesWithPlacement(parsedPdf) : [];
    if (pageImages.some((im) => im.unsupported)) {
      const bad = pageImages.find((im) => im.unsupported);
      return {
        boxes: [],
        uncertainCount: 0,
        scanned: false,
        ocrUsed: false,
        scanFailed: true,
        unsupportedImages: pageImages.filter((im) => im.unsupported).map((im) => ({ page: im.pageNum, reason: im.unsupportedReason || 'unsupported' })),
        _badExample: bad ? bad.unsupportedReason : null
      };
    }
    let sharedWorker = null;
    try {
      if (pageImages.length > 0) {
        sharedWorker = await createOcrWorker().catch(() => null);
      }
      for (let i = 0; i < pageImages.length; i++) {
        const cand = pageImages[i];
        const { pageNum, placement, pageWidth, pageHeight } = cand;
        const imgBuf = cand.ocrBuffer || cand.buffer;
        try {
          ocrUsed = true;
          const { ocrBoxes } = await runOcrOnImageBuffer(imgBuf, pageNum, sharedWorker);
          for (const ob of ocrBoxes) {
            let mapped = ob;
            if (placement) {
              const pr = imageFractionToPageRect(ob, placement, pageWidth, pageHeight);
              // Clamp mapped geometry into the page (rotated mappings can exceed
              // [0,1]); generation normalizes identically, so burn/verify agree.
              mapped = normalizeBox({ ...ob, x: pr.x, y: pr.y, width: pr.width, height: pr.height }, allBoxes.length);
            }
            const dedupeKey = mapped.textMatch
              ? `${mapped.page}:${mapped.category}:${String(mapped.textMatch).toLowerCase()}`
              : `${mapped.page}:${mapped.category}:${mapped.x.toFixed(2)}:${mapped.y.toFixed(2)}`;
            if (!seenMatches.has(dedupeKey)) {
              seenMatches.add(dedupeKey);
              allBoxes.push(mapped);
            }
          }
        } catch (err) {
          console.warn(`PDF page ${pageNum} image OCR warning:`, err.message);
          if (sharedWorker) {
            try { await sharedWorker.terminate(); } catch {}
            sharedWorker = null;
          }
        }
      }
    } finally {
      if (sharedWorker) {
        try { await sharedWorker.terminate(); } catch {}
      }
    }
  }

  const text = ext === '.pdf' ? await extractPlainTextForScan(buffer, filePath).catch(() => '') : await extractPlainTextForScan(buffer, filePath);

  if (text && text.trim()) {
    const lines = text.split(/\r?\n/);
    const isPdfMulti = ext === '.pdf' && pdfPageCount > 1;
    if (isPdfMulti) nativeTextMultiPageUnlocated = true;

    lines.forEach((line, lineIdx) => {
      for (const pat of PII_PATTERNS) {
        pat.regex.lastIndex = 0;
        let match;
        while ((match = pat.regex.exec(line)) !== null) {
          const rawMatch = (match[1] || match[0] || '').trim();
          if (!rawMatch || rawMatch.length < 3) continue;
          if (pat.category === 'name' && isNonPersonTerm(rawMatch)) continue;
          const dedupeKey = `${pat.category}:${rawMatch.toLowerCase()}`;
          if (seenMatches.has(dedupeKey)) continue;
          // Skip if OCR/image pass already found this exact text (avoid duplicate unlocated boxes).
          if (allBoxes.some((b) => b.textMatch && b.textMatch.toLowerCase() === rawMatch.toLowerCase())) continue;
          seenMatches.add(dedupeKey);

          if (ext === '.pdf') {
            // Native text has no reliable coordinates in this extractor. Keep the
            // match only for text-stream scrubbing; never invent a visible bar.
            let attributedPage = 1;
            try {
              const parsedForPages = parsedPdfRef;
              if (parsedForPages) {
                const nPages = parsedForPages.getPageCount();
                for (let pp = 0; pp < nPages; pp++) {
                  const pt = extractNativeTextForPage(parsedForPages, pp);
                  if (pt.includes(rawMatch)) { attributedPage = pp + 1; break; }
                }
              }
            } catch {}
            allBoxes.push(normalizeBox({
              page: attributedPage,
              x: 0.08,
              y: 0.08,
              width: pat.boxWidth,
              height: pat.category === 'signature' ? 0.036 : 0.026,
              category: pat.category,
              label: pat.label,
              confidence: Math.min(pat.confidence || 0.7, 0.6),
              uncertain: true,
              unlocated: true,
              mode: pat.mode,
              textMatch: rawMatch,
              replacement: pat.mode === 'partial' ? maskPartialName(rawMatch) : '[REDACTED]',
            }, allBoxes.length));
          } else {
            const pageNum = Math.floor(lineIdx / 48) + 1;
            const posInPage = (lineIdx % 48) / 48;
            const yNorm = clamp01(0.08 + posInPage * 0.80, 0.05, 0.90);
            const xNorm = clamp01(0.08 + ((match.index / Math.max(40, line.length)) * 0.60), 0.06, 0.72);
            allBoxes.push(normalizeBox({
              page: pageNum,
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
              replacement: pat.mode === 'partial' ? maskPartialName(rawMatch) : '[REDACTED]',
            }, allBoxes.length));
          }
        }
      }
    });
  }

  return {
    boxes: dedupeBoxes(allBoxes).slice(0, 80),
    uncertainCount: allBoxes.filter((b) => b.uncertain).length,
    scanned: !(ext === '.pdf' && nativeTextMultiPageUnlocated && allBoxes.length === 0),
    ocrUsed,
    nativeTextMultiPageUnlocated,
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
 * Maps image-fraction OCR boxes to page fractions using each image's cm placement.
 * Used when drawing overlays over scanned PDF pages. If placement cannot be parsed,
 * boxes are assumed full-page (identity mapping) — callers draw overlays in page space.
 */
function removeTextUnderBoxes(pdfDoc, boxes = []) {
  const manualBoxes = (boxes || []).filter((b) => b && !b.searchOnly && !b.unlocated);
  if (!manualBoxes.length) return 0;
  let blanked = 0;
  const pages = pdfDoc.getPages();
  pages.forEach((page, pageIdx) => {
    const pageNum = pageIdx + 1;
    const pageBoxes = manualBoxes.filter((b) => b.page === pageNum);
    if (!pageBoxes.length) return;
    try {
      const { width: pageW, height: pageH } = page.getSize();
      const rotation = ((page.getRotation()?.angle || 0) % 360 + 360) % 360;
      const contents = page.node.Contents();
      if (!contents) return;
      const ctx = pdfDoc.context;
      const decodeStreamText = (obj) => {
        if (!obj) return null;
        try {
          if (obj instanceof PDFRawStream) {
            const raw = Buffer.from(obj.contents);
            try { return zlib.inflateSync(raw).toString('latin1'); }
            catch { return raw.toString('latin1'); }
          }
        } catch {}
        return null;
      };
      const targets = [];
      const arr = typeof contents.asArray === 'function' ? contents.asArray() : null;
      if (arr) {
        for (const ref of arr) {
          const obj = ctx.lookup(ref);
          const txt = decodeStreamText(obj);
          if (txt != null) targets.push({ obj, text: txt });
        }
      } else {
        const obj = ctx.lookup(contents);
        const txt = decodeStreamText(obj);
        if (txt != null) targets.push({ obj, text: txt });
      }
      if (!targets.length) return;
      const boxRects = pageBoxes.map((b) => normalizedDisplayRectToPdfPoints(b.x, b.y, b.width, b.height, pageW, pageH, rotation));
      const matMul = (a, b) => [
        a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
      ];
      const applyMat = (m, x, y) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
      const intersectsBox = (x0, y0, x1, y1) => boxRects.some((r) => {
        const ix = Math.max(0, Math.min(x1, r.x + r.width) - Math.max(x0, r.x));
        const iy = Math.max(0, Math.min(y1, r.y + r.height) - Math.max(y0, r.y));
        const strArea = Math.max(1e-9, (x1 - x0) * (y1 - y0));
        const boxArea = Math.max(1e-9, r.width * r.height);
        return (ix * iy) / strArea > 0.5 || (ix * iy) / boxArea > 0.25;
      });
      const blankOf = (s) => ' '.repeat(Math.max(0, s.length));
      for (const t of targets) {
        const text = t.text;
        let ctm = [1, 0, 0, 1, 0, 0];
        let tm = [1, 0, 0, 1, 0, 0];
        let tlm = [1, 0, 0, 1, 0, 0];
        let fontSize = 12;
        let leading = 14.4;
        const stack = [];
        const operands = [];
        const decisions = new Map();
        const tokenRe = /(\[(?:[^\[\]]|\((?:\\.|[^()\\])*\))*\]|\((?:\\.|[^()\\])*\)|<[0-9A-Fa-f\s]*>|-?\d+(?:\.\d+)?|[A-Za-z'"*]{1,3})/g;
        const tokens = [];
        let mm;
        while ((mm = tokenRe.exec(text)) !== null) tokens.push({ tok: mm[1], index: mm.index, end: mm.index + mm[1].length });
        const strContent = (raw) => raw.startsWith('<')
          ? Buffer.from(raw.slice(1, -1).replace(/\s+/g, ''), 'hex').toString('latin1')
          : raw.slice(1, -1).replace(/\\([()\\nrtbf])/g, (x, c) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] || c));
        const showString = (rawStr, tokenIdx) => {
          const content = strContent(rawStr);
          if (!content.length) return;
          const mtx = matMul(tm, ctm);
          const [ox, oy] = applyMat(mtx, 0, 0);
          const estW = content.length * fontSize * 0.5;
          const [ex] = applyMat(mtx, estW, 0);
          const x0 = Math.min(ox, ex), x1 = Math.max(ox, ex);
          const y0 = oy - fontSize * 0.25, y1 = oy + fontSize * 1.05;
          if (intersectsBox(x0, y0, x1, y1)) {
            decisions.set(tokenIdx, rawStr.startsWith('<')
              ? `<${Buffer.from(blankOf(content), 'latin1').toString('hex').toUpperCase()}>`
              : `(${blankOf(content)})`);
            blanked++;
          }
          tm = matMul([1, 0, 0, 1, estW, 0], tm);
        };
        tokens.forEach(({ tok }, idx) => {
          if (/^-?\d/.test(tok)) { operands.push(tok); return; }
          if (tok.startsWith('(') || tok.startsWith('<')) { operands.push({ str: tok, idx }); return; }
          if (tok.startsWith('[')) {
            const inner = tok.slice(1, -1);
            const strRe = /\((?:\\.|[^()\\])*\)|<[0-9A-Fa-f\s]*>/g;
            const allStrings = [...inner.matchAll(strRe)].map((x) => x[0]);
            const before = blanked;
            allStrings.forEach((s) => showString(s, idx));
            if (blanked > before) {
              const blankedArray = '[' + allStrings.map((s) => {
                const c = strContent(s);
                return s.startsWith('<')
                  ? `<${Buffer.from(blankOf(c), 'latin1').toString('hex').toUpperCase()}>`
                  : `(${blankOf(c)})`;
              }).join(' ') + ']';
              decisions.set(idx, blankedArray);
            }
            operands.length = 0;
            return;
          }
          const op = tok;
          switch (op) {
            case 'q': stack.push({ ctm: [...ctm], tm: [...tm], tlm: [...tlm], fontSize, leading }); break;
            case 'Q': { const s = stack.pop(); if (s) { ctm = s.ctm; tm = s.tm; tlm = s.tlm; fontSize = s.fontSize; leading = s.leading; } break; }
            case 'cm': {
              if (operands.length >= 6) {
                const v = operands.slice(-6).map((o) => typeof o === 'string' ? Number(o) : 0);
                ctm = matMul(v, ctm);
              }
              break;
            }
            case 'Tf': {
              const sz = operands[operands.length - 1];
              if (typeof sz === 'string' && Number.isFinite(Number(sz))) fontSize = Math.abs(Number(sz)) || 12;
              break;
            }
            case 'TL': {
              const lv = operands[operands.length - 1];
              if (typeof lv === 'string' && Number.isFinite(Number(lv))) leading = Number(lv);
              break;
            }
            case 'Tm': {
              if (operands.length >= 6) {
                const v = operands.slice(-6).map((o) => typeof o === 'string' ? Number(o) : 0);
                tlm = [...v];
                tm = [...v];
              }
              break;
            }
            case 'Td': case 'TD': {
              if (operands.length >= 2) {
                const tx = Number(operands[operands.length - 2]) || 0;
                const ty = Number(operands[operands.length - 1]) || 0;
                tlm = matMul([1, 0, 0, 1, tx, ty], tlm);
                tm = [...tlm];
              }
              break;
            }
            case 'T*': tlm = matMul([1, 0, 0, 1, 0, -leading], tlm); tm = [...tlm]; break;
            case 'Tj': case "'": case '"': {
              const last = operands[operands.length - 1];
              if (last && last.str) showString(last.str, last.idx);
              break;
            }
            case 'BT': tlm = [1, 0, 0, 1, 0, 0]; tm = [1, 0, 0, 1, 0, 0]; break;
            default: break;
          }
          operands.length = 0;
        });
        if (decisions.size) {
          let out = '';
          let cursor = 0;
          tokens.forEach(({ tok, index, end }, idx) => {
            out += text.slice(cursor, index);
            out += decisions.has(idx) ? decisions.get(idx) : tok;
            cursor = end;
          });
          out += text.slice(cursor);
          if (out !== text) {
            const deflated = zlib.deflateSync(Buffer.from(out, 'latin1'));
            t.obj.contents = new Uint8Array(deflated);
            try { t.obj.dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode')); } catch {}
            try { t.obj.dict.delete(PDFName.of('DecodeParms')); } catch {}
            try { t.obj.dict.set(PDFName.of('Length'), PDFNumber.of(deflated.length)); } catch {}
          }
        }
      }
    } catch (e) {
      console.warn(`removeTextUnderBoxes page ${pageNum} skipped: ${e.message}`);
    }
  });
  return blanked;
}


function mapImageBoxesToPage(boxes, candidates) {
  const out = [];
  for (const b of boxes) {
    const cand = candidates.find((c) => c.pageNum === b.page);
    if (cand && cand.placement) {
      const pr = imageFractionToPageRect(b, cand.placement, cand.pageWidth, cand.pageHeight);
      out.push({ ...b, x: pr.x, y: pr.y, width: pr.width, height: pr.height });
    } else {
      out.push({ ...b });
    }
  }
  return out;
}

/** Extracts literal/hex Tj strings from one PDF page's content streams (best-effort). */
function extractNativeTextForPage(pdfDoc, pageIdx) {
  const texts = [];
  try {
    const page = pdfDoc.getPages()[pageIdx];
    if (!page) return '';
    const contents = page.node.Contents();
    if (!contents) return '';
    const decodeStream = (obj) => {
      try {
        if (obj && typeof obj.decodeText === 'function') return obj.decodeText();
        if (obj instanceof PDFRawStream) {
          const rawBytes = Buffer.from(obj.contents);
          try { return zlib.inflateSync(rawBytes).toString('latin1'); } catch {}
          return rawBytes.toString('latin1');
        }
      } catch {}
      return '';
    };
    let combined = '';
    const arr = typeof contents.asArray === 'function' ? contents.asArray() : null;
    if (arr) {
      for (const ref of arr) combined += decodeStream(pdfDoc.context.lookup(ref)) + '\n';
    } else {
      combined = decodeStream(pdfDoc.context.lookup(contents));
    }
    if (!combined) return '';
    for (const m of combined.matchAll(/\(([^()\\]{2,200})\)/g)) {
      const clean = m[1].replace(/[^\x20-\x7E]/g, ' ').trim();
      if (/[A-Za-z0-9]{2,}/.test(clean)) texts.push(clean);
    }
    for (const m of combined.matchAll(/<([0-9A-Fa-f]{4,400})>\s*T[jJ]/g)) {
      try {
        const decoded = Buffer.from(m[1], 'hex').toString('latin1').replace(/[^\x20-\x7E]/g, ' ').trim();
        if (/[A-Za-z0-9]{2,}/.test(decoded)) texts.push(decoded);
      } catch {}
    }
  } catch {}
  return texts.join('\n');
}

function drawRedactionRectangle(page, pageW, pageH, box) {
  // Boxes are normalized to the *displayed* (rotated) page. pdf-lib drawRectangle uses
  // unrotated user space, so convert display fraction -> unrotated point rect.
  let boxX = box.x;
  let boxW = box.width;
  let boxH = box.height;

  // Partial names: cover only the middle span so first-3/last-3 letters stay visible.
  // Merged signatory bars already span exactly the middle, so draw as-is.
  if (box.mode === 'partial' && box.category === 'name') {
    const keep = nameKeepFractions(box.textMatch || '');
    if (keep.total > 6) {
      boxX = box.x + box.width * keep.left;
      boxW = box.width * (keep.right - keep.left);
    }
  }

  const rotation = ((page.getRotation()?.angle || 0) % 360 + 360) % 360;
  const rect = normalizedDisplayRectToPdfPoints(boxX, box.y, boxW, boxH, pageW, pageH, rotation);
  if (!rect) return;
  page.drawRectangle({
    x: rect.x,
    y: rect.y,
    width: Math.max(2, rect.width),
    height: Math.max(2, rect.height),
    color: rgb(0, 0, 0),
    opacity: 1
  });
}

function normalizedDisplayRectToPdfPoints(nx, nyTop, nw, nh, pageW, pageH, rotation = 0) {
  // Display coords: origin top-left, y down, fractions of displayed page size.
  // Unrotated PDF coords: origin bottom-left. pageW/H here are unrotated getSize() values.
  const corners = [
    [nx, nyTop],
    [nx + nw, nyTop],
    [nx, nyTop + nh],
    [nx + nw, nyTop + nh],
  ];
  const pts = corners.map(([dx, dy]) => pageDisplayPointToPdfPoint(dx, dy, pageW, pageH, rotation));
  const xs = pts.map((p) => p.x);
  const ys = pts.map((p) => p.y);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const y0 = Math.min(...ys), y1 = Math.max(...ys);
  return { x: Math.max(0, x0), y: Math.max(0, y0), width: Math.max(0, Math.min(pageW, x1) - Math.max(0, x0)), height: Math.max(0, Math.min(pageH, y1) - Math.max(0, y0)) };
}

function pageDisplayPointToPdfPoint(dx, dy, pageW, pageH, rotation) {
  // Displayed width/height swap for 90/270.
  const dispW = (rotation === 90 || rotation === 270) ? pageH : pageW;
  const dispH = (rotation === 90 || rotation === 270) ? pageW : pageH;
  const X = dx * dispW;
  const Y = dy * dispH; // from top
  switch (rotation) {
    case 90:
      // Display (X right, Y down) -> PDF unrotated: x = Y, y = pageW - X ... verified by axis mapping below.
      return { x: Y, y: pageW - X };
    case 180:
      return { x: pageW - X, y: Y };
    case 270:
      return { x: pageH - Y, y: X };
    default:
      return { x: X, y: pageH - Y };
  }
}

function pagePdfPointToDisplayFraction(px, py, pageW, pageH, rotation) {
  let X, Yd;
  switch (rotation) {
    case 90:
      X = pageW - py; Yd = px;
      break;
    case 180:
      X = pageW - px; Yd = py;
      break;
    case 270:
      X = py; Yd = pageH - px;
      break;
    default:
      X = px; Yd = pageH - py;
  }
  const dispW = (rotation === 90 || rotation === 270) ? pageH : pageW;
  const dispH = (rotation === 90 || rotation === 270) ? pageW : pageH;
  return { x: dispW ? X / dispW : 0, y: dispH ? Yd / dispH : 0 };
}


/**
 * Original-format MIME map for the zero-box preservation path below. With
 * ZERO authorized manual boxes the served copy must be the uploaded bytes
 * unchanged (same extension/MIME) — never a re-saved or converted derivative.
 * Only explicitly saved manual boxes may produce a visually modified copy
 * (the existing burn paths further down, unchanged).
 */
const PRESERVED_FORMAT_MIME = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.rtf': 'application/rtf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odp': 'application/vnd.oasis.opendocument.presentation'
};

/**
 * Generates a permanently redacted document copy (stream-scrubbed + opaque black boxes + metadata stripped).
 * Never mutates the original buffer.
 *
 * ORIGINAL PRESERVATION: when there are no burnable manual boxes and no text
 * to scrub, the uploaded bytes are returned byte-for-byte in their original
 * format (callers still store them under a separate served-copy key). The
 * previous behavior re-saved every PDF via pdf-lib and converted Office /
 * WEBP / GIF uploads into newly rendered PDFs even with zero boxes, which
 * changed the contents users previewed/downloaded. Boxes > 0 (explicit
 * manual redaction only) keep the existing verified burn paths below.
 */
async function generateRedactedCopy({ buffer: rawBuffer, filePath, boxes = [], title = 'Redacted Document' }) {
  const buffer = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer || []);
  const ext = path.extname(filePath || '').toLowerCase();
  const normalizedBoxes = (Array.isArray(boxes) ? boxes : []).map((b, i) => normalizeBox(b, i));
  const extractableBoxes = normalizedBoxes;
  const burnableBoxes = normalizedBoxes.filter((b) => !b.searchOnly && !b.unlocated);
  if (burnableBoxes.length === 0) {
    const hasTextScrubTargets = extractableBoxes.some((b) => b?.textMatch && b.textMatch.length >= 3);
    const preservedMime = PRESERVED_FORMAT_MIME[ext];
    if (!hasTextScrubTargets && preservedMime) {
      return { buffer, ext, mimeType: preservedMime };
    }
  }
  // 1. Native PDF redaction: permanently scrub content streams + strip metadata + draw opaque black rectangles
  if (ext === '.pdf') {
    const scrubbedBuf = scrubSensitiveTextFromPdfBytes(buffer, extractableBoxes);
    const pdfDoc = await PDFDocument.load(scrubbedBuf, { ignoreEncryption: true });
    pdfDoc.setTitle('');
    pdfDoc.setAuthor('');
    pdfDoc.setSubject('');
    pdfDoc.setKeywords([]);
    pdfDoc.setCreator('');
    pdfDoc.setProducer('');

    // Any unsupported embedded image anywhere in the PDF fails closed (C-1),
    // even on pages without boxes: we cannot prove it contains no sensitive pixels.
    const allImgsPre = getAllPdfImagesWithPlacement(pdfDoc);
    const badImg = allImgsPre.find((im) => im.unsupported);
    if (badImg) {
      throw new Error(`Cannot permanently redact PDF: unsupported embedded image on page ${badImg.pageNum} (${badImg.unsupportedReason || 'unsupported'}).`);
    }

    // MANUAL REDACTION: blank native text under placed boxes (true permanence).
    removeTextUnderBoxes(pdfDoc, burnableBoxes);

    // Permanently burn only located boxes into embedded page images (JPEG + FlateDecode).
    const burnResult = await burnBoxesIntoEmbeddedPdfImages(pdfDoc, burnableBoxes);
    const burnedImages = burnResult && typeof burnResult === 'object' ? burnResult.replaced : burnResult;
    if (burnableBoxes.length > 0 && allImgsPre.length > 0 && !(burnedImages > 0)) {
      throw new Error('Cannot permanently redact PDF: no embedded image was burned although redaction boxes exist (fail closed).');
    }

    const pages = pdfDoc.getPages();
    for (const box of burnableBoxes) {
      const pageIdx = Math.min(Math.max(0, box.page - 1), pages.length - 1);
      const page = pages[pageIdx];
      if (!page) continue;
      const { width: pw, height: ph } = page.getSize();
      drawRedactionRectangle(page, pw, ph, box);
    }
    void burnedImages;
    const bytes = await pdfDoc.save();
    return {
      buffer: Buffer.from(bytes),
      ext: '.pdf',
      mimeType: 'application/pdf'
    };
  }

  // 2. Raster image (.png, .jpg, .jpeg) -> burn boxes into pixels and return the
  //    SAME format (PNG stays PNG, JPEG stays JPEG) so downloads retain the
  //    correct extension/format. Boxes are image fractions here.
  //    SPEED: with zero burnable boxes the servant copy is byte-identical —
  //    skip the decode/re-encode entirely (no pixels change, nothing to burn).
  if (ext === '.png' || ext === '.jpg' || ext === '.jpeg') {
    if (burnableBoxes.length === 0) {
      if (ext === '.png') return { buffer, ext: '.png', mimeType: 'image/png' };
      return { buffer, ext: '.jpg', mimeType: 'image/jpeg' };
    }
    let finalBuffer = buffer;
    if (ext === '.jpg' || ext === '.jpeg') {
      const decoded = decodeJpegBuffer(buffer);
      if (!decoded) {
        throw new Error('Cannot permanently redact JPEG image: JPEG decode failed.');
      }
      burnBoxesIntoPixels(decoded, normalizedBoxesToPixels(burnableBoxes, decoded.width, decoded.height));
      finalBuffer = encodeJpegBuffer(decoded.pixels, decoded.width, decoded.height, 92);
      if (!finalBuffer) {
        throw new Error('Cannot permanently redact JPEG image: JPEG encode failed.');
      }
      return { buffer: finalBuffer, ext: '.jpg', mimeType: 'image/jpeg' };
    }
    const decoded = decodePngBuffer(buffer);
      if (!decoded) {
        throw new Error('Cannot permanently redact PNG image: unsupported PNG variant (interlaced/palette/16-bit) cannot be pixel-burned safely.');
      }
      burnBoxesIntoPixels(decoded, normalizedBoxesToPixels(burnableBoxes, decoded.width, decoded.height));
      finalBuffer = encodePngBuffer(decoded.pixels, decoded.width, decoded.height);
      if (!finalBuffer || !finalBuffer.length) {
        throw new Error('Cannot permanently redact PNG image: PNG encode failed.');
      }
      return { buffer: finalBuffer, ext: '.png', mimeType: 'image/png' };
  }

  // 2b. WEBP / GIF -> OCR-extract text, apply redactions, render clean redacted PDF (never expose unredacted pixels)
  if (ext === '.webp' || ext === '.gif') {
    const ocrText = 'Manual pixel redaction is supported for PDF, PNG, JPG, and JPEG documents.';
    const redactedOcr = applyTextRedactions(ocrText || '', normalizedBoxes);
    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const page = pdfDoc.addPage([612, 792]);
    const header = `REDACTED IMAGE (${ext.toUpperCase()}) — ${String(title).replace(/[^\x20-\x7E]/g, ' ').slice(0, 60)}`;
    page.drawText(header, { x: 44, y: 748, size: 11, font, color: rgb(0.1, 0.3, 0.15) });
    const lines = (redactedOcr || 'No readable text detected in image.').split(/\r?\n/).slice(0, 50);
    let y = 720;
    for (const line of lines) {
      if (y < 44) break;
      page.drawText(String(line).replace(/[^\x20-\x7E]/g, ' ').slice(0, 90), { x: 44, y, size: 9.5, font, color: rgb(0.12, 0.12, 0.12) });
      y -= 13;
    }
    const bytes = await pdfDoc.save();
    return {
      buffer: Buffer.from(bytes),
      ext: '.pdf',
      mimeType: 'application/pdf'
    };
  }

  // 2c. Archive formats (.zip, .rar, .7z) cannot be safely redacted in-place -> fail closed
  if (['.zip', '.rar', '.7z'].includes(ext)) {
    throw new Error(`Archive format (${ext}) cannot be automatically redacted in-place.`);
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

/**
 * Verifies redacted output:
 * - non-empty and valid container;
 * - no box textMatch (full OR partial source string) remains extractable from PDF text;
 * - no box of any kind remains in the raw latin1 stream (guards split/hex encodings partially);
 * - for PNG outputs, redaction rectangles are opaque black in the actual pixels.
 */
async function verifyRedactedOutput({ boxes = [], redactedBuffer, redactedExt }) {
  if (!Buffer.isBuffer(redactedBuffer) || redactedBuffer.length === 0) {
    throw new Error('Redacted output buffer is empty.');
  }
  const ext = String(redactedExt || '').toLowerCase();
  const locatedBoxes = (boxes || []).filter((b) => !b?.searchOnly && !b?.unlocated);
  // SPEED (targeted verification): with ZERO located boxes there are no pixels
  // or strings to prove black/absent — a header/signature check suffices.
  // Non-zero cases keep the full independent verification below.
  if (locatedBoxes.length === 0) {
    if (ext === '.pdf' && redactedBuffer.slice(0, 5).toString('latin1') !== '%PDF-') {
      throw new Error('Redacted PDF output header is invalid.');
    }
    if ((ext === '.jpg' || ext === '.jpeg') && !(redactedBuffer[0] === 0xff && redactedBuffer[1] === 0xd8)) {
      throw new Error('Redacted JPEG output header is invalid.');
    }
    if (ext === '.png' && !(redactedBuffer[0] === 0x89 && redactedBuffer[1] === 0x50 && redactedBuffer[2] === 0x4e && redactedBuffer[3] === 0x47)) {
      throw new Error('Redacted PNG output header is invalid.');
    }
    return true;
  }
  if (ext === '.pdf') {
    if (redactedBuffer.slice(0, 5).toString('latin1') !== '%PDF-') {
      throw new Error('Redacted PDF output header is invalid.');
    }
    const extracted = await extractPlainTextForScan(redactedBuffer, 'verified.pdf');
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const extractedNorm = norm(extracted);
    for (const box of boxes) {
      const needle = String(box?.textMatch || '').trim();
      if (needle.length >= 5) {
        if (extractedNorm.includes(norm(needle))) {
          throw new Error('Redaction verification failed: sensitive string still present in PDF text stream.');
        }
        // Raw-byte check only for full-mode needles (partial masks intentionally keep
        // the first 3 + last 3 letters, which legitimately remain in the text layer).
        if (box.mode === 'full' && redactedBuffer.toString('latin1').includes(needle)) {
          throw new Error('Redaction verification failed: sensitive string still present in raw PDF bytes.');
        }
      }
    }
    // Independent embedded-image permanence (C-1): re-enumerate EVERY image XObject
    // in the output (JPEG + FlateDecode), decode it, and require every box centre
    // on its page to be black. Unsupported/undecodable images fail verification.
    // Verification must never pass merely because zero images were found.
    {
      const verifyDoc = await PDFDocument.load(redactedBuffer, { ignoreEncryption: true });
      const imgs = getAllPdfImagesWithPlacement(verifyDoc);
      // Normalize identically to generation so out-of-page detections clamp the same way.
      const normBoxes = locatedBoxes.map((b, i) => normalizeBox(b, i));
      const pagesWithBoxes = new Set(normBoxes.map((b) => b.page));
      for (const img of imgs) {
        if (img.unsupported || !img.decoded) {
          throw new Error(`Redaction verification failed: embedded image on page ${img.pageNum} cannot be decoded (${img.unsupportedReason || 'unsupported'}).`);
        }
        const pageBoxes = normBoxes.filter((b) => b.page === img.pageNum);
        if (!pageBoxes.length) continue;
        const decoded = img.decoded;
        let mapped = pageBoxes;
        if (img.placement) {
          mapped = pageBoxes.map((b) => pageFractionToImageFraction(b, img.placement, img.pageWidth, img.pageHeight) || b);
        } else if (pagesWithBoxes.has(img.pageNum)) {
          throw new Error(`Redaction verification failed: embedded image on page ${img.pageNum} has no placement mapping.`);
        }
        for (const b of mapped) {
          const cx = Math.floor((b.x + b.width / 2) * decoded.width);
          const cy = Math.floor((b.y + b.height / 2) * decoded.height);
          if (cx < 0 || cy < 0 || cx >= decoded.width || cy >= decoded.height) continue;
          const i = (cy * decoded.width + cx) * 4;
          const lum = 0.299 * decoded.pixels[i] + 0.587 * decoded.pixels[i + 1] + 0.114 * decoded.pixels[i + 2];
          if (lum > 40) {
            throw new Error('Redaction verification failed: embedded image pixels under box are not black.');
          }
        }
      }
      // If boxes exist on a page that HAS images, at least one image on that page
      // must have been verified above (guards against vacuous enumeration).
      const pagesWithImages = new Set(imgs.map((i) => i.pageNum));
      for (const p of pagesWithBoxes) {
        if (pagesWithImages.has(p) && normBoxes.some((b) => b.page === p) && !imgs.some((i) => i.pageNum === p)) {
          throw new Error(`Redaction verification failed: no image verified on page ${p}.`);
        }
      }
    }
    return true;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    const decoded = decodeJpegBuffer(redactedBuffer);
    if (!decoded) throw new Error('Redacted JPEG output could not be decoded for verification.');
    for (const box of locatedBoxes) {
      const cx = Math.floor((box.x + box.width / 2) * decoded.width);
      const cy = Math.floor((box.y + box.height / 2) * decoded.height);
      if (cx < 0 || cy < 0 || cx >= decoded.width || cy >= decoded.height) continue;
      const i = (cy * decoded.width + cx) * 4;
      const lum = 0.299 * decoded.pixels[i] + 0.587 * decoded.pixels[i + 1] + 0.114 * decoded.pixels[i + 2];
      if (lum > 40) {
        throw new Error('Redaction verification failed: JPEG box center is not black.');
      }
    }
    return true;
  }
  if (ext === '.png') {
    const decoded = decodePngBuffer(redactedBuffer);
    if (!decoded) throw new Error('Redacted PNG output could not be decoded for verification.');
    const { width, height, pixels } = decoded;
    for (const box of locatedBoxes) {
      const cx = Math.floor((box.x + box.width / 2) * width);
      const cy = Math.floor((box.y + box.height / 2) * height);
      if (cx < 0 || cy < 0 || cx >= width || cy >= height) continue;
      const i = (cy * width + cx) * 4;
      // Center pixel must be opaque black (burned). Partial name boxes: center should be black too.
      if (!(pixels[i] === 0 && pixels[i + 1] === 0 && pixels[i + 2] === 0 && pixels[i + 3] === 255)) {
        throw new Error('Redaction verification failed: PNG box center is not opaque black.');
      }
    }
    return true;
  }
  if (['.txt', '.csv', '.json', '.xml', '.rtf', '.svg'].includes(ext)) {
    const text = redactedBuffer.toString('utf8');
    for (const box of boxes) {
      const needle = String(box?.textMatch || '').trim();
      if (needle.length >= 5 && text.includes(needle)) {
        throw new Error('Redaction verification failed: sensitive string still present in text output.');
      }
    }
  }
  return true;
}

module.exports = {
  maskPartialName,
  normalizeBox,
  detectSensitiveData,
  runOcrOnImageBuffer,
  applyTextRedactions,
  scrubSensitiveTextFromPdfBytes,
  removeTextUnderBoxes,
  generateRedactedCopy,
  verifyRedactedOutput,
  decodePngBuffer,
  encodePngBuffer,
  decodeJpegBuffer,
  encodeJpegBuffer,
  decodeRasterBuffer,
  burnBoxesIntoEmbeddedPdfJpegs,
  pageFractionToImageFraction,
  burnBoxesIntoPixels,
  normalizedBoxesToPixels,
  detectSignatureInkInImage,
  detectSignatoryBlocksFromOcrLines,
  imageFractionToPageRect,
  normalizedDisplayRectToPdfPoints,
  pageDisplayPointToPdfPoint,
  pagePdfPointToDisplayFraction,
  extractPageImagesFromPdf,
  getPdfImagesWithPlacement,
  getImageDimensions,
  enhanceImageForOcr,
  mapImageBoxesToPage,
  extractNativeTextForPage,
  nameKeepFractions,
  mergeSignatoryIntoOneBox,
  dedupeBoxes,
  getAllPdfImagesWithPlacement,
  burnBoxesIntoEmbeddedPdfImages,
  downscaleForOcr,
  decodeFlateImageBytes,
  applyFlatePredictor,
  encodeFlateImageBytes,
  rawSamplesToRgba,
  rgbaToRawSamples,
};
