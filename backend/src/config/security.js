const crypto = require('crypto');
const path = require('path');

const ROLES = {
  CREATOR: 'creator',
  CAPTAIN: 'barangay_captain',
  TREASURER: 'barangay_treasurer',
  SECRETARY: 'barangay_secretary',
  RESIDENT: 'resident'
};

const ADMIN_ROLES = [
  ROLES.CAPTAIN,
  ROLES.TREASURER,
  ROLES.SECRETARY
];

const PRIVILEGED_ROLES = [
  ROLES.CREATOR,
  ...ADMIN_ROLES
];

const ROLE_LABELS = {
  [ROLES.CREATOR]: 'Creator',
  [ROLES.CAPTAIN]: 'Barangay Captain',
  [ROLES.TREASURER]: 'Barangay Treasurer',
  [ROLES.SECRETARY]: 'Barangay Secretary',
  [ROLES.RESIDENT]: 'Resident'
};

function getRoleLabel(role) {
  return ROLE_LABELS[role] || 'User';
}

const WEAK_SECRET_VALUES = new Set([
  'super_secret_key_for_barangay_budget',
  'change_this_to_a_strong_random_secret',
  'change_this_bootstrap_secret',
  'secret',
  'changeme',
  'default',
  'barangay_secret',
  'jwt_secret'
]);

// Ephemeral in-memory secrets used ONLY in non-production when env vars are omitted.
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
      'SECURITY WARNING: JWT_SECRET is missing or weak (<32 chars). Using an ephemeral random development secret.'
    );
  }
  return ephemeralDevSecret;
}

function getCreatorBootstrapSecret() {
  const configured = String(process.env.CREATOR_BOOTSTRAP_SECRET || '').trim();
  const isWeak = !configured || configured.length < 24 || WEAK_SECRET_VALUES.has(configured.toLowerCase());
  if (isWeak) {
    return null;
  }
  return configured;
}

function timingSafeSecretEqual(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function validateProductionConfig() {
  getJwtSecret();

  if (isProductionEnv()) {
    if (!String(process.env.DATABASE_URL || '').trim()) {
      throw new Error('FATAL SECURITY ERROR: DATABASE_URL is required in production.');
    }
    const frontendOrigins = String(process.env.FRONTEND_URL || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    if (frontendOrigins.length === 0 || frontendOrigins.includes('*')) {
      console.warn(
        'SECURITY WARNING: FRONTEND_URL is not configured with explicit origin(s) for production CORS.'
      );
    }
    if (!String(process.env.SUPABASE_URL || '').trim() || !String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()) {
      console.warn(
        'SECURITY WARNING: SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not configured; private file uploads will fail.'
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
  str = str.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  str = str.replace(/[<>]/g, '');
  return str.trim().slice(0, maxLen);
}

function assertSafeObjectKey(storedKey) {
  if (!storedKey || typeof storedKey !== 'string') {
    throw new Error('Invalid file reference.');
  }
  if (storedKey.includes('..') || storedKey.includes('\0') || storedKey.startsWith('/')) {
    throw new Error('Path traversal attempt blocked.');
  }
  return storedKey;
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
  return String(process.env.FRONTEND_URL || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);
}

/**
 * Redacts Creator user identifiers, names, and action timestamps from records
 * when viewed by any account other than the authenticated Creator.
 */
function redactCreatorMetadata(record, creatorIdsSet, viewerRole) {
  if (!record || viewerRole === ROLES.CREATOR || !creatorIdsSet || creatorIdsSet.size === 0) {
    return record;
  }
  const clone = { ...record };
  const actorPairs = [
    ['created_by', 'created_by_name', ['created_at', 'updated_at']],
    ['recorded_by', 'recorded_by_name', ['created_at', 'updated_at']],
    ['updated_by', 'updated_by_name', ['updated_at']],
    ['approved_by', 'approved_by_name', ['approved_at']],
    ['submitted_by', 'submitted_by_name', ['submitted_at']],
    ['reviewed_by', 'reviewed_by_name', ['reviewed_at']],
    ['acted_by', 'acted_by_name', ['acted_at']],
    ['uploaded_by', 'uploaded_by_name', ['created_at', 'uploaded_at']],
    ['published_by', 'published_by_name', ['published_at', 'created_at']],
    ['reversed_by', 'reversed_by_name', ['reversed_at']],
    ['requested_by', 'requested_by_name', ['requested_at', 'created_at']]
  ];

  for (const [idField, nameField, tsFields] of actorPairs) {
    const actorId = clone[idField] !== undefined && clone[idField] !== null ? Number(clone[idField]) : null;
    if (actorId && creatorIdsSet.has(actorId)) {
      clone[idField] = null;
      if (nameField in clone) clone[nameField] = 'System';
      for (const tsField of tsFields) {
        if (tsField in clone) clone[tsField] = null;
      }
    }
  }
  return clone;
}

async function getCreatorIdSet(db) {
  const rows = await db.all('SELECT id FROM users WHERE role = $1', [ROLES.CREATOR]);
  return new Set(rows.map(r => Number(r.id)));
}

module.exports = {
  ROLES,
  ADMIN_ROLES,
  PRIVILEGED_ROLES,
  ROLE_LABELS,
  getRoleLabel,
  isProductionEnv,
  getJwtSecret,
  getCreatorBootstrapSecret,
  timingSafeSecretEqual,
  validateProductionConfig,
  parsePositiveInt,
  validatePasswordStrength,
  sanitizePlainText,
  assertSafeObjectKey,
  assertSafeUploadPath,
  getAllowedCorsOrigins,
  redactCreatorMetadata,
  getCreatorIdSet
};
