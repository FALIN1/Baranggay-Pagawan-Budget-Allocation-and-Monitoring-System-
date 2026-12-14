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
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

async function main() {
  const mem = newDb({ autoCreateForeignKeyIndices: true });
  mem.public.registerFunction({ name: 'pg_try_advisory_lock', args: ['int4'], returns: 'bool', implementation: () => true });
  mem.public.registerFunction({ name: 'pg_advisory_unlock', args: ['int4'], returns: 'bool', implementation: () => true });
  mem.public.registerFunction({ name: 'trim', args: ['text'], returns: 'text', implementation: (v) => (v == null ? null : String(v).trim()) });
  mem.public.registerFunction({ name: 'nullif', args: ['text', 'text'], returns: 'text', allowNullArguments: true, implementation: (a, b) => (a === b ? null : a) });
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
    await db.run(
      `INSERT INTO users (username, password, full_name, role, status) VALUES ($1, $2, $3, 'barangay_captain', 'active')`,
      ['captain_rep', pwHash, 'Captain Test']
    );

    const loginRes = await reqJson(baseUrl, 'POST', '/api/auth/login', {
      body: { username: 'captain_rep', password: 'TestPass123!' }
    });
    assert.strictEqual(loginRes.status, 200);
    const token = loginRes.data.token;

    // Seed FY 2025 Approved AIP, income, fund_status, expenditure
    await db.run(`INSERT INTO aip_submissions (aip_year, status) VALUES (2025, 'Approved')`);
    const p1 = await db.get(
      `INSERT INTO budget_items (aip_year, title, department, category, funding_source, allocated_amount, original_allocated_amount, used_amount, status, approval_status)
       VALUES (2025, 'Road Repair', 'Infrastructure', 'Capital Outlay', 'General Fund', 100000, 100000, 25000, 'ongoing', 'Approved') RETURNING id`
    );
    await db.run(
      `INSERT INTO budget_items (aip_year, title, department, category, funding_source, allocated_amount, original_allocated_amount, used_amount, status, approval_status)
       VALUES (2025, 'Health Supplies', 'Health', 'MOOE', 'General Fund', 50000, 50000, 0, 'planned', 'Approved')`
    );
    await db.run(
      `INSERT INTO fund_status (fund_name, funding_type, fiscal_year, opening_balance, received_amount, released_amount, total_amount, used_amount, available_amount)
       VALUES ('General Fund', 'General Fund', 2025, 0, 120000, 0, 120000, 25000, 95000)`
    );
    await db.run(
      `INSERT INTO income_records (fiscal_year, source, category, funding_source, amount, date)
       VALUES (2025, 'NTA Q1', 'National Tax Allotment (NTA)', 'General Fund', 120000, '2025-02-15')`
    );
    await db.run(
      `INSERT INTO expenditure_records (aip_year, budget_item_id, department, expense_category, funding_source, payee, description, amount, date, status)
       VALUES (2025, $1, 'Infrastructure', 'Capital Outlay', 'General Fund', 'Builder Co', 'Asphalt patching', 25000, '2025-03-01', 'approved')`,
      [p1.id]
    );

    // 1. FY 2025 successful summary
    const fy2025 = await reqJson(baseUrl, 'GET', '/api/reports/live-summary?year=2025', { token });
    assert.strictEqual(fy2025.status, 200);
    assert.strictEqual(fy2025.data.summary.approvedAipAllocation, 150000);
    assert.strictEqual(fy2025.data.summary.actualIncomeReceived, 120000);
    assert.strictEqual(fy2025.data.summary.totalActualExpenditures, 25000);
    assert.strictEqual(fy2025.data.summary.actualAvailableFundBalance, 95000);
    assert.strictEqual(fy2025.data.byProject.length, 2);
    console.log('PASS: FY 2025 live-summary returns accurate AIP, NTA, Expenditures, and Remaining Funds');

    // 2. Filter changes (department + quarter)
    const filtered = await reqJson(baseUrl, 'GET', '/api/reports/live-summary?year=2025&quarter=1&department=Health', { token });
    assert.strictEqual(filtered.status, 200);
    assert.strictEqual(filtered.data.byDepartment.length, 1);
    assert.strictEqual(filtered.data.byProject.length, 1);
    console.log('PASS: Quarter and department filters update breakdown accurately');

    // 3. Empty database results (FY 2030)
    const emptyRes = await reqJson(baseUrl, 'GET', '/api/reports/live-summary?year=2030', { token });
    assert.strictEqual(emptyRes.status, 200);
    assert.strictEqual(emptyRes.data.summary.approvedAipAllocation, 0);
    assert.strictEqual(emptyRes.data.byProject.length, 0);
    console.log('PASS: Empty fiscal year returns clean 200 empty datasets without hanging');

    // 4. Failed DB request returns 500 JSON cleanly
    const origAll = db.all;
    db.all = async () => { throw new Error('Simulated DB outage'); };
    try {
      const errRes = await reqJson(baseUrl, 'GET', '/api/reports/live-summary?year=2025', { token });
      assert.strictEqual(errRes.status, 500);
      assert(errRes.data.message, 'Error message should be returned');
      console.log('PASS: Failed DB request returns HTTP 500 with clear error message');
    } finally {
      db.all = origAll;
    }

    console.log('\nALL REPORTS LIVE-SUMMARY TESTS PASSED!');
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
