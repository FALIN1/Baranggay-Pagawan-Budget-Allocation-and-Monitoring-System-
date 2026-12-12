const path = require('path');
const fs = require('fs');

const DISALLOWED_EXTS = new Set([
  '.exe', '.dll', '.bat', '.cmd', '.sh', '.bash', '.zsh', '.msi', '.vbs', '.vbe',
  '.js', '.mjs', '.cjs', '.jse', '.wsf', '.wsh', '.ps1', '.psm1', '.com', '.scr',
  '.pif', '.jar', '.hta', '.html', '.htm', '.php', '.phtml', '.asp', '.aspx', '.jsp',
  '.docm', '.xlsm', '.pptm'
]);

const EXECUTABLE_MAGIC_HEADERS = [
  { name: 'Windows PE/MZ executable', bytes: [0x4d, 0x5a] },
  { name: 'ELF binary', bytes: [0x7f, 0x45, 0x4c, 0x46] },
  { name: 'Shell script shebang', bytes: [0x23, 0x21] },
  { name: 'Mach-O 32-bit', bytes: [0xfe, 0xed, 0xfa, 0xce] },
  { name: 'Mach-O 64-bit', bytes: [0xfe, 0xed, 0xfa, 0xcf] },
  { name: 'Mach-O reverse', bytes: [0xcf, 0xfa, 0xed, 0xfe] }
];

function startsWithBytes(buf, sig) {
  if (!buf || buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

/**
 * Inspects ZIP local/central directory entries for OOXML (.docx, .xlsx, .pptx)
 * to ensure valid Office container structure and reject macro/executable payloads.
 */
function inspectOoxmlZipEntries(buf, ext) {
  const sample = buf.toString('latin1');
  if (!sample.includes('[Content_Types].xml') && !sample.includes('word/') && !sample.includes('xl/') && !sample.includes('ppt/')) {
    return { valid: false, reason: `File ${ext} does not contain valid Office document structure.` };
  }
  const dangerousEntries = [
    /vbaProject\.bin/i,
    /\.(exe|dll|bat|cmd|ps1|vbs|vbe|js|jse|wsf|scr|hta|msi)\b/i
  ];
  for (const pat of dangerousEntries) {
    if (pat.test(sample)) {
      return { valid: false, reason: `Office document ${ext} contains prohibited macro or executable content.` };
    }
  }
  return { valid: true };
}

function verifyMagicBytes(ext, headerBuf, fullBuf) {
  if (!headerBuf || headerBuf.length === 0) {
    return { valid: false, reason: 'Empty file is not permitted.' };
  }

  for (const execSig of EXECUTABLE_MAGIC_HEADERS) {
    if (startsWithBytes(headerBuf, execSig.bytes)) {
      return { valid: false, reason: `Executable signature detected (${execSig.name}).` };
    }
  }

  if (ext === '.pdf') {
    if (!startsWithBytes(headerBuf, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
      return { valid: false, reason: 'File extension is .pdf but file signature does not match %PDF-.' };
    }
    const tailSlice = fullBuf.slice(Math.max(0, fullBuf.length - 4096)).toString('latin1');
    const headSlice = fullBuf.slice(0, Math.min(fullBuf.length, 65536)).toString('latin1');
    if (!headSlice.includes('obj') && !tailSlice.includes('%%EOF') && !tailSlice.includes('endobj')) {
      return { valid: false, reason: 'Malformed or corrupted PDF file structure.' };
    }
    return { valid: true };
  }

  if (ext === '.jpg' || ext === '.jpeg') {
    if (!startsWithBytes(headerBuf, [0xff, 0xd8, 0xff])) {
      return { valid: false, reason: 'File extension is JPEG but file signature does not match FF D8 FF.' };
    }
    return { valid: true };
  }

  if (ext === '.png') {
    if (!startsWithBytes(headerBuf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
      return { valid: false, reason: 'File extension is .png but file signature does not match PNG header.' };
    }
    return { valid: true };
  }

  if (ext === '.gif') {
    const hdr = headerBuf.slice(0, 6).toString('ascii');
    if (hdr !== 'GIF87a' && hdr !== 'GIF89a') {
      return { valid: false, reason: 'Invalid GIF header signature.' };
    }
    return { valid: true };
  }

  if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx') {
    if (!startsWithBytes(headerBuf, [0x50, 0x4b, 0x03, 0x04])) {
      return { valid: false, reason: `File extension ${ext} does not match ZIP/OOXML container signature.` };
    }
    return inspectOoxmlZipEntries(fullBuf, ext);
  }

  if (ext === '.odt' || ext === '.ods' || ext === '.odp') {
    if (!startsWithBytes(headerBuf, [0x50, 0x4b, 0x03, 0x04])) {
      return { valid: false, reason: `File extension ${ext} does not match OpenDocument ZIP signature.` };
    }
    const sample = fullBuf.toString('latin1');
    if (!sample.includes('opendocument') && !sample.includes('content.xml')) {
      return { valid: false, reason: `File ${ext} does not contain valid OpenDocument structure.` };
    }
    if (/vbaProject\.bin|\.(exe|dll|bat|cmd|ps1|vbs|vbe|js|jse|wsf|scr|hta|msi)\b/i.test(sample)) {
      return { valid: false, reason: `OpenDocument ${ext} contains prohibited macro or executable content.` };
    }
    return { valid: true };
  }

  if (ext === '.doc' || ext === '.xls' || ext === '.ppt') {
    if (!startsWithBytes(headerBuf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
      return { valid: false, reason: `File extension ${ext} does not match legacy Office binary signature.` };
    }
    return { valid: true };
  }

  if (ext === '.rtf') {
    if (fullBuf && fullBuf.includes(0x00)) {
      return { valid: false, reason: 'Binary null bytes detected inside RTF upload.' };
    }
    if (!startsWithBytes(headerBuf, [0x7b, 0x5c, 0x72, 0x74, 0x66])) {
      return { valid: false, reason: 'File extension is .rtf but header does not match {\\rtf.' };
    }
    return { valid: true };
  }

  if (ext === '.webp') {
    if (
      !startsWithBytes(headerBuf, [0x52, 0x49, 0x46, 0x46]) ||
      headerBuf.length < 12 ||
      headerBuf.slice(8, 12).toString('ascii') !== 'WEBP'
    ) {
      return { valid: false, reason: 'File extension is .webp but header does not match RIFF/WEBP signature.' };
    }
    return { valid: true };
  }

  if (ext === '.svg') {
    if (fullBuf && fullBuf.includes(0x00)) {
      return { valid: false, reason: 'Binary content detected inside SVG upload.' };
    }
    const textSample = fullBuf.slice(0, Math.min(fullBuf.length, 65536)).toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!/<svg[\s>]/i.test(textSample)) {
      return { valid: false, reason: 'File extension is .svg but valid <svg> root element was not found.' };
    }
    return { valid: true };
  }

  if (ext === '.zip') {
    if (!startsWithBytes(headerBuf, [0x50, 0x4b, 0x03, 0x04]) && !startsWithBytes(headerBuf, [0x50, 0x4b, 0x05, 0x06])) {
      return { valid: false, reason: 'File extension is .zip but file signature does not match ZIP archive.' };
    }
    const sample = fullBuf.toString('latin1');
    if (/\.(exe|dll|bat|cmd|ps1|vbs|vbe|js|jse|wsf|scr|hta|msi|com|pif)\b/i.test(sample)) {
      return { valid: false, reason: 'ZIP archive contains prohibited executable or script entries.' };
    }
    return { valid: true };
  }

  if (ext === '.rar') {
    if (!startsWithBytes(headerBuf, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07])) {
      return { valid: false, reason: 'File extension is .rar but file signature does not match RAR archive.' };
    }
    return { valid: true };
  }

  if (ext === '.7z') {
    if (!startsWithBytes(headerBuf, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) {
      return { valid: false, reason: 'File extension is .7z but file signature does not match 7-Zip archive.' };
    }
    return { valid: true };
  }

  if (ext === '.json') {
    if (fullBuf && fullBuf.includes(0x00)) {
      return { valid: false, reason: 'Binary content detected inside JSON upload.' };
    }
    try {
      JSON.parse(fullBuf.toString('utf8').replace(/^\uFEFF/, ''));
      return { valid: true };
    } catch {
      return { valid: false, reason: 'Malformed JSON file.' };
    }
  }

  if (ext === '.xml') {
    if (fullBuf && fullBuf.includes(0x00)) {
      return { valid: false, reason: 'Binary content detected inside XML upload.' };
    }
    const xmlText = fullBuf.slice(0, Math.min(fullBuf.length, 65536)).toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!xmlText.startsWith('<') || !xmlText.includes('>')) {
      return { valid: false, reason: 'Malformed XML file structure.' };
    }
    return { valid: true };
  }

  if (ext === '.txt' || ext === '.csv') {
    if (fullBuf && fullBuf.includes(0x00)) {
      return { valid: false, reason: 'Binary content detected inside plain-text/CSV upload.' };
    }
    return { valid: true };
  }

  return { valid: false, reason: `Unsupported or disallowed file extension: ${ext}` };
}

/**
 * Safely neutralizes active PDF dictionary triggers outside compressed binary streams
 * using equal-length PDF name tokens so xref byte offsets and readable content remain valid.
 */
function sanitizePdfBuffer(buf) {
  const latin = buf.toString('latin1');
  const sanitizedActions = [];

  // Split around stream ... endstream blocks so compressed image/font bytes are never mutated
  const segments = latin.split(/(stream\r?\n[\s\S]*?\r?\nendstream)/g);
  const replacements = [
    { label: 'JavaScript', regex: /\/JavaScript(?![A-Za-z0-9_])/g, token: '/DisabledJS' }, // 11 -> 11
    { label: 'JS', regex: /\/JS(?=[\s(\[<\[])/g, token: '/NO' }, // 3 -> 3
    { label: 'OpenAction', regex: /\/OpenAction(?![A-Za-z0-9_])/g, token: '/NoOpenActn' }, // 11 -> 11
    { label: 'Launch', regex: /\/Launch(?![A-Za-z0-9_])/g, token: '/NoLnch' }, // 7 -> 7
    { label: 'AA', regex: /\/AA(?=[\s<\[])/g, token: '/NA' }, // 3 -> 3
    { label: 'SubmitForm', regex: /\/SubmitForm(?![A-Za-z0-9_])/g, token: '/NoSubmtFrm' }, // 11 -> 11
    { label: 'ImportData', regex: /\/ImportData(?![A-Za-z0-9_])/g, token: '/NoImprtDat' }, // 11 -> 11
    { label: 'RichMedia', regex: /\/RichMedia(?![A-Za-z0-9_])/g, token: '/NoRchMda' } // 10 -> 9? Wait: 10 -> 10: /NoRichMda
  ];
  replacements[replacements.length - 1].token = '/NoRichMda'; // exact 10 chars

  let changed = false;
  const out = segments.map((seg, idx) => {
    // Odd indices are stream...endstream binary payloads — leave untouched
    if (idx % 2 === 1) return seg;

    let updated = seg;
    for (const rule of replacements) {
      if (rule.regex.test(updated)) {
        updated = updated.replace(rule.regex, rule.token);
        changed = true;
        if (!sanitizedActions.includes(rule.label)) {
          sanitizedActions.push(rule.label);
        }
      }
    }
    return updated;
  });

  if (!changed) {
    return { buffer: buf, sanitized: false, sanitizedActions: [] };
  }

  return {
    buffer: Buffer.from(out.join(''), 'latin1'),
    sanitized: true,
    sanitizedActions
  };
}

function sanitizeSvgBuffer(buf) {
  const original = buf.toString('utf8');
  let sanitized = original;
  const sanitizedActions = [];

  const stripRules = [
    { label: 'script', regex: /<script\b[^>]*>[\s\S]*?<\/script>/gi, replace: '' },
    { label: 'foreignObject', regex: /<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi, replace: '' },
    { label: 'iframe/object/embed', regex: /<(?:iframe|object|embed)\b[^>]*?(?:\/>|>[\s\S]*?<\/(?:iframe|object|embed)>)/gi, replace: '' },
    { label: 'eventHandler', regex: /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, replace: '' },
    { label: 'javascriptURI', regex: /(?:href|xlink:href|src)\s*=\s*(?:"\s*(?:javascript|vbscript|data:text\/html)[^"]*"|'\s*(?:javascript|vbscript|data:text\/html)[^']*')/gi, replace: 'href="#"' }
  ];

  for (const rule of stripRules) {
    if (rule.regex.test(sanitized)) {
      sanitized = sanitized.replace(rule.regex, rule.replace);
      sanitizedActions.push(rule.label);
    }
  }

  if (sanitizedActions.length === 0) {
    return { buffer: buf, sanitized: false, sanitizedActions: [] };
  }
  return {
    buffer: Buffer.from(sanitized, 'utf8'),
    sanitized: true,
    sanitizedActions
  };
}

function scanSuspiciousContent(ext, buf) {
  if (!buf || buf.length === 0) return { clean: true, buffer: buf, sanitized: false, sanitizedActions: [] };

  if (ext === '.txt' || ext === '.csv' || ext === '.json') {
    const textSample = buf.slice(0, Math.min(buf.length, 2 * 1024 * 1024)).toString('utf8');
    if (/<script[\s>]|<\?php|javascript:|onerror\s*=|onload\s*=/i.test(textSample)) {
      return { clean: false, reason: 'Active script or server-side code pattern detected inside text upload.' };
    }
    return { clean: true, buffer: buf, sanitized: false, sanitizedActions: [] };
  }

  if (ext === '.xml') {
    const textSample = buf.slice(0, Math.min(buf.length, 2 * 1024 * 1024)).toString('utf8');
    if (/<!ENTITY\b|<script[\s>]|<\?php/i.test(textSample)) {
      return { clean: false, reason: 'Prohibited XML entity declaration or script tag detected.' };
    }
    return { clean: true, buffer: buf, sanitized: false, sanitizedActions: [] };
  }

  if (ext === '.svg') {
    const { buffer: cleanBuf, sanitized, sanitizedActions } = sanitizeSvgBuffer(buf);
    return { clean: true, buffer: cleanBuf, sanitized, sanitizedActions };
  }

  if (ext === '.pdf') {
    const { buffer: cleanBuf, sanitized, sanitizedActions } = sanitizePdfBuffer(buf);
    return { clean: true, buffer: cleanBuf, sanitized, sanitizedActions };
  }

  // Binary images, archives, and Office/OpenDocument files already passed strict magic-byte and container validation.
  return { clean: true, buffer: buf, sanitized: false, sanitizedActions: [] };
}

/**
 * STRICT ORIGINAL-CONTENT RULE: a file whose active content would have to be
 * neutralized (PDF JavaScript/OpenAction/etc., SVG script/handlers) is NEVER
 * silently rewritten into a served copy. The exact upload is preserved
 * privately, the document row is quarantined (see
 * securityBlockedProcessError), and preview/download stay blocked with a
 * clear security warning until the uploader replaces it with a safe file.
 * The sanitizers above remain exported ONLY as detectors: they report WHICH
 * active content was found (sanitizedActions); their output buffers are
 * never stored or served.
 *
 * Quarantine marker: a `SECURITY_BLOCKED:` sentinel stored in the existing
 * `process_error` column (no schema change) together with
 * process_status/redaction_status = 'failed'. Retrieval checks the sentinel
 * (not the generic 'failed' label, which legacy rows may carry while still
 * having a servable copy — see document-retrieval regression R5).
 */
const SECURITY_BLOCKED_PREFIX = 'SECURITY_BLOCKED:';

function securityBlockedWarning(sanitizedActions) {
  const actions = Array.isArray(sanitizedActions) && sanitizedActions.length
    ? sanitizedActions.join(', ')
    : 'active content';
  return `Security warning: this file contains active content (${actions}) and has been blocked. ` +
    'The original file is preserved privately and is not available for preview or download. ' +
    'Please remove it and upload a safe copy without scripts, JavaScript, or automatic actions.';
}

function securityBlockedProcessError(sanitizedActions) {
  return `${SECURITY_BLOCKED_PREFIX} ${securityBlockedWarning(sanitizedActions)}`.slice(0, 500);
}

function isSecurityBlockedDoc(doc) {
  return Boolean(doc) && String(doc.process_error || '').startsWith(SECURITY_BLOCKED_PREFIX);
}

function scanAndValidateUploadedFile(file, { allowedExts = null } = {}) {
  if (!file) {
    return { safe: false, reason: 'Uploaded file is missing.' };
  }

  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!ext || DISALLOWED_EXTS.has(ext)) {
    return { safe: false, reason: `File type "${ext || 'unknown'}" is prohibited.` };
  }
  if (allowedExts && !allowedExts.has(ext)) {
    return { safe: false, reason: `File type "${ext}" is not permitted for this upload endpoint.` };
  }

  let buf = file.buffer;
  if (!buf && file.path && fs.existsSync(file.path)) {
    buf = fs.readFileSync(file.path);
  }
  if (!buf || buf.length === 0) {
    return { safe: false, reason: 'Empty file is not permitted.' };
  }

  const headerBuf = buf.slice(0, 64);
  const magic = verifyMagicBytes(ext, headerBuf, buf);
  if (!magic.valid) {
    return { safe: false, reason: magic.reason };
  }

  const contentCheck = scanSuspiciousContent(ext, buf);
  if (!contentCheck.clean) {
    return { safe: false, reason: contentCheck.reason };
  }

  // Active content detected (sanitizers ran as detectors only): the file is
  // NOT safe to serve in any form. Callers must preserve the exact upload
  // privately as a quarantined, blocked document (see helpers above) —
  // never store or serve contentCheck.buffer.
  if (contentCheck.sanitized) {
    return {
      safe: false,
      blocked: true,
      reason: securityBlockedWarning(contentCheck.sanitizedActions),
      sanitizedActions: contentCheck.sanitizedActions || [],
      originalBuffer: buf,
      ext
    };
  }

  return {
    safe: true,
    engine: 'magic-bytes+structure',
    buffer: contentCheck.buffer,
    // Exact bytes as uploaded.
    originalBuffer: buf,
    sanitized: false,
    sanitizedActions: [],
    ext
  };
}

module.exports = {
  DISALLOWED_EXTS,
  verifyMagicBytes,
  sanitizePdfBuffer,
  scanSuspiciousContent,
  scanAndValidateUploadedFile,
  SECURITY_BLOCKED_PREFIX,
  securityBlockedWarning,
  securityBlockedProcessError,
  isSecurityBlockedDoc
};
