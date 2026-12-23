'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { withAlerts, READ_ONLY_CRONS } = require('./cron-alerts');

// WHY THIS FILE EXISTS
//
// withAlerts passed `consequential: true` for all 37 crons. autonomy.matchStop already separates
// read-only reasoning from acting — "thinking is not acting" — but no scheduled job reached that
// branch, so the distinction lived in one file and was contradicted in another.
//
// On 2026-12-21 the effect was measured in production: a company-wide external-communication HOLD
// from 2026-12-13 had also halted SAM.gov harvesting, Grants.gov harvesting, inbound inquiry triage
// and reply sync for eight days. None of those transmit anything. The commercial funnel was empty
// because discovery had been switched off by a hold aimed at outreach.

function harness() {
  const seen = [];
  let ran = 0;
  const deps = {
    heartbeats: { beat: async () => {} },
    autonomy: {
      checkStopped: async (scopes, opts) => {
        seen.push({ scopes, consequential: opts.consequential });
        return null; // not stopped; this file is about WHAT IS ASKED
      },
      recordRefusal: () => {},
    },
    health: { recordStopped: async () => {}, recordSuccess: async () => {}, recordFailure: async () => {} },
  };
  return { seen, deps, body: async () => { ran += 1; }, ranCount: () => ran };
}

// ── THE DEFECT ─────────────────────────────────────────────────────────────

test('a read-only harvest asks the kill switch as READ-ONLY, not as an action', async () => {
  const h = harness();
  await withAlerts('grants-gov-harvest-6h', h.body, h.deps)();
  assert.equal(h.seen.length, 1);
  assert.equal(h.seen[0].consequential, false,
    'a job that transmits nothing must not be stopped by an instruction about acting');
});

test('SAM harvesting likewise', async () => {
  const h = harness();
  await withAlerts('sam-gov-harvest-3h', h.body, h.deps)();
  assert.equal(h.seen[0].consequential, false);
});

// ── THE CONTROL: EVERYTHING ELSE IS STILL AN ACTION ────────────────────────

test('a cron NOT on the list is still consequential', async () => {
  for (const name of ['hourly-17-sales-replies', 'inquiry-triage-15m', 'abiozen-demand-pipeline',
    'hourly-45-inquiry-poll', 'some-job-invented-for-this-test']) {
    const h = harness();
    await withAlerts(name, h.body, h.deps)();
    assert.equal(h.seen[0].consequential, true, `${name} must remain consequential`);
  }
});

test('the read-only set is exactly the audited jobs', () => {
  // Pinned by NAME, not by count. A set that grows unnoticed is the failure this guards against,
  // and a bare count would still pass if someone swapped one for a job that sends email.
  assert.deepEqual([...READ_ONLY_CRONS].sort(),
    ['abiozen-commercial-manager-shift', 'grants-gov-harvest-6h', 'sam-gov-harvest-3h']);
});

test('no job that sends or spends may be on the list', () => {
  // The membership rule, asserted rather than trusted to a comment. These names are the known
  // transmitting and model-spending crons from the production logs of 2026-12-21.
  const mustNotBeReadOnly = [
    'hourly-17-sales-replies', 'hourly-25-cphi-reply-sync', 'hourly-45-inquiry-poll',
    'inquiry-triage-15m', 'abiozen-demand-pipeline', 'governed-rfq-release',
  ];
  for (const n of mustNotBeReadOnly) {
    assert.ok(!READ_ONLY_CRONS.has(n), `${n} transmits or spends and must stay consequential`);
  }
});

// ── THE BODY STILL RUNS, AND A STOP STILL STOPS ────────────────────────────

test('an unstopped read-only cron actually executes its body', async () => {
  const h = harness();
  await withAlerts('grants-gov-harvest-6h', h.body, h.deps)();
  assert.equal(h.ranCount(), 1);
});

test('a capability-scoped stop still halts a read-only cron, so it stays stoppable', async () => {
  // This is the whole safety argument: read-only work is not immune, it is precisely stoppable.
  let ran = 0;
  const deps = {
    heartbeats: { beat: async () => {} },
    autonomy: {
      checkStopped: async () => ({ scope_type: 'capability', scope_key: 'research.harvest',
        reason: 'operator halted harvesting specifically' }),
      recordRefusal: () => {},
    },
    health: { recordStopped: async () => {}, recordSuccess: async () => {}, recordFailure: async () => {} },
  };
  await withAlerts('grants-gov-harvest-6h', async () => { ran += 1; }, deps)();
  assert.equal(ran, 0, 'a capability stop must still prevent the body from running');
});
