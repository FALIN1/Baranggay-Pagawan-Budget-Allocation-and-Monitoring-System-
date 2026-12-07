const crypto = require('crypto');
const path = require('path');

const WEAK_SECRET_VALUES = new Set([
  'super_secret_key_for_barangay_budget',
  'change_this_to_a_strong_random_secret',
  'secret',
  'changeme',
  'default',
  'barangay_secret',
  'jwt_secret'
]);

// Ephemeral in-memory secret used ONLY in non-production when JWT_SECRET env var is omitted.
// Never hardcoded as a static literal, so tokens cannot be forged across restarts or environments.
let ephemeralDevSecret = null;

function isProductionEnv() {
  return String(process.env.NODE_ENV || '').toLowerCase() === 'production';
}

function getJwtSecret() {
  const configured = String(process.env.JWT_SECRET || '').trim();
  const isWeak = !configured || configured.length < 32 || WEAK_SECRET_VALUES.has(configured.toLowerCase());

  if (isProductionEnv()) {
    if (isWeak) {
      throw new Error(
        'FATAL SECURITY ERROR: A strong JWT_SECRET environment variable (minimum 32 random characters, non-default) is required in production.'
      );
    }
    return configured;
  }

  if (!isWeak) {
    return configured;
  }

  if (!ephemeralDevSecret) {
    ephemeralDevSecret = crypto.randomBytes(48).toString('hex');
    console.warn(
      'SECURITY WARNING: JWT_SECRET is missing or weak (<32 chars). Using an ephemeral random development secret; set a strong JWT_SECRET in backend/.env.'
    );
  }
  return ephemeralDevSecret;
}

function validateProductionConfig() {
  getJwtSecret();

  if (isProductionEnv()) {
    const frontendOrigins = String(process.env.FRONTEND_URL || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (frontendOrigins.length === 0 || frontendOrigins.includes('*')) {
      console.warn(
        'SECURITY WARNING: FRONTEND_URL is not configured with explicit origin(s) for production CORS.'
      );
    }
  }
}

function parsePositiveInt(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!/^\d+$/.test(s)) return null;
  const num = Number(s);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function validatePasswordStrength(password) {
  const str = String(password || '');
  if (str.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (!/[A-Za-z]/.test(str) || !/[0-9]/.test(str)) {
    return 'Password must include at least one letter and one number.';
  }
  return null;
}

function sanitizePlainText(input, maxLen = 2000) {
  if (input === undefined || input === null) return '';
  let str = String(input);
  // Strip ASCII control characters except tab/newline
  str = str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  // Neutralize raw HTML/script angle brackets in stored metadata fields
  str = str.replace(/[<>]/g, '');
  return str.trim().slice(0, maxLen);
}

function assertSafeUploadPath(baseDir, storedFilename) {
  if (!storedFilename || typeof storedFilename !== 'string') {
    throw new Error('Invalid file reference.');
  }
  const cleanName = path.basename(storedFilename);
  if (!cleanName || cleanName !== storedFilename || cleanName.includes('..') || cleanName.includes('\0')) {
    throw new Error('Path traversal attempt blocked.');
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, cleanName);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error('Resolved file path escapes upload directory.');
  }
  return resolvedTarget;
}

function getAllowedCorsOrigins() {
  const raw = String(process.env.FRONTEND_URL || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);
  return raw;
}

module.exports = {
  isProductionEnv,
  getJwtSecret,
  validateProductionConfig,
  parsePositiveInt,
  validatePasswordStrength,
  sanitizePlainText,
  assertSafeUploadPath,
  getAllowedCorsOrigins
};
