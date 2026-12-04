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

function memoryLedger() {
  const rows = new Map();
  let lease = null;
  return {
    rows,
    async ensureSchema() {},
    async claim(id, thread) {
      const r = rows.get(id);
      if (!r) { rows.set(id, { status: 'claimed', attempts: 1, thread }); return true; }
      if (r.status === 'retry' && r.attempts < L.MAX_ATTEMPTS) { r.status = 'claimed'; r.attempts += 1; return true; }
      return false;
    },
    async mark(id, status) { rows.get(id).status = status; },
    async acquireLease(holder) {
      if (lease) return null;
      lease = holder;
      return async () => { if (lease === holder) lease = null; };
    },
  };
}

// A fake Gmail mailbox: messages with label ids; drafts created by the job are added as DRAFT messages.
function fakeGmail(initial) {
  const msgs = new Map(initial.map((m) => [m.id, { ...m }]));
  const drafts = [];
  let seq = 0;
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname).split('/messages').length > 1 ? u.pathname : u.pathname;
    const json = (o) => ({ ok: true, json: async () => o, text: async () => JSON.stringify(o) });
    if (/\/labels$/.test(path) && (!opts.method || opts.method === 'GET')) return json({ labels: T.CATEGORIES.map((c, i) => ({ name: T.labelFor(c), id: `L${i}` })) });
    if (/\/drafts$/.test(path)) {
      const id = `draft-${++seq}`;
      drafts.push(id);
      msgs.set(id, { id, threadId: 't', labelIds: ['DRAFT'], from: 'sales@abiozen.com', subject: 'Re: x', body: 'Thank you' });
      return json({ id });
    }
    const mod = path.match(/\/messages\/([^/]+)\/modify$/);
    if (mod) { const m = msgs.get(mod[1]); m.labelIds = [...(m.labelIds || []), ...JSON.parse(opts.body).addLabelIds]; return json({}); }
    const one = path.match(/\/messages\/([^/?]+)$/);
    if (one) {
      const m = msgs.get(one[1]);
      return json({ id: m.id, threadId: m.threadId, labelIds: m.labelIds || [], payload: { headers: [{ name: 'From', value: m.from }, { name: 'Subject', value: m.subject }], mimeType: 'text/plain', body: { data: Buffer.from(m.body).toString('base64url') } } });
    }
    if (/\/messages$/.test(path)) {
      // Like Gmail: newest first. -in:drafts in the query excludes drafts; without it they are listed.
      const q = u.searchParams.get('q') || '';
      const all = [...msgs.values()].reverse().filter((m) => !(q.includes('-in:drafts') && (m.labelIds || []).includes('DRAFT')));
      return json({ messages: all.slice(0, Number(u.searchParams.get('maxResults') || 25)).map((m) => ({ id: m.id })) });
    }
    throw new Error('unexpected ' + path);
  };
  return { fetchImpl, drafts, msgs };
}

const model = async (spec) => (spec.workflow === 'classify'
  ? { text: '{"category":"inquiry","why":"asks about a product"}', json: { category: 'inquiry', why: 'asks' } }
  : { text: 'Thank you for your inquiry.\n\nBest regards,\n\nNaren B\nAbiozen LLC' });
const tokenFn = async () => ({ access_token: 'test-token' });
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
    await L.ensureSchema({ query });
    await pool.query("DELETE FROM job_leases WHERE name = 'inquiry-triage'");   // a failed earlier run may have left one
    const id = `test-${Date.now()}`;
    const wins = await Promise.all(Array.from({ length: 10 }, () => L.claim(id, 't', { query })));
    assert.equal(wins.filter(Boolean).length, 1);
    await L.mark(id, 'retry', {}, { query });
    assert.equal(await L.claim(id, 't', { query }), true, 'a retry may be re-claimed');
    await L.mark(id, 'drafted', {}, { query });
    assert.equal(await L.claim(id, 't', { query }), false, 'a drafted message is never re-claimed');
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
