// Idempotency and the single-runner lease for inquiry triage (4 Dec 2026 self-loop).
//
//   node --test src/lib/agents/triage-ledger.test.js
//   TRIAGE_TEST_DATABASE_URL=postgres://… node --test src/lib/agents/triage-ledger.test.js   (real Postgres)
//
// The end-to-end tests drive inquiry-triage.run() with a fake Gmail, a fake model and an in-memory
// ledger that implements the SAME rules as the SQL; the Postgres tests then prove the SQL itself,
// including a race of concurrent claims and leases on a warmed pool.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const T = require('./inquiry-triage');
const L = require('./triage-ledger');

const { memoryLedger, fakeGmail, model, tokenFn } = require('./triage-test-helpers');

const inbound = [{ id: 'm1', threadId: 't1', from: 'buyer@example.com', subject: 'Availability of compound X', body: 'Could you tell us whether you can supply compound X in 5 kg?' }];

test('a real inquiry is drafted exactly once across many runs', async () => {
  const g = fakeGmail(inbound);
  const ledger = memoryLedger();
  for (let i = 0; i < 6; i++) await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  assert.equal(g.drafts.length, 1, `expected 1 draft, got ${g.drafts.length}`);
  assert.equal(ledger.rows.get('m1').status, 'drafted');
});

test('the job never triages its own drafts, even if the query lets them through', async () => {
  const g = fakeGmail(inbound);
  const ledger = memoryLedger();
  // An old-style query without -in:drafts: the DRAFT label check alone must hold the line.
  for (let i = 0; i < 4; i++) await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn, query: 'newer_than:2d -in:chats' });
  assert.equal(g.drafts.length, 1);
});

test('even if Gmail loses our label, the ledger prevents a second draft', async () => {
  const g = fakeGmail(inbound);
  const ledger = memoryLedger();
  await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  g.msgs.get('m1').labelIds = [];                          // a human or a failure removed the label
  await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  assert.equal(g.drafts.length, 1);
});

test('a classifier failure is retried a bounded number of times, then left for a human', async () => {
  const g = fakeGmail(inbound);
  const ledger = memoryLedger();
  let calls = 0;
  const failing = async () => { calls++; return { error: 'overloaded' }; };
  for (let i = 0; i < 6; i++) await T.run({ fetchImpl: g.fetchImpl, claude: failing, ledger, tokenFn });
  assert.equal(calls, L.MAX_ATTEMPTS, 'classification attempts are capped');
  assert.equal(g.drafts.length, 0);
});

test('overlapping runs: the second one does nothing while the first holds the lease', async () => {
  const g = fakeGmail(inbound);
  const ledger = memoryLedger();
  let release;
  const gate = new Promise((r) => { release = r; });
  const slowModel = async (spec) => { await gate; return model(spec); };
  const first = T.run({ fetchImpl: g.fetchImpl, claude: slowModel, ledger, tokenFn });
  await new Promise((r) => setTimeout(r, 20));
  const second = await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn });
  release();
  await first;
  assert.match(second.skipped_run, /holds the lease/);
  assert.equal(g.drafts.length, 1);
});

test('if the ledger cannot be reached, nothing is classified or drafted (fail closed)', async () => {
  const g = fakeGmail(inbound);
  const broken = { ...memoryLedger(), ensureSchema: async () => { throw new Error('connection refused'); } };
  let calls = 0;
  const r = await T.run({ fetchImpl: g.fetchImpl, claude: async (s) => { calls++; return model(s); }, ledger: broken, tokenFn });
  assert.equal(r.ok, false);
  assert.equal(calls, 0);
  assert.equal(g.drafts.length, 0);
});

// ── The SQL itself, on a real Postgres ────────────────────────────────────────
const DB = process.env.TRIAGE_TEST_DATABASE_URL;
test('POSTGRES: concurrent claims of one message — exactly one wins; leases are exclusive', { skip: !DB && 'set TRIAGE_TEST_DATABASE_URL' }, async () => {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: DB, max: 10 });
  const query = (t, p) => pool.query(t, p);
  try {
    // Warm the pool so the race is real (see the PLAYNEXA Studio note on cold postgres pools).
    await Promise.all(Array.from({ length: 10 }, () => pool.query('select pg_sleep(0.05)')));
    await pool.query(L.DDL);                                   // idempotent; adds the fencing columns
    await pool.query("DELETE FROM job_leases WHERE name = 'inquiry-triage'");   // a failed earlier run may have left one
    const lease = await L.acquireLease('racer', {}, { query });
    const tok = lease.token;
    const id = `test-${Date.now()}`;
    const wins = await Promise.all(Array.from({ length: 10 }, () => L.claim(id, 't', { query }, tok)));
    assert.equal(wins.filter(Boolean).length, 1);
    await L.mark(id, 'retry', {}, { query }, tok);
    assert.equal(await L.claim(id, 't', { query }, tok), true, 'a retry may be re-claimed');
    await L.mark(id, 'drafted', {}, { query }, tok);
    assert.equal(await L.claim(id, 't', { query }, tok), false, 'a drafted message is never re-claimed');
    await lease();
    const leases = await Promise.all(Array.from({ length: 10 }, (_, i) => L.acquireLease(`h${i}`, {}, { query })));
    const held = leases.filter(Boolean);
    assert.equal(held.length, 1);
    await held[0]();
    assert.ok(await L.acquireLease('after', {}, { query }), 'a released lease can be taken');
  } finally {
    await pool.query("DELETE FROM job_leases WHERE name = 'inquiry-triage'").catch(() => {});
    await pool.query("DELETE FROM inquiry_triage_claims WHERE message_id LIKE 'test-%'").catch(() => {});
    await pool.end();
  }
});
