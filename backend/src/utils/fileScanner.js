const path = require('path');
const fs = require('fs');

const DISALLOWED_EXTS = new Set([
  '.exe', '.dll', '.bat', '.cmd', '.sh', '.bash', '.zsh', '.msi', '.vbs', '.vbe',
  '.js', '.mjs', '.cjs', '.jse', '.wsf', '.wsh', '.ps1', '.psm1', '.com', '.scr',
  '.pif', '.jar', '.hta', '.html', '.htm', '.svg', '.php', '.phtml', '.asp', '.aspx', '.jsp'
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

  if (ext === '.docx' || ext === '.xlsx' || ext === '.pptx' || ext === '.zip') {
    if (!startsWithBytes(headerBuf, [0x50, 0x4b, 0x03, 0x04])) {
      return { valid: false, reason: `File extension ${ext} does not match ZIP/OOXML container signature.` };
    }
    return { valid: true };
  }

  if (ext === '.doc' || ext === '.xls' || ext === '.ppt') {
    if (!startsWithBytes(headerBuf, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
      return { valid: false, reason: `File extension ${ext} does not match legacy Office binary signature.` };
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

function scanSuspiciousContent(ext, buf) {
  if (!buf || buf.length === 0) return { clean: true };
  const asciiSample = buf.slice(0, Math.min(buf.length, 2 * 1024 * 1024)).toString('latin1');
  if (/<script[\s>]|<\?php|javascript:|onerror\s*=|onload\s*=/i.test(asciiSample)) {
    return { clean: false, reason: 'Active script or server-side code pattern detected inside uploaded file.' };
  }
  if (ext === '.pdf' && /\/JavaScript\b|\/JS\b|\/Launch\b/i.test(asciiSample)) {
    return { clean: false, reason: 'PDF contains embedded JavaScript or Launch actions, which are blocked.' };
  }
  return { clean: true };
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

  const heuristic = scanSuspiciousContent(ext, buf);
  if (!heuristic.clean) {
    return { safe: false, reason: heuristic.reason };
  }

  return { safe: true, engine: 'magic-bytes+heuristic', buffer: buf, ext };
}

module.exports = {
  DISALLOWED_EXTS,
  verifyMagicBytes,
  scanSuspiciousContent,
  scanAndValidateUploadedFile
};
