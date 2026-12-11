const path = require('path');
const zlib = require('zlib');
const mammoth = require('mammoth');
const XLSX = require('xlsx');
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
      const wb = XLSX.read(buffer, { type: 'buffer' });
      return wb.SheetNames.map((name) => {
        const ws = wb.Sheets[name];
        return `--- ${name} ---\n${XLSX.utils.sheet_to_csv(ws)}`;
      }).join('\n\n');
    }
    if (ext === '.pptx') {
      const slides = await extractPptxSlides(buffer);
      return slides.map((s) => `Slide ${s.slideNumber}: ${s.lines.join(' ')}`).join('\n');
    }
    if (ext === '.odt' || ext === '.odp') {
      return await extractOdfText(buffer, ext);
    }
    if (ext === '.pdf') {
      // Extract both uncompressed text literals and FlateDecode-compressed PDF content streams (parentheses + hex Tj)
      const latin = buffer.slice(0, 4 * 1024 * 1024).toString('latin1');
      const chunks = [latin];
      for (const m of latin.matchAll(/stream\r?\n([\s\S]*?)\r?\n?endstream/g)) {
        try {
          const inflated = zlib.inflateSync(Buffer.from(m[1], 'latin1')).toString('latin1');
          chunks.push(inflated);
        } catch {
          // Stream may use a different filter or raw data — already covered by chunks[0]
        }
      }
      const combined = chunks.join('\n');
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
    const result = await mammoth.convertToHtml({ buffer });
    const safeHtml = sanitizePreviewHtml(result.value || '<p>Empty document.</p>');
    return { kind: 'html', html: maybeRedact(safeHtml) };
  }
  if (ext === '.doc') {
    // Legacy binary .doc fallback: extract readable ASCII/UTF-16 strings safely
    const raw = buffer.toString('latin1').replace(/[^\x20-\x7E\r\n\t]/g, ' ').replace(/ {3,}/g, ' ').trim();
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 3).slice(0, 500);
    return { kind: 'text', text: maybeRedact(lines.join('\n') || 'Legacy .doc binary preview unavailable; please download to view in Word.') };
  }
  if (ext === '.xls' || ext === '.xlsx' || ext === '.ods') {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const sheets = wb.SheetNames.slice(0, 12).map((name) => {
      const ws = wb.Sheets[name];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' }).slice(0, 500);
      return {
        name,
        rows: rows.map((row) => (Array.isArray(row) ? row.map((cell) => maybeRedact(String(cell ?? ''))) : []))
      };
    });
    return { kind: 'spreadsheet', sheets };
  }
  if (ext === '.csv') {
    const wb = XLSX.read(buffer, { type: 'buffer' });
    const first = wb.SheetNames[0];
    const rows = first ? XLSX.utils.sheet_to_json(wb.Sheets[first], { header: 1, defval: '' }).slice(0, 1000) : [];
    return {
      kind: 'spreadsheet',
      sheets: [{
        name: 'CSV Data',
        rows: rows.map((row) => (Array.isArray(row) ? row.map((cell) => maybeRedact(String(cell ?? ''))) : []))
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
  buildDocumentPreviewPayload
};
