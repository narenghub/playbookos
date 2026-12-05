'use strict';
// Lease fencing (C8) and crash reconciliation (C9) for inquiry triage.
//   node --test src/lib/agents/triage-fencing.test.js
//   TRIAGE_TEST_DATABASE_URL=postgres://… adds the real-Postgres fencing and reconciliation tests.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const T = require('./inquiry-triage');
const L = require('./triage-ledger');
const { memoryLedger, fakeGmail, model, tokenFn } = require('./triage-test-helpers');

const inbound = [{ id: 'm1', threadId: 't1', from: 'buyer@example.com', subject: 'Price for 5 kg', body: 'Can you quote 5 kg?' }];

// ── crash immediately AFTER a successful external action ──────────────────────
test('CRASH AFTER DRAFT: no second draft; the next run reconciles the claim to drafted', async () => {
  const g = fakeGmail(inbound);
  const ledger = memoryLedger();
  g.hooks.crashAfterDraft = true;                       // Gmail creates the draft, the response is lost
  await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  assert.equal(g.drafts.length, 1);
  assert.equal(ledger.rows.get('m1').status, 'labelled', 'the run could not record the draft');

  ledger.ageClaims();                                    // the crashed run's lease has long expired
  for (let i = 0; i < 4; i++) await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  assert.equal(g.drafts.length, 1, 'never drafted twice');
  assert.equal(ledger.rows.get('m1').status, 'drafted');
  assert.equal(ledger.rows.get('m1').reconciled, true);
  assert.equal(ledger.rows.get('m1').draftId, g.drafts[0]);
});

test('CRASH BEFORE DRAFT: reconciled to retry, then the real inquiry is drafted exactly once', async () => {
  const g = fakeGmail(inbound);
  const ledger = memoryLedger();
  const failingDraft = async (spec) => { if (spec.workflow === 'draft') throw new Error('process killed'); return model(spec); };
  await T.run({ fetchImpl: g.fetchImpl, claude: failingDraft, ledger, tokenFn });
  assert.equal(g.drafts.length, 0);
  assert.equal(ledger.rows.get('m1').status, 'labelled');
  ledger.ageClaims();
  // Next run: reconciles (Gmail shows no draft) -> retry, then re-claims the labelled message and drafts it.
  for (let i = 0; i < 4; i++) await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  assert.equal(g.drafts.length, 1, 'drafted once — not lost, not duplicated');
  assert.equal(ledger.rows.get('m1').status, 'drafted');
  assert.equal(ledger.rows.get('m1').reconciled, true);
});

test('LEGACY LABELLED: a message labelled before the ledger existed is never re-drafted', async () => {
  const g = fakeGmail([{ ...inbound[0], labelIds: ['L0'] }]);        // carries a triage label, no ledger row
  const ledger = memoryLedger();
  for (let i = 0; i < 3; i++) await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  assert.equal(g.drafts.length, 0);
  assert.equal(ledger.rows.size, 0);
});

test('UNKNOWN: Gmail unreadable during reconciliation leaves the claim untouched (unknown is never "not done")', async () => {
  const g = fakeGmail(inbound);
  const ledger = memoryLedger();
  g.hooks.crashAfterDraft = true;
  await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  ledger.ageClaims();
  g.hooks.threadsDown = true;
  const r = await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  assert.equal(r.reconciled.unknown, 1);
  assert.equal(ledger.rows.get('m1').status, 'labelled');
  assert.equal(g.drafts.length, 1);
});

// ── fencing ──────────────────────────────────────────────────────────────────
test('FENCING: a worker whose lease expired mid-run is refused and stops; the new holder proceeds', async () => {
  const many = [1, 2, 3].map((i) => ({ id: `m${i}`, threadId: `t${i}`, from: `b${i}@example.com`, subject: `Q${i}`, body: 'Quote?' }));
  const g = fakeGmail(many);
  const ledger = memoryLedger();
  let second = null;
  // The model call for the FIRST message stalls past the lease; another runner takes over.
  const stalling = async (spec) => {
    if (spec.workflow === 'draft' && !second) {
      ledger.expireLease();
      second = await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn, holder: 'B' });
    }
    return model(spec);
  };
  const first = await T.run({ fetchImpl: g.fetchImpl, claude: stalling, ledger, tokenFn, holder: 'A' });
  assert.equal(first.fenced_out, true, 'the stale worker stopped');
  assert.equal(second.drafted, 2, 'the live worker handled the other two messages');
  // A's draft for its in-flight message may exist (Gmail accepted it before A learned it was fenced);
  // it was never recorded by A, and reconciliation, not A, settles that claim.
  assert.ok(g.drafts.length <= 3);
  // Gmail lists newest first, so A stalled on m3.
  assert.equal(ledger.rows.get('m3').status, 'labelled', 'the fenced worker recorded nothing after losing the lease');
  assert.equal(ledger.rows.get('m1').status, 'drafted');
  assert.equal(ledger.rows.get('m2').status, 'drafted');
});

test('FENCING: tokens only grow', async () => {
  const ledger = memoryLedger();
  const a = await ledger.acquireLease('A'); ledger.expireLease();
  const b = await ledger.acquireLease('B');
  assert.ok(b.token > a.token);
});

// ── real Postgres: the SQL itself ─────────────────────────────────────────────
const DB = process.env.TRIAGE_TEST_DATABASE_URL;
const pg = { skip: !DB && 'set TRIAGE_TEST_DATABASE_URL' };

async function withDb(fn) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: DB, max: 4 });
  const schema = 'fence_t_' + process.pid + '_' + Math.floor(Math.random() * 1e6);
  const c = await pool.connect();
  await c.query(`CREATE SCHEMA ${schema}`);
  c.release();
  pool.on('connect', (cl) => cl.query(`SET search_path TO ${schema}`));
  const p2 = new Pool({ connectionString: DB, max: 4 });
  p2.on('connect', (cl) => cl.query(`SET search_path TO ${schema}`));
  const deps = { query: (s, v) => p2.query(s, v) };
  try {
    await p2.query(L.DDL);
    await p2.query(L.DDL);                                // idempotent
    return await fn(deps, p2);
  } finally {
    await p2.end();
    const c2 = await pool.connect(); await c2.query(`DROP SCHEMA ${schema} CASCADE`); c2.release();
    await pool.end();
  }
}

test('POSTGRES FENCING: an expired token cannot claim or mark; a null token cannot write at all', pg, async () => {
  await withDb(async (deps, p) => {
    const a = await L.acquireLease('A', {}, deps);
    assert.ok(await L.claim('x1', 't1', deps, a.token));
    await p.query(`UPDATE job_leases SET expires_at = NOW() - INTERVAL '1 second'`);     // A stalls
    const b = await L.acquireLease('B', {}, deps);
    assert.ok(b.token > a.token, 'monotonic');
    await assert.rejects(L.mark('x1', 'drafted', {}, deps, a.token), /fenced out/);
    assert.equal(await L.claim('x2', 't2', deps, a.token), false, 'stale token cannot claim');
    assert.equal(await L.claim('x3', 't3', deps, null), false, 'no token, no write');
    await assert.rejects(L.mark('x1', 'drafted', {}, deps, null), /fenced out/);
    assert.ok(await L.claim('x2', 't2', deps, b.token), 'the live holder can');
    await a();                                                                          // A's late release
    assert.equal((await p.query(`SELECT holder FROM job_leases`)).rows[0].holder, 'B', "a stale release cannot drop B's lease");
  });
});

test('POSTGRES RECONCILE: ambiguous claims settle by what Gmail shows; recent ones are left alone', pg, async () => {
  await withDb(async (deps, p) => {
    const a = await L.acquireLease('A', {}, deps);
    for (const id of ['d1', 'n1', 'fresh']) assert.ok(await L.claim(id, `t-${id}`, deps, a.token));
    await p.query(`UPDATE inquiry_triage_claims SET updated_at = NOW() - INTERVAL '30 minutes' WHERE message_id <> 'fresh'`);
    await p.query(`UPDATE job_leases SET expires_at = NOW() - INTERVAL '1 second'`);
    const b = await L.acquireLease('B', {}, deps);
    const r = await L.reconcileAmbiguous({ token: b.token, findDraftInThread: async (t) => (t === 't-d1' ? 'draft-9' : null) }, deps);
    assert.deepEqual(r, { checked: 2, drafted: 1, retry: 1, unknown: 0 });
    const rows = Object.fromEntries((await p.query(`SELECT message_id, status, draft_id, reconciled_at IS NOT NULL rec FROM inquiry_triage_claims`)).rows.map((x) => [x.message_id, x]));
    assert.equal(rows.d1.status, 'drafted'); assert.equal(rows.d1.draft_id, 'draft-9'); assert.equal(rows.d1.rec, true);
    assert.equal(rows.n1.status, 'retry');
    assert.equal(rows.fresh.status, 'claimed', 'inside the lease window: untouched');
    // a stale token cannot reconcile
    await p.query(`UPDATE inquiry_triage_claims SET status = 'claimed', updated_at = NOW() - INTERVAL '30 minutes' WHERE message_id = 'n1'`);
    await assert.rejects(L.reconcileAmbiguous({ token: a.token, findDraftInThread: async () => null }, deps), /fenced out/);
  });
});
