const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
require('dotenv').config();
const { UN_SDGS } = require('../utils/sdgConstants');

const dbPath = process.env.DB_PATH || path.join(__dirname, '../../data/barangay.db');

// Ensure database directory exists
const dbDir = path.dirname(dbPath);
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const dbOptions = process.env.DB_VERBOSE === 'true' ? { verbose: console.log } : {};
const db = new Database(dbPath, dbOptions);
db.pragma('foreign_keys = ON');

// Initialize database schema
function initDatabase() {
  db.exec(`
    -- Users table
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('captain','treasurer','secretary','resident')),
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','active','suspended')),
      address TEXT,
      contact TEXT,
      email TEXT,
      valid_id_path TEXT,
      failed_login_attempts INTEGER DEFAULT 0,
      is_locked BOOLEAN DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Password reset OTP codes
    CREATE TABLE IF NOT EXISTS password_reset_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      channel TEXT NOT NULL CHECK(channel IN ('email','sms')),
      destination TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at DATETIME NOT NULL,
      attempts INTEGER DEFAULT 0,
      used BOOLEAN DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Budget items (Annual Investment Program)
    CREATE TABLE IF NOT EXISTS budget_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      department TEXT NOT NULL,
      category TEXT NOT NULL,
      allocated_amount REAL NOT NULL,
      used_amount REAL DEFAULT 0,
      status TEXT DEFAULT 'pending_documents' CHECK(status IN ('pending_documents','planned','ongoing','completed','cancelled')),
      funding_source TEXT,
      aip_year INTEGER,
      description TEXT,
      required_documents TEXT DEFAULT '[]',
      created_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Income records
    CREATE TABLE IF NOT EXISTS income_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      amount REAL NOT NULL,
      date DATE NOT NULL,
      category TEXT NOT NULL,
      description TEXT,
      reference_number TEXT,
      department TEXT,
      recorded_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Expenditure records
    CREATE TABLE IF NOT EXISTS expenditure_records (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      budget_item_id INTEGER REFERENCES budget_items(id),
      description TEXT NOT NULL,
      amount REAL NOT NULL,
      date DATE NOT NULL,
      department TEXT NOT NULL,
      payee TEXT,
      voucher_number TEXT,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      approved_by INTEGER REFERENCES users(id),
      recorded_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Documents
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      type TEXT NOT NULL,
      file_path TEXT NOT NULL,
      file_size INTEGER,
      is_public BOOLEAN DEFAULT false,
      department TEXT,
      budget_item_id INTEGER REFERENCES budget_items(id) ON DELETE SET NULL,
      requirement_label TEXT,
      uploaded_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Budget reports (published)
    CREATE TABLE IF NOT EXISTS budget_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      period TEXT NOT NULL,
      year INTEGER NOT NULL,
      quarter INTEGER,
      total_income REAL,
      total_expenditure REAL,
      total_budget REAL,
      status TEXT DEFAULT 'draft' CHECK(status IN ('draft','published')),
      content TEXT,
      published_by INTEGER REFERENCES users(id),
      published_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Fund status
    CREATE TABLE IF NOT EXISTS fund_status (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fund_name TEXT NOT NULL,
      total_amount REAL NOT NULL,
      available_amount REAL NOT NULL,
      used_amount REAL DEFAULT 0,
      funding_type TEXT,
      fiscal_year INTEGER,
      updated_by INTEGER REFERENCES users(id),
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Notifications
    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id),
      message TEXT NOT NULL,
      type TEXT,
      is_read BOOLEAN DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Audit log
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id),
      action TEXT NOT NULL,
      table_name TEXT,
      record_id INTEGER,
      details TEXT,
      ip_address TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Sustainable Development Goals (UN 17 SDGs)
    CREATE TABLE IF NOT EXISTS sdgs (
      id INTEGER PRIMARY KEY CHECK(id BETWEEN 1 AND 17),
      number INTEGER UNIQUE NOT NULL CHECK(number BETWEEN 1 AND 17),
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      icon TEXT NOT NULL
    );

    -- Project to SDG junction table (many-to-many, prevents duplicates)
    CREATE TABLE IF NOT EXISTS project_sdgs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      budget_item_id INTEGER NOT NULL REFERENCES budget_items(id) ON DELETE CASCADE,
      sdg_id INTEGER NOT NULL REFERENCES sdgs(id) ON DELETE CASCADE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(budget_item_id, sdg_id)
    );

    -- Schema migrations log (ensures one-time data fixes run exactly once)
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- AIP Submissions (Fiscal Year AIP approval & compliance workflow: 7 statuses only)
    CREATE TABLE IF NOT EXISTS aip_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      aip_year INTEGER UNIQUE NOT NULL,
      title TEXT,
      status TEXT NOT NULL DEFAULT 'Draft' CHECK(status IN ('Draft','Submitted','Under Review','In Progress','Return for Compliance','Resubmitted','Approved')),
      submitted_by INTEGER REFERENCES users(id),
      submitted_at DATETIME,
      reviewed_by INTEGER REFERENCES users(id),
      reviewed_at DATETIME,
      approved_by INTEGER REFERENCES users(id),
      approved_at DATETIME,
      rejected_by INTEGER REFERENCES users(id),
      rejected_at DATETIME,
      remarks TEXT,
      missing_requirements TEXT DEFAULT '[]',
      revision_count INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- AIP Approval History (preserves every submission, return, resubmission, approval, rejection)
    CREATE TABLE IF NOT EXISTS aip_approval_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      aip_submission_id INTEGER NOT NULL REFERENCES aip_submissions(id) ON DELETE CASCADE,
      aip_year INTEGER NOT NULL,
      action TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      remarks TEXT,
      missing_requirements TEXT DEFAULT '[]',
      project_count INTEGER DEFAULT 0,
      total_allocated REAL DEFAULT 0,
      snapshot_json TEXT,
      acted_by INTEGER REFERENCES users(id),
      acted_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- AIP Budget Revisions & Price Adjustments (never auto-mutates approved budget_items)
    CREATE TABLE IF NOT EXISTS aip_budget_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      budget_item_id INTEGER NOT NULL REFERENCES budget_items(id) ON DELETE CASCADE,
      aip_year INTEGER NOT NULL,
      original_amount REAL NOT NULL,
      previous_amount REAL NOT NULL,
      requested_amount REAL NOT NULL,
      difference_amount REAL NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'Draft' CHECK(status IN ('Draft','Submitted','Under Review','Returned for Correction','Approved','Rejected')),
      reviewer_remarks TEXT,
      funding_verified BOOLEAN DEFAULT 0,
      requested_by INTEGER REFERENCES users(id),
      requested_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      reviewed_by INTEGER REFERENCES users(id),
      reviewed_at DATETIME,
      approved_by INTEGER REFERENCES users(id),
      approved_at DATETIME,
      rejected_by INTEGER REFERENCES users(id),
      rejected_at DATETIME,
      final_approved_amount REAL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- AIP Revision History
    CREATE TABLE IF NOT EXISTS aip_revision_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      revision_id INTEGER NOT NULL REFERENCES aip_budget_revisions(id) ON DELETE CASCADE,
      action TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      remarks TEXT,
      requested_amount REAL,
      acted_by INTEGER REFERENCES users(id),
      acted_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    -- Documented Fund Releases (distinct from AIP allocation approval and actual income receipt)
    CREATE TABLE IF NOT EXISTS fund_releases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      fund_id INTEGER REFERENCES fund_status(id) ON DELETE SET NULL,
      funding_source TEXT NOT NULL,
      fiscal_year INTEGER NOT NULL,
      amount REAL NOT NULL,
      release_date DATE NOT NULL,
      reference_number TEXT,
      remarks TEXT,
      recorded_by INTEGER REFERENCES users(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_project_sdgs_budget ON project_sdgs(budget_item_id);
    CREATE INDEX IF NOT EXISTS idx_project_sdgs_sdg ON project_sdgs(sdg_id);

    -- Revoked JWT tracking (for secure server-side logout invalidation)
    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti TEXT PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      expires_at DATETIME NOT NULL,
      revoked_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_revoked_tokens_expires ON revoked_tokens(expires_at);
  `);

  console.log('Database tables verified/created successfully.');

  // Run safe incremental migrations for existing databases
  migrateSchema();

  // Seed canonical 17 UN SDGs
  seedSDGs();

  // Seed default admin accounts
  seedAdmins();
}

function migrateSchema() {
  // 1. Users table columns
  const userCols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
  if (!userCols.includes('email')) {
    db.exec('ALTER TABLE users ADD COLUMN email TEXT');
  }
  if (!userCols.includes('failed_login_attempts')) {
    db.exec('ALTER TABLE users ADD COLUMN failed_login_attempts INTEGER DEFAULT 0');
  }
  if (!userCols.includes('is_locked')) {
    db.exec('ALTER TABLE users ADD COLUMN is_locked BOOLEAN DEFAULT 0');
  }
  if (!userCols.includes('token_version')) {
    db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0');
  }

  // 2. Budget items table (needs 'pending_documents' status & required_documents JSON column)
  const budgetMeta = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='budget_items'").get();
  const budgetCols = db.prepare('PRAGMA table_info(budget_items)').all().map(c => c.name);
  if (budgetMeta && (!budgetMeta.sql.includes('pending_documents') || !budgetCols.includes('required_documents'))) {
    console.log('Migrating budget_items table for pending_documents status and required_documents...');
    const hasReqDocs = budgetCols.includes('required_documents');
    db.pragma('foreign_keys = OFF');
    const migrateTx = db.transaction(() => {
      db.exec(`
        CREATE TABLE budget_items_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL,
          department TEXT NOT NULL,
          category TEXT NOT NULL,
          allocated_amount REAL NOT NULL,
          used_amount REAL DEFAULT 0,
          status TEXT DEFAULT 'pending_documents' CHECK(status IN ('pending_documents','planned','ongoing','completed','cancelled')),
          funding_source TEXT,
          aip_year INTEGER,
          description TEXT,
          required_documents TEXT DEFAULT '[]',
          created_by INTEGER REFERENCES users(id),
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
      if (hasReqDocs) {
        db.exec(`
          INSERT INTO budget_items_new (id, title, department, category, allocated_amount, used_amount, status, funding_source, aip_year, description, required_documents, created_by, created_at, updated_at)
          SELECT id, title, department, category, allocated_amount, used_amount, status, funding_source, aip_year, description, COALESCE(required_documents, '[]'), created_by, created_at, updated_at FROM budget_items;
        `);
      } else {
        db.exec(`
          INSERT INTO budget_items_new (id, title, department, category, allocated_amount, used_amount, status, funding_source, aip_year, description, required_documents, created_by, created_at, updated_at)
          SELECT id, title, department, category, allocated_amount, used_amount, status, funding_source, aip_year, description, '[]', created_by, created_at, updated_at FROM budget_items;
        `);
      }
      db.exec('DROP TABLE budget_items;');
      db.exec('ALTER TABLE budget_items_new RENAME TO budget_items;');
    });
    migrateTx();
    db.pragma('foreign_keys = ON');
    console.log('Migrated budget_items table successfully.');
  }

  // 3. Documents table columns (link supporting documents to budget items, income, expenditures, revisions, visibility & history)
  const docCols = db.prepare('PRAGMA table_info(documents)').all().map(c => c.name);
  if (!docCols.includes('budget_item_id')) {
    db.exec('ALTER TABLE documents ADD COLUMN budget_item_id INTEGER REFERENCES budget_items(id) ON DELETE SET NULL');
  }
  if (!docCols.includes('requirement_label')) {
    db.exec('ALTER TABLE documents ADD COLUMN requirement_label TEXT');
  }
  if (!docCols.includes('income_record_id')) {
    db.exec('ALTER TABLE documents ADD COLUMN income_record_id INTEGER REFERENCES income_records(id) ON DELETE SET NULL');
  }
  if (!docCols.includes('expenditure_record_id')) {
    db.exec('ALTER TABLE documents ADD COLUMN expenditure_record_id INTEGER REFERENCES expenditure_records(id) ON DELETE SET NULL');
  }
  if (!docCols.includes('revision_id')) {
    db.exec('ALTER TABLE documents ADD COLUMN revision_id INTEGER REFERENCES aip_budget_revisions(id) ON DELETE SET NULL');
  }
  if (!docCols.includes('attachment_category')) {
    db.exec('ALTER TABLE documents ADD COLUMN attachment_category TEXT');
  }
  if (!docCols.includes('original_filename')) {
    db.exec('ALTER TABLE documents ADD COLUMN original_filename TEXT');
  }
  if (!docCols.includes('mime_type')) {
    db.exec('ALTER TABLE documents ADD COLUMN mime_type TEXT');
  }
  if (!docCols.includes('visibility')) {
    db.exec("ALTER TABLE documents ADD COLUMN visibility TEXT DEFAULT 'internal'");
  }
  if (!docCols.includes('is_archived')) {
    db.exec('ALTER TABLE documents ADD COLUMN is_archived BOOLEAN DEFAULT 0');
  }
  if (!docCols.includes('replaced_by_doc_id')) {
    db.exec('ALTER TABLE documents ADD COLUMN replaced_by_doc_id INTEGER');
  }
  if (!docCols.includes('archived_at')) {
    db.exec('ALTER TABLE documents ADD COLUMN archived_at DATETIME');
  }
  if (!docCols.includes('archived_by')) {
    db.exec('ALTER TABLE documents ADD COLUMN archived_by INTEGER');
  }

  // 4. Budget items additional workflow & revision columns
  const updatedBudgetCols = db.prepare('PRAGMA table_info(budget_items)').all().map(c => c.name);
  if (!updatedBudgetCols.includes('original_allocated_amount')) {
    db.exec('ALTER TABLE budget_items ADD COLUMN original_allocated_amount REAL');
  }
  if (!updatedBudgetCols.includes('approval_status')) {
    db.exec("ALTER TABLE budget_items ADD COLUMN approval_status TEXT DEFAULT 'Draft'");
  }
  if (!updatedBudgetCols.includes('approved_by')) {
    db.exec('ALTER TABLE budget_items ADD COLUMN approved_by INTEGER REFERENCES users(id)');
  }
  if (!updatedBudgetCols.includes('approved_at')) {
    db.exec('ALTER TABLE budget_items ADD COLUMN approved_at DATETIME');
  }
  if (!updatedBudgetCols.includes('rejection_reason')) {
    db.exec('ALTER TABLE budget_items ADD COLUMN rejection_reason TEXT');
  }

  // 5. Income records fiscal year, funding source, reversal & audit columns
  const incomeCols = db.prepare('PRAGMA table_info(income_records)').all().map(c => c.name);
  if (!incomeCols.includes('fiscal_year')) {
    db.exec('ALTER TABLE income_records ADD COLUMN fiscal_year INTEGER');
  }
  if (!incomeCols.includes('funding_source')) {
    db.exec('ALTER TABLE income_records ADD COLUMN funding_source TEXT');
  }
  if (!incomeCols.includes('is_reversed')) {
    db.exec('ALTER TABLE income_records ADD COLUMN is_reversed BOOLEAN DEFAULT 0');
  }
  if (!incomeCols.includes('reversed_at')) {
    db.exec('ALTER TABLE income_records ADD COLUMN reversed_at DATETIME');
  }
  if (!incomeCols.includes('reversed_by')) {
    db.exec('ALTER TABLE income_records ADD COLUMN reversed_by INTEGER');
  }
  if (!incomeCols.includes('reversal_reason')) {
    db.exec('ALTER TABLE income_records ADD COLUMN reversal_reason TEXT');
  }
  if (!incomeCols.includes('updated_by')) {
    db.exec('ALTER TABLE income_records ADD COLUMN updated_by INTEGER');
  }
  if (!incomeCols.includes('updated_at')) {
    db.exec('ALTER TABLE income_records ADD COLUMN updated_at DATETIME');
  }

  // 6. Expenditure records year, category, funding_source, approval timestamps & reversal columns
  const expCols = db.prepare('PRAGMA table_info(expenditure_records)').all().map(c => c.name);
  if (!expCols.includes('aip_year')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN aip_year INTEGER');
  }
  if (!expCols.includes('expense_category')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN expense_category TEXT');
  }
  if (!expCols.includes('funding_source')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN funding_source TEXT');
  }
  if (!expCols.includes('approved_at')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN approved_at DATETIME');
  }
  if (!expCols.includes('rejected_at')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN rejected_at DATETIME');
  }
  if (!expCols.includes('rejection_reason')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN rejection_reason TEXT');
  }
  if (!expCols.includes('is_reversed')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN is_reversed BOOLEAN DEFAULT 0');
  }
  if (!expCols.includes('reversed_at')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN reversed_at DATETIME');
  }
  if (!expCols.includes('reversed_by')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN reversed_by INTEGER');
  }
  if (!expCols.includes('reversal_reason')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN reversal_reason TEXT');
  }
  if (!expCols.includes('updated_by')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN updated_by INTEGER');
  }
  if (!expCols.includes('updated_at')) {
    db.exec('ALTER TABLE expenditure_records ADD COLUMN updated_at DATETIME');
  }

  // 7. Fund status received/released/opening balance columns
  const fundCols = db.prepare('PRAGMA table_info(fund_status)').all().map(c => c.name);
  if (!fundCols.includes('released_amount')) {
    db.exec('ALTER TABLE fund_status ADD COLUMN released_amount REAL DEFAULT 0');
  }
  if (!fundCols.includes('received_amount')) {
    db.exec('ALTER TABLE fund_status ADD COLUMN received_amount REAL DEFAULT 0');
  }
  if (!fundCols.includes('opening_balance')) {
    db.exec('ALTER TABLE fund_status ADD COLUMN opening_balance REAL DEFAULT 0');
  }

  // 8. Budget reports extra metrics columns
  const reportCols = db.prepare('PRAGMA table_info(budget_reports)').all().map(c => c.name);
  if (!reportCols.includes('approved_budget')) {
    db.exec('ALTER TABLE budget_reports ADD COLUMN approved_budget REAL DEFAULT 0');
  }
  if (!reportCols.includes('available_fund_balance')) {
    db.exec('ALTER TABLE budget_reports ADD COLUMN available_fund_balance REAL DEFAULT 0');
  }
  if (!reportCols.includes('pending_expenditures')) {
    db.exec('ALTER TABLE budget_reports ADD COLUMN pending_expenditures REAL DEFAULT 0');
  }
  if (!reportCols.includes('pending_revisions_count')) {
    db.exec('ALTER TABLE budget_reports ADD COLUMN pending_revisions_count INTEGER DEFAULT 0');
  }
  if (!reportCols.includes('approved_revisions_count')) {
    db.exec('ALTER TABLE budget_reports ADD COLUMN approved_revisions_count INTEGER DEFAULT 0');
  }
  if (!reportCols.includes('details_json')) {
    db.exec('ALTER TABLE budget_reports ADD COLUMN details_json TEXT');
  }

  // Indexes for performance & attachment lookups
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_docs_budget_item ON documents(budget_item_id);
    CREATE INDEX IF NOT EXISTS idx_docs_income ON documents(income_record_id);
    CREATE INDEX IF NOT EXISTS idx_docs_expenditure ON documents(expenditure_record_id);
    CREATE INDEX IF NOT EXISTS idx_docs_revision ON documents(revision_id);
    CREATE INDEX IF NOT EXISTS idx_revisions_budget_item ON aip_budget_revisions(budget_item_id);
    CREATE INDEX IF NOT EXISTS idx_revisions_year ON aip_budget_revisions(aip_year);
  `);

  // One-time safe data integrity backfill migration
  const migKey = '2026_12_07_financial_integrity_v2';
  const alreadyMigrated = db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(migKey);
  if (!alreadyMigrated) {
    db.transaction(() => {
      db.exec(`
        UPDATE budget_items
        SET original_allocated_amount = allocated_amount
        WHERE original_allocated_amount IS NULL;

        UPDATE budget_items
        SET approval_status = CASE
          WHEN status IN ('planned', 'ongoing', 'completed') THEN 'Approved'
          ELSE 'Draft'
        END
        WHERE approval_status IS NULL OR approval_status = '';

        UPDATE income_records
        SET fiscal_year = CAST(strftime('%Y', date) AS INTEGER)
        WHERE fiscal_year IS NULL AND date IS NOT NULL;

        UPDATE income_records
        SET funding_source = category
        WHERE funding_source IS NULL OR funding_source = '';

        UPDATE expenditure_records
        SET aip_year = COALESCE(
          (SELECT b.aip_year FROM budget_items b WHERE b.id = expenditure_records.budget_item_id),
          CAST(strftime('%Y', date) AS INTEGER)
        )
        WHERE aip_year IS NULL;

        UPDATE expenditure_records
        SET funding_source = (SELECT b.funding_source FROM budget_items b WHERE b.id = expenditure_records.budget_item_id)
        WHERE funding_source IS NULL AND budget_item_id IS NOT NULL;

        UPDATE expenditure_records
        SET expense_category = (SELECT b.category FROM budget_items b WHERE b.id = expenditure_records.budget_item_id)
        WHERE expense_category IS NULL AND budget_item_id IS NOT NULL;

        UPDATE documents
        SET visibility = CASE WHEN is_public = 1 AND budget_item_id IS NULL AND income_record_id IS NULL AND expenditure_record_id IS NULL AND revision_id IS NULL THEN 'public' ELSE 'internal' END;
      `);

      // Seed aip_submissions headers for existing years without overwriting any projects
      const years = db.prepare('SELECT DISTINCT aip_year FROM budget_items WHERE aip_year IS NOT NULL').all();
      const hasApprovedInYearStmt = db.prepare("SELECT COUNT(*) AS cnt FROM budget_items WHERE aip_year = ? AND approval_status = 'Approved'");
      const totalInYearStmt = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(allocated_amount), 0) AS total FROM budget_items WHERE aip_year = ?');
      const insertSubStmt = db.prepare(`
        INSERT OR IGNORE INTO aip_submissions (aip_year, title, status, remarks)
        VALUES (?, ?, ?, ?)
      `);
      const insertHistStmt = db.prepare(`
        INSERT INTO aip_approval_history (aip_submission_id, aip_year, action, from_status, to_status, remarks, project_count, total_allocated)
        VALUES (?, ?, 'Migrated', NULL, ?, ?, ?, ?)
      `);

      for (const { aip_year } of years) {
        const approvedCnt = hasApprovedInYearStmt.get(aip_year).cnt;
        const stats = totalInYearStmt.get(aip_year);
        const initialStatus = approvedCnt > 0 && approvedCnt === stats.cnt ? 'Approved' : 'Draft';
        const res = insertSubStmt.run(
          aip_year,
          `FY ${aip_year} Annual Investment Program (AIP)`,
          initialStatus,
          'Existing AIP projects preserved during financial workflow upgrade.'
        );
        if (res.changes > 0) {
          insertHistStmt.run(
            res.lastInsertRowid,
            aip_year,
            initialStatus,
            'Initial AIP submission record created for existing fiscal year projects.',
            stats.cnt,
            stats.total
          );
        }
      }

      // Separate AIP allocation from actual received cash for existing auto-seeded fund_status rows
      // ONLY if there are zero income_records, zero expenditure_records, and zero fund_releases.
      const incomeCnt = db.prepare('SELECT COUNT(*) AS c FROM income_records').get().c;
      const expCnt = db.prepare('SELECT COUNT(*) AS c FROM expenditure_records').get().c;
      const relCnt = db.prepare('SELECT COUNT(*) AS c FROM fund_releases').get().c;
      if (incomeCnt === 0 && expCnt === 0 && relCnt === 0) {
        db.exec(`
          UPDATE fund_status
          SET total_amount = 0,
              available_amount = 0,
              used_amount = 0,
              received_amount = 0,
              released_amount = 0;
        `);
      }

      db.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(migKey);
    })();
    console.log('Applied financial integrity schema migration:', migKey);
  }

  // 7. One-time safe status classification migration (7 AIP statuses + Return for Compliance)
  const statusMigKey = '2026_12_09_status_classifications_v1';
  const statusMigDone = db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(statusMigKey);
  if (!statusMigDone) {
    const aipMeta = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='aip_submissions'").get();
    const needsAipRebuild = aipMeta && (
      aipMeta.sql.includes('Returned for Correction') ||
      aipMeta.sql.includes("'Rejected'") ||
      !aipMeta.sql.includes("'In Progress'") ||
      !aipMeta.sql.includes("'Return for Compliance'")
    );

    if (needsAipRebuild) {
      db.pragma('foreign_keys = OFF');
      try {
        db.transaction(() => {
          db.exec(`
            CREATE TABLE aip_submissions_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              aip_year INTEGER UNIQUE NOT NULL,
              title TEXT,
              status TEXT NOT NULL DEFAULT 'Draft' CHECK(status IN ('Draft','Submitted','Under Review','In Progress','Return for Compliance','Resubmitted','Approved')),
              submitted_by INTEGER REFERENCES users(id),
              submitted_at DATETIME,
              reviewed_by INTEGER REFERENCES users(id),
              reviewed_at DATETIME,
              approved_by INTEGER REFERENCES users(id),
              approved_at DATETIME,
              rejected_by INTEGER REFERENCES users(id),
              rejected_at DATETIME,
              remarks TEXT,
              missing_requirements TEXT DEFAULT '[]',
              revision_count INTEGER DEFAULT 0,
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
              updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );

            INSERT INTO aip_submissions_new (
              id, aip_year, title, status,
              submitted_by, submitted_at, reviewed_by, reviewed_at,
              approved_by, approved_at, rejected_by, rejected_at,
              remarks, missing_requirements, revision_count, created_at, updated_at
            )
            SELECT
              id, aip_year, title,
              CASE
                WHEN status IN ('Returned for Correction', 'Rejected') THEN 'Return for Compliance'
                WHEN status IN ('Draft','Submitted','Under Review','In Progress','Return for Compliance','Resubmitted','Approved') THEN status
                ELSE 'Draft'
              END,
              submitted_by, submitted_at, reviewed_by, reviewed_at,
              approved_by, approved_at, rejected_by, rejected_at,
              remarks, missing_requirements, revision_count, created_at, updated_at
            FROM aip_submissions;

            DROP TABLE aip_submissions;
            ALTER TABLE aip_submissions_new RENAME TO aip_submissions;
          `);
        })();
      } finally {
        db.pragma('foreign_keys = ON');
      }
    }

    db.transaction(() => {
      db.exec(`
        UPDATE budget_items
        SET approval_status = 'Return for Compliance'
        WHERE approval_status IN ('Returned for Correction', 'Rejected');

        UPDATE aip_approval_history
        SET from_status = CASE
              WHEN from_status IN ('Returned for Correction', 'Rejected') THEN 'Return for Compliance'
              ELSE from_status
            END,
            to_status = CASE
              WHEN to_status IN ('Returned for Correction', 'Rejected') THEN 'Return for Compliance'
              ELSE to_status
            END,
            action = CASE
              WHEN action IN ('Returned for Correction', 'Rejected') THEN 'Return for Compliance'
              ELSE action
            END;
      `);
      db.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(statusMigKey);
    })();
    console.log('Applied status classification migration:', statusMigKey);
  }

  // One-time cleanup of empty orphan fund_status rows (e.g. accidental FY 2026 bucket with 0 balances and no approved AIP)
  const orphanMigKey = '2026_12_09_clean_orphan_funds_v1';
  const orphanMigDone = db.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(orphanMigKey);
  if (!orphanMigDone) {
    db.transaction(() => {
      const deleted = db.prepare(`
        DELETE FROM fund_status
        WHERE COALESCE(opening_balance, 0) = 0
          AND COALESCE(received_amount, 0) = 0
          AND COALESCE(released_amount, 0) = 0
          AND COALESCE(total_amount, 0) = 0
          AND COALESCE(used_amount, 0) = 0
          AND COALESCE(available_amount, 0) = 0
          AND id NOT IN (SELECT DISTINCT fund_id FROM fund_releases WHERE fund_id IS NOT NULL)
          AND fiscal_year NOT IN (
            SELECT aip_year FROM aip_submissions WHERE status = 'Approved'
            UNION
            SELECT DISTINCT aip_year FROM budget_items WHERE aip_year IS NOT NULL AND status != 'cancelled' AND approval_status = 'Approved'
          )
      `).run();
      db.prepare('INSERT INTO schema_migrations (name) VALUES (?)').run(orphanMigKey);
      if (deleted.changes > 0) {
        console.log(`Cleaned up ${deleted.changes} empty orphan fund_status row(s)`);
      }
    })();
  }
}

function seedSDGs() {
  const upsertStmt = db.prepare(`
    INSERT INTO sdgs (id, number, name, color, icon)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      number = excluded.number,
      name = excluded.name,
      color = excluded.color,
      icon = excluded.icon
  `);

  const seedTx = db.transaction((items) => {
    for (const sdg of items) {
      upsertStmt.run(sdg.id, sdg.number, sdg.name, sdg.color, sdg.icon);
    }
  });
  seedTx(UN_SDGS);
}

function seedAdmins() {
  const adminUsers = [
    {
      username: 'captain',
      password: 'captain123',
      full_name: 'Fullbert E. Madroño',
      role: 'captain',
      status: 'active',
      address: 'Barangay Pagawan Hall',
      contact: '09123456789'
    },
    {
      username: 'treasurer',
      password: 'treasurer123',
      full_name: 'Mary Jane C. Jamdoiong',
      role: 'treasurer',
      status: 'active',
      address: 'Barangay Pagawan Hall',
      contact: '09987654321'
    },
    {
      username: 'secretary',
      password: 'secretary123',
      full_name: 'Jennifer G. Talasan',
      role: 'secretary',
      status: 'active',
      address: 'Barangay Pagawan Hall',
      contact: '09112223333'
    }
  ];

  const checkUserStmt = db.prepare('SELECT id, full_name FROM users WHERE username = ?');
  const insertUserStmt = db.prepare(`
    INSERT INTO users (username, password, full_name, role, status, address, contact)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const updateUserStmt = db.prepare(`UPDATE users SET full_name = ? WHERE id = ?`);

  adminUsers.forEach(user => {
    const existing = checkUserStmt.get(user.username);
    if (!existing) {
      const hashedPassword = bcrypt.hashSync(user.password, 10);
      insertUserStmt.run(
        user.username,
        hashedPassword,
        user.full_name,
        user.role,
        user.status,
        user.address,
        user.contact
      );
      console.log(`Seeded admin user: ${user.username} (${user.full_name})`);
    } else if (existing.full_name.includes('(Admin)')) {
      updateUserStmt.run(user.full_name, existing.id);
      console.log(`Updated admin user full name: ${user.username} -> ${user.full_name}`);
    }
  });
}

// Helper to log audit events
function logAudit(userId, action, tableName, recordId, details, ipAddress = '127.0.0.1') {
  try {
    const stmt = db.prepare(`
      INSERT INTO audit_log (user_id, action, table_name, record_id, details, ip_address)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    stmt.run(userId, action, tableName, recordId, details, ipAddress);
  } catch (error) {
    console.error('Failed to log audit trail:', error);
  }
}

// Helper to create notifications
function createNotification(userId, message, type = 'info') {
  try {
    const stmt = db.prepare(`
      INSERT INTO notifications (user_id, message, type, is_read)
      VALUES (?, ?, ?, 0)
    `);
    stmt.run(userId, message, type);
  } catch (error) {
    console.error('Failed to create notification:', error);
  }
}

// Helper to notify all admins of specific roles
function notifyAdmins(message, type = 'info', targetRoles = ['captain', 'treasurer', 'secretary']) {
  try {
    const placeHolders = targetRoles.map(() => '?').join(',');
    const stmt = db.prepare(`SELECT id FROM users WHERE role IN (${placeHolders})`);
    const admins = stmt.all(...targetRoles);
    
    const insertNotification = db.prepare(`
      INSERT INTO notifications (user_id, message, type, is_read)
      VALUES (?, ?, ?, 0)
    `);
    
    const transaction = db.transaction((adminsList) => {
      for (const admin of adminsList) {
        insertNotification.run(admin.id, message, type);
      }
    });
    
    transaction(admins);
  } catch (error) {
    console.error('Failed to notify admins:', error);
  }
}

module.exports = {
  db,
  initDatabase,
  logAudit,
  createNotification,
  notifyAdmins
};
