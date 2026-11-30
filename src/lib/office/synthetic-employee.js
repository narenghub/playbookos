// ── SIMULATED EMPLOYEE RESPONSES, DECLARED AS SUCH ─────────────────────────
//
// Owner, 2026-11-30: *"Use synthetic employees and clearly identified simulated responses where
// required. Do not manufacture real employee participation, manually advance tasks or fabricate
// acceptance evidence."*
//
// Those two sentences are the whole design brief, and they pull against each other on purpose. The
// lifecycle cannot be demonstrated without somebody acknowledging and completing an assignment, and
// the synthetic companies have no actual people in them. So something has to answer — and whatever
// answers must be impossible to mistake for a person.
//
// This module is that something. It is not me advancing a task by hand: it is a declared simulator
// that runs unattended on the scheduler's own tick, writes through the company-scoped accessor, and
// stamps every row it touches with a prefix saying what wrote it and that the response is
// simulated. The acceptance evidence is therefore honest in both directions — the lifecycle really
// did traverse without human intervention, and nothing in the record claims a human did anything.
//
// ── WHAT KEEPS IT OUT OF A REAL COMPANY ────────────────────────────────────
//
// Two conditions, and the load-bearing one is a database fact rather than configuration:
//
//   1. `companies.is_synthetic` must be true for the context's own company. A company is marked
//      synthetic in the database by the provisioning of the synthetic environment; an operator
//      cannot turn a real company synthetic by setting a variable, and this module cannot be
//      pointed at one by changing its deployment.
//   2. `PLAYNEXA_SYNTHETIC_EMPLOYEES` must be `yes`. This is the weaker gate and it exists only so
//      the simulator is off by default even inside the synthetic environment — a switch somebody
//      has to throw deliberately.
//
// Condition 1 alone would be sufficient containment. Condition 2 alone would not be, and is never
// treated as if it were: `yes` with a non-synthetic company still refuses.
//
// ── IT ADVANCES ONLY ONE STEP PER TICK ─────────────────────────────────────
//
// pending → in_progress on one tick, in_progress → completed on a later one. Not because a real
// employee's timing needs imitating, but because acknowledgment and completion are separate stages
// the owner asked to see separately, and a simulator that did both at once would collapse them into
// a single row change that no evidence could tell apart.

'use strict';

/** The prefix on every note this module writes. Searchable, and impossible to read as a person. */
const SIMULATED_PREFIX = '[SIMULATED SYNTHETIC EMPLOYEE RESPONSE]';

/** The one value of the environment switch that enables this. Anything else is off. */
const ENABLED_VALUE = 'yes';

const enabledByEnvironment = (env = process.env) => String(
  env.PLAYNEXA_SYNTHETIC_EMPLOYEES || '') === ENABLED_VALUE;

/**
 * Advance at most one employee task of ONE company by one lifecycle stage.
 *
 * Returns what it did and why, always — including when it refused, because "the simulator declined"
 * and "there was nothing to do" are different facts about a demonstration and a caller that cannot
 * tell them apart would report a silent refusal as a quiet success.
 */
async function respond(ctx, { taskId = null } = {}, deps = {}) {
  const scope = deps.scope || require('./scope');
  const OPS = deps.scopedOperations || require('../identity/scoped-operations');
  const env = deps.env || process.env;

  if (!enabledByEnvironment(env)) {
    return { ok: false, refused: 'not_enabled',
      detail: 'PLAYNEXA_SYNTHETIC_EMPLOYEES is not "yes", so the simulator is off' };
  }

  // The containment check, and it reads the company's own row rather than trusting the context.
  const company = await scope.companyAuthorization(ctx, deps);
  if (!company) {
    return { ok: false, refused: 'no_company', detail: 'this context names no readable company' };
  }
  if (company.status && company.status !== 'active') {
    return { ok: false, refused: 'company_inactive',
      detail: `company ${company.id} is ${company.status}` };
  }

  // Three outcomes, not two. `null` means this database has no `is_synthetic` column at all and
  // therefore cannot say — which is a refusal, not a pass: a database that cannot distinguish a
  // synthetic company from a real one is the last place to start writing simulated employee work.
  const synthetic = await scope.companyIsSynthetic(ctx, deps);
  if (synthetic !== true) {
    return { ok: false, refused: 'not_synthetic',
      detail: synthetic === null
        ? `this database cannot say whether company ${company.id} is synthetic (no is_synthetic `
          + 'column), so no simulated employee response may be written for it'
        : `company ${company.id} is not marked synthetic in the database, so no simulated employee `
          + 'response may be written for it. This refusal is the containment: the environment '
          + 'switch does not override it.' };
  }

  if (!taskId) {
    return { ok: false, refused: 'no_task', detail: 'a task id is required — this module does not '
      + 'go looking for work to close' };
  }

  const task = await OPS.taskById(ctx, { id: taskId }, deps);
  if (!task) {
    return { ok: false, refused: 'task_absent', detail: `no task ${taskId} in company ${company.id}` };
  }

  const now = new Date().toISOString();

  if (task.status === 'pending') {
    const note = `${SIMULATED_PREFIX} acknowledged at ${now} by the synthetic-employee simulator `
      + `on behalf of ${task.userId}. No person saw this task.`;
    const row = await OPS.acknowledgeTask(ctx, { id: taskId, note }, deps);
    if (!row) {
      return { ok: false, refused: 'acknowledge_no_op',
        detail: `task ${taskId} was ${task.status} and the acknowledgment matched no row` };
    }
    return { ok: true, stage: 'acknowledged', taskId, userId: task.userId,
      status: row.status, simulated: true, at: now };
  }

  if (task.status === 'in_progress') {
    // The completion note is the evidence EVALUATE reads. It says what was done in terms of the
    // task itself, and says plainly that a simulator said it.
    const note = `${SIMULATED_PREFIX} completed at ${now} by the synthetic-employee simulator on `
      + `behalf of ${task.userId}. Reviewed "${task.title}" and recorded completion. This is a `
      + 'simulated response in a synthetic company; no person performed this work.';
    const row = await OPS.completeTask(ctx, { id: taskId, note }, deps);
    if (!row) {
      return { ok: false, refused: 'complete_no_op',
        detail: `task ${taskId} was ${task.status} and the completion matched no row` };
    }
    return { ok: true, stage: 'completed', taskId, userId: task.userId,
      status: row.status, simulated: true, at: now };
  }

  return { ok: true, stage: 'already_terminal', taskId, status: task.status,
    detail: 'nothing to advance — the task is already completed' };
}

module.exports = { respond, SIMULATED_PREFIX, enabledByEnvironment, ENABLED_VALUE };
