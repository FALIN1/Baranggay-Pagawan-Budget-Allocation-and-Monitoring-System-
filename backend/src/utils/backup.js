const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const yazl = require('yazl');
const { execFileSync } = require('child_process');
const { db } = require('../db/database');
const { uploadsDir } = require('./attachments');

const backupsDir = path.join(__dirname, '../../backups');
if (!fs.existsSync(backupsDir)) {
  fs.mkdirSync(backupsDir, { recursive: true });
}

function getBackupEncryptionKey() {
  const raw = String(process.env.BACKUP_ENCRYPTION_KEY || '').trim();
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.scryptSync(raw, 'barangay-pagawan-backup-salt-v1', 32);
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function encryptFileAes256Gcm(srcPath, destPath, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plain = fs.readFileSync(srcPath);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Format: [4B magic "BPBK"][12B IV][16B AuthTag][ciphertext]
  const payload = Buffer.concat([Buffer.from('BPBK'), iv, tag, encrypted]);
  fs.writeFileSync(destPath, payload);
}

function decryptFileAes256Gcm(srcPath, destPath, key) {
  const buf = fs.readFileSync(srcPath);
  if (buf.length < 32 || buf.slice(0, 4).toString('ascii') !== 'BPBK') {
    throw new Error('Invalid encrypted backup header.');
  }
  const iv = buf.slice(4, 16);
  const tag = buf.slice(16, 32);
  const ciphertext = buf.slice(32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  fs.writeFileSync(destPath, plain);
}

function enforceBackupRetention(maxVersions = 10) {
  const entries = fs.readdirSync(backupsDir)
    .filter(name => /^backup-\d{8}-\d{6}\.(zip|zip\.enc)$/.test(name))
    .map(name => ({
      name,
      full: path.join(backupsDir, name),
      mtime: fs.statSync(path.join(backupsDir, name)).mtimeMs
    }))
    .sort((a, b) => b.mtime - a.mtime);

  for (const stale of entries.slice(maxVersions)) {
    try { fs.unlinkSync(stale.full); } catch {}
    try { fs.unlinkSync(`${stale.full}.sha256`); } catch {}
  }
}

/**
 * Creates a consistent online SQLite snapshot + uploads archive in backend/backups/.
 * Encrypts with AES-256-GCM when BACKUP_ENCRYPTION_KEY is configured and writes a .sha256 checksum.
 */
async function createSystemBackup({ includeUploads = true, maxVersions = 10 } = {}) {
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0')
  ].join('');

  const tmpDbPath = path.join(backupsDir, `.tmp-barangay-${stamp}.db`);
  const zipPath = path.join(backupsDir, `backup-${stamp}.zip`);

  try {
    // Online consistent backup using SQLite backup API (safe under WAL / active reads)
    await db.backup(tmpDbPath);

    await new Promise((resolve, reject) => {
      const zip = new yazl.ZipFile();
      zip.addFile(tmpDbPath, 'data/barangay.db');

      if (includeUploads && fs.existsSync(uploadsDir)) {
        for (const ent of fs.readdirSync(uploadsDir, { withFileTypes: true })) {
          if (ent.isFile() && ent.name !== '.gitkeep') {
            zip.addFile(path.join(uploadsDir, ent.name), `uploads/${ent.name}`);
          }
        }
      }

      const out = fs.createWriteStream(zipPath);
      out.on('close', resolve);
      out.on('error', reject);
      zip.outputStream.on('error', reject);
      zip.outputStream.pipe(out);
      zip.end();
    });

    try { fs.unlinkSync(tmpDbPath); } catch {}

    const key = getBackupEncryptionKey();
    let finalPath = zipPath;
    let encrypted = false;

    if (key) {
      finalPath = `${zipPath}.enc`;
      encryptFileAes256Gcm(zipPath, finalPath, key);
      fs.unlinkSync(zipPath);
      encrypted = true;
    }

    const sha256 = sha256File(finalPath);
    fs.writeFileSync(`${finalPath}.sha256`, `${sha256}  ${path.basename(finalPath)}\n`);
    enforceBackupRetention(maxVersions);

    return {
      filename: path.basename(finalPath),
      path: finalPath,
      size: fs.statSync(finalPath).size,
      encrypted,
      sha256,
      createdAt: now.toISOString()
    };
  } catch (err) {
    try { if (fs.existsSync(tmpDbPath)) fs.unlinkSync(tmpDbPath); } catch {}
    try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch {}
    throw err;
  }
}

function listBackups() {
  if (!fs.existsSync(backupsDir)) return [];
  return fs.readdirSync(backupsDir)
    .filter(name => /^backup-\d{8}-\d{6}\.(zip|zip\.enc)$/.test(name))
    .map(name => {
      const full = path.join(backupsDir, name);
      const st = fs.statSync(full);
      const shaFile = `${full}.sha256`;
      return {
        filename: name,
        size: st.size,
        encrypted: name.endsWith('.enc'),
        hasChecksum: fs.existsSync(shaFile),
        createdAt: st.mtime.toISOString()
      };
    })
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

function verifyBackupIntegrity(filename) {
  const clean = path.basename(String(filename || ''));
  const target = path.join(backupsDir, clean);
  if (!clean || !fs.existsSync(target)) {
    return { valid: false, reason: 'Backup file not found.' };
  }
  const shaFile = `${target}.sha256`;
  if (!fs.existsSync(shaFile)) {
    return { valid: false, reason: 'Missing SHA-256 checksum sidecar.' };
  }
  const expected = fs.readFileSync(shaFile, 'utf8').trim().split(/\s+/)[0];
  const actual = sha256File(target);
  if (expected !== actual) {
    return { valid: false, reason: 'Checksum mismatch — backup may be corrupted or tampered with.' };
  }
  return { valid: true, sha256: actual, encrypted: clean.endsWith('.enc') };
}

/**
 * Restores a backup archive safely into an isolated target directory (never overwrites live DB blindly).
 */
function restoreBackupToDirectory(backupPath, targetDir) {
  const absBackup = path.resolve(backupPath);
  const absTarget = path.resolve(targetDir);
  if (!fs.existsSync(absBackup)) {
    throw new Error(`Backup not found: ${absBackup}`);
  }
  fs.mkdirSync(absTarget, { recursive: true });

  let zipToExtract = absBackup;
  let tempZip = null;

  if (absBackup.endsWith('.enc')) {
    const key = getBackupEncryptionKey();
    if (!key) {
      throw new Error('BACKUP_ENCRYPTION_KEY is required to decrypt .enc backup.');
    }
    tempZip = path.join(absTarget, '.decrypted-restore.zip');
    decryptFileAes256Gcm(absBackup, tempZip, key);
    zipToExtract = tempZip;
  }

  try {
    if (process.platform === 'win32') {
      execFileSync('powershell', [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${zipToExtract.replace(/'/g, "''")}' -DestinationPath '${absTarget.replace(/'/g, "''")}' -Force`
      ], { stdio: 'pipe' });
    } else {
      execFileSync('unzip', ['-o', zipToExtract, '-d', absTarget], { stdio: 'pipe' });
    }
  } finally {
    if (tempZip && fs.existsSync(tempZip)) {
      try { fs.unlinkSync(tempZip); } catch {}
    }
  }

  const restoredDbPath = path.join(absTarget, 'data', 'barangay.db');
  if (!fs.existsSync(restoredDbPath)) {
    throw new Error('Restored archive does not contain data/barangay.db');
  }

  const Database = require('better-sqlite3');
  const testDb = new Database(restoredDbPath, { readonly: true });
  const integrity = testDb.pragma('integrity_check', { simple: true });
  testDb.close();

  if (integrity !== 'ok') {
    throw new Error(`SQLite integrity_check failed: ${integrity}`);
  }

  return {
    restoredDir: absTarget,
    databasePath: restoredDbPath,
    integrity: 'ok'
  };
}

module.exports = {
  backupsDir,
  createSystemBackup,
  listBackups,
  verifyBackupIntegrity,
  restoreBackupToDirectory
};
