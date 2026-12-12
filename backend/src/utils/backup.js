const crypto = require('crypto');
const { db } = require('../db/database');
const { uploadPrivateObject, downloadPrivateObjectBuffer, DEFAULT_BUCKET } = require('./storage');

function getBackupEncryptionKey() {
  const raw = String(process.env.BACKUP_ENCRYPTION_KEY || '').trim();
  if (!raw) return null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.scryptSync(raw, 'barangay-pagawan-backup-salt-v1', 32);
}

function encryptBufferAes256Gcm(plainBuf, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from('BPBK'), iv, tag, encrypted]);
}

function decryptBufferAes256Gcm(buf, key) {
  if (buf.length < 32 || buf.slice(0, 4).toString('ascii') !== 'BPBK') {
    throw new Error('Invalid encrypted backup header.');
  }
  const iv = buf.slice(4, 16);
  const tag = buf.slice(16, 32);
  const ciphertext = buf.slice(32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

const BACKUP_TABLES = [
  'users',
  'admin_invitations',
  'budget_items',
  'income_records',
  'expenditure_records',
  'aip_submissions',
  'aip_approval_history',
  'aip_budget_revisions',
  'aip_revision_history',
  'documents',
  'budget_reports',
  'fund_status',
  'fund_releases',
  'notifications',
  'audit_log',
  'sdgs',
  'project_sdgs'
];

/**
 * Creates a serverless-safe PostgreSQL JSON snapshot stored in private Supabase Storage.
 * Encrypts with AES-256-GCM when BACKUP_ENCRYPTION_KEY is configured.
 */
async function createSystemBackup() {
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

  const tables = {};
  for (const table of BACKUP_TABLES) {
    if (table === 'users') {
      // Never export password hashes in logical backups
      tables[table] = await db.all(
        'SELECT id, username, full_name, role, status, address, contact, email, valid_id_path, created_at FROM users ORDER BY id ASC'
      );
    } else {
      tables[table] = await db.all(`SELECT * FROM ${table} ORDER BY id ASC`).catch(async () => {
        return db.all(`SELECT * FROM ${table}`);
      });
    }
  }

  const snapshotJson = JSON.stringify({
    exportedAt: now.toISOString(),
    engine: 'postgresql',
    tables
  });
  let payloadBuf = Buffer.from(snapshotJson, 'utf8');
  let encrypted = false;
  let ext = 'json';

  const key = getBackupEncryptionKey();
  if (!key) {
    // Fail closed in production: snapshots contain PII (names, boxes, payloads);
    // a plaintext backup in private storage is itself a credential-grade asset.
    if (process.env.NODE_ENV === 'production') {
      throw new Error('BACKUP_ENCRYPTION_KEY is required in production; refusing to create a plaintext backup.');
    }
    console.warn('WARNING: creating UNENCRYPTED backup (BACKUP_ENCRYPTION_KEY not configured).');
  } else {
    payloadBuf = encryptBufferAes256Gcm(payloadBuf, key);
    encrypted = true;
    ext = 'json.enc';
  }

  const sha256 = crypto.createHash('sha256').update(payloadBuf).digest('hex');
  const filename = `backup-${stamp}.${ext}`;
  const objectPath = `backups/${filename}`;

  await uploadPrivateObject({
    buffer: payloadBuf,
    objectPath,
    contentType: encrypted ? 'application/octet-stream' : 'application/json',
    bucket: DEFAULT_BUCKET
  });

  return {
    filename,
    objectPath,
    size: payloadBuf.length,
    encrypted,
    sha256,
    createdAt: now.toISOString()
  };
}

async function downloadBackupBuffer(filename) {
  const cleanName = String(filename || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!cleanName || cleanName !== filename) {
    throw new Error('Invalid backup filename.');
  }
  return downloadPrivateObjectBuffer(`backups/${cleanName}`, DEFAULT_BUCKET);
}

module.exports = {
  getBackupEncryptionKey,
  encryptBufferAes256Gcm,
  decryptBufferAes256Gcm,
  createSystemBackup,
  downloadBackupBuffer
};
