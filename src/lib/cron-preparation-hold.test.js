'use strict';
// The founder's hold is on SENDING (23 Dec 2026). Judged with the real matchStop, never a stub of it.
const test = require('node:test');
const assert = require('node:assert/strict');
const { withAlerts, PREPARATION_CRONS, READ_ONLY_CRONS } = require('./cron-alerts');
const { matchStop } = require('./autonomy');

const HOLD = { scope_type: 'company', scope_key: 'abiozen', reason: 'external communication on hold' };
const EMAIL = { scope_type: 'capability', scope_key: 'email.send', reason: 'contained' };
const WA = { scope_type: 'capability', scope_key: 'whatsapp.send', reason: 'contained' };

async function runs(name, stops, { unknown = false } = {}) {
  let ran = 0;
  await withAlerts(name, async () => { ran += 1; }, {
    heartbeats: { beat: async () => {} },
    health: { recordStart: async () => {}, recordStopped: async () => {}, recordSuccess: async () => {}, recordFailure: async () => {} },
    autonomy: { recordRefusal: () => {},
      checkStopped: async (s, o) => (unknown ? { scope_type: 'global', scope_key: '', reason: 'x' } : matchStop(stops, s, o.consequential)) },
  })();
  return ran === 1;
}

test('the audited preparation jobs, by name', () => {
  assert.deepEqual([...PREPARATION_CRONS].sort(), ['commercial-discovery-daily', 'daily-2cst-research-intel',
    'hourly-17-sales-replies', 'hourly-45-inquiry-poll', 'inquiry-triage-15m', 'procurement-preparation-hourly']);
  for (const n of PREPARATION_CRONS) assert.ok(!READ_ONLY_CRONS.has(n));
});

test('under the hold, with sending stopped, preparation runs and senders do not', async () => {
  for (const n of PREPARATION_CRONS) assert.equal(await runs(n, [HOLD, EMAIL, WA]), true, n);
  for (const n of ['weekly-tue-9cst-procurement-rfqs', 'daily-9cst-inquiry-agent', 'weekday-910cst-outreach-agent',
    'hourly-05-cphi-followup', 'weekly-wed-10cst-reorder-agent', 'weekly-mon-930cst-email-engine']) {
    assert.equal(await runs(n, [HOLD, EMAIL, WA]), false, n);
  }
});

test('if either sending stop is missing, the hold stops preparation too', async () => {
  for (const n of PREPARATION_CRONS) {
    assert.equal(await runs(n, [HOLD]), false);
    assert.equal(await runs(n, [HOLD, EMAIL]), false);
    assert.equal(await runs(n, [HOLD, WA]), false);
  }
});

test('a stop on the agent, on everything, or an unreadable kill state still ends it', async () => {
  const agent = { scope_type: 'agent', scope_key: 'inquiry-agent', reason: 'stop this agent' };
  assert.equal(await runs('inquiry-triage-15m', [HOLD, EMAIL, WA, agent]), false);
  assert.equal(await runs('hourly-45-inquiry-poll', [HOLD, EMAIL, WA, agent]), false);
  assert.equal(await runs('hourly-17-sales-replies', [HOLD, EMAIL, WA, agent]), true, 'another agent keeps working');
  assert.equal(await runs('procurement-preparation-hourly', [HOLD, EMAIL, WA, { scope_type: 'agent', scope_key: 'procurement-agent', reason: 'x' }]), false);
  for (const n of PREPARATION_CRONS) {
    assert.equal(await runs(n, [{ scope_type: 'global', scope_key: '', reason: 'halt' }, HOLD, EMAIL, WA]), false, n);
    assert.equal(await runs(n, [], { unknown: true }), false, n);
  }
});

test('with no stops at all it simply runs', async () => {
  assert.equal(await runs('hourly-45-inquiry-poll', []), true);
});
