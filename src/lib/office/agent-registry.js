// ── WHO IS WORKING, ON WHAT, RIGHT NOW ──────────────────────────────────────
//
// Phase B Track B: "Persistent agent and session registry ... Shared business context ...
// Duplicate-work prevention ... Prevent duplicate work, duplicate customer outreach and duplicate
// external transactions."
//
// ── WHAT THIS IS NOT, AND WHY THAT MATTERS MOST ─────────────────────────────
//
// It is NOT a task queue, NOT a lease on a task, and NOT a worker identity system. Those exist:
// `src/lib/worker/leases.js` on feat/m7-mac-mini-worker already implements enqueue/claim/heartbeat/
// submitResult/cancel, abandoned-lease reflection and re-attempt eligibility, with the kill switch
// consulted at claim, heartbeat AND result. Its own header calls a second implementation of run
// identity "the duplicate-governance mistake the owner's instruction forbids". Building another
// here would be exactly that.
//
// This module covers the part none of that covers: a task queue arbitrates WHO RUNS A TASK ROW.
// It cannot stop two different agents, in two different processes, from independently deciding to
// research the same prospect or email the same supplier twice in one day — because those are two
// legitimately different task rows aimed at the same real-world SUBJECT.
//
// So the unit here is the subject and the purpose, not the task:
//
//     (company, subject_type, subject_id, purpose, window)
//
// "outreach to supplier S, today" is claimable once. "research prospect P, ever" is claimable
// once. Both are expressible because the window is part of the key.
//
// ── THE RULE THAT COST THE MOST, BORROWED RATHER THAN RELEARNED ─────────────
//
// leases.js records it: *"Do not assume expired leases mean a task is safe to execute again. An
// expired lease does NOT mean the work did not happen. It means nobody knows whether it did."*
//
// That is far more dangerous for an external action than for a computation. A re-run of a research
// task costs pennies; a re-run of an outreach email is a second email to a real person, and the
// recipient cannot be told it was a retry. So an expired claim does NOT become available again. It
// becomes `unknown`, and `unknown` IS NOT CLAIMABLE — it requires `resolveUnknown()`, which demands
// a stated finding. The default outcome of uncertainty is that nobody acts, not that everybody may.
//
// ── WHY THE CLAIM IS ONE STATEMENT ──────────────────────────────────────────
//
// A read-then-write cannot arbitrate between two concurrent agents: both read "unclaimed" and both
// proceed. So the claim is a single conditional UPSERT whose WHERE clause carries every condition
// under which an existing row may be taken over, and the database decides. Same reasoning, and the
// same shape, as the atomic usage accounting in autonomy-policy.js.
//
// ── SHARED BUSINESS CONTEXT ─────────────────────────────────────────────────
//
// `contextForSubject()` answers "what has this office already done about this subject, and what did
// it find" from the claim history. That is deliberately thin: the authoritative business records
// live in ABIOZEN and in the office kernel, and a second store of customer or supplier facts would
// be the CRM the founder forbade rebuilding. What was missing was not the facts — it was knowing
// that somebody had already acted on them.
'use strict';

const crypto = require('crypto');
const { assertContext } = require('./context');
const autonomy = require('../autonomy');

// K8: an operator must be able to halt coordinated work by name. A scope key nobody registers
// matches nothing for ever while looking like protection.
autonomy.registerScopes({
  agents: ['agent-registry'],
  workflows: ['work-coordination'],
});

const SESSION_KINDS = Object.freeze(['claude_code', 'worker', 'cron', 'agent', 'human']);

// Closed vocabularies. A typo in a subject_type would silently create a second namespace in which
// nothing collides — which is the one failure mode a duplicate-work guard cannot have.
const SUBJECT_TYPES = Object.freeze([
  'prospect', 'customer', 'supplier', 'inquiry', 'order', 'quotation', 'opportunity', 'company',
]);
const PURPOSES = Object.freeze([
  'research', 'enrich', 'outreach', 'follow_up', 'rfq', 'sourcing', 'quotation', 'status_update',
  'classification',
]);

// ── IS RUNNING IT TWICE HARMLESS? ───────────────────────────────────────────
//
// Ported from M7's worker/task-types.js (owner authorization 2026-12-09 §1: "Reuse the pure
// re-executability mechanism within the existing agent registry"). The module itself was NOT
// ported: its require closure reaches the whole worker credential authority, which the same
// directive forbids. What is taken is the rule and a pure function over it.
//
// The rule, in M7's own words:
//
//   "Whether re-running is safe is a property of the WORK, not of the lease, and only the work can
//   declare it. Default is FALSE for anything not stated. A type that forgets to declare it is
//   treated as unsafe to repeat, which is the failure in the harmless direction."
//
// ── WHY THIS REGISTRY NEEDED IT ─────────────────────────────────────────────
//
// resolveUnknown already required a named human and a finding, which is the "somebody must own
// accepting the uncertainty" half. But it accepted `outcome: 'released'` — meaning "it did not
// happen, and may be redone" — for ANY purpose. So an `outreach` claim whose outcome nobody knows
// could be released back to available and picked up by the next shift, which is one email becoming
// two. The registry could not tell `research` from `outreach`, and they are not remotely the same
// risk.
//
// Owner directive §3/§6: "Retries must not create duplicate emails or external transactions. An
// ambiguous provider response requires reconciliation rather than automatic retransmission."
//
// TRUE means a second attempt produces the same effect, not merely that it is cheap. Anything that
// transmits, or that writes a record somebody downstream treats as new, is FALSE — and `enrich` is
// FALSE because whether it upserts or appends depends on the writer, and an unknown answer there
// resolves to the cautious one.
const REEXECUTABLE = Object.freeze({
  research: true,          // reading and searching; the same research twice is the same research
  sourcing: true,          // likewise: a survey of suppliers, not a message to one
  classification: true,    // an assessment overwrites with the same verdict
  status_update: true,     // a report run twice is the same report; there is no record to duplicate
  outreach: false,         // transmits
  follow_up: false,        // transmits
  rfq: false,              // transmits a letter a supplier will read
  quotation: false,        // produces a record a customer may be shown; a second is a second quote
  enrich: false,           // may append rather than upsert; unknown resolves to the cautious answer
});

const CLAIM_STATES = Object.freeze(['held', 'done', 'unknown', 'released']);

const DEFAULT_LEASE_MS = 15 * 60 * 1000;
const SESSION_STALE_MS = 10 * 60 * 1000;

const DDL = [
  // Not kernel tables, so not under K1 scope discipline — which is why this module is their single
  // accessor. The names appear nowhere else, and every statement below carries the company
  // predicate from the resolved context, so a caller cannot forget it because a caller never
  // writes it.
  `CREATE TABLE IF NOT EXISTS office_agent_sessions (
     session_id   TEXT PRIMARY KEY,
     company_id   TEXT NOT NULL REFERENCES companies(id),
     kind         TEXT NOT NULL,
     label        TEXT,
     agent        TEXT,
     objective_id TEXT,
     started_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     ended_at     TIMESTAMPTZ,
     end_reason   TEXT,
     CONSTRAINT office_agent_sessions_kind_check
       CHECK (kind IN ('claude_code','worker','cron','agent','human'))
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_agent_sessions_live
     ON office_agent_sessions (company_id, ended_at, last_seen_at DESC)`,

  // The window is PART OF THE KEY. "once ever" and "once today" are then both expressible without
  // a second table and without a rule in code that somebody can forget to apply.
  `CREATE TABLE IF NOT EXISTS office_work_claims (
     company_id   TEXT NOT NULL REFERENCES companies(id),
     subject_type TEXT NOT NULL,
     subject_id   TEXT NOT NULL,
     purpose      TEXT NOT NULL,
     window_key   TEXT NOT NULL,
     session_id   TEXT NOT NULL,
     agent        TEXT,
     state        TEXT NOT NULL DEFAULT 'held',
     claimed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     expires_at   TIMESTAMPTZ NOT NULL,
     settled_at   TIMESTAMPTZ,
     finding      TEXT,
     evidence     JSONB,
     PRIMARY KEY (company_id, subject_type, subject_id, purpose, window_key),
     CONSTRAINT office_work_claims_state_check
       CHECK (state IN ('held','done','unknown','released'))
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_work_claims_session
     ON office_work_claims (company_id, session_id, state)`,
  `CREATE INDEX IF NOT EXISTS idx_office_work_claims_subject
     ON office_work_claims (company_id, subject_type, subject_id, claimed_at DESC)`,

  // Append-only. A claim row is overwritten as work progresses; the history of who did what to a
  // subject must survive that, or "has anyone contacted this supplier before" becomes unanswerable
  // the moment a second claim is made.
  `CREATE TABLE IF NOT EXISTS office_work_events (
     id           BIGSERIAL PRIMARY KEY,
     at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     company_id   TEXT NOT NULL,
     subject_type TEXT,
     subject_id   TEXT,
     purpose      TEXT,
     window_key   TEXT,
     session_id   TEXT,
     agent        TEXT,
     outcome      TEXT NOT NULL,
     detail       TEXT,
     evidence     JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_work_events_subject
     ON office_work_events (company_id, subject_type, subject_id, at DESC)`,
];

async function migrateAgentRegistry(deps = {}) {
  const query = (deps && deps.query) || require('../db').query;
  for (const stmt of DDL) await query(stmt);
  return { statements: DDL.length };
}

const q = (deps) => (deps && deps.query) || require('../db').query;
const clock = (deps) => (deps && deps.now ? deps.now() : Date.now());

const dayWindow = (now) => `day:${new Date(now).toISOString().slice(0, 10)}`;
const ONCE = 'once';

function windowKey(spec, now) {
  if (!spec || spec === ONCE) return ONCE;
  if (spec === 'day') return dayWindow(now);
  if (/^day:\d{4}-\d{2}-\d{2}$/.test(spec)) return spec;
  return null;
}

async function logWork(ctx, row, deps) {
  // Evidence is best-effort; a verdict never depends on it. But note what is NOT best-effort: the
  // claim itself. A failure to log leaves the claim standing, which is the safe direction.
  try {
    await q(deps)(
      `INSERT INTO office_work_events
         (company_id, subject_type, subject_id, purpose, window_key, session_id, agent, outcome, detail, evidence)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [ctx.companyId, row.subject_type || null, row.subject_id || null, row.purpose || null,
        row.window_key || null, row.session_id || null, row.agent || null, row.outcome,
        row.detail || null, row.evidence ? JSON.stringify(row.evidence) : null]
    );
  } catch (_) { /* deliberate */ }
}

// ── SESSIONS ────────────────────────────────────────────────────────────────

function newSessionId(kind, label) {
  const h = crypto.randomBytes(6).toString('hex');
  return `${kind}-${String(label || 'unnamed').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}-${h}`;
}

async function registerSession(ctx, { sessionId, kind, label = null, agent = null, objectiveId = null }, deps = {}) {
  assertContext(ctx);
  if (!SESSION_KINDS.includes(kind)) {
    throw new Error(`registerSession: kind must be one of ${SESSION_KINDS.join(', ')}`);
  }
  const id = sessionId || newSessionId(kind, label || agent);
  // Re-registering the same id is a heartbeat, not an error: a worker that restarts with a stable
  // identity must not be forced to invent a new one, and a session that cannot re-register would
  // silently stop appearing in "who is working".
  const res = await q(deps)(
    `INSERT INTO office_agent_sessions (session_id, company_id, kind, label, agent, objective_id)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (session_id) DO UPDATE
       SET last_seen_at = NOW(), ended_at = NULL, end_reason = NULL,
           label = COALESCE(EXCLUDED.label, office_agent_sessions.label),
           objective_id = COALESCE(EXCLUDED.objective_id, office_agent_sessions.objective_id)
       WHERE office_agent_sessions.company_id = $2
     RETURNING session_id, company_id, kind, started_at`,
    [id, ctx.companyId, kind, label, agent, objectiveId]
  );
  const row = res.rows[0];
  if (!row) {
    // The id exists under ANOTHER company. Refusing is the only safe answer: silently re-pointing
    // a session at a different tenant is how one company's work is attributed to another.
    return { registered: false, reason: 'session_id_belongs_to_another_company', sessionId: id };
  }
  await logWork(ctx, { session_id: id, agent, outcome: 'session_registered', detail: `${kind}${label ? ' ' + label : ''}` }, deps);
  return { registered: true, sessionId: row.session_id, kind: row.kind, startedAt: row.started_at };
}

async function heartbeatSession(ctx, { sessionId }, deps = {}) {
  assertContext(ctx);
  if (!sessionId) return { alive: false, reason: 'no_session_id' };
  const res = await q(deps)(
    `UPDATE office_agent_sessions SET last_seen_at = NOW()
      WHERE session_id = $1 AND company_id = $2 AND ended_at IS NULL
      RETURNING session_id`,
    [sessionId, ctx.companyId]
  );
  return res.rows[0] ? { alive: true } : { alive: false, reason: 'no_live_session' };
}

async function endSession(ctx, { sessionId, reason = 'finished' }, deps = {}) {
  assertContext(ctx);
  if (!sessionId) return { ended: false, reason: 'no_session_id' };
  const res = await q(deps)(
    `UPDATE office_agent_sessions SET ended_at = NOW(), end_reason = $3
      WHERE session_id = $1 AND company_id = $2 AND ended_at IS NULL
      RETURNING session_id`,
    [sessionId, ctx.companyId, reason]
  );
  if (!res.rows[0]) return { ended: false, reason: 'no_live_session' };

  // Ending a session does NOT release its held claims, and that is the whole point. The work may
  // have happened. Each becomes `unknown` and requires a stated finding before anybody may act on
  // that subject again — see the header.
  const orphaned = await q(deps)(
    `UPDATE office_work_claims SET state = 'unknown', settled_at = NOW(),
            finding = 'session ended while the claim was held; whether the work completed is unknown'
      WHERE company_id = $1 AND session_id = $2 AND state = 'held'
      RETURNING subject_type, subject_id, purpose, window_key`,
    [ctx.companyId, sessionId]
  );
  await logWork(ctx, { session_id: sessionId, outcome: 'session_ended',
    detail: `${reason}; ${orphaned.rows.length} held claim(s) became unknown` }, deps);
  return { ended: true, claimsMadeUnknown: orphaned.rows.length, orphaned: orphaned.rows };
}

// Who is working, for the founder's view and for an agent deciding whether to start something.
async function activeWork(ctx, { staleMs = SESSION_STALE_MS } = {}, deps = {}) {
  assertContext(ctx);
  const now = clock(deps);
  const cutoff = new Date(now - staleMs).toISOString();
  const sessions = (await q(deps)(
    `SELECT session_id, kind, label, agent, objective_id, started_at, last_seen_at
       FROM office_agent_sessions
      WHERE company_id = $1 AND ended_at IS NULL
      ORDER BY last_seen_at DESC`,
    [ctx.companyId]
  )).rows.map((s) => ({ ...s, stale: new Date(s.last_seen_at).toISOString() < cutoff }));

  const claims = (await q(deps)(
    `SELECT subject_type, subject_id, purpose, window_key, session_id, agent, state,
            claimed_at, expires_at
       FROM office_work_claims
      WHERE company_id = $1 AND state IN ('held','unknown')
      ORDER BY claimed_at DESC`,
    [ctx.companyId]
  )).rows.map((c) => ({ ...c, lease_expired: new Date(c.expires_at).getTime() <= now }));

  return {
    sessions,
    claims,
    live_sessions: sessions.filter((s) => !s.stale).length,
    stale_sessions: sessions.filter((s) => s.stale).length,
    held: claims.filter((c) => c.state === 'held').length,
    unknown: claims.filter((c) => c.state === 'unknown').length,
  };
}

// ── CLAIMING A SUBJECT ──────────────────────────────────────────────────────
//
// Returns { claimed: true } or { claimed: false, reason, heldBy? }. NEVER THROWS for a refusal: a
// refusal is the expected outcome, and a caller that treated an exception as the only failure mode
// would proceed to do the work believing it had the claim.
async function claimWork(ctx, {
  subjectType, subjectId, purpose, window = ONCE, sessionId, agent = null, leaseMs = DEFAULT_LEASE_MS,
}, deps = {}) {
  try {
    assertContext(ctx);
  } catch (_) {
    return { claimed: false, reason: 'no_company_context' };
  }
  if (!SUBJECT_TYPES.includes(subjectType)) return { claimed: false, reason: `unknown_subject_type:${subjectType}` };
  if (!PURPOSES.includes(purpose)) return { claimed: false, reason: `unknown_purpose:${purpose}` };
  if (!subjectId) return { claimed: false, reason: 'no_subject_id' };
  if (!sessionId) return { claimed: false, reason: 'no_session_id' };

  const now = clock(deps);
  const wk = windowKey(window, now);
  if (!wk) return { claimed: false, reason: `unreadable_window:${window}` };

  const expires = new Date(now + Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS)).toISOString();

  // ── ONE STATEMENT, AND EVERY TAKEOVER CONDITION IN ITS WHERE CLAUSE ───────
  //
  // A row may be taken over only when it was explicitly released, or when the SAME session is
  // re-claiming (an idempotent retry of its own work). Notably NOT takeable: `held` by somebody
  // else — even with an expired lease — `done`, and `unknown`. An expired lease means nobody knows
  // whether the work happened; `unknown` is the state that says so, and neither is an invitation.
  let res;
  try {
    res = await q(deps)(
      `INSERT INTO office_work_claims
         (company_id, subject_type, subject_id, purpose, window_key, session_id, agent, state, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'held',$8)
       ON CONFLICT (company_id, subject_type, subject_id, purpose, window_key) DO UPDATE
         SET session_id = EXCLUDED.session_id, agent = EXCLUDED.agent, state = 'held',
             claimed_at = NOW(), expires_at = EXCLUDED.expires_at, settled_at = NULL, finding = NULL
         WHERE office_work_claims.state = 'released'
            OR (office_work_claims.state = 'held' AND office_work_claims.session_id = EXCLUDED.session_id)
       RETURNING session_id, state, expires_at`,
      [ctx.companyId, subjectType, subjectId, purpose, wk, sessionId, agent, expires]
    );
  } catch (e) {
    // Unknown claim state is not permission to act.
    return { claimed: false, reason: 'claim_state_unavailable', detail: e.message };
  }

  if (res.rows[0]) {
    await logWork(ctx, { subject_type: subjectType, subject_id: subjectId, purpose, window_key: wk,
      session_id: sessionId, agent, outcome: 'claimed' }, deps);
    return { claimed: true, windowKey: wk, expiresAt: res.rows[0].expires_at };
  }

  // Nothing was claimed. Say precisely why, from the row — an agent that is told only "no" cannot
  // tell "somebody is doing it" from "it was already done" from "nobody knows".
  let cur = null;
  try {
    cur = (await q(deps)(
      `SELECT session_id, agent, state, claimed_at, expires_at, finding FROM office_work_claims
        WHERE company_id=$1 AND subject_type=$2 AND subject_id=$3 AND purpose=$4 AND window_key=$5`,
      [ctx.companyId, subjectType, subjectId, purpose, wk]
    )).rows[0];
  } catch (_) { cur = null; }
  if (!cur) return { claimed: false, reason: 'claim_refused_and_unreadable' };

  const reason = cur.state === 'done' ? 'already_done'
    : cur.state === 'unknown' ? 'outcome_unknown_requires_resolution'
      : new Date(cur.expires_at).getTime() <= now ? 'held_with_expired_lease' : 'held_by_another_session';

  await logWork(ctx, { subject_type: subjectType, subject_id: subjectId, purpose, window_key: wk,
    session_id: sessionId, agent, outcome: 'claim_refused', detail: reason }, deps);

  return {
    claimed: false, reason, windowKey: wk,
    heldBy: { session_id: cur.session_id, agent: cur.agent, state: cur.state,
      claimed_at: cur.claimed_at, expires_at: cur.expires_at, finding: cur.finding || null },
  };
}

// Extend a lease you already hold. Refuses if you do not hold it — a heartbeat that silently
// created or stole a claim would defeat the arbitration.
async function renewClaim(ctx, { subjectType, subjectId, purpose, window = ONCE, sessionId, leaseMs = DEFAULT_LEASE_MS }, deps = {}) {
  assertContext(ctx);
  const now = clock(deps);
  const wk = windowKey(window, now);
  if (!wk) return { renewed: false, reason: `unreadable_window:${window}` };
  const res = await q(deps)(
    `UPDATE office_work_claims SET expires_at = $6
      WHERE company_id=$1 AND subject_type=$2 AND subject_id=$3 AND purpose=$4 AND window_key=$5
        AND session_id=$7 AND state='held'
      RETURNING expires_at`,
    [ctx.companyId, subjectType, subjectId, purpose, wk,
      new Date(now + Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS)).toISOString(), sessionId]
  );
  return res.rows[0] ? { renewed: true, expiresAt: res.rows[0].expires_at } : { renewed: false, reason: 'not_held_by_this_session' };
}

// ── SETTLING ────────────────────────────────────────────────────────────────
//
// `done` requires a finding. A claim settled with no account of what happened is the same gap the
// kernel's `resolution` column exists to close: a status and a name and no answer.
async function settleWork(ctx, {
  subjectType, subjectId, purpose, window = ONCE, sessionId, state, finding, evidence = null,
}, deps = {}) {
  assertContext(ctx);
  if (!['done', 'released', 'unknown'].includes(state)) {
    return { settled: false, reason: `state must be done, released or unknown (got ${state})` };
  }
  if (state !== 'released' && (!finding || String(finding).trim().length < 5)) {
    return { settled: false, reason: 'a finding is required: a settled claim with no account of what happened answers nothing later' };
  }
  const now = clock(deps);
  const wk = windowKey(window, now);
  if (!wk) return { settled: false, reason: `unreadable_window:${window}` };

  const res = await q(deps)(
    `UPDATE office_work_claims
        SET state=$6, settled_at=NOW(), finding=$7, evidence=$8::jsonb
      WHERE company_id=$1 AND subject_type=$2 AND subject_id=$3 AND purpose=$4 AND window_key=$5
        AND session_id=$9 AND state='held'
      RETURNING state`,
    [ctx.companyId, subjectType, subjectId, purpose, wk, state, finding || null,
      evidence ? JSON.stringify(evidence) : null, sessionId]
  );
  if (!res.rows[0]) return { settled: false, reason: 'not_held_by_this_session' };
  await logWork(ctx, { subject_type: subjectType, subject_id: subjectId, purpose, window_key: wk,
    session_id: sessionId, outcome: `settled_${state}`, detail: finding || null, evidence }, deps);
  return { settled: true, state: res.rows[0].state };
}

// The only way out of `unknown`, and it demands a stated finding and a named resolver. An automatic
// sweep that cleared `unknown` would reintroduce exactly the hazard the state exists to prevent.
async function resolveUnknown(ctx, {
  subjectType, subjectId, purpose, window = ONCE, resolvedBy, finding, outcome,
  overrideReason = null,
}, deps = {}) {
  assertContext(ctx);
  if (!resolvedBy) return { resolved: false, reason: 'no_resolver' };
  if (!finding || String(finding).trim().length < 10) {
    return { resolved: false, reason: 'a finding of at least 10 characters is required: this is the evidence that the uncertainty was actually looked into' };
  }
  if (!['done', 'released'].includes(outcome)) {
    return { resolved: false, reason: 'outcome must be done (it did happen) or released (it did not, and may be redone)' };
  }
  // `released` means "it did not happen, and may be redone". For work that transmits, that
  // sentence is the one that turns an unknown outcome into a second email. `done` is always
  // available and needs no override: accepting that the work DID happen closes the claim without
  // anybody repeating it.
  if (outcome === 'released') {
    const e = reattemptEligibility(purpose, { overrideReason });
    if (!e.eligible) return { resolved: false, reason: e.code, detail: e.detail };
  }
  const now = clock(deps);
  const wk = windowKey(window, now);
  if (!wk) return { resolved: false, reason: `unreadable_window:${window}` };

  const res = await q(deps)(
    `UPDATE office_work_claims
        SET state=$6, settled_at=NOW(), finding=$7
      WHERE company_id=$1 AND subject_type=$2 AND subject_id=$3 AND purpose=$4 AND window_key=$5
        AND state='unknown'
      RETURNING state`,
    [ctx.companyId, subjectType, subjectId, purpose, wk, outcome, `resolved by ${resolvedBy}: ${finding}`]
  );
  if (!res.rows[0]) return { resolved: false, reason: 'not_unknown' };
  await logWork(ctx, { subject_type: subjectType, subject_id: subjectId, purpose, window_key: wk,
    outcome: `unknown_resolved_${outcome}`, detail: `${resolvedBy}: ${finding}` }, deps);
  return { resolved: true, state: res.rows[0].state };
}

// ── WHAT THE OFFICE DID, FOR THE FOUNDER'S BRIEFING ────────────────────────
//
// This module owns office_agent_sessions, office_work_claims and office_work_events, so the
// aggregate reads belong here rather than in a briefing assembling its own SQL — the same
// ownership rule campaign.test.js enforces for the campaign tables, and the reason briefing.js
// reads through this instead of querying directly.
//
// Throws rather than returning zeros. The caller classifies a failed read as unknown, and an
// unknown count is not the same fact as none.
async function workSummary(ctx, { day = null, findingLimit = 25, sessionLimit = 20 } = {}, deps = {}) {
  assertContext(ctx);
  const query = q(deps);
  const co = ctx.companyId;
  const isoDay = day || new Date(clock(deps)).toISOString().slice(0, 10);

  const byState = await query(
    `SELECT state, COUNT(*)::int AS n FROM office_work_claims
      WHERE company_id = $1 GROUP BY state`, [co]);
  const counts = { held: 0, done: 0, unknown: 0, released: 0 };
  for (const r of byState.rows) if (r.state in counts) counts[r.state] = r.n;

  const today = await query(
    `SELECT COUNT(*)::int AS n FROM office_work_claims
      WHERE company_id = $1 AND state = 'done' AND settled_at::date = $2::date`, [co, isoDay]);

  const sessions = await query(
    `SELECT session_id, kind, agent, label, started_at, ended_at
       FROM office_agent_sessions WHERE company_id = $1
      ORDER BY started_at DESC LIMIT ${Number(sessionLimit) || 20}`, [co]);

  const findings = await query(
    `SELECT subject_type, subject_id, purpose, state, finding, settled_at
       FROM office_work_claims WHERE company_id = $1 AND finding IS NOT NULL
      ORDER BY settled_at DESC NULLS LAST LIMIT ${Number(findingLimit) || 25}`, [co]);

  const subjects = await query(
    `SELECT subject_type, COUNT(DISTINCT subject_id)::int AS n FROM office_work_claims
      WHERE company_id = $1 GROUP BY subject_type`, [co]);

  return {
    counts,
    done_today: today.rows[0].n,
    sessions: sessions.rows.map((r) => ({
      session_id: r.session_id, kind: r.kind, agent: r.agent, label: r.label,
      started_at: r.started_at, ended_at: r.ended_at,
      status: r.ended_at ? 'finished' : 'open',
    })),
    findings: findings.rows.map((r) => ({
      subject: `${r.subject_type}:${r.subject_id}`, purpose: r.purpose, state: r.state,
      finding: r.finding, at: r.settled_at,
    })),
    // Distinct subjects TOUCHED, by type. The honest name for this is "worked", not "discovered":
    // a claim records that somebody acted on a subject, not that the subject is new.
    subjects_worked: Object.fromEntries(subjects.rows.map((r) => [r.subject_type, r.n])),
  };
}

/** Is a second attempt at this purpose safe? Unlisted purposes are NOT. */
function isReexecutable(purpose) {
  return REEXECUTABLE[purpose] === true;
}

/**
 * May an unknown claim for this purpose be released so the work can be attempted again?
 *
 * Pure. Mirrors M7's reattemptEligibility: an unknown purpose refuses, a non-re-executable one
 * refuses and says resolution is a human act, and a re-executable one still needs a recorded reason
 * because the outcome of the first attempt is unknown and somebody must own accepting that.
 */
function reattemptEligibility(purpose, { overrideReason = null } = {}) {
  if (!PURPOSES.includes(purpose)) {
    return { eligible: false, code: 'unknown_purpose',
      detail: `'${purpose}' is not in the allowlist, so nothing is known about whether repeating `
        + 'it is safe' };
  }
  if (!isReexecutable(purpose)) {
    return { eligible: false, code: 'not_reexecutable',
      detail: `'${purpose}' does not declare itself re-executable, so a second attempt could `
        + 'duplicate an effect that may already have happened. Resolution is a human act: '
        + 'establish what the first attempt did, then settle it as done.' };
  }
  const reasonOk = Boolean(overrideReason && String(overrideReason).trim().length >= 10);
  if (!reasonOk) {
    return { eligible: false, code: 'override_reason_required',
      detail: 'releasing an unknown claim needs a recorded reason of at least 10 characters — the '
        + 'outcome of the first attempt is unknown and somebody must own accepting that' };
  }
  return { eligible: true, detail: `'${purpose}' is re-executable and the override is recorded` };
}

// ── SHARED BUSINESS CONTEXT ─────────────────────────────────────────────────
//
// What has the office already done about this subject. Deliberately thin: the authoritative facts
// live in ABIOZEN and the office kernel, and a second store of customer or supplier facts would be
// the CRM the founder forbade rebuilding. What was missing was knowing somebody had already acted.
async function contextForSubject(ctx, { subjectType, subjectId, limit = 25 }, deps = {}) {
  assertContext(ctx);
  const claims = (await q(deps)(
    `SELECT purpose, window_key, session_id, agent, state, claimed_at, settled_at, finding
       FROM office_work_claims
      WHERE company_id=$1 AND subject_type=$2 AND subject_id=$3
      ORDER BY claimed_at DESC`,
    [ctx.companyId, subjectType, subjectId]
  )).rows;
  const events = (await q(deps)(
    `SELECT at, purpose, session_id, agent, outcome, detail FROM office_work_events
      WHERE company_id=$1 AND subject_type=$2 AND subject_id=$3
      ORDER BY at DESC LIMIT $4`,
    [ctx.companyId, subjectType, subjectId, Math.max(1, Math.min(200, Number(limit) || 25))]
  )).rows;

  return {
    subject: { type: subjectType, id: subjectId },
    claims,
    history: events,
    // The three questions an agent actually needs answered before it starts.
    in_progress: claims.some((c) => c.state === 'held'),
    already_done: claims.filter((c) => c.state === 'done').map((c) => ({ purpose: c.purpose, window: c.window_key, finding: c.finding })),
    needs_resolution: claims.filter((c) => c.state === 'unknown').map((c) => ({ purpose: c.purpose, window: c.window_key, finding: c.finding })),
  };
}

module.exports = {
  SESSION_KINDS, SUBJECT_TYPES, PURPOSES, CLAIM_STATES, DDL,
  REEXECUTABLE, isReexecutable, reattemptEligibility,
  DEFAULT_LEASE_MS, SESSION_STALE_MS, ONCE,
  migrateAgentRegistry, newSessionId, windowKey, dayWindow,
  registerSession, heartbeatSession, endSession, activeWork,
  claimWork, renewClaim, settleWork, resolveUnknown, contextForSubject, workSummary,
};
