// ── POLICY-BASED AUTHORIZATION ───────────────────────────────────────────────
//
// Directive 2026-12-09 §2 approves implementing this mechanism, and names what it must do. Each
// requirement and where it is met:
//
//   "versioned"                               → `version` + `supersedes`; terms are frozen by a
//                                               database trigger once active, so a new version is
//                                               a new row and never an edit of a live one.
//   "revocable"                               → revokePolicy(), available from any status.
//   "time-bounded where appropriate"          → `expires_at`; checked against an injected clock.
//   "restricted to authorized companies,
//    agents, action classes and operating
//    limits"                                  → company_id (and every statement scoped by it),
//                                               `agents[]`, `action_kinds[]`, `bounds`.
//   "Validate that the approval used to enact
//    a policy is explicitly bound to that
//    exact policy and its immutable terms"    → enactPolicy() requires an APPROVED approval of
//                                               kind `autonomy.policy.enact` whose frozen payload
//                                               carries this policy's id AND the sha256 of its
//                                               terms. A different approval, a pending one, or one
//                                               naming different terms is refused.
//   "must not bypass any applicable stop or
//    revoked authority"                       → checkStopped on every evaluation, and the enacting
//                                               human's authority is REVALIDATED at use time, so a
//                                               policy enacted by someone who has since left goes
//                                               inert without anyone remembering to revoke it.
//   "Recheck policy validity and applicable
//    limits immediately before consequential
//    execution"                               → revalidateForRelease(), to be called immediately
//                                               before release(). scripts/check-autonomy-policy-
//                                               pairing.js fails the build if a caller uses the
//                                               authorization without the recheck.
//   "Enforce atomic usage accounting so
//    concurrent agents cannot exceed policy
//    limits"                                  → claimUsage(): a single conditional UPSERT whose
//                                               WHERE clause is the limit. Two concurrent agents
//                                               cannot both claim the last unit, because the
//                                               database decides, not a read-then-write.
//
// ── WHAT THIS IS NOT ─────────────────────────────────────────────────────────
//
// Not a second approval system and not a bypass. prepare() and release() are untouched. A policy
// supplies only the DECISION, through the same arbitrated kernel path a human uses
// (scope.decideApproval, which updates only WHERE status='pending'). The payload stays immutable,
// release() stays the single-use sole route to it, and the signatory and budget gates still run.
//
// A policy moves an item from "waiting for a human" to "approved". It cannot move it from
// "approved" to "done". Nothing here sends anything.
//
// ── UNPROVABLE IS REFUSED ────────────────────────────────────────────────────
//
// A ceiling with no readable amount, an allowlist with no readable recipient, two different
// amounts in one payload, a recipient-shaped field this module cannot parse, an agent restriction
// with no agent supplied, or a bound it does not recognise — each refuses. Absence of evidence is
// not evidence of compliance. That is the lesson release()'s signatory check paid for: "an approval
// whose payload cannot say who the letter is from is the case with the LEAST evidence, and it was
// getting the least scrutiny."
//
// ── IT SHIPS INERT ───────────────────────────────────────────────────────────
//
// No policy exists. With none enacted, every entry point refuses and behaviour is byte-for-byte
// today's behaviour. §2: "The previous individual approval requirement remains applicable until a
// corresponding operating policy has been explicitly enacted by an authorized human."
'use strict';

const crypto = require('crypto');
const scope = require('./scope');
const { assertContext } = require('./context');
const autonomy = require('../autonomy');

// ── K8: THIS MODULE MUST BE STOPPABLE BY NAME ────────────────────────────────
//
// matchStop compares scope keys by exact string equality, so a stop naming a key no caller ever
// passes matches nothing — for ever — while looking like protection. K8's answer is that an owner
// declares its own keys where they are DEFINED.
//
// For an AUTHORIZATION module that is not a nicety. If an operator cannot type
// `agent=autonomy-policy` and have every policy-made decision halt, then the one component whose
// job is to act without asking is also the one component that cannot be switched off by name.
autonomy.registerScopes({
  agents: ['autonomy-policy'],
  workflows: ['policy-authorization'],
});

// `paused` is REVERSIBLE and `revoked` is TERMINAL, and the difference is deliberate. Revoking
// leaves a policy unenactable for ever: terms are frozen once active, and enactPolicy demands
// status='pending', so a revoked policy cannot come back without a new proposal and a new human
// approval. The founder asked for both verbs (directive §2: "review, enact, pause and revoke"), and
// giving pause the terminal meaning would have made the gentler control the destructive one.
//
// Pause is NOT a second kill switch. The kill switch stays supreme and additive and can halt every
// policy decision by agent name; pause is a property of one policy, and `withinBounds` ignores it
// for free because it already requires status='active'.
const STATUSES = ['pending', 'active', 'paused', 'revoked', 'superseded'];

// A policy may only ever authorize capabilities the kill switch knows how to stop. A capability
// that cannot be stopped by name must not become autonomous: K8's rule applied to authorization.
const AUTHORIZABLE_CAPABILITIES = Object.freeze(['email.send', 'whatsapp.send', 'llm.call']);

// Enacting a policy is itself an approved action, and it has its own action kind so that no
// unrelated approval can be presented as authority for autonomy.
const ENACT_ACTION_KIND = 'autonomy.policy.enact';

const ENACTOR_ROLES = Object.freeze(['admin', 'ceo', 'owner']);

// ── READING MONEY AND RECIPIENTS OUT OF A FROZEN PAYLOAD ─────────────────────
//
// Both lists are CLOSED. An unrecognised key that looks like it carries a recipient is treated as
// a recipient this module cannot evaluate, and refuses — rather than being skipped, which is how
// a `bcc` nobody listed would have left an allowlist decorative.
const AMOUNT_KEYS = Object.freeze(['amount_usd', 'total_usd', 'value_usd', 'amount', 'total']);
const RECIPIENT_KEYS = Object.freeze(['to', 'cc', 'bcc', 'to_email', 'recipient', 'recipients', 'email', 'emails']);
const RECIPIENT_SHAPED = /(^|_)(to|cc|bcc|recipient|recipients|email|emails)(_|$)/i;

const KNOWN_BOUNDS = Object.freeze([
  'max_amount_usd', 'recipient_domains', 'require_fields', 'max_per_day', 'max_total',
  'release_cap_usd',
]);

const DDL = [
  // NOT a kernel table, so not under K1 scope discipline — which is why this module is its single
  // accessor. The table name appears nowhere else in the repository, and every statement below
  // carries `company_id = $1` from the resolved context, so a caller cannot forget the predicate
  // for the reason scope.js gives: callers never write it.
  `CREATE TABLE IF NOT EXISTS office_autonomy_policies (
     id             TEXT NOT NULL,
     company_id     TEXT NOT NULL REFERENCES companies(id),
     version        INT  NOT NULL DEFAULT 1,
     supersedes     TEXT,
     action_kinds   TEXT[] NOT NULL,
     agents         TEXT[],
     bounds         JSONB NOT NULL DEFAULT '{}'::jsonb,
     expires_at     TIMESTAMPTZ,
     terms_digest   TEXT NOT NULL,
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
     CONSTRAINT office_autonomy_policies_status_check
       CHECK (status IN ('pending','active','paused','revoked','superseded')),
     -- An ACTIVE policy without a named enactor and a bound approval is the state this module
     -- exists to make unreachable. The check is here so it is unreachable from a psql session too,
     -- which is outside the reach of any JavaScript guard.
     CONSTRAINT office_autonomy_policies_enacted_evidence CHECK (
       status <> 'active' OR (enacted_by IS NOT NULL AND approval_id IS NOT NULL AND enacted_at IS NOT NULL)
     ),
     CONSTRAINT office_autonomy_policies_kinds_nonempty CHECK (array_length(action_kinds, 1) >= 1)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_autonomy_policies_live
     ON office_autonomy_policies (company_id, status)`,
  // `CREATE TABLE IF NOT EXISTS` does not alter a table that already exists, so a dev database
  // created before `paused` existed would keep the old CHECK and reject every pause with a
  // constraint violation. Idempotent and additive: it only ever widens the accepted set.
  `ALTER TABLE office_autonomy_policies DROP CONSTRAINT IF EXISTS office_autonomy_policies_status_check`,
  `ALTER TABLE office_autonomy_policies ADD CONSTRAINT office_autonomy_policies_status_check
     CHECK (status IN ('pending','active','paused','revoked','superseded'))`,

  // ── TERMS ARE IMMUTABLE ONCE ACTIVE ──────────────────────────────────────
  //
  // "versioned ... and its immutable terms". The enacting approval is bound to a digest of the
  // terms, so terms that could still change after enactment would make that binding meaningless:
  // the human approved digest X and the live policy would authorize Y. A trigger, not a
  // convention, because a convention is a thing a later migration forgets.
  `CREATE OR REPLACE FUNCTION office_autonomy_policies_freeze() RETURNS trigger AS $fn$
   BEGIN
     -- 'paused' is included deliberately. Freezing only on 'active' would leave the sequence
     -- pause → rewrite the terms → resume as a way to change what a human approved, which is the
     -- exact binding this trigger exists to protect.
     IF OLD.status IN ('active','paused') AND (
          NEW.action_kinds IS DISTINCT FROM OLD.action_kinds
       OR NEW.agents       IS DISTINCT FROM OLD.agents
       OR NEW.bounds       IS DISTINCT FROM OLD.bounds
       OR NEW.expires_at   IS DISTINCT FROM OLD.expires_at
       OR NEW.version      IS DISTINCT FROM OLD.version
       OR NEW.terms_digest IS DISTINCT FROM OLD.terms_digest
     ) THEN
       RAISE EXCEPTION 'the terms of an active autonomy policy are immutable: supersede it with a new version instead (policy %, company %)', OLD.id, OLD.company_id;
     END IF;
     RETURN NEW;
   END;
   $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_office_autonomy_policies_freeze ON office_autonomy_policies`,
  `CREATE TRIGGER trg_office_autonomy_policies_freeze
     BEFORE UPDATE ON office_autonomy_policies
     FOR EACH ROW EXECUTE FUNCTION office_autonomy_policies_freeze()`,

  // ── ATOMIC USAGE ACCOUNTING ──────────────────────────────────────────────
  //
  // "Enforce atomic usage accounting so concurrent agents cannot exceed policy limits." A
  // read-then-write cannot do that: two agents both read 4 of 5 and both proceed. So the limit
  // lives in the WHERE clause of a single conditional UPSERT and the database decides.
  //
  // `bucket` is 'day:YYYY-MM-DD' (UTC) or 'total', so one atomic path serves both the daily and
  // the cumulative limit §5 asks for.
  `CREATE TABLE IF NOT EXISTS office_autonomy_policy_usage (
     company_id  TEXT NOT NULL,
     policy_id   TEXT NOT NULL,
     bucket      TEXT NOT NULL,
     used        INT  NOT NULL DEFAULT 0,
     updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (company_id, policy_id, bucket),
     CONSTRAINT office_autonomy_policy_usage_nonneg CHECK (used >= 0)
   )`,

  // Append-only. A policy-made decision must be auditable independently of the approval row,
  // because `office_approvals.resolved_by` is a single text column and a revoked policy would
  // otherwise leave no trace of what it authorized while it was live. It is also how
  // revalidateForRelease discovers which policy authorized a given approval.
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
  `CREATE INDEX IF NOT EXISTS idx_office_autonomy_policy_events_approval
     ON office_autonomy_policy_events (company_id, approval_id, at DESC)`,
];

async function migrateAutonomyPolicy(deps = {}) {
  const query = (deps && deps.query) || require('../db').query;
  for (const stmt of DDL) await query(stmt);
  return { statements: DDL.length };
}

const q = (deps) => (deps && deps.query) || require('../db').query;
const clock = (deps) => (deps && deps.now ? deps.now() : Date.now());

// ── THE TERMS DIGEST ─────────────────────────────────────────────────────────
//
// Canonical, key-sorted JSON so the same terms always produce the same digest regardless of the
// order a caller happened to build the object in. This digest is what the enacting human's
// approval is bound to, so an unstable digest would mean a policy drifting out of its own
// authorization without anybody editing anything.
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}

function termsOf({ actionKinds, agents = null, bounds = {}, expiresAt = null, version = 1 }) {
  return {
    version: Number(version) || 1,
    action_kinds: [...(actionKinds || [])].map(String).sort(),
    agents: agents && agents.length ? [...agents].map(String).sort() : null,
    bounds: bounds && typeof bounds === 'object' ? bounds : {},
    // An unreadable expiry must not throw here. `new Date('next tuesday').toISOString()` raises
    // "Invalid time value", and this function is called on EVERY evaluation of EVERY policy — so
    // one malformed row would have taken down authorization for every other policy in the company,
    // turning a bad value into an outage. The raw value is carried into the digest instead, and
    // withinBounds refuses it on its own terms (`expiry_unreadable`). Found by its own test.
    expires_at: expiresAt
      ? (Number.isFinite(Date.parse(expiresAt)) ? new Date(expiresAt).toISOString() : String(expiresAt))
      : null,
  };
}

function termsDigest(terms) {
  return crypto.createHash('sha256').update(canonical(terms)).digest('hex');
}

// The digest of a stored row, recomputed from the row rather than trusted from the column — so a
// hand-edited `terms_digest` cannot make altered terms look authorized.
function digestOfRow(row) {
  return termsDigest(termsOf({
    actionKinds: row.action_kinds, agents: row.agents, bounds: row.bounds,
    expiresAt: row.expires_at, version: row.version,
  }));
}

async function logEvent(ctx, { policyId = null, approvalId = null, actionKind = null, outcome, reason, actor = null, detail = null }, deps = {}) {
  // Evidence is best-effort; the verdict is not. A failure to log never changes an outcome.
  try {
    await q(deps)(
      `INSERT INTO office_autonomy_policy_events
         (company_id, policy_id, approval_id, action_kind, outcome, reason, actor, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ctx.companyId, policyId, approvalId, actionKind, outcome, reason, actor,
        detail ? JSON.stringify(detail) : null]
    );
  } catch (_) { /* deliberate */ }
}

// ── BOUNDS: A PURE PREDICATE ─────────────────────────────────────────────────
//
// Pure and synchronous on purpose, with the clock injected. The decision about whether an action
// is within policy must be testable without a database, because the adversarial cases — a second
// recipient field, an ambiguous amount, an expired policy, a bound that cannot be read — are
// precisely the ones nobody sets up in an integration fixture.
//
// Returns { within: boolean, reason: string }. `within: true` means PROVEN inside the terms.
function withinBounds({ actionKind, payload, policy, agent = null, now = Date.now() }) {
  if (!policy || policy.status !== 'active') return { within: false, reason: 'policy_not_active' };

  // Time-bounded. An expired policy is not a policy; it is a historical record.
  if (policy.expires_at) {
    const exp = Date.parse(policy.expires_at instanceof Date ? policy.expires_at.toISOString() : policy.expires_at);
    if (!Number.isFinite(exp)) return { within: false, reason: 'expiry_unreadable' };
    if (now >= exp) return { within: false, reason: 'policy_expired' };
  }

  const kinds = Array.isArray(policy.action_kinds) ? policy.action_kinds : [];
  if (!kinds.includes(actionKind)) return { within: false, reason: 'action_kind_not_declared' };

  // Agent restriction. A policy naming agents and an action with no agent supplied cannot be shown
  // to be inside the restriction, so it refuses rather than assuming.
  if (Array.isArray(policy.agents) && policy.agents.length) {
    if (!agent) return { within: false, reason: 'agent_not_supplied_so_restriction_unprovable' };
    if (!policy.agents.includes(agent)) return { within: false, reason: `agent_not_authorized:${agent}` };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { within: false, reason: 'payload_not_an_object' };
  }

  const bounds = (policy.bounds && typeof policy.bounds === 'object') ? policy.bounds : {};

  // An unknown bound key is a refusal, not an ignored field. A policy written against a future
  // version of this module would otherwise appear to constrain something it does not.
  const unknown = Object.keys(bounds).filter((k) => !KNOWN_BOUNDS.includes(k));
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
  // means this module cannot say which the ceiling governs, and picking the smaller is how a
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

  return { within: true, reason: 'within_declared_terms' };
}

// ── ENACTOR AUTHORITY, REVALIDATED AT USE TIME ───────────────────────────────
//
// §2: policy authorization "must not bypass any applicable stop or revoked authority". A policy
// enacted by an admin who has since left must not keep authorizing work in their name — the same
// failure release()'s signatory check exists for, arriving by a different route: there, a letter
// going out over a departed person's name; here, autonomy running on a departed person's
// authority. Revalidating at use time means a departure disables it without anyone remembering to
// revoke the policy.
async function enactorStillAuthorized(policy, deps = {}) {
  if (!policy.enacted_by) return { ok: false, reason: 'no_enactor_recorded' };
  let row;
  try {
    row = (await q(deps)(
      `SELECT id, name, email, role, is_active FROM users
        WHERE LOWER(email) = LOWER($1) OR id = $1
        ORDER BY is_active DESC LIMIT 1`, [policy.enacted_by]
    )).rows[0];
  } catch (e) {
    // Unknowable authority is not authority.
    return { ok: false, reason: 'enactor_unverifiable', detail: e.message };
  }
  if (!row || Number(row.is_active) !== 1) return { ok: false, reason: 'enactor_no_longer_active' };
  if (!ENACTOR_ROLES.includes(String(row.role || '').toLowerCase())) {
    return { ok: false, reason: `enactor_role_revoked:${row.role}` };
  }
  return { ok: true, enactor: row.email || row.id };
}

// ── PROPOSE ──────────────────────────────────────────────────────────────────
//
// Open to anyone. Writes status='pending' with enacted_by, enacted_at and approval_id explicitly
// NULL. Nothing downstream treats a pending policy as authorization — withinBounds refuses it on
// its first line. Returns the terms digest, which is what a human's enacting approval must carry.
async function proposePolicy(ctx, {
  id, actionKinds, agents = null, bounds = {}, expiresAt = null, version = 1,
  supersedes = null, reason, proposedBy = null,
}, deps = {}) {
  assertContext(ctx);
  if (!id) throw new Error('proposePolicy requires an id');
  if (!reason) throw new Error('proposePolicy requires a reason: it is what the enacting human reads');
  if (!Array.isArray(actionKinds) || !actionKinds.length) {
    throw new Error('proposePolicy requires at least one action kind: a policy over nothing authorizes nothing');
  }
  const bad = actionKinds.filter((k) => !AUTHORIZABLE_CAPABILITIES.includes(k));
  if (bad.length) {
    throw new Error(`proposePolicy refuses action kinds the kill switch cannot stop by name: ${bad.join(', ')}`
      + ` (stoppable: ${AUTHORIZABLE_CAPABILITIES.join(', ')})`);
  }
  if (expiresAt && !Number.isFinite(Date.parse(expiresAt))) {
    throw new Error('proposePolicy refuses an unreadable expiry');
  }
  // Validate the bounds NOW, against a synthetic payload, so a malformed policy is rejected at
  // proposal rather than silently refusing every action once enacted — a policy that never fires
  // looks identical to a policy nobody needed.
  const probe = withinBounds({
    actionKind: actionKinds[0], payload: {}, agent: (agents && agents[0]) || null,
    policy: { status: 'active', action_kinds: actionKinds, agents, bounds },
  });
  if (/malformed|unknown_bound|must_be_literal/.test(probe.reason)) {
    throw new Error(`proposePolicy refuses malformed bounds: ${probe.reason}`);
  }

  const terms = termsOf({ actionKinds, agents, bounds, expiresAt, version });
  const digest = termsDigest(terms);

  const res = await q(deps)(
    `INSERT INTO office_autonomy_policies
       (id, company_id, version, supersedes, action_kinds, agents, bounds, expires_at,
        terms_digest, reason, status, proposed_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,'pending',$11)
     ON CONFLICT (company_id, id) DO NOTHING
     RETURNING id, status, terms_digest`,
    [id, ctx.companyId, Number(version) || 1, supersedes, actionKinds,
      agents && agents.length ? agents : null, JSON.stringify(bounds),
      expiresAt ? new Date(expiresAt).toISOString() : null, digest, reason, proposedBy]
  );
  const row = res.rows[0];
  await logEvent(ctx, {
    policyId: id, outcome: row ? 'proposed' : 'proposal_conflict', reason, actor: proposedBy,
    detail: { terms, terms_digest: digest },
  }, deps);
  if (!row) return { policyId: id, status: null, created: false, termsDigest: digest };
  return { policyId: row.id, status: row.status, created: true, termsDigest: row.terms_digest, terms };
}

// ── ENACT ────────────────────────────────────────────────────────────────────
//
// The only path from pending to active, and the place §2's binding requirement is met:
//
//   "Validate that the approval used to enact a policy is explicitly bound to that exact policy
//    and its immutable terms."
//
// So the approval must exist, be APPROVED (a human actually decided it), be of the dedicated kind
// `autonomy.policy.enact`, and its FROZEN payload must carry this policy's id and the sha256 of
// its terms as recomputed from the row. Reusing some other approval, or an approval naming
// different terms, is refused. Enacting autonomy is therefore itself an approved action.
async function enactPolicy(ctx, { policyId, approvalId, actorUserId }, deps = {}) {
  assertContext(ctx);
  if (!policyId) return { enacted: false, reason: 'no_policy_id' };
  if (!approvalId) return { enacted: false, reason: 'no_approval_id' };
  if (!actorUserId) return { enacted: false, reason: 'no_actor' };

  // The actor, checked AT WRITE TIME against users, so a role revoked yesterday cannot enact a
  // policy today. capability-registry.js's rule, and the reason it is a query not a claim.
  let actor;
  try {
    actor = (await q(deps)(
      `SELECT id, name, email, role, is_active FROM users WHERE id = $1`, [actorUserId]
    )).rows[0];
  } catch (e) {
    return { enacted: false, reason: 'actor_unverifiable', detail: e.message };
  }
  if (!actor || Number(actor.is_active) !== 1) {
    await logEvent(ctx, { policyId, approvalId, outcome: 'enactment_refused', reason: 'actor_not_active', actor: actorUserId }, deps);
    return { enacted: false, reason: 'actor_not_active' };
  }
  if (!ENACTOR_ROLES.includes(String(actor.role || '').toLowerCase())) {
    await logEvent(ctx, { policyId, approvalId, outcome: 'enactment_refused', reason: `actor_role_insufficient:${actor.role}`, actor: actorUserId }, deps);
    return { enacted: false, reason: 'actor_role_insufficient', role: actor.role };
  }

  // The policy, and its digest recomputed from the row rather than read from the column.
  let policy;
  try {
    policy = (await q(deps)(
      `SELECT id, version, action_kinds, agents, bounds, expires_at, terms_digest, status
         FROM office_autonomy_policies WHERE company_id = $1 AND id = $2`,
      [ctx.companyId, policyId]
    )).rows[0];
  } catch (e) {
    return { enacted: false, reason: 'policy_unreadable', detail: e.message };
  }
  if (!policy) return { enacted: false, reason: 'no_such_policy_for_this_company' };
  if (policy.status !== 'pending') return { enacted: false, reason: `not_pending:${policy.status}` };

  const recomputed = digestOfRow(policy);
  if (recomputed !== policy.terms_digest) {
    // The stored digest and the stored terms disagree: somebody edited one of them directly.
    await logEvent(ctx, { policyId, approvalId, outcome: 'enactment_refused', reason: 'terms_digest_mismatch_on_row', actor: actor.email || actor.id }, deps);
    return { enacted: false, reason: 'policy_terms_digest_mismatch' };
  }

  // The enacting approval, read through the sanctioned accessor and company-scoped by it.
  let ap;
  try {
    ap = await scope.approvalForReview(ctx, approvalId, deps);
  } catch (e) {
    return { enacted: false, reason: 'enacting_approval_unreadable', detail: e.message };
  }
  if (!ap) return { enacted: false, reason: 'no_such_approval_for_this_company' };
  if (ap.status !== 'approved') return { enacted: false, reason: `enacting_approval_not_approved:${ap.status}` };
  if (ap.action_kind !== ENACT_ACTION_KIND) {
    return { enacted: false, reason: `enacting_approval_wrong_kind:${ap.action_kind}`,
      detail: `an approval presented as authority for autonomy must be of kind ${ENACT_ACTION_KIND}` };
  }
  const ep = ap.action_payload || {};
  if (ep.policy_id !== policyId) {
    return { enacted: false, reason: 'enacting_approval_names_another_policy',
      detail: `approval names ${ep.policy_id || '(nothing)'}, enactment is for ${policyId}` };
  }
  if (ep.terms_digest !== recomputed) {
    return { enacted: false, reason: 'enacting_approval_terms_mismatch',
      detail: 'the human approved different terms from the ones now stored; re-propose and re-approve' };
  }

  // Arbitrated on status='pending', for the same reason decideApproval is: a prior SELECT the
  // caller is trusted to have done is not a guard.
  const res = await q(deps)(
    `UPDATE office_autonomy_policies
        SET status='active', enacted_by=$3, enacted_at=NOW(), approval_id=$4
      WHERE company_id=$1 AND id=$2 AND status='pending'
      RETURNING id, status, version, action_kinds, bounds, expires_at`,
    [ctx.companyId, policyId, actor.email || actor.id, approvalId]
  );
  const row = res.rows[0];
  if (!row) {
    await logEvent(ctx, { policyId, approvalId, outcome: 'enactment_refused', reason: 'not_pending_at_write', actor: actor.email || actor.id }, deps);
    return { enacted: false, reason: 'not_pending' };
  }
  await logEvent(ctx, {
    policyId, approvalId, outcome: 'enacted',
    reason: `enacted by ${actor.email || actor.id} under approval ${approvalId} (terms ${recomputed.slice(0, 12)}…)`,
    actor: actor.email || actor.id,
    detail: { version: row.version, terms_digest: recomputed, approval_id: approvalId },
  }, deps);
  return { enacted: true, policyId: row.id, status: row.status, version: row.version, termsDigest: recomputed };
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

// ── PAUSE AND RESUME ────────────────────────────────────────────────────────
//
// Reversible, arbitrated on the status it expects to find, and never a route back into `active`
// for anything that was revoked: `resumePolicy` demands status='paused', so a revoked policy stays
// revoked. The terms are frozen in both states, so a pause cannot be used to rewrite what the
// founder approved.
async function pausePolicy(ctx, { policyId, actorUserId, reason }, deps = {}) {
  assertContext(ctx);
  if (!policyId) return { paused: false, reason: 'no_policy_id' };
  if (!reason) return { paused: false, reason: 'no_reason' };
  const res = await q(deps)(
    `UPDATE office_autonomy_policies SET status='paused'
      WHERE company_id=$1 AND id=$2 AND status='active'
      RETURNING id, status`,
    [ctx.companyId, policyId]
  );
  const row = res.rows[0];
  await logEvent(ctx, { policyId, outcome: row ? 'paused' : 'pause_noop', reason, actor: actorUserId || null }, deps);
  return row ? { paused: true, policyId: row.id } : { paused: false, reason: 'not_active' };
}

async function resumePolicy(ctx, { policyId, actorUserId, reason }, deps = {}) {
  assertContext(ctx);
  if (!policyId) return { resumed: false, reason: 'no_policy_id' };
  if (!reason) return { resumed: false, reason: 'no_reason' };
  const res = await q(deps)(
    `UPDATE office_autonomy_policies SET status='active'
      WHERE company_id=$1 AND id=$2 AND status='paused'
      RETURNING id, status`,
    [ctx.companyId, policyId]
  );
  const row = res.rows[0];
  await logEvent(ctx, { policyId, outcome: row ? 'resumed' : 'resume_noop', reason, actor: actorUserId || null }, deps);
  return row ? { resumed: true, policyId: row.id } : { resumed: false, reason: 'not_paused' };
}

// What a policy has spent of its limits. Read-only, for the founder interface — the authoritative
// decision is still the atomic claim, not this view, because a number read and then acted on is
// the lost update this module exists to avoid.
async function usageFor(ctx, policyId, { now = null } = {}, deps = {}) {
  assertContext(ctx);
  const at = now === null ? clock(deps) : now;
  const res = await q(deps)(
    `SELECT bucket, used FROM office_autonomy_policy_usage
      WHERE company_id=$1 AND policy_id=$2 AND bucket IN ($3,'total')`,
    [ctx.companyId, policyId, dayBucket(at)]
  );
  const by = {};
  for (const r of res.rows) by[r.bucket] = Number(r.used) || 0;
  return { today: by[dayBucket(at)] || 0, total: by.total || 0, day_bucket: dayBucket(at) };
}

async function listPolicies(ctx, { status = null } = {}, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, version, supersedes, action_kinds, agents, bounds, expires_at, terms_digest,
            reason, status, proposed_by, proposed_at, enacted_by, enacted_at, approval_id,
            revoked_by, revoked_at, revoke_reason
       FROM office_autonomy_policies
      WHERE company_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY proposed_at DESC`,
    [ctx.companyId, status]
  );
  return res.rows;
}

// ── ATOMIC USAGE ────────────────────────────────────────────────────────────
//
// One conditional UPSERT per bucket. The limit is the WHERE clause, so the DATABASE decides
// whether the unit was available — two concurrent agents cannot both claim the last one. A
// read-then-write here would be the classic lost update, and "concurrent agents cannot exceed
// policy limits" would be a comment rather than a property.
const dayBucket = (now) => `day:${new Date(now).toISOString().slice(0, 10)}`;

async function claimUsage(ctx, { policyId, bucket, cap }, deps = {}) {
  if (!Number.isFinite(cap) || cap <= 0) return { claimed: false, reason: 'cap_not_positive', cap };
  const res = await q(deps)(
    `INSERT INTO office_autonomy_policy_usage (company_id, policy_id, bucket, used)
     VALUES ($1,$2,$3,1)
     ON CONFLICT (company_id, policy_id, bucket) DO UPDATE
       SET used = office_autonomy_policy_usage.used + 1, updated_at = NOW()
       WHERE office_autonomy_policy_usage.used < $4
     RETURNING used`,
    [ctx.companyId, policyId, bucket, cap]
  );
  const row = res.rows[0];
  return row ? { claimed: true, used: Number(row.used), cap } : { claimed: false, reason: 'limit_reached', cap };
}

// Releasing a claim is best-effort and never changes a verdict. If it fails, the unit stays
// counted — which is the SAFE direction: counting an action that did not happen against a ceiling
// costs one unit of autonomy, while failing to count one that did would let a limit be exceeded.
async function releaseUsage(ctx, { policyId, bucket }, deps = {}) {
  try {
    await q(deps)(
      `UPDATE office_autonomy_policy_usage SET used = used - 1, updated_at = NOW()
        WHERE company_id=$1 AND policy_id=$2 AND bucket=$3 AND used > 0`,
      [ctx.companyId, policyId, bucket]
    );
    return true;
  } catch (_) { return false; }
}

// ── THE INTEGRATION POINT ────────────────────────────────────────────────────
//
// Given a PENDING approval, record an approved decision if — and only if — an active policy's
// terms provably contain the stored payload, the enacting human still holds authority, no stop
// applies, and a usage unit was atomically claimed.
//
// Returns { autoApproved: boolean, reason, policyId? }. NEVER THROWS. A refusal is the expected
// outcome and a caller that treated an exception as the only failure mode would proceed to
// release() believing it had an answer.
async function considerForAutoApproval(ctx, { approvalId, agent = null }, deps = {}) {
  try {
    assertContext(ctx);
  } catch (_) {
    return { autoApproved: false, reason: 'no_company_context' };
  }
  if (!approvalId) return { autoApproved: false, reason: 'no_approval_id' };
  const now = clock(deps);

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

  // A policy may never authorize its own enactment. Otherwise a policy covering
  // `autonomy.policy.enact` would let the office grant itself new authority.
  if (actionKind === ENACT_ACTION_KIND) {
    return { autoApproved: false, reason: 'policy_enactment_is_never_autonomous' };
  }

  // 2. CANDIDATE POLICIES.
  let policies;
  try {
    policies = await listPolicies(ctx, { status: 'active' }, deps);
  } catch (e) {
    return { autoApproved: false, reason: 'policies_unreadable', detail: e.message };
  }
  if (!policies.length) return { autoApproved: false, reason: 'no_active_policy' };

  const covering = [];
  const rejections = [];
  for (const p of policies) {
    // Terms that disagree with their own digest are not terms a human approved.
    if (digestOfRow(p) !== p.terms_digest) { rejections.push(`${p.id}:terms_digest_mismatch`); continue; }
    const v = withinBounds({ actionKind, payload: row.action_payload, policy: p, agent, now });
    if (v.within) covering.push(p); else rejections.push(`${p.id}:${v.reason}`);
  }
  if (!covering.length) {
    return { autoApproved: false, reason: 'no_policy_covers_this_action', detail: rejections.join(' | ') };
  }
  const policy = covering[0];

  // 3. REVOKED AUTHORITY. The enacting human must still hold it.
  const auth = await enactorStillAuthorized(policy, deps);
  if (!auth.ok) {
    await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'refused_authority', reason: auth.reason }, deps);
    return { autoApproved: false, reason: auth.reason, detail: auth.detail || null, policyId: policy.id };
  }

  // 4. A STOP ALWAYS WINS. Consulted after terms so the recorded reason is the useful one, and
  //    before anything is written so a stop can never be out-raced.
  //
  //    checkStopped RETURNS THE STOP OBJECT OR NULL — not a boolean — and does not throw on a
  //    database failure: for a consequential lookup it manufactures a synthetic global stop
  //    carrying `unknown: true`, which is the fail-closed path. Both are the same branch here:
  //    truthy means refuse. (Written as `stopped.stopped` first, which would have read "never
  //    stopped" — the exact defect class of asserting a shape instead of reading it.)
  const stopped = await stopFor(ctx, actionKind, deps);
  if (stopped) {
    recordStopRefusal(ctx, stopped, { approvalId, actionKind, policyId: policy.id }, deps);
    await logEvent(ctx, {
      policyId: policy.id, approvalId, actionKind,
      outcome: stopped.unknown ? 'refused_kill_state_unknown' : 'refused_by_stop',
      reason: stopped.reason || 'stopped',
    }, deps);
    return {
      autoApproved: false, reason: stopped.unknown ? 'kill_state_unknown' : 'stopped',
      detail: stopped.reason || null,
      stop: { scope_type: stopped.scope_type, scope_key: stopped.scope_key },
      policyId: policy.id,
    };
  }

  // 5. ATOMIC USAGE, daily then cumulative. Claimed BEFORE the decision is written, and released
  //    if the decision does not land — so the window in which a unit is held but unused is the
  //    duration of one UPDATE, and the only possible error is counting one too many.
  const claimed = [];
  const b = policy.bounds || {};
  for (const [key, bucket] of [['max_per_day', dayBucket(now)], ['max_total', 'total']]) {
    if (b[key] === undefined) continue;
    const cap = Number(b[key]);
    if (!Number.isFinite(cap) || cap < 0) {
      for (const c of claimed) await releaseUsage(ctx, { policyId: policy.id, bucket: c }, deps);
      return { autoApproved: false, reason: `${key}_malformed`, policyId: policy.id };
    }
    let r;
    try {
      r = await claimUsage(ctx, { policyId: policy.id, bucket, cap }, deps);
    } catch (e) {
      for (const c of claimed) await releaseUsage(ctx, { policyId: policy.id, bucket: c }, deps);
      return { autoApproved: false, reason: 'usage_accounting_unavailable', detail: e.message, policyId: policy.id };
    }
    if (!r.claimed) {
      for (const c of claimed) await releaseUsage(ctx, { policyId: policy.id, bucket: c }, deps);
      await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'refused_limit',
        reason: `${key} reached (cap ${cap}, bucket ${bucket})` }, deps);
      return { autoApproved: false, reason: 'limit_reached', limit: key, cap, policyId: policy.id };
    }
    claimed.push(bucket);
  }

  // 6. RECORD THE DECISION through the same arbitrated kernel path a human uses. `resolvedBy`
  //    names BOTH the policy and the human whose authority it runs on, because "approved by a
  //    policy" with no human in the string is not an audit trail.
  const resolvedBy = `policy:${policy.id}@v${policy.version} (authority ${auth.enactor})`;
  const resolution = `auto-approved under autonomy policy ${policy.id} v${policy.version}`
    + ` (terms ${policy.terms_digest.slice(0, 12)}…): ${policy.reason}`;
  let decided;
  try {
    decided = await scope.decideApproval(ctx, {
      id: approvalId, decision: 'approved', resolvedBy, resolution,
    }, deps);
  } catch (e) {
    for (const c of claimed) await releaseUsage(ctx, { policyId: policy.id, bucket: c }, deps);
    await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'decision_failed', reason: e.message }, deps);
    return { autoApproved: false, reason: 'decision_failed', detail: e.message, policyId: policy.id };
  }
  if (!decided) {
    // The row stopped being pending between the read and the write. Not an error: the arbitration
    // worked. Give the units back.
    for (const c of claimed) await releaseUsage(ctx, { policyId: policy.id, bucket: c }, deps);
    return { autoApproved: false, reason: 'no_longer_pending', policyId: policy.id };
  }

  await logEvent(ctx, {
    policyId: policy.id, approvalId, actionKind, outcome: 'auto_approved',
    reason: resolution, actor: resolvedBy,
    detail: { version: policy.version, terms_digest: policy.terms_digest, agent,
      buckets_claimed: claimed, policy_approval_id: policy.approval_id },
  }, deps);

  // NOTE WHAT HAS *NOT* HAPPENED. Nothing has been sent. release() remains the only route to the
  // payload and will still apply the signatory check, the budget gate and single-use arbitration.
  return {
    autoApproved: true, policyId: policy.id, version: policy.version, approvalId,
    status: decided.status,
    releaseCapUsd: b.release_cap_usd === undefined ? null : Number(b.release_cap_usd),
  };
}

async function stopFor(ctx, actionKind, deps) {
  try {
    return await autonomy.checkStopped(
      { company: ctx.companyId, capability: actionKind, agent: 'autonomy-policy', workflow: 'policy-authorization' },
      { consequential: true, deps }
    );
  } catch (e) {
    // Defensive only: checkStopped is written not to throw. If it ever does, that is not permission.
    return { scope_type: 'global', scope_key: '', reason: `kill-state unreadable (${e.message})`, unknown: true };
  }
}

function recordStopRefusal(ctx, stopped, { approvalId, actionKind, policyId }, deps) {
  // Synchronous and self-logging; takes the stop object, not loose fields.
  try {
    autonomy.recordRefusal({
      stop: stopped,
      what: `policy-authorization of ${approvalId} (${actionKind}) under policy ${policyId}`,
      detail: { approval_id: approvalId, policy_id: policyId, company_id: ctx.companyId },
      deps,
    });
  } catch (_) { /* the refusal stands whether or not it could be recorded */ }
}

// ── THE RECHECK IMMEDIATELY BEFORE EXECUTION ─────────────────────────────────
//
// §2: "Recheck policy validity and applicable limits immediately before consequential execution."
//
// Approval and execution are separated in time by design, and everything that made the
// authorization valid can change in that gap: the policy revoked, expired or superseded, the
// enacting admin gone, a stop placed. release()'s signatory check exists because exactly this
// happened with a departed signatory; this is the same precaution for the authority rather than
// the signature.
//
// The authorizing policy is discovered from the append-only event log, not parsed out of
// `resolved_by`, because a format somebody later reformats is not a lookup key.
//
// Returns { valid: boolean, reason, policyId? }. A human-approved action returns
// { valid: true, reason: 'not_policy_authorized' }: this gate speaks only about policy authority
// and must never block an action a person decided.
async function revalidateForRelease(ctx, { approvalId }, deps = {}) {
  try {
    assertContext(ctx);
  } catch (_) {
    return { valid: false, reason: 'no_company_context' };
  }
  if (!approvalId) return { valid: false, reason: 'no_approval_id' };
  const now = clock(deps);

  let ev;
  try {
    ev = (await q(deps)(
      `SELECT policy_id, action_kind FROM office_autonomy_policy_events
        WHERE company_id=$1 AND approval_id=$2 AND outcome='auto_approved'
        ORDER BY at DESC LIMIT 1`,
      [ctx.companyId, approvalId]
    )).rows[0];
  } catch (e) {
    // If we cannot tell whether a policy authorized this, we must not assume a human did.
    return { valid: false, reason: 'authorization_provenance_unreadable', detail: e.message };
  }
  if (!ev) return { valid: true, reason: 'not_policy_authorized' };

  let policy;
  try {
    policy = (await q(deps)(
      `SELECT id, version, action_kinds, agents, bounds, expires_at, terms_digest, status,
              enacted_by, approval_id, reason
         FROM office_autonomy_policies WHERE company_id=$1 AND id=$2`,
      [ctx.companyId, ev.policy_id]
    )).rows[0];
  } catch (e) {
    return { valid: false, reason: 'policy_unreadable', detail: e.message, policyId: ev.policy_id };
  }
  if (!policy) return { valid: false, reason: 'authorizing_policy_gone', policyId: ev.policy_id };
  if (policy.status !== 'active') return { valid: false, reason: `policy_${policy.status}`, policyId: policy.id };
  if (digestOfRow(policy) !== policy.terms_digest) {
    return { valid: false, reason: 'policy_terms_digest_mismatch', policyId: policy.id };
  }
  if (policy.expires_at) {
    const exp = Date.parse(policy.expires_at instanceof Date ? policy.expires_at.toISOString() : policy.expires_at);
    if (!Number.isFinite(exp) || now >= exp) return { valid: false, reason: 'policy_expired', policyId: policy.id };
  }

  const auth = await enactorStillAuthorized(policy, deps);
  if (!auth.ok) return { valid: false, reason: auth.reason, policyId: policy.id };

  const stopped = await stopFor(ctx, ev.action_kind || 'email.send', deps);
  if (stopped) {
    recordStopRefusal(ctx, stopped, { approvalId, actionKind: ev.action_kind, policyId: policy.id }, deps);
    await logEvent(ctx, {
      policyId: policy.id, approvalId, actionKind: ev.action_kind,
      outcome: stopped.unknown ? 'release_blocked_kill_state_unknown' : 'release_blocked_by_stop',
      reason: stopped.reason || 'stopped',
    }, deps);
    return {
      valid: false, reason: stopped.unknown ? 'kill_state_unknown' : 'stopped',
      detail: stopped.reason || null, policyId: policy.id,
    };
  }

  return {
    valid: true, reason: 'policy_still_valid', policyId: policy.id, version: policy.version,
    releaseCapUsd: (policy.bounds || {}).release_cap_usd === undefined
      ? null : Number((policy.bounds || {}).release_cap_usd),
  };
}

module.exports = {
  STATUSES, AUTHORIZABLE_CAPABILITIES, AMOUNT_KEYS, RECIPIENT_KEYS, KNOWN_BOUNDS,
  ENACT_ACTION_KIND, ENACTOR_ROLES, DDL,
  migrateAutonomyPolicy,
  termsOf, termsDigest, digestOfRow, withinBounds,
  proposePolicy, enactPolicy, revokePolicy, pausePolicy, resumePolicy, listPolicies, usageFor,
  claimUsage, releaseUsage, dayBucket,
  considerForAutoApproval, revalidateForRelease,
};
