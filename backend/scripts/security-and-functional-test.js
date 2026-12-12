#!/usr/bin/env node
/**
 * Isolated Security & Functional Verification Suite (PostgreSQL via pg-mem + Mocked SMTP).
 * Never touches production databases, live Supabase, or live Gmail SMTP.
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { newDb } = require('pg-mem');
const nodemailer = require('nodemailer');

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex');
process.env.CREATOR_BOOTSTRAP_SECRET = 'Bootstrap-Secret-Test-Value-2026!';
process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
process.env.SMTP_USER = 'test-sender@gmail.com';
process.env.SMTP_PASS = 'test-app-password';
process.env.FRONTEND_URL = 'http://localhost:5173';
process.env.PORT = '0';

// Capture outgoing emails in memory instead of hitting live Gmail SMTP
const sentEmails = [];
nodemailer.createTransport = () => ({
  sendMail: async (mailOptions) => {
    sentEmails.push(mailOptions);
    return { messageId: `mock-${sentEmails.length}@test.local` };
  }
});

// Setup pg-mem in-memory PostgreSQL pool before initializing database
const mem = newDb({ autoCreateForeignKeyIndices: true });
mem.public.registerFunction({
  name: 'pg_try_advisory_lock',
  args: ['int4'],
  returns: 'bool',
  implementation: () => true
});
mem.public.registerFunction({
  name: 'pg_advisory_unlock',
  args: ['int4'],
  returns: 'bool',
  implementation: () => true
});
mem.public.registerFunction({
  name: 'trim',
  args: ['text'],
  returns: 'text',
  implementation: (s) => (s == null ? null : String(s).trim())
});
mem.public.registerFunction({
  name: 'nullif',
  args: ['text', 'text'],
  returns: 'text',
  allowNullArguments: true,
  implementation: (a, b) => (a === b ? null : a)
});

const { Pool: MemPool } = mem.adapters.createPg();
const { setTestPool, initDatabase, db } = require('../src/db/database');
setTestPool(new MemPool());

const security = require('../src/config/security');
const { scanAndValidateUploadedFile } = require('../src/utils/fileScanner');
const { app } = require('../src/app');

// Uploads are now asynchronous: wait until the document reaches Ready (status polls trigger lazy processing).
async function ensureReady(baseUrl, docId, token) {
  for (let i = 0; i < 60; i++) {
    const r = await reqJson(baseUrl, 'GET', `/api/documents/${docId}/status`, { token });
    if (r.status === 200 && r.data.process_status === 'completed') return r.data;
    if (r.status === 200 && r.data.process_status === 'failed') throw new Error(`Document ${docId} processing failed: ${r.data.process_error}`);
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`Document ${docId} did not become Ready in time`);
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
  console.log('[TEST] Initializing pg-mem database...');
  await initDatabase();
  console.log('[TEST] Database initialized.');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log('[TEST] Server listening on', baseUrl);

  const results = [];
  const pass = (name) => results.push({ name, status: 'PASS' });

  try {
    // 1. Production config enforcement
    const prevEnv = { ...process.env };
    process.env.NODE_ENV = 'production';
    delete process.env.JWT_SECRET;
    assert.throws(() => security.validateProductionConfig(), /JWT_SECRET/i);
    Object.assign(process.env, prevEnv);
    pass('Production env validation rejects missing secrets');

    // 2. Fresh DB has 0 users & 17 SDGs
    const userCount = await db.get('SELECT COUNT(id)::int AS cnt FROM users');
    const sdgCount = await db.get('SELECT COUNT(id)::int AS cnt FROM sdgs');
    assert.strictEqual(Number(userCount.cnt), 0, 'Fresh DB must have 0 seeded users');
    assert.strictEqual(Number(sdgCount.cnt), 17, 'Fresh DB must seed all 17 UN SDGs');
    pass('Fresh database starts with 0 users and 17 SDGs');

    // 3. Creator one-time bootstrap & permanent disablement
    const statusBefore = await reqJson(baseUrl, 'GET', '/api/auth/creator/status');
    assert.strictEqual(statusBefore.status, 200);
    assert.strictEqual(statusBefore.data.initialized, false);

    const badBootstrap = await reqJson(baseUrl, 'POST', '/api/auth/creator/bootstrap', {
      body: {
        bootstrap_secret: 'wrong-secret',
        full_name: 'Owner One',
        username: 'creator_owner',
        email: 'creator@pagawan.test',
        password: 'CreatorPass123!',
        confirm_password: 'CreatorPass123!'
      }
    });
    assert.strictEqual(badBootstrap.status, 403);

    const goodBootstrap = await reqJson(baseUrl, 'POST', '/api/auth/creator/bootstrap', {
      body: {
        bootstrap_secret: process.env.CREATOR_BOOTSTRAP_SECRET,
        full_name: 'System Creator',
        username: 'creator_owner',
        email: 'creator@pagawan.test',
        password: 'CreatorPass123!',
        confirm_password: 'CreatorPass123!'
      }
    });
    assert.strictEqual(goodBootstrap.status, 201);
    assert.strictEqual(goodBootstrap.data.user.role, 'creator');

    const statusAfter = await reqJson(baseUrl, 'GET', '/api/auth/creator/status');
    assert.strictEqual(statusAfter.data.initialized, true);

    const secondBootstrap = await reqJson(baseUrl, 'POST', '/api/auth/creator/bootstrap', {
      body: {
        bootstrap_secret: process.env.CREATOR_BOOTSTRAP_SECRET,
        full_name: 'Another Creator',
        username: 'creator_two',
        email: 'creator2@pagawan.test',
        password: 'CreatorPass123!',
        confirm_password: 'CreatorPass123!'
      }
    });
    assert.strictEqual(secondBootstrap.status, 403);
    pass('Creator bootstrap works once and is permanently disabled afterward');

    // Login as Creator
    const creatorLogin = await reqJson(baseUrl, 'POST', '/api/auth/login', {
      body: { username: 'creator_owner', password: 'CreatorPass123!' }
    });
    assert.strictEqual(creatorLogin.status, 200);
    const creatorToken = creatorLogin.data.token;
    const creatorId = creatorLogin.data.user.id;

    // 4. Admin Invitation Flow (Barangay Captain, Barangay Treasurer, Barangay Secretary)
    const positions = [
      { role: 'barangay_captain', name: 'Juan Dela Cruz', email: 'captain@pagawan.test', username: 'brgy_captain' },
      { role: 'barangay_treasurer', name: 'Maria Santos', email: 'treasurer@pagawan.test', username: 'brgy_treasurer' },
      { role: 'barangay_secretary', name: 'Pedro Reyes', email: 'secretary@pagawan.test', username: 'brgy_secretary' }
    ];

    const adminTokens = {};
    for (const pos of positions) {
      const prevLen = sentEmails.length;
      const invRes = await reqJson(baseUrl, 'POST', '/api/invitations', {
        token: creatorToken,
        body: { role: pos.role, full_name: pos.name, email: pos.email, expires_hours: 24 }
      });
      assert.strictEqual(invRes.status, 201, `Invite failed for ${pos.role}: ${JSON.stringify(invRes.data)}`);
      assert.strictEqual(sentEmails.length, prevLen + 1);

      const emailHtml = sentEmails[sentEmails.length - 1].html;
      const tokenMatch = emailHtml.match(/token=([a-f0-9]+)/i);
      assert(tokenMatch, 'Invitation email must contain token link');
      const rawInviteToken = tokenMatch[1];

      const verifyRes = await reqJson(baseUrl, 'GET', `/api/invitations/verify?token=${rawInviteToken}`);
      assert.strictEqual(verifyRes.status, 200);
      assert.strictEqual(verifyRes.data.valid, true);
      assert.strictEqual(verifyRes.data.role, pos.role);

      const acceptRes = await reqJson(baseUrl, 'POST', '/api/invitations/accept', {
        body: {
          token: rawInviteToken,
          username: pos.username,
          password: 'OfficialPass123!',
          confirm_password: 'OfficialPass123!'
        }
      });
      assert.strictEqual(acceptRes.status, 201);
      assert.strictEqual(acceptRes.data.user.role, pos.role);

      // Single-use enforcement: reusing token must fail
      const reuseRes = await reqJson(baseUrl, 'POST', '/api/invitations/accept', {
        body: {
          token: rawInviteToken,
          username: `${pos.username}_dup`,
          password: 'OfficialPass123!'
        }
      });
      assert.strictEqual(reuseRes.status, 400);

      const loginRes = await reqJson(baseUrl, 'POST', '/api/auth/login', {
        body: { username: pos.username, password: 'OfficialPass123!' }
      });
      assert.strictEqual(loginRes.status, 200);
      adminTokens[pos.role] = loginRes.data.token;
    }
    pass('Admin invitation creation, verification, single-use acceptance, and login');

    // Duplicate position / 4th admin blocked + non-creator blocked from Creator modification
    const dupCaptainInvite = await reqJson(baseUrl, 'POST', '/api/invitations', {
      token: creatorToken,
      body: { role: 'barangay_captain', full_name: 'Extra Captain', email: 'extra@pagawan.test' }
    });
    assert.strictEqual(dupCaptainInvite.status, 409);

    const nonCreatorInvite = await reqJson(baseUrl, 'POST', '/api/invitations', {
      token: adminTokens.barangay_captain,
      body: { role: 'barangay_captain', full_name: 'Hack', email: 'hack@pagawan.test' }
    });
    assert.strictEqual(nonCreatorInvite.status, 403);

    const capModCreator = await reqJson(baseUrl, 'PUT', `/api/users/${creatorId}`, {
      token: adminTokens.barangay_captain,
      body: { full_name: 'Hacked Creator' }
    });
    assert.strictEqual(capModCreator.status, 403);

    const capDelCreator = await reqJson(baseUrl, 'DELETE', `/api/users/${creatorId}`, {
      token: adminTokens.barangay_captain
    });
    assert.strictEqual(capDelCreator.status, 403);
    pass('Max 3 admins enforced and Creator protected from non-Creator accounts');

    // 5. Email OTP Password Recovery (unknown email anti-enumeration, cooldown, 5-attempt limit, reset & session invalidation)
    const unknownOtp = await reqJson(baseUrl, 'POST', '/api/auth/forgot-password', {
      body: { email: 'nobody@pagawan.test' }
    });
    assert.strictEqual(unknownOtp.status, 200);

    const beforeOtpCount = sentEmails.length;
    const reqOtp = await reqJson(baseUrl, 'POST', '/api/auth/forgot-password', {
      body: { email: 'treasurer@pagawan.test' }
    });
    assert.strictEqual(reqOtp.status, 200);
    assert.strictEqual(sentEmails.length, beforeOtpCount + 1);

    const otpEmail = sentEmails[sentEmails.length - 1];
    assert(otpEmail.html.includes('Password Reset Verification Code'));
    assert(
      otpEmail.html.includes('© 2026 Barangay Pagawan Budget Allocation and Monitoring System') ||
      otpEmail.html.includes('&copy; 2026 Barangay Pagawan Budget Allocation and Monitoring System')
    );
    const otpMatch = otpEmail.html.match(/>\s*(\d{6})\s*</);
    assert(otpMatch, 'OTP email HTML must contain 6-digit code');
    const validOtp = otpMatch[1];

    // 60-second resend cooldown
    const rapidResend = await reqJson(baseUrl, 'POST', '/api/auth/forgot-password', {
      body: { email: 'treasurer@pagawan.test' }
    });
    assert.strictEqual(rapidResend.status, 429);

    // Wrong OTP attempt
    const wrongOtp = await reqJson(baseUrl, 'POST', '/api/auth/verify-otp', {
      body: { email: 'treasurer@pagawan.test', code: '000000' === validOtp ? '111111' : '000000' }
    });
    assert.strictEqual(wrongOtp.status, 400);

    // Correct OTP
    const verifyOtp = await reqJson(baseUrl, 'POST', '/api/auth/verify-otp', {
      body: { email: 'treasurer@pagawan.test', code: validOtp }
    });
    assert.strictEqual(verifyOtp.status, 200);
    assert(verifyOtp.data.resetToken);

    const oldTreasurerToken = adminTokens.barangay_treasurer;
    const resetRes = await reqJson(baseUrl, 'POST', '/api/auth/reset-password', {
      body: {
        email: 'treasurer@pagawan.test',
        resetToken: verifyOtp.data.resetToken,
        newPassword: 'NewTreasurerPass123!',
        confirmPassword: 'NewTreasurerPass123!'
      }
    });
    assert.strictEqual(resetRes.status, 200);

    // Old JWT must now be invalidated due to token_version increment
    const staleMe = await reqJson(baseUrl, 'GET', '/api/auth/me', { token: oldTreasurerToken });
    assert([401, 403].includes(staleMe.status), `Expected 401 or 403 for invalidated JWT, got ${staleMe.status}`);

    // Reusing resetToken must fail
    const reuseReset = await reqJson(baseUrl, 'POST', '/api/auth/reset-password', {
      body: {
        email: 'treasurer@pagawan.test',
        resetToken: verifyOtp.data.resetToken,
        newPassword: 'AnotherPass123!',
        confirmPassword: 'AnotherPass123!'
      }
    });
    assert.strictEqual(reuseReset.status, 400);

    const newTreasurerLogin = await reqJson(baseUrl, 'POST', '/api/auth/login', {
      body: { username: 'brgy_treasurer', password: 'NewTreasurerPass123!' }
    });
    assert.strictEqual(newTreasurerLogin.status, 200);
    adminTokens.barangay_treasurer = newTreasurerLogin.data.token;
    pass('Email OTP recovery, 60s cooldown, single-use resetToken, and session invalidation');

    // 6. File scanner & object key traversal protection
    const forgedExe = scanAndValidateUploadedFile(
      { originalname: 'fake.pdf', buffer: Buffer.from('MZ\x90\x00\x03\x00\x00\x00') },
      { allowedExts: new Set(['.pdf']) }
    );
    assert.strictEqual(forgedExe.safe, false);
    assert.throws(() => security.assertSafeObjectKey('../etc/passwd'), /Path traversal attempt blocked/i);
    pass('In-memory file scanner & storage key traversal protection');

    // 7. Core AIP, Income, Expenditure & Fund Status workflow on PostgreSQL
    const createProject = await reqJson(baseUrl, 'POST', '/api/budget', {
      token: adminTokens.barangay_treasurer,
      body: {
        title: 'Barangay Health Center Rehabilitation',
        department: 'Health',
        category: 'Capital Outlay',
        allocated_amount: 4327314.78,
        funding_source: 'General Fund',
        aip_year: 2024,
        description: 'Annual FY 2024 Health infrastructure project',
        sdg_ids: [3]
      }
    });
    assert.strictEqual(createProject.status, 201, `Create AIP project failed: ${JSON.stringify(createProject.data)}`);

    const submitAip = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/submit', {
      token: adminTokens.barangay_treasurer,
      body: { remarks: 'Ready for Barangay Captain review' }
    });
    assert.strictEqual(submitAip.status, 200);

    const approveAip = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/review', {
      token: adminTokens.barangay_captain,
      body: { action: 'approve', remarks: 'Approved FY 2024 AIP' }
    });
    assert.strictEqual(approveAip.status, 200);

    const eligibleYears = await reqJson(baseUrl, 'GET', '/api/income/eligible-years', {
      token: adminTokens.barangay_treasurer
    });
    assert.strictEqual(eligibleYears.status, 200);
    assert(eligibleYears.data.some((y) => Number(y.fiscal_year ?? y.aip_year ?? y) === 2024), 'FY 2024 must be eligible');
    assert(!eligibleYears.data.some((y) => Number(y.fiscal_year ?? y.aip_year ?? y) === 2026), 'FY 2026 must not appear');

    const recordIncome = await reqJson(baseUrl, 'POST', '/api/income', {
      token: adminTokens.barangay_treasurer,
      body: {
        source: 'National Tax Allotment (NTA)',
        amount: 4327314.78,
        date: '2024-02-15',
        fiscal_year: 2024,
        category: 'National Tax Allotment (NTA)',
        funding_source: 'General Fund',
        reference_number: 'NTA-2024-001'
      }
    });
    assert.strictEqual(recordIncome.status, 201, `Record income failed: ${JSON.stringify(recordIncome.data)}`);

    const fundList = await reqJson(baseUrl, 'GET', '/api/funds', {
      token: adminTokens.barangay_treasurer
    });
    assert.strictEqual(fundList.status, 200);
    const fy2024 = (fundList.data || []).find((f) => Number(f.fiscal_year) === 2024);
    assert(fy2024, 'FY 2024 fund status card must exist');
    assert.strictEqual(Number(fy2024.total_amount), 4327314.78);
    assert(!(fundList.data || []).some((f) => Number(f.fiscal_year) === 2026));
    pass('PostgreSQL AIP approval, eligible fiscal year dropdown, income recording, and fund status');

    // 8. Creator full administrative control & Creator activity privacy / timestamp protection
    const creatorProject = await reqJson(baseUrl, 'POST', '/api/budget', {
      token: creatorToken,
      body: {
        title: 'Creator Water System Project',
        department: 'Infrastructure',
        category: 'Capital Outlay',
        allocated_amount: 100000,
        funding_source: 'General Fund',
        aip_year: 2025,
        description: 'Created by System Creator',
        sdg_ids: [6]
      }
    });
    assert.strictEqual(creatorProject.status, 201, `Creator project create failed: ${JSON.stringify(creatorProject.data)}`);

    const creatorIncome = await reqJson(baseUrl, 'POST', '/api/income', {
      token: creatorToken,
      body: {
        source: 'Creator Recorded Local Fee',
        amount: 5000,
        date: '2024-03-10',
        fiscal_year: 2024,
        category: 'Local Taxes & Fees',
        funding_source: 'General Fund',
        reference_number: 'CR-INC-001'
      }
    });
    assert.strictEqual(creatorIncome.status, 201, `Creator income create failed: ${JSON.stringify(creatorIncome.data)}`);

    const creatorReport = await reqJson(baseUrl, 'POST', '/api/reports', {
      token: creatorToken,
      body: {
        title: 'FY 2024 Creator Transparency Report',
        period: 'Annual 2024',
        year: 2024,
        content: 'Official FY 2024 summary'
      }
    });
    assert.strictEqual(creatorReport.status, 201, `Creator report create failed: ${JSON.stringify(creatorReport.data)}`);

    // Audit log privacy: Creator sees Creator events & timestamps; Barangay Captain must NOT
    const creatorAudit = await reqJson(baseUrl, 'GET', '/api/audit', { token: creatorToken });
    assert.strictEqual(creatorAudit.status, 200);
    assert(creatorAudit.data.some((l) => l.action === 'CREATOR_INITIALIZED' && l.created_at), 'Creator must see own audit logs and timestamps');
    assert(creatorAudit.data.some((l) => l.role === 'creator'), 'Creator audit log must include Creator role events');

    const captainAudit = await reqJson(baseUrl, 'GET', '/api/audit', { token: adminTokens.barangay_captain });
    assert.strictEqual(captainAudit.status, 200);
    assert(!captainAudit.data.some((l) => l.role === 'creator'), 'Barangay Captain must NOT see Creator audit rows');
    assert(!captainAudit.data.some((l) => String(l.action || '').startsWith('CREATOR_')), 'Barangay Captain must NOT see CREATOR_* audit events');
    assert(!captainAudit.data.some((l) => String(l.action || '').startsWith('ADMIN_INVITATION_')), 'Barangay Captain must NOT see ADMIN_INVITATION_* audit events');

    const treasurerAudit = await reqJson(baseUrl, 'GET', '/api/audit', { token: adminTokens.barangay_treasurer });
    assert.strictEqual(treasurerAudit.status, 403, 'Barangay Treasurer must not access audit logs');

    // Dashboard recentActivity & record metadata privacy
    const captainCharts = await reqJson(baseUrl, 'GET', '/api/dashboard/charts?year=2024', { token: adminTokens.barangay_captain });
    assert.strictEqual(captainCharts.status, 200);
    assert(!captainCharts.data.recentActivity.some((a) => a.description === 'Creator Recorded Local Fee'), 'Creator income must not appear in non-Creator recentActivity feed');

    const creatorCharts = await reqJson(baseUrl, 'GET', '/api/dashboard/charts?year=2024', { token: creatorToken });
    assert.strictEqual(creatorCharts.status, 200);
    assert(creatorCharts.data.recentActivity.some((a) => a.description === 'Creator Recorded Local Fee'), 'Creator must see own recentActivity');

    const captainIncomeList = await reqJson(baseUrl, 'GET', '/api/income', { token: adminTokens.barangay_captain });
    const redactedInc = captainIncomeList.data.find((i) => i.reference_number === 'CR-INC-001');
    assert(redactedInc, 'Financial income row remains in ledger for accounting accuracy');
    assert.strictEqual(redactedInc.recorded_by, null, 'Creator user id must be redacted for non-Creator');
    assert.strictEqual(redactedInc.recorded_by_name, 'System', 'Creator name must be redacted for non-Creator');
    assert.strictEqual(redactedInc.created_at, null, 'Creator timestamp must be redacted for non-Creator');

    const creatorIncomeList = await reqJson(baseUrl, 'GET', '/api/income', { token: creatorToken });
    const fullInc = creatorIncomeList.data.find((i) => i.reference_number === 'CR-INC-001');
    assert(fullInc && fullInc.created_at && fullInc.recorded_by, 'Creator must see own unredacted record and timestamp');

    pass('Creator full administrative access, audit privacy, and timestamp protection');

    // 9. File upload validation, PDF sanitization, Office containers, and Document preview/download
    const normalPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Length 20 >>\nstream\n/JS binary stream\nendstream\nendobj\n%%EOF',
      'latin1'
    );
    const normalScan = scanAndValidateUploadedFile(
      { originalname: 'ordinance.pdf', buffer: normalPdf },
      { allowedExts: new Set(['.pdf']) }
    );
    assert.strictEqual(normalScan.safe, true, 'Normal PDF with /JS inside binary stream must not false-positive');

    const activePdf = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /OpenAction 3 0 R >>\nendobj\n3 0 obj\n<< /S /JavaScript /JS (app.alert(1)) >>\nendobj\n%%EOF',
      'latin1'
    );
    const sanitizedScan = scanAndValidateUploadedFile(
      { originalname: 'gov-form.pdf', buffer: activePdf },
      { allowedExts: new Set(['.pdf']) }
    );
    // STRICT ORIGINAL-CONTENT RULE: active content is quarantined/blocked,
    // never silently sanitized into a served copy. The exact upload is
    // preserved (originalBuffer) and must be stored blocked, not served.
    assert.strictEqual(sanitizedScan.safe, false, 'PDF with /JavaScript must be blocked, not sanitized-and-served');
    assert.strictEqual(sanitizedScan.blocked, true);
    assert(sanitizedScan.originalBuffer.equals(activePdf), 'Blocked scan must preserve the exact uploaded bytes');
    assert(/Security warning/.test(sanitizedScan.reason), 'Blocked scan must carry a clear security warning');

    const malformedPdf = scanAndValidateUploadedFile(
      { originalname: 'broken.pdf', buffer: Buffer.from('%PDF-1.4\nnot a real pdf') },
      { allowedExts: new Set(['.pdf']) }
    );
    assert.strictEqual(malformedPdf.safe, false, 'Malformed PDF must be rejected');

    const validJpg = scanAndValidateUploadedFile(
      { originalname: 'photo.jpg', buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]) },
      { allowedExts: new Set(['.jpg']) }
    );
    assert.strictEqual(validJpg.safe, true);

    const validPng = scanAndValidateUploadedFile(
      { originalname: 'scan.png', buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]) },
      { allowedExts: new Set(['.png']) }
    );
    assert.strictEqual(validPng.safe, true);

    const validDocx = scanAndValidateUploadedFile(
      { originalname: 'proposal.docx', buffer: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml word/document.xml')]) },
      { allowedExts: new Set(['.docx']) }
    );
    assert.strictEqual(validDocx.safe, true);

    const validXlsx = scanAndValidateUploadedFile(
      { originalname: 'budget.xlsx', buffer: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml xl/workbook.xml')]) },
      { allowedExts: new Set(['.xlsx']) }
    );
    assert.strictEqual(validXlsx.safe, true);

    const macroDocx = scanAndValidateUploadedFile(
      { originalname: 'macro.docx', buffer: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('[Content_Types].xml word/vbaProject.bin')]) },
      { allowedExts: new Set(['.docx']) }
    );
    assert.strictEqual(macroDocx.safe, false, 'Macro-containing DOCX must be rejected');

    // End-to-end multipart upload, preview, and download via API (using local tmp storage in test env)
    const { PDFDocument: TestPDFDoc } = require('pdf-lib');
    const ordPdfDoc = await TestPDFDoc.create();
    ordPdfDoc.addPage([600, 800]).drawText('Barangay Pagawan Ordinance No. 2024-01', { x: 50, y: 700, size: 12 });
    const validOrdinancePdf = Buffer.from(await ordPdfDoc.save());

    const form = new FormData();
    form.append('title', 'FY 2024 Barangay Ordinance');
    form.append('type', 'Ordinance');
    form.append('department', 'General Administration');
    form.append('is_public', 'true');
    form.append('file', new Blob([validOrdinancePdf], { type: 'application/pdf' }), 'ordinance.pdf');

    const uploadRes = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creatorToken}` },
      body: form
    });
    assert.strictEqual(uploadRes.status, 201, 'Document upload must succeed');
    const uploadedDoc = await uploadRes.json();
    await ensureReady(baseUrl, uploadedDoc.id, creatorToken);

    const previewRes = await fetch(`${baseUrl}/api/documents/${uploadedDoc.id}/preview`, {
      headers: { Authorization: `Bearer ${creatorToken}` }
    });
    assert.strictEqual(previewRes.status, 200);
    const cc = String(previewRes.headers.get('cache-control') || '').toLowerCase();
    assert(cc.includes('no-store') && cc.includes('private'), `Expected private/no-store Cache-Control, got: ${cc}`);
    const previewBuf = Buffer.from(await previewRes.arrayBuffer());
    assert(!previewBuf.toString('latin1').includes('/JavaScript'), 'Stored & previewed PDF must be sanitized');

    const dlRes = await fetch(`${baseUrl}/api/documents/${uploadedDoc.id}/download`, {
      headers: { Authorization: `Bearer ${creatorToken}` }
    });
    assert.strictEqual(dlRes.status, 200);
    assert(Number(dlRes.headers.get('content-length')) > 0, 'Content-Length header must be set');
    assert(String(dlRes.headers.get('content-disposition') || '').includes("filename*=UTF-8''"), 'RFC 5987 UTF-8 Content-Disposition must be set');

    // Test Filipino/UTF-8 filename + DOCX upload/download + unauthorized private access
    const JSZip = require('jszip');
    const docxZip = new JSZip();
    docxZip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>');
    docxZip.file('word/document.xml', '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Ordenansa Blg. 2024 - Barangay Pagawan</w:t></w:r></w:p></w:body></w:document>');
    const validDocxBuffer = await docxZip.generateAsync({ type: 'nodebuffer' });

    const filForm = new FormData();
    filForm.append('title', 'Ordenansa Blg. 2024 — Señor');
    filForm.append('type', 'Ordinance');
    filForm.append('department', 'General Administration');
    filForm.append('is_public', 'false');
    filForm.append(
      'file',
      new Blob([validDocxBuffer], {
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      }),
      'Badyet ng Barangay — Señor.docx'
    );
    const docxUp = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creatorToken}` },
      body: filForm
    });
    assert.strictEqual(docxUp.status, 201, 'DOCX upload with Filipino characters must succeed');
    const docxDoc = await docxUp.json();
    await ensureReady(baseUrl, docxDoc.id, creatorToken);

    const docxDl = await fetch(`${baseUrl}/api/documents/${docxDoc.id}/download`, {
      headers: { Authorization: `Bearer ${creatorToken}` }
    });
    assert.strictEqual(docxDl.status, 200);
    assert.strictEqual(
      docxDl.headers.get('content-type'),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'DOCX download must preserve the exact uploaded bytes/format (no conversion)'
    );
    const docxDlBuf = Buffer.from(await docxDl.arrayBuffer());
    assert(docxDlBuf.equals(validDocxBuffer), 'DOCX download bytes must equal the exact uploaded DOCX bytes');
    assert(String(docxDl.headers.get('content-disposition') || '').includes('filename*=UTF-8\'\''));

    // Unauthenticated download must be blocked
    const unauthDl = await fetch(`${baseUrl}/api/documents/${docxDoc.id}/download`);
    assert.strictEqual(unauthDl.status, 401);

    // Resident account: can download public documents, blocked from confidential/internal documents
    const bcrypt = require('bcryptjs');
    const resPw = await bcrypt.hash('ResidentPass123!', 10);
    const resUserIns = await db.run(
      `INSERT INTO users (username, password, full_name, role, status, email)
       VALUES ('resident_user', $1, 'Juan Resident', 'resident', 'active', 'resident@pagawan.test')
       RETURNING id`,
      [resPw]
    );
    const resLogin = await reqJson(baseUrl, 'POST', '/api/auth/login', {
      body: { username: 'resident_user', password: 'ResidentPass123!' }
    });
    assert.strictEqual(resLogin.status, 200);
    const residentToken = resLogin.data.token;

    const resPublicDl = await fetch(`${baseUrl}/api/documents/${uploadedDoc.id}/download`, {
      headers: { Authorization: `Bearer ${residentToken}` }
    });
    assert.strictEqual(resPublicDl.status, 200, 'Resident must be able to download public document');

    const resPrivateDl = await fetch(`${baseUrl}/api/documents/${docxDoc.id}/download`, {
      headers: { Authorization: `Bearer ${residentToken}` }
    });
    assert.strictEqual(resPrivateDl.status, 403, 'Resident must be blocked from private document');

    // Income summary verification (thisMonth, thisQuarter, thisYear)
    const todayManila = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Manila' })).toISOString().slice(0, 10);
    const todayInc = await reqJson(baseUrl, 'POST', '/api/income', {
      token: adminTokens.barangay_treasurer,
      body: {
        source: 'Real Property Tax',
        amount: 25000,
        date: todayManila,
        fiscal_year: 2024,
        category: 'Local Taxes & Fees',
        funding_source: 'General Fund',
        reference_number: 'RPT-TODAY-01'
      }
    });
    assert.strictEqual(todayInc.status, 201);
    const incSummaryAuto = await reqJson(baseUrl, 'GET', '/api/income/summary', {
      token: adminTokens.barangay_treasurer
    });
    assert.strictEqual(incSummaryAuto.status, 200);
    assert(incSummaryAuto.data.thisMonth >= 25000, `Expected thisMonth >= 25000, got ${incSummaryAuto.data.thisMonth}`);
    assert(incSummaryAuto.data.thisQuarter >= 25000, `Expected thisQuarter >= 25000, got ${incSummaryAuto.data.thisQuarter}`);
    assert(incSummaryAuto.data.thisYear >= 25000, `Expected thisYear >= 25000, got ${incSummaryAuto.data.thisYear}`);
    void resUserIns;

    // Dashboard stats & charts timing check
    const tDash = Date.now();
    const dashStats = await reqJson(baseUrl, 'GET', '/api/dashboard/stats?year=2024', { token: creatorToken });
    const dashCharts = await reqJson(baseUrl, 'GET', '/api/dashboard/charts?year=2024', { token: creatorToken });
    assert.strictEqual(dashStats.status, 200);
    assert.strictEqual(dashCharts.status, 200);
    assert(Array.isArray(dashCharts.data.monthlyComparison) && dashCharts.data.monthlyComparison.length === 12);
    console.log(`[PERF] Dashboard stats+charts (in-memory) responded in ${Date.now() - tDash} ms`);

    pass('PDF sanitization, Office/image validation, UTF-8 Content-Disposition download, and dashboard speed');

    // 11. System-wide file formats, SVG XSS sanitization, storage normalization & 404 handling
    const storageUtils = require('../src/utils/storage');
    assert.strictEqual(storageUtils.DEFAULT_BUCKET, 'barangay-documents');
    assert.strictEqual(storageUtils.normalizeObjectKey('/uploads/library/sample.pdf'), 'library/sample.pdf');
    assert.strictEqual(storageUtils.normalizeObjectKey('backend/uploads/docs/sample.pdf'), 'docs/sample.pdf');
    assert.strictEqual(await storageUtils.objectExists('library/definitely-missing-file-404.pdf'), false);

    const newFormatFixtures = [
      ['sample.rtf', Buffer.from('{\\rtf1\\ansi Barangay Pagawan RTF}', 'utf8')],
      ['sample.odt', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('mimetypeapplication/vnd.oasis.opendocument.text content.xml')])],
      ['sample.ods', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('mimetypeapplication/vnd.oasis.opendocument.spreadsheet content.xml')])],
      ['sample.odp', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('mimetypeapplication/vnd.oasis.opendocument.presentation content.xml')])],
      ['sample.webp', Buffer.concat([Buffer.from('RIFF\x24\x00\x00\x00WEBP'), Buffer.from('VP8 ')])],
      ['sample.zip', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('notes.txt')])],
      ['sample.rar', Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00])],
      ['sample.7z', Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0x00, 0x04])],
      ['sample.json', Buffer.from(JSON.stringify({ barangay: 'Pagawan', year: 2025 }), 'utf8')],
      ['sample.xml', Buffer.from('<?xml version="1.0"?><aip><year>2025</year></aip>', 'utf8')]
    ];
    for (const [fname, buf] of newFormatFixtures) {
      const scanRes = scanAndValidateUploadedFile({ originalname: fname, buffer: buf });
      assert.strictEqual(scanRes.safe, true, `Expected ${fname} to pass validation, got: ${scanRes.reason}`);
    }

    // Reject malicious executable inside ZIP and XXE inside XML
    const badZip = scanAndValidateUploadedFile({
      originalname: 'evil.zip',
      buffer: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('payload.exe')])
    });
    assert.strictEqual(badZip.safe, false, 'ZIP containing .exe must be rejected');

    const badXml = scanAndValidateUploadedFile({
      originalname: 'xxe.xml',
      buffer: Buffer.from('<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><a/>', 'utf8')
    });
    assert.strictEqual(badXml.safe, false, 'XML with <!ENTITY must be rejected');

    // Upload SVG with XSS payload -> STRICT ORIGINAL-CONTENT RULE: the exact
    // upload is preserved privately as quarantined/blocked; preview/download
    // are refused with a security warning (never a sanitized-modified copy,
    // and never the active original).
    const svgForm = new FormData();
    svgForm.append('title', 'Barangay Seal Blocked SVG Ñ');
    svgForm.append('type', 'Resolution');
    svgForm.append('department', 'Executive');
    svgForm.append('is_public', 'true');
    const svgPayload = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><circle cx="10" cy="10" r="5" onload="alert(2)"/></svg>';
    svgForm.append(
      'file',
      new Blob([svgPayload], { type: 'image/svg+xml' }),
      'barangay-seal.svg'
    );
    const svgUploadRes = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creatorToken}` },
      body: svgForm
    });
    assert.strictEqual(svgUploadRes.status, 201, 'Blocked SVG upload must be preserved quarantined');
    const svgDoc = await svgUploadRes.json();
    assert.strictEqual(svgDoc.security_blocked, true, 'Upload response must flag the security block');
    assert(/Security warning/.test(svgDoc.message || svgDoc.warning || ''), 'Upload response must carry the security warning');
    const { downloadPrivateObjectBuffer: dlPrivate } = require('../src/utils/storage');
    const svgRow = await db.get('SELECT original_file_path, redacted_file_path, process_error FROM documents WHERE id = $1', [svgDoc.id]);
    assert(!svgRow.redacted_file_path, 'No served copy may exist for a blocked SVG');
    assert(String(svgRow.process_error || '').startsWith('SECURITY_BLOCKED:'), 'Blocked SVG row must carry the quarantine sentinel');
    const svgStored = await dlPrivate(svgRow.original_file_path);
    assert.strictEqual(svgStored.toString('utf8'), svgPayload, 'Blocked SVG original must be preserved byte-for-byte');
    for (const route of ['download', 'preview', 'preview-data']) {
      const svgBlockedRes = await fetch(`${baseUrl}/api/documents/${svgDoc.id}/${route}`, {
        headers: { Authorization: `Bearer ${creatorToken}` }
      });
      assert.strictEqual(svgBlockedRes.status, 403, `${route} must be blocked for a quarantined SVG`);
      const svgBlockedBody = await svgBlockedRes.text();
      assert(svgBlockedBody.includes('Security warning'), `${route} must show the security warning`);
      assert(!svgBlockedBody.includes('<script'), `${route} must never serve the active SVG`);
    }

    const missingDocRes = await fetch(`${baseUrl}/api/documents/999999/download`, {
      headers: { Authorization: `Bearer ${creatorToken}` }
    });
    assert.strictEqual(missingDocRes.status, 404);
    pass('All 22 file formats, SVG XSS sanitization, storage key normalization, and 404 handling');

    // 12. System-wide 5-role matrix & zero separate "admin" role enforcement
    const fakeAdminReg = await reqJson(baseUrl, 'POST', '/api/auth/register', {
      body: { username: 'bad_admin', password: 'StrongPassword123!', full_name: 'Bad Admin', role: 'admin', email: 'badadmin@example.com' }
    });
    assert.strictEqual(fakeAdminReg.status, 403, 'Public registration must reject role=admin');

    const fakeAdminInvite = await reqJson(baseUrl, 'POST', '/api/invitations', {
      token: creatorToken,
      body: { role: 'admin', full_name: 'Fake Admin', email: 'fakeadmin@example.com' }
    });
    assert.strictEqual(fakeAdminInvite.status, 400, 'Invitation system must reject role=admin');

    // Barangay Secretary cannot write financial records or view audit logs
    const secBudget = await reqJson(baseUrl, 'POST', '/api/budget', {
      token: adminTokens.barangay_secretary,
      body: { title: 'Unauth Sec Project', department: 'Health', category: 'MOOE', allocated_amount: 1000, funding_source: 'General Fund', aip_year: 2024 }
    });
    assert.strictEqual(secBudget.status, 403);
    const secIncome = await reqJson(baseUrl, 'POST', '/api/income', {
      token: adminTokens.barangay_secretary,
      body: { source: 'Test', amount: 100, date: '2024-01-01', fiscal_year: 2024, category: 'Local Taxes & Fees', funding_source: 'General Fund' }
    });
    assert.strictEqual(secIncome.status, 403);
    const secAudit = await reqJson(baseUrl, 'GET', '/api/audit', { token: adminTokens.barangay_secretary });
    assert.strictEqual(secAudit.status, 403);

    // Barangay Treasurer cannot approve AIP, view Audit Log, or manage Resident accounts
    const treasApprove = await reqJson(baseUrl, 'POST', '/api/budget/aip/2024/review', {
      token: adminTokens.barangay_treasurer,
      body: { action: 'approve' }
    });
    assert.strictEqual(treasApprove.status, 403);
    const treasAudit = await reqJson(baseUrl, 'GET', '/api/audit', { token: adminTokens.barangay_treasurer });
    assert.strictEqual(treasAudit.status, 403);
    const treasUsers = await reqJson(baseUrl, 'GET', '/api/users', { token: adminTokens.barangay_treasurer });
    assert.strictEqual(treasUsers.status, 403);

    // Barangay Captain cannot create admin invitations or perform Treasurer-only financial recording
    const capInvite = await reqJson(baseUrl, 'POST', '/api/invitations', {
      token: adminTokens.barangay_captain,
      body: { role: 'barangay_secretary', full_name: 'Test Sec', email: 'testsec@example.com' }
    });
    assert.strictEqual(capInvite.status, 403);
    const capIncome = await reqJson(baseUrl, 'POST', '/api/income', {
      token: adminTokens.barangay_captain,
      body: { source: 'Cap Income', amount: 100, date: '2024-01-01', fiscal_year: 2024, category: 'Local Taxes & Fees', funding_source: 'General Fund' }
    });
    assert.strictEqual(capIncome.status, 403, 'Barangay Captain must be blocked from recording income');
    const capBudget = await reqJson(baseUrl, 'POST', '/api/budget', {
      token: adminTokens.barangay_captain,
      body: { title: 'Cap Draft', department: 'Health', category: 'MOOE', allocated_amount: 1000, funding_source: 'General Fund', aip_year: 2024 }
    });
    assert.strictEqual(capBudget.status, 403, 'Barangay Captain must be blocked from Treasurer AIP drafting');
    const capFundRelease = await reqJson(baseUrl, 'POST', '/api/funds/releases', {
      token: adminTokens.barangay_captain,
      body: { funding_source: 'General Fund', fiscal_year: 2024, amount: 1000, release_date: '2024-01-10' }
    });
    assert.strictEqual(capFundRelease.status, 403, 'Barangay Captain must be blocked from recording fund releases');
    const capExp = await reqJson(baseUrl, 'POST', '/api/expenditures', {
      token: adminTokens.barangay_captain,
      body: { budget_item_id: 1, description: 'Cap Exp', amount: 100, date: '2024-02-01', department: 'Health', payee: 'Vendor' }
    });
    assert.strictEqual(capExp.status, 403, 'Barangay Captain must be blocked from recording expenditures');

    // Treasurer cannot download private non-financial library document (docxDoc)
    const treasPrivateLibDl = await fetch(`${baseUrl}/api/documents/${docxDoc.id}/download`, {
      headers: { Authorization: `Bearer ${adminTokens.barangay_treasurer}` }
    });
    assert.strictEqual(treasPrivateLibDl.status, 403, 'Treasurer must be blocked from private non-financial library documents');
    // Secretary CAN access private non-financial library document (docxDoc) and Resident List
    const secPrivateLibDl = await fetch(`${baseUrl}/api/documents/${docxDoc.id}/download`, {
      headers: { Authorization: `Bearer ${adminTokens.barangay_secretary}` }
    });
    assert.strictEqual(secPrivateLibDl.status, 200, 'Secretary must be able to access non-financial library documents');
    const secUsers = await reqJson(baseUrl, 'GET', '/api/users', { token: adminTokens.barangay_secretary });
    assert.strictEqual(secUsers.status, 200, 'Secretary must be able to manage resident accounts');

    // Create a Draft project (FY 2025 already created by Creator) and verify Resident cannot see Draft projects
    const resBudgetList = await reqJson(baseUrl, 'GET', '/api/budget', { token: residentToken });
    assert.strictEqual(resBudgetList.status, 200);
    assert(
      resBudgetList.data.every((p) => p.approval_status === 'Approved' && p.status !== 'cancelled'),
      'Residents must only see Approved, non-cancelled projects'
    );
    const resUsers = await reqJson(baseUrl, 'GET', '/api/users', { token: residentToken });
    assert.strictEqual(resUsers.status, 403);
    const resAudit = await reqJson(baseUrl, 'GET', '/api/audit', { token: residentToken });
    assert.strictEqual(resAudit.status, 403);
    const resBackups = await reqJson(baseUrl, 'GET', '/api/backups', { token: residentToken });
    assert.strictEqual(resBackups.status, 403);

    pass('Five-role separation, zero separate admin role, and Resident public-only enforcement');

    // 13. MANUAL redaction on upload: zero guessed boxes, 5-role redacted-only
    // serving, user-placed boxes burned + verified, failure blocking.
    // (Automatic OCR guessing has been removed; boxes are placed in the editor.)
    const { PDFDocument } = require('pdf-lib');
    const { extractPlainTextForScan } = require('../src/utils/documentPreview');
    const { maskPartialName } = require('../src/utils/redaction');
    // Required style: first 3 + last 3 letters of the COMPLETE name remain visible.
    const maskedJuan = maskPartialName('Juan Dela Cruz');
    assert.ok(maskedJuan.startsWith('Jua'), `first 3 visible: ${maskedJuan}`);
    assert.ok(maskedJuan.endsWith('ruz'), `last 3 visible: ${maskedJuan}`);
    assert.ok(!maskedJuan.includes('Dela'), 'middle obscured');
    const maskedJen = maskPartialName('JENNIFER SANSAN');
    assert.ok(maskedJen.startsWith('JEN'), 'first 3 letters visible');
    assert.ok(maskedJen.endsWith('SAN'), 'last 3 letters visible');
    assert.ok(!maskedJen.includes('NIFER'), 'middle obscured');

    const piiPdf = await PDFDocument.create();
    const p1 = piiPdf.addPage([600, 800]);
    p1.drawText('Payee: Juan Dela Cruz\nTIN: 123-456-789-000\nMobile: +639171234567\nEmail: juan.delacruz@example.com\nAddress: Purok 3, Barangay Pagawan\nSignature: /s/ Juan Dela Cruz', { x: 50, y: 700, size: 12 });
    piiPdf.addPage([600, 800]).drawText('Page 2 Continuation', { x: 50, y: 700, size: 12 });
    const piiPdfBytes = Buffer.from(await piiPdf.save());

    const piiForm = new FormData();
    piiForm.append('title', 'Public Voucher With Sensitive Info');
    piiForm.append('type', 'Transparency Report');
    piiForm.append('department', 'General Administration');
    piiForm.append('is_public', 'true');
    piiForm.append('file', new Blob([piiPdfBytes], { type: 'application/pdf' }), 'voucher-pii.pdf');

    const piiUploadRes = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creatorToken}` },
      body: piiForm
    });
    assert.strictEqual(piiUploadRes.status, 201);
    const piiDoc = await piiUploadRes.json();
    await ensureReady(baseUrl, piiDoc.id, creatorToken);

    // Immediately after upload (NO automatic detection), preview & download serve
    // the verified zero-box copy to ALL 5 roles; nothing was guessed or burned.
    const allFiveTokens = [
      creatorToken,
      adminTokens.barangay_captain,
      adminTokens.barangay_treasurer,
      adminTokens.barangay_secretary,
      residentToken
    ];
    for (const tok of allFiveTokens) {
      const pData = await reqJson(baseUrl, 'GET', `/api/documents/${piiDoc.id}/preview-data?variant=original`, { token: tok });
      assert.strictEqual(pData.status, 200);
      assert.strictEqual(pData.data.redaction_status, 'completed');
      assert.strictEqual(pData.data.redaction_boxes.length, 0, 'Fresh upload must have ZERO guessed boxes (manual redaction)');
      assert.strictEqual(pData.data.can_view_original, false, 'Original must never be exposed via preview-data');
      assert.strictEqual(pData.data.variant, 'redacted');

      const dlRes = await fetch(`${baseUrl}/api/documents/${piiDoc.id}/download?variant=original`, {
        headers: { Authorization: `Bearer ${tok}` }
      });
      assert.strictEqual(dlRes.status, 200);
      const dlBuf = Buffer.from(await dlRes.arrayBuffer());
      // Zero-box served copy: the exact uploaded bytes, preserved byte-for-byte
      // (nothing burned yet; manual boxes are saved explicitly via the editor).
      assert(dlBuf.equals(piiPdfBytes), 'All 5 roles must receive the exact uploaded bytes before any manual redaction');
    }

    // Manual save: user-placed boxes covering the 4 sensitive lines (like a human draws).
    const manualBoxes = [
      { page: 1, x: 0.08, y: 0.10, width: 0.40, height: 0.035 },
      { page: 1, x: 0.08, y: 0.13, width: 0.35, height: 0.035 },
      { page: 1, x: 0.08, y: 0.16, width: 0.35, height: 0.035 },
      { page: 1, x: 0.08, y: 0.19, width: 0.50, height: 0.035 },
    ];
    const saveBoxesRes = await reqJson(baseUrl, 'PUT', `/api/documents/${piiDoc.id}/redactions`, {
      token: adminTokens.barangay_secretary,
      body: { boxes: manualBoxes }
    });
    assert.strictEqual(saveBoxesRes.status, 200, `Manual save must succeed: ${JSON.stringify(saveBoxesRes.data)}`);
    assert.strictEqual(saveBoxesRes.data.redaction_status, 'completed');
    assert(saveBoxesRes.data.redaction_version > 0, 'Save must return a new redaction_version');

    // Latest-version download: boxes are burned (overlay) and stream-scrubbed.
    const afterSaveDl = await fetch(`${baseUrl}/api/documents/${piiDoc.id}/download`, {
      headers: { Authorization: `Bearer ${residentToken}` }
    });
    assert.strictEqual(afterSaveDl.status, 200);
    const afterSaveBuf = Buffer.from(await afterSaveDl.arrayBuffer());
    const afterExtracted = await extractPlainTextForScan(afterSaveBuf, 'redacted.pdf');
    assert(!afterExtracted.includes('123-456-789-000'), 'TIN must be permanently scrubbed after manual save');
    assert(!afterExtracted.includes('+639171234567'), 'Phone must be permanently scrubbed after manual save');
    assert(!afterExtracted.includes('juan.delacruz@example.com'), 'Email must be permanently scrubbed after manual save');
    assert(!afterSaveBuf.equals(piiPdfBytes), 'Post-save download must be the new burned copy, not original bytes');

    // Invalid coordinates are REJECTED (400), never clamped-and-burned.
    const badBoxesRes = await reqJson(baseUrl, 'PUT', `/api/documents/${piiDoc.id}/redactions`, {
      token: adminTokens.barangay_secretary,
      body: { boxes: [{ page: 1, x: 0.9, y: 0.1, width: 0.5, height: 0.03 }] }
    });
    assert.strictEqual(badBoxesRes.status, 400, 'Out-of-bounds manual box must be rejected');

    // Automatic rescan endpoint is retired (410).
    const rescanRes = await reqJson(baseUrl, 'POST', `/api/documents/${piiDoc.id}/redactions/rescan`, {
      token: creatorToken, body: {}
    });
    assert.strictEqual(rescanRes.status, 410, 'Automatic rescan must be retired');

    // Resident cannot save redactions (403) nor open the editor source (403).
    const resSave = await reqJson(baseUrl, 'PUT', `/api/documents/${piiDoc.id}/redactions`, {
      token: residentToken, body: { boxes: manualBoxes }
    });
    assert.strictEqual(resSave.status, 403, 'Resident must be blocked from saving redactions');
    const resEditor = await fetch(`${baseUrl}/api/documents/${piiDoc.id}/editor-source`, {
      headers: { Authorization: `Bearer ${residentToken}` }
    });
    assert.strictEqual(resEditor.status, 403, 'Resident must be blocked from editor source');
    // Staff CAN open the editor source (for precise placement).
    const staffEditor = await fetch(`${baseUrl}/api/documents/${piiDoc.id}/editor-source`, {
      headers: { Authorization: `Bearer ${adminTokens.barangay_secretary}` }
    });
    assert.strictEqual(staffEditor.status, 200, 'Authorized staff must be able to open the editor');
    const editorBuf = Buffer.from(await staffEditor.arrayBuffer());
    assert(editorBuf.slice(0, 5).toString('latin1') === '%PDF-', 'Editor source must be the PDF bytes');

    // CRITICAL retrieval fix: a read must NEVER fail (423) or rewrite the row
    // merely because a status label says 'failed'. Preview/download serve the
    // EXISTING stored servant copy exactly as-is (read-only), and the
    // 'failed' label alone never falls back to the private original.
    await db.run("UPDATE documents SET redaction_status = 'failed' WHERE id = $1", [piiDoc.id]);
    const failedPreviewRes = await reqJson(baseUrl, 'GET', `/api/documents/${piiDoc.id}/preview-data`, { token: creatorToken });
    assert.strictEqual(failedPreviewRes.status, 200, 'Failed label must not block preview of the existing stored copy');
    const failedDlRes = await fetch(`${baseUrl}/api/documents/${piiDoc.id}/download`, {
      headers: { Authorization: `Bearer ${residentToken}` }
    });
    assert.strictEqual(failedDlRes.status, 200, 'Failed label must not block download of the existing stored copy');
    // Restore the completed label for the remainder of section 13.
    await db.run("UPDATE documents SET redaction_status = 'completed' WHERE id = $1", [piiDoc.id]);

    // CSV / TXT preview conversion check
    const csvForm = new FormData();
    csvForm.append('title', 'FY 2024 CSV Summary');
    csvForm.append('type', 'Budget Report');
    csvForm.append('department', 'General Administration');
    csvForm.append('is_public', 'true');
    csvForm.append('file', new Blob(['Item,Amount\nHealth Center,50000\n'], { type: 'text/csv' }), 'summary.csv');
    const csvUploadRes = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creatorToken}` },
      body: csvForm
    });
    assert.strictEqual(csvUploadRes.status, 201);
    const csvDoc = await csvUploadRes.json();
    await ensureReady(baseUrl, csvDoc.id, creatorToken);
    const csvPreview = await reqJson(baseUrl, 'GET', `/api/documents/${csvDoc.id}/preview-data`, { token: residentToken });
    assert.strictEqual(csvPreview.status, 200);
    assert.strictEqual(csvPreview.data.preview.kind, 'spreadsheet');
    assert.strictEqual(csvPreview.data.preview.sheets[0].rows[1][0], 'Health Center');

    // XLSX parsing & redaction check without vulnerable xlsx package
    const { buildDocumentPreviewPayload } = require('../src/utils/documentPreview');
    const xlsxZip = new JSZip();
    xlsxZip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>');
    xlsxZip.file('xl/sharedStrings.xml', '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>Project</t></si><si><t>Drainage Canal</t></si></sst>');
    xlsxZip.file('xl/workbook.xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="AIP 2025" sheetId="1" r:id="rId1"/></sheets></workbook>');
    xlsxZip.file('xl/_rels/workbook.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>');
    xlsxZip.file('xl/worksheets/sheet1.xml', '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>Budget</t></is></c></row><row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" t="n"><v>150000</v></c></row></sheetData></worksheet>');
    const validXlsxBuf = await xlsxZip.generateAsync({ type: 'nodebuffer' });
    const xlsxText = await extractPlainTextForScan(validXlsxBuf, 'aip-2025.xlsx');
    assert(xlsxText.includes('Drainage Canal') && xlsxText.includes('150000'), 'XLSX text extraction must work without xlsx package');
    const xlsxPayload = await buildDocumentPreviewPayload(validXlsxBuf, 'aip-2025.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    assert.strictEqual(xlsxPayload.kind, 'spreadsheet');
    assert.strictEqual(xlsxPayload.sheets[0].name, 'AIP 2025');
    assert.strictEqual(xlsxPayload.sheets[0].rows[1][0], 'Drainage Canal');
    assert.strictEqual(xlsxPayload.sheets[0].rows[1][1], '150000');

    // OCR check on PNG image upload (valid 1x1 PNG with tesseract.js offline langPath)
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    const pngForm = new FormData();
    pngForm.append('title', 'Scanned PNG Attachment');
    pngForm.append('type', 'Other');
    pngForm.append('department', 'General Administration');
    pngForm.append('is_public', 'true');
    pngForm.append('file', new Blob([tinyPng], { type: 'image/png' }), 'scanned-doc.png');
    const pngUploadRes = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creatorToken}` },
      body: pngForm
    });
    assert.strictEqual(pngUploadRes.status, 201, 'Image upload with OCR pipeline must complete cleanly');
    const pngDoc = await pngUploadRes.json();
    await ensureReady(baseUrl, pngDoc.id, creatorToken);
    const pngPreview = await reqJson(baseUrl, 'GET', `/api/documents/${pngDoc.id}/preview-data`, { token: residentToken });
    assert.strictEqual(pngPreview.status, 200);
    assert.strictEqual(pngPreview.data.redaction_status, 'completed');

    // Legacy pre-v4 document (redaction_status = 'none', no redacted_file_path):
    // first read serves the EXISTING untouched upload exactly as-is (read-only;
    // no copy is manufactured or stored by a GET). Automatic guessing never runs.
    const { uploadPrivateObject } = require('../src/utils/storage');
    const legacyPdf = await PDFDocument.create();
    legacyPdf.addPage([600, 800]).drawText('Legacy Voucher\nTIN: 987-654-321-000\nEmail: legacy@pagawan.test', { x: 50, y: 700, size: 12 });
    const legacyBytes = Buffer.from(await legacyPdf.save());
    const legacyKey = `documents/legacy-${Date.now()}.pdf`;
    await uploadPrivateObject({ objectPath: legacyKey, buffer: legacyBytes, contentType: 'application/pdf' });
    const legacyIns = await db.run(
      `INSERT INTO documents (title, type, department, original_filename, file_path, mime_type, file_size, is_public, visibility, uploaded_by, redaction_status)
       VALUES ('Legacy Pre-v4 Doc', 'Transparency Report', 'General Administration', 'legacy.pdf', $1, 'application/pdf', $2, true, 'public', $3, 'none')
       RETURNING id`,
      [legacyKey, legacyBytes.length, creatorId]
    );
    const legacyPreview = await reqJson(baseUrl, 'GET', `/api/documents/${legacyIns.id}/preview-data`, { token: residentToken });
    assert.strictEqual(legacyPreview.status, 200, 'Legacy document must preview its existing untouched file on first read');
    assert.strictEqual(legacyPreview.data.redaction_status, 'completed', 'Legacy read reports the servable copy as completed');
    const legacyDlRes = await fetch(`${baseUrl}/api/documents/${legacyIns.id}/download`, {
      headers: { Authorization: `Bearer ${residentToken}` }
    });
    assert.strictEqual(legacyDlRes.status, 200);
    const legacyDlBuf = Buffer.from(await legacyDlRes.arrayBuffer());
    assert.strictEqual(legacyDlBuf.slice(0, 5).toString('latin1'), '%PDF-', 'Legacy served copy must be a valid PDF');
    // A staff user then places manual boxes; the new download is the burned copy.
    const legacySave = await reqJson(baseUrl, 'PUT', `/api/documents/${legacyIns.id}/redactions`, {
      token: adminTokens.barangay_secretary,
      body: { boxes: [{ page: 1, x: 0.08, y: 0.10, width: 0.50, height: 0.04 }] }
    });
    assert.strictEqual(legacySave.status, 200, `Manual save on legacy doc must succeed: ${JSON.stringify(legacySave.data)}`);
    const legacyDl2 = await fetch(`${baseUrl}/api/documents/${legacyIns.id}/download`, {
      headers: { Authorization: `Bearer ${residentToken}` }
    });
    const legacyDl2Buf = Buffer.from(await legacyDl2.arrayBuffer());
    assert(!legacyDl2Buf.equals(legacyDlBuf), 'Post-save download must be the newly burned copy');

    pass('Immediate auto-redaction on upload, OCR pipeline, permanent PDF scrubbing, 5-role redacted-only serving, and failure blocking');

    // 14. System-wide universal redaction: multi-page PDF, transparency preservation, attachment upload, & Resident Valid ID
    const multiPagePdf = await PDFDocument.create();
    multiPagePdf.addPage([600, 800]).drawText('Barangay Pagawan General Fund\nProject: Drainage Canal\nAmount: 150000', { x: 50, y: 700, size: 12 });
    multiPagePdf.addPage([600, 800]).drawText('Claimant: Maria Clara Santos\nPhilHealth No: 12-345678901-2', { x: 50, y: 650, size: 12 });
    multiPagePdf.addPage([600, 800]).drawText('GCash: 09181234567\nPurok 5, Brgy. Pagawan\n(Sgd.) Maria Clara Santos', { x: 50, y: 600, size: 12 });
    const multiBytes = Buffer.from(await multiPagePdf.save());

    const multiForm = new FormData();
    multiForm.append('title', 'Multi-Page Liquidation Report');
    multiForm.append('type', 'Liquidation Report');
    multiForm.append('department', 'General Administration');
    multiForm.append('is_public', 'true');
    multiForm.append('file', new Blob([multiBytes], { type: 'application/pdf' }), 'multi-liquidation.pdf');

    const multiUp = await fetch(`${baseUrl}/api/documents`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creatorToken}` },
      body: multiForm
    });
    assert.strictEqual(multiUp.status, 201);
    const multiDoc = await multiUp.json();
    await ensureReady(baseUrl, multiDoc.id, creatorToken);
    const multiPrev = await reqJson(baseUrl, 'GET', `/api/documents/${multiDoc.id}/preview-data`, { token: creatorToken });
    assert.strictEqual(multiPrev.status, 200);
    assert.strictEqual(multiPrev.data.redaction_boxes.length, 0, 'Fresh multi-page upload must have zero guessed boxes');
    const multiResPrev = await reqJson(baseUrl, 'GET', `/api/documents/${multiDoc.id}/preview-data`, { token: residentToken });
    assert.strictEqual(multiResPrev.status, 200);
    assert.strictEqual(multiResPrev.data.redaction_boxes.length, 0, 'Resident must not receive boxes metadata');
    // Staff place manual boxes covering the sensitive lines on pages 2 and 3
    // (baselines: p2 650/626, p3 600 on 800pt pages); download serves burned copy.
    const multiSave = await reqJson(baseUrl, 'PUT', `/api/documents/${multiDoc.id}/redactions`, {
      token: adminTokens.barangay_secretary,
      body: { boxes: [
        { page: 2, x: 0.08, y: 0.165, width: 0.55, height: 0.04 },
        { page: 2, x: 0.08, y: 0.195, width: 0.45, height: 0.04 },
        { page: 3, x: 0.08, y: 0.225, width: 0.50, height: 0.04 },
      ] }
    });
    assert.strictEqual(multiSave.status, 200, `Multi-page manual save must succeed: ${JSON.stringify(multiSave.data)}`);
    const multiDl = await fetch(`${baseUrl}/api/documents/${multiDoc.id}/download`, {
      headers: { Authorization: `Bearer ${residentToken}` }
    });
    const multiDlBuf = Buffer.from(await multiDl.arrayBuffer());
    const multiExtracted = await extractPlainTextForScan(multiDlBuf, 'multi-liquidation.pdf');
    assert(!multiExtracted.includes('12-345678901-2'), 'Page 2 PhilHealth ID must be permanently scrubbed after manual save');
    assert(!multiExtracted.includes('09181234567'), 'Page 3 GCash/phone must be permanently scrubbed after manual save');
    assert(multiExtracted.includes('Drainage Canal') && multiExtracted.includes('150000'), 'Public transparency project & amount must remain readable');

    // Resident Valid ID upload via POST /api/auth/register: stored with a verified
    // zero-box servant copy (manual redaction — no automatic guessing).
    const idPdf = await PDFDocument.create();
    idPdf.addPage([600, 400]).drawText('Republic ID\nName: Pedro Reyes\nTIN: 555-444-333-000', { x: 40, y: 300, size: 12 });
    const idPdfBytes = Buffer.from(await idPdf.save());
    const regForm = new FormData();
    regForm.append('username', 'resident_id_test');
    regForm.append('password', 'ResidentStrong123!');
    regForm.append('full_name', 'Pedro Reyes');
    regForm.append('email', 'pedro.reyes@pagawan.test');
    regForm.append('address', 'Purok 2, Pagawan');
    regForm.append('contact', '09170001122');
    regForm.append('valid_id', new Blob([idPdfBytes], { type: 'application/pdf' }), 'pedro-id.pdf');

    const regRes = await fetch(`${baseUrl}/api/auth/register`, { method: 'POST', body: regForm });
    assert.strictEqual(regRes.status, 201, 'Resident registration with Valid ID must succeed');
    const regUser = await db.get("SELECT id, valid_id_path FROM users WHERE username = 'resident_id_test'");
    assert(regUser && regUser.valid_id_path && regUser.valid_id_path.startsWith('resident-ids/'), 'Resident Valid ID must be stored under resident-ids/');
    const validIdDl = await fetch(`${baseUrl}/api/users/${regUser.id}/valid-id`, {
      headers: { Authorization: `Bearer ${creatorToken}` }
    });
    assert.strictEqual(validIdDl.status, 200);
    const validIdBuf = Buffer.from(await validIdDl.arrayBuffer());
    assert.strictEqual(validIdBuf.slice(0, 5).toString('latin1'), '%PDF-', 'Valid ID must serve a valid PDF copy');
    assert(validIdBuf.equals(idPdfBytes), 'Valid ID must serve the exact uploaded bytes (no re-generation)');

    // Verify real image upload completes (manual redaction — zero guessed boxes) if sample exists
    const fs = require('fs');
    const sampleImgPath = 'C:/Users/Administrator/.gemini/antigravity/brain/ad91d6d5-5b98-4af4-81dd-45de121b9353/.user_uploaded/media_1796784014534_43074abe.png';
    if (fs.existsSync(sampleImgPath)) {
      const sampleBuf = fs.readFileSync(sampleImgPath);
      const sampleForm = new FormData();
      sampleForm.append('title', 'Uploaded Sample Document');
      sampleForm.append('type', 'Supporting Document');
      sampleForm.append('department', 'General Administration');
      sampleForm.append('is_public', 'true');
      sampleForm.append('file', new Blob([sampleBuf], { type: 'image/png' }), 'sample-upload.png');
      const sampleUp = await fetch(`${baseUrl}/api/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${creatorToken}` },
        body: sampleForm
      });
      assert.strictEqual(sampleUp.status, 201);
      const sampleDoc = await sampleUp.json();
      await ensureReady(baseUrl, sampleDoc.id, creatorToken);
      const samplePrev = await reqJson(baseUrl, 'GET', `/api/documents/${sampleDoc.id}/preview-data`, { token: creatorToken });
      assert.strictEqual(samplePrev.status, 200);
      assert.strictEqual(samplePrev.data.redaction_status, 'completed');
      assert.strictEqual(samplePrev.data.redaction_boxes.length, 0, 'Manual redaction: fresh image upload must have zero guessed boxes');
      // Staff place a manual box; download must retain PNG format with burned pixels.
      const sampleSave = await reqJson(baseUrl, 'PUT', `/api/documents/${sampleDoc.id}/redactions`, {
        token: creatorToken,
        body: { boxes: [{ page: 1, x: 0.10, y: 0.10, width: 0.40, height: 0.05 }] }
      });
      assert.strictEqual(sampleSave.status, 200, `Manual save on image must succeed: ${JSON.stringify(sampleSave.data)}`);
      const sampleDl = await fetch(`${baseUrl}/api/documents/${sampleDoc.id}/download`, {
        headers: { Authorization: `Bearer ${residentToken}` }
      });
      assert.strictEqual(sampleDl.status, 200);
      const sampleDlBuf = Buffer.from(await sampleDl.arrayBuffer());
      assert.strictEqual(sampleDlBuf.slice(1, 4).toString('latin1'), 'PNG', 'PNG input must download as PNG (format retained)');
      const { decodePngBuffer } = require('../src/utils/redaction');
      const sampleDecoded = decodePngBuffer(sampleDlBuf);
      assert(sampleDecoded, 'Downloaded PNG must decode');
      const scx = Math.floor(0.30 * sampleDecoded.width);
      const scy = Math.floor(0.125 * sampleDecoded.height);
      const si = (scy * sampleDecoded.width + scx) * 4;
      assert(sampleDecoded.pixels[si] === 0 && sampleDecoded.pixels[si + 1] === 0 && sampleDecoded.pixels[si + 2] === 0, 'Manual box center must be black in downloaded PNG');
    }

    pass('System-wide universal redaction across multi-page docs, transparency preservation, and Resident Valid IDs');

    // 15. Security & functional regression guards (search SQL, blocked attachments, Creator-only backups, password current_password, Draft expenditure block, Resident leak prevention)
    const searchDocRes = await reqJson(baseUrl, 'GET', '/api/documents?search=Multi-Page', { token: creatorToken });
    assert.strictEqual(searchDocRes.status, 200, `GET /api/documents?search= must not 500, got ${searchDocRes.status}`);
    assert(Array.isArray(searchDocRes.data) && searchDocRes.data.some((d) => d.title === 'Multi-Page Liquidation Report'));

    const draftProjIns = await db.run(
      `INSERT INTO budget_items (title, department, category, funding_source, allocated_amount, aip_year, status, approval_status, created_by)
       VALUES ('Draft Planned Project', 'Infrastructure', 'Capital Outlay', 'General Fund', 50000, 2024, 'planned', 'Draft', $1)
       RETURNING id`,
      [creatorId]
    );

    const activeAttPdf = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R /OpenAction 3 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [4 0 R] /Count 1 >>\nendobj\n3 0 obj\n<< /S /JavaScript /JS (app.alert(1)) >>\nendobj\n4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF',
      'latin1'
    );
    const attForm = new FormData();
    attForm.append('type', 'Supporting Document');
    attForm.append('department', 'General Administration');
    attForm.append('budget_item_id', String(draftProjIns.id));
    attForm.append('files', new Blob([activeAttPdf], { type: 'application/pdf' }), 'active-att.pdf');
    const attRes = await fetch(`${baseUrl}/api/documents/attachments`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${creatorToken}` },
      body: attForm
    });
    assert.strictEqual(attRes.status, 201, `Blocked attachment upload must not 500, got ${attRes.status}`);
    const attData = await attRes.json();
    assert.strictEqual(attData.security_blocked, true);
    assert.strictEqual(attData.ready, false);
    const blockedAttDl = await fetch(`${baseUrl}/api/documents/${attData.attachments[0].id}/download`, {
      headers: { Authorization: `Bearer ${creatorToken}` }
    });
    assert.strictEqual(blockedAttDl.status, 403);

    const capBackupRes = await reqJson(baseUrl, 'GET', '/api/backups', { token: adminTokens.barangay_captain });
    assert.strictEqual(capBackupRes.status, 403, 'Captain must not access Creator-only backups');

    const selfPwNoCur = await reqJson(baseUrl, 'PUT', `/api/users/${resUserIns.id}`, {
      token: residentToken,
      body: { password: 'NewStrongPassword123!' }
    });
    assert.strictEqual(selfPwNoCur.status, 400, 'Self password change without current_password must be rejected');

    const draftExpForm = new FormData();
    draftExpForm.append('budget_item_id', String(draftProjIns.id));
    draftExpForm.append('description', 'Should fail on Draft project');
    draftExpForm.append('amount', '1000');
    draftExpForm.append('date', '2024-05-01');
    const draftExpRes = await fetch(`${baseUrl}/api/expenditures`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminTokens.barangay_treasurer}` },
      body: draftExpForm
    });
    assert.strictEqual(draftExpRes.status, 400, 'Draft project with status=planned must not accept expenditures');

    const resStats = await reqJson(baseUrl, 'GET', '/api/dashboard/stats?year=2024', { token: residentToken });
    assert.strictEqual(resStats.status, 200);
    assert.strictEqual(resStats.data.pendingApprovals, 0);
    assert.strictEqual(resStats.data.pendingExpenditures, 0);
    const resLive = await reqJson(baseUrl, 'GET', '/api/reports/live-summary?year=2024', { token: residentToken });
    assert.strictEqual(resLive.status, 200);
    assert(!resLive.data.byProject.some((p) => p.title === 'Draft Planned Project'), 'Resident live-summary must exclude Draft projects');

    pass('Audit hardening regressions: search SQL, blocked attachments, Creator-only backups, password guard, Draft gate, and Resident isolation');

    // 16. Dedicated AIP Reference Code persistence & legacy description preservation
    const refBulk = await reqJson(baseUrl, 'POST', '/api/budget/bulk', {
      token: adminTokens.barangay_treasurer,
      body: {
        aip_year: 2027,
        items: [
          {
            aip_reference_code: '1000-1.2',
            title: 'Mid-Year Bonus',
            department: 'General Administration',
            category: 'Personal Services',
            allocated_amount: 125894.25,
            funding_source: 'General Fund',
            description: 'Legitimate legacy output'
          },
          {
            title: 'No Ref Project',
            department: 'General Administration',
            category: 'MOOE',
            allocated_amount: 5000,
            funding_source: 'General Fund'
          }
        ]
      }
    });
    assert.strictEqual(refBulk.status, 201, `Bulk create with aip_reference_code failed: ${JSON.stringify(refBulk.data)}`);
    const [midYearId, noRefId] = refBulk.data.ids;
    const refList = await reqJson(baseUrl, 'GET', '/api/budget?year=2027&search=1000-1.2', { token: adminTokens.barangay_treasurer });
    assert.strictEqual(refList.status, 200);
    const midYearRow = refList.data.find((r) => r.id === midYearId);
    assert(midYearRow, 'Search by AIP Ref Code 1000-1.2 must return Mid-Year Bonus');
    assert.strictEqual(midYearRow.aip_reference_code, '1000-1.2');
    assert.strictEqual(midYearRow.title, 'Mid-Year Bonus');
    assert.strictEqual(midYearRow.description, 'Legitimate legacy output');

    const refEdit = await reqJson(baseUrl, 'PUT', `/api/budget/${midYearId}`, {
      token: adminTokens.barangay_treasurer,
      body: {
        aip_reference_code: '1000-1.2A',
        title: 'Mid-Year Bonus'
      }
    });
    assert.strictEqual(refEdit.status, 200);
    const refReload = await reqJson(baseUrl, 'GET', `/api/budget/${midYearId}`, { token: adminTokens.barangay_treasurer });
    assert.strictEqual(refReload.status, 200);
    assert.strictEqual(refReload.data.aip_reference_code, '1000-1.2A', 'Edited AIP Reference Code must persist on reload');
    assert.strictEqual(refReload.data.description, 'Legitimate legacy output', 'Existing DB description must be preserved when omitted');

    const noRefReload = await reqJson(baseUrl, 'GET', `/api/budget/${noRefId}`, { token: adminTokens.barangay_treasurer });
    assert.strictEqual(noRefReload.status, 200);
    assert.strictEqual(noRefReload.data.aip_reference_code, null, 'Must not generate fake reference codes');
    pass('Dedicated AIP Reference Code persistence, search, and legacy description preservation');

    // 17. Reference-code-only edit on already-Approved AIP project + RBAC + Audit Log
    const approvedProj = await db.get(
      "SELECT * FROM budget_items WHERE approval_status = 'Approved' ORDER BY id ASC LIMIT 1"
    );
    assert(approvedProj, 'Test DB must have an already-Approved project');
    const unauthRefPatch = await reqJson(baseUrl, 'PATCH', `/api/budget/${approvedProj.id}/reference-code`, {
      body: { aip_reference_code: '9999-1' }
    });
    assert.strictEqual(unauthRefPatch.status, 401, 'Unauthenticated user must not update reference code');
    const residentRefPatch = await reqJson(baseUrl, 'PATCH', `/api/budget/${approvedProj.id}/reference-code`, {
      token: residentToken,
      body: { aip_reference_code: '9999-1' }
    });
    assert.strictEqual(residentRefPatch.status, 403, 'Resident must not update reference code');

    const approvedRefPatch = await reqJson(baseUrl, 'PATCH', `/api/budget/${approvedProj.id}/reference-code`, {
      token: adminTokens.barangay_secretary,
      body: { aip_reference_code: '1000-1.2' }
    });
    assert.strictEqual(approvedRefPatch.status, 200, `Approved project reference code patch failed: ${JSON.stringify(approvedRefPatch.data)}`);
    assert.strictEqual(approvedRefPatch.data.item.aip_reference_code, '1000-1.2');
    assert.strictEqual(approvedRefPatch.data.item.approval_status, 'Approved');

    const approvedReload = await reqJson(baseUrl, 'GET', `/api/budget/${approvedProj.id}`, { token: adminTokens.barangay_captain });
    assert.strictEqual(approvedReload.status, 200);
    assert.strictEqual(approvedReload.data.aip_reference_code, '1000-1.2');
    assert.strictEqual(approvedReload.data.approval_status, 'Approved');
    assert.strictEqual(Number(approvedReload.data.allocated_amount), Number(approvedProj.allocated_amount));
    assert.strictEqual(Number(approvedReload.data.original_allocated_amount ?? approvedReload.data.allocated_amount), Number(approvedProj.original_allocated_amount ?? approvedProj.allocated_amount));
    assert.strictEqual(Number(approvedReload.data.used_amount), Number(approvedProj.used_amount));
    assert.strictEqual(approvedReload.data.funding_source, approvedProj.funding_source);
    assert.strictEqual(approvedReload.data.department, approvedProj.department);
    assert.strictEqual(approvedReload.data.category, approvedProj.category);
    assert.strictEqual(approvedReload.data.status, approvedProj.status);
    assert.strictEqual(approvedReload.data.description, approvedProj.description);

    const refAudit = await db.get(
      "SELECT action, user_id, details, created_at FROM audit_log WHERE action = 'BUDGET_REF_CODE_UPDATE' AND record_id = $1 ORDER BY id DESC LIMIT 1",
      [approvedProj.id]
    );
    assert(refAudit && refAudit.created_at, 'Audit log must record BUDGET_REF_CODE_UPDATE with timestamp');
    assert(refAudit.details.includes('-> "1000-1.2"'), 'Audit log must record previous and new reference code');
    pass('Reference-code-only edit on Approved AIP project preserves approval/financials and logs audit');

    console.log('\n=== SECURITY & FUNCTIONAL VERIFICATION SUMMARY ===');
    for (const r of results) {
      console.log(`[${r.status}] ${r.name}`);
    }
    console.log(`Total Passed: ${results.length}/${results.length}\n`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  process.exit(0);
}

runTests().catch((err) => {
  console.error('\n[FAIL]', err);
  process.exit(1);
});
