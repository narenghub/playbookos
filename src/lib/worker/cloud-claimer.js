'use strict';

// RAILWAY EXECUTES CLOUD-ELIGIBLE WORK. THE IMAC EXECUTES WORK THAT NEEDS A MACHINE.
//
// Until now every task went to the office iMac, including the ones that need nothing from it. The
// evidence is in the timings: `analysis.procurement` ran in 3 ms, `report.employee_task_status` in
// 0–2 ms. The iMac was not analysing anything — the SERVER gathered the facts (operational-facts.js
// runs here) and the handler is a pure formatter of facts it was handed. So a desk in an office in
// Buffalo Grove was a single point of failure for work that never touched it, and when that machine
// was restricted, or asleep, or its daemon replaced, Abiozen's commercial work simply waited.
//
// The architecture already knew this. task-types.js: "A worker with NO declared execution
// capabilities can run cloud-eligible work and nothing else." Only `desktop.capture_once` demands
// `exec:hardware` and `synthetic.crash_test` demands `exec:gui`. Everything else is cloud-eligible
// and always was. This file is the missing claimer, not a new execution model.
//
// WHAT IT REUSES — deliberately all of it, because a second implementation of any of these is a
// second thing to keep honest:
//   · the task registry and its capability predicate      (task-types.js)
//   · the claim protocol, leases and atomicity            (leases.claimTask / submitResult)
//   · the kill switch and per-worker authorization        (inside claimTask)
//   · company isolation and the synthetic predicate       (inside claimTask)
//   · the handlers, byte caps and deadlines               (worker-client/executor.execute)
//   · persistent memory and outcome recording             (leases.submitResult)
//
// IT CANNOT DOUBLE-EXECUTE WITH THE IMAC. claimTask is an atomic conditional UPDATE: the first
// claimer to reach a queued row gets the lease and every other claimer sees nothing. Two claimers
// racing is the case that mechanism was written for, and it is the same mechanism two iMacs would
// have used. This file adds no new concurrency surface.
//
// LEAST PRIVILEGE IS STRUCTURAL, NOT POLICY. The cloud identity is enrolled with NO execution
// capabilities, so claimableTypesFor([]) excludes `desktop.capture_once` and
// `synthetic.crash_test` from its claim query. Railway cannot take hardware work even if something
// queues it; that work waits for the iMac, which is the point.

const IDENTITY = require('./identity');
const LEASES = require('./leases');
const EXECUTOR = require('../../worker-client/executor');

const CLOUD_WORKER_LABEL = 'cloud-claimer';

// One claim per pass, several passes. A batch that claims ten tasks and then dies holds ten leases
// until they expire; claiming one, finishing it, and only then asking for another means a crash
// costs one lease. The ceiling exists so a queue that is somehow endless cannot occupy the process.
const DEFAULT_MAX_PER_CYCLE = 5;

/**
 * The provisioned cloud identity, or null.
 *
 * Found by LABEL rather than by a stored id, because an id in an environment variable is a second
 * place to keep the truth and it drifts the first time anyone re-provisions.
 */
async function findCloudWorker(deps = {}) {
  const identity = deps.identity || IDENTITY;
  const workers = await identity.listWorkers({ includeRevoked: false }, deps);
  const mine = (workers || []).filter((w) => w.label === CLOUD_WORKER_LABEL && !w.revoked_at);
  if (!mine.length) return null;
  // Newest wins if a re-provision ever leaves two live. Deterministic beats arbitrary.
  mine.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  return mine[0];
}

/**
 * Create the cloud identity, ONCE, through the ordinary enrollment path.
 *
 * It mints an enrollment token and consumes it in the same call. That is not a shortcut around the
 * two-step flow — the two steps exist because the iMac is a DIFFERENT MACHINE and the secret has to
 * travel to it. Railway is this process; there is nowhere to carry a secret to. The operator is
 * still on the act: the route that calls this is adminOnly, demands a reason, and writes an audit
 * row, which is what "an authorized act with an operator on it" meant.
 *
 * The secret is returned to the caller and deliberately NOT persisted anywhere by this function.
 * An in-process claimer authenticates by being the server, not by presenting a credential.
 */
async function provisionCloudWorker({ actor = null } = {}, deps = {}) {
  const identity = deps.identity || IDENTITY;
  const existing = await findCloudWorker(deps);
  if (existing) return { ok: true, created: false, workerId: existing.id, worker: existing };

  const minted = await identity.createEnrollmentToken({
    label: CLOUD_WORKER_LABEL,
    // NO execution capabilities. This is the least-privilege guarantee, and it is enforced by the
    // claim query rather than by anyone remembering it.
    capabilities: [],
    // Real-company work is the entire purpose. This is the widening the founder authorized, and it
    // goes through the same guard every other widening does — which requires `actor` to name a
    // live, internal admin.
    syntheticOnly: false,
    createdBy: actor,
  }, deps);
  if (!minted || !minted.token) {
    throw new Error('the cloud identity could not be minted');
  }

  const consumed = await identity.consumeEnrollmentToken({ token: minted.token }, deps);
  if (!consumed || !consumed.ok) {
    throw new Error(`the cloud identity could not be enrolled: ${consumed && consumed.code}`);
  }
  return { ok: true, created: true, workerId: consumed.workerId, capabilities: consumed.capabilities };
}

/**
 * Claim, execute and report — the iMac's loop, running here.
 *
 * Never throws. A cloud executor that throws takes the scheduler down with it, and the whole point
 * of this file is that the office stops depending on one machine staying up.
 */
async function runCloudClaimCycle({ max = DEFAULT_MAX_PER_CYCLE } = {}, deps = {}) {
  // Injectable for the same reason every other module here is: the loop's behaviour under a stop,
  // a throwing handler and a failing report is the part worth testing, and none of it should need
  // a database to assert.
  const leases = deps.leases || LEASES;
  const executor = deps.executor || EXECUTOR;
  const worker = await findCloudWorker(deps);
  if (!worker) {
    // NOT an error, and not silent. Until an operator provisions the identity there is nothing to
    // claim WITH, and saying so is the difference between "not set up" and "set up and broken".
    return { ok: true, provisioned: false, claimed: 0, results: [],
      detail: 'no cloud identity is provisioned; POST /office/worker/cloud-claimer/provision' };
  }

  const results = [];
  for (let i = 0; i < max; i += 1) {
    let lease;
    try {
      lease = await leases.claimTask({ workerId: worker.id }, deps);
    } catch (e) {
      results.push({ at: 'claim_threw', error: String(e && e.message).slice(0, 300) });
      break;
    }

    // The kill switch, a stop, or simply an empty queue. All three end the pass; only the first two
    // are worth reporting as a reason.
    if (!lease || !lease.ok) {
      if (lease && lease.code && lease.code !== 'no_task') {
        results.push({ at: 'not_claimed', code: lease.code, detail: lease.detail || null });
      }
      break;
    }

    const started = Date.now();
    let out;
    try {
      out = await executor.execute({
        taskType: lease.taskType,
        payload: lease.payload || {},
        leaseExpiresInMinutes: lease.leaseExpiresInMinutes || null,
      });
    } catch (e) {
      // execute() is written not to throw; if it ever does, the lease must still be settled rather
      // than left to expire, because an unsettled lease is indistinguishable from a dead worker.
      out = { verdict: 'FAILED', code: 'executor_threw', ms: Date.now() - started,
        error: String(e && e.message).slice(0, 300) };
    }

    // REPORTED EXACTLY AS THE IMAC REPORTS. Mirrors worker-client/client.js: the verdict becomes
    // the status, a success carries its output, and a failure carries a bounded, structured
    // `failure` envelope rather than dropping the reason. Two execution environments whose outcome
    // rows differ in shape would make every later query ask which one ran it.
    const status = out.verdict === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED';
    const output = status === 'SUCCEEDED'
      ? out.output
      : { failure: { code: out.code || 'failed', error: String(out.error || '').slice(0, 500) } };

    try {
      await leases.submitResult({
        workerId: worker.id, runId: lease.runId, status, output,
      }, deps);
    } catch (e) {
      results.push({ at: 'report_threw', taskId: lease.taskId,
        error: String(e && e.message).slice(0, 300) });
      break;
    }

    results.push({ at: 'executed', taskId: lease.taskId, taskType: lease.taskType,
      status, code: out.code || null, ms: out.ms });
  }

  return {
    ok: true,
    provisioned: true,
    workerId: worker.id,
    // THREE NUMBERS, NOT ONE. An earlier version counted a failed run as "claimed" and a reader
    // would have taken that for work completed. A task that was leased and failed is not a task
    // that got done, and the distinction is the whole point of reporting outcomes at all.
    claimed: results.filter((r) => r.at === 'executed').length,
    succeeded: results.filter((r) => r.at === 'executed' && r.status === 'SUCCEEDED').length,
    failed: results.filter((r) => r.at === 'executed' && r.status !== 'SUCCEEDED').length,
    results,
  };
}

module.exports = {
  CLOUD_WORKER_LABEL,
  DEFAULT_MAX_PER_CYCLE,
  findCloudWorker,
  provisionCloudWorker,
  runCloudClaimCycle,
};
