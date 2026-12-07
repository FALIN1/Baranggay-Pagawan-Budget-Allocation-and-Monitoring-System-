const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const quarantineDir = path.join(__dirname, '../../quarantine');
if (!fs.existsSync(quarantineDir)) {
  fs.mkdirSync(quarantineDir, { recursive: true });
}

const DISALLOWED_EXTS = new Set([
  '.exe', '.dll', '.bat', '.cmd', '.sh', '.bash', '.zsh', '.msi', '.vbs', '.vbe',
  '.js', '.mjs', '.cjs', '.jse', '.wsf', '.wsh', '.ps1', '.psm1', '.com', '.scr',
  '.pif', '.jar', '.hta', '.html', '.htm', '.svg', '.php', '.phtml', '.asp', '.aspx', '.jsp'
]);

const EXECUTABLE_MAGIC_HEADERS = [
  { name: 'Windows PE/MZ executable', bytes: [0x4d, 0x5a] }, // MZ
  { name: 'ELF binary', bytes: [0x7f, 0x45, 0x4c, 0x46] },   // \x7FELF
  { name: 'Shell script shebang', bytes: [0x23, 0x21] },     // #!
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
    // Reject NUL bytes (disguised binary) in plain-text/CSV uploads
    if (fullBuf && fullBuf.includes(0x00)) {
      return { valid: false, reason: 'Binary content detected inside plain-text/CSV upload.' };
    }
    return { valid: true };
  }

  return { valid: false, reason: `Unsupported or disallowed file extension: ${ext}` };
}

function scanSuspiciousContent(ext, buf) {
  if (!buf || buf.length === 0) return { clean: true };

  // Check active web/script payloads in text/PDF/image metadata
  const asciiSample = buf.slice(0, Math.min(buf.length, 2 * 1024 * 1024)).toString('latin1');
  if (/<script[\s>]|<\?php|javascript:|onerror\s*=|onload\s*=/i.test(asciiSample)) {
    return { clean: false, reason: 'Active script or server-side code pattern detected inside uploaded file.' };
  }

  if (ext === '.pdf') {
    // Reject PDFs embedding executable actions or JavaScript streams
    if (/\/JavaScript\b|\/JS\b|\/Launch\b/i.test(asciiSample)) {
      return { clean: false, reason: 'PDF contains embedded JavaScript or Launch actions, which are blocked.' };
    }
  }

  return { clean: true };
}

function runOptionalClamAv(filePath) {
  if (String(process.env.CLAMAV_ENABLED || '').toLowerCase() !== 'true') {
    return { ran: false, clean: true, engine: 'signature+heuristic' };
  }
  const binary = process.env.CLAMAV_BIN || 'clamscan';
  try {
    execFileSync(binary, ['--no-summary', filePath], { stdio: 'pipe', timeout: 15000 });
    return { ran: true, clean: true, engine: 'signature+heuristic+clamav' };
  } catch (err) {
    if (err.status === 1) {
      return {
        ran: true,
        clean: false,
        engine: 'signature+heuristic+clamav',
        reason: `ClamAV detected malware: ${String(err.stdout || err.message).trim()}`
      };
    }
    throw new Error(`ClamAV scanner unavailable (${err.message})`);
  }
}

function quarantineFile(filePath, originalName, reason, userId = null) {
  const base = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}-${path.basename(filePath)}`;
  const destPath = path.join(quarantineDir, base);
  try {
    if (fs.existsSync(filePath)) {
      fs.renameSync(filePath, destPath);
    }
    fs.writeFileSync(
      `${destPath}.quarantine.json`,
      JSON.stringify({
        quarantinedAt: new Date().toISOString(),
        originalName: path.basename(originalName || 'unknown'),
        reason,
        userId
      }, null, 2)
    );
  } catch {
    // Ensure unsafe file never stays in uploads even if quarantine move fails
    try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch {}
  }
  return destPath;
}

/**
 * Validates and scans a Multer-uploaded file (magic bytes, active-content heuristics, optional ClamAV).
 * Quarantines rejected files automatically outside uploads/.
 */
function scanAndValidateUploadedFile(file, { allowedExts = null, userId = null } = {}) {
  if (!file || !file.path) {
    return { safe: false, reason: 'No uploaded file found.' };
  }
  const ext = path.extname(file.originalname || file.filename || '').toLowerCase();
  if (!ext || DISALLOWED_EXTS.has(ext) || (allowedExts && !allowedExts.has(ext))) {
    const reason = `File extension "${ext || '(none)'}" is not permitted.`;
    const qPath = quarantineFile(file.path, file.originalname, reason, userId);
    return { safe: false, reason, quarantinedPath: qPath, sha256: null };
  }

  let buf;
  try {
    buf = fs.readFileSync(file.path);
  } catch {
    return { safe: false, reason: 'Unable to read uploaded file for security verification.' };
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const sigResult = verifyMagicBytes(ext, buf.slice(0, 16), buf);
  if (!sigResult.valid) {
    const qPath = quarantineFile(file.path, file.originalname, sigResult.reason, userId);
    return { safe: false, reason: sigResult.reason, quarantinedPath: qPath, sha256 };
  }

  const contentResult = scanSuspiciousContent(ext, buf);
  if (!contentResult.clean) {
    const qPath = quarantineFile(file.path, file.originalname, contentResult.reason, userId);
    return { safe: false, reason: contentResult.reason, quarantinedPath: qPath, sha256 };
  }

  const clamResult = runOptionalClamAv(file.path);
  if (!clamResult.clean) {
    const qPath = quarantineFile(file.path, file.originalname, clamResult.reason, userId);
    return { safe: false, reason: clamResult.reason, quarantinedPath: qPath, sha256 };
  }

  return {
    safe: true,
    ext,
    sha256,
    engine: clamResult.engine
  };
}

module.exports = {
  DISALLOWED_EXTS,
  quarantineDir,
  verifyMagicBytes,
  scanSuspiciousContent,
  quarantineFile,
  scanAndValidateUploadedFile
};
