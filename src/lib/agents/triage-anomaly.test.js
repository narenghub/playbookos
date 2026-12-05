'use strict';
// node --test src/lib/agents/triage-anomaly.test.js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const A = require('./triage-anomaly');
const T = require('./inquiry-triage');
const { memoryLedger, fakeGmail, model, tokenFn } = require('./triage-test-helpers');

const LIM = { perRun: 5, perHour: 12 };

test('the 4 Dec signature (24 drafts in a run) trips', () => {
  const d = A.evaluate({ drafted: 24, own: 0, draftedLastHour: 96 }, LIM);
  assert.equal(d.trip, true);
  assert.equal(d.reasons.length, 2);
});

test('a normal run does not trip', () => {
  assert.equal(A.evaluate({ drafted: 1, own: 0, draftedLastHour: 3 }, LIM).trip, false);
});

test('self-output seen by a run trips even with zero drafts', () => {
  assert.equal(A.evaluate({ drafted: 0, own: 2, draftedLastHour: 0 }, LIM).trip, true);
});

test('slow accumulation across runs trips on the hourly count', () => {
  assert.equal(A.evaluate({ drafted: 4, own: 0, draftedLastHour: 13 }, LIM).trip, true);
});

test('an unreadable hourly count fails closed', () => {
  assert.equal(A.evaluate({ drafted: 0, own: 0, draftedLastHour: null }, LIM).trip, true);
});

function deps(hourly) {
  const calls = { stop: [], alert: [] };
  return {
    calls,
    deps: {
      limits: LIM,
      query: async () => (hourly === 'throw' ? Promise.reject(new Error('db down')) : { rows: [{ n: hourly }] }),
      autonomy: { stop: async (a) => { calls.stop.push(a); return { ok: true }; } },
      alert: async (name, err) => { calls.alert.push({ name, msg: err.message }); },
    },
  };
}

test('a trip sets a durable workflow stop AND alerts', async () => {
  const { calls, deps: d } = deps(40);
  const r = await A.guard({ drafted: 24, own: 0 }, d);
  assert.equal(r.tripped, true);
  assert.equal(r.stopped, true);
  assert.equal(calls.stop.length, 1);
  assert.equal(calls.stop[0].scope_type, 'workflow');
  assert.equal(calls.stop[0].scope_key, 'inquiry-triage-15m');
  assert.equal(calls.alert.length, 1);
});

test('no trip: no stop, no alert', async () => {
  const { calls, deps: d } = deps(1);
  assert.equal((await A.guard({ drafted: 1, own: 0 }, d)).tripped, false);
  assert.equal(calls.stop.length + calls.alert.length, 0);
});

test('database down: the guard trips (fail closed) and never throws', async () => {
  const { calls, deps: d } = deps('throw');
  const r = await A.guard({ drafted: 0, own: 0 }, d);
  assert.equal(r.tripped, true);
  assert.equal(calls.stop.length, 1);
});

test('the workflow stop is the one withAlerts checks for this cron', () => {
  const { scopesForCron } = require('../autonomy');
  assert.equal(scopesForCron('inquiry-triage-15m').workflow, A.WORKFLOW);
});

test('PER-RUN LIMIT: 20 real inquiries produce at most maxDrafts drafts; the rest wait', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, threadId: `t${i}`, from: `b${i}@example.com`, subject: `Q ${i}`, body: 'Do you supply compound X?' }));
  const g = fakeGmail(many);
  const ledger = memoryLedger();
  const r = await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn, maxDrafts: 5 });
  assert.equal(r.drafted, 5);
  assert.equal(g.drafts.length, 5);
  assert.equal(r.draft_limit_reached, true);
  assert.equal([...ledger.rows.values()].length, 5, 'messages past the limit were not claimed');
  const r2 = await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger, tokenFn, maxDrafts: 5 });
  assert.equal(r2.drafted, 5, 'the next run continues with the waiting messages');
});

test('the default per-run limit is in force when the caller passes none', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, threadId: `u${i}`, from: `c${i}@example.com`, subject: `R ${i}`, body: 'Price for 1 kg?' }));
  const g = fakeGmail(many);
  const r = await T.run({ fetchImpl: g.fetchImpl, claude: model, ledger: memoryLedger(), tokenFn });
  assert.equal(r.drafted, A.limits().perRun);
});
