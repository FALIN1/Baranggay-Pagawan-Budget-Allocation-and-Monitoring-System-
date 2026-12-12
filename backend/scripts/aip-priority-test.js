#!/usr/bin/env node
/**
 * AIP list priority arrangement — unit + integration verification.
 *
 * Exercises the exact example from the requirements:
 *   Original: 1 pending+complete, 2 pending+complete, 3 pending+incomplete,
 *             4 pending+complete, 5 approved+complete
 *   Expected: 5, 1, 2, 4, 3
 * using the shared sorter (backend/src/utils/aipPriority) and, in the
 * second phase, the real GET /api/budget ordering against an isolated
 * pg-mem database. The integration phase also verifies that sorting
 * changes no approval_status, amounts, or dates; that Budget Management
 * eligibility (approved_only) is unchanged and follows the same
 * arrangement; that residents still only see Approved, non-cancelled
 * projects; and that an approved-but-incomplete project sorts last.
 *
 * Skip phase 2 with AIP_PRIORITY_SKIP_INTEGRATION=1. Never touches
 * production databases or storage (in-memory pg-mem fixture only).
 */
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');

const { getAipPriorityRank, compareAipPriority, sortByAipPriority } = require('../src/utils/aipPriority');
function runUnitChecks() {
  const results = [];
  const pass = (name) => results.push({ name, status: 'PASS' });

  // The requirements example, original submission order oldest first.
  const aip1 = { id: 1, title: 'AIP 1', approval_status: 'Submitted', documents_complete: true, created_at: '2026-01-01T08:00:00Z' };
  const aip2 = { id: 2, title: 'AIP 2', approval_status: 'Submitted', documents_complete: true, created_at: '2026-01-01T09:00:00Z' };
  const aip3 = { id: 3, title: 'AIP 3', approval_status: 'Submitted', documents_complete: false, created_at: '2026-01-01T10:00:00Z' };
  const aip4 = { id: 4, title: 'AIP 4', approval_status: 'Submitted', documents_complete: true, created_at: '2026-01-01T11:00:00Z' };
  const aip5 = { id: 5, title: 'AIP 5', approval_status: 'Approved', documents_complete: true, created_at: '2026-01-01T12:00:00Z' };
  const original = [aip1, aip2, aip3, aip4, aip5];

  const sorted = sortByAipPriority(original);
  assert.deepStrictEqual(sorted.map((p) => p.id), [5, 1, 2, 4, 3], 'requirements example order');
  pass('Requirements example: [1..5] sorts to [5,1,2,4,3]');

  // Input untouched (no mutation of array or records).
  assert.deepStrictEqual(original.map((p) => p.id), [1, 2, 3, 4, 5], 'input order must be unchanged');
  assert.notStrictEqual(sorted, original, 'sorter must return a new array');
  assert.strictEqual(aip5.approval_status, 'Approved');
  assert.strictEqual(aip3.documents_complete, false);
  pass('Sorter does not mutate the input array or records');

  // Ranks: approved+complete < pending+complete < incomplete (any approval).
  assert.strictEqual(getAipPriorityRank(aip5), 0);
  assert.strictEqual(getAipPriorityRank(aip1), 1);
  assert.strictEqual(getAipPriorityRank(aip3), 2);
  assert.strictEqual(getAipPriorityRank({ approval_status: 'Approved', documents_complete: false }), 2);
  assert.strictEqual(getAipPriorityRank({ approval_status: 'Draft', documents_complete: true }), 1);
  assert.strictEqual(getAipPriorityRank({ approval_status: 'approved', documents_complete: true }), 0);
  assert.strictEqual(getAipPriorityRank({ documents_complete: true }), 1);
  assert.strictEqual(getAipPriorityRank({ approval_status: 'Approved' }), 2);
  pass('Priority ranks: approved+complete=0, pending+complete=1, incomplete=2');

  // Approval string compared case/whitespace-insensitively, like the
  // existing LOWER(TRIM(...)) approval checks elsewhere in the codebase.
  assert(compareAipPriority(
    { id: 9, approval_status: ' Approved ', documents_complete: true, created_at: '2026-02-01T00:00:00Z' },
    { id: 1, approval_status: 'Submitted', documents_complete: true, created_at: '2026-01-01T00:00:00Z' }
  ) < 0, 'trimmed/cased Approved+complete must outrank older pending+complete');
  pass('Approved detection tolerates case/whitespace variations');

  // Within-group order is oldest first even for shuffled input, and ids
  // break created_at ties (bulk inserts share one timestamp).
  const shuffled = [aip4, aip2, aip5, aip1, aip3];
  assert.deepStrictEqual(sortByAipPriority(shuffled).map((p) => p.id), [5, 1, 2, 4, 3]);
  const tieA = { id: 21, approval_status: 'Submitted', documents_complete: true, created_at: '2026-03-01T00:00:00Z' };
  const tieB = { id: 20, approval_status: 'Submitted', documents_complete: true, created_at: '2026-03-01T00:00:00Z' };
  assert.deepStrictEqual(sortByAipPriority([tieA, tieB]).map((p) => p.id), [20, 21]);
  pass('Within-group oldest-first order holds for shuffled input and timestamp ties');

  // Stability/determinism: identical keys keep input order; re-sorting a
  // sorted list is a fixed point (no random/unstable ordering).
  const dupA = { label: 'first', approval_status: 'Submitted', documents_complete: true, created_at: '2026-01-01T00:00:00Z' };
  const dupB = { label: 'second', approval_status: 'Submitted', documents_complete: true, created_at: '2026-01-01T00:00:00Z' };
  assert.deepStrictEqual(sortByAipPriority([dupA, dupB]).map((p) => p.label), ['first', 'second']);
  assert.deepStrictEqual(sortByAipPriority([dupB, dupA]).map((p) => p.label), ['second', 'first']);
  assert.deepStrictEqual(
    sortByAipPriority(sortByAipPriority(original)).map((p) => p.id),
    sortByAipPriority(original).map((p) => p.id)
  );
  pass('Stable and deterministic: equal keys keep input order, re-sorting is a fixed point');

  // Missing created_at sorts after dated records within the same group.
  const noTime = { id: 31, approval_status: 'Submitted', documents_complete: true };
  const withTime = { id: 30, approval_status: 'Submitted', documents_complete: true, created_at: '2026-01-01T00:00:00Z' };
  assert.deepStrictEqual(sortByAipPriority([noTime, withTime]).map((p) => p.id), [30, 31]);
  pass('Records with a creation time sort before records without one in the same group');

  // Empty / non-array inputs pass through untouched.
  assert.deepStrictEqual(sortByAipPriority([]), []);
  assert.strictEqual(sortByAipPriority(null), null);
  pass('Empty and non-array inputs are returned unchanged');

  return results;
}

async function runIntegrationChecks() {
  const results = [];
  const pass = (name) => results.push({ name, status: 'PASS' });

  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = crypto.randomBytes(48).toString('hex');
  process.env.CREATOR_BOOTSTRAP_SECRET = 'Bootstrap-Secret-Test-Value-2026!';
  process.env.BACKUP_ENCRYPTION_KEY = crypto.randomBytes(32).toString('hex');
  process.env.SMTP_USER = 'test-sender@gmail.com';
  process.env.SMTP_PASS = 'test-app-password';
  process.env.FRONTEND_URL = 'http://localhost:5173';
  process.env.PORT = '0';

  const { newDb } = require('pg-mem');
  const nodemailer = require('nodemailer');
  nodemailer.createTransport = () => ({ sendMail: async () => ({ messageId: 'mock-aip-priority@test.local' }) });

  const mem = newDb({ autoCreateForeignKeyIndices: true });
  mem.public.registerFunction({ name: 'pg_try_advisory_lock', args: ['int4'], returns: 'bool', implementation: () => true });
  mem.public.registerFunction({ name: 'pg_advisory_unlock', args: ['int4'], returns: 'bool', implementation: () => true });
  mem.public.registerFunction({
    name: 'trim', args: ['text'], returns: 'text',
    implementation: (s) => (s == null ? null : String(s).trim())
  });
  mem.public.registerFunction({
    name: 'nullif', args: ['text', 'text'], returns: 'text', allowNullArguments: true,
    implementation: (a, b) => (a === b ? null : a)
  });

  const { Pool: MemPool } = mem.adapters.createPg();
  const { setTestPool, initDatabase, db } = require('../src/db/database');
  setTestPool(new MemPool());
  await initDatabase();

  const { app } = require('../src/app');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function reqJson(method, urlPath, { token, body } = {}) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  }

  try {
    // One creator (also proves Creator-row redaction does not disturb order).
    const bootstrap = await reqJson('POST', '/api/auth/creator/bootstrap', {
      body: {
        bootstrap_secret: process.env.CREATOR_BOOTSTRAP_SECRET,
        full_name: 'Priority Test Creator',
        username: 'priority_creator',
        email: 'priority-creator@pagawan.test',
        password: 'CreatorPass123!',
        confirm_password: 'CreatorPass123!'
      }
    });
    assert.strictEqual(bootstrap.status, 201, `creator bootstrap failed: ${JSON.stringify(bootstrap.data)}`);
    const creatorId = bootstrap.data.user.id;

    const jwt = require('jsonwebtoken');
    const { getJwtSecret } = require('../src/config/security');
    const treasurerId = (
      await db.run(
        `INSERT INTO users (username, password, full_name, role, status, email)
         VALUES ('priority_treasurer', 'unused-hash', 'Priority Treasurer', 'barangay_treasurer', 'active', 'priority-treasurer@pagawan.test')
         RETURNING id`
      )
    ).id;
    const residentId = (
      await db.run(
        `INSERT INTO users (username, password, full_name, role, status, email)
         VALUES ('priority_resident', 'unused-hash', 'Priority Resident', 'resident', 'active', 'priority-resident@pagawan.test')
         RETURNING id`
      )
    ).id;
    const sign = (id) => jwt.sign({ id }, getJwtSecret(), { expiresIn: '8h' });
    const creatorToken = sign(creatorId);
    const treasurerToken = sign(treasurerId);
    const residentToken = sign(residentId);

    const YEAR = 2099;
    const completeList = JSON.stringify([
      { label: 'Project Proposal', checked: false },
      { label: 'Program of Works / Cost Estimate', checked: false }
    ]);
    const titlesOf = (rows) => rows.map((p) => p.title);

    const state = await runFixtureChecks({
      results, pass, db, reqJson, creatorToken, treasurerToken, residentToken,
      treasurerId, YEAR, completeList, titlesOf
    });
    return await runFixtureChecksPart2({ ...state, titlesOf });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runFixtureChecks(ctx) {
  const { results, pass, db, reqJson, creatorToken, treasurerToken, residentToken, treasurerId, YEAR, completeList, titlesOf } = ctx;

  // The 5 requirements-example AIPs, created oldest first via direct
  // inserts with explicit distinct amounts/timestamps (test fixture only;
  // this DB is in-memory pg-mem, so no production data is touched).
  async function insertProject(n, approvalStatus, complete) {
    const row = await db.get(
      `INSERT INTO budget_items (
         title, department, category, allocated_amount, original_allocated_amount, used_amount,
         status, approval_status, funding_source, aip_year, description, required_documents,
         created_by, created_at, updated_at
       ) VALUES ($1, 'Infrastructure', 'Capital Outlay', $2, $2, 0, $3, $4, 'General Fund', $5, $6, $7, $8,
                 $9::timestamptz, $9::timestamptz)
       RETURNING id`,
      [
        `AIP ${n}`,
        1000 * n,
        complete ? 'planned' : 'pending_documents',
        approvalStatus,
        YEAR,
        `Priority fixture AIP ${n}`,
        completeList,
        treasurerId,
        `2026-01-0${n}T08:00:00Z`
      ]
    );
    return row.id;
  }

  async function insertProjectDoc(budgetItemId, requirementLabel) {
    await db.run(
      `INSERT INTO documents (title, type, file_path, budget_item_id, requirement_label, uploaded_by)
       VALUES ($1, 'AIP', $2, $3, $4, $5)`,
      [`AIP doc ${requirementLabel}`, `fixtures/aip-priority/${budgetItemId}/${requirementLabel}.pdf`, budgetItemId, requirementLabel, treasurerId]
    );
  }

  const id1 = await insertProject(1, 'Submitted', true);
  const id2 = await insertProject(2, 'Submitted', true);
  const id3 = await insertProject(3, 'Submitted', false);
  const id4 = await insertProject(4, 'Submitted', true);
  const id5 = await insertProject(5, 'Approved', true);
  // Extra: approved but incomplete must also land in the last group.
  const id6 = await insertProject(6, 'Approved', false);

  for (const id of [id1, id2, id4, id5]) {
    await insertProjectDoc(id, 'Project Proposal');
    await insertProjectDoc(id, 'Program of Works / Cost Estimate');
  }
  await insertProjectDoc(id3, 'Project Proposal'); // partial: still incomplete
  // id6 deliberately has no documents: approved + incomplete.

  const snapshot = async () => (await db.all(
    `SELECT id, approval_status, allocated_amount, used_amount, created_at, updated_at, aip_year
     FROM budget_items WHERE aip_year = $1 ORDER BY id ASC`,
    [YEAR]
  )).map((r) => ({ ...r, created_at: new Date(r.created_at).toISOString(), updated_at: new Date(r.updated_at).toISOString() }));
  const before = await snapshot();

  const list = await reqJson('GET', `/api/budget?year=${YEAR}`, { token: treasurerToken });
{}
  assert.strictEqual(list.status, 200, `budget list failed: ${JSON.stringify(list.data)}`);
  assert.deepStrictEqual(
    titlesOf(list.data),
    ['AIP 5', 'AIP 1', 'AIP 2', 'AIP 4', 'AIP 3', 'AIP 6'],
    `expected [AIP 5, AIP 1, AIP 2, AIP 4, AIP 3, AIP 6], got ${JSON.stringify(titlesOf(list.data))}`
  );
  pass('GET /budget: approved+complete first, pending+complete in original order, incomplete last');

  return { results, pass, db, reqJson, creatorToken, treasurerToken, residentToken, treasurerId, YEAR, snapshot, before, id3, list };
}
async function runFixtureChecksPart2(state) {
  const { results, pass, db, reqJson, creatorToken, treasurerToken, residentToken, YEAR, snapshot, before, id3, list, titlesOf } = state;

  async function insertProjectDoc(budgetItemId, requirementLabel) {
    const treasurerId = state.treasurerId;
    await db.run(
      `INSERT INTO documents (title, type, file_path, budget_item_id, requirement_label, uploaded_by)
       VALUES ($1, 'AIP', $2, $3, $4, $5)`,
      [`AIP doc ${requirementLabel}`, `fixtures/aip-priority/${budgetItemId}/${requirementLabel}.pdf`, budgetItemId, requirementLabel, treasurerId]
    );
  }

  // Completeness flags come from the existing checker; AIP year association kept.
  const byTitle = Object.fromEntries(list.data.map((p) => [p.title, p.documents_complete]));
  assert.strictEqual(byTitle['AIP 5'], true);
  assert.strictEqual(byTitle['AIP 1'], true);
  assert.strictEqual(byTitle['AIP 3'], false);
  assert.strictEqual(byTitle['AIP 6'], false);
  assert(list.data.every((p) => Number(p.aip_year) === YEAR), 'every row must keep its AIP year');
  pass('documents_complete flags and aip_year association are preserved per record');

  // Budget Management eligibility: approved_only unchanged, same arrangement.
  const eligible = await reqJson('GET', `/api/budget?year=${YEAR}&approved_only=true`, { token: treasurerToken });
  assert.strictEqual(eligible.status, 200);
  assert(eligible.data.every((p) => p.approval_status === 'Approved' && p.status !== 'cancelled'));
  assert.deepStrictEqual(titlesOf(eligible.data), ['AIP 5', 'AIP 6']);
  pass('Budget Management (approved_only) shows only existing-eligible projects, priority-ordered, no duplicates');

  // Residents still see only Approved, non-cancelled projects.
  const residentList = await reqJson('GET', `/api/budget?year=${YEAR}`, { token: residentToken });
  assert.strictEqual(residentList.status, 200);
  assert(residentList.data.length > 0);
  assert(residentList.data.every((p) => p.approval_status === 'Approved' && p.status !== 'cancelled'));
  assert.deepStrictEqual(titlesOf(residentList.data), ['AIP 5', 'AIP 6']);
  pass('Resident visibility unchanged (Approved, non-cancelled only) and priority-ordered');

  // Creator-row redaction must not disturb ordering or sort keys.
  const creatorList = await reqJson('GET', `/api/budget?year=${YEAR}`, { token: creatorToken });
  assert.strictEqual(creatorList.status, 200);
  assert.deepStrictEqual(creatorList.data.map((p) => p.id), list.data.map((p) => p.id));
  pass('Ordering is identical for the Creator viewer (redaction-safe)');

  // Sorting must not modify any stored record.
  const after = await snapshot();
  assert.deepStrictEqual(after, before, 'stored AIP records must be identical after list reads');
  assert.strictEqual(after.length, 6, 'no budget records may be created by listing');
  pass('No AIP record, status, amount, or date was modified by sorting/listing');

  // Document completion effect: completing AIP 3 moves it into the
  // not-yet-approved + complete group at its original (oldest) position:
  // 1, 2, 3, 4. AIP 6 (approved + incomplete) stays last.
  await insertProjectDoc(id3, 'Program of Works / Cost Estimate');
  const afterUpload = await reqJson('GET', `/api/budget?year=${YEAR}`, { token: treasurerToken });
  assert.strictEqual(afterUpload.status, 200);
  assert.deepStrictEqual(
    titlesOf(afterUpload.data),
    ['AIP 5', 'AIP 1', 'AIP 2', 'AIP 3', 'AIP 4', 'AIP 6'],
    `expected [AIP 5, AIP 1, AIP 2, AIP 3, AIP 4, AIP 6], got ${JSON.stringify(titlesOf(afterUpload.data))}`
  );
  pass('After document completion, AIP 3 rejoins the pending+complete group in original order');

  return results;
}

async function main() {
  const all = runUnitChecks();
  if (String(process.env.AIP_PRIORITY_SKIP_INTEGRATION || '') !== '1') {
    all.push(...await runIntegrationChecks());
  } else {
    console.log('[SKIP] Integration checks disabled via AIP_PRIORITY_SKIP_INTEGRATION=1');
  }
  console.log('\n=== AIP PRIORITY ARRANGEMENT VERIFICATION SUMMARY ===');
  for (const r of all) console.log(`[${r.status}] ${r.name}`);
  console.log(`Total Passed: ${all.length}/${all.length}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n[FAIL]', err);
    if (err && err.stack) console.error(err.stack);
    process.exit(1);
  });

