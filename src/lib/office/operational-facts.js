'use strict';

// ══ THE RETRIEVAL LAYER THE TASK REGISTRY ALREADY CLAIMED ═══════════════════
//
// `task-types.js` has said since 2026-11-26 that the four read-only capabilities get their input
// from "operational-facts.js, scoped-operations.js and supplier-evidence.js". Only the third ever
// existed. The other two were described in a comment and never written, and on 2026-12-19 that cost
// a production acceptance run:
//
//   worker-cycle.js:127      payload: { objectiveId, day }
//   business-read-only.js:61 if (!Array.isArray(payload.facts)) throw
//
// The handlers are PURE FORMATTERS of facts somebody else measured — correctly so — and nothing
// measured them. So the autonomous cycle enqueued `report.operational_status` with an objective id
// where the handler required facts, the handler threw on its first guard, and it had done so for
// every cycle-initiated task ever queued. It stayed invisible because no worker was connected to
// production: the tasks expired unclaimed instead of failing. The first machine to claim one failed
// it twice in four minutes.
//
// This module is the missing half. It measures, it does not format; the handler formats, it does
// not measure. Neither invents.
//
// ── THE RULE THAT SHAPES EVERY MEASUREMENT HERE ─────────────────────────────
//
// `business-read-only.js` holds `UNMEASURED = {'missing','unavailable'}` and forces such a fact's
// value to NULL, with the reason in its own words: *"'0 open tasks' and 'we could not tell how many
// open tasks there are' are different sentences and only one of them is a measurement."*
//
// So every reader below is wrapped individually, and a reader that fails produces a fact with
// status `unavailable` carrying the error — never a zero, never an omission. A gatherer that
// dropped a failed measurement would report a smaller, cleaner, wrong world; one that substituted 0
// would report a false one. Both are worse than saying so.
//
// Read-only throughout. No INSERT, no UPDATE, no DELETE in this file.

const SCOPE = require('./scope');
const WORKER_LEASES = require('../worker/leases');
const { businessToday } = require('../agent-core');

// The handler's own ceiling (business-read-only.js:37). Kept here so the builder can refuse to
// exceed it rather than hand over a payload the handler will reject on arrival.
const MAX_PAYLOAD_BYTES = 512 * 1024;

const MEASURED = 'measured';
const UNAVAILABLE = 'unavailable';   // one of the handler's UNMEASURED statuses

function ctxFor(companyId) {
  if (!companyId) throw new Error('operational facts require a companyId');
  return Object.freeze({ companyId });
}

/**
 * Run one measurement. A thrown reader becomes an `unavailable` fact, never a zero and never a
 * silently dropped row.
 */
async function measure(kind, key, fn) {
  try {
    const { value, detail = null } = await fn();
    return { kind, key, status: MEASURED, value, detail };
  } catch (e) {
    return {
      kind,
      key,
      status: UNAVAILABLE,
      value: null,
      detail: `could not be measured: ${String(e && e.message).slice(0, 300)}`,
    };
  }
}

/**
 * Company-scoped operational facts for a named day.
 *
 * Every figure comes from a table this company owns rows in. Nothing is estimated, defaulted or
 * carried over from another company.
 */
async function gatherOperationalFacts({ companyId } = {}, { asOf = null } = {}, deps = {}) {
  const ctx = ctxFor(companyId);
  const query = deps.query || require('../db').query;
  const day = asOf || businessToday();

  const facts = await Promise.all([
    measure('worker_tasks', 'by_state', async () => {
      const counts = await WORKER_LEASES.taskStateCounts({ companyId }, { query });
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      return { value: total, detail: JSON.stringify(counts) };
    }),

    measure('worker_queue', 'pending_by_type', async () => {
      const pending = await WORKER_LEASES.pendingTaskTypes({ companyId }, { query });
      return {
        value: pending.reduce((a, r) => a + r.n, 0),
        detail: pending.length
          ? pending.map((r) => `${r.task_type}=${r.n}`).join(', ')
          : 'nothing queued',
      };
    }),

    // The fact that would have made 2026-12-19 self-evident from the report itself.
    measure('worker_tasks', 'failing_task_types', async () => {
      const rows = await WORKER_LEASES.recentTaskOutcomes({ companyId }, { limit: 50 }, { query });
      const failed = rows.filter((r) => r.result_status === 'FAILED');
      const byType = [...new Set(failed.map((r) => r.task_type))].sort();
      return {
        value: byType.length,
        detail: byType.length
          ? byType.map((t) => {
            const worst = failed.find((r) => r.task_type === t);
            return `${t}: ${worst.failure_code || 'failed'} — ${worst.failure_error || 'no reason recorded'}`;
          }).join(' | ')
          : 'no failures in the last 50 outcomes',
      };
    }),

    measure('objectives', 'active', async () => {
      const actives = await SCOPE.activeObjectivesForCompany({ companyId }, { query });
      return {
        value: actives.length,
        detail: actives.map((o) => `${o.id} (${o.autonomy_tier})`).join(', ') || 'none active',
      };
    }),

    measure('workforce', 'active_members', async () => {
      const people = await SCOPE.listWorkforce(ctx, {}, { query });
      return { value: people.length, detail: people.length ? null : 'no workforce directory entries' };
    }),

    measure('assignments', 'open', async () => {
      const open = await SCOPE.workloadByUser(ctx, { query });
      let total = 0;
      for (const n of open.values()) total += n;
      return { value: total, detail: `${open.size} person(s) holding open items` };
    }),
  ]);

  return { as_of: day, facts };
}

/**
 * Employees and their assignment rows, for `report.employee_task_status`.
 *
 * The handler counts `completed` against anything else, so both must be REAL. `listActiveAssignments`
 * alone would not do: it selects live rows without `completed_at`, so every task would arrive
 * statusless and the report would state "0 completed" for a company that had completed work — the
 * precise false measurement the handler's own design refuses. Completion lives on the live row
 * (`completeAssignment` sets `completed_at` and does not release), so it is read here directly.
 */
async function gatherEmployeeTaskStatus({ companyId } = {}, deps = {}) {
  const ctx = ctxFor(companyId);
  const query = deps.query || require('../db').query;

  // Both reads go through the scoped accessor. Kernel tables are reached only through scope.js —
  // `check-scope-discipline` enforces that, and it caught this file reaching office_assignments in
  // raw SQL on its first run. The rule is what keeps company scoping in one reviewable place rather
  // than re-derived, slightly differently, in every module that wants a count.
  const people = await SCOPE.listWorkforce(ctx, {}, { query });
  const rows = await SCOPE.assignmentStatusRows(ctx, { query });

  return {
    employees: people.map((p) => ({
      id: p.user_id,
      name: p.display_name || null,
      role: p.responsibilities || null,
    })),
    tasks: rows.map((r) => ({ user_id: r.owner_user_id, status: r.status })),
  };
}

// ── WHICH TASK TYPES THE CYCLE MAY CHOOSE ──────────────────────────────────
//
// A type belongs here only if this module can build a payload its handler accepts. That is the
// governance: the cycle cannot select work whose input nobody can produce, which is the entire
// defect of 2026-12-19 expressed as a constraint instead of a constant.
const PAYLOAD_BUILDERS = Object.freeze({
  'report.operational_status': async (args, opts, deps) => {
    const { as_of, facts } = await gatherOperationalFacts(args, opts, deps);
    return { as_of, facts };
  },
  'report.employee_task_status': async (args, opts, deps) => gatherEmployeeTaskStatus(args, deps),
});

const CYCLE_TASK_TYPES = Object.freeze(Object.keys(PAYLOAD_BUILDERS));

/**
 * The handler's guards, applied BEFORE the task is queued.
 *
 * A mirror, and mirrors drift — so this is not the only protection; it is the one that turns a
 * failure discovered on a remote machine after a claim into a refusal at the moment of enqueue.
 * Where it disagrees with the handler, the handler still wins and the task still fails: that is why
 * the builders and these checks live in the same file as each other and are tested together.
 */
function validateCyclePayload(taskType, payload) {
  const problems = [];
  if (!payload || typeof payload !== 'object') return ['the payload is not an object'];

  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes > MAX_PAYLOAD_BYTES) {
    problems.push(`the payload is ${bytes} bytes; the handler accepts at most ${MAX_PAYLOAD_BYTES}`);
  }

  if (taskType === 'report.operational_status') {
    if (!Array.isArray(payload.facts)) problems.push('facts must be an array');
    else if (payload.facts.some((f) => !f || typeof f !== 'object' || !f.kind)) {
      problems.push('every fact must be an object carrying a kind');
    }
    if (typeof payload.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.as_of)) {
      problems.push('as_of must be YYYY-MM-DD');
    }
  } else if (taskType === 'report.employee_task_status') {
    if (!Array.isArray(payload.employees)) problems.push('employees must be an array');
    if (!Array.isArray(payload.tasks)) problems.push('tasks must be an array');
  } else {
    problems.push(`${taskType} has no payload builder, so the cycle may not select it`);
  }
  return problems;
}

/** Build the payload for a cycle-selected type, or throw naming the type. */
async function buildCyclePayload(taskType, { companyId } = {}, opts = {}, deps = {}) {
  const build = PAYLOAD_BUILDERS[taskType];
  if (!build) throw new Error(`no payload builder for ${taskType}`);
  return build({ companyId }, opts, deps);
}

/**
 * Choose the next task type for a company, FROM ITS OWN RECENT OUTCOMES.
 *
 * This replaces a module-level constant. What makes it a selection rather than a dressed-up
 * constant is that the previous results change the answer:
 *
 *   · a type whose most recent terminal outcome was FAILED is NOT selected again. Tonight's defect
 *     would otherwise repeat once per business day for ever, each run failing exactly as the last
 *     one did, which is the loop the stale-task sweep was built to clean up after rather than to
 *     licence;
 *   · among what is left, the one that succeeded LONGEST ago is chosen, so the office reports on
 *     different things over a week instead of re-reporting one;
 *   · when every candidate has failed, it DECLINES. Enqueueing nothing is a decision and it is
 *     recorded as one. An office that keeps queueing work it has just watched fail is not
 *     autonomous, it is stuck with a scheduler.
 *
 * Returns `{taskType, basis, detail}` or `{decline: true, reason, detail}`. It never throws for an
 * unreadable history: that becomes a decline, because choosing while blind to outcomes is the thing
 * this function exists to stop.
 */
async function selectNextTaskType({ companyId } = {}, deps = {}) {
  ctxFor(companyId);
  const query = deps.query || require('../db').query;

  let outcomes;
  try {
    outcomes = await WORKER_LEASES.recentTaskOutcomes({ companyId }, { limit: 50 }, { query });
  } catch (e) {
    return {
      decline: true,
      reason: 'outcomes_unreadable',
      detail: `the outcome history could not be read (${String(e && e.message).slice(0, 200)}), and `
        + 'selecting without it would be guessing',
    };
  }

  const lastTerminal = new Map();     // task_type -> first (newest) terminal result seen
  for (const row of outcomes) {
    if (!row.result_status) continue;
    if (!lastTerminal.has(row.task_type)) lastTerminal.set(row.task_type, row);
  }

  const blocked = [];
  const open = [];
  for (const type of CYCLE_TASK_TYPES) {
    const last = lastTerminal.get(type);
    if (last && last.result_status === 'FAILED') {
      blocked.push({
        type,
        code: last.failure_code || 'failed',
        error: last.failure_error || 'no reason recorded',
      });
      continue;
    }
    open.push({ type, lastSucceededAt: last ? last.submitted_at : null });
  }

  if (!open.length) {
    return {
      decline: true,
      reason: 'every_candidate_failing',
      detail: blocked.map((b) => `${b.type}: ${b.code} — ${b.error}`).join(' | '),
      blocked,
    };
  }

  // Never-run first (null sorts ahead), then least-recently-succeeded.
  open.sort((a, b) => {
    if (a.lastSucceededAt === b.lastSucceededAt) return a.type < b.type ? -1 : 1;
    if (!a.lastSucceededAt) return -1;
    if (!b.lastSucceededAt) return 1;
    return new Date(a.lastSucceededAt) - new Date(b.lastSucceededAt);
  });

  const chosen = open[0];
  return {
    taskType: chosen.type,
    basis: chosen.lastSucceededAt ? 'least_recently_succeeded' : 'never_run',
    detail: chosen.lastSucceededAt
      ? `last succeeded ${chosen.lastSucceededAt}`
      : 'has not run for this company',
    blocked,
  };
}

module.exports = {
  gatherOperationalFacts,
  gatherEmployeeTaskStatus,
  buildCyclePayload,
  validateCyclePayload,
  selectNextTaskType,
  PAYLOAD_BUILDERS,
  CYCLE_TASK_TYPES,
  MAX_PAYLOAD_BYTES,
  MEASURED,
  UNAVAILABLE,
};
