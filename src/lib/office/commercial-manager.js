// ── THE ABIOZEN AI COMMERCIAL MANAGER ───────────────────────────────────────
//
// Phase B §4: the office's first employee. It works a shift: it takes the commercial board as it
// stands, claims the items nobody else is holding, does the work, records what it found, and hands
// back. It is the thing that runs when nobody is watching.
//
// ── WHAT MAKES IT AN EMPLOYEE RATHER THAN A SCRIPT ──────────────────────────
//
// A script runs when a person runs it, does what it is told, and leaves nothing behind that
// explains itself. Four properties here are the difference, and each is a database fact rather
// than a claim in a comment:
//
//   IT HAS AN IDENTITY THAT SURVIVES RESTART. The session id is DERIVED, not generated:
//   `cm-<companyId>-<isoDay>`. A worker that is killed and restarted re-registers the SAME id, and
//   registerSession treats a repeat as a heartbeat. A generated id would mean a restarted employee
//   appearing as a second worker, and two workers is exactly the condition the claim table exists
//   to arbitrate — so an unstable identity would make the duplicate-work guard produce duplicates.
//
//   IT CANNOT DUPLICATE ANOTHER WORKER'S WORK. Every item is claimed through
//   agent-registry.claimWork before it is touched, and a refused claim is a SKIP and not a failure:
//   somebody else is holding it, which is the system working. The claim is arbitrated in one
//   conditional UPDATE, so two shifts starting in the same second cannot both proceed.
//
//   IT LEAVES AN ACCOUNT OF ITSELF. Every claim is settled with a finding. settleWork refuses a
//   `done` with no finding, so "the shift ran" can never stand in for "here is what it did".
//
//   AN INTERRUPTED SHIFT IS RECORDED AS UNKNOWN, NOT AS CLEAN. endSession runs in a `finally` and
//   turns anything still held into `unknown`, which only a named human can resolve. The rule is
//   borrowed verbatim from worker/leases.js: an expired lease does NOT mean the work did not
//   happen, it means nobody knows whether it did. A shift that crashed halfway must not look like
//   a shift that finished.
//
// ── WHAT IT CANNOT DO, STRUCTURALLY ────────────────────────────────────────
//
// It makes no outbound call, sends no email, and invokes no model. That is not restraint in prose:
// this module's require graph contains no transport, no LLM client and no fetch wrapper, and
// scripts/check-commercial-manager-isolation.js fails the build if one appears. The capabilities
// are ABSENT, not merely unused — the same construction as executive-agent.js, and for the same
// reason: "it produced no output" is not evidence that nothing was attempted.
//
// So its consequential work terminates at a held approval, where a human decides. That is the
// design and not a gap: the founder's release is the authority, and POST /api/approvals/:id/release
// is where it is exercised.
//
// ── WHAT IT ACTUALLY DOES, TODAY ───────────────────────────────────────────
//
//   1. qualify   — opportunities on the board that nobody has assessed get assessed, through the
//                  existing opportunity-tracker. One claim per opportunity.
//   2. deadlines — current biddable opportunities whose response deadline is inside the window are
//                  collected into one finding, so a founder opening the app sees what is running
//                  out of time rather than a list sorted by when it was harvested.
//
// Both are reads and assessments over work that already exists. Neither invents a prospect, a
// supplier, a quotation or a number. The directive's line — "Do not fabricate customer responses,
// supplier quotations, orders or revenue" — is met by the employee having no capability to produce
// any of those.

'use strict';

const autonomy = require('../autonomy');
const registry = require('./agent-registry');
const tracker = require('./opportunity-tracker');
const { assertContext } = require('./context');

const AGENT = 'abiozen-commercial-manager';
const WORKFLOW = 'commercial-management';

// K8: scope keys are declared where they are DEFINED, so an operator can stop this employee by
// name before it has ever run. A scope key that names nothing is a stop that does nothing.
autonomy.registerScopes({ agents: [AGENT], workflows: [WORKFLOW] });

// A shift is bounded. An employee that works until the board is empty is an employee that, on the
// day a harvest lands 4,000 rows, runs for hours holding claims nobody can take over. The ceiling
// is on ITEMS TOUCHED, which is a count of business actions and not of model calls — those are
// different limits and the directive is explicit that one must not be reported as the other.
const DEFAULT_MAX_ITEMS = 25;

// How far ahead "running out of time" reaches. Thirty days is the window a response can still be
// prepared in; shorter hides work until it is too late to do, longer is a list rather than a signal.
const DEADLINE_WINDOW_DAYS = 30;

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * The employee's identity for a given company and day.
 *
 * Derived rather than random, so a restart is the same employee. See the header.
 */
function sessionIdFor(companyId, now) {
  return `cm-${companyId}-${isoDay(now)}`;
}

/**
 * Has anything stopped this employee?
 *
 * Returns the stop object or null — never a boolean. checkStopped's contract is that it returns the
 * stop itself, and a caller writing `if (stopped && stopped.stopped)` reads "never stopped" and
 * silently disables the kill switch. That exact mistake was made once in this codebase and caught
 * before it shipped; it is worth a named function so it cannot be made again by accident.
 */
async function stopAffecting(deps, { consequential = false } = {}) {
  return autonomy.checkStopped(
    [{ scope_type: 'agent', scope_key: AGENT }, { scope_type: 'workflow', scope_key: WORKFLOW }],
    { consequential, deps }
  );
}

/**
 * Work unit 1 — assess what nobody has assessed.
 *
 * Claims each opportunity under purpose `classification` in a `once` window, so an opportunity is
 * assessed once ever rather than once per shift.
 */
async function qualifyUnassessed(ctx, { sessionId, assessedBy, capabilities, maxItems, deps }) {
  const q = deps.query;
  const out = { considered: 0, claimed: 0, assessed: 0, skipped: [], failed: [] };

  let board;
  try {
    board = await tracker.listOpportunities(q, ctx.companyId, {});
  } catch (e) {
    out.failed.push({ stage: 'list', error: e.message });
    return out;
  }

  // Unassessed only. listOpportunities joins the latest assessment per opportunity, so this is a
  // read of what is already there rather than a second notion of "qualified".
  const rows = (board || []).filter((r) => !r.qualification && !r.assessed_at);
  out.considered = rows.length;

  for (const row of rows.slice(0, maxItems)) {
    const claim = await registry.claimWork(ctx, {
      subjectType: 'opportunity', subjectId: row.id, purpose: 'classification',
      window: 'once', sessionId, agent: AGENT,
    }, deps);
    if (!claim.claimed) { out.skipped.push({ id: row.id, reason: claim.reason }); continue; }
    out.claimed += 1;

    try {
      const res = await tracker.assessAll(q, {
        companyId: ctx.companyId,
        assessedBy,
        capabilities,
        // Explicit, because assessAll refuses a default: "a default is what a demonstration script
        // inherits by accident". This employee works the real board, so this is real_registry.
        evidenceBasis: 'real_registry',
        opportunityIds: [row.id],
      });
      out.assessed += 1;
      await registry.settleWork(ctx, {
        subjectType: 'opportunity', subjectId: row.id, purpose: 'classification',
        window: 'once', sessionId, state: 'done',
        finding: `assessed against ABIOZEN capability lines; ${summariseAssessment(res, row)}`,
        evidence: { opportunity_id: row.id, notice_type: row.notice_type || null,
          naics: row.naics_code || null, psc: row.psc_code || null },
      }, deps);
    } catch (e) {
      // The claim is NOT settled as done. It stays held, and endSession will mark it unknown — the
      // honest state, because an assessment that threw may or may not have written a row.
      out.failed.push({ id: row.id, error: e.message });
    }
  }
  return out;
}

function summariseAssessment(res, row) {
  // Reads whatever assessAll returned without asserting a shape it may not have. A summary that
  // invents "qualified" when the result is silent would be the most damaging line in this file.
  const a = res && (Array.isArray(res) ? res[0] : (res.assessments && res.assessments[0]) || res);
  const verdict = a && (a.qualification || a.verdict || a.decision);
  if (verdict) return `verdict recorded: ${verdict}`;
  return `assessment row written for ${row.id}; verdict not reported by the assessor`;
}

/**
 * Work unit 2 — what is running out of time.
 *
 * One claim for the whole report, on the company, so two shifts do not file two reports for the
 * same day. The window key is the day, not `once`: this is a daily report and should be filed
 * again tomorrow.
 */
async function deadlineWatch(ctx, { sessionId, now, deps }) {
  const q = deps.query;
  const out = { claimed: false, urgent: [], reason: null };

  const claim = await registry.claimWork(ctx, {
    subjectType: 'company', subjectId: ctx.companyId, purpose: 'status_update',
    window: 'day', sessionId, agent: AGENT,
  }, deps);
  if (!claim.claimed) { out.reason = claim.reason; return out; }
  out.claimed = true;

  try {
    const horizon = new Date(now + DEADLINE_WINDOW_DAYS * 86400000).toISOString();
    const rows = await tracker.listOpportunities(q, ctx.companyId, {
      biddableOnly: true, deadlineBefore: horizon, deadlineAfter: new Date(now).toISOString(),
    });
    out.urgent = (rows || []).map((r) => ({
      id: r.id, title: r.title || null, agency: r.agency || null,
      deadline: r.response_deadline || null,
      days_left: r.response_deadline
        ? Math.floor((new Date(r.response_deadline).getTime() - now) / 86400000)
        : null,
    })).sort((a, b) => (a.days_left ?? 1e9) - (b.days_left ?? 1e9));

    await registry.settleWork(ctx, {
      subjectType: 'company', subjectId: ctx.companyId, purpose: 'status_update',
      window: 'day', sessionId, state: 'done',
      finding: out.urgent.length
        ? `${out.urgent.length} biddable opportunity(ies) inside ${DEADLINE_WINDOW_DAYS} days; `
          + `soonest ${out.urgent[0].days_left} day(s): ${out.urgent[0].title || out.urgent[0].id}`
        : `no biddable opportunity falls inside ${DEADLINE_WINDOW_DAYS} days`,
      evidence: { window_days: DEADLINE_WINDOW_DAYS, count: out.urgent.length, items: out.urgent.slice(0, 20) },
    }, deps);
  } catch (e) {
    out.reason = e.message;
  }
  return out;
}

/**
 * Which company does an unattended shift work for?
 *
 * context.js's resolveCompanyForReadSession REFUSES without a userId — "a read session requires a
 * userId" — and a cron has no user. Relaxing that function to accept an absent user would weaken a
 * control that exists for human sessions, so this is a separate resolver with the SAME two
 * refusals: nothing active is a configuration gap, and more than one active company is UNKNOWN
 * rather than "the first one". A default here would silently work one tenant's board under
 * another's identity, which is the failure a membership model exists to prevent.
 *
 * Returns { companyId } or { refusal, detail }. Never throws.
 */
async function resolveSoleCompanyForAgent(deps = {}) {
  if (!deps.query) return { refusal: 'no_query' };
  let rows;
  try {
    ({ rows } = await deps.query(
      `SELECT id FROM companies WHERE status = 'active' ORDER BY created_at, id`));
  } catch (e) {
    return { refusal: 'company_lookup_failed', detail: e.message };
  }
  if (!rows || rows.length === 0) {
    return { refusal: 'no_active_company',
      detail: 'the office kernel has not been given a company; this is a configuration gap, not an '
        + 'empty board' };
  }
  if (rows.length > 1) {
    return { refusal: 'ambiguous_company',
      detail: `${rows.length} active companies exist and there is no agent-to-company mapping, so `
        + 'which board this employee may work is UNKNOWN. Refusing rather than picking one.' };
  }
  return { companyId: rows[0].id };
}

/**
 * Work one shift. Never throws for a refusal; a thrown error is a fault in the employee itself.
 *
 * Returns a report. `worked: false` with a `refusal` is a legitimate outcome and the common one
 * while a stop is in force.
 */
async function runShift({ companyId, assessedBy, capabilities = [], now = Date.now(),
  maxItems = DEFAULT_MAX_ITEMS, deps = {} } = {}) {
  if (!companyId) return { worked: false, refusal: 'no_company_id' };
  if (!assessedBy) {
    // An assessment with no author cannot be accounted for later, and assessAll would record one.
    return { worked: false, refusal: 'no_assessing_actor' };
  }
  if (!deps.query) return { worked: false, refusal: 'no_query' };

  const ctx = Object.freeze({ companyId });
  try { assertContext(ctx); } catch (e) { return { worked: false, refusal: 'bad_context', detail: e.message }; }

  // The kill switch, before anything. checkStopped manufactures a synthetic global stop when the
  // stop table cannot be read, so an unreadable kill state refuses the shift rather than permitting
  // it — fail-closed, which is the only safe reading of "I do not know whether I am stopped".
  const stop = await stopAffecting(deps);
  if (stop) {
    autonomy.recordRefusal({
      stop, what: `${AGENT}: shift refused`,
      detail: `a stop applies to ${stop.scope_type || 'global'}:${stop.scope_key || '*'}`
        + (stop.unknown ? ' (kill state unreadable — treated as stopped)' : ''),
      deps,
    });
    return { worked: false, refusal: 'stopped', stop_unknown: stop.unknown === true,
      scope: `${stop.scope_type || 'global'}:${stop.scope_key || '*'}` };
  }

  const sessionId = sessionIdFor(companyId, now);
  const report = {
    worked: true, agent: AGENT, session_id: sessionId, company_id: companyId,
    day: isoDay(now), max_items: maxItems,
    qualify: null, deadlines: null, ended: null,
    // Said on every report, because this is the number a reader is most likely to mistake for
    // something it is not.
    ai_invocations: 0,
    outbound_actions: 0,
    note: 'This shift made no model call and no outbound action. Consequential work terminates at '
      + 'a held approval, which a human releases.',
  };

  try {
    await registry.registerSession(ctx, {
      sessionId, kind: 'cron', label: 'ABIOZEN AI Commercial Manager', agent: AGENT,
    }, deps);

    report.qualify = await qualifyUnassessed(ctx, { sessionId, assessedBy, capabilities, maxItems, deps });
    report.deadlines = await deadlineWatch(ctx, { sessionId, now, deps });
  } catch (e) {
    report.worked = false;
    report.fault = e.message;
  } finally {
    // In `finally`, because this is what turns an interrupted shift into `unknown` instead of
    // leaving claims held until a lease expires and a later shift quietly takes them over.
    try {
      report.ended = await registry.endSession(ctx, { sessionId, reason: report.fault ? 'faulted' : 'finished' }, deps);
    } catch (e) {
      report.ended = { ok: false, error: e.message };
    }
  }
  return report;
}

module.exports = {
  AGENT, WORKFLOW, DEFAULT_MAX_ITEMS, DEADLINE_WINDOW_DAYS,
  sessionIdFor, stopAffecting, runShift, resolveSoleCompanyForAgent,
  // Exported for the tests, which drive the units directly rather than only through runShift: a
  // unit tested only through the orchestrator is a unit whose refusals are hard to reach.
  qualifyUnassessed, deadlineWatch, summariseAssessment,
};
