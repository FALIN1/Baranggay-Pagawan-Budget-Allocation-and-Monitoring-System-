process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-at-least-32-chars-long';
process.env.NODE_ENV = 'test';

const assert = require('assert');
const http = require('http');
const bcrypt = require('bcryptjs');
const { newDb } = require('pg-mem');

async function reqJson(baseUrl, method, path, { token, body } = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

async function main() {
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
    implementation: (v) => (v == null ? null : String(v).trim())
  });
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();

  const { setTestPool, initDatabase, db } = require('../src/db/database');
  setTestPool(pool);
  await initDatabase();

  const { app } = require('../src/app');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const pwHash = await bcrypt.hash('TestPass123!', 10);

    const insertUser = async (username, fullName, role, status = 'active', email = null) => {
      const r = await db.get(
        `INSERT INTO users (username, password, full_name, role, status, address, contact, email, valid_id_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [username, pwHash, fullName, role, status, 'Purok 1, Pagawan', '09171234567', email, 'attachments/test-id.png']
      );
      return r.id;
    };

    const capId = await insertUser('captain_t', 'Barangay Captain Test', 'barangay_captain', 'active', 'cap@test.local');
    const treasId = await insertUser('treasurer_t', 'Barangay Treasurer Test', 'barangay_treasurer', 'active', 'treas@test.local');
    const secId = await insertUser('secretary_t', 'Barangay Secretary Test', 'barangay_secretary', 'active', 'sec@test.local');
    const resId = await insertUser('resident_t', 'Juan Dela Cruz', 'resident', 'active', 'juan@test.local');

    // Insert a document owned by the resident to verify deletion preserves historical/document records
    await db.run(
      `INSERT INTO documents (title, type, file_path, uploaded_by, is_public)
       VALUES ($1, $2, $3, $4, FALSE)`,
      ['Resident Historical Doc', 'Other', 'attachments/hist-doc.pdf', resId]
    );

    const loginAs = async (username) => {
      const r = await reqJson(baseUrl, 'POST', '/api/auth/login', {
        body: { username, password: 'TestPass123!' }
      });
      assert.strictEqual(r.status, 200, `Login failed for ${username}: ${JSON.stringify(r.data)}`);
      return r.data.token;
    };

    const capToken = await loginAs('captain_t');
    const treasToken = await loginAs('treasurer_t');
    const secToken = await loginAs('secretary_t');

    // 1. Suspension & multi-device session invalidation
    const resTokenDevice1 = await loginAs('resident_t');
    const resTokenDevice2 = await loginAs('resident_t');

    const suspRes = await reqJson(baseUrl, 'PUT', `/api/users/${resId}/suspend`, { token: capToken });
    assert.strictEqual(suspRes.status, 200);
    assert.strictEqual(suspRes.data.status, 'suspended');

    for (const tok of [resTokenDevice1, resTokenDevice2]) {
      const meCheck = await reqJson(baseUrl, 'GET', '/api/auth/me', { token: tok });
      assert.strictEqual(meCheck.status, 403);
      assert.strictEqual(meCheck.data.code, 'ACCOUNT_SUSPENDED');
      const apiCheck = await reqJson(baseUrl, 'GET', '/api/budget', { token: tok });
      assert.strictEqual(apiCheck.status, 403);
    }

    const suspLogin = await reqJson(baseUrl, 'POST', '/api/auth/login', {
      body: { username: 'resident_t', password: 'TestPass123!' }
    });
    assert.strictEqual(suspLogin.status, 403);
    assert.strictEqual(
      suspLogin.data.message,
      'Your account has been temporarily suspended. Please visit the Barangay Office to inquire about the reason for your suspension or submit an appeal to request account restoration.'
    );
    console.log('PASS: Suspension, immediate multi-device logout, and login block');

    // 2. Restoration
    const restRes = await reqJson(baseUrl, 'PUT', `/api/users/${resId}/restore`, { token: secToken });
    assert.strictEqual(restRes.status, 200);
    assert.strictEqual(restRes.data.status, 'active');

    // Old pre-suspension token still rejected (must re-login)
    const oldTokAfterRestore = await reqJson(baseUrl, 'GET', '/api/auth/me', { token: resTokenDevice1 });
    assert.strictEqual(oldTokAfterRestore.status, 403);

    // Normal login works with existing credentials
    const resTokenAfterRestore = await loginAs('resident_t');
    const meRestored = await reqJson(baseUrl, 'GET', '/api/auth/me', { token: resTokenAfterRestore });
    assert.strictEqual(meRestored.status, 200);
    console.log('PASS: Account restoration & existing credentials login');

    // 3. View-only enforcement & Treasurer RBAC
    const capList = await reqJson(baseUrl, 'GET', '/api/users', { token: capToken });
    assert.strictEqual(capList.status, 200);
    const listedRes = capList.data.find((u) => Number(u.id) === Number(resId));
    assert(listedRes, `Resident should appear in list. resId=${resId}, got=${JSON.stringify(capList.data)}`);
    assert.strictEqual(listedRes.full_name, 'Juan Dela Cruz');
    assert.strictEqual(listedRes.username, undefined, 'Username must not be exposed to 3 admins');
    assert.strictEqual(listedRes.email, undefined, 'Email must not be exposed to 3 admins');

    for (const [label, tok] of [
      ['Barangay Captain', capToken],
      ['Barangay Treasurer', treasToken],
      ['Barangay Secretary', secToken]
    ]) {
      const editInfo = await reqJson(baseUrl, 'PUT', `/api/users/${resId}`, {
        token: tok,
        body: { full_name: 'Hacked Name', address: 'Hacked', contact: '000' }
      });
      assert.strictEqual(editInfo.status, 403, `${label} must be blocked from editing resident info`);

      const editCreds = await reqJson(baseUrl, 'PUT', `/api/users/${resId}`, {
        token: tok,
        body: { password: 'NewPassword999!', email: 'hacked@test.local' }
      });
      assert.strictEqual(editCreds.status, 403, `${label} must be blocked from editing resident credentials`);
    }

    const treasSuspend = await reqJson(baseUrl, 'PUT', `/api/users/${resId}/suspend`, { token: treasToken });
    assert.strictEqual(treasSuspend.status, 403);
    const treasDelete = await reqJson(baseUrl, 'DELETE', `/api/users/${resId}`, { token: treasToken });
    assert.strictEqual(treasDelete.status, 403);
    console.log('PASS: Strict view-only Resident enforcement & RBAC boundaries');

    // 4. Permanent deletion (tombstone) & historical preservation
    const delRes = await reqJson(baseUrl, 'DELETE', `/api/users/${resId}`, { token: capToken });
    assert.strictEqual(delRes.status, 200);
    assert.strictEqual(delRes.data.status, 'deleted');

    const meDeleted = await reqJson(baseUrl, 'GET', '/api/auth/me', { token: resTokenAfterRestore });
    assert.strictEqual(meDeleted.status, 403);
    assert.strictEqual(meDeleted.data.code, 'ACCOUNT_DELETED');

    const delLogin = await reqJson(baseUrl, 'POST', '/api/auth/login', {
      body: { username: 'resident_t', password: 'TestPass123!' }
    });
    assert.strictEqual(delLogin.status, 403);
    assert.strictEqual(
      delLogin.data.message,
      'Your account has been deleted and is no longer accessible. Please contact the Barangay Office if you believe this action was made in error.'
    );

    const restoreDeleted = await reqJson(baseUrl, 'PUT', `/api/users/${resId}/restore`, { token: capToken });
    assert.strictEqual(restoreDeleted.status, 400);
    const suspendDeleted = await reqJson(baseUrl, 'PUT', `/api/users/${resId}/suspend`, { token: capToken });
    assert.strictEqual(suspendDeleted.status, 400);

    // Historical document & audit logs preserved
    const histDoc = await db.get('SELECT id, uploaded_by FROM documents WHERE uploaded_by = $1', [resId]);
    assert(histDoc && histDoc.uploaded_by === resId, 'Historical document reference must remain intact');

    const auditActions = await db.all('SELECT action FROM audit_log WHERE record_id = $1', [resId]);
    const actions = auditActions.map((a) => a.action);
    assert(actions.includes('USER_SUSPENDED'), 'USER_SUSPENDED must be logged');
    assert(actions.includes('USER_RESTORED'), 'USER_RESTORED must be logged');
    assert(actions.includes('USER_DELETE'), 'USER_DELETE must be logged');
    assert(actions.includes('UNAUTHORIZED_RESIDENT_INFO_EDIT'), 'UNAUTHORIZED_RESIDENT_INFO_EDIT must be logged');
    assert(actions.includes('UNAUTHORIZED_RESIDENT_CREDENTIAL_EDIT'), 'UNAUTHORIZED_RESIDENT_CREDENTIAL_EDIT must be logged');
    console.log('PASS: Permanent deletion, restore block, historical preservation, and audit logging');

    console.log('\nALL RESIDENT LIFECYCLE & ADMIN VIEW-ONLY TESTS PASSED!');
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
