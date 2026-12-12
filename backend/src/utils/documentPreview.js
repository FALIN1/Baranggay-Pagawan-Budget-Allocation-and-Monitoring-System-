const path = require('path');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const mammoth = require('mammoth');
const JSZip = require('jszip');

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function sanitizePreviewHtml(html) {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<(?:iframe|object|embed|form|style)\b[^>]*?(?:\/>|>[\s\S]*?<\/(?:iframe|object|embed|form|style)>)/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(?:href|src)\s*=\s*(?:"\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, 'href="#"');
}

function stripRtfToText(rtf) {
  return String(rtf || '')
    .replace(/\{\\\*[^}]*\}/g, '')
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\line/g, '\n')
    .replace(/\\tab/g, '\t')
    .replace(/\\[a-z]+-?\d*\s?/gi, '')
    .replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

async function extractPptxSlides(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const slideFiles = Object.keys(zip.files)
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
    .sort((a, b) => {
      const na = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
      const nb = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
      return na - nb;
    });

  const slides = [];
  for (let i = 0; i < slideFiles.length; i++) {
    const xml = await zip.files[slideFiles[i]].async('string');
    const matches = [...xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/gi)].map((m) => decodeXmlEntities(m[1]).trim()).filter(Boolean);
    slides.push({
      slideNumber: i + 1,
      title: matches[0] || `Slide ${i + 1}`,
      lines: matches
    });
  }
  return slides;
}

async function extractOdfText(buffer, ext) {
  const zip = await JSZip.loadAsync(buffer);
  const contentFile = zip.files['content.xml'];
  if (!contentFile) return '';
  const xml = await contentFile.async('string');
  const text = decodeXmlEntities(
    xml
      .replace(/<\/text:p>/gi, '\n')
      .replace(/<\/table:table-row>/gi, '\n')
      .replace(/<\/table:table-cell>/gi, '\t')
      .replace(/<[^>]+>/g, ' ')
  );
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function parseCsvRows(csvText, maxRows = 1000) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const text = String(csvText || '').replace(/^\uFEFF/, '');

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      if (rows.length >= maxRows) break;
    } else {
      field += ch;
    }
  }
  if (rows.length < maxRows && (field.length > 0 || row.length > 0)) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function colLettersToIndex(cellRef) {
  const letters = String(cellRef || '').match(/^([A-Z]+)/i)?.[1]?.toUpperCase() || '';
  if (!letters) return -1;
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

function getZipFileInsensitive(zip, targetPath) {
  if (zip.files[targetPath]) return zip.files[targetPath];
  const lower = targetPath.toLowerCase();
  const key = Object.keys(zip.files).find((k) => k.toLowerCase() === lower);
  return key ? zip.files[key] : null;
}

async function parseXlsxSheets(buffer, maxSheets = 12, maxRows = 500) {
  const zip = await JSZip.loadAsync(buffer);

  // 1. Shared strings table
  const sharedStrings = [];
  const ssFile = getZipFileInsensitive(zip, 'xl/sharedStrings.xml');
  if (ssFile) {
    const ssXml = await ssFile.async('string');
    for (const si of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi)) {
      const parts = [...si[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((m) => decodeXmlEntities(m[1]));
      sharedStrings.push(parts.join(''));
    }
  }

  // 2. Map relationship IDs -> worksheet paths
  const relMap = new Map();
  const relsFile = getZipFileInsensitive(zip, 'xl/_rels/workbook.xml.rels');
  if (relsFile) {
    const relsXml = await relsFile.async('string');
    for (const rel of relsXml.matchAll(/<Relationship\b([^>]+)\/?>/gi)) {
      const attrs = rel[1];
      const id = attrs.match(/\bId="([^"]+)"/i)?.[1];
      const target = attrs.match(/\bTarget="([^"]+)"/i)?.[1];
      if (id && target) {
        const normalized = target.replace(/^\/+/, '');
        relMap.set(id, normalized.startsWith('xl/') ? normalized : `xl/${normalized}`);
      }
    }
  }

  // 3. Sheet list from workbook.xml (or fallback to xl/worksheets/sheet*.xml)
  const sheetTargets = [];
  const wbFile = getZipFileInsensitive(zip, 'xl/workbook.xml');
  if (wbFile) {
    const wbXml = await wbFile.async('string');
    for (const sh of wbXml.matchAll(/<sheet\b([^>]+)\/?>/gi)) {
      const attrs = sh[1];
      const name = decodeXmlEntities(attrs.match(/\bname="([^"]+)"/i)?.[1] || `Sheet ${sheetTargets.length + 1}`);
      const rid = attrs.match(/\br:id="([^"]+)"/i)?.[1];
      const target = rid ? relMap.get(rid) : null;
      if (target) sheetTargets.push({ name, path: target });
    }
  }
  if (sheetTargets.length === 0) {
    const fallbackPaths = Object.keys(zip.files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort();
    fallbackPaths.forEach((p, idx) => sheetTargets.push({ name: `Sheet ${idx + 1}`, path: p }));
  }

  const sheets = [];
  for (const { name, path: sheetPath } of sheetTargets.slice(0, maxSheets)) {
    const sheetFile = getZipFileInsensitive(zip, sheetPath);
    if (!sheetFile) continue;
    const xml = await sheetFile.async('string');
    const rows = [];

    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      if (rows.length >= maxRows) break;
      const rowCells = [];
      let nextCol = 0;

      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi)) {
        const attrs = cellMatch[1] || '';
        const body = cellMatch[2] || '';
        const ref = attrs.match(/\br="([^"]+)"/i)?.[1];
        const colIdx = ref ? colLettersToIndex(ref) : nextCol;
        const targetCol = colIdx >= 0 ? Math.min(colIdx, 200) : nextCol;
        nextCol = targetCol + 1;

        const type = attrs.match(/\bt="([^"]+)"/i)?.[1] || 'n';
        let value = '';
        if (type === 'inlineStr') {
          value = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi)].map((m) => decodeXmlEntities(m[1])).join('');
        } else {
          const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/i);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : '';
          if (type === 's') {
            const idx = Number(rawV);
            value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
          } else if (type === 'b') {
            value = rawV === '1' ? 'TRUE' : 'FALSE';
          } else {
            value = rawV;
          }
        }
        while (rowCells.length <= targetCol) rowCells.push('');
        rowCells[targetCol] = value;
      }

      if (rowCells.some((c) => c !== '')) rows.push(rowCells);
    }

    sheets.push({ name, rows });
  }
  return sheets;
}

async function parseOdsSheets(buffer, maxSheets = 12, maxRows = 500) {
  const zip = await JSZip.loadAsync(buffer);
  const contentFile = zip.files['content.xml'];
  if (!contentFile) return [];
  const xml = await contentFile.async('string');
  const sheets = [];

  for (const tbl of xml.matchAll(/<table:table\b([^>]*)>([\s\S]*?)<\/table:table>/gi)) {
    if (sheets.length >= maxSheets) break;
    const name = decodeXmlEntities(tbl[1].match(/\btable:name="([^"]+)"/i)?.[1] || `Sheet ${sheets.length + 1}`);
    const rows = [];
    for (const rMatch of tbl[2].matchAll(/<table:table-row\b[^>]*>([\s\S]*?)<\/table:table-row>/gi)) {
      if (rows.length >= maxRows) break;
      const rowCells = [];
      for (const cMatch of rMatch[1].matchAll(/<table:table-cell\b([^>]*?)(?:\/>|>([\s\S]*?)<\/table:table-cell>)/gi)) {
        const cBody = cMatch[2] || '';
        const textParts = [...cBody.matchAll(/<text:p\b[^>]*>([\s\S]*?)<\/text:p>/gi)]
          .map((m) => decodeXmlEntities(m[1].replace(/<[^>]+>/g, '')).trim())
          .filter(Boolean);
        const officeVal = cMatch[1].match(/\boffice:value="([^"]+)"/i)?.[1] || '';
        const val = textParts.join(' ') || decodeXmlEntities(officeVal);
        const repeat = Math.min(Number(cMatch[1].match(/\btable:number-columns-repeated="(\d+)"/i)?.[1] || '1'), 20);
        for (let k = 0; k < repeat && rowCells.length < 200; k++) {
          rowCells.push(val);
        }
      }
      if (rowCells.some((c) => c !== '')) rows.push(rowCells);
    }
    sheets.push({ name, rows });
  }
  return sheets;
}

function extractLegacyXlsLines(buffer) {
  const raw = buffer.slice(0, 2 * 1024 * 1024).toString('latin1')
    .replace(/[^\x20-\x7E\r\n\t]/g, ' ')
    .replace(/ {3,}/g, ' ')
    .trim();
  return raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 3).slice(0, 500);
}

async function extractSpreadsheetSheets(buffer, ext) {
  if (ext === '.xlsx') return parseXlsxSheets(buffer);
  if (ext === '.ods') return parseOdsSheets(buffer);
  if (ext === '.xls') {
    const lines = extractLegacyXlsLines(buffer);
    return [{ name: 'Sheet1 (Legacy .xls)', rows: lines.map((l) => [l]) }];
  }
  return [];
}

/**
 * Extracts readable plain text from any supported document buffer for PII/signature scanning.
 */
async function extractPlainTextForScan(buffer, filePath) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (!buffer || buffer.length === 0) return '';

  try {
    if (ext === '.txt' || ext === '.csv' || ext === '.json' || ext === '.xml' || ext === '.svg') {
      return buffer.slice(0, 2 * 1024 * 1024).toString('utf8');
    }
    if (ext === '.rtf') {
      return stripRtfToText(buffer.slice(0, 2 * 1024 * 1024).toString('utf8'));
    }
    if (ext === '.docx') {
      const res = await mammoth.extractRawText({ buffer });
      return res.value || '';
    }
    if (ext === '.xlsx' || ext === '.xls' || ext === '.ods') {
      const sheets = await extractSpreadsheetSheets(buffer, ext);
      return sheets.map((sh) => `--- ${sh.name} ---\n${sh.rows.map((r) => r.join(',')).join('\n')}`).join('\n\n');
    }
    if (ext === '.pptx') {
      const slides = await extractPptxSlides(buffer);
      return slides.map((s) => `Slide ${s.slideNumber}: ${s.lines.join(' ')}`).join('\n');
    }
    if (ext === '.odt' || ext === '.odp') {
      return await extractOdfText(buffer, ext);
    }
    if (ext === '.pdf') {
      // Extract text ONLY from actual PDF text content streams (skip binary JPEG/image XObject streams)
      const latin = buffer.slice(0, 8 * 1024 * 1024).toString('latin1');
      const chunks = [];
      for (const m of latin.matchAll(/stream\r?\n([\s\S]*?)\r?\n?endstream/g)) {
        const rawStr = m[1];
        const rawBuf = Buffer.from(rawStr, 'latin1');
        // Skip JPEG / binary image streams
        if (rawBuf.length > 4 && rawBuf[0] === 0xff && rawBuf[1] === 0xd8) continue;
        try {
          const inflated = zlib.inflateSync(rawBuf).toString('latin1');
          if (/\bBT\b|\bT[jJ]\b/.test(inflated)) {
            chunks.push(inflated);
          }
        } catch {
          if (/\bBT\b|\bT[jJ]\b/.test(rawStr) && !/[\x00-\x08\x0E-\x1F]/.test(rawStr.slice(0, 200))) {
            chunks.push(rawStr);
          }
        }
      }
      const combined = chunks.join('\n');
      if (!combined) return '';
      const extracted = [];
      for (const m of combined.matchAll(/\(([^()\\]{2,200})\)/g)) {
        const clean = m[1].replace(/[^\x20-\x7E]/g, ' ').trim();
        if (/[A-Za-z0-9]{2,}/.test(clean)) extracted.push(clean);
      }
      for (const m of combined.matchAll(/<([0-9A-Fa-f]{4,400})>\s*T[jJ]/g)) {
        try {
          const decoded = Buffer.from(m[1], 'hex').toString('latin1').replace(/[^\x20-\x7E]/g, ' ').trim();
          if (/[A-Za-z0-9]{2,}/.test(decoded)) extracted.push(decoded);
        } catch {}
      }
      return extracted.join('\n');
    }
  } catch (err) {
    console.warn(`Text extraction warning for ${ext}:`, err.message);
  }
  return '';
}

/**
 * DOCX preview fidelity: mammoth's simplified HTML drops Word layout
 * (section page size/margins, header/footer, page breaks/pagination,
 * explicit font sizes/colors, underline, paragraph alignment/spacing,
 * table borders/widths, image dimensions). The faithful preview is a
 * separate PDF derivative rendered by LibreOffice headless (the same
 * layout engine family Word users compare against), displayed through the
 * existing pdf.js preview path. The derivative is NEVER stored as the
 * document original/download — it lives only as a cached preview payload
 * (preview_payload) or an ephemeral preview response.
 *
 * Converter resolution (first hit wins):
 *   1. $DOCX_PREVIEW_CONVERTER (absolute path to soffice/libreoffice binary)
 *   2. `soffice` / `libreoffice` on PATH
 *   3. Well-known LibreOffice install locations (Windows/macOS/Linux)
 * If none is available, DOCX preview FAILS LOUDLY (clear error) — there is
 * deliberately no silent fallback to simplified text/HTML.
 *
 * Security/resource rules: conversion runs in an isolated temp dir with a
 * dedicated user-profile dir, headless + no-extension-registry flags,
 * hard timeout, and the temp dir is always removed. The input buffer is
 * written to a temp copy; the stored original object is never touched.
 * Callers must apply authorization + security-blocked checks BEFORE
 * invoking this (preview routes do); blocked documents never reach here.
 */
const DOCX_PREVIEW_TIMEOUT_MS = Math.max(5000, Number(process.env.DOCX_PREVIEW_TIMEOUT_MS || 60000));

function resolveDocxPreviewConverter() {
  const candidates = [];
  const fromEnv = String(process.env.DOCX_PREVIEW_CONVERTER || '').trim();
  if (fromEnv) candidates.push(fromEnv);
  candidates.push('soffice', 'libreoffice');
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files\\LibreOffice\\program\\soffice.exe',
      'C:\\Program Files (x86)\\LibreOffice\\program\\soffice.exe'
    );
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
  } else {
    candidates.push('/usr/bin/soffice', '/usr/bin/libreoffice', '/opt/libreoffice/program/soffice');
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      try { if (fs.existsSync(candidate)) return candidate; } catch { /* keep looking */ }
      continue;
    }
    // Bare name: only honor it when actually resolvable on PATH.
    const onPath = findOnPath(candidate);
    if (onPath) return onPath;
  }
  return null;
}

function findOnPath(name) {
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, name + ext);
      try { if (fs.existsSync(full)) return full; } catch { /* keep looking */ }
    }
  }
  return null;
}

function converterUnavailableError() {
  const err = new Error(
    'DOCX preview is unavailable: no LibreOffice converter is installed on the server ' +
    '(set DOCX_PREVIEW_CONVERTER to the soffice binary path). Download the original DOCX to view it.'
  );
  err.code = 'DOCX_PREVIEW_CONVERTER_UNAVAILABLE';
  err.statusCode = 503;
  return err;
}

function runExecFile(file, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (err.code === 'ENOENT') return reject(converterUnavailableError());
        const detail = String((stderr && stderr.toString()) || (stdout && stdout.toString()) || err.message || err).slice(0, 500);
        const wrapped = new Error(`DOCX preview conversion failed: ${detail}`);
        wrapped.code = 'DOCX_PREVIEW_CONVERSION_FAILED';
        wrapped.cause = err;
        return reject(wrapped);
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Renders DOCX bytes to a faithful PDF preview derivative via LibreOffice
 * headless. Returns a Buffer. Throws (clear error) when no converter is
 * available or conversion fails — callers must surface the error, never a
 * simplified fallback. Input buffer/object is never modified.
 */
async function renderDocxPreviewPdf(buffer) {
  const converter = resolveDocxPreviewConverter();
  if (!converter) {
    throw converterUnavailableError();
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error('DOCX preview conversion failed: empty document.');
    err.code = 'DOCX_PREVIEW_CONVERSION_FAILED';
    err.statusCode = 422;
    throw err;
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bpbams-docx-preview-'));
  try {
    const inputPath = path.join(workDir, 'input.docx');
    const profileDir = path.join(workDir, 'profile');
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(inputPath, buffer);

    // Isolated per-run profile avoids LibreOffice user-profile lock
    // contention under concurrent previews; removed with workDir below.
    const profileArg = process.platform === 'win32'
      ? `-env:UserInstallation=file:///${profileDir.split(path.sep).join('/')}`
      : `-env:UserInstallation=file://${profileDir}`;
    await runExecFile(converter, [
      '--headless',
      '--nologo',
      '--norestore',
      '--nolockcheck',
      profileArg,
      '--convert-to',
      'pdf',
      '--outdir',
      workDir,
      inputPath
    ], DOCX_PREVIEW_TIMEOUT_MS);

    const pdfPath = path.join(workDir, 'input.pdf');
    if (!fs.existsSync(pdfPath)) {
      const err = new Error('DOCX preview conversion failed: converter produced no PDF output.');
      err.code = 'DOCX_PREVIEW_CONVERSION_FAILED';
      err.statusCode = 422;
      throw err;
    }
    const pdfBuffer = fs.readFileSync(pdfPath);
    if (!pdfBuffer.length || pdfBuffer.slice(0, 5).toString('latin1') !== '%PDF-') {
      const err = new Error('DOCX preview conversion failed: converter output is not a valid PDF.');
      err.code = 'DOCX_PREVIEW_CONVERSION_FAILED';
      err.statusCode = 422;
      throw err;
    }
    return pdfBuffer;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
}

function previewRequiresBuffer(filePath, applyRedactionFn = null) {
  const ext = path.extname(filePath || '').toLowerCase();
  if (ext === '.pdf') return false;
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg'].includes(ext)) return false;
  if (ext === '.docx' && !applyRedactionFn && !resolveDocxPreviewConverter()) return false;
  return true;
}

/**
 * Builds a structured, safe preview payload for non-binary or Office documents.
 */
async function buildDocumentPreviewPayload(buffer, filePath, mimeType, applyRedactionFn = null) {
  const ext = path.extname(filePath || '').toLowerCase();
  const maybeRedact = (txt) => (applyRedactionFn ? applyRedactionFn(txt) : txt);

  if (ext === '.pdf') {
    return { kind: 'pdf', mimeType: 'application/pdf' };
  }
  if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.svg'].includes(ext)) {
    return { kind: 'image', mimeType: mimeType || `image/${ext.slice(1)}` };
  }
  if (ext === '.docx') {
    if (applyRedactionFn) {
      // Manual-redaction save path (generateRedactedCopy): unchanged legacy
      // behavior — extract preview text for the redacted-render engine.
      // Display previews NEVER take this branch (applyRedactionFn=null there).
      const result = await mammoth.convertToHtml({ buffer });
      const safeHtml = sanitizePreviewHtml(result.value || '<p>Empty document.</p>');
      return { kind: 'html', html: maybeRedact(safeHtml) };
    }
    // Faithful display preview: LibreOffice-rendered PDF derivative. The
    // payload carries the derivative bytes (base64) so the EXISTING
    // preview_payload cache column needs no migration and re-opens reuse
    // the cached rendering; the frontend renders it via pdf.js exactly
    // like a native PDF preview. Throws on failure (no silent fallback).
    const converter = resolveDocxPreviewConverter();
    if (!converter) {
      return {
        kind: 'docx',
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        derivative: 'docx-client'
      };
    }
    const pdfBuffer = await renderDocxPreviewPdf(buffer);
    return {
      kind: 'pdf',
      mimeType: 'application/pdf',
      derivative: 'docx-pdf',
      pdfBase64: pdfBuffer.toString('base64'),
      pdfSha256: crypto.createHash('sha256').update(pdfBuffer).digest('hex')
    };
  }
  if (ext === '.doc') {
    // Legacy binary .doc fallback: extract readable ASCII/UTF-16 strings safely
    const raw = buffer.toString('latin1').replace(/[^\x20-\x7E\r\n\t]/g, ' ').replace(/ {3,}/g, ' ').trim();
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 3).slice(0, 500);
    return { kind: 'text', text: maybeRedact(lines.join('\n') || 'Legacy .doc binary preview unavailable; please download to view in Word.') };
  }
  if (ext === '.xls' || ext === '.xlsx' || ext === '.ods') {
    const rawSheets = await extractSpreadsheetSheets(buffer, ext);
    const sheets = rawSheets.map((sh) => ({
      name: sh.name,
      rows: sh.rows.map((row) => row.map((cell) => maybeRedact(String(cell ?? ''))))
    }));
    return { kind: 'spreadsheet', sheets };
  }
  if (ext === '.csv') {
    const rows = parseCsvRows(buffer.slice(0, 4 * 1024 * 1024).toString('utf8'), 1000);
    return {
      kind: 'spreadsheet',
      sheets: [{
        name: 'CSV Data',
        rows: rows.map((row) => row.map((cell) => maybeRedact(String(cell ?? ''))))
      }]
    };
  }
  if (ext === '.pptx') {
    const slides = await extractPptxSlides(buffer);
    return {
      kind: 'slides',
      slides: slides.map((s) => ({
        ...s,
        title: maybeRedact(s.title),
        lines: s.lines.map((l) => maybeRedact(l))
      }))
    };
  }
  if (ext === '.odt' || ext === '.odp') {
    const txt = await extractOdfText(buffer, ext);
    return { kind: 'text', text: maybeRedact(txt || 'Empty OpenDocument.') };
  }
  if (ext === '.rtf') {
    const txt = stripRtfToText(buffer.toString('utf8'));
    return { kind: 'text', text: maybeRedact(txt) };
  }
  if (ext === '.txt' || ext === '.xml') {
    return { kind: 'text', text: maybeRedact(buffer.toString('utf8')) };
  }
  if (ext === '.json') {
    try {
      const pretty = JSON.stringify(JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, '')), null, 2);
      return { kind: 'text', text: maybeRedact(pretty) };
    } catch {
      return { kind: 'text', text: maybeRedact(buffer.toString('utf8')) };
    }
  }
  return {
    kind: 'unsupported',
    message: `Inline preview is not available for ${ext || 'this'} files. Use Download to open locally.`
  };
}

module.exports = {
  escapeHtml,
  sanitizePreviewHtml,
  extractPlainTextForScan,
  buildDocumentPreviewPayload,
  previewRequiresBuffer,
  renderDocxPreviewPdf,
  resolveDocxPreviewConverter
};
