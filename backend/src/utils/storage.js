const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { isProductionEnv, assertSafeObjectKey } = require('../config/security');

const DEFAULT_BUCKET = (process.env.SUPABASE_STORAGE_BUCKET || 'barangay-documents').trim();
const LEGACY_FALLBACK_BUCKETS = ['barangay-documents', 'barangay-private-docs'];
const DEV_FALLBACK_DIR = path.join(os.tmpdir(), 'barangay-pagawan-dev-storage');
const LEGACY_LOCAL_UPLOAD_DIRS = [
  path.resolve(__dirname, '..', '..', 'uploads'),
  path.resolve(process.cwd(), 'uploads'),
  path.resolve(process.cwd(), 'backend', 'uploads'),
];

let supabaseClient = null;

function isSupabaseStorageConfigured() {
  const url = String(process.env.SUPABASE_URL || '').trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return Boolean(url && key && !url.includes('your-project') && !key.includes('your_service_role_key'));
}

function getSupabaseClient() {
  if (!isSupabaseStorageConfigured()) {
    if (isProductionEnv()) {
      const err = new Error('Supabase Storage is not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
      err.statusCode = 503;
      throw err;
    }
    return null;
  }
  if (!supabaseClient) {
    supabaseClient = createClient(
      String(process.env.SUPABASE_URL).trim(),
      String(process.env.SUPABASE_SERVICE_ROLE_KEY).trim(),
      { auth: { persistSession: false, autoRefreshToken: false } }
    );
  }
  return supabaseClient;
}

function getBucketName(bucket = null) {
  return (bucket && String(bucket).trim()) || DEFAULT_BUCKET;
}

async function uploadPrivateObject({ buffer, objectPath, contentType = 'application/octet-stream', bucket = null }) {
  const safeKey = assertSafeObjectKey(objectPath);
  const targetBucket = getBucketName(bucket);
  const client = getSupabaseClient();

  if (!client) {
    // Non-production dev fallback using /tmp (never used in production/Vercel)
    const targetFile = path.resolve(DEV_FALLBACK_DIR, safeKey);
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(targetFile, buffer);
    return { bucket: targetBucket, objectPath: safeKey };
  }

  const { error } = await client.storage
    .from(targetBucket)
    .upload(safeKey, buffer, {
      contentType,
      upsert: false
    });

  if (error) {
    throw new Error(`Private storage upload failed: ${error.message}`);
  }
  return { bucket: targetBucket, objectPath: safeKey };
}

function normalizeObjectKey(rawPath) {
  let key = String(rawPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  key = key.replace(/^(?:backend\/)?uploads\/+/i, '');
  return assertSafeObjectKey(key);
}

function getCandidateKeysAndBuckets(objectPath, bucket = null) {
  const safeKey = assertSafeObjectKey(objectPath);
  const normalizedKey = normalizeObjectKey(objectPath);
  const targetBucket = getBucketName(bucket);

  const keys = Array.from(new Set([
    safeKey,
    normalizedKey,
    safeKey.replace(/^\/+/, ''),
  ].filter(Boolean)));

  const buckets = Array.from(new Set([
    targetBucket,
    DEFAULT_BUCKET,
    ...LEGACY_FALLBACK_BUCKETS,
  ].filter(Boolean)));

  return { safeKey, keys, buckets, targetBucket };
}

async function objectExists(objectPath, bucket = null) {
  const { keys, buckets } = getCandidateKeysAndBuckets(objectPath, bucket);
  const client = getSupabaseClient();

  if (!client) {
    for (const key of keys) {
      if (fs.existsSync(path.resolve(DEV_FALLBACK_DIR, key))) return true;
      for (const legacyDir of LEGACY_LOCAL_UPLOAD_DIRS) {
        if (fs.existsSync(path.resolve(legacyDir, key))) return true;
      }
    }
    return false;
  }

  for (const b of buckets) {
    for (const key of keys) {
      const folder = path.posix.dirname(key) === '.' ? '' : path.posix.dirname(key);
      const name = path.posix.basename(key);
      const { data, error } = await client.storage.from(b).list(folder, { search: name, limit: 25 });
      if (!error && Array.isArray(data) && data.some((item) => item && item.name === name)) {
        return true;
      }
    }
  }
  return false;
}

async function downloadPrivateObjectBuffer(objectPath, bucket = null) {
  const { safeKey, keys, buckets, targetBucket } = getCandidateKeysAndBuckets(objectPath, bucket);
  const client = getSupabaseClient();

  if (!client) {
    for (const key of keys) {
      const targetFile = path.resolve(DEV_FALLBACK_DIR, key);
      if (fs.existsSync(targetFile)) {
        return fs.readFileSync(targetFile);
      }
      for (const legacyDir of LEGACY_LOCAL_UPLOAD_DIRS) {
        const legacyFile = path.resolve(legacyDir, key);
        if (fs.existsSync(legacyFile)) {
          return fs.readFileSync(legacyFile);
        }
      }
    }
    const err = new Error(`Stored file not found (${safeKey}).`);
    err.statusCode = 404;
    throw err;
  }

  let lastError = null;
  for (const b of buckets) {
    for (const key of keys) {
      const { data, error } = await client.storage.from(b).download(key);
      if (!error && data) {
        const arrayBuffer = await data.arrayBuffer();
        return Buffer.from(arrayBuffer);
      }
      if (error) lastError = error;
    }
  }

  const detail = lastError ? lastError.message : 'Object not found';
  const err = new Error(
    `Failed to retrieve private file "${safeKey}" from storage bucket "${targetBucket}": ${detail}. If this record was uploaded before persistent Supabase Storage was enabled, please re-upload the file.`
  );
  err.statusCode = 404;
  throw err;
}

async function createSignedDownloadUrl(objectPath, expiresInSeconds = 120, bucket = null) {
  const safeKey = assertSafeObjectKey(objectPath);
  const targetBucket = getBucketName(bucket);
  const client = getSupabaseClient();
  if (!client) return null;

  const { data, error } = await client.storage
    .from(targetBucket)
    .createSignedUrl(safeKey, expiresInSeconds);
  if (error || !data?.signedUrl) {
    throw new Error(`Failed to generate signed URL: ${error?.message || 'unknown error'}`);
  }
  return data.signedUrl;
}

async function deletePrivateObject(objectPath, bucket = null) {
  const safeKey = assertSafeObjectKey(objectPath);
  const targetBucket = getBucketName(bucket);
  const client = getSupabaseClient();

  if (!client) {
    const targetFile = path.resolve(DEV_FALLBACK_DIR, safeKey);
    if (fs.existsSync(targetFile)) {
      try { fs.unlinkSync(targetFile); } catch {}
    }
    return;
  }

  const { error } = await client.storage.from(targetBucket).remove([safeKey]);
  if (error) {
    console.warn(`Storage delete warning for ${safeKey}: ${error.message}`);
  }
}

module.exports = {
  DEFAULT_BUCKET,
  isSupabaseStorageConfigured,
  normalizeObjectKey,
  objectExists,
  uploadPrivateObject,
  downloadPrivateObjectBuffer,
  createSignedDownloadUrl,
  deletePrivateObject
};
