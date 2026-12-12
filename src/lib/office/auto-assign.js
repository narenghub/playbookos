// ── AUTOMATIC ASSIGNMENT OF COMMERCIAL WORK TO PEOPLE ───────────────────────
//
//   "The AI COO must automatically assign qualified opportunities to eligible human employees based
//    on configured responsibilities and workload. Where no eligible employee exists, create an
//    explicit unassigned-work exception and escalate it."
//
// This is that step, and it is the thin orchestration around two things that already exist: the
// pure rule (assignment-rule.js) decides WHO, and scope.assignWorklistItem does the writing with
// the company predicate and the audit trail it already owns.
//
// ── WHAT IT WILL NOT DO ─────────────────────────────────────────────────────
//
// It assigns ONLY items that nobody owns. An item already assigned is left alone even if the rule
// would now choose somebody else: re-routing a customer away from the person holding them, because
// a workload number moved, is churn that reads as a system fighting its own staff.
//
// It never invents a person. If the directory is empty, or nobody in it is eligible for a category,
// the item is NOT assigned — an exception is opened naming the category and what was considered,
// which is a question for a person rather than a silent gap.
//
// ── WHY ONE EXCEPTION PER CATEGORY, NOT PER ITEM ────────────────────────────
//
// An empty directory means every item of that category is unassignable. One exception per item
// would open fifty identical rows saying the same thing, and fifty copies of one problem is how an
// exception queue becomes something people stop reading.
//
// So the id is derived from the company, the category AND THE DAY. scope.openException is a plain
// INSERT with no ON CONFLICT, so a purely category-derived id raises 23505 on the second shift of
// the day — the first version of this file claimed such an id "creates nothing", which was wrong:
// it would have thrown and reported a failed escalation on every run after the first. Adding the
// day makes re-running within a day a genuine no-op while a gap that persists across days escalates
// once a day, which is a cadence somebody can actually read.
//
// ── WHY THE CALLER OPENS THE EXCEPTION, NOT THIS FILE ───────────────────────
//
// office_exceptions.run_id is NOT NULL: an exception has to be attributable to a run. This module
// has no run and must not invent one, and the AI COO shift it is called from does not open agent
// runs by design. So escalation is a callback the caller supplies, and the DEFAULT REFUSES rather
// than silently dropping the escalation — which is what the first version did: it called
// scope.openException with no runId, and every escalation in production would have failed on the
// NOT NULL. A stub-based test could not see it; a real Postgres did on the first run.

'use strict';

const RULE = require('./assignment-rule');

/**
 * @param {object} ctx       frozen company context
 * @param {object} opts.worklist  the built worklist payload (categories → items)
 * @param {string} opts.actor     who the assignment is recorded as having been made by
 * @param {Date}   opts.now
 * @param {number} opts.maxAssignments  a ceiling, so one shift cannot reshuffle an entire book
 */
async function autoAssign(ctx, {
  worklist, actor, now = new Date(), maxAssignments = 25, escalate = null, deps = {},
} = {}) {
  const SCOPE = (deps && deps.scope) || require('./scope');
  const report = {
    state: 'counted', assigned: [], unassignable: [], exceptions: [], skipped: 0,
    directory_size: 0, considered_items: 0, error: null,
  };
  if (!actor) { report.state = 'refused'; report.error = 'autoAssign requires an actor'; return report; }
  if (!worklist || !Array.isArray(worklist.items)) {
    report.state = 'refused';
    report.error = 'autoAssign requires a built worklist with an items array';
    return report;
  }

  let members = [];
  let workload = new Map();
  try {
    members = await SCOPE.listWorkforce(ctx, {}, deps);
    workload = await SCOPE.workloadByUser(ctx, deps);
  } catch (e) {
    // A directory that cannot be read is NOT an empty directory. Assigning nothing and saying why
    // is correct; opening "no eligible employee" exceptions would blame the staffing for a database
    // problem.
    report.state = 'unreadable';
    report.error = e.message;
    return report;
  }
  report.directory_size = members.length;

  // Only unowned items, and only ones whose category the rule can reason about.
  const unowned = worklist.items.filter((i) => !i.assigned_to && !(i.missing || []).includes('owner_unknown'));
  report.considered_items = unowned.length;
  report.skipped = worklist.items.length - unowned.length;

  // A LIVE COPY OF THE WORKLOAD, UPDATED AS WE GO.
  //
  // Without this, assigning five items in one pass gives all five to the same person: the rule
  // would read the same stale count five times and pick the same lowest-loaded member each time.
  const live = new Map(workload);
  const categoriesWithNobody = new Set();

  for (const item of unowned) {
    if (report.assigned.length >= maxAssignments) break;
    if (categoriesWithNobody.has(item.category)) {
      // Already established that nobody is eligible for this category; re-deciding per item would
      // produce the same answer and the same exception, N times.
      report.unassignable.push({ id: item.id, category: item.category, reason: 'no_eligible_employee' });
      continue;
    }

    const decision = RULE.decideOwner({ item, members, workload: live, now });
    if (!decision.assign) {
      report.unassignable.push({ id: item.id, category: item.category, reason: decision.reason,
        detail: decision.detail });
      if (decision.reason === 'no_eligible_employee') categoriesWithNobody.add(item.category);
      continue;
    }

    try {
      await SCOPE.assignWorklistItem(ctx, {
        itemKey: item.id,
        category: item.category,
        ownerUserId: decision.assign,
        assignedBy: actor,
        note: `automatic: ${decision.detail}`,
      }, deps);
      live.set(decision.assign, (live.get(decision.assign) || 0) + 1);
      report.assigned.push({ id: item.id, category: item.category, owner: decision.assign,
        reason: decision.reason });
    } catch (e) {
      // A failed write is reported per item rather than aborting the pass: one bad row should not
      // stop the rest of a book being assigned.
      report.unassignable.push({ id: item.id, category: item.category, reason: 'write_failed',
        detail: e.message });
    }
  }

  // ── ESCALATION ────────────────────────────────────────────────────────────
  for (const category of categoriesWithNobody) {
    const example = report.unassignable.find((u) => u.category === category);
    const count = report.unassignable.filter((u) => u.category === category).length;
    const day = now.toISOString().slice(0, 10);
    const exceptionId = `ex-unassigned-${ctx.companyId}-${category}-${day}`;
    const reason = `${count} ${category} item(s) have no eligible employee. `
      + (members.length
        ? `${members.length} directory member(s) exist but none is eligible for this category.`
        : 'The workforce directory is empty for this company.')
      + ' Configure responsibilities and eligibility, or assign these by hand.'
      + (example && example.detail ? ` Example: ${example.detail}` : '');

    if (typeof escalate !== 'function') {
      report.exceptions.push({ category, count, state: 'not_escalated',
        error: 'no escalate callback was supplied, and an exception needs a run to be attributed to. '
          + 'The gap is reported here and NOT written to the exception queue.' });
      continue;
    }
    try {
      await escalate({ id: exceptionId, category, count, reason, source: 'office/auto-assign',
        severity: 'medium', slaHours: 24 });
      report.exceptions.push({ category, count, state: 'opened' });
    } catch (e) {
      // 23505 means today's escalation for this gap is already on the queue. That is the intended
      // steady state, not a failure, and reporting it as one would make a healthy run look broken.
      if (e && e.code === '23505') {
        report.exceptions.push({ category, count, state: 'already_open' });
      } else {
        // Anything else: an exception that could not be opened must never be reported as opened.
        report.exceptions.push({ category, count, state: 'failed', error: e.message });
      }
    }
  }

  return report;
}

module.exports = { autoAssign };
