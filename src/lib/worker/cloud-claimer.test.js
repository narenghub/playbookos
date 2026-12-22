'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const CLOUD = require('./cloud-claimer');
const { claimableTypesFor } = require('./task-types');

// WHY THIS FILE EXISTS
//
// Cloud-eligible work — every report.*, analysis.procurement, retrieve.business_data — needs
// nothing from the office iMac: the server gathers the facts and the handler is a pure formatter,
// which is why production timings for those runs are 0–6 ms. Until the cloud claimer existed that
// work still queued for one machine in one office and waited whenever it was restricted, asleep or
// mid-redeploy. On 2026-12-21 that cost a full day.

// ── LEAST PRIVILEGE IS STRUCTURAL ──────────────────────────────────────────

test('an identity with no execution capabilities cannot claim hardware or GUI work', () => {
  // The guarantee is enforced by the claim query via claimableTypesFor, not by anyone remembering
  // to check. If this ever passes for desktop.capture_once, Railway can take work that needs a
  // physical machine and will fail it every time.
  const claimable = claimableTypesFor([]);
  assert.ok(!claimable.includes('desktop.capture_once'), 'hardware work must stay with the iMac');
  assert.ok(!claimable.includes('synthetic.crash_test'), 'GUI work must stay with the iMac');
});

test('and it CAN claim the cloud-eligible types, or the claimer is pointless', () => {
  const claimable = claimableTypesFor([]);
  for (const t of ['analysis.procurement', 'report.operational_status', 'report.daily_operations',
    'report.employee_task_status', 'retrieve.business_data']) {
    assert.ok(claimable.includes(t), `${t} must be claimable in the cloud`);
  }
});

// ── NOT PROVISIONED IS A STATE, NOT A CRASH ────────────────────────────────

test('with no identity provisioned it reports that, and claims nothing', async () => {
  const out = await CLOUD.runCloudClaimCycle({}, {
    query: async () => ({ rows: [] }),
  });
  assert.equal(out.ok, true);
  assert.equal(out.provisioned, false);
  assert.equal(out.claimed, 0);
  assert.match(out.detail, /provision/);
});

// ── THE LOOP ───────────────────────────────────────────────────────────────

function harness({ tasks = [], submitThrows = false, executor = null } = {}) {
  const submitted = [];
  const queue = [...tasks];
  const deps = {
    query: async (sql) => {
      // listWorkers → one live cloud identity
      if (/FROM .*worker_identit/i.test(sql) || /worker_identities/i.test(sql)) {
        return { rows: [{ id: 'wkr_cloud', label: CLOUD.CLOUD_WORKER_LABEL,
          revoked_at: null, created_at: '2026-12-22', capabilities: [] }] };
      }
      return { rows: [] };
    },
    leases: {
      claimTask: async () => (queue.length
        ? { ok: true, ...queue.shift() }
        : { ok: false, code: 'no_task' }),
      submitResult: async (r) => {
        if (submitThrows) throw new Error('report failed');
        submitted.push(r); return { ok: true };
      },
    },
    executor: executor || { execute: async ({ taskType }) => ({
      verdict: 'SUCCEEDED', output: { did: taskType }, ms: 3 }) },
  };
  return { deps, submitted };
}

test('a claimed task is executed and its result reported', async () => {
  const h = harness({ tasks: [
    { taskId: 'wtask_1', runId: 'run_1', taskType: 'report.daily_operations', payload: { a: 1 } },
  ] });
  const out = await CLOUD.runCloudClaimCycle({}, h.deps);
  assert.equal(out.claimed, 1);
  assert.equal(out.succeeded, 1);
  assert.equal(h.submitted.length, 1);
  assert.equal(h.submitted[0].status, 'SUCCEEDED');
  assert.equal(h.submitted[0].runId, 'run_1');
  assert.equal(h.submitted[0].workerId, 'wkr_cloud');
});

test('an empty queue ends the pass without error', async () => {
  const h = harness({ tasks: [] });
  const out = await CLOUD.runCloudClaimCycle({}, h.deps);
  assert.equal(out.claimed, 0);
  assert.equal(out.provisioned, true);
});

test('it stops at the ceiling rather than draining an endless queue', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({
    taskId: `wtask_${i}`, runId: `run_${i}`, taskType: 'report.daily_operations', payload: {} }));
  const h = harness({ tasks: many });
  const out = await CLOUD.runCloudClaimCycle({ max: 3 }, h.deps);
  assert.equal(out.claimed, 3, 'the ceiling must bound one pass');
});

// ── FAILURE IS REPORTED IN THE SAME SHAPE THE IMAC USES ────────────────────

test('a failing handler is reported FAILED with a structured failure envelope', async () => {
  const h = harness({
    tasks: [{ taskId: 'w1', runId: 'r1', taskType: 'report.daily_operations', payload: {} }],
    executor: { execute: async () => ({ verdict: 'FAILED', code: 'handler_threw',
      error: 'payload.facts must be an array', ms: 2 }) },
  });
  const out = await CLOUD.runCloudClaimCycle({}, h.deps);
  assert.equal(out.claimed, 1, 'it was leased');
  assert.equal(out.succeeded, 0, 'a failure is not a completion');
  assert.equal(out.failed, 1);
  assert.equal(h.submitted[0].status, 'FAILED');
  // Mirrors worker-client/client.js exactly, so a cloud outcome and an iMac outcome are the same
  // shape in the record and no later query has to ask which machine ran it.
  assert.equal(h.submitted[0].output.failure.code, 'handler_threw');
  assert.match(h.submitted[0].output.failure.error, /must be an array/);
});

test('an executor that THROWS still settles the lease', async () => {
  // An unsettled lease is indistinguishable from a dead worker, and the reaper would wait out the
  // whole ceiling before anyone learned anything.
  const h = harness({
    tasks: [{ taskId: 'w1', runId: 'r1', taskType: 'report.daily_operations', payload: {} }],
    executor: { execute: async () => { throw new Error('boom'); } },
  });
  const out = await CLOUD.runCloudClaimCycle({}, h.deps);
  assert.equal(h.submitted.length, 1, 'the lease must be settled, not abandoned');
  assert.equal(h.submitted[0].status, 'FAILED');
  assert.equal(h.submitted[0].output.failure.code, 'executor_threw');
  assert.equal(out.ok, true, 'and the cycle must not throw');
});

test('a stop is reported rather than swallowed, and ends the pass', async () => {
  const deps = {
    query: async () => ({ rows: [{ id: 'wkr_cloud', label: CLOUD.CLOUD_WORKER_LABEL,
      revoked_at: null, created_at: '2026-12-22' }] }),
    leases: {
      claimTask: async () => ({ ok: false, code: 'stopped',
        detail: 'worker execution is stopped at scope company=abiozen' }),
      submitResult: async () => ({ ok: true }),
    },
    executor: { execute: async () => ({ verdict: 'SUCCEEDED', output: {}, ms: 1 }) },
  };
  const out = await CLOUD.runCloudClaimCycle({}, deps);
  assert.equal(out.claimed, 0);
  const note = out.results.find((r) => r.at === 'not_claimed');
  assert.ok(note, 'a stop must appear in the results');
  assert.equal(note.code, 'stopped');
});

test('a report that throws does not lose the error silently', async () => {
  const h = harness({
    tasks: [{ taskId: 'w1', runId: 'r1', taskType: 'report.daily_operations', payload: {} }],
    submitThrows: true,
  });
  const out = await CLOUD.runCloudClaimCycle({}, h.deps);
  assert.ok(out.results.some((r) => r.at === 'report_threw'));
  assert.equal(out.ok, true);
});
