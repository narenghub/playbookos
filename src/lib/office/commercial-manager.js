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
// Single-sourced in commercial-thresholds.js: the human worklist uses the same figures, and two
// copies of "seven days" are two chances to drift.
const { FOLLOW_UP_SILENCE_DAYS, PROSPECT_FLOOR } = require('./commercial-thresholds');

// How thin the commercial queue may get before the employee asks for more work rather than idling.
//
// Five is chosen so the request arrives while there is still something to do: a floor of zero means
// discovery is requested only once the office has already run dry, and the shift interval plus a
// discovery run is hours of idleness. 38 hours of live shifts showed exactly that shape — the
// federal board went 214 → 0 and the employee then reported zeros for three consecutive shifts
// with no mechanism to ask for anything else.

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
 *
 * SCOPES ARE AN OBJECT KEYED BY TYPE, NOT A LIST OF ROWS. This passed an array of
 * {scope_type, scope_key}; matchStop reads scopes[type], which on an array is undefined, so an agent
 * or workflow stop never matched. It also asked as read-only, and read-only honours capability stops
 * alone, so a global stop was ignored too. Found 2026-12-23. The default is now consequential: a stop
 * that names this employee, or everything, ends the shift, and an unreadable kill state refuses it.
 *
 * The COMPANY scope is deliberately absent. A company hold is an instruction about acting on the
 * outside world, and this employee structurally cannot (check-commercial-manager-isolation.js).
 */
async function stopAffecting(deps, { consequential = true } = {}) {
  return autonomy.checkStopped({ agent: AGENT, workflow: WORKFLOW }, { consequential, deps });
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
  // ── WHY THERE IS NO `unworked` FIELD ────
  //
  // This reported `unworked` as the count of rows with status='new', and 38 hours of live shifts
  // showed why that was wrong: the same four prospects were qualified once and then reported as
  // "4 unworked" on every shift afterwards. The behaviour was right — the claim ledger refused the
  // repeat work each time — but the NUMBER said the office had four untouched prospects when it had
  // none.
  //
  // It is not fixed by writing to leads.status. That column is another system's state machine
  // (src/lib/outreach/registry.js: "leads.status ALREADY IS an outreach lifecycle — new → contacted
  // → qualified → closed"), and sales-agent.js groups the sales pipeline by it. Advancing it here
  // would silently move someone else's funnel.
  //
  // So the fields now say exactly what they measure, and the loop already knew all of it:
  // `considered` is how many status='new' rows were read, `already_worked` is how many of those the
  // claim ledger refused because this employee had done them, and `qualified` is new work.
  const out = { state: 'counted', considered: 0, already_worked: 0, claimed: 0, qualified: 0,
    overflow: null, by_class: {}, skipped: [], failed: [] };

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
    return Object.assign(out, tableState(e), { considered: null });
  }
  if (rows.length > cap) {
    out.overflow = `more than ${cap} unworked prospects exist — this shift's count is a floor`;
    rows = rows.slice(0, cap);
  }
  out.considered = rows.length;

  for (const row of rows) {
    const cls = row.classification || 'UNCLASSIFIED';
    out.by_class[cls] = (out.by_class[cls] || 0) + 1;

    const claim = await registry.claimWork(ctx, {
      subjectType: 'prospect', subjectId: String(row.id), purpose: 'classification',
      window: 'once', sessionId, agent: AGENT,
    }, deps);
    if (!claim.claimed) {
      out.skipped.push({ id: row.id, reason: claim.reason });
      // `already_done` is the duplicate-work guard refusing a repeat, which is the whole reason
      // this count exists. Any other refusal (held elsewhere, unreadable) is NOT "already worked".
      if (claim.reason === 'already_done') out.already_worked += 1;
      continue;
    }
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
 * Work unit 6 — when the queue runs thin, ask for more work.
 *
 * ── WHY THIS ONLY REQUESTS, AND NEVER RUNS DISCOVERY ITSELF ─────────────────
 *
 * Discovery costs money: Clinical Demand Intelligence calls a model to classify studies and infer
 * molecules. This module's whole guarantee is that no model client and no transport is REACHABLE
 * from it — scripts/check-commercial-manager-isolation.js walks the require graph and fails the
 * build if one appears. Calling the discovery orchestrator from here would break that, and the
 * guarantee is worth more than the convenience: it is what makes "this employee cannot spend" a
 * property of the code rather than a promise.
 *
 * So the division is deliberate. This unit MEASURES the queue and RECORDS a request. The cron
 * wrapper in server.js — which is outside the isolation boundary and already governed by the
 * aggregate expenditure pool — is what actually spends. The employee asks; a governed path pays.
 *
 * ── IT MEASURES NOTHING TWICE ───────────────────────────────────────────────
 *
 * The three commercial units have already counted the queue this shift, so this reads their results
 * rather than issuing its own queries. A second count would be a second definition of "the queue",
 * and the two would drift.
 *
 * ── AN UNMEASURABLE QUEUE DOES NOT REQUEST ──────────────────────────────────
 *
 * If any contributing unit reported `absent` or `unreadable`, the depth is UNKNOWN and no request
 * is made. The alternative fails the wrong way: spending money because a table could not be read
 * is worse than staying idle for one shift and saying so.
 */
async function replenishPipeline(ctx, { sessionId, now, report, floor = PROSPECT_FLOOR, deps }) {
  const out = { state: 'counted', floor, actionable: 0, requested: false, reason: null,
    contributions: {} };

  // Only `counted` units contribute. A unit that could not read its store makes the total unknown.
  // ── WHAT COUNTS AS WORK ALREADY IN HAND ──────────────────────────────────
  //
  // `demand_pipeline` is the fourth part, and leaving it out was a real incoherence rather than an
  // omission of detail: the discovery pipeline writes held drafts into research_outreach, and this
  // unit decides whether to ask for MORE discovery. Counting only the sales tables meant twenty-five
  // prepared pitches could be sitting unworked while this looked at a floor of five, saw nothing,
  // and requested another paid run — spending the founder's budget to find prospects it already had.
  //
  // It runs after `demand_pipeline` in the shift (checked, not assumed), so that unit's report is
  // populated by the time this reads it.
  const parts = [
    ['prospects', report.prospects, (u) => Math.max(0, (u.considered || 0) - (u.already_worked || 0))],
    ['inquiries', report.inquiries, (u) => u.waiting || 0],
    ['follow_ups', report.follow_ups, (u) => u.due || 0],
    // `absentIsZero`: the research-intelligence area is not installed in every environment, and
    // demandPipelineReport says `absent` when it has never been migrated. That is a KNOWN zero —
    // an area that does not exist holds no drafts — and treating it as unknown would make this unit
    // refuse to request discovery for ever in exactly the environments that most need it. An
    // UNREADABLE pipeline is still unknown and still blocks, which is the distinction that matters.
    ['demand_pipeline', report.demand_pipeline, (u) => u.drafts_held || 0, { absentIsZero: true }],
  ];
  const unknown = [];
  let actionable = 0;
  for (const [name, unit, measure, opts] of parts) {
    const st = (unit && unit.state) || 'missing';
    if (st !== 'counted') {
      if (opts && opts.absentIsZero && st === 'absent') {
        out.contributions[name] = 0;
        continue;
      }
      unknown.push(`${name}:${st}`);
      continue;
    }
    const n = measure(unit);
    out.contributions[name] = n;
    actionable += n;
  }
  out.actionable = actionable;

  if (unknown.length) {
    return Object.assign(out, { state: 'unreadable', requested: false,
      reason: `queue depth unknown (${unknown.join(', ')}) — refusing to request paid discovery on `
        + 'a number nobody could measure' });
  }

  if (actionable >= floor) {
    out.reason = `${actionable} actionable item(s) at or above the floor of ${floor}`;
    return out;
  }

  // ONE REQUEST PER DAY. The `day` window is the duplicate guard: a thin queue on three shifts in
  // one day is one request, not three discovery runs. `research` is a re-executable purpose, so
  // tomorrow's shift may ask again.
  const claim = await registry.claimWork(ctx, {
    subjectType: 'company', subjectId: ctx.companyId, purpose: 'research',
    window: 'day', sessionId, agent: AGENT,
  }, deps);
  if (!claim.claimed) {
    out.reason = claim.reason === 'already_done'
      ? 'discovery already requested today — not requesting a second run'
      : `replenishment claim refused: ${claim.reason}`;
    return out;
  }

  try {
    await registry.settleWork(ctx, {
      subjectType: 'company', subjectId: ctx.companyId, purpose: 'research',
      window: 'day', sessionId, state: 'done',
      finding: `commercial queue is thin — ${actionable} actionable item(s) against a floor of `
        + `${floor}; governed pharmaceutical discovery requested. This employee does not run it: `
        + 'it cannot reach a model client, so a governed path spends and this is the request.',
      evidence: { actionable, floor, contributions: out.contributions,
        requested_capability: 'clinical-demand-intelligence' },
    }, deps);
    out.requested = true;
    out.reason = `queue below floor — discovery requested (${actionable} < ${floor})`;
  } catch (e) {
    // The claim stays held and endSession turns it into `unknown`, so nobody reads this as a clean
    // "no request needed".
    out.reason = `request could not be recorded: ${e.message}`;
  }
  return out;
}

/**
 * Work unit 7 — the last link in the chain: notice what the demand pipeline produced.
 *
 * WHY THIS IS NOT REDUNDANT WITH THE PIPELINE ITSELF. The pipeline resolves a sponsor,
 * enriches its contacts and drafts a HELD email into research_outreach. If nothing then
 * surfaces those drafts, they sit in a table that only someone opening that one study's
 * page would ever see — the same "it stays on a dashboard" problem the pipeline was
 * built to solve, moved one step later. A draft nobody is told about is not prepared
 * work; it is a row.
 *
 * READ-ONLY, AND STRUCTURALLY SO. This counts rows. It does not require the pipeline
 * module, and it must never start doing so: the pipeline reaches Apollo over HTTPS and
 * spends model tokens, and scripts/check-commercial-manager-isolation.js walks this
 * employee's transitive require graph and fails the build if an HTTP client or a model
 * client becomes reachable from it. The employee reports on work that a module it
 * cannot reach performed.
 *
 * Claimed once per DAY under `company`/`enrich` — a free triple (deadlineWatch holds
 * company/status_update, replenishPipeline holds company/research), so three shifts in
 * one day file one report rather than three identical ones.
 */
async function demandPipelineReport(ctx, { sessionId, now, deps }) {
  const out = { state: 'counted', drafts_held: null, awaiting_pick: null,
    organizations: null, claimed: false, reason: null };

  // Two counts in one statement so they cannot disagree about the moment they describe.
  // `awaiting_pick` is the pipeline's remaining work: a study with something pitchable
  // and no resolved organization — which is either queued for the founder's pick or
  // simply not reached yet. The two are indistinguishable from here BY DESIGN, because
  // a read-only unit cannot tell "the rule declined to guess" from "the run hit its
  // fuse", and inventing a distinction it cannot measure would be worse than naming
  // the total honestly.
  // `drafts_held` IS COMPANY-SCOPED AND THE OTHER TWO ARE NOT, DELIBERATELY.
  //
  // A draft is a commercial act with an author company, and this number feeds the decision to spend
  // money on more discovery — counting another company's pitches as work in hand would suppress a
  // run this company needs, or justify one it does not. `organizations` and `awaiting_pick` count
  // the GLOBAL directory and the public study registry, which are shared by design: there is no
  // per-company number to report for them, and pretending otherwise would be the fabrication.
  const SQL = `
    SELECT (SELECT COUNT(*)::int FROM research_outreach WHERE company_id = $1) AS drafts_held,
           (SELECT COUNT(*)::int FROM research_organizations)             AS organizations,
           (SELECT COUNT(DISTINCT cs.id)::int
              FROM clinical_studies cs
              JOIN study_molecules sm ON sm.study_id = cs.id
             WHERE cs.resolved_organization_id IS NULL
               AND cs.lead_sponsor_name IS NOT NULL AND cs.lead_sponsor_name <> ''
               AND sm.catalog_match_status IN ('catalog_match','sourcing_opportunity')) AS awaiting_pick`;

  let row;
  try {
    const r = await deps.query(SQL, [ctx.companyId]);
    row = (r.rows && r.rows[0]) || {};
  } catch (e) {
    // absent means the research-intelligence area has never been migrated here, which
    // is a legitimate state for an environment that does not run it. unreadable means
    // the question could not be asked. Neither is zero.
    // Spread, not `state: tableState(e)` — tableState returns { state, detail }, and
    // assigning the whole object to `state` would make this the one unit whose state
    // is not a string. The cron log prints unit.state, so that reads as
    // `demand_pipeline=[object Object]` in the line a founder actually sees.
    return Object.assign(out, tableState(e),
      { drafts_held: null, awaiting_pick: null, organizations: null });
  }

  out.drafts_held = row.drafts_held;
  out.organizations = row.organizations;
  out.awaiting_pick = row.awaiting_pick;

  // Nothing to file when the pipeline has produced nothing yet. A claim and a finding
  // for "there is nothing" would fill the work log with daily non-events.
  if (!row.drafts_held && !row.awaiting_pick) {
    out.reason = 'the demand pipeline has produced nothing to report yet';
    return out;
  }

  const claim = await registry.claimWork(ctx, {
    subjectType: 'company', subjectId: ctx.companyId, purpose: 'enrich',
    window: 'day', sessionId, agent: AGENT,
  }, deps);
  if (!claim.claimed) {
    out.reason = claim.reason === 'already_done'
      ? 'demand-pipeline report already filed today'
      : `report claim refused: ${claim.reason}`;
    return out;
  }
  out.claimed = true;

  try {
    await registry.settleWork(ctx, {
      subjectType: 'company', subjectId: ctx.companyId, purpose: 'enrich',
      window: 'day', sessionId, state: 'done',
      finding: `${row.drafts_held} outreach draft(s) are prepared and HELD against `
        + `${row.organizations} resolved organization(s); ${row.awaiting_pick} discovered study(ies) `
        + 'still have no organization and are waiting to be worked or picked. Nothing has been sent: '
        + 'releasing a draft is a human act.',
      evidence: { drafts_held: row.drafts_held, organizations: row.organizations,
        awaiting_pick: row.awaiting_pick, produced_by: 'abiozen-demand-pipeline' },
    }, deps);
  } catch (e) {
    out.reason = `report could not be filed: ${e.message}`;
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
    // ── WHAT THIS MESSAGE USED TO SAY, AND WHY IT WAS CORRECTED ────────────
    //
    // It read "there is no agent-to-company mapping". That was true when written and has not been
    // true since `agent_company_assignments` and `financial-ownership.resolveCompanyForAgent`
    // landed: a mapping table, an FK to companies, an `active` flag, an idempotent writer and a
    // resolver that consults the mapping FIRST and falls back here only for an UNMAPPED agent.
    //
    // The code was right and the sentence was wrong, which is the more dangerous way round. On
    // 2026-12-17 this text was read as evidence that the capability did not exist and reported to
    // the owner as a missing capability, twice, while the capability sat one module away with gate
    // coverage in check-commercial-chain-db.js. A refusal is the thing an operator reads when they
    // are already confused; it does not get to describe the system inaccurately.
    //
    // So this now says what is actually true: a mapping exists, THIS agent has none, and the fix
    // is to map it rather than to build anything.
    return { refusal: 'ambiguous_company',
      detail: `${rows.length} active companies are active and this caller resolved by the `
        + 'sole-company rule, which cannot choose between them. Map the agent in '
        + 'agent_company_assignments (financial-ownership.assignAgentToCompany) and resolve through '
        + 'resolveCompanyForAgent, which honours that mapping. Refusing rather than picking one.' };
  }
  return { companyId: rows[0].id };
}

/**
 * Work one shift. Never throws for a refusal; a thrown error is a fault in the employee itself.
 *
 * Returns a report. `worked: false` with a `refusal` is a legitimate outcome and the common one
 * while a stop is in force.
 */
/**
 * Work unit 8 — give the work to a person.
 *
 * "The AI COO must automatically assign qualified opportunities to eligible human employees based on
 *  configured responsibilities and workload. Where no eligible employee exists, create an explicit
 *  unassigned-work exception and escalate it."
 *
 * The decision itself is in assignment-rule.js (pure) and the orchestration in auto-assign.js; this
 * is the shift's hook into them. It builds the worklist first because the worklist IS the list of
 * commercial work a person could be given — reconstructing that list here would mean two
 * definitions of "what needs doing" that drift.
 *
 * REQUIRED LAZILY, and that is not an accident. check-commercial-manager-isolation.js walks this
 * module's transitive require graph and fails the build if an HTTP or model client becomes reachable
 * from it; the worklist reads the database and nothing else, but keeping the require inside the
 * function means a future import there cannot quietly widen this employee's reach at module load.
 */
async function assignWork(ctx, { now, deps }) {
  const { buildWorklist } = require('./worklist');
  const { autoAssign } = require('./auto-assign');
  const at = now instanceof Date ? now : new Date(now);

  const worklist = await buildWorklist(ctx, { now: at, deps });
  // An unreadable worklist is not an empty one: assigning from a partial list would leave real work
  // unassigned while reporting success.
  if (!worklist || !Array.isArray(worklist.items)) {
    return { state: 'unreadable', detail: 'the worklist could not be built, so nothing was assigned' };
  }
  // ── ESCALATION NEEDS A RUN, AND ONE IS OPENED ONLY IF THERE IS SOMETHING TO ESCALATE ──
  //
  // office_exceptions.run_id is NOT NULL, so an unassigned-work exception has to be attributable to
  // a run. This employee does not otherwise open agent runs, so the run is opened LAZILY — on the
  // happy path (everything assigned) no run is created at all, which keeps the ledger free of a row
  // per shift saying nothing happened.
  //
  // The intent key carries the MINUTE. beginObjectiveRun's default key is day-scoped and
  // uq_agent_runs_one_active declines a second run of the same workflow against the same objective
  // on the same day — three shifts a day would mean the second and third could never escalate.
  const escalate = async ({ id, reason, source, severity, slaHours }) => {
    const { beginObjectiveRun } = (deps && deps.run) || require('./run');
    // `../run-ledger`, and it is a FACTORY. The first version said `require('./run-ledger')` and
    // called `.finish` on the module — two bugs that would each have thrown MODULE_NOT_FOUND or
    // "finish is not a function" the first time an escalation fired. The isolation check caught it
    // by failing closed on a specifier it could not resolve, which is the whole point of that rule.
    // This mirrors demand-pipeline/index.js and execute.js, the callers that already do it.
    const L = (deps && deps.ledger)
      || require('../run-ledger').ledger({ query: (deps && deps.query) || undefined });
    const SCOPE = (deps && deps.scope) || require('./scope');
    // listObjectives is (ctx, deps) — TWO arguments. The first version passed an options object as
    // the second, so `deps` was that object, `deps.query` was undefined, and the read fell through
    // to the real pool instead of the injected one. Against a test cluster that is an
    // ECONNREFUSED; in production it would have been a silent cross-wire. Status is filtered here
    // because the accessor returns them all.
    // ALREADY ON THE QUEUE? THEN OPEN NO RUN AT ALL.
    //
    // Checked BEFORE the run, not after the insert fails. Relying on the 23505 means a run is
    // opened and immediately wasted on every pass for as long as the gap persists — three rows a
    // day in the ledger, each saying nothing, in the table the recovery sweep reads.
    const open = await SCOPE.listOpenExceptions(ctx, deps);
    if ((open || []).some((x) => x.id === id)) return { already_open: true };

    const objectives = await SCOPE.listObjectives(ctx, deps);
    const objective = (objectives || []).find((o) => o.status === 'active');
    if (!objective) {
      throw new Error('no active objective, so an exception cannot be attributed to a run — '
        + 'create and activate an objective for this company');
    }
    const slot = `${at.toISOString().slice(0, 16)}`;
    const begun = await beginObjectiveRun({
      objectiveId: objective.id, trigger: 'schedule', workflow: 'assign-work', agent: AGENT,
      intentKey: `assign-escalation-${objective.id}-${slot}`,
    }, deps);
    const runId = begun && (begun.runId || begun.run_id);
    if (!runId) throw new Error(`a run could not be opened: ${(begun && begun.refusal) || 'unknown'}`);
    try {
      // CREATED → RUNNING → SUCCEEDED. beginObjectiveRun leaves the run CREATED, and the state
      // machine refuses CREATED straight to SUCCEEDED — the ledger logs the refusal without
      // throwing, so the first version left every escalation run sitting in CREATED, which is
      // exactly what the recovery sweep treats as hung.
      await L.startRun(runId);
      await SCOPE.openException(Object.freeze({ ...ctx, objectiveId: objective.id, runId }),
        { id, runId, source, reason, severity, slaHours }, deps);
      await L.finish(runId, {});
    } catch (e) {
      // The run is finished on BOTH paths: a non-terminal run is what the recovery sweep treats as
      // hung, and leaving one behind would block the next escalation through the active-run index.
      try { await L.finish(runId, { error: e.message }); } catch (_) { /* best effort */ }
      throw e;
    }
  };

  const res = await autoAssign(ctx, { worklist, actor: AGENT, now: at, escalate, deps });
  // A FAILED ESCALATION IS REPORTED, NOT COUNTED AS ZERO.
  //
  // The first version returned only `exceptions_opened`, so an escalation that threw looked
  // identical to a shift with nothing to escalate — and that is precisely how the two require bugs
  // above survived their first real run: the number said 0 and the reason was discarded. The
  // failures are now named in the report a person reads.
  const failedEscalations = res.exceptions.filter((e) => e.state === 'failed');
  return {
    state: failedEscalations.length ? 'partial' : res.state,
    assigned: res.assigned.length,
    unassignable: res.unassignable.length,
    exceptions_opened: res.exceptions.filter((e) => e.state === 'opened').length,
    exceptions_already_open: res.exceptions.filter((e) => e.state === 'already_open').length,
    escalation_failures: failedEscalations.map((e) => ({ category: e.category, error: e.error })),
    directory_size: res.directory_size,
    considered: res.considered_items,
    detail: res.error
      || (failedEscalations.length
        ? `${failedEscalations.length} unassigned-work gap(s) could NOT be escalated: `
          + failedEscalations.map((e) => `${e.category}: ${e.error}`).join('; ')
        : null),
    owners: res.assigned.map((a) => ({ item: a.id, owner: a.owner })),
  };
}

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
    qualify: null, deadlines: null, inquiries: null, prospects: null, follow_ups: null,
    replenish: null, demand_pipeline: null, ended: null,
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
    // The chain's last link: report what the demand pipeline produced. Read-only, and
    // placed before replenish because replenish must stay last — it reads the other
    // units' results rather than counting anything itself.
    await unit('demand_pipeline', () => demandPipelineReport(ctx, { sessionId, now, deps }));
    // LAST, because it reads the three units above rather than counting the queue again.
    await unit('replenish', () => replenishPipeline(ctx, { sessionId, now, report, deps }));
    // AFTER replenish, and after everything that creates work: assignment is the step that gives a
    // piece of commercial work to a named person, so it must run once the shift has finished
    // producing work rather than part-way through and miss what the later units made.
    await unit('assign', () => assignWork(ctx, { now, deps }));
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
  qualifyUnassessed, deadlineWatch, summariseAssessment, replenishPipeline, PROSPECT_FLOOR, assignWork,
  triageWaitingInquiries, qualifyNewProspects, followUpsDue, tableState, daysSince,
  demandPipelineReport,
};
