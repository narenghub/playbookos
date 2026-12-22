// ── THE LOOP: A SCHEDULE STARTS WORK, THE WORKER EXECUTES IT, THE OFFICE REMEMBERS ──
//
//   const report = await runWorkerCycle({ companyId }, deps);
//   const repair = await reconcileMemory({}, deps);
//
// Owner directive 2026-12-16: *"Connect the existing agent scheduler to the governed worker queue so
// agents can independently initiate, execute, remember and continue their assigned work without
// founder intervention."*
//
// Every piece this uses already existed and is unchanged. What was missing was the join:
//
//   office/initiator.js   finds objectives a schedule may start, and starts RUNS. It was never
//                         registered on a cron — not here and not on the branch it came from — so
//                         the office had an initiator that nothing ever called.
//   worker/leases.js      enqueueTask governs what may be queued: the company must exist and be
//                         active, the objective must belong to it, and the pairing is welded by
//                         fk_worker_tasks_objective_company MATCH FULL.
//   worker.routes.js      the result route remembers the outcome, scoped by a context read FROM the
//                         run rather than supplied by a caller.
//
// ── WHY THE ENQUEUE IS NOT IN THE INITIATOR ─────────────────────────────────
//
// It would have been the obvious place, and `initiator-is-read-only.test.js` asserts on the SOURCE
// that the initiator writes nothing except through the run ledger — it may not activate an
// objective, fund one, raise a tier, grant a capability or lift a STOP. Adding a queue write there
// would have broken that test, and the test is right: a scheduler that can also create work is a
// scheduler that can grant itself authority. The initiator decides WHETHER an objective may start;
// this module acts on that decision and nothing else.
//
// ── WHAT GOVERNS AN AUTONOMOUS ENQUEUE, AND WHY THE STOP IS CHECKED HERE ────
//
// The worker API re-checks the kill switch at claim, at every heartbeat and at result acceptance,
// so a task queued during a STOP could not execute anyway. It is still checked BEFORE queueing,
// because queueing work during a halt and having it run the instant the halt lifts is not what a
// kill switch should mean. An unreadable stop table is a REFUSAL, never permission: uncertainty
// about a kill switch resolves towards halting.
//
// Duplicate prevention is structural and is not rebuilt here. The intent key is derived from the
// objective and the BUSINESS day, and `uq_worker_tasks_intent` permits one task per intent — so two
// schedulers, or one firing twice, cannot produce two tasks for the same objective on the same day.
// The database declines the second and enqueueTask reports it. A "have I already queued today?"
// check here would be a second arbiter, correct only while every future writer remembers it.
//
// ── THE TASK TYPE WAS A CONSTANT, AND THE CONSTANT WAS THE DEFECT ───────────
//
// It read: *"the type is a named constant with one value rather than a parameter a caller can
// widen, and widening it is a decision somebody makes deliberately in this file."* The caution was
// sound and the consequence was not. `report.operational_status` is read-only and cloud-eligible,
// but its handler is a pure FORMATTER of facts somebody else measured, and this file sent it
// `{ objectiveId, day }` — no facts, no as_of. It threw on its first guard, every time, for every
// cycle-initiated task ever queued.
//
// That went unseen for as long as it did because no worker was connected to production: the tasks
// expired unclaimed rather than failing, so the queue looked busy and nothing looked broken. On
// 2026-12-19 the office iMac claimed one and failed it twice in four minutes.
//
// So the type is now SELECTED, from this company's own recent outcomes, and the payload is BUILT
// and VALIDATED before anything is queued — `operational-facts.js`, which is the retrieval layer
// `task-types.js` has claimed existed since 2026-11-26 and which had never been written. The
// governance the constant was protecting is kept, and moved somewhere it can hold: a type is
// selectable only if a payload builder exists for it, so the cycle cannot choose work whose input
// nobody can produce. Widening the set is still a deliberate act — it now means writing a builder.

'use strict';

/**
 * Historical. Kept as the DEFAULT only, because the cycle no longer hardcodes a type.
 * `check-worker-runtime-db.js` also reads it to recognise a cycle-queued task.
 */
const CYCLE_TASK_TYPE = 'report.operational_status';
const CYCLE_WORKFLOW = 'office-worker-cycle';
const DEFAULT_CAP = 5;

/**
 * Is worker execution stopped? Returns the stop row, null, or `{ unknown: true }`.
 *
 * Read as CONSEQUENTIAL: a capability stop matches read-only paths too, and this is the stricter
 * read with the 1-second TTL.
 */
async function workerExecutionStop(deps = {}) {
  const autonomy = deps.autonomy || require('../autonomy');
  try {
    const row = await autonomy.checkStopped(
      { capability: 'worker.execute' },
      { consequential: true, deps: { query: deps.query } },
    );
    return row || null;
  } catch (e) {
    return { unknown: true, error: e.message };
  }
}

/**
 * Start every objective a schedule may start, and queue one task for each.
 *
 * @returns {{ok:boolean, code?:string, initiated:number, queued:Array, declined:Array,
 *            skipped:Array, refused:Array, considered:number}}
 *
 * `declined` is separate from `refused`: declined means the queue already holds today's task for
 * that objective, which is the correct outcome of a second firing; refused means enqueueTask said
 * no. Collapsing them would hide a governance refusal behind a duplicate count.
 */
async function runWorkerCycle({ companyId = null, cap = DEFAULT_CAP } = {}, deps = {}) {
  const stop = await workerExecutionStop(deps);
  if (stop && stop.unknown) {
    return { ok: false, code: 'stop_state_unknown', detail: stop.error,
      initiated: 0, queued: [], declined: [], skipped: [], refused: [], considered: 0 };
  }
  if (stop) {
    return { ok: false, code: 'worker_execution_stopped',
      stoppedBy: `${stop.scope_type}:${stop.scope_key}`, detail: stop.reason,
      initiated: 0, queued: [], declined: [], skipped: [], refused: [], considered: 0 };
  }

  const initiator = deps.initiator || require('./initiator');
  const LEASES = deps.leases || require('../worker/leases');
  const { businessToday } = deps.agentCore || require('../agent-core');

  const report = await initiator.initiateDueObjectives({ companyId }, deps);

  const queued = [];
  const declined = [];
  const refused = [];
  const day = businessToday();

  // CAPPED. An objective sweep that queued without bound would turn a misconfiguration into a
  // backlog, and the cap is the execution limit the owner's standing instruction requires. The
  // objectives beyond it are not lost: the next firing finds them still eligible.
  for (const started of (report.initiated || []).slice(0, cap)) {
    const objectiveId = started.objectiveId || started.objective_id;
    const coId = started.companyId || started.company_id;
    if (!objectiveId || !coId) {
      refused.push({ objectiveId, reason: 'initiated_without_identity' });
      continue;
    }
    // ── SELECT, BUILD, VALIDATE, THEN QUEUE ────────────────────────────────
    //
    // In that order, and nothing is queued until all four have passed. The previous version did the
    // fourth step only, which is how it spent weeks queueing a payload its handler could not read.
    const FACTS = deps.operationalFacts || require('./operational-facts');

    let choice;
    try {
      choice = await FACTS.selectNextTaskType({ companyId: coId }, deps);
    } catch (e) {
      refused.push({ objectiveId, reason: 'selection_threw', detail: e.message });
      continue;
    }
    // A decline is a RESULT, not a failure: every candidate type is currently failing, or the
    // outcome history could not be read. Queueing anyway is what this rewrite exists to stop.
    if (choice.decline) {
      declined.push({ objectiveId, companyId: coId, reason: choice.reason, detail: choice.detail });
      continue;
    }

    let payload;
    try {
      // The objective travels INTO the build. `retrieve.business_data` requires it — a retrieval of
      // business records with nothing to attribute it to is the unattributed access the founder's
      // authorization of 2026-12-20 excludes — and the builder refuses without it rather than
      // inventing an attribution from the company's current objective.
      payload = await FACTS.buildCyclePayload(
        choice.taskType, { companyId: coId }, { asOf: day, objectiveId }, deps);
    } catch (e) {
      refused.push({ objectiveId, reason: 'payload_build_failed',
        detail: `${choice.taskType}: ${e.message}` });
      continue;
    }

    // The handler's guards, applied here. A payload that cannot be read on arrival must not be
    // queued: a task that is certain to fail still consumes a claim, a lease and an attempt, and
    // reports a failure that looks like a worker problem.
    const problems = FACTS.validateCyclePayload(choice.taskType, payload);
    if (problems.length) {
      refused.push({ objectiveId, reason: 'payload_invalid',
        detail: `${choice.taskType}: ${problems.join('; ')}` });
      continue;
    }

    // Derived, not random: one task per objective per business day PER TYPE, arbitrated by
    // uq_worker_tasks_intent rather than by a check in this file. The type is in the key because it
    // is now selected — leaving it out would let a change of selection collide with the day's
    // earlier task and report a duplicate where a different kind of work was intended.
    const intentKey = `${CYCLE_WORKFLOW}:${choice.taskType}:${objectiveId}:${day}`;
    let out;
    try {
      out = await LEASES.enqueueTask({
        taskType: choice.taskType,
        payload,
        intentKey,
        companyId: coId,
        objectiveId,
        workflow: CYCLE_WORKFLOW,
        createdBy: 'agent:office-initiator',
      }, deps);
    } catch (e) {
      refused.push({ objectiveId, reason: 'enqueue_threw', detail: e.message });
      continue;
    }
    // The selected type and WHY it was selected are reported, not just the id: a log line saying a
    // task was queued, without which kind or on what basis, is what made the constant invisible.
    if (out && out.ok) {
      queued.push({ objectiveId, companyId: coId, taskId: out.taskId,
        taskType: choice.taskType, basis: choice.basis, detail: choice.detail,
        // WHICH TYPES WERE NOT CANDIDATES, AND WHY. Without this a chosen type looks like the only
        // option when it was merely the first survivor of checks nobody can see.
        excluded: choice.excluded || [] });
    } else if (out && out.code === 'duplicate_intent') declined.push({ objectiveId, reason: out.code });
    else refused.push({ objectiveId, reason: (out && out.code) || 'unknown', detail: out && out.detail });
  }

  return {
    ok: true,
    considered: report.considered || 0,
    initiated: (report.initiated || []).length,
    duplicateRuns: (report.duplicates || []).length,
    queued,
    declined,
    refused,
    skipped: report.skipped || [],
  };
}

// ── AUTOMATIC MEMORY RECONCILIATION ─────────────────────────────────────────
//
// Authorized 2026-12-16. The result route writes memory OUTSIDE its transaction and non-fatally, so
// a failed write loses the memory and keeps the result. Every input survives independently —
// agent_runs holds the company and objective, worker_tasks the task type — and remember() stamps
// source_run_id, so the gap is exactly detectable rather than inferred from a log line.
//
// SAFE TO RUN UNATTENDED because repair is IDEMPOTENT at the database level: a unique index on
// (source_run_id, subject) over live rows means a second repair of the same outcome is refused by
// Postgres, not by a flag this function has to remember to check.
//
// It writes ONLY memories for runs that already succeeded. It cannot start work, cannot change a
// result, and cannot invent an outcome — the body it writes says what the retained facts say.
const RECONCILE_CAP = 25;

async function reconcileMemory({ cap = RECONCILE_CAP } = {}, deps = {}) {
  const query = deps.query || require('../db').query;
  const MEMORY = deps.memory || require('./memory');
  const CONTEXT = deps.context || require('./context');

  // ::text because agent_memory.source_run_id is TEXT and agent_runs.run_id is UUID; Postgres
  // refuses that comparison rather than coercing it.
  let gaps;
  try {
    const r = await query(
      `SELECT r.run_id, r.company_id, r.objective_id, t.task_type
         FROM agent_runs r
         JOIN worker_tasks t ON t.intent_key = r.intent_key
        WHERE r.trigger = 'worker' AND r.state = 'SUCCEEDED'
          AND r.company_id IS NOT NULL AND r.objective_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM agent_memory m
                           WHERE m.source_run_id = r.run_id::text AND m.superseded_at IS NULL)
        ORDER BY r.started_at DESC
        LIMIT $1`, [cap]);
    gaps = r.rows;
  } catch (e) {
    // An unreadable ledger is not an empty one. Reported, never reported as "nothing to repair".
    return { ok: false, code: 'gaps_unreadable', detail: e.message, found: 0, repaired: 0, failed: [] };
  }

  const repaired = [];
  const failed = [];
  for (const g of gaps) {
    try {
      const ctx = await CONTEXT.resolveCompanyContext({ runId: g.run_id }, { query });
      const row = await MEMORY.remember(ctx, {
        kind: 'outcome',
        subject: g.task_type || 'worker task',
        body: `A worker executed ${g.task_type || 'a task'} and reported SUCCEEDED. Recorded by `
          + 'reconciliation: the outcome was retained but its memory had not been written.',
        author: 'agent:office-reconciler',
        confidence: 'stated',
      }, { query });
      repaired.push({ runId: g.run_id, memoryId: row && row.id });
    } catch (e) {
      // Includes the unique-index refusal on a race with the route itself, which is a correct
      // outcome rather than a fault — recorded so a sweep that is constantly racing is visible.
      failed.push({ runId: g.run_id, reason: e.message });
    }
  }
  return { ok: true, found: gaps.length, repaired: repaired.length, repairedIds: repaired, failed };
}

module.exports = {
  runWorkerCycle, reconcileMemory, workerExecutionStop,
  CYCLE_TASK_TYPE, CYCLE_WORKFLOW, DEFAULT_CAP, RECONCILE_CAP,
};
