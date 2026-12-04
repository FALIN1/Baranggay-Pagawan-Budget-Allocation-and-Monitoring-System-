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

const db = new Database(dbPath, { verbose: console.log });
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

    CREATE INDEX IF NOT EXISTS idx_project_sdgs_budget ON project_sdgs(budget_item_id);
    CREATE INDEX IF NOT EXISTS idx_project_sdgs_sdg ON project_sdgs(sdg_id);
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

  // 3. Documents table columns (link supporting documents to budget items)
  const docCols = db.prepare('PRAGMA table_info(documents)').all().map(c => c.name);
  if (!docCols.includes('budget_item_id')) {
    db.exec('ALTER TABLE documents ADD COLUMN budget_item_id INTEGER REFERENCES budget_items(id) ON DELETE SET NULL');
  }
  if (!docCols.includes('requirement_label')) {
    db.exec('ALTER TABLE documents ADD COLUMN requirement_label TEXT');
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
