#!/usr/bin/env node
/**
 * Isolated Security & Functional Verification Suite (never touches production barangay.db).
 * Uses a temporary SQLite database in os.tmpdir().
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

const testTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pagawan-sec-test-'));
const testDbPath = path.join(testTmpRoot, 'test-barangay.db');

process.env.NODE_ENV = 'test';
process.env.DB_PATH = testDbPath;
process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex');
process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.PORT = '0';

const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const bcrypt = require('bcryptjs');

const { initDatabase, db } = require('../src/db/database');
const security = require('../src/config/security');
const { scanAndValidateUploadedFile, quarantineDir } = require('../src/utils/fileScanner');
const { createSystemBackup, verifyBackupIntegrity, restoreBackupToDirectory } = require('../src/utils/backup');

const authRoutes = require('../src/routes/auth');
const userRoutes = require('../src/routes/users');
const budgetRoutes = require('../src/routes/budget');
const incomeRoutes = require('../src/routes/income');
const expRoutes = require('../src/routes/expenditures');
const docRoutes = require('../src/routes/documents');
const fundRoutes = require('../src/routes/funds');
const auditRoutes = require('../src/routes/audit');
const backupRoutes = require('../src/routes/backups');
const dashboardRoutes = require('../src/routes/dashboard');
const reportsRoutes = require('../src/routes/reports');

function buildTestApp(allowedOrigins = ['http://approved.example']) {
  const app = express();
  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"]
      }
    },
    frameguard: { action: 'deny' }
  }));
  app.use(cors((req, cb) => {
    const origin = req.headers.origin;
    const reqHost = String(req.headers.host || '').toLowerCase();
    if (!origin) return cb(null, { origin: true });
    let originHost = '';
    try { originHost = new URL(origin).host.toLowerCase(); } catch {}
    if ((reqHost && originHost === reqHost) || allowedOrigins.includes(origin)) {
      return cb(null, { origin: true });
    }
    const err = new Error('CORS blocked');
    err.status = 403;
    return cb(err);
  }));
  app.use(express.json({ limit: '1mb' }));
  app.use('/uploads', (req, res) => res.status(403).json({ message: 'Blocked static access' }));
  app.use('/api/auth', authRoutes);
  app.use('/api/users', userRoutes);
  app.use('/api/budget', budgetRoutes);
  app.use('/api/income', incomeRoutes);
  app.use('/api/expenditures', expRoutes);
  app.use('/api/documents', docRoutes);
  app.use('/api/funds', fundRoutes);
  app.use('/api/audit', auditRoutes);
  app.use('/api/backups', backupRoutes);
  app.use('/api/dashboard', dashboardRoutes);
  app.use('/api/reports', reportsRoutes);
  app.use((err, req, res, next) => {
    if (err instanceof require('multer').MulterError) {
      return res.status(400).json({ message: err.message });
    }
    res.status(err.status || 400).json({ message: err.message || 'Error' });
  });
  return app;
}

async function reqJson(baseUrl, method, urlPath, { token, body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  let data = null;
  const text = await res.text();
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, headers: res.headers, data };
}

async function runTests() {
  initDatabase();
  const app = buildTestApp();
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const results = [];
  const pass = (name) => results.push({ name, status: 'PASS' });

  try {
    // 1. Production JWT secret enforcement
    const prevNodeEnv = process.env.NODE_ENV;
    const prevJwt = process.env.JWT_SECRET;
    process.env.NODE_ENV = 'production';
    process.env.JWT_SECRET = 'super_secret_key_for_barangay_budget';
    assert.throws(() => security.getJwtSecret(), /FATAL SECURITY ERROR/);
    process.env.NODE_ENV = prevNodeEnv;
    process.env.JWT_SECRET = prevJwt;
    pass('Missing/weak production JWT_SECRET rejected');

    // Seed resident user for RBAC/IDOR/Lockout tests
    const resPassHash = bcrypt.hashSync('Resident123', 10);
    const resUser = db.prepare(`
      INSERT INTO users (username, password, full_name, role, status, email, valid_id_path)
      VALUES ('resident_test', ?, 'Test Resident', 'resident', 'active', 'res@example.com', 'resident-id-test.png')
    `).run(resPassHash);
    const residentId = resUser.lastInsertRowid;

    // 2. Security headers (Helmet)
    const hdrCheck = await reqJson(baseUrl, 'GET', '/api/audit');
    assert.strictEqual(hdrCheck.status, 401);
    assert.strictEqual(hdrCheck.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(hdrCheck.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(hdrCheck.headers.get('content-security-policy'));
    assert.strictEqual(hdrCheck.headers.get('x-powered-by'), null);
    pass('Helmet CSP, X-Frame-Options, nosniff, no X-Powered-By');

    // 3. CORS restriction
    const corsBlocked = await reqJson(baseUrl, 'GET', '/api/audit', { headers: { Origin: 'https://evil.attacker.test' } });
    assert.strictEqual(corsBlocked.status, 403);
    pass('CORS blocks unauthorized origins');

    // 4. SQL injection attempt in login
    const sqliLogin = await reqJson(baseUrl, 'POST', '/api/auth/login', {
      body: { username: "' OR '1'='1", password: "' OR '1'='1" }
    });
    assert.strictEqual(sqliLogin.status, 401);
    pass('SQL injection in login fails safely');

    // 5. Captain, Treasurer, Secretary login (including same-origin Origin header) & token invalidation on logout
    const capLogin = await reqJson(baseUrl, 'POST', '/api/auth/login', {
      headers: { Origin: baseUrl },
      body: { username: 'captain', password: 'captain123' }
    });
    assert.strictEqual(capLogin.status, 200);
    const secLogin = await reqJson(baseUrl, 'POST', '/api/auth/login', {
      headers: { Origin: baseUrl },
      body: { username: 'secretary', password: 'secretary123' }
    });
    assert.strictEqual(secLogin.status, 200);
    const capToken = capLogin.data.token;
    const capMe1 = await reqJson(baseUrl, 'GET', '/api/auth/me', { token: capToken });
    assert.strictEqual(capMe1.status, 200);
    const logoutRes = await reqJson(baseUrl, 'POST', '/api/auth/logout', { token: capToken });
    assert.strictEqual(logoutRes.status, 200);
    const capMeAfterLogout = await reqJson(baseUrl, 'GET', '/api/auth/me', { token: capToken });
    assert.strictEqual(capMeAfterLogout.status, 403);
    pass('JWT logout revokes token immediately server-side');

    // Re-login captain & treasurer & resident
    const capToken2 = (await reqJson(baseUrl, 'POST', '/api/auth/login', { body: { username: 'captain', password: 'captain123' } })).data.token;
    const treasToken = (await reqJson(baseUrl, 'POST', '/api/auth/login', { body: { username: 'treasurer', password: 'treasurer123' } })).data.token;
    const resToken = (await reqJson(baseUrl, 'POST', '/api/auth/login', { body: { username: 'resident_test', password: 'Resident123' } })).data.token;

    // 6. RBAC & IDOR & Privilege Escalation
    assert.strictEqual((await reqJson(baseUrl, 'GET', '/api/audit', { token: resToken })).status, 403);
    assert.strictEqual((await reqJson(baseUrl, 'GET', '/api/backups', { token: treasToken })).status, 403);
    const privEsc = await reqJson(baseUrl, 'PUT', `/api/users/${residentId}`, {
      token: resToken,
      body: { role: 'captain' }
    });
    assert.strictEqual(privEsc.status, 403);
    const idorAdmin = await reqJson(baseUrl, 'PUT', '/api/users/1', {
      token: treasToken,
      body: { full_name: 'Hacked Captain' }
    });
    assert.strictEqual(idorAdmin.status, 403);
    pass('RBAC, IDOR, and privilege escalation blocked (403)');

    // 7. Static /uploads blocked for resident-id
    const staticIdLeak = await reqJson(baseUrl, 'GET', '/uploads/resident-id-test.png');
    assert.strictEqual(staticIdLeak.status, 403);
    pass('Direct /uploads/resident-id access blocked (403)');

    // 8. Brute-force lockout (3 failed attempts -> 423)
    for (let i = 0; i < 2; i++) {
      const fail = await reqJson(baseUrl, 'POST', '/api/auth/login', { body: { username: 'resident_test', password: 'WrongPassword1' } });
      assert.strictEqual(fail.status, 401);
    }
    const lockedRes = await reqJson(baseUrl, 'POST', '/api/auth/login', { body: { username: 'resident_test', password: 'WrongPassword1' } });
    assert.strictEqual(lockedRes.status, 423);
    pass('Brute-force 3-attempt account lockout enforced (423)');

    // 9. XSS sanitization helper
    assert.strictEqual(security.sanitizePlainText('<script>alert(1)</script>Road Rehab'), 'scriptalert(1)/scriptRoad Rehab');
    pass('XSS angle-bracket sanitization strips script tags');

    // 10. File upload signature, malware detection, and quarantine
    const fakePdf = path.join(testTmpRoot, 'evil.pdf');
    fs.writeFileSync(fakePdf, Buffer.from('MZ\x90\x00This is an EXE disguised as PDF'));
    const scan1 = scanAndValidateUploadedFile({ path: fakePdf, originalname: 'evil.pdf' }, { allowedExts: new Set(['.pdf']) });
    assert.strictEqual(scan1.safe, false);
    assert.ok(!fs.existsSync(fakePdf), 'Fake PDF must be moved out of temp/uploads into quarantine');
    assert.ok(fs.existsSync(scan1.quarantinedPath), 'Quarantined file must exist in quarantine/');
    // Clean up test quarantine artifacts
    try { fs.unlinkSync(scan1.quarantinedPath); fs.unlinkSync(`${scan1.quarantinedPath}.quarantine.json`); } catch {}

    const jsPdf = path.join(testTmpRoot, 'js.pdf');
    fs.writeFileSync(jsPdf, Buffer.from('%PDF-1.4\n1 0 obj << /JavaScript (app.alert(1)) >> endobj'));
    const scan2 = scanAndValidateUploadedFile({ path: jsPdf, originalname: 'js.pdf' }, { allowedExts: new Set(['.pdf']) });
    assert.strictEqual(scan2.safe, false);
    try { fs.unlinkSync(scan2.quarantinedPath); fs.unlinkSync(`${scan2.quarantinedPath}.quarantine.json`); } catch {}

    const validPng = path.join(testTmpRoot, 'ok.png');
    fs.writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]));
    const scan3 = scanAndValidateUploadedFile({ path: validPng, originalname: 'ok.png' }, { allowedExts: new Set(['.png']) });
    assert.strictEqual(scan3.safe, true);
    pass('Malicious & spoofed file signatures rejected and quarantined; valid PNG accepted');

    // 11. Accounting, AIP workflow, Budget Revisions & Expenditure integrity
    // Income must be rejected before an Approved AIP exists for FY 2024
    const incBeforeApprove = await reqJson(baseUrl, 'POST', '/api/income', {
      token: treasToken,
      body: {
        source: 'National Tax Allotment (NTA)',
        amount: 400000,
        date: '2024-02-01',
        category: 'National Tax Allotment (NTA)',
        fiscal_year: 2024,
        reference_number: 'NTA-PRE-BLOCK',
        description: 'Should be rejected without approved AIP'
      }
    });
    assert.strictEqual(incBeforeApprove.status, 400);
    assert.ok(String(incBeforeApprove.data.message || '').includes('No approved AIP found for this fiscal year'));

    const projRes = await reqJson(baseUrl, 'POST', '/api/budget', {
      token: capToken2,
      body: {
        title: 'Drainage Upgrade',
        department: 'Infrastructure',
        category: '20% Development Fund',
        allocated_amount: 100000,
        funding_source: 'National Tax Allotment (NTA)',
        aip_year: 2024,
        required_documents: ['Program of Works']
      }
    });
    assert.strictEqual(projRes.status, 201);
    const projId = projRes.data.id;

    // Submit -> Under Review -> In Progress -> Return for Compliance -> Resubmitted -> Approved (7 AIP statuses; no Rejected)
    const sub1 = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/submit', { token: capToken2, body: { remarks: 'Initial AIP' } });
    assert.strictEqual(sub1.data.status, 'Submitted');
    const rejBlocked = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/review', { token: capToken2, body: { action: 'reject', remarks: 'Should fail' } });
    assert.strictEqual(rejBlocked.status, 400);
    const ur = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/review', { token: capToken2, body: { action: 'under_review', remarks: 'Reviewing' } });
    assert.strictEqual(ur.data.status, 'Under Review');
    const inp = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/review', { token: capToken2, body: { action: 'in_progress', remarks: 'In progress review' } });
    assert.strictEqual(inp.data.status, 'In Progress');
    const ret = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/review', { token: capToken2, body: { action: 'return', remarks: 'Missing POW' } });
    assert.strictEqual(ret.data.status, 'Return for Compliance');
    const resub = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/submit', { token: capToken2, body: { remarks: 'Resubmitted after compliance' } });
    assert.strictEqual(resub.data.status, 'Resubmitted');

    // Unapproved AIP must NOT report Pending Release or Released
    const subsPreApprove = await reqJson(baseUrl, 'GET', '/api/budget/aip-submissions', { token: capToken2 });
    assert.strictEqual(subsPreApprove.data[0].funding_status, null);

    // Mark project document requirement satisfied directly for test, then approve AIP
    db.prepare(`
      INSERT INTO documents (title, type, file_path, file_size, is_public, visibility, department, budget_item_id, requirement_label, is_archived, uploaded_by)
      VALUES ('POW.pdf', 'Supporting Document', 'test-pow.pdf', 1024, 0, 'internal', 'Infrastructure', ?, 'Program of Works', 0, 1)
    `).run(projId);
    db.prepare("UPDATE budget_items SET status = 'planned', required_documents = ? WHERE id = ?")
      .run(JSON.stringify([{ label: 'Program of Works', checked: true }]), projId);
    const appAip = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/review', { token: capToken2, body: { action: 'approve', remarks: 'Approved' } });
    assert.strictEqual(appAip.status, 200);
    assert.strictEqual(appAip.data.status, 'Approved');

    // Approved AIP without income or fund_releases must report 'Pending Release'
    const subsPostApprove = await reqJson(baseUrl, 'GET', '/api/budget/aip-submissions', { token: capToken2 });
    assert.strictEqual(subsPostApprove.data[0].funding_status, 'Pending Release');

    // Eligible years & recording multiple NTA receipts into existing FY 2024 card (no duplicate FY cards)
    const eligRes = await reqJson(baseUrl, 'GET', '/api/income/eligible-years', { token: treasToken });
    assert.strictEqual(eligRes.status, 200);
    assert.ok(eligRes.data.includes(2024) && !eligRes.data.includes(2026), 'Only approved AIP years must be eligible for income');

    const incRes1 = await reqJson(baseUrl, 'POST', '/api/income', {
      token: treasToken,
      body: {
        source: 'National Tax Allotment (NTA)',
        amount: 400000,
        date: '2024-02-01',
        category: 'National Tax Allotment (NTA)',
        fiscal_year: 2024,
        reference_number: 'NTA-TEST-001',
        description: 'NTA Q1 receipt'
      }
    });
    assert.strictEqual(incRes1.status, 201);

    const incRes2 = await reqJson(baseUrl, 'POST', '/api/income', {
      token: treasToken,
      body: {
        source: 'National Tax Allotment (NTA)',
        amount: 100000,
        date: '2024-03-01',
        category: 'National Tax Allotment (NTA)',
        fiscal_year: 2024,
        reference_number: 'NTA-TEST-002',
        description: 'NTA Q1 supplemental receipt'
      }
    });
    assert.strictEqual(incRes2.status, 201);

    const fundsAfterIncome = await reqJson(baseUrl, 'GET', '/api/funds', { token: treasToken });
    assert.strictEqual(fundsAfterIncome.status, 200);
    assert.ok(fundsAfterIncome.data.every(f => Number(f.fiscal_year) === 2024), 'Fund Status must only display fiscal years with an approved AIP');
    const gfRows2024 = fundsAfterIncome.data.filter(f => Number(f.fiscal_year) === 2024 && f.fund_name === 'General Fund');
    assert.strictEqual(gfRows2024.length, 1, 'Multiple NTA receipts must not create duplicate General Fund cards');
    assert.ok(Math.abs(gfRows2024[0].received_amount - 500000) < 0.01, 'Both NTA receipts must sum inside the existing FY 2024 General Fund card');
    assert.strictEqual(gfRows2024[0].funding_status, 'Released', 'General Fund card must show Released once valid NTA income is recorded');

    // Approved AIP with valid NTA income must report 'Released' without requiring manual fund_releases
    const subsPostIncome = await reqJson(baseUrl, 'GET', '/api/budget/aip-submissions', { token: capToken2 });
    assert.strictEqual(subsPostIncome.data[0].funding_status, 'Released');

    // Recording a valid fund release flips Funding Status to 'Released'
    const relRes = await reqJson(baseUrl, 'POST', '/api/funds/releases', {
      token: treasToken,
      body: {
        funding_source: 'National Tax Allotment (NTA)',
        fiscal_year: 2024,
        amount: 200000,
        release_date: '2024-02-15',
        reference_number: 'REL-2024-001'
      }
    });
    assert.strictEqual(relRes.status, 201);
    const subsPostRelease = await reqJson(baseUrl, 'GET', '/api/budget/aip-submissions', { token: capToken2 });
    assert.strictEqual(subsPostRelease.data[0].funding_status, 'Released');

    // Project Implementation Status: Not Yet Started -> Ongoing -> Completed independently
    const projUpdOngoing = await reqJson(baseUrl, 'PUT', `/api/budget/${projId}`, { token: capToken2, body: { status: 'Ongoing' } });
    assert.strictEqual(projUpdOngoing.status, 200);
    const projList1 = await reqJson(baseUrl, 'GET', '/api/budget?year=2024', { token: capToken2 });
    assert.strictEqual(projList1.data[0].implementation_status, 'Ongoing');
    const projUpdNotStarted = await reqJson(baseUrl, 'PUT', `/api/budget/${projId}`, { token: capToken2, body: { status: 'Not Yet Started' } });
    assert.strictEqual(projUpdNotStarted.status, 200);
    const projList2 = await reqJson(baseUrl, 'GET', '/api/budget?year=2024', { token: capToken2 });
    assert.strictEqual(projList2.data[0].implementation_status, 'Not Yet Started');

    // Budget revision request & approval (100k -> 120k)
    const revCreate = await reqJson(baseUrl, 'POST', '/api/budget/revisions', {
      token: treasToken,
      body: { budget_item_id: projId, requested_amount: 120000, reason: 'Cement price increase', submit_now: 'true' }
    });
    assert.strictEqual(revCreate.status, 201);
    const revApprove = await reqJson(baseUrl, 'POST', `/api/budget/revisions/${revCreate.data.id}/action`, {
      token: capToken2,
      body: { action: 'approve', remarks: 'Verified funds', funding_verified: true }
    });
    assert.strictEqual(revApprove.status, 200);
    const projAfterRev = db.prepare('SELECT original_allocated_amount, allocated_amount FROM budget_items WHERE id = ?').get(projId);
    assert.strictEqual(projAfterRev.original_allocated_amount, 100000);
    assert.strictEqual(projAfterRev.allocated_amount, 120000);

    // Expenditure overspend check & pending vs approved deduction
    const expPending = await reqJson(baseUrl, 'POST', '/api/expenditures', {
      token: treasToken,
      body: {
        budget_item_id: projId,
        description: 'Gravel delivery',
        amount: 30000,
        date: '2024-03-01',
        department: 'Infrastructure',
        payee: 'ABC Hardware',
        voucher_number: 'DV-2024-001'
      }
    });
    assert.strictEqual(expPending.status, 201);
    assert.strictEqual(db.prepare('SELECT used_amount FROM budget_items WHERE id = ?').get(projId).used_amount, 0);
    const expApprove = await reqJson(baseUrl, 'PUT', `/api/expenditures/${expPending.data.id}/approve`, {
      token: capToken2,
      body: { decision: 'approved' }
    });
    assert.strictEqual(expApprove.status, 200);
    assert.strictEqual(db.prepare('SELECT used_amount FROM budget_items WHERE id = ?').get(projId).used_amount, 30000);
    const overspend = await reqJson(baseUrl, 'POST', '/api/expenditures', {
      token: treasToken,
      body: {
        budget_item_id: projId,
        description: 'Overspend attempt',
        amount: 100000,
        date: '2024-03-02',
        department: 'Infrastructure',
        payee: 'ABC Hardware',
        voucher_number: 'DV-2024-002'
      }
    });
    assert.strictEqual(overspend.status, 400);

    // Optional Disbursement Reference Number + statutory fund (SK Fund 10%) drawing from General Fund/NTA cash
    const skProjInsert = db.prepare(`
      INSERT INTO budget_items (title, department, category, allocated_amount, original_allocated_amount, used_amount, status, approval_status, funding_source, aip_year, required_documents, created_by)
      VALUES ('SK Youth Program', 'Sangguniang Kabataan (SK)', 'MOOE', 50000, 50000, 0, 'planned', 'Approved', 'SK Fund 10%', 2024, ?, 1)
    `).run(JSON.stringify([{ label: 'Program of Works', checked: true }]));
    const skProjId = skProjInsert.lastInsertRowid;
    db.prepare(`
      INSERT INTO documents (title, type, file_path, file_size, is_public, visibility, department, budget_item_id, requirement_label, is_archived, uploaded_by)
      VALUES ('POW2.pdf', 'Supporting Document', 'test-pow2.pdf', 1024, 0, 'internal', 'Sangguniang Kabataan (SK)', ?, 'Program of Works', 0, 1)
    `).run(skProjId);
    const skExpNoRef = await reqJson(baseUrl, 'POST', '/api/expenditures', {
      token: treasToken,
      body: {
        budget_item_id: skProjId,
        description: 'SK expenses without ref',
        amount: '24,000.50',
        date: '2024-12-31',
        department: 'Sangguniang Kabataan (SK)',
        payee: 'SK Council',
        voucher_number: ''
      }
    });
    assert.strictEqual(skExpNoRef.status, 201);
    const skExpApp = await reqJson(baseUrl, 'PUT', `/api/expenditures/${skExpNoRef.data.id}/approve`, {
      token: capToken2,
      body: { decision: 'approved' }
    });
    assert.strictEqual(skExpApp.status, 200);
    const funds2024 = await reqJson(baseUrl, 'GET', '/api/funds?year=2024', { token: capToken2 });
    const gfRow = funds2024.data.find(f => f.fund_name === 'General Fund');
    const skRow = funds2024.data.find(f => f.fund_name === 'SK Fund 10%');
    assert.ok(gfRow && Math.abs(gfRow.used_amount - 30000) < 0.01, 'General Fund must only reflect General Fund disbursements (not SK)');
    assert.ok(gfRow && Math.abs(gfRow.cash_utilization - 25) < 0.01, 'General Fund cash_utilization must equal 30000 / 120000 * 100 = 25%');
    assert.ok(skRow && Math.abs(skRow.used_amount - 24000.50) < 0.01, 'SK Fund 10% must reflect its own approved SK disbursement');
    assert.ok(skRow && Math.abs(skRow.remaining_allocation - 25999.50) < 0.01, 'SK Fund 10% remaining_allocation must equal AIP allocated minus SK used');
    assert.ok(skRow && Math.abs(skRow.cash_utilization - 48.00) < 0.02, 'SK Fund 10% cash_utilization must equal 24000.50 / 50000 * 100 = 48.00%');
    assert.strictEqual(skRow.funding_status, 'Released', 'FY 2024 Ledger Account must show Released when valid FY 2024 NTA income is recorded');

    // Record SK Fund 10% release -> stays Released
    const skRelRes = await reqJson(baseUrl, 'POST', '/api/funds/releases', {
      token: treasToken,
      body: {
        funding_source: 'SK Fund 10%',
        fiscal_year: 2024,
        amount: 50000,
        release_date: '2024-12-31',
        reference_number: 'REL-SK-2024-01'
      }
    });
    assert.strictEqual(skRelRes.status, 201);
    const funds2024AfterRel = await reqJson(baseUrl, 'GET', '/api/funds?year=2024', { token: capToken2 });
    const skRowRel = funds2024AfterRel.data.find(f => f.fund_name === 'SK Fund 10%');
    assert.strictEqual(skRowRel.funding_status, 'Released', 'SK Fund 10% must be Released after valid SK fund release');

    // Reverse SK expenditure -> restores SK Fund 10% balance and resets cash_utilization cleanly
    const skRevRes = await reqJson(baseUrl, 'POST', `/api/expenditures/${skExpNoRef.data.id}/reverse`, {
      token: capToken2,
      body: { reason: 'Test reversal restores ledger account balance' }
    });
    assert.strictEqual(skRevRes.status, 200);
    const funds2024AfterRev = await reqJson(baseUrl, 'GET', '/api/funds?year=2024', { token: capToken2 });
    const skRowRev = funds2024AfterRev.data.find(f => f.fund_name === 'SK Fund 10%');
    assert.ok(skRowRev && Math.abs(skRowRev.used_amount - 0) < 0.01, 'Reversing SK disbursement must restore SK Fund 10% used_amount to 0');
    assert.ok(skRowRev && Math.abs(skRowRev.remaining_allocation - 50000) < 0.01, 'Reversing SK disbursement must restore SK Fund 10% remaining_allocation');
    assert.ok(skRowRev && Math.abs(skRowRev.cash_utilization - 0) < 0.01, 'Reversing SK disbursement must recalculate cash_utilization to 0');

    // Verify AIP Fiscal Year -> Department -> Project -> Ledger Account linkage & Dashboard department filter isolation
    const aipCtxRes = await reqJson(baseUrl, 'GET', '/api/dashboard/aip-context?year=2024', { token: capToken2 });
    assert.strictEqual(aipCtxRes.status, 200);
    assert.ok(Array.isArray(aipCtxRes.data.departments) && aipCtxRes.data.departments.includes('Sangguniang Kabataan (SK)'));
    const skStatsRes = await reqJson(baseUrl, 'GET', '/api/dashboard/stats?year=2024&department=' + encodeURIComponent('Sangguniang Kabataan (SK)'), { token: capToken2 });
    assert.strictEqual(skStatsRes.status, 200);
    assert.ok(Math.abs(skStatsRes.data.totalBudget - 50000) < 0.01, 'Dashboard department filter must isolate SK approved AIP allocation');
    assert.ok(Math.abs(skStatsRes.data.totalExpenditure - 0) < 0.01, 'Dashboard department filter must not include General Fund expenditure in SK');
    pass('Accounting integrity, AIP workflow, revision preservation, optional reference, SK/NTA Ledger Account isolation, reversal & overspend prevention passed');

    // 12. Encrypted Backup, Checksum Verification & Isolated Restore Test
    const backup = await createSystemBackup({ includeUploads: false });
    assert.ok(backup.encrypted);
    const vCheck = verifyBackupIntegrity(backup.filename);
    assert.strictEqual(vCheck.valid, true);
    const restoreDir = path.join(testTmpRoot, 'restore-verify');
    const restored = restoreBackupToDirectory(backup.path, restoreDir);
    assert.strictEqual(restored.integrity, 'ok');
    // Clean up test backup files so production backups/ isn't cluttered
    try { fs.unlinkSync(backup.path); fs.unlinkSync(`${backup.path}.sha256`); } catch {}
    pass('AES-256-GCM encrypted backup, SHA-256 verification, and isolated DB restore passed');

    console.log('\n=== SECURITY & FUNCTIONAL TEST RESULTS ===');
    for (const r of results) {
      console.log(`[${r.status}] ${r.name}`);
    }
    console.log(`Total passed: ${results.length}/${results.length}`);
  } finally {
    server.close();
    db.close();
    try { fs.rmSync(testTmpRoot, { recursive: true, force: true }); } catch {}
  }
}

runTests().catch(err => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
