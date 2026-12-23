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

// ── THE BUSINESS KIND AND THE CAPABILITY ARE NOT THE SAME WORD ──────────────
//
// Found 2026-12-15 by building the end-to-end acceptance and watching `proposePolicy` refuse:
//
//     proposePolicy refuses action kinds the kill switch cannot stop by name:
//       send_prospect_outreach_email (stoppable: email.send, whatsapp.send, llm.call)
//
// That refusal is RIGHT — a standing authorization over something the emergency stop cannot reach
// would be an authority nobody can withdraw. But every approval this system actually creates carries
// a BUSINESS kind: send_rfq_email, send_prospect_outreach_email, supplier_email, buyer_email,
// authorize_campaign, federal_*. Not one of them is a stoppable capability. So the two vocabularies
// never met, and NO POLICY COULD EVER COVER ANY REAL APPROVAL. The mechanism was complete,
// connected, and able to authorize precisely nothing.
//
// THE SECOND HALF, WHICH IS THE SAFETY HALF. `stopFor` passed the action kind straight through as
// `capability`, so the policy path asked the kill switch about `capability:send_prospect_outreach_email`
// — a scope nothing else in the system sets or reads. An operator holding external communication
// sets `capability:email.send`, which the transport checks. Had a business kind ever been
// authorizable, the policy path's stop check would have looked in the wrong place and missed the
// hold. Only `proposePolicy`'s refusal kept that unreachable.
//
// So a business kind resolves to the capability that the kill switch AND the transport both use,
// and that one capability is used for the policy match and the stop check alike. The guarantee
// `proposePolicy` enforces is preserved rather than relaxed: policies are still declared over
// stoppable capabilities only, and what they authorize is still stoppable by the name an operator
// actually uses.
//
// A CLOSED TABLE, AND AN UNKNOWN KIND IS REFUSED. A default of 'email.send' would silently place
// every future action kind under any email policy — including kinds that are not email at all.
const CAPABILITY_FOR_ACTION_KIND = Object.freeze({
  send_rfq_email: 'email.send',
  send_prospect_outreach_email: 'email.send',
  supplier_email: 'email.send',
  buyer_email: 'email.send',
});

/**
 * The capability a business action kind acts through, or null when there is no declared answer.
 *
 * A kind that IS already a capability resolves to itself, so a policy may be written over
 * `email.send` directly and an approval carrying that kind still matches.
 */
function capabilityForActionKind(actionKind) {
  if (!actionKind) return null;
  const k = String(actionKind);
  if (AUTHORIZABLE_CAPABILITIES.includes(k)) return k;
  return Object.prototype.hasOwnProperty.call(CAPABILITY_FOR_ACTION_KIND, k)
    ? CAPABILITY_FOR_ACTION_KIND[k]
    : null;
}

// ── AN UNBOUNDED POLICY AUTHORIZES NOTHING ──────────────────────────────────
//
// Directive 2026-12-15: "Do not permit unbounded policies or unrestricted agent authority. Missing
// mandatory commercial limits must cause authorization to refuse."
//
// This is a REFUSAL, not a default. Supplying a default ceiling would be worse than refusing: a
// policy would then carry a limit nobody chose, and whoever read it later would have no way to tell
// an authorized ceiling from one this file invented. The whole point of a standing authorization is
// that a human decided the rule, so a rule missing its numbers has not been decided.
//
// Found as a governance fact while building acceptance stage 14: a policy with `bounds: {}`
// authorized correctly and claimed nothing, because there is no unit to claim when no limit is
// configured. Correct behaviour, and an unbounded standing authority.
//
// WHY `agents` IS ON THIS LIST. `agents: null` means "any agent", and withinBounds reads it as an
// absent restriction rather than a failed one. That is the unrestricted agent authority the
// directive forbids, and it is the exact workaround it forbids reaching for.
//
// WHY `expires_at` IS ON IT. A standing authority with no end is one nobody has to revisit. The
// revocation path exists, but revocation is an act somebody must remember to perform; an expiry is
// the same decision taken in advance.
//
// RECIPIENT DOMAINS ARE REQUIRED ONLY FOR THE CAPABILITIES THAT REACH A PERSON. `llm.call` has no
// recipient, and demanding one of it would be a limit that cannot be satisfied — the always-refusing
// guard this repository keeps finding, introduced on purpose.
const EXTERNAL_COMMUNICATION_CAPABILITIES = Object.freeze(['email.send', 'whatsapp.send']);

const MANDATORY_COMMERCIAL_LIMITS = Object.freeze([
  'agents', 'expires_at', 'bounds.max_per_day', 'bounds.max_total',
  'bounds.max_ai_spend_usd_per_day',
]);

/**
 * Which mandatory commercial limits a policy is missing. Empty array means none.
 *
 * Pure, and exported so the proposal script and its config test can refuse the same policy this
 * module would refuse to authorize — one definition, three enforcement points.
 */
function missingCommercialLimits(policy) {
  const p = policy || {};
  const b = p.bounds && typeof p.bounds === 'object' ? p.bounds : {};
  const kinds = Array.isArray(p.action_kinds) ? p.action_kinds
    : (Array.isArray(p.actionKinds) ? p.actionKinds : []);
  // STATED, not positive. A deliberate `max_per_day: 0` is a limit somebody chose — a policy that
  // authorizes nothing — and `withinBounds` already refuses against it by exhaustion, with an
  // existing test covering exactly that. Calling zero "missing" would conflate a decided ceiling
  // with an undecided one and would report the wrong reason for the same refusal.
  //
  // A string "10" is NOT stated: the claim compares `used < cap` in SQL, where a string would
  // compare as text, and a limit that silently means something else is worse than one that is
  // absent. Negative is not stated either — there is no such ceiling.
  const stated = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

  const missing = [];
  if (!Array.isArray(p.agents) || p.agents.length === 0) missing.push('agents');
  if (!p.expires_at) missing.push('expires_at');
  if (!stated(b.max_per_day)) missing.push('bounds.max_per_day');
  if (!stated(b.max_total)) missing.push('bounds.max_total');
  if (!stated(b.max_ai_spend_usd_per_day)) missing.push('bounds.max_ai_spend_usd_per_day');

  if (kinds.some((k) => EXTERNAL_COMMUNICATION_CAPABILITIES.includes(k))
      && !(Array.isArray(b.recipient_domains) && b.recipient_domains.length > 0)
      && !RECIPIENT_RULES.includes(b.recipient_rule)) {
    missing.push('bounds.recipient_domains');
  }
  return missing;
}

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

// ── A DESTINATION IS NOT THE SAME THING AS AN ADDRESS ────────────────────────
//
// `recipient_domains` originally had ONE closed list, and the result was a bound that could never
// authorize a real payload. Every frozen payload this repository produces carries recipient-SHAPED
// keys that are not destinations, and an unrecognised shaped key refuses — correctly, since a
// `bcc_list` nobody read would make the allowlist decorative. So the bound failed closed on all
// three live payload shapes, which is worse than it sounds: a reader seeing a `recipient_domains`
// policy would believe recipients were constrained, when the bound simply always refused. The same
// decorative-limit failure as `release_cap_usd`, one bound over.
//
// Measured against the real builders rather than guessed — `freezeBuyerEmail`
// (agents/buyer-email-approval.js), the supplier freeze (agents/supplier-email-approval.js), and
// the `send_rfq_email` payload (office/procurement-rfq.js), which is the richest of the three and
// was not in the report:
//
//   buyer_email    shaped: buyer_email, reply_to, to, cc, signed_by_email
//   supplier_email shaped: reply_to, to, cc, signed_by_email
//   send_rfq_email shaped: to, cc, bcc, recipients, signed_by_email, from_email, cc_names, cc_user_ids
//
// ── WHY NOT SIMPLY ADD THEM ALL TO ONE LIST ─────────────────────────────────
//
// Because `reply_to`, `signed_by_email` and `from_email` are the SENDER. Allowlisting them would
// require Abiozen's own domain in a policy about who may be WRITTEN TO, which silently widens the
// bound: "you may only write to spectrumchemical.com" would have to also permit abiozen.com, and a
// payload whose `to` was an Abiozen address would then pass a bound written to keep mail inside
// one supplier.
//
// So: TWO closed lists. A destination is checked against the allowlist. A recipient-shaped
// NON-destination is classified — recorded, with the reason it is not a destination — rather than
// refused. A key in neither list still REFUSES, which is the one property of the old behaviour
// worth keeping.
const RECIPIENT_DESTINATION_KEYS = Object.freeze([
  'to', 'cc', 'bcc', 'to_email', 'recipient', 'recipients', 'email', 'emails',
]);

// Recipient-shaped, and NOT a destination. The value is the REASON, so adding a key here is a
// claim somebody has to write down rather than one more entry in a list.
const RECIPIENT_NON_DESTINATION_KEYS = Object.freeze({
  reply_to: 'the sender side: where a reply arrives, which is us. Checking it against an allowlist '
    + 'about who may be written to would require our own domain in that allowlist.',
  from_email: 'the sender side: the envelope address the message leaves from.',
  signed_by_email: 'the sender side: the accountable signatory, whose authority release() '
    + 'revalidates. Never a destination.',
  buyer_email: 'the buyer recorded on the referenced inquiry. A REFERENCE, not a destination — the '
    + 'message goes to `to`, which is what transport_digest is computed over and what the mailer '
    + 'reads. An allowlist must constrain where the message GOES.',
  in_reply_to: 'an RFC 5322 Message-ID reference identifying the thread a follow-up answers. Not '
    + 'an address at all — policy D requires it so that a first-contact message cannot be sent as '
    + 'a follow-up. FOUND BY THE CONFIG TEST, not by the report: no builder produces this field '
    + 'yet, so it appears only in a policy\'s require_fields, which is a second source of '
    + 'recipient-shaped keys and the reason that test exists.',
  cc_names: 'the display names of the cc list, recorded beside it for provenance. Names, not '
    + 'addresses — the addresses themselves are in `cc`, which IS checked.',
  cc_user_ids: 'the internal user ids of the cc list, recorded beside it for provenance. Ids, not '
    + 'addresses — the addresses themselves are in `cc`, which IS checked.',
});

// Backward compatibility: this was the single list, and it was the destination half of it.
const RECIPIENT_KEYS = RECIPIENT_DESTINATION_KEYS;

// A heuristic for "this key looks like it carries an address". NOTE ITS BLIND SPOT, pre-existing
// and left alone deliberately: `from` and `from_name` do not match it at all, because neither
// spells one of these tokens. That is harmless — `from` is never a destination, so a key the regex
// cannot see is not a key that can smuggle one past the allowlist — and widening the regex would be
// a behaviour change with its own blast radius. `deliver_to_address` DOES match.
const RECIPIENT_SHAPED = /(^|_)(to|cc|bcc|recipient|recipients|email|emails)(_|$)/i;

// An address carried inside a STRUCTURED recipient entry, read from a closed set of fields.
//
// THE SECOND DEFECT IN THIS BOUND, found while reading the third builder rather than reported. The
// `send_rfq_email` payload records `recipients: [{ kind, email, name, relationship, why }]`
// deliberately — "recipient provenance is consequential provenance" — and this bound ran
// `String(entry)` over those objects, yielding `[object Object]` and refusing
// `recipient_unparseable:[object object]`. So the richest and most carefully built payload in the
// repository was refused twice over.
//
// `kind` is deliberately NOT read as an address: in that shape its value is the literal 'to'.
const RECIPIENT_OBJECT_ADDRESS_FIELDS = Object.freeze(['email', 'address']);

// ── THREE DIFFERENT KINDS OF LIMIT, COUNTED IN THREE DIFFERENT UNITS ─────────
//
// Directive 2026-12-09 Phase B: "Distinguish AI invocation counts, actual business action counts
// and monetary expenditure. Do not report an AI invocation limit as a prospect, email or
// commercial action limit."
//
// That instruction exists because this module's original limits counted only one thing. The
// dimensions, and the bound that expresses each:
//
//   1. AUTHORIZATIONS — `max_per_day` / `max_total`. One unit per POLICY DECISION. Researching one
//      prospect may take four `llm.call` authorizations, so "200 authorizations/day" is NOT "200
//      prospects/day" and must never be reported as one.
//
//   2. BUSINESS ACTIONS — `max_business_actions_per_day`, with a declared
//      `business_action_unit` (what is being counted) and `business_action_key_field` (where its
//      IDENTITY is read from, in the frozen payload). Repeat authorizations carrying the same key
//      on the same day consume ONE business-action unit, which is what makes "100 NEW prospects
//      researched per day" a real ceiling rather than a renamed invocation count.
//
//   3. MONETARY EXPENDITURE — `max_ai_spend_usd_per_day`. Enforced by consulting K5's EXISTING
//      budget mechanism (office/budget.js → scope.spendToday), not by a second budget system.
//      It is a ceiling on the COMPANY'S MEASURED AI SPEND FOR THE DAY, checked before an
//      autonomous authorization is granted and again immediately before release. It is NOT a
//      ceiling on the cost of the individual action, and it is NOT the enterprise cap: `ai.js`
//      governedCall still enforces budget.DAILY_CAP_USD on every AI call and takes no per-policy
//      figure. See WHAT THE SPEND BOUND DOES NOT DO, below.
//
// ── WHAT THE SPEND BOUND DOES NOT DO ─────────────────────────────────────────
//
// Stated here rather than discovered later, because "an unenforceable limit must never be
// presented as enforced" is the whole reason this section exists.
//
//   • It governs POLICY-AUTHORIZED work only. A human-approved action is not gated by it, and
//     neither is an AI call made outside the policy path — those remain under governedCall's
//     enterprise cap.
//   • `office_cost_ledger` carries AI PROVIDER cost only; `scope.recordCost` is called from
//     `office/ai.js` and from nowhere else. Apollo, Resend, Twilio and SAM spend NO rows, so a
//     ceiling described as "AI and tool expenditure" is enforced over the AI half. The bound is
//     named `max_ai_spend_usd_per_day` for that reason and not `max_spend_usd_per_day`.
//   • Measured spend is a LOWER BOUND (budget.js's own finding: an unmeasured call is counted but
//     not priced). So an assessment that is not `confident` REFUSES here, rather than treating an
//     unprovable figure as being under the ceiling.
//
// ── ADVISORY BOUNDS, SAID OUT LOUD ──────────────────────────────────────────
//
// `release_cap_usd` is ACCEPTED and ENFORCED BY NOTHING IN THIS REPOSITORY. It is returned to the
// caller as `releaseCapUsd` on the expectation that the caller forwards it to `release()` as
// `capUsd` — and no caller does: `office/execute.js`, `agents/supplier-email-approval.js` and
// `agents/buyer-email-approval.js` all omit it, so `consequentialReleaseGate` uses the $100
// default. It therefore stays in KNOWN_BOUNDS (removing it would make existing proposals refuse)
// and is listed as ADVISORY, and `scripts/autonomy-policies-config.test.js` fails if the shipped
// configuration declares one — a configuration must not claim a limit nobody applies.
const BUSINESS_ACTION_UNITS = Object.freeze(['prospect', 'outreach_email', 'supplier_inquiry']);

// The trio is all-or-nothing: a cap with no unit counts something unnamed, and a unit with no key
// field cannot tell a new business action from a repeat authorization for the same one.
const BUSINESS_ACTION_BOUNDS = Object.freeze([
  'max_business_actions_per_day', 'business_action_unit', 'business_action_key_field',
]);

// Two bounds for letters to customers (founder directive 2026-12-23).
//   templates       the approved wordings, as id@digest (agents/message-templates.js). When declared,
//                   only a letter that IS one of them, byte for byte, is within the policy.
//   recipient_rule  'confirmed_correspondent': the recipient is the address on the referenced enquiry
//                   AND that address has itself written to us. It states WHO may be written to, as
//                   recipient_domains does, for enquiries whose domain nobody can list in advance.
const RECIPIENT_RULES = Object.freeze(['confirmed_correspondent']);
async function recipientRuleHolds(payload, bounds, deps) {
  if (!bounds || bounds.recipient_rule === undefined) return { ok: true };
  const p = payload || {};
  const row = p.inquiry_id ? (await q(deps)(`SELECT buyer_email, email_confirmed_at FROM inquiries WHERE id=$1`, [p.inquiry_id])).rows[0] : null;
  if (!row) return { ok: false, reason: 'recipient_rule_no_enquiry' };
  if (!row.email_confirmed_at) return { ok: false, reason: 'recipient_rule_address_not_confirmed' };
  const same = (x) => String(x || '').trim().toLowerCase();
  if (!same(p.to) || same(p.to) !== same(row.buyer_email)) return { ok: false, reason: 'recipient_rule_other_address' };
  return { ok: true };
}

const ENFORCED_BOUNDS = Object.freeze([
  'templates', 'recipient_rule',
  'max_amount_usd', 'recipient_domains', 'require_fields', 'max_per_day', 'max_total',
  'max_ai_spend_usd_per_day', ...BUSINESS_ACTION_BOUNDS,
]);

// Accepted, and enforced by nothing. Never usable in shipped configuration.
const ADVISORY_BOUNDS = Object.freeze({
  release_cap_usd: 'returned as releaseCapUsd for a caller to forward to release() as capUsd; no '
    + 'caller in this repository forwards it, so it constrains nothing. Use '
    + 'max_ai_spend_usd_per_day, which this module enforces itself.',
});

const KNOWN_BOUNDS = Object.freeze([...ENFORCED_BOUNDS, ...Object.keys(ADVISORY_BOUNDS)]);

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

// ── THE BUSINESS ACTION A PAYLOAD REPRESENTS ─────────────────────────────────
//
// Pure, synchronous, and it takes NO CALLER INPUT — the unit comes from the policy and the key
// comes from the FROZEN PAYLOAD at a field the policy names. That is deliberate and it is the same
// choice considerForAutoApproval already makes about the payload itself: a caller-supplied
// "prospect id" would let the caller decide whether its own action counted as new.
//
// Returns { declared, ok, unit, keyField, key, cap, reason }. `declared: false` means this policy
// does not limit business actions at all, which is not an error.
function businessActionFor({ payload, bounds }) {
  const b = (bounds && typeof bounds === 'object') ? bounds : {};
  const present = BUSINESS_ACTION_BOUNDS.filter((k) => b[k] !== undefined);
  if (!present.length) return { declared: false, ok: true, reason: 'no_business_action_bound' };

  // All three or none. A cap without a unit counts something unnamed; a unit without a key field
  // cannot distinguish a new business action from another authorization for the same one — and in
  // that state the cap would silently degrade into `max_per_day` under a commercial-sounding name,
  // which is the exact misreporting Phase B forbids.
  if (present.length !== BUSINESS_ACTION_BOUNDS.length) {
    const missing = BUSINESS_ACTION_BOUNDS.filter((k) => b[k] === undefined);
    return { declared: true, ok: false, reason: `business_action_bounds_incomplete:${missing.sort().join(',')}` };
  }

  const unit = String(b.business_action_unit);
  if (!BUSINESS_ACTION_UNITS.includes(unit)) {
    return { declared: true, ok: false, reason: `business_action_unit_unknown:${unit}` };
  }

  const keyField = b.business_action_key_field;
  if (typeof keyField !== 'string' || !keyField.trim()) {
    return { declared: true, ok: false, unit, reason: 'business_action_key_field_malformed' };
  }

  const cap = Number(b.max_business_actions_per_day);
  if (!Number.isFinite(cap) || cap < 0) {
    return { declared: true, ok: false, unit, keyField, reason: 'max_business_actions_per_day_malformed' };
  }

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { declared: true, ok: false, unit, keyField, cap, reason: 'payload_not_an_object' };
  }

  const raw = payload[keyField];
  if (raw === undefined || raw === null || (typeof raw === 'string' && !raw.trim())) {
    // Unprovable is refused. Without an identity, every authorization would look like a new
    // business action — or, worse, like the same one — and the ceiling would mean neither.
    return { declared: true, ok: false, unit, keyField, cap, reason: `business_action_key_missing:${keyField}` };
  }
  if (typeof raw === 'object') {
    return { declared: true, ok: false, unit, keyField, cap, reason: `business_action_key_unreadable:${keyField}` };
  }

  // Case- and space-insensitive, because `RFQ@Supplier.com` and `rfq@supplier.com ` are one
  // prospect and counting them twice would understate the day against its own ceiling.
  const key = String(raw).trim().toLowerCase();
  return { declared: true, ok: true, unit, keyField, key, cap, reason: 'business_action_identified' };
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

  // Matched on the CAPABILITY the kind acts through, not the kind's own word — policies are
  // declared over stoppable capabilities (proposePolicy enforces that) while approvals carry
  // business kinds, so comparing the two words directly could never match. An undeclared kind
  // resolves to null and is refused by name rather than being folded into some default.
  const kinds = Array.isArray(policy.action_kinds) ? policy.action_kinds : [];
  const capability = capabilityForActionKind(actionKind);
  if (!capability) {
    return { within: false, reason: `action_kind_has_no_declared_capability:${actionKind}` };
  }
  if (!kinds.includes(capability)) return { within: false, reason: 'action_kind_not_declared' };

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

  // ── PRICES, QUOTATIONS AND TERMS ARE A PERSON'S DECISION, WHATEVER A POLICY SAYS ──
  if (payload.commercial && typeof payload.commercial === 'object'
      && Object.values(payload.commercial).some((v) => v !== null && v !== undefined && v !== '')) {
    return { within: false, reason: 'commercial_terms_need_a_person' };
  }
  if (bounds.templates !== undefined) {
    if (!Array.isArray(bounds.templates) || !bounds.templates.length || bounds.templates.some((t) => !/^[a-z0-9_]+@[0-9a-f]{16}$/.test(t))) {
      return { within: false, reason: 'templates_malformed' };
    }
    const t = require('../agents/message-templates').verify(payload, bounds.templates);
    if (!t.ok) return { within: false, reason: t.reason };
  }
  if (bounds.recipient_rule !== undefined && !RECIPIENT_RULES.includes(bounds.recipient_rule)) {
    return { within: false, reason: 'recipient_rule_malformed' };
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

    // EVERY recipient-shaped key must be CLASSIFIED: a destination to check, or a recorded
    // non-destination to skip for a stated reason. Neither is still a refusal — an unrecognised
    // `bcc_list` must not be skipped, which is the property that made this bound worth having.
    const stray = Object.keys(payload).filter((k) => RECIPIENT_SHAPED.test(k)
      && !RECIPIENT_DESTINATION_KEYS.includes(k)
      && !Object.prototype.hasOwnProperty.call(RECIPIENT_NON_DESTINATION_KEYS, k));
    if (stray.length) {
      return { within: false, reason: `unreadable_recipient_field:${stray.sort().join(',')}` };
    }

    const addrs = [];
    for (const k of RECIPIENT_DESTINATION_KEYS) {
      const v = payload[k];
      if (v === undefined || v === null) continue;
      const list = Array.isArray(v) ? v : String(v).split(/[,;]/);
      for (const raw of list) {
        // A STRUCTURED RECIPIENT ENTRY. Read its address out of a closed set of fields; an entry
        // this module cannot reduce to an address REFUSES, rather than stringifying into
        // `[object Object]` and refusing for the wrong reason — or, worse, into something that
        // happened to parse.
        if (raw !== null && typeof raw === 'object') {
          const field = RECIPIENT_OBJECT_ADDRESS_FIELDS.find((f) => {
            const a = raw[f];
            return a !== undefined && a !== null && typeof a !== 'object' && String(a).trim() !== '';
          });
          if (!field) {
            return { within: false,
              reason: `recipient_object_without_readable_address:${k}`,
            };
          }
          const s = String(raw[field]).trim();
          const m = s.match(/<([^>]+)>\s*$/);
          addrs.push((m ? m[1] : s).trim().toLowerCase());
          continue;
        }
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

  // ── max_ai_spend_usd_per_day: SHAPE here, AMOUNT at authorization time ────
  //
  // withinBounds is pure and cannot read the ledger, so this validates the figure only. The
  // ceiling itself is applied in considerForAutoApproval and again in revalidateForRelease,
  // against K5's existing measurement. A malformed figure must refuse HERE so that proposePolicy
  // rejects it, rather than leaving a policy that looks budgeted and is not.
  if (bounds.max_ai_spend_usd_per_day !== undefined) {
    const capUsd = Number(bounds.max_ai_spend_usd_per_day);
    if (!Number.isFinite(capUsd) || capUsd < 0) {
      return { within: false, reason: 'max_ai_spend_usd_per_day_malformed' };
    }
  }

  // ── business actions ──────────────────────────────────────────────────────
  //
  // The COUNT is claimed atomically in considerForAutoApproval. What is decided here is whether
  // this action's business identity can be read at all: if it cannot, the ceiling is unprovable
  // and the action is refused rather than waved through uncounted.
  const bact = businessActionFor({ payload, bounds });
  if (!bact.ok) return { within: false, reason: bact.reason };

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
  // `business_action_key_missing` is NOT in this list, deliberately: the probe payload is `{}`, so
  // a correctly configured business-action policy always reports it. What IS caught is a
  // configuration defect no payload could fix — an incomplete trio, an unknown unit, a malformed
  // key field or a malformed cap.
  if (/malformed|unknown_bound|must_be_literal|_incomplete:|_unit_unknown:/.test(probe.reason)) {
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

// ── THE MONETARY CEILING, THROUGH THE BUDGET MECHANISM THAT ALREADY EXISTS ───
//
// Required lazily, exactly as approval.js requires it, so the module graph stays acyclic and a
// caller that never touches a spend-bounded policy never loads it.
//
// This builds NO second budget system: it asks `budget.assess` — which reads `scope.spendToday`,
// the same ledger the AI-cost dashboard reports — what today has measurably cost, and compares it
// with the policy's declared ceiling. Three refusals, in the order they matter:
//
//   • the measurement is unreadable          → `ai_spend_unreadable`   (unknowable is not under)
//   • some of today's calls were unmeasured  → `ai_spend_unprovable`   (a LOWER bound is not a
//                                               proof of being under a founder-set ceiling)
//   • measured spend is at or over the cap    → `ai_spend_cap_reached`
//
// A policy with no spend bound is unchanged: no ledger read happens at all.
async function aiSpendGate(ctx, bounds, deps = {}) {
  const b = (bounds && typeof bounds === 'object') ? bounds : {};
  if (b.max_ai_spend_usd_per_day === undefined) return { ok: true, reason: 'no_spend_bound' };
  const declared = Number(b.max_ai_spend_usd_per_day);
  if (!Number.isFinite(declared) || declared < 0) {
    return { ok: false, reason: 'max_ai_spend_usd_per_day_malformed', capUsd: b.max_ai_spend_usd_per_day };
  }
  // CLAMPED TO THE FOUNDER'S AGGREGATE. Owner directive 2026-12-09 §3: "$20 is an aggregate pilot
  // budget, not $20 per employee or per policy." Each policy declares its own ceiling and all seven
  // declare 20 today, so the effective aggregate was max(declared caps) — correct at $20 only by
  // coincidence of them agreeing. Raising ONE policy to 50 would have raised the effective ceiling
  // for that policy's actions with nothing saying so. A policy may still declare LESS.
  const capUsd = require('./budget').aggregateCeilingUsd(declared);

  let a;
  try {
    a = await require('./budget').assess(ctx, { capUsd }, deps);
  } catch (e) {
    return { ok: false, reason: 'ai_spend_unreadable', detail: e.message, capUsd };
  }

  // A $0 ceiling permits no spend-bearing autonomy, and is a decision rather than an absence —
  // the same reading budget.js gives an explicitly $0 objective budget.
  const fraction = capUsd > 0 ? Number(a.spendKnownUsd) / capUsd : 1;
  if (fraction >= 1) {
    return { ok: false, reason: 'ai_spend_cap_reached', capUsd,
      detail: `$${Number(a.spendKnownUsd).toFixed(6)} measured against a $${capUsd} daily ceiling`,
      assessment: a };
  }
  if (a.confident !== true) {
    return { ok: false, reason: 'ai_spend_unprovable', capUsd,
      detail: a.reason || `${a.unknownCalls} unmeasured AI call(s) today, so spend cannot be proven `
        + `under the $${capUsd} ceiling`,
      assessment: a };
  }
  return { ok: true, reason: 'within_spend_ceiling', capUsd, assessment: a };
}

// ── CLAIMING A *BUSINESS ACTION*, NOT AN AUTHORIZATION ───────────────────────
//
// Two conditional UPSERTs through the same atomic path as every other claim:
//
//   counter  `bact:<unit>:day:YYYY-MM-DD`                 cap = max_business_actions_per_day
//   marker   `bkey:<unit>:<sha12(key)>:day:YYYY-MM-DD`     cap = 1
//
// ── THE MARKER IS CLAIMED FIRST, AND THAT ORDER WAS CHOSEN THE HARD WAY ─────
//
// The first version claimed the COUNTER first, reasoning that a key marked with nothing counted
// behind it would let a later authorization be classified "repeat" and proceed uncounted. Its own
// runtime test refused it: with `max_business_actions_per_day: 1`, the SECOND `llm.call` for the
// prospect already being researched was refused `business_action_limit_reached`, because the
// counter was full before the marker was ever consulted. That is the ceiling eating its own
// in-flight work — prospect number 100 could be started and then not finished — and "a boundary
// that refuses everything, including valid work, is not a boundary, it is an outage".
//
// So: MARKER FIRST (cap 1). A failed claim means this key was already counted today, which is a
// REPEAT — permitted, and consuming no unit, at any level of the counter. A successful claim means
// this is new, and only then is a counter unit required.
//
// RELEASE ORDER, which is not symmetric: release the MARKER first, and release the counter ONLY if
// the marker release SUCCEEDED. If the marker cannot be given back, the counter is deliberately
// left counted, so a key that still looks "already counted today" has a unit standing behind it.
// The error is then OVER-counting — one unit of autonomy lost — never a ceiling exceeded, the same
// direction releaseUsage already chooses.
//
// ── THE ONE RESIDUAL, STATED RATHER THAN HIDDEN ─────────────────────────────
//
// There is no transaction spanning the two claims, deliberately: the decision they guard must go
// through the same arbitrated kernel path a human's does, so these cannot be one statement. One
// skew therefore survives. A NEW key arrives, its marker is claimed, the counter is already AT the
// ceiling, and the compensating marker release then FAILS. The marker is left standing with
// nothing counted behind it, and a later authorization for that one key is classified a repeat and
// proceeds uncounted — the ceiling exceeded by ONE unit, per such event.
//
// It is bounded, it requires a database failure during the compensating write, it can only happen
// on a day already at its ceiling, and it is LOGGED (`business_action_marker_orphaned`) so an
// operator sees it rather than inferring it. The alternative ordering had no such skew and instead
// refused in-flight work every time the ceiling was reached — a certain outage traded against a
// rare one-unit overrun, which is the worse trade.
function businessActionBuckets(now, unit, key) {
  const day = dayBucket(now);
  return {
    counter: `bact:${unit}:${day}`,
    marker: `bkey:${unit}:${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}:${day}`,
  };
}

async function claimBusinessAction(ctx, { policyId, bact, now }, deps = {}) {
  const { counter, marker } = businessActionBuckets(now, bact.unit, bact.key);

  let m;
  try {
    m = await claimUsage(ctx, { policyId, bucket: marker, cap: 1 }, deps);
  } catch (e) {
    return { claimed: false, reason: 'business_action_accounting_unavailable', detail: e.message };
  }

  if (!m.claimed) {
    // A REPEAT authorization for a business action already counted today. Permitted at ANY level
    // of the counter — several `llm.call` authorizations for one prospect is the normal case Phase
    // B describes — and consuming no business-action unit.
    return { claimed: true, repeat: true, unit: bact.unit, cap: bact.cap, buckets: [] };
  }

  let c;
  try {
    c = await claimUsage(ctx, { policyId, bucket: counter, cap: bact.cap }, deps);
  } catch (e) {
    const back = await releaseUsage(ctx, { policyId, bucket: marker }, deps);
    return { claimed: false, reason: 'business_action_accounting_unavailable', detail: e.message,
      markerOrphaned: !back, marker };
  }
  if (!c.claimed) {
    // The ceiling is reached and this key is NEW. Give the marker back so the key is not left
    // looking counted; if that fails, say so — see THE ONE RESIDUAL above.
    const back = await releaseUsage(ctx, { policyId, bucket: marker }, deps);
    return { claimed: false, reason: 'business_action_limit_reached', unit: bact.unit,
      cap: bact.cap, markerOrphaned: !back, marker };
  }

  return { claimed: true, repeat: false, unit: bact.unit, cap: bact.cap,
    buckets: [marker, counter], marker, counter };
}

// Marker first; counter only if the marker came back. See the ordering note above.
async function releaseBusinessAction(ctx, { policyId, claim }, deps = {}) {
  if (!claim || claim.repeat || !claim.marker) return true;
  const markerBack = await releaseUsage(ctx, { policyId, bucket: claim.marker }, deps);
  if (!markerBack) return false;
  await releaseUsage(ctx, { policyId, bucket: claim.counter }, deps);
  return true;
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
    // Checked BEFORE withinBounds, so a policy missing its limits is refused for that and not for
    // whichever bound it happens to fail first — the refusal names what the author must supply.
    // Applied to STORED policies as well as proposed ones: rows written before this rule existed
    // are inert rather than grandfathered, which is the point of enforcing it at authorization.
    const incomplete = missingCommercialLimits(p);
    if (incomplete.length) {
      rejections.push(`${p.id}:missing_mandatory_limits:${incomplete.join('+')}`);
      continue;
    }
    let v = withinBounds({ actionKind, payload: row.action_payload, policy: p, agent, now });
    if (v.within) {
      const rr = await recipientRuleHolds(row.action_payload, p.bounds, deps).catch((e) => ({ ok: false, reason: `recipient_rule_unreadable:${e.message}` }));
      if (!rr.ok) v = { within: false, reason: rr.reason };
    }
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

  const b = policy.bounds || {};

  // 5. THE MONETARY CEILING. Before any unit is claimed, so a spend refusal costs no autonomy,
  //    and after the stop so the broadest reason still wins. This is dimension 3 — dollars — and
  //    it is deliberately NOT derived from any of the counts.
  const spend = await aiSpendGate(ctx, b, deps);
  if (!spend.ok) {
    await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'refused_spend',
      reason: spend.detail || spend.reason, detail: { cap_usd: spend.capUsd } }, deps);
    return { autoApproved: false, reason: spend.reason, detail: spend.detail || null,
      capUsd: spend.capUsd, policyId: policy.id };
  }

  // 6. ATOMIC USAGE, daily then cumulative. Claimed BEFORE the decision is written, and released
  //    if the decision does not land — so the window in which a unit is held but unused is the
  //    duration of one UPDATE, and the only possible error is counting one too many.
  const claimed = [];
  let bactClaim = null;
  // One closure, used on every failure path below. The business action is released FIRST because
  // its own release order is asymmetric (see releaseBusinessAction) and must not be interleaved
  // with the authorization buckets.
  const giveBack = async () => {
    await releaseBusinessAction(ctx, { policyId: policy.id, claim: bactClaim }, deps);
    for (const c of claimed) await releaseUsage(ctx, { policyId: policy.id, bucket: c }, deps);
  };

  for (const [key, bucket] of [['max_per_day', dayBucket(now)], ['max_total', 'total']]) {
    if (b[key] === undefined) continue;
    const cap = Number(b[key]);
    if (!Number.isFinite(cap) || cap < 0) {
      await giveBack();
      return { autoApproved: false, reason: `${key}_malformed`, policyId: policy.id };
    }
    let r;
    try {
      r = await claimUsage(ctx, { policyId: policy.id, bucket, cap }, deps);
    } catch (e) {
      await giveBack();
      return { autoApproved: false, reason: 'usage_accounting_unavailable', detail: e.message, policyId: policy.id };
    }
    if (!r.claimed) {
      await giveBack();
      await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'refused_limit',
        reason: `${key} reached (cap ${cap}, bucket ${bucket})` }, deps);
      return { autoApproved: false, reason: 'limit_reached', limit: key, cap, policyId: policy.id };
    }
    claimed.push(bucket);
  }

  // 6b. THE BUSINESS-ACTION CEILING — dimension 2. Claimed last, so an authorization-limit
  //     refusal never has to unwind the asymmetric business-action release.
  //
  //     withinBounds has already established that this payload's business identity is READABLE;
  //     if the policy declares no business-action bound, `declared` is false and nothing is
  //     claimed, exactly as before.
  const bact = businessActionFor({ payload: row.action_payload, bounds: b });
  if (bact.declared) {
    if (!bact.ok) {
      await giveBack();
      return { autoApproved: false, reason: bact.reason, policyId: policy.id };
    }
    const bc = await claimBusinessAction(ctx, { policyId: policy.id, bact, now }, deps);
    if (!bc.claimed) {
      await giveBack();
      await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'refused_business_action_limit',
        reason: `${bact.unit} ceiling reached (cap ${bact.cap}/day)`,
        detail: { unit: bact.unit, cap: bact.cap } }, deps);
      if (bc.markerOrphaned) {
        // THE ONE RESIDUAL, MADE VISIBLE. The compensating release failed, so this key is left
        // looking already-counted with no unit behind it; a later authorization for it will be
        // classified a repeat and proceed uncounted. An operator must be able to see that rather
        // than infer it from a count that does not add up.
        await logEvent(ctx, { policyId: policy.id, approvalId, actionKind,
          outcome: 'business_action_marker_orphaned',
          reason: `the ${bact.unit} marker for this action could not be released after the ceiling `
            + 'refused it, so one later authorization for this same key may proceed uncounted',
          detail: { unit: bact.unit, cap: bact.cap, bucket: bc.marker } }, deps);
      }
      return { autoApproved: false, reason: bc.reason, businessActionUnit: bact.unit,
        cap: bact.cap, detail: bc.detail || null,
        markerOrphaned: bc.markerOrphaned === true, policyId: policy.id };
    }
    bactClaim = bc;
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
    await giveBack();
    await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'decision_failed', reason: e.message }, deps);
    return { autoApproved: false, reason: 'decision_failed', detail: e.message, policyId: policy.id };
  }
  if (!decided) {
    // The row stopped being pending between the read and the write. Not an error: the arbitration
    // worked. Give the units back.
    await giveBack();
    return { autoApproved: false, reason: 'no_longer_pending', policyId: policy.id };
  }

  // THE DECISION WRITE HAS LANDED AND IS NOT REVERSIBLE FROM HERE. An unexpected shape is not a
  // reason to report success: `decideApproval` returns the arbitrated row or null, and a row that
  // is anything other than 'approved' means something other than this module decided it. Say so
  // rather than asserting the shape, and keep the units claimed — over-counting, never under.
  if (!decided.id || decided.status !== 'approved') {
    await logEvent(ctx, { policyId: policy.id, approvalId, actionKind, outcome: 'decision_shape_unexpected',
      reason: `the decision write returned an unexpected row (status ${JSON.stringify(decided.status)})` }, deps);
    return { autoApproved: false, reason: 'decision_shape_unexpected',
      detail: `the arbitrated write returned status ${JSON.stringify(decided.status)}; this module `
        + 'will not report an approval it cannot read', policyId: policy.id };
  }

  await logEvent(ctx, {
    policyId: policy.id, approvalId, actionKind, outcome: 'auto_approved',
    reason: resolution, actor: resolvedBy,
    detail: { version: policy.version, terms_digest: policy.terms_digest, agent,
      buckets_claimed: claimed, policy_approval_id: policy.approval_id,
      // The three dimensions are recorded SEPARATELY, so the audit can never be read as though an
      // authorization count were a commercial count or a dollar figure.
      authorizations_claimed: claimed.length,
      business_action: bactClaim
        ? { unit: bactClaim.unit, cap: bactClaim.cap, counted: !bactClaim.repeat, repeat: bactClaim.repeat === true }
        : null,
      ai_spend_cap_usd: spend.capUsd === undefined ? null : spend.capUsd,
      ai_spend_measured_usd: spend.assessment ? spend.assessment.spendKnownUsd : null },
  }, deps);

  // NOTE WHAT HAS *NOT* HAPPENED. Nothing has been sent. release() remains the only route to the
  // payload and will still apply the signatory check, the budget gate and single-use arbitration.
  return {
    autoApproved: true, policyId: policy.id, version: policy.version, approvalId,
    status: decided.status,
    // Three dimensions, three fields, none derived from another.
    authorizationsClaimed: claimed.length,
    businessAction: bactClaim
      ? { unit: bactClaim.unit, cap: bactClaim.cap, counted: !bactClaim.repeat } : null,
    aiSpendCapUsd: b.max_ai_spend_usd_per_day === undefined ? null : Number(b.max_ai_spend_usd_per_day),
    // ADVISORY. Nothing in this repository forwards it to release(); see ADVISORY_BOUNDS.
    releaseCapUsd: b.release_cap_usd === undefined ? null : Number(b.release_cap_usd),
  };
}

// THE CAPABILITY, NOT THE KIND. This passed the action kind straight through as `capability`, so a
// business kind made the policy path ask about `capability:send_prospect_outreach_email` — a scope
// nothing in this system sets. An operator holding external communication sets
// `capability:email.send`, which is what the transport checks, so the policy path would have looked
// in the wrong place and found nothing. A kind with no declared capability falls back to the kind
// itself, which cannot be authorized anyway (withinBounds refuses it first) and is the stricter of
// the two possible fallbacks.
async function stopFor(ctx, actionKind, deps) {
  try {
    const capability = capabilityForActionKind(actionKind) || actionKind;
    return await autonomy.checkStopped(
      { company: ctx.companyId, capability, agent: 'autonomy-policy', workflow: 'policy-authorization' },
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

  // ── "AND APPLICABLE LIMITS" INCLUDES THE MONEY ───────────────────────────
  //
  // §2 asks for policy validity AND applicable limits to be rechecked immediately before
  // consequential execution. A daily spend ceiling is an applicable limit, and it is the one most
  // likely to have changed in the gap: the day's spend only moves upward. So the ceiling is
  // applied again here.
  //
  // THE COUNTS ARE NOT RE-CLAIMED. A unit was claimed at authorization; claiming another here
  // would charge one action twice against its ceiling. The counts are a property of the
  // authorization, the spend is a property of the moment, and they are rechecked accordingly.
  const pbounds = policy.bounds || {};
  const spend = await aiSpendGate(ctx, pbounds, deps);
  if (!spend.ok) {
    await logEvent(ctx, { policyId: policy.id, approvalId, actionKind: ev.action_kind,
      outcome: 'release_blocked_spend', reason: spend.detail || spend.reason,
      detail: { cap_usd: spend.capUsd } }, deps);
    return { valid: false, reason: spend.reason, detail: spend.detail || null,
      capUsd: spend.capUsd, policyId: policy.id };
  }

  return {
    valid: true, reason: 'policy_still_valid', policyId: policy.id, version: policy.version,
    aiSpendCapUsd: pbounds.max_ai_spend_usd_per_day === undefined
      ? null : Number(pbounds.max_ai_spend_usd_per_day),
    // ADVISORY. Nothing in this repository forwards it to release(); see ADVISORY_BOUNDS.
    releaseCapUsd: pbounds.release_cap_usd === undefined
      ? null : Number(pbounds.release_cap_usd),
  };
}

module.exports = {
  STATUSES, AUTHORIZABLE_CAPABILITIES, AMOUNT_KEYS, RECIPIENT_KEYS, KNOWN_BOUNDS,
  CAPABILITY_FOR_ACTION_KIND, capabilityForActionKind,
  MANDATORY_COMMERCIAL_LIMITS, EXTERNAL_COMMUNICATION_CAPABILITIES, missingCommercialLimits,
  RECIPIENT_DESTINATION_KEYS, RECIPIENT_NON_DESTINATION_KEYS, RECIPIENT_OBJECT_ADDRESS_FIELDS,
  RECIPIENT_SHAPED,
  ENFORCED_BOUNDS, ADVISORY_BOUNDS, BUSINESS_ACTION_BOUNDS, BUSINESS_ACTION_UNITS,
  ENACT_ACTION_KIND, ENACTOR_ROLES, DDL,
  migrateAutonomyPolicy,
  termsOf, termsDigest, digestOfRow, withinBounds, businessActionFor,
  proposePolicy, enactPolicy, revokePolicy, pausePolicy, resumePolicy, listPolicies, usageFor,
  claimUsage, releaseUsage, dayBucket,
  aiSpendGate, businessActionBuckets, claimBusinessAction, releaseBusinessAction,
  considerForAutoApproval, revalidateForRelease,
};
