// ── POLICY-BASED AUTHORIZATION ───────────────────────────────────────────────
//
// Master Directive §5: "Design policy-based authorization as a governed evolution of the existing
// system, not a second approval system."
//
// ── THE PROBLEM THIS SOLVES, STATED EXACTLY ──────────────────────────────────
//
// The office can reason, prepare and queue. It cannot act without a human deciding each item.
// `autonomy.js` can only STOP — its own header says "there is no ALLOW row type at all" — and
// `office/approval.js` requires a recorded human decision per action. Both are correct. Together
// they mean autonomous revenue generation is impossible by construction, which was the intent
// while the ceiling was zero.
//
// Raising that ceiling needs a way to say: this agent may do THIS CLASS of action, within THESE
// bounds, without an individual approval. That sentence does not exist anywhere in the system.
// This module is that sentence, and nothing more.
//
// ── WHAT IT IS NOT ───────────────────────────────────────────────────────────
//
// It is NOT a second approval system, and it is not a bypass. It does not touch `prepare()` and it
// does not touch `release()`. The chain is unchanged in shape:
//
//     prepare()  →  a decision is recorded  →  release()  →  execute
//
// All this module does is supply the DECISION, through the same arbitrated kernel path a human
// uses (`scope.decideApproval`, which updates only `WHERE status = 'pending'`). Everything
// downstream is untouched: the payload is still immutable by database trigger, `release()` is
// still the only route to it, still single-use, still digest-bound, still subject to the
// signatory and budget gates. A policy cannot make an action happen. It can only answer the
// question a human would otherwise answer, and only when the answer is provable.
//
// ── WHY A POLICY STILL TRACES TO A HUMAN ─────────────────────────────────────
//
// `propose()` is open — any agent or operator may say "this class of thing should be routine".
// Only `enact()` makes a policy live, and it demands a named, ACTIVE, admin-tier person **and** an
// approval id, checked against `users` at write time. That is deliberately the
// `capability-registry.js` pattern, for the reason recorded there: a single
// `upsert(…, { active: true })` would make the second step a parameter, "and a parameter is what a
// batch script sets to true".
//
// So autonomous action always traces to a human decision. The decision is simply made ONCE over a
// class instead of n times over instances — which is the whole of what "minimal founder
// intervention" can honestly mean.
//
// ── FIVE PROPERTIES THAT ARE STRUCTURAL, NOT PROMISES ────────────────────────
//
//   1. A STOP ALWAYS WINS. `autonomy.checkStopped` is consulted on every evaluation and any
//      applicable stop refuses, with a refusal recorded. The kill switch stays supreme and
//      additive: this module adds no ALLOW row to `autonomy_stops` and cannot, because it does
//      not write that table.
//
//   2. BOUNDS ARE CHECKED AGAINST THE STORED PAYLOAD, RE-READ FROM THE DATABASE. Never against an
//      argument. A caller cannot describe its own action favourably, because the caller's
//      description is not consulted — `scope.approvalForReview` supplies the frozen artefact a
//      human would have read.
//
//   3. UNPROVABLE IS REFUSED, NOT WAVED THROUGH. If a policy declares a ceiling and the payload
//      carries no amount this module can read, the action does not fall inside the bound — it
//      cannot be shown to, which is not the same thing. Same for a recipient rule against a
//      payload whose recipient fields cannot all be identified. This is the lesson the
//      `release()` signatory check paid for: "an approval whose payload cannot say who the letter
//      is from is the case with the LEAST evidence, and it was getting the least scrutiny."
//
//   4. FAIL CLOSED EVERYWHERE. Any error — database, evaluation, a malformed policy — leaves the
//      item PENDING. The safe default is that a human sees it. There is no code path in which a
//      thrown exception results in an approval.
//
//   5. IT SHIPS INERT. No policy exists. With no policy enacted, `considerForAutoApproval` always
//      leaves the item pending, so behaviour is byte-for-byte today's behaviour. Individual
//      approval requirements remain applicable until a policy is enacted, which is the decision
//      §5 reserves to the founder.
//
// ── THE INTEGRATION POINT IS OPT-IN, BY DESIGN ───────────────────────────────
//
// This module is not wired into `approval.prepare()`. Wiring it there would change the behaviour
// of every existing caller — mailer, buyer-email-approval, supplier-email-approval,
// inquiry-agent, decision-queue, budget — in one commit, and the directive is explicit: "Do not
// independently modify shared approval infrastructure while another session is working on it."
//
// Instead an agent opts in, one call, after preparing:
//
//     const { approvalId } = await approval.prepare(ctx, { ... });
//     await policy.considerForAutoApproval(ctx, { approvalId });   // pending unless covered
//     const rel = await approval.release(ctx, { approvalId, releasedBy, ... });
//
// A caller that does not opt in is unaffected. A caller that does opt in is unaffected until a
// policy covering its action kind is enacted.
//
// ── WHAT A POLICY CAN CONSTRAIN ──────────────────────────────────────────────
//
// Deliberately few bounds, each of which can be PROVEN against a frozen JSON payload. A bound
// nobody can evaluate is worse than no bound, because it reads as protection:
//
//   action_kinds       (required) exact membership — never a prefix or pattern match
//   max_amount_usd     a ceiling on the single unambiguous monetary value in the payload
//   recipient_domains  every recipient in the payload must sit in this allowlist
//   require_fields     these payload fields must be present and non-empty
//   max_per_day        at most N policy-made decisions per UTC day, counted from the event log
//
'use strict';

const scope = require('./scope');
const { assertContext } = require('./context');
const autonomy = require('../autonomy');

// ── K8: THIS MODULE MUST BE STOPPABLE BY NAME ────────────────────────────────
//
// `matchStop` compares scope keys by exact string equality, so a stop naming a key no caller ever
// passes matches nothing — for ever — while looking like protection. K8's answer is that an owner
// declares its own keys where they are DEFINED, and "an owner that forgets to register cannot be
// stopped by name".
//
// For an AUTHORIZATION module that is not a nicety. If an operator cannot type
// `agent=autonomy-policy` and have every policy-made decision halt, then the one component whose
// job is to act without asking is also the one component that cannot be switched off by name.
require('../autonomy').registerScopes({
  agents: ['autonomy-policy'],
  workflows: ['policy-authorization'],
});

const STATUSES = ['pending', 'active', 'revoked'];

// A policy may only ever authorize capabilities the kill switch knows how to stop. A capability
// that cannot be stopped by name must not become autonomous: K8's rule — "an owner that forgets
// to register cannot be stopped by name" — applied to the authorization side.
const AUTHORIZABLE_CAPABILITIES = Object.freeze(['email.send', 'whatsapp.send', 'llm.call']);

// ── READING MONEY AND RECIPIENTS OUT OF A FROZEN PAYLOAD ─────────────────────
//
// Both lists are CLOSED. An unrecognised key that looks like it carries a recipient is treated as
// a recipient this module cannot evaluate, and refuses — rather than being skipped, which is how
// a `bcc` nobody listed would have left the allowlist meaningless.
const AMOUNT_KEYS = Object.freeze(['amount_usd', 'total_usd', 'value_usd', 'amount', 'total']);
const RECIPIENT_KEYS = Object.freeze(['to', 'cc', 'bcc', 'to_email', 'recipient', 'recipients', 'email', 'emails']);
const RECIPIENT_SHAPED = /(^|_)(to|cc|bcc|recipient|recipients|email|emails)(_|$)/i;

const DDL = [
  // NOT a kernel table, so not under K1 scope discipline — which is exactly why this module is its
  // single accessor. The table name appears nowhere else in the repository, and every statement
  // below carries `company_id = $1` from the resolved context, so a caller cannot forget the
  // predicate for the same reason scope.js gives: callers never write it.
  `CREATE TABLE IF NOT EXISTS office_autonomy_policies (
     id             TEXT NOT NULL,
     company_id     TEXT NOT NULL REFERENCES companies(id),
     action_kinds   TEXT[] NOT NULL,
     bounds         JSONB NOT NULL DEFAULT '{}'::jsonb,
     reason         TEXT NOT NULL,
     status         TEXT NOT NULL DEFAULT 'pending',
     proposed_by    TEXT,
     proposed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     enacted_by     TEXT,
     enacted_at     TIMESTAMPTZ,
     approval_id    TEXT,
     revoked_by     TEXT,
     revoked_at     TIMESTAMPTZ,
     revoke_reason  TEXT,
     PRIMARY KEY (company_id, id),
     CONSTRAINT office_autonomy_policies_status_check CHECK (status IN ('pending','active','revoked')),
     -- An ACTIVE policy without a named enactor and an approval id is the state this module exists
     -- to make unreachable. The check is here so it is unreachable even from a psql session, which
     -- is outside the reach of any JavaScript guard.
     CONSTRAINT office_autonomy_policies_enacted_evidence CHECK (
       status <> 'active' OR (enacted_by IS NOT NULL AND approval_id IS NOT NULL AND enacted_at IS NOT NULL)
     ),
     CONSTRAINT office_autonomy_policies_kinds_nonempty CHECK (array_length(action_kinds, 1) >= 1)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_autonomy_policies_live
     ON office_autonomy_policies (company_id, status)`,
  // Append-only. A policy-made decision must be auditable independently of the approval row,
  // because `office_approvals.resolved_by` is a single text column and a revoked policy would
  // otherwise leave no trace of what it authorized while it was live.
  `CREATE TABLE IF NOT EXISTS office_autonomy_policy_events (
     id           BIGSERIAL PRIMARY KEY,
     at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     company_id   TEXT NOT NULL,
     policy_id    TEXT,
     approval_id  TEXT,
     action_kind  TEXT,
     outcome      TEXT NOT NULL,
     reason       TEXT NOT NULL,
     actor        TEXT,
     detail       JSONB
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_autonomy_policy_events_day
     ON office_autonomy_policy_events (company_id, policy_id, at DESC)`,
];

async function migrateAutonomyPolicy(deps = {}) {
  const query = (deps && deps.query) || require('../db').query;
  for (const stmt of DDL) await query(stmt);
  return { statements: DDL.length };
}

const q = (deps) => (deps && deps.query) || require('../db').query;

async function logEvent(ctx, { policyId = null, approvalId = null, actionKind = null, outcome, reason, actor = null, detail = null }, deps = {}) {
  // Never allowed to be the reason an authorization fails open OR closed: logging is evidence, not
  // control flow. A failure to log is swallowed here and surfaced by the caller's own outcome.
  try {
    await q(deps)(
      `INSERT INTO office_autonomy_policy_events
         (company_id, policy_id, approval_id, action_kind, outcome, reason, actor, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ctx.companyId, policyId, approvalId, actionKind, outcome, reason, actor,
        detail ? JSON.stringify(detail) : null]
    );
  } catch (_) { /* evidence is best-effort; the verdict is not */ }
}

// ── BOUNDS: A PURE PREDICATE ─────────────────────────────────────────────────
//
// Pure and synchronous on purpose. The decision about whether an action is within policy must be
// testable without a database, because the adversarial cases — a second recipient field, an
// ambiguous amount, a bound that cannot be read — are precisely the ones nobody sets up in an
// integration fixture.
//
// Returns { within: boolean, reason: string }. `within: true` means PROVEN inside the bounds.
function withinBounds({ actionKind, payload, policy }) {
  if (!policy || policy.status !== 'active') return { within: false, reason: 'policy_not_active' };

  const kinds = Array.isArray(policy.action_kinds) ? policy.action_kinds : [];
  if (!kinds.includes(actionKind)) return { within: false, reason: 'action_kind_not_declared' };

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { within: false, reason: 'payload_not_an_object' };
  }

  const bounds = (policy.bounds && typeof policy.bounds === 'object') ? policy.bounds : {};

  // An unknown bound key is a refusal, not an ignored field. A policy written against a future
  // version of this module would otherwise appear to constrain something it does not.
  const KNOWN = ['max_amount_usd', 'recipient_domains', 'require_fields', 'max_per_day'];
  const unknown = Object.keys(bounds).filter((k) => !KNOWN.includes(k));
  if (unknown.length) {
    return { within: false, reason: `policy_declares_unknown_bound:${unknown.sort().join(',')}` };
  }

  // ── require_fields ────────────────────────────────────────────────────────
  if (bounds.require_fields !== undefined) {
    if (!Array.isArray(bounds.require_fields)) return { within: false, reason: 'require_fields_malformed' };
    for (const f of bounds.require_fields) {
      const v = payload[f];
      const empty = v === undefined || v === null || (typeof v === 'string' && v.trim() === '')
        || (Array.isArray(v) && v.length === 0);
      if (empty) return { within: false, reason: `required_field_missing:${f}` };
    }
  }

  // ── max_amount_usd ────────────────────────────────────────────────────────
  //
  // Refuses on NO readable amount and on AMBIGUITY. Two different monetary values in one payload
  // means this module cannot say which one the ceiling governs, and picking the smaller is how a
  // $40,000 commitment passes a $500 ceiling because it also carried a $12 line item.
  if (bounds.max_amount_usd !== undefined) {
    const cap = Number(bounds.max_amount_usd);
    if (!Number.isFinite(cap) || cap < 0) return { within: false, reason: 'max_amount_usd_malformed' };

    const found = [];
    for (const k of AMOUNT_KEYS) {
      if (payload[k] === undefined || payload[k] === null) continue;
      const n = Number(payload[k]);
      if (!Number.isFinite(n)) return { within: false, reason: `amount_unreadable:${k}` };
      found.push({ k, n });
    }
    if (!found.length) return { within: false, reason: 'amount_not_present_so_ceiling_unprovable' };
    const distinct = [...new Set(found.map((f) => f.n))];
    if (distinct.length > 1) {
      return { within: false, reason: `amount_ambiguous:${found.map((f) => `${f.k}=${f.n}`).sort().join(',')}` };
    }
    if (distinct[0] > cap) return { within: false, reason: `amount_over_ceiling:${distinct[0]}>${cap}` };
  }

  // ── recipient_domains ─────────────────────────────────────────────────────
  //
  // EVERY recipient in the payload must be inside the allowlist, and every recipient-shaped key
  // must be one this module knows how to read. A payload field called `bcc_list` that this module
  // skipped would make the allowlist decorative.
  if (bounds.recipient_domains !== undefined) {
    if (!Array.isArray(bounds.recipient_domains) || !bounds.recipient_domains.length) {
      return { within: false, reason: 'recipient_domains_malformed' };
    }
    const allow = bounds.recipient_domains.map((d) => String(d).trim().toLowerCase().replace(/^@/, ''));
    if (allow.some((d) => !d || d.includes('*'))) {
      // No wildcards. `*.com` is not an allowlist.
      return { within: false, reason: 'recipient_domains_must_be_literal' };
    }

    const stray = Object.keys(payload).filter((k) => RECIPIENT_SHAPED.test(k) && !RECIPIENT_KEYS.includes(k));
    if (stray.length) {
      return { within: false, reason: `unreadable_recipient_field:${stray.sort().join(',')}` };
    }

    const addrs = [];
    for (const k of RECIPIENT_KEYS) {
      const v = payload[k];
      if (v === undefined || v === null) continue;
      const list = Array.isArray(v) ? v : String(v).split(/[,;]/);
      for (const raw of list) {
        const s = String(raw).trim();
        if (!s) continue;
        // A display-name form ("Name <a@b.com>") is extracted; anything else is unreadable.
        const m = s.match(/<([^>]+)>\s*$/);
        addrs.push((m ? m[1] : s).trim().toLowerCase());
      }
    }
    if (!addrs.length) return { within: false, reason: 'no_recipient_present_so_allowlist_unprovable' };
    for (const a of addrs) {
      const at = a.lastIndexOf('@');
      if (at <= 0 || at === a.length - 1) return { within: false, reason: `recipient_unparseable:${a}` };
      const domain = a.slice(at + 1);
      if (!allow.includes(domain)) return { within: false, reason: `recipient_domain_not_allowed:${domain}` };
    }
  }

  return { within: true, reason: 'within_declared_bounds' };
}

// ── PROPOSE ──────────────────────────────────────────────────────────────────
//
// Open to anyone. Writes status='pending' with enacted_by, enacted_at and approval_id explicitly
// NULL. Nothing downstream treats a pending policy as authorization — `withinBounds` refuses it on
// its first line.
async function proposePolicy(ctx, { id, actionKinds, bounds = {}, reason, proposedBy = null }, deps = {}) {
  assertContext(ctx);
  if (!id) throw new Error('proposePolicy requires an id');
  if (!reason) throw new Error('proposePolicy requires a reason: it is what the enacting human reads');
  if (!Array.isArray(actionKinds) || !actionKinds.length) {
    throw new Error('proposePolicy requires at least one action kind: a policy over nothing authorizes nothing');
  }
  const bad = actionKinds.filter((k) => !AUTHORIZABLE_CAPABILITIES.includes(k));
  if (bad.length) {
    // K8 applied to the authorization side: if the kill switch cannot stop it by name, it may not
    // become autonomous.
    throw new Error(`proposePolicy refuses action kinds the kill switch cannot stop by name: ${bad.join(', ')}`
      + ` (stoppable: ${AUTHORIZABLE_CAPABILITIES.join(', ')})`);
  }
  // Validate the bounds NOW, against a synthetic payload, so a malformed policy is rejected at
  // proposal rather than silently refusing every action once enacted — a policy that never fires
  // looks the same as a policy nobody needed.
  const probe = withinBounds({ actionKind: actionKinds[0], payload: {}, policy: { status: 'active', action_kinds: actionKinds, bounds } });
  if (/malformed|unknown_bound|must_be_literal/.test(probe.reason)) {
    throw new Error(`proposePolicy refuses malformed bounds: ${probe.reason}`);
  }

  const res = await q(deps)(
    `INSERT INTO office_autonomy_policies (id, company_id, action_kinds, bounds, reason, status, proposed_by)
       VALUES ($1,$2,$3,$4::jsonb,$5,'pending',$6)
     ON CONFLICT (company_id, id) DO NOTHING
     RETURNING id, status`,
    [id, ctx.companyId, actionKinds, JSON.stringify(bounds), reason, proposedBy]
  );
  const row = res.rows[0];
  await logEvent(ctx, { policyId: id, outcome: row ? 'proposed' : 'proposal_conflict', reason, actor: proposedBy }, deps);
  if (!row) return { policyId: id, status: null, created: false };
  return { policyId: row.id, status: row.status, created: true };
}

// ── ENACT ────────────────────────────────────────────────────────────────────
//
// The only path from pending to active. Requires a named, ACTIVE, admin-tier person and an
// approval id, both checked here and both required by the database constraint, so neither a code
// change nor a psql session can produce an active policy with no human behind it.
async function enactPolicy(ctx, { policyId, approvalId, actorUserId }, deps = {}) {
  assertContext(ctx);
  if (!policyId) return { enacted: false, reason: 'no_policy_id' };
  if (!approvalId) return { enacted: false, reason: 'no_approval_id' };
  if (!actorUserId) return { enacted: false, reason: 'no_actor' };

  // Checked AT WRITE TIME against users, so a role revoked yesterday cannot enact a policy today.
  // This is capability-registry.js's rule, and the reason it is a query rather than a claim.
  let actor;
  try {
    actor = (await q(deps)(
      `SELECT id, name, email, role, is_active FROM users WHERE id = $1`, [actorUserId]
    )).rows[0];
  } catch (e) {
    return { enacted: false, reason: 'actor_unverifiable', detail: e.message };
  }
  if (!actor || Number(actor.is_active) !== 1) {
    await logEvent(ctx, { policyId, outcome: 'enactment_refused', reason: 'actor_not_active', actor: actorUserId }, deps);
    return { enacted: false, reason: 'actor_not_active' };
  }
  if (!['admin', 'ceo', 'owner'].includes(String(actor.role || '').toLowerCase())) {
    await logEvent(ctx, { policyId, outcome: 'enactment_refused', reason: `actor_role_insufficient:${actor.role}`, actor: actorUserId }, deps);
    return { enacted: false, reason: 'actor_role_insufficient', role: actor.role };
  }

  // Arbitrated on status='pending', for the same reason decideApproval is: a prior SELECT the
  // caller is trusted to have done is not a guard.
  const res = await q(deps)(
    `UPDATE office_autonomy_policies
        SET status='active', enacted_by=$3, enacted_at=NOW(), approval_id=$4
      WHERE company_id=$1 AND id=$2 AND status='pending'
      RETURNING id, status, action_kinds, bounds`,
    [ctx.companyId, policyId, actor.email || actor.id, approvalId]
  );
  const row = res.rows[0];
  if (!row) {
    await logEvent(ctx, { policyId, outcome: 'enactment_refused', reason: 'not_pending', actor: actorUserId }, deps);
    return { enacted: false, reason: 'not_pending' };
  }
  await logEvent(ctx, {
    policyId, outcome: 'enacted',
    reason: `enacted by ${actor.email || actor.id} under approval ${approvalId}`,
    actor: actor.email || actor.id,
    detail: { action_kinds: row.action_kinds, bounds: row.bounds, approval_id: approvalId },
  }, deps);
  return { enacted: true, policyId: row.id, status: row.status };
}

async function revokePolicy(ctx, { policyId, actorUserId, reason }, deps = {}) {
  assertContext(ctx);
  if (!policyId) return { revoked: false, reason: 'no_policy_id' };
  if (!reason) return { revoked: false, reason: 'no_reason' };
  // Revocation is deliberately easier than enactment, and available from any status: withdrawing
  // autonomy must never be harder than granting it.
  const res = await q(deps)(
    `UPDATE office_autonomy_policies
        SET status='revoked', revoked_by=$3, revoked_at=NOW(), revoke_reason=$4
      WHERE company_id=$1 AND id=$2 AND status <> 'revoked'
      RETURNING id, status`,
    [ctx.companyId, policyId, actorUserId || null, reason]
  );
  const row = res.rows[0];
  await logEvent(ctx, { policyId, outcome: row ? 'revoked' : 'revoke_noop', reason, actor: actorUserId || null }, deps);
  return row ? { revoked: true, policyId: row.id } : { revoked: false, reason: 'not_found_or_already_revoked' };
}

async function listPolicies(ctx, { status = null } = {}, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, action_kinds, bounds, reason, status, proposed_by, proposed_at,
            enacted_by, enacted_at, approval_id, revoked_by, revoked_at, revoke_reason
       FROM office_autonomy_policies
      WHERE company_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY proposed_at DESC`,
    [ctx.companyId, status]
  );
  return res.rows;
}

async function decisionsToday(ctx, policyId, deps = {}) {
  const res = await q(deps)(
    `SELECT COUNT(*)::int AS c FROM office_autonomy_policy_events
      WHERE company_id = $1 AND policy_id = $2 AND outcome = 'auto_approved'
        AND at >= date_trunc('day', NOW() AT TIME ZONE 'UTC')`,
    [ctx.companyId, policyId]
  );
  return Number(res.rows[0] && res.rows[0].c) || 0;
}

// ── THE INTEGRATION POINT ────────────────────────────────────────────────────
//
// Given a PENDING approval, record an approved decision if — and only if — an active policy's
// declared bounds provably contain the stored payload and no stop applies.
//
// Returns { autoApproved: boolean, reason, policyId? }. NEVER THROWS. A refusal is the expected
// outcome and a caller that treated an exception as the only failure mode would proceed to
// `release()` believing it had an answer.
async function considerForAutoApproval(ctx, { approvalId }, deps = {}) {
  try {
    assertContext(ctx);
  } catch (e) {
    return { autoApproved: false, reason: 'no_company_context' };
  }
  if (!approvalId) return { autoApproved: false, reason: 'no_approval_id' };

  // 1. THE STORED ARTEFACT, NOT THE CALLER'S DESCRIPTION.
  let row;
  try {
    row = await scope.approvalForReview(ctx, approvalId, deps);
  } catch (e) {
    return { autoApproved: false, reason: 'approval_unreadable', detail: e.message };
  }
  if (!row) return { autoApproved: false, reason: 'no_such_approval_for_this_company' };
  if (row.status !== 'pending') return { autoApproved: false, reason: `not_pending:${row.status}` };

  const actionKind = row.action_kind;

  // 2. CANDIDATE POLICIES.
  let policies;
  try {
    policies = await listPolicies(ctx, { status: 'active' }, deps);
  } catch (e) {
    // Unknown policy state is not permission.
    return { autoApproved: false, reason: 'policies_unreadable', detail: e.message };
  }
  if (!policies.length) return { autoApproved: false, reason: 'no_active_policy' };

  const covering = [];
  const rejections = [];
  for (const p of policies) {
    const v = withinBounds({ actionKind, payload: row.action_payload, policy: p });
    if (v.within) covering.push(p); else rejections.push(`${p.id}:${v.reason}`);
  }
  if (!covering.length) {
    return { autoApproved: false, reason: 'no_policy_covers_this_action', detail: rejections.join(' | ') };
  }
  // Narrowest first is not a concept here — any ONE covering policy suffices, and the first by
  // proposal order is recorded so the audit names exactly one authority.
  const policy = covering[0];

  // 3. A STOP ALWAYS WINS. Consulted AFTER bounds so the recorded reason is the useful one, and
  //    before any decision is written so a stop can never be out-raced by a policy.
  //
  //    `checkStopped` RETURNS THE STOP OBJECT OR NULL — it is not a boolean and it does not throw
  //    on a database failure. For a consequential lookup it manufactures a synthetic global stop
  //    carrying `unknown: true` when kill-state cannot be determined, which is the fail-closed
  //    path. Both cases are therefore the same code path here: truthy means refuse. (Written as
  //    `stopped.stopped` first, which would have read as "never stopped" — the exact defect class
  //    of asserting a shape instead of reading it.)
  let stopped;
  try {
    stopped = await autonomy.checkStopped(
      { company: ctx.companyId, capability: actionKind, agent: 'autonomy-policy', workflow: 'policy-authorization' },
      { consequential: true, deps }
    );
  } catch (e) {
    // Defensive only: the function is written not to throw. If it ever does, that is not permission.
    return { autoApproved: false, reason: 'kill_state_unknown', detail: e.message };
  }
  if (stopped) {
    const unknown = !!stopped.unknown;
    // Synchronous and self-logging; takes the stop object, not loose fields.
    try {
      autonomy.recordRefusal({
        stop: stopped,
        what: `policy-authorization of ${approvalId} (${actionKind}) under policy ${policy.id}`,
        detail: { approval_id: approvalId, policy_id: policy.id, company_id: ctx.companyId },
        deps,
      });
    } catch (_) { /* the refusal stands whether or not it could be recorded */ }
    await logEvent(ctx, {
      policyId: policy.id, approvalId, actionKind,
      outcome: unknown ? 'refused_kill_state_unknown' : 'refused_by_stop',
      reason: stopped.reason || 'stopped',
    }, deps);
    return {
      autoApproved: false,
      reason: unknown ? 'kill_state_unknown' : 'stopped',
      detail: stopped.reason || null,
      stop: { scope_type: stopped.scope_type, scope_key: stopped.scope_key },
      policyId: policy.id,
    };
  }

  // 4. RATE CEILING, counted from the append-only event log rather than held in memory, so a
  //    restart cannot reset it.
  if (policy.bounds && policy.bounds.max_per_day !== undefined) {
    const cap = Number(policy.bounds.max_per_day);
    if (!Number.isFinite(cap) || cap < 0) {
      return { autoApproved: false, reason: 'max_per_day_malformed', policyId: policy.id };
    }
    let used;
    try {
      used = await decisionsToday(ctx, policy.id, deps);
    } catch (e) {
      return { autoApproved: false, reason: 'rate_state_unknown', detail: e.message, policyId: policy.id };
    }
    if (used >= cap) {
      await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'refused_rate_ceiling',
        reason: `${used} of ${cap} policy decisions already made today` }, deps);
      return { autoApproved: false, reason: 'rate_ceiling_reached', used, cap, policyId: policy.id };
    }
  }

  // 5. RECORD THE DECISION through the same arbitrated kernel path a human uses. `resolvedBy`
  //    names BOTH the policy and the human who enacted it, because "approved by a policy" with no
  //    human in the string is not an audit trail.
  const resolvedBy = `policy:${policy.id} (enacted by ${policy.enacted_by || 'unknown'})`;
  const resolution = `auto-approved under autonomy policy ${policy.id}: ${policy.reason}`;
  let decided;
  try {
    decided = await scope.decideApproval(ctx, {
      id: approvalId, decision: 'approved', resolvedBy, resolution,
    }, deps);
  } catch (e) {
    await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'decision_failed', reason: e.message }, deps);
    return { autoApproved: false, reason: 'decision_failed', detail: e.message, policyId: policy.id };
  }
  if (!decided) {
    // The row stopped being pending between the read and the write. Not an error: the arbitration
    // worked.
    return { autoApproved: false, reason: 'no_longer_pending', policyId: policy.id };
  }

  await logEvent(ctx, {
    policyId: policy.id, approvalId, actionKind, outcome: 'auto_approved',
    reason: resolution, actor: resolvedBy,
    detail: { bounds: policy.bounds, approval_id_of_policy: policy.approval_id },
  }, deps);

  // NOTE WHAT HAS *NOT* HAPPENED. Nothing has been sent. `release()` remains the only route to the
  // payload, and it will still apply the signatory check, the budget gate and single-use
  // arbitration. A policy moved this item from "waiting for a human" to "approved"; it did not
  // move it from "approved" to "done".
  return { autoApproved: true, policyId: policy.id, approvalId, status: decided.status };
}

module.exports = {
  STATUSES, AUTHORIZABLE_CAPABILITIES, AMOUNT_KEYS, RECIPIENT_KEYS, DDL,
  migrateAutonomyPolicy,
  withinBounds,
  proposePolicy, enactPolicy, revokePolicy, listPolicies,
  considerForAutoApproval,
};
