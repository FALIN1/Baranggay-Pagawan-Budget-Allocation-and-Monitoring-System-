const { Pool } = require('pg');
const dns = require('dns');
const net = require('net');
const { UN_SDGS } = require('../utils/sdgConstants');

let pool = null;
let initPromise = null;

function shouldUseSsl(connectionString) {
  if (!connectionString) return false;
  if (String(process.env.PGSSL || '').toLowerCase() === 'disable') return false;
  if (connectionString.includes('localhost') || connectionString.includes('127.0.0.1')) return false;
  return true;
}

function getPool() {
  if (!pool) {
    const connectionString = String(process.env.DATABASE_URL || '').trim();
    if (!connectionString) {
      throw new Error('DATABASE_URL environment variable is not configured.');
    }
    const useSsl = shouldUseSsl(connectionString);
    pool = new Pool({
      connectionString,
      max: Number(process.env.PG_POOL_MAX || 10),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: Number(process.env.PG_CONNECTION_TIMEOUT_MS || 20000),
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
      allowExitOnIdle: Boolean(process.env.VERCEL),
      ssl: useSsl
        ? {
            rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED === 'true' || Boolean(process.env.PG_SSL_CA),
            ...(process.env.PG_SSL_CA ? { ca: process.env.PG_SSL_CA } : {})
          }
        : false
    });
    pool.on('error', (err) => {
      console.error('PostgreSQL pool idle client error:', err?.message || 'Unknown pool error');
    });
  }
  return pool;
}

/**
 * Runs a safe, secret-free diagnostic on DATABASE_URL to classify connectivity issues
 * (DNS, network/firewall, SSL/TLS, authentication, or timeout) without printing credentials.
 */
async function diagnoseDatabaseConnection(err = null) {
  const raw = String(process.env.DATABASE_URL || '').trim();
  if (!raw) {
    return { category: 'MISSING_CONFIG', detail: 'DATABASE_URL is not set.' };
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { category: 'INVALID_URI', detail: 'DATABASE_URL is not a valid PostgreSQL URI.' };
  }

  const host = parsed.hostname;
  const port = Number(parsed.port) || 5432;
  const sslEnabled = shouldUseSsl(raw);
  const msg = String(err?.message || '').toLowerCase();
  const code = String(err?.code || '').toUpperCase();

  if (code === '28P01' || code === '28000' || msg.includes('password authentication failed')) {
    return { category: 'AUTH_ERROR', host, port, sslEnabled, detail: `Authentication failed for ${host}:${port}. Verify DB password and pooler username format (postgres.<project-ref>).` };
  }
  if (msg.includes('ssl') || msg.includes('tls') || msg.includes('self signed') || code === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
    return { category: 'SSL_ERROR', host, port, sslEnabled, detail: `SSL/TLS handshake failed connecting to ${host}:${port}.` };
  }

  // Check DNS resolution
  const dnsResult = await new Promise((resolve) => {
    dns.lookup(host, { all: true }, (dnsErr, addresses) => {
      if (dnsErr) return resolve({ ok: false, error: dnsErr.code || dnsErr.message });
      resolve({ ok: true, count: Array.isArray(addresses) ? addresses.length : 0 });
    });
  });

  if (!dnsResult.ok) {
    return { category: 'DNS_ERROR', host, port, sslEnabled, detail: `DNS lookup failed for ${host} (${dnsResult.error}).` };
  }

  // Check raw TCP reachability
  const tcpResult = await new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 6000 }, () => {
      socket.destroy();
      resolve({ ok: true });
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolve({ ok: false, reason: 'TCP_TIMEOUT' });
    });
    socket.on('error', (tcpErr) => {
      socket.destroy();
      resolve({ ok: false, reason: tcpErr.code || tcpErr.message });
    });
  });

  if (!tcpResult.ok) {
    return {
      category: tcpResult.reason === 'TCP_TIMEOUT' ? 'CONNECTION_TIMEOUT' : 'NETWORK_ERROR',
      host,
      port,
      sslEnabled,
      detail: `Cannot reach ${host}:${port} over TCP (${tcpResult.reason}). Check internet/firewall or Supabase pooler port 6543.`
    };
  }

  if (msg.includes('timeout') || code === 'ETIMEDOUT') {
    return {
      category: 'CONNECTION_TIMEOUT',
      host,
      port,
      sslEnabled,
      detail: `TCP reached ${host}:${port}, but PostgreSQL handshake/query timed out (Supabase project may be waking up or under load).`
    };
  }

  return {
    category: 'DATABASE_ERROR',
    host,
    port,
    sslEnabled,
    detail: err?.message || `PostgreSQL error connecting to ${host}:${port}.`
  };
}

function setTestPool(customPool) {
  pool = customPool;
  initPromise = null;
}

function makeQueryApi(executor) {
  return {
    async query(sql, params = []) {
      return executor.query(sql, params);
    },
    async get(sql, params = []) {
      const res = await executor.query(sql, params);
      return res.rows[0] || null;
    },
    async all(sql, params = []) {
      const res = await executor.query(sql, params);
      return res.rows;
    },
    async run(sql, params = []) {
      const res = await executor.query(sql, params);
      return {
        rowCount: res.rowCount,
        rows: res.rows,
        id: res.rows[0]?.id ?? null
      };
    }
  };
}

const db = {
  async query(sql, params = []) {
    return getPool().query(sql, params);
  },
  async get(sql, params = []) {
    const res = await getPool().query(sql, params);
    return res.rows[0] || null;
  },
  async all(sql, params = []) {
    const res = await getPool().query(sql, params);
    return res.rows;
  },
  async run(sql, params = []) {
    const res = await getPool().query(sql, params);
    return {
      rowCount: res.rowCount,
      rows: res.rows,
      id: res.rows[0]?.id ?? null
    };
  },
  async exec(sql) {
    return getPool().query(sql);
  },
  async withTransaction(fn) {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const txApi = makeQueryApi(client);
      const result = await fn(txApi);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        console.error('Rollback error:', rbErr.message);
      }
      throw err;
    } finally {
      client.release();
    }
  }
};

async function backfillAipReferenceCodesFromDescription() {
  const rows = await db.all(
    `SELECT id, description
     FROM budget_items
     WHERE (aip_reference_code IS NULL OR TRIM(aip_reference_code) = '')
       AND description IS NOT NULL
       AND description ILIKE '%AIP Ref:%'`
  );
  for (const row of rows) {
    const match = String(row.description).match(/AIP\s*Ref:\s*([^|\r\n]+)/i);
    if (!match) continue;
    const extracted = match[1].replace(/\s*-\s*/g, '-').trim();
    if (!extracted) continue;
    await db.run(
      'UPDATE budget_items SET aip_reference_code = $1 WHERE id = $2 AND (aip_reference_code IS NULL OR TRIM(aip_reference_code) = \'\')',
      [extracted, row.id]
    );
  }
}

async function runSchemaInitialization() {
  // Fast-path for already-initialized databases on serverless cold starts.
  // IMPORTANT: the newest migration (v7) must also be present — otherwise an
  // existing database (e.g. production) would silently skip new columns.
  try {
    const appliedV8 = await db.get("SELECT 1 FROM schema_migrations WHERE name = 'v8_resident_deleted_status' LIMIT 1");
    if (appliedV8) return;
    const appliedV7 = await db.get("SELECT 1 FROM schema_migrations WHERE name = 'v7_project_sdgs_primary' LIMIT 1");
    if (appliedV7) {
      await db.exec(`
        ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check;
        ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('pending','active','suspended','replaced','deleted'));
        ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
      `);
      await db.run(
        "INSERT INTO schema_migrations (name) VALUES ('v8_resident_deleted_status') ON CONFLICT (name) DO NOTHING"
      );
      return;
    }
    const appliedV6 = await db.get("SELECT 1 FROM schema_migrations WHERE name = 'v6_aip_reference_code' LIMIT 1");
    if (appliedV6) {
      await db.exec(`
        ALTER TABLE project_sdgs ADD COLUMN IF NOT EXISTS is_primary BOOLEAN DEFAULT FALSE;
      `);
      await db.run(
        "INSERT INTO schema_migrations (name) VALUES ('v7_project_sdgs_primary') ON CONFLICT (name) DO NOTHING"
      );
      return;
    }
    const appliedV5 = await db.get("SELECT 1 FROM schema_migrations WHERE name = 'v5_processing_pipeline' LIMIT 1");
    if (appliedV5) {
      await db.exec(`
        ALTER TABLE budget_items ADD COLUMN IF NOT EXISTS aip_reference_code TEXT;
        ALTER TABLE project_sdgs ADD COLUMN IF NOT EXISTS is_primary BOOLEAN DEFAULT FALSE;
      `);
      await backfillAipReferenceCodesFromDescription();
      await db.run(
        "INSERT INTO schema_migrations (name) VALUES ('v6_aip_reference_code') ON CONFLICT (name) DO NOTHING"
      );
      await db.run(
        "INSERT INTO schema_migrations (name) VALUES ('v7_project_sdgs_primary') ON CONFLICT (name) DO NOTHING"
      );
      return;
    }
    const hasV4 = await db.get("SELECT 1 FROM schema_migrations WHERE name = 'v4_immediate_redaction' LIMIT 1");
    if (hasV4) {
      // Pre-v5 database: apply only the idempotent v5+v6 delta, then record them.
      await db.exec(`
        ALTER TABLE budget_items ADD COLUMN IF NOT EXISTS aip_reference_code TEXT;
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_status TEXT DEFAULT 'completed';
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_error TEXT;
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_attempts INTEGER DEFAULT 0;
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_claimed_at TIMESTAMPTZ;
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS preview_payload TEXT;
        ALTER TABLE documents ADD COLUMN IF NOT EXISTS preview_updated_at TIMESTAMPTZ;
      `);
      await db.exec(`
        CREATE INDEX IF NOT EXISTS idx_documents_process_status ON documents(process_status, process_updated_at ASC);
      `);
      await backfillAipReferenceCodesFromDescription();
      await db.run(
        "INSERT INTO schema_migrations (name) VALUES ('v5_processing_pipeline') ON CONFLICT (name) DO NOTHING"
      );
      await db.run(
        "INSERT INTO schema_migrations (name) VALUES ('v6_aip_reference_code') ON CONFLICT (name) DO NOTHING"
      );
      return;
    }
  } catch {
    // schema_migrations does not exist yet — proceed with full schema setup
  }

  await db.exec(`
    -- Users table (Creator, three official Barangay Admin roles, and Residents)
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('creator','barangay_captain','barangay_treasurer','barangay_secretary','resident')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','active','suspended','replaced','deleted')),
      address TEXT,
      contact TEXT,
      email TEXT,
      valid_id_path TEXT,
      failed_login_attempts INTEGER DEFAULT 0,
      is_locked BOOLEAN DEFAULT FALSE,
      token_version INTEGER NOT NULL DEFAULT 0,
      invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      replaced_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      replaced_at TIMESTAMPTZ,
      deleted_at TIMESTAMPTZ,
      deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_single_creator
      ON users(role) WHERE role = 'creator';

    CREATE UNIQUE INDEX IF NOT EXISTS idx_single_active_admin_role
      ON users(role) WHERE role IN ('barangay_captain','barangay_treasurer','barangay_secretary') AND status = 'active';

    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
      ON users(LOWER(email)) WHERE email IS NOT NULL AND TRIM(email) != '';

    -- Creator-issued Admin Invitations (single-use, hashed token)
    CREATE TABLE IF NOT EXISTS admin_invitations (
      id SERIAL PRIMARY KEY,
      role TEXT NOT NULL CHECK(role IN ('barangay_captain','barangay_treasurer','barangay_secretary')),
      full_name TEXT NOT NULL,
      email TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pending' CHECK(status IN ('Pending','Accepted','Expired','Revoked')),
      expires_at TIMESTAMPTZ NOT NULL,
      invited_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      accepted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      accepted_at TIMESTAMPTZ,
      revoked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      revoked_at TIMESTAMPTZ,
      replaced_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Password reset OTP codes (Email only, hashed 6-digit OTP & reset token)
    CREATE TABLE IF NOT EXISTS password_reset_codes (
      id SERIAL PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel TEXT NOT NULL DEFAULT 'email' CHECK(channel = 'email'),
      destination TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      reset_token_hash TEXT,
      expires_at TIMESTAMPTZ NOT NULL,
      attempts INTEGER DEFAULT 0,
      used BOOLEAN DEFAULT FALSE,
      verified_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Persisted JWT revocation list (serverless-safe across Vercel invocations)
    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti TEXT PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL,
      revoked_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Budget items (Annual Investment Program)
    CREATE TABLE IF NOT EXISTS budget_items (
      id SERIAL PRIMARY KEY,
      aip_reference_code TEXT,
      title TEXT NOT NULL,
      department TEXT NOT NULL,
      category TEXT NOT NULL,
      allocated_amount DOUBLE PRECISION NOT NULL,
      original_allocated_amount DOUBLE PRECISION,
      used_amount DOUBLE PRECISION DEFAULT 0,
      status TEXT DEFAULT 'pending_documents' CHECK(status IN ('pending_documents','planned','ongoing','completed','cancelled')),
      approval_status TEXT DEFAULT 'Draft',
      funding_source TEXT,
      aip_year INTEGER,
      description TEXT,
      required_documents TEXT DEFAULT '[]',
      approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_at TIMESTAMPTZ,
      rejection_reason TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Income records
    CREATE TABLE IF NOT EXISTS income_records (
      id SERIAL PRIMARY KEY,
      source TEXT NOT NULL,
      amount DOUBLE PRECISION NOT NULL,
      date DATE NOT NULL,
      category TEXT NOT NULL,
      funding_source TEXT,
      fiscal_year INTEGER,
      description TEXT,
      reference_number TEXT,
      department TEXT,
      is_reversed BOOLEAN DEFAULT FALSE,
      reversal_reason TEXT,
      reversed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reversed_at TIMESTAMPTZ,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ,
      recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Expenditure records
    CREATE TABLE IF NOT EXISTS expenditure_records (
      id SERIAL PRIMARY KEY,
      budget_item_id INTEGER REFERENCES budget_items(id) ON DELETE SET NULL,
      description TEXT NOT NULL,
      amount DOUBLE PRECISION NOT NULL,
      date DATE NOT NULL,
      department TEXT NOT NULL,
      expense_category TEXT,
      funding_source TEXT,
      aip_year INTEGER,
      payee TEXT,
      voucher_number TEXT,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      rejection_reason TEXT,
      approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_at TIMESTAMPTZ,
      is_reversed BOOLEAN DEFAULT FALSE,
      reversal_reason TEXT,
      reversed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reversed_at TIMESTAMPTZ,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ,
      recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- AIP Submissions (Fiscal Year AIP approval & resubmission workflow)
    CREATE TABLE IF NOT EXISTS aip_submissions (
      id SERIAL PRIMARY KEY,
      aip_year INTEGER UNIQUE NOT NULL,
      title TEXT,
      status TEXT NOT NULL DEFAULT 'Draft' CHECK(status IN ('Draft','Submitted','Under Review','In Progress','Return for Compliance','Resubmitted','Approved')),
      submitted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      submitted_at TIMESTAMPTZ,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMPTZ,
      approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_at TIMESTAMPTZ,
      rejected_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      rejected_at TIMESTAMPTZ,
      remarks TEXT,
      missing_requirements TEXT DEFAULT '[]',
      revision_count INTEGER DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- AIP Approval History
    CREATE TABLE IF NOT EXISTS aip_approval_history (
      id SERIAL PRIMARY KEY,
      aip_submission_id INTEGER NOT NULL REFERENCES aip_submissions(id) ON DELETE CASCADE,
      aip_year INTEGER NOT NULL,
      action TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      remarks TEXT,
      missing_requirements TEXT DEFAULT '[]',
      project_count INTEGER DEFAULT 0,
      total_allocated DOUBLE PRECISION DEFAULT 0,
      snapshot_json TEXT,
      acted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      acted_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- AIP Budget Revisions & Price Adjustments
    CREATE TABLE IF NOT EXISTS aip_budget_revisions (
      id SERIAL PRIMARY KEY,
      budget_item_id INTEGER NOT NULL REFERENCES budget_items(id) ON DELETE CASCADE,
      aip_year INTEGER NOT NULL,
      original_amount DOUBLE PRECISION NOT NULL,
      previous_amount DOUBLE PRECISION NOT NULL,
      requested_amount DOUBLE PRECISION NOT NULL,
      difference_amount DOUBLE PRECISION NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Draft' CHECK(status IN ('Draft','Submitted','Under Review','Returned for Correction','Approved','Rejected')),
      reviewer_remarks TEXT,
      funding_verified BOOLEAN DEFAULT FALSE,
      requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      requested_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMPTZ,
      approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      approved_at TIMESTAMPTZ,
      rejected_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      rejected_at TIMESTAMPTZ,
      final_approved_amount DOUBLE PRECISION,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- AIP Revision History
    CREATE TABLE IF NOT EXISTS aip_revision_history (
      id SERIAL PRIMARY KEY,
      revision_id INTEGER NOT NULL REFERENCES aip_budget_revisions(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      remarks TEXT,
      requested_amount DOUBLE PRECISION,
      acted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      acted_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Documents (stored in Supabase private storage, never local disk)
    CREATE TABLE IF NOT EXISTS documents (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      type TEXT NOT NULL,
      file_path TEXT NOT NULL,
      storage_bucket TEXT DEFAULT 'barangay-documents',
      file_size INTEGER,
      is_public BOOLEAN DEFAULT FALSE,
      visibility TEXT DEFAULT 'internal',
      department TEXT,
      budget_item_id INTEGER REFERENCES budget_items(id) ON DELETE SET NULL,
      requirement_label TEXT,
      income_record_id INTEGER REFERENCES income_records(id) ON DELETE SET NULL,
      expenditure_record_id INTEGER REFERENCES expenditure_records(id) ON DELETE SET NULL,
      revision_id INTEGER REFERENCES aip_budget_revisions(id) ON DELETE SET NULL,
      attachment_category TEXT,
      original_filename TEXT,
      mime_type TEXT,
      is_archived BOOLEAN DEFAULT FALSE,
      replaced_by_id INTEGER,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Budget reports (published)
    CREATE TABLE IF NOT EXISTS budget_reports (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      period TEXT NOT NULL,
      year INTEGER NOT NULL,
      quarter INTEGER,
      total_income DOUBLE PRECISION,
      total_expenditure DOUBLE PRECISION,
      total_budget DOUBLE PRECISION,
      total_released DOUBLE PRECISION DEFAULT 0,
      available_balance DOUBLE PRECISION DEFAULT 0,
      pending_expenditure DOUBLE PRECISION DEFAULT 0,
      status TEXT DEFAULT 'draft' CHECK(status IN ('draft','published')),
      content TEXT,
      published_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      published_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Fund status
    CREATE TABLE IF NOT EXISTS fund_status (
      id SERIAL PRIMARY KEY,
      fund_name TEXT NOT NULL,
      total_amount DOUBLE PRECISION NOT NULL,
      available_amount DOUBLE PRECISION NOT NULL,
      used_amount DOUBLE PRECISION DEFAULT 0,
      opening_balance DOUBLE PRECISION DEFAULT 0,
      released_amount DOUBLE PRECISION DEFAULT 0,
      received_amount DOUBLE PRECISION DEFAULT 0,
      funding_type TEXT,
      fiscal_year INTEGER,
      updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Documented Fund Releases
    CREATE TABLE IF NOT EXISTS fund_releases (
      id SERIAL PRIMARY KEY,
      fund_id INTEGER REFERENCES fund_status(id) ON DELETE SET NULL,
      funding_source TEXT NOT NULL,
      fiscal_year INTEGER NOT NULL,
      amount DOUBLE PRECISION NOT NULL,
      release_date DATE NOT NULL,
      reference_number TEXT,
      remarks TEXT,
      recorded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Notifications
    CREATE TABLE IF NOT EXISTS notifications (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      message TEXT NOT NULL,
      type TEXT,
      is_read BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Audit log
    CREATE TABLE IF NOT EXISTS audit_log (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      table_name TEXT,
      record_id INTEGER,
      details TEXT,
      ip_address TEXT,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Sustainable Development Goals (UN 17 SDGs)
    CREATE TABLE IF NOT EXISTS sdgs (
      id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 17),
      number INTEGER UNIQUE NOT NULL CHECK(number BETWEEN 1 AND 17),
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      icon TEXT NOT NULL
    );

    -- Project to SDG junction table
    CREATE TABLE IF NOT EXISTS project_sdgs (
      id SERIAL PRIMARY KEY,
      budget_item_id INTEGER NOT NULL REFERENCES budget_items(id) ON DELETE CASCADE,
      sdg_id INTEGER NOT NULL REFERENCES sdgs(id) ON DELETE CASCADE,
      is_primary BOOLEAN DEFAULT FALSE,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(budget_item_id, sdg_id)
    );

    -- Schema migrations log
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    );

    -- Performance indexes for high-frequency queries
    CREATE INDEX IF NOT EXISTS idx_budget_items_year_status ON budget_items(aip_year, status);
    CREATE INDEX IF NOT EXISTS idx_budget_items_year_dept_status ON budget_items(aip_year, department, status);
    CREATE INDEX IF NOT EXISTS idx_budget_items_approval_status ON budget_items(approval_status, aip_year);
    CREATE INDEX IF NOT EXISTS idx_budget_items_ref_code ON budget_items(aip_reference_code);
    CREATE INDEX IF NOT EXISTS idx_project_sdgs_sdg_budget ON project_sdgs(sdg_id, budget_item_id);
    CREATE INDEX IF NOT EXISTS idx_income_records_year_date ON income_records(fiscal_year, date);
    CREATE INDEX IF NOT EXISTS idx_expenditure_records_year_status ON expenditure_records(aip_year, status);
    CREATE INDEX IF NOT EXISTS idx_expenditure_records_budget_id ON expenditure_records(budget_item_id);
    CREATE INDEX IF NOT EXISTS idx_documents_links_archived ON documents(budget_item_id, income_record_id, expenditure_record_id, is_archived);
    CREATE INDEX IF NOT EXISTS idx_audit_log_created_at ON audit_log(created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_project_sdgs_budget ON project_sdgs(budget_item_id);
    CREATE INDEX IF NOT EXISTS idx_project_sdgs_sdg ON project_sdgs(sdg_id);
    CREATE INDEX IF NOT EXISTS idx_docs_budget_item ON documents(budget_item_id);
    CREATE INDEX IF NOT EXISTS idx_docs_income ON documents(income_record_id);
    CREATE INDEX IF NOT EXISTS idx_docs_expenditure ON documents(expenditure_record_id);
    CREATE INDEX IF NOT EXISTS idx_docs_revision ON documents(revision_id);
    CREATE INDEX IF NOT EXISTS idx_revisions_budget_item ON aip_budget_revisions(budget_item_id);
    CREATE INDEX IF NOT EXISTS idx_revisions_year ON aip_budget_revisions(aip_year);
    CREATE INDEX IF NOT EXISTS idx_invitations_token_hash ON admin_invitations(token_hash);
    CREATE INDEX IF NOT EXISTS idx_otp_user_id ON password_reset_codes(user_id);
    CREATE INDEX IF NOT EXISTS idx_docs_public_vis ON documents(is_public, visibility, is_archived);
    CREATE INDEX IF NOT EXISTS idx_docs_uploaded_by ON documents(uploaded_by);
    CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_fund_releases_fund_id ON fund_releases(fund_id);
    CREATE INDEX IF NOT EXISTS idx_fund_releases_year_source ON fund_releases(fiscal_year, funding_source);
    CREATE INDEX IF NOT EXISTS idx_income_records_year_rev ON income_records(fiscal_year, is_reversed);
    CREATE INDEX IF NOT EXISTS idx_exp_records_year_status_rev ON expenditure_records(aip_year, status, is_reversed);
    CREATE INDEX IF NOT EXISTS idx_revisions_year_status ON aip_budget_revisions(aip_year, status);
  `);

  await seedSDGs();
  await db.exec(`
    ALTER TABLE budget_items ADD COLUMN IF NOT EXISTS aip_reference_code TEXT;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS redaction_status TEXT DEFAULT 'none';
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS redaction_boxes TEXT DEFAULT '[]';
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS original_file_path TEXT;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS redacted_file_path TEXT;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS redacted_mime_type TEXT;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS redacted_file_size INTEGER;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS redacted_at TIMESTAMPTZ;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS redacted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_status TEXT DEFAULT 'completed';
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_error TEXT;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_attempts INTEGER DEFAULT 0;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_claimed_at TIMESTAMPTZ;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS process_updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;
    ALTER TABLE users DROP CONSTRAINT IF EXISTS users_status_check;
    ALTER TABLE users ADD CONSTRAINT users_status_check CHECK (status IN ('pending','active','suspended','replaced','deleted'));
    ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS preview_payload TEXT;
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS preview_updated_at TIMESTAMPTZ;
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS category TEXT DEFAULT 'Budget Report';
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS report_source TEXT DEFAULT 'generated';
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS description TEXT;
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS file_name TEXT;
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS file_path TEXT;
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS storage_bucket TEXT;
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS mime_type TEXT;
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS file_size INTEGER;
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS sha256_hash TEXT;
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
    ALTER TABLE budget_reports ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP;
  `);
  await db.exec(`
    CREATE INDEX IF NOT EXISTS idx_documents_process_status ON documents(process_status, process_updated_at ASC);
    CREATE INDEX IF NOT EXISTS idx_budget_reports_year_cat ON budget_reports(year, category);
  `);
  await backfillAipReferenceCodesFromDescription();
  await db.run(
    "INSERT INTO schema_migrations (name) VALUES ('v6_aip_reference_code') ON CONFLICT (name) DO NOTHING"
  );
  await db.run(
    "INSERT INTO schema_migrations (name) VALUES ('v7_project_sdgs_primary') ON CONFLICT (name) DO NOTHING"
  );
  await db.run(
    "INSERT INTO schema_migrations (name) VALUES ('v8_resident_deleted_status') ON CONFLICT (name) DO NOTHING"
  );
  await db.run(
    "INSERT INTO schema_migrations (name) VALUES ('v5_processing_pipeline') ON CONFLICT (name) DO NOTHING"
  );
  await db.run(
    "INSERT INTO schema_migrations (name) VALUES ('v2_perf_indexes') ON CONFLICT (name) DO NOTHING"
  );
  await db.run(
    "INSERT INTO schema_migrations (name) VALUES ('v3_doc_redaction') ON CONFLICT (name) DO NOTHING"
  );
  await db.run(
    "INSERT INTO schema_migrations (name) VALUES ('v4_immediate_redaction') ON CONFLICT (name) DO NOTHING"
  );
}

async function seedSDGs() {
  const countRow = await db.get('SELECT COUNT(id)::int AS cnt FROM sdgs');
  if (Number(countRow?.cnt || 0) >= UN_SDGS.length) {
    return;
  }
  for (const sdg of UN_SDGS) {
    await db.run(
      `INSERT INTO sdgs (id, number, name, color, icon)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         number = EXCLUDED.number,
         name = EXCLUDED.name,
         color = EXCLUDED.color,
         icon = EXCLUDED.icon`,
      [sdg.id, sdg.number, sdg.name, sdg.color, sdg.icon]
    );
  }
}

async function initDatabase() {
  if (!initPromise) {
    initPromise = runSchemaInitialization().catch(err => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

async function logAudit(userId, action, tableName = null, recordId = null, details = null, ipAddress = null) {
  try {
    await db.run(
      `INSERT INTO audit_log (user_id, action, table_name, record_id, details, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId || null, action, tableName, recordId, details, ipAddress]
    );
  } catch (err) {
    console.error('Audit log error:', err.message);
  }
}

module.exports = {
  db,
  getPool,
  setTestPool,
  initDatabase,
  diagnoseDatabaseConnection,
  logAudit
};
