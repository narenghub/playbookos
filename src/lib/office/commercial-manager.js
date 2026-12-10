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
//   1. qualify    — opportunities on the board that nobody has assessed get assessed, through the
//                   existing opportunity-tracker. One claim per opportunity.
//   2. deadlines  — current biddable opportunities whose response deadline is inside the window are
//                   collected into one finding, so a founder opening the app sees what is running
//                   out of time rather than a list sorted by when it was harvested.
//   3. inquiries  — buyers who wrote in and have had no answer, ranked by how long they have
//                   waited. The SET is decision-sources.awaitingBuyers; only the ranking is new.
//   4. prospects  — people who replied to an outreach sequence and have not been worked, claimed
//                   and accounted for against the classification their reply already carries.
//   5. follow_ups — open buyer conversations that have gone quiet past the threshold, marked DUE.
//
// Every one is a read, a ranking or an assessment over work that already exists. None invents a
// prospect, a supplier, a quotation or a number. The directive's line — "Do not fabricate customer
// responses, supplier quotations, orders or revenue" — is met by the employee having no capability
// to produce any of those, not by it choosing well.
//
// ── WHAT IS NOT HERE YET, AND WHAT EACH ONE IS WAITING ON ───────────────────
//
// The commercial role the directive describes has functions this employee does not perform, and the
// reason differs by function. Stating them is not a hedge — a reader who assumes the list above is
// the whole role will mis-read the shift's numbers:
//
//   • private-sector discovery, purchasing-contact research, supplier development — these need an
//     external paid lookup (Apollo). They are waiting on expenditure METERING, not on permission:
//     until every path that can spend is inside the governed ledger, a ceiling is a number in a
//     config file rather than a control.
//   • outreach, RFQ and quotation SENDING — waiting on the external-email HOLD, which is a founder
//     release and not a technical gap. Preparing them is in scope; transmitting is not.
//
// So the shift's `ai_invocations: 0` and `outbound_actions: 0` are structural for now, and the five
// units above are what can be done honestly inside that envelope.

'use strict';

const autonomy = require('../autonomy');
const registry = require('./agent-registry');
const tracker = require('./opportunity-tracker');
const decisionSources = require('./decision-sources');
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

// How long a buyer conversation may go quiet before a follow-up is DUE. Seven days is one business
// week: shorter chases a buyer who is still deciding, longer lets a live conversation go cold.
// Note what this does and does not do — it marks a follow-up as due. It does not send one, and
// cannot: see the isolation note in the header.
const FOLLOW_UP_SILENCE_DAYS = 7;

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Why a count could not be taken — distinguished from a count of zero.
 *
 * `counted: 0` means the store was read and holds nothing. `absent` means the table is not there.
 * `unreadable` means the read failed. Collapsing these into 0 is the defect this whole file is
 * careful about: "nothing to do" and "I could not look" are different operational facts, and a
 * report that shows 0 for both tells a founder the office is idle when it may be blind.
 */
function tableState(e) {
  const code = e && e.code;
  if (code === '42P01') return { state: 'absent', detail: 'the table does not exist in this database' };
  if (code === '42703') return { state: 'absent', detail: 'a column this read needs does not exist' };
  return { state: 'unreadable', detail: (e && e.message) || 'the read failed' };
}

/**
 * A row ceiling that is safe to interpolate into SQL.
 *
 * `LIMIT ${maxItems + 1}` is a template interpolation of a PARAMETER, and `maxItems` arrives from a
 * caller. If it ever arrives as a string, `+ 1` CONCATENATES: "25" + 1 is "251", and a crafted
 * string is worse than wrong. The route that accepts it does clamp — but a guard enforced only at
 * one entrance is the defect this repository has already paid for twice (eight agents reaching the
 * model provider around llm.js; two mail transports reaching a provider around the kill switch).
 * So the coercion lives at the point of USE, where no future caller can forget it.
 */
function safeLimit(n, fallback = DEFAULT_MAX_ITEMS) {
  const v = Math.floor(Number(n));
  if (!Number.isFinite(v) || v < 1) return fallback;
  return Math.min(v, 1000);
}

/** Days between two instants, or null when the timestamp cannot be read. */
function daysSince(value, now) {
  if (!value) return null;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return null;
  return Math.floor((now - t) / 86400000);
}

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
 * Work unit 3 — triage the buyers who are waiting.
 *
 * ── THE SET COMES FROM decision-sources, AND THAT IS DELIBERATE ─────────────
 *
 * decision-sources.awaitingBuyers is the ONE definition of "a named person outside the company is
 * waiting" (status `new`, or `human_requested` where the inquiry agent handed one back on purpose).
 * Writing that status filter again here would be a second definition of the same thing — the exact
 * mistake decision-sources' own header records about board.js, and the kind that drifts silently
 * once one side is edited. So the set is taken from the accessor; only the RANKING is new work.
 *
 * Ranking needs columns the accessor does not return (buyer_type, quantity), so those are read for
 * the ids the accessor already chose. Enriching an already-selected set is not re-selecting it.
 */
async function triageWaitingInquiries(ctx, { sessionId, maxItems, now, deps }) {
  const q = deps.query;
  const out = { state: 'counted', waiting: 0, claimed: 0, triaged: 0, overflow: null,
    skipped: [], failed: [], ranked: [] };

  let items;
  try {
    const res = await decisionSources.awaitingBuyers(q);
    items = res.items || [];
    out.overflow = res.note || null;
  } catch (e) {
    return Object.assign(out, tableState(e), { waiting: null });
  }
  out.waiting = items.length;
  if (!items.length) return out;

  // `inquiry:<id>` is the accessor's queue-item id; the inquiry's own id is the suffix.
  const ids = items.map((it) => String(it.id).replace(/^inquiry:/, ''));
  const byId = new Map();
  try {
    const r = await q(
      `SELECT id, buyer_type, quantity_requested, quantity_unit, status, created_at
         FROM inquiries WHERE id = ANY($1)`, [ids]);
    for (const row of r.rows || []) byId.set(String(row.id), row);
  } catch (e) {
    // The set is still known and still reportable; only the ranking detail is lost.
    out.enrichment = tableState(e);
  }

  const ranked = ids.map((id, i) => {
    const row = byId.get(id) || {};
    const item = items[i];
    return {
      id,
      title: item.title || null,
      days_waiting: daysSince(row.created_at || item.created_at, now),
      buyer_type: row.buyer_type || null,
      quantity: row.quantity_requested
        ? `${row.quantity_requested}${row.quantity_unit || ''}` : null,
      handed_back: row.status === 'human_requested',
    };
  }).sort((a, b) => (b.days_waiting ?? -1) - (a.days_waiting ?? -1));
  out.ranked = ranked;

  for (let i = 0; i < Math.min(ranked.length, maxItems); i += 1) {
    const r = ranked[i];
    const claim = await registry.claimWork(ctx, {
      subjectType: 'inquiry', subjectId: r.id, purpose: 'classification',
      window: 'once', sessionId, agent: AGENT,
    }, deps);
    if (!claim.claimed) { out.skipped.push({ id: r.id, reason: claim.reason }); continue; }
    out.claimed += 1;

    try {
      const waited = r.days_waiting === null
        ? 'for an unknown time (its timestamp could not be read)'
        : `${r.days_waiting} day(s)`;
      await registry.settleWork(ctx, {
        subjectType: 'inquiry', subjectId: r.id, purpose: 'classification',
        window: 'once', sessionId, state: 'done',
        finding: `triaged: a buyer has been waiting ${waited}`
          + (r.buyer_type ? `; buyer type ${r.buyer_type}` : '')
          + (r.quantity ? `; asked for ${r.quantity}` : '')
          + (r.handed_back ? '; the inquiry agent handed this back for a person' : '')
          + `; rank ${i + 1} of ${ranked.length} by waiting time`,
        evidence: { inquiry_id: r.id, days_waiting: r.days_waiting, buyer_type: r.buyer_type,
          quantity: r.quantity, handed_back: r.handed_back, rank: i + 1, of: ranked.length },
      }, deps);
      out.triaged += 1;
    } catch (e) {
      out.failed.push({ id: r.id, error: e.message });
    }
  }
  return out;
}

/**
 * Work unit 4 — qualify prospects who replied and have not been worked.
 *
 * `leads` holds people who answered an outreach sequence; in the registry's closed vocabulary that
 * subject is a `prospect` (there is no `lead` type, and inventing one would create a second
 * namespace in which nothing collides — the one failure a duplicate-work guard cannot have).
 *
 * The qualification is a RULE over the classification the reply already carries. It is not a model
 * call and not a judgement this employee invented: HOT/WARM/COLD was set when the reply was
 * ingested. What is new is that each one is claimed, ordered and accounted for.
 */
async function qualifyNewProspects(ctx, { sessionId, maxItems, now, deps }) {
  const q = deps.query;
  const out = { state: 'counted', unworked: 0, claimed: 0, qualified: 0, overflow: null,
    by_class: {}, skipped: [], failed: [] };

  const cap = safeLimit(maxItems);
  let rows;
  try {
    // LIMIT + 1, so an overflow is REPORTED rather than trimming the count invisibly — the
    // discipline decision-sources states in its own header. The bound is `cap`, coerced to an
    // integer by safeLimit, never the raw argument.
    const r = await q(
      `SELECT id, contact_name, company, email, classification, estimated_value, status, created_at
         FROM leads
        WHERE status = 'new'
        ORDER BY created_at ASC
        LIMIT ${cap + 1}`);
    rows = r.rows || [];
  } catch (e) {
    return Object.assign(out, tableState(e), { unworked: null });
  }
  if (rows.length > cap) {
    out.overflow = `more than ${cap} unworked prospects exist — this shift's count is a floor`;
    rows = rows.slice(0, cap);
  }
  out.unworked = rows.length;

  for (const row of rows) {
    const cls = row.classification || 'UNCLASSIFIED';
    out.by_class[cls] = (out.by_class[cls] || 0) + 1;

    const claim = await registry.claimWork(ctx, {
      subjectType: 'prospect', subjectId: String(row.id), purpose: 'classification',
      window: 'once', sessionId, agent: AGENT,
    }, deps);
    if (!claim.claimed) { out.skipped.push({ id: row.id, reason: claim.reason }); continue; }
    out.claimed += 1;

    try {
      const age = daysSince(row.created_at, now);
      const value = Number(row.estimated_value);
      await registry.settleWork(ctx, {
        subjectType: 'prospect', subjectId: String(row.id), purpose: 'classification',
        window: 'once', sessionId, state: 'done',
        finding: `qualified from its own reply classification: ${cls}`
          + (row.company ? ` — ${row.company}` : '')
          + (Number.isFinite(value) && value > 0 ? `; estimated ${value}` : '')
          + (age === null ? '' : `; replied ${age} day(s) ago`)
          + `; next action is a person's decision — this employee cannot contact anyone`,
        evidence: { lead_id: row.id, classification: cls, company: row.company || null,
          estimated_value: Number.isFinite(value) ? value : null, age_days: age },
      }, deps);
      out.qualified += 1;
    } catch (e) {
      out.failed.push({ id: row.id, error: e.message });
    }
  }
  return out;
}

/**
 * Work unit 5 — follow-ups that have come due.
 *
 * ── WHY THE AGE IS COMPUTED IN JAVASCRIPT ───────────────────────────────────
 *
 * `inquiries.last_email_at` is TEXT. Comparing it to a timestamp in SQL would either cast or
 * compare lexicographically, and both are silently wrong the moment one row was written in a
 * different format. So rows are read and aged here, where an unparseable timestamp is NOT counted
 * as due. Fail-closed: declaring a follow-up due on a date nobody could read would put a false
 * item in front of the founder, which is worse than missing one.
 *
 * This marks a follow-up DUE. Sending remains an approval a human releases.
 */
async function followUpsDue(ctx, { sessionId, maxItems, now, deps }) {
  const q = deps.query;
  const out = { state: 'counted', open_conversations: 0, due: 0, claimed: 0, recorded: 0,
    unreadable_timestamps: 0, skipped: [], failed: [], items: [] };

  let rows;
  try {
    const r = await q(
      `SELECT id, buyer_name, buyer_company, status, last_email_at, total_emails_sent, followups_sent
         FROM inquiries
        WHERE status NOT IN ('closed','order_placed')
          AND last_email_at IS NOT NULL
        ORDER BY last_email_at ASC
        LIMIT 500`);
    rows = r.rows || [];
  } catch (e) {
    return Object.assign(out, tableState(e), { open_conversations: null });
  }
  out.open_conversations = rows.length;

  const due = [];
  for (const row of rows) {
    const quiet = daysSince(row.last_email_at, now);
    if (quiet === null) { out.unreadable_timestamps += 1; continue; }
    if (quiet >= FOLLOW_UP_SILENCE_DAYS) due.push({ row, quiet });
  }
  out.due = due.length;
  out.items = due.slice(0, 20).map((d) => ({
    id: d.row.id, who: d.row.buyer_company || d.row.buyer_name || null,
    status: d.row.status || null, quiet_days: d.quiet,
  }));

  for (const d of due.slice(0, maxItems)) {
    const id = String(d.row.id);
    const claim = await registry.claimWork(ctx, {
      // `status_update` and not `follow_up`: a follow_up claim would label a scheduling note as an
      // outbound act, and this employee performs no outbound act. The purpose must describe what
      // was actually done.
      subjectType: 'inquiry', subjectId: id, purpose: 'status_update',
      window: 'day', sessionId, agent: AGENT,
    }, deps);
    if (!claim.claimed) { out.skipped.push({ id, reason: claim.reason }); continue; }
    out.claimed += 1;

    try {
      await registry.settleWork(ctx, {
        subjectType: 'inquiry', subjectId: id, purpose: 'status_update',
        window: 'day', sessionId, state: 'done',
        finding: `follow-up due: no contact for ${d.quiet} day(s) while status is `
          + `${d.row.status || 'unknown'}`
          + (d.row.buyer_company ? ` (${d.row.buyer_company})` : '')
          + `; ${d.row.followups_sent || 0} follow-up(s) already sent. Marked due, not sent.`,
        evidence: { inquiry_id: id, quiet_days: d.quiet, status: d.row.status || null,
          threshold_days: FOLLOW_UP_SILENCE_DAYS,
          total_emails_sent: d.row.total_emails_sent || 0,
          followups_sent: d.row.followups_sent || 0 },
      }, deps);
      out.recorded += 1;
    } catch (e) {
      out.failed.push({ id, error: e.message });
    }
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
    qualify: null, deadlines: null, inquiries: null, prospects: null, follow_ups: null, ended: null,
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

    // Each unit is fault-isolated. A shift that loses one unit should still file the other four:
    // an inquiries table that is absent on one deployment must not cost the founder the federal
    // board's assessment. A unit that throws is recorded as a unit fault — anything it was holding
    // stays held and endSession turns it into `unknown`, which is the honest state.
    const unit = async (name, fn) => {
      // ── THE STOP IS RE-READ BETWEEN UNITS ────
      //
      // runShift checks once before it begins. With two units that was a short window; with five
      // units over as many as 125 items it is a long time to act on a stale answer. A founder
      // pressing stop should be honoured within one unit, not within one shift — so the remaining
      // units are refused, recorded, and NOT reported as having found nothing.
      if (!report.stopped_midshift) {
        const s = await stopAffecting(deps);
        if (s) {
          report.stopped_midshift = `${s.scope_type || 'global'}:${s.scope_key || '*'}`;
          autonomy.recordRefusal({
            stop: s, what: `${AGENT}: remaining units refused mid-shift`,
            detail: `a stop appeared after the shift began; refused at unit ${name}`
              + (s.unknown ? ' (kill state unreadable — treated as stopped)' : ''),
            deps,
          });
        }
      }
      if (report.stopped_midshift) {
        report[name] = { state: 'skipped_stopped', detail: `a stop applies to ${report.stopped_midshift}` };
        return;
      }
      try { report[name] = await fn(); } catch (e) {
        report[name] = { state: 'unreadable', detail: e.message, unit_fault: true };
        (report.unit_faults = report.unit_faults || []).push({ unit: name, error: e.message });
      }
    };

    await unit('qualify', () => qualifyUnassessed(ctx, { sessionId, assessedBy, capabilities, maxItems, deps }));
    await unit('deadlines', () => deadlineWatch(ctx, { sessionId, now, deps }));
    await unit('inquiries', () => triageWaitingInquiries(ctx, { sessionId, maxItems, now, deps }));
    await unit('prospects', () => qualifyNewProspects(ctx, { sessionId, maxItems, now, deps }));
    await unit('follow_ups', () => followUpsDue(ctx, { sessionId, maxItems, now, deps }));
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
  AGENT, WORKFLOW, DEFAULT_MAX_ITEMS, DEADLINE_WINDOW_DAYS, FOLLOW_UP_SILENCE_DAYS,
  sessionIdFor, stopAffecting, runShift, resolveSoleCompanyForAgent, safeLimit,
  // Exported for the tests, which drive the units directly rather than only through runShift: a
  // unit tested only through the orchestrator is a unit whose refusals are hard to reach.
  qualifyUnassessed, deadlineWatch, summariseAssessment,
  triageWaitingInquiries, qualifyNewProspects, followUpsDue, tableState, daysSince,
};
