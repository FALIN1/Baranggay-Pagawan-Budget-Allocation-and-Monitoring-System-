const { createClient } = require('@supabase/supabase-js');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { isProductionEnv, assertSafeObjectKey } = require('../config/security');

const DEFAULT_BUCKET = (process.env.SUPABASE_STORAGE_BUCKET || 'barangay-private-docs').trim();
const DEV_FALLBACK_DIR = path.join(os.tmpdir(), 'barangay-pagawan-dev-storage');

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

async function downloadPrivateObjectBuffer(objectPath, bucket = null) {
  const safeKey = assertSafeObjectKey(objectPath);
  const targetBucket = getBucketName(bucket);
  const client = getSupabaseClient();

  if (!client) {
    const targetFile = path.resolve(DEV_FALLBACK_DIR, safeKey);
    if (!fs.existsSync(targetFile)) {
      const err = new Error('Stored file not found.');
      err.statusCode = 404;
      throw err;
    }
    return fs.readFileSync(targetFile);
  }

  const { data, error } = await client.storage.from(targetBucket).download(safeKey);
  if (error || !data) {
    const err = new Error(error ? `Failed to retrieve private file: ${error.message}` : 'File not found in storage.');
    err.statusCode = 404;
    throw err;
  }
  const arrayBuffer = await data.arrayBuffer();
  return Buffer.from(arrayBuffer);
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
  uploadPrivateObject,
  downloadPrivateObjectBuffer,
  createSignedDownloadUrl,
  deletePrivateObject
};
