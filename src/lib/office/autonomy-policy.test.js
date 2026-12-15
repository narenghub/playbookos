// ── CAN A POLICY AUTHORIZE SOMETHING IT CANNOT PROVE IS IN BOUNDS? ───────────
//
//   node --test src/lib/office/autonomy-policy.test.js
//
// This module is the only thing in the system that can approve a consequential action without a
// human looking at it. Every test below is therefore adversarial: not "does the happy path work"
// but "what does it do when the inputs are shaped so that a careless check would pass".
//
// ── THE SHAPE THESE AVOID ────────────────────────────────────────────────────
//
// Guards in this repository have been found passing while testing nothing — a scanner that looked
// for a string literal using the function that blanked string literals; a containment report
// structurally unable to see two of four transports. Two more were found while WRITING this
// module: `checkStopped` returns the stop object, not `{ stopped: true }`, so the first draft's
// `if (stopped.stopped)` would have read "never stopped" and silently disabled the kill switch for
// every policy decision; and `recordRefusal` takes `{ stop, what }` rather than loose fields.
// Neither would have been caught by a test that only drove the happy path.
//
// So: the fake query dispatcher THROWS on any SQL it was not told to expect. An unanticipated
// query returning an empty result is how a check comes to measure nothing. And the usage fake
// implements the CONDITIONAL semantics of the real UPSERT — a fake that always granted the claim
// would hide the concurrency property these tests exist to establish.

'use strict';

const assert = require('node:assert');
const { test, beforeEach } = require('node:test');

const policy = require('./autonomy-policy');
const autonomy = require('../autonomy');

const CTX = Object.freeze({ companyId: 'abiozen' });
const NOW = Date.parse('2026-12-09T20:00:00Z');

// ── WHY THESE PREDICATES MATCH A QUERY SHAPE, NOT A TABLE NAME ───────────────
//
// scripts/check-office-scope-discipline.js is a STATIC scanner: it flags a kernel table name
// appearing in SQL-shaped text anywhere outside scope.js, and it cannot distinguish "issues this
// query" from "recognises it". Naming the table here failed that check, and the check is right to
// be blunt — weakening it to accommodate a test file is how a guard stops guarding.
//
// So the fake database dispatches on the COLUMN SIGNATURE that only those kernel statements carry.
// That is stricter than matching the table name: a different query against the same table no
// longer matches, and falls through to the dispatcher's throw.
const isApprovalRead = (sql) => /action_kind, action_payload/.test(sql);
const isApprovalWrite = (sql) => /SET status = \$3, resolved_at = NOW\(\)/.test(sql);

// ── a fake database that refuses to be vague ─────────────────────────────────
function fakeDb({
  approval = null, policies = [], stops = [], actor = null, enactor = null,
  usage = {}, authEvent = null, failOn = null,
} = {}) {
  const calls = [];
  const used = { ...usage };
  const query = async (rawSql, params = []) => {
    // NORMALIZE ONCE, MATCH THE NORMALIZED TEXT. The first version matched the raw multi-line SQL,
    // so `/FROM users WHERE LOWER\(email\)/` silently matched nothing — the query spans a newline —
    // and five tests failed for a reason that had nothing to do with the code under test. A fake
    // that quietly matches nothing is the same failure as a scanner that quietly scans nothing.
    const sql = String(rawSql).replace(/\s+/g, ' ').trim();
    calls.push({ sql, params });
    if (failOn && failOn.test(sql)) throw new Error('simulated database failure');

    if (/FROM autonomy_stops/.test(sql)) return { rows: stops };
    if (/INSERT INTO autonomy_events/.test(sql)) return { rows: [] };
    if (/INSERT INTO office_autonomy_policy_events/.test(sql)) return { rows: [] };

    // revalidateForRelease's provenance lookup
    if (/SELECT policy_id, action_kind FROM office_autonomy_policy_events/.test(sql)) {
      return { rows: authEvent ? [authEvent] : [] };
    }

    // claimUsage — the CONDITIONAL upsert, modelled faithfully.
    if (/INSERT INTO office_autonomy_policy_usage/.test(sql)) {
      const [, pid, bucket, cap] = params;
      const key = `${pid}|${bucket}`;
      const cur = used[key] || 0;
      if (cur < Number(cap)) { used[key] = cur + 1; return { rows: [{ used: used[key] }] }; }
      return { rows: [] };
    }
    if (/UPDATE office_autonomy_policy_usage SET used = used - 1/.test(sql)) {
      const [, pid, bucket] = params;
      const key = `${pid}|${bucket}`;
      if ((used[key] || 0) > 0) used[key] -= 1;
      return { rows: [] };
    }

    // policy reads: the single-row form used by enact/revalidate, and the list form. Spacing is
    // flexible because the two call sites in the module are not written identically, and a matcher
    // that depends on that is a matcher that breaks on a reformat.
    if (/FROM office_autonomy_policies WHERE company_id\s*=\s*\$1 AND id\s*=\s*\$2/.test(sql)) {
      const row = policies.find((p) => p.id === params[1]);
      return { rows: row ? [row] : [] };
    }
    if (/FROM office_autonomy_policies/.test(sql) && /^\s*SELECT/i.test(sql)) {
      const wanted = params[1];
      return { rows: wanted ? policies.filter((p) => p.status === wanted) : policies };
    }
    if (/UPDATE office_autonomy_policies/.test(sql)) {
      const row = policies.find((p) => p.id === params[1]);
      if (!row) return { rows: [] };
      if (/status='pending'/.test(sql) && row.status !== 'pending') return { rows: [] };
      return { rows: [{ ...row, status: /status='active'/.test(sql) ? 'active' : 'revoked' }] };
    }
    if (/INSERT INTO office_autonomy_policies/.test(sql)) {
      return { rows: [{ id: params[0], status: 'pending', terms_digest: params[8] }] };
    }

    if (isApprovalRead(sql)) return { rows: approval ? [approval] : [] };
    if (isApprovalWrite(sql)) {
      if (!approval || approval.status !== 'pending') return { rows: [] };
      return { rows: [{ id: approval.id, status: 'approved', resolution: params[4] }] };
    }
    if (/LOWER\(email\) = LOWER\(\$1\)/.test(sql)) return { rows: enactor ? [enactor] : [] };
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: actor ? [actor] : [] };
    throw new Error(`fake db was asked a question it was not told to expect:\n  ${sql}`);
  };
  return { deps: { query, now: () => NOW }, calls, used };
}

// Fixtures carry a digest computed by the module's OWN function, so a fixture cannot be
// accidentally self-consistent in a way the production path is not.
function makePolicy(over = {}) {
  const base = {
    id: 'pol-rfq', status: 'active', version: 1, action_kinds: ['email.send'], agents: null,
    bounds: {}, expires_at: null, reason: 'routine supplier RFQs',
    enacted_by: 'naren@abiozen.com', approval_id: 'ap-policy-1', ...over,
  };
  return { ...base, terms_digest: over.terms_digest || policy.digestOfRow(base) };
}

const pendingApproval = (payload, over = {}) => ({
  id: 'ap-1', company_id: 'abiozen', run_id: 'r1', action_kind: 'email.send',
  action_payload: payload, status: 'pending', reason: 'supplier RFQ', ...over,
});

const ADMIN = { id: 'u-naren', name: 'Naren B', email: 'naren@abiozen.com', role: 'admin', is_active: 1 };

beforeEach(() => autonomy.resetForTests());

// ═══ PART A — withinBounds, the pure predicate ══════════════════════════════

test('a PENDING policy authorizes nothing', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: makePolicy({ status: 'pending' }), now: NOW });
  assert.equal(r.within, false);
  assert.equal(r.reason, 'policy_not_active');
});

test('a REVOKED policy authorizes nothing', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: makePolicy({ status: 'revoked' }), now: NOW });
  assert.equal(r.within, false);
});

test('TIME-BOUNDED: an expired policy authorizes nothing', () => {
  const expired = makePolicy({ expires_at: '2026-12-01T00:00:00Z' });
  assert.equal(policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: expired, now: NOW }).reason, 'policy_expired');
  // and is live before its expiry
  const live = makePolicy({ expires_at: '2026-12-31T00:00:00Z' });
  assert.equal(policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: live, now: NOW }).within, true);
});

test('an unreadable expiry is refused rather than ignored', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: makePolicy({ expires_at: 'next tuesday' }), now: NOW });
  assert.equal(r.reason, 'expiry_unreadable');
});

test('AGENT RESTRICTION: wrong agent refused, missing agent refused, named agent allowed', () => {
  const p = makePolicy({ agents: ['procurement-agent'] });
  assert.equal(policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: p, agent: 'outreach-agent', now: NOW }).reason,
    'agent_not_authorized:outreach-agent');
  assert.equal(policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: p, agent: null, now: NOW }).reason,
    'agent_not_supplied_so_restriction_unprovable');
  assert.equal(policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: p, agent: 'procurement-agent', now: NOW }).within, true);
});

test('action kind is exact membership, never a prefix match', () => {
  const r = policy.withinBounds({ actionKind: 'email.send.bulk', payload: {}, policy: makePolicy(), now: NOW });
  assert.equal(r.within, false, 'email.send must not authorize email.send.bulk');
  // The REASON changed on 2026-12-15 and the property did not. Matching now resolves the kind to
  // the capability it acts through, because policies are declared over stoppable capabilities while
  // approvals carry business kinds — so `email.send.bulk` is refused one step earlier, for having
  // no declared capability at all, rather than for being absent from the list. That is the stricter
  // of the two refusals: an unrecognised kind cannot be folded into a neighbouring policy by
  // resembling its name. The assertion names the kind so a silent default would fail it.
  assert.equal(r.reason, 'action_kind_has_no_declared_capability:email.send.bulk');
});

test('a business action kind matches a policy over the capability it acts through', () => {
  // The other half of the same change, and the reason it exists: before it, no policy could cover
  // any approval this system creates — every real approval carries a business kind and
  // proposePolicy refuses to declare a policy over one.
  for (const kind of ['send_rfq_email', 'send_prospect_outreach_email', 'supplier_email', 'buyer_email']) {
    const r = policy.withinBounds({ actionKind: kind, payload: { to: 'a@x.com' }, policy: makePolicy(), now: NOW });
    assert.equal(r.within, true, `${kind} was not covered by an email.send policy: ${r.reason}`);
  }
});

test('a GOVERNANCE action kind has no capability and is never policy-authorizable', () => {
  // authorize_campaign and the federal_* approvals are decisions, not transport. They must not
  // become autonomously authorizable by sharing a table with the email kinds.
  for (const kind of ['authorize_campaign', 'federal_proposal_approval', 'autonomy.policy.enact']) {
    const r = policy.withinBounds({ actionKind: kind, payload: {}, policy: makePolicy(), now: NOW });
    assert.equal(r.within, false, `${kind} was authorized by an email.send policy`);
    assert.match(r.reason, /no_declared_capability/);
  }
});

test('a bound this module does not understand is a REFUSAL, not an ignored field', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: makePolicy({ bounds: { max_recipients: 3 } }), now: NOW });
  assert.equal(r.within, false, 'a policy must never appear to constrain something unenforced');
  assert.match(r.reason, /unknown_bound:max_recipients/);
});

test('a declared ceiling with NO readable amount is unprovable, so refused', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com', body: 'please quote' }, policy: makePolicy({ bounds: { max_amount_usd: 500 } }), now: NOW });
  assert.equal(r.within, false, 'absence of an amount is not evidence of a small amount');
  assert.equal(r.reason, 'amount_not_present_so_ceiling_unprovable');
});

test('TWO DIFFERENT amounts in one payload are ambiguous, so refused', () => {
  // The defect this exists for: a $40,000 commitment passing a $500 ceiling because the payload
  // also carried a $12 line item and the check happened to read that key first.
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com', amount: 12, total_usd: 40000 }, policy: makePolicy({ bounds: { max_amount_usd: 500 } }), now: NOW });
  assert.equal(r.within, false);
  assert.match(r.reason, /amount_ambiguous/);
  assert.match(r.reason, /40000/);
});

test('the same amount under two aliases is not ambiguous', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com', amount: 400, amount_usd: 400 }, policy: makePolicy({ bounds: { max_amount_usd: 500 } }), now: NOW });
  assert.equal(r.within, true, r.reason);
});

test('an amount over the ceiling is refused, at the ceiling is allowed', () => {
  assert.match(policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com', amount_usd: 500.01 }, policy: makePolicy({ bounds: { max_amount_usd: 500 } }), now: NOW }).reason, /amount_over_ceiling/);
  assert.equal(policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com', amount_usd: 500 }, policy: makePolicy({ bounds: { max_amount_usd: 500 } }), now: NOW }).within, true);
});

test('a non-numeric amount is unreadable, so refused', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com', amount_usd: 'about five hundred' }, policy: makePolicy({ bounds: { max_amount_usd: 500 } }), now: NOW });
  assert.match(r.reason, /amount_unreadable/);
});

test('A BCC OUTSIDE THE ALLOWLIST IS REFUSED EVEN WHEN "to" IS CLEAN', () => {
  // Checking only `to` is how an allowlist becomes decorative.
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'buyer@spectrumchemical.com', bcc: 'leak@elsewhere.net' },
    policy: makePolicy({ bounds: { recipient_domains: ['spectrumchemical.com'] } }), now: NOW,
  });
  assert.equal(r.reason, 'recipient_domain_not_allowed:elsewhere.net');
});

test('A RECIPIENT-SHAPED FIELD THIS MODULE CANNOT READ IS REFUSED, NOT SKIPPED', () => {
  // `bcc_list` is not in the closed key set. Skipping it would mean the allowlist proved nothing
  // about where the message actually goes.
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'buyer@spectrumchemical.com', bcc_list: ['leak@elsewhere.net'] },
    policy: makePolicy({ bounds: { recipient_domains: ['spectrumchemical.com'] } }), now: NOW,
  });
  assert.equal(r.reason, 'unreadable_recipient_field:bcc_list');
});

test('comma-separated and display-name recipients are both parsed', () => {
  const p = makePolicy({ bounds: { recipient_domains: ['x.com'] } });
  assert.equal(policy.withinBounds({ actionKind: 'email.send', payload: { to: 'A Buyer <a@x.com>, b@x.com' }, policy: p, now: NOW }).within, true);
  assert.equal(policy.withinBounds({ actionKind: 'email.send', payload: { to: 'A Buyer <a@x.com>, b@evil.com' }, policy: p, now: NOW }).within, false,
    'the second address in a list must be checked too');
});

test('a wildcard is not an allowlist', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com' }, policy: makePolicy({ bounds: { recipient_domains: ['*.com'] } }), now: NOW });
  assert.equal(r.reason, 'recipient_domains_must_be_literal');
});

test('an allowlist with no recipient to check is unprovable, so refused', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { body: 'hello' }, policy: makePolicy({ bounds: { recipient_domains: ['x.com'] } }), now: NOW });
  assert.equal(r.reason, 'no_recipient_present_so_allowlist_unprovable');
});

test('an empty-string required field counts as missing', () => {
  const r = policy.withinBounds({ actionKind: 'email.send', payload: { to: 'a@x.com', subject: '   ' }, policy: makePolicy({ bounds: { require_fields: ['subject'] } }), now: NOW });
  assert.equal(r.reason, 'required_field_missing:subject');
});

test('a non-object payload is refused', () => {
  for (const p of [null, undefined, 'a string', ['an', 'array']]) {
    assert.equal(policy.withinBounds({ actionKind: 'email.send', payload: p, policy: makePolicy(), now: NOW }).within, false,
      `payload ${JSON.stringify(p)} must be refused`);
  }
});

test('all terms satisfied together is the one case that passes', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', agent: 'procurement-agent', now: NOW,
    payload: { to: 'rfq@spectrumchemical.com', subject: 'RFQ: 2-propanol ACS', body: 'Please quote.', amount_usd: 250 },
    policy: makePolicy({
      agents: ['procurement-agent'], expires_at: '2026-12-31T00:00:00Z',
      bounds: { max_amount_usd: 500, recipient_domains: ['spectrumchemical.com'], require_fields: ['subject', 'body'], max_per_day: 5 },
    }),
  });
  assert.equal(r.within, true, r.reason);
});

// ═══ PART B — the terms digest ══════════════════════════════════════════════

test('the digest is stable across key order and changes with any term', () => {
  const a = policy.termsDigest(policy.termsOf({ actionKinds: ['email.send'], bounds: { max_per_day: 5, max_amount_usd: 100 } }));
  const b = policy.termsDigest(policy.termsOf({ bounds: { max_amount_usd: 100, max_per_day: 5 }, actionKinds: ['email.send'] }));
  assert.equal(a, b, 'an unstable digest would let a policy drift out of its own authorization');
  const c = policy.termsDigest(policy.termsOf({ actionKinds: ['email.send'], bounds: { max_per_day: 6, max_amount_usd: 100 } }));
  assert.notEqual(a, c);
  const d = policy.termsDigest(policy.termsOf({ actionKinds: ['email.send'], bounds: { max_per_day: 5, max_amount_usd: 100 }, expiresAt: '2026-12-31T00:00:00Z' }));
  assert.notEqual(a, d, 'changing the expiry must change the digest');
});

test('TAMPERED TERMS ARE REFUSED: a row whose digest disagrees with its terms authorizes nothing', async () => {
  // Somebody widens `bounds` directly in the database and leaves the digest alone. The digest is
  // recomputed from the row, never trusted from the column.
  const tampered = makePolicy({ bounds: { max_amount_usd: 1000000 }, terms_digest: 'deadbeef' });
  const { deps, calls } = fakeDb({ approval: pendingApproval({ to: 'a@x.com', amount_usd: 999999 }), policies: [tampered], enactor: ADMIN });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.match(r.detail, /terms_digest_mismatch/);
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0);
});

// ═══ PART C — enactment is bound to the exact policy and its terms ══════════

const enactApproval = (over = {}) => ({
  id: 'ap-enact', company_id: 'abiozen', run_id: 'r1',
  action_kind: policy.ENACT_ACTION_KIND, status: 'approved',
  action_payload: { policy_id: 'pol-rfq', terms_digest: policy.digestOfRow(makePolicy({ status: 'pending' })) },
  reason: 'enact the RFQ policy', ...over,
});

test('enactment requires an APPROVED approval — a pending one is refused', async () => {
  const { deps } = fakeDb({ policies: [makePolicy({ status: 'pending' })], actor: ADMIN, approval: enactApproval({ status: 'pending' }) });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-enact', actorUserId: 'u-naren' }, deps);
  assert.equal(r.enacted, false);
  assert.match(r.reason, /enacting_approval_not_approved/);
});

test('enactment refuses an approval of some OTHER kind', async () => {
  // Otherwise any approved email could be presented as authority for autonomy.
  const { deps } = fakeDb({ policies: [makePolicy({ status: 'pending' })], actor: ADMIN, approval: enactApproval({ action_kind: 'email.send' }) });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-enact', actorUserId: 'u-naren' }, deps);
  assert.match(r.reason, /enacting_approval_wrong_kind/);
});

test('enactment refuses an approval that names a DIFFERENT policy', async () => {
  const { deps } = fakeDb({
    policies: [makePolicy({ status: 'pending' })], actor: ADMIN,
    approval: enactApproval({ action_payload: { policy_id: 'pol-something-else', terms_digest: policy.digestOfRow(makePolicy({ status: 'pending' })) } }),
  });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-enact', actorUserId: 'u-naren' }, deps);
  assert.equal(r.reason, 'enacting_approval_names_another_policy');
});

test('enactment refuses when the approved TERMS differ from the stored terms', async () => {
  // The human approved digest X; the policy now says Y. Enacting would make the approval authority
  // for something nobody read.
  const { deps } = fakeDb({
    policies: [makePolicy({ status: 'pending' })], actor: ADMIN,
    approval: enactApproval({ action_payload: { policy_id: 'pol-rfq', terms_digest: 'a-digest-from-an-earlier-draft' } }),
  });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-enact', actorUserId: 'u-naren' }, deps);
  assert.equal(r.reason, 'enacting_approval_terms_mismatch');
});

test('an INACTIVE admin cannot enact a policy', async () => {
  const { deps } = fakeDb({ policies: [makePolicy({ status: 'pending' })], actor: { ...ADMIN, is_active: 0 }, approval: enactApproval() });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-enact', actorUserId: 'u-naren' }, deps);
  assert.equal(r.reason, 'actor_not_active', 'a role revoked yesterday must not enact autonomy today');
});

test('a non-admin cannot enact a policy', async () => {
  const { deps } = fakeDb({ policies: [makePolicy({ status: 'pending' })], actor: { ...ADMIN, role: 'sales' }, approval: enactApproval() });
  assert.equal((await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-enact', actorUserId: 'u-naren' }, deps)).reason, 'actor_role_insufficient');
});

test('enactment WITHOUT an approval id is refused', async () => {
  const { deps } = fakeDb({ actor: ADMIN });
  assert.equal((await policy.enactPolicy(CTX, { policyId: 'pol-rfq', actorUserId: 'u-naren' }, deps)).reason, 'no_approval_id');
});

test('a correctly bound approval enacts, and the row records who and under what', async () => {
  const { deps, calls } = fakeDb({ policies: [makePolicy({ status: 'pending' })], actor: ADMIN, approval: enactApproval() });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-enact', actorUserId: 'u-naren' }, deps);
  assert.equal(r.enacted, true, r.reason);
  const upd = calls.find((c) => /UPDATE office_autonomy_policies/.test(c.sql));
  assert.match(upd.sql, /status='pending'/, 'enactment must be arbitrated, not preceded by a trusted SELECT');
  assert.equal(upd.params[2], 'naren@abiozen.com');
  assert.equal(upd.params[3], 'ap-enact');
});

// ═══ PART D — considerForAutoApproval ══════════════════════════════════════

test('IT SHIPS INERT: with no policy enacted, nothing is auto-approved', async () => {
  const { deps, calls } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [] });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'no_active_policy');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0, 'no decision may be written when no policy exists');
});

test("BOUNDS ARE CHECKED AGAINST THE STORED PAYLOAD, NOT THE CALLER'S CLAIM", async () => {
  // The stored artefact is a $99,000 action. A caller passing a flattering payload must not change
  // the verdict — and in fact cannot, because the function takes no payload at all.
  const { deps } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com', amount_usd: 99000 }),
    policies: [makePolicy({ bounds: { max_amount_usd: 500 } })], enactor: ADMIN,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', actionPayload: { amount_usd: 1 }, amount_usd: 1 }, deps);
  assert.equal(r.autoApproved, false);
  assert.match(r.detail, /amount_over_ceiling:99000>500/);
});

test('a non-pending approval is never re-decided', async () => {
  const { deps, calls } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }, { status: 'rejected' }), policies: [makePolicy()] });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.reason, 'not_pending:rejected');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0);
});

test('A POLICY CAN NEVER AUTHORIZE ITS OWN ENACTMENT', async () => {
  // Otherwise the office could grant itself new authority.
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ policy_id: 'pol-x', terms_digest: 'x' }, { action_kind: policy.ENACT_ACTION_KIND }),
    policies: [makePolicy({ action_kinds: [policy.ENACT_ACTION_KIND] })], enactor: ADMIN,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.reason, 'policy_enactment_is_never_autonomous');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0);
});

test('REVOKED AUTHORITY: a policy whose enacting admin has left goes inert', async () => {
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy()],
    enactor: { ...ADMIN, is_active: 0 },
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'enactor_no_longer_active',
    'autonomy must not keep running on a departed person\'s authority');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0);
});

test('REVOKED AUTHORITY: a demoted enactor also disables the policy', async () => {
  const { deps } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy()], enactor: { ...ADMIN, role: 'sales' } });
  assert.match((await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps)).reason, /enactor_role_revoked/);
});

test('an unverifiable enactor is not an authorized one', async () => {
  const { deps } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy()], enactor: ADMIN, failOn: /FROM users WHERE LOWER\(email\)/ });
  assert.equal((await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps)).reason, 'enactor_unverifiable');
});

test('A STOP ALWAYS WINS, even when the policy covers the action perfectly', async () => {
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy()], enactor: ADMIN,
    stops: [{ scope_type: 'global', scope_key: '', reason: 'founder halted all outbound mail' }],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.reason, 'stopped');
  assert.match(r.detail, /founder halted/);
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0, 'a stop must prevent the decision being written at all');
  assert.ok(calls.some((c) => /INSERT INTO autonomy_events/.test(c.sql)), 'the refusal must be recorded in the autonomy event log');
});

test('a stop naming THIS MODULE by agent name halts it', async () => {
  const { deps } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy()], enactor: ADMIN,
    stops: [{ scope_type: 'agent', scope_key: 'autonomy-policy', reason: 'pausing policy authorization' }],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.reason, 'stopped');
  assert.equal(r.stop.scope_type, 'agent');
});

test('"autonomy-policy" and "policy-authorization" are registered scope keys', () => {
  // A stop an operator cannot type is not a stop. validate() rejects keys that match nothing.
  assert.ok(autonomy.knownScopeKeys('agent').includes('autonomy-policy'),
    'agent key must be registered or `stop agent=autonomy-policy` is rejected as naming nothing');
  assert.ok(autonomy.knownScopeKeys('workflow').includes('policy-authorization'), 'workflow key must be registered');
});

test('UNKNOWABLE KILL STATE IS A REFUSAL (the fail-closed path)', async () => {
  const { deps, calls } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy()], enactor: ADMIN, failOn: /FROM autonomy_stops/ });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.reason, 'kill_state_unknown');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0);
});

test('an unreadable approval is a refusal, not an exception', async () => {
  const { deps } = fakeDb({ approval: pendingApproval({}), policies: [makePolicy()], failOn: /action_kind, action_payload/ });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false, 'must not throw: a caller treating an exception as the only failure mode would proceed to release() believing it had an answer');
  assert.equal(r.reason, 'approval_unreadable');
});

test('unreadable policy state is not permission', async () => {
  const { deps } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), failOn: /FROM office_autonomy_policies/ });
  assert.equal((await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps)).reason, 'policies_unreadable');
});

test('an unfrozen or absent context is refused without throwing', async () => {
  const { deps } = fakeDb({});
  assert.equal((await policy.considerForAutoApproval({ companyId: 'abiozen' }, { approvalId: 'ap-1' }, deps)).reason, 'no_company_context');
  assert.equal((await policy.considerForAutoApproval(null, { approvalId: 'ap-1' }, deps)).reason, 'no_company_context');
});

// ═══ PART E — atomic usage accounting ══════════════════════════════════════

test('THE LIMIT IS IN THE WHERE CLAUSE, so concurrent agents cannot both claim the last unit', async () => {
  const { deps, calls } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy({ bounds: { max_per_day: 1 } })], enactor: ADMIN });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, true, r.reason);
  const claim = calls.find((c) => /INSERT INTO office_autonomy_policy_usage/.test(c.sql));
  assert.match(claim.sql, /WHERE office_autonomy_policy_usage\.used < \$4/,
    'a read-then-write cannot enforce a limit under concurrency — the database must decide');
  assert.match(claim.sql, /ON CONFLICT .* DO UPDATE/, 'the claim must be a single statement');
});

test('two sequential claims against a cap of one: the second is refused', async () => {
  const p = makePolicy({ bounds: { max_per_day: 1 } });
  const shared = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [p], enactor: ADMIN });
  assert.equal((await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, shared.deps)).autoApproved, true);
  autonomy.resetForTests();
  const second = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, shared.deps);
  assert.equal(second.autoApproved, false);
  assert.equal(second.reason, 'limit_reached');
  assert.equal(second.limit, 'max_per_day');
});

test('the cumulative limit is enforced alongside the daily one', async () => {
  const p = makePolicy({ bounds: { max_per_day: 10, max_total: 1 } });
  const shared = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [p], enactor: ADMIN });
  assert.equal((await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, shared.deps)).autoApproved, true);
  autonomy.resetForTests();
  const second = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, shared.deps);
  assert.equal(second.reason, 'limit_reached');
  assert.equal(second.limit, 'max_total');
});

test('a cumulative refusal RELEASES the daily unit it already claimed', async () => {
  // Otherwise a cumulative ceiling would silently burn the day's allowance for other work.
  const p = makePolicy({ bounds: { max_per_day: 5, max_total: 0 } });
  const shared = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [p], enactor: ADMIN });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, shared.deps);
  assert.equal(r.autoApproved, false);
  assert.equal(shared.used[`pol-rfq|${policy.dayBucket(NOW)}`] || 0, 0, 'the daily unit must be given back');
});

test('a failed decision releases every claimed unit', async () => {
  const p = makePolicy({ bounds: { max_per_day: 5 } });
  const base = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [p], enactor: ADMIN });
  const wrapped = { now: () => NOW, query: async (sql, params) => (isApprovalWrite(sql) ? { rows: [] } : base.deps.query(sql, params)) };
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, wrapped);
  assert.equal(r.reason, 'no_longer_pending');
  assert.equal(base.used[`pol-rfq|${policy.dayBucket(NOW)}`] || 0, 0, 'losing the race must not consume a unit');
});

test('unavailable usage accounting is a refusal, not an unmetered approval', async () => {
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy({ bounds: { max_per_day: 5 } })],
    enactor: ADMIN, failOn: /INSERT INTO office_autonomy_policy_usage/,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.reason, 'usage_accounting_unavailable');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0);
});

test('a cap of zero authorizes nothing', async () => {
  const { deps } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy({ bounds: { max_per_day: 0 } })], enactor: ADMIN });
  assert.equal((await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps)).reason, 'limit_reached');
});

// ═══ PART F — the audit, and what must NOT happen ══════════════════════════

test('THE AUDIT NAMES THE POLICY, ITS VERSION AND THE HUMAN AUTHORITY', async () => {
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ to: 'rfq@spectrumchemical.com', subject: 'RFQ', body: 'quote please' }),
    policies: [makePolicy({ bounds: { recipient_domains: ['spectrumchemical.com'], require_fields: ['subject', 'body'] } })],
    enactor: ADMIN,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, true, r.reason);
  const decision = calls.find((c) => isApprovalWrite(c.sql));
  assert.ok(decision, 'the decision must be written through the kernel path');
  assert.equal(decision.params[2], 'approved');
  assert.match(decision.params[3], /policy:pol-rfq@v1/, 'resolved_by must name the policy and version');
  assert.match(decision.params[3], /naren@abiozen\.com/, '"approved by a policy" with no human in the string is not an audit trail');
  assert.match(decision.sql, /status = 'pending'/, 'the decision must remain arbitrated on pending, exactly as a human decision is');
});

test('approving does NOT release, and does not touch the payload', async () => {
  const { deps, calls } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy()], enactor: ADMIN });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, true, r.reason);
  // NOTE on how this is written. The first version matched /release|claim/ against the SQL text,
  // which flagged the approval SELECT because its column list contains `released_at` — a check
  // measuring the appearance of a word rather than the occurrence of an act.
  const releaseWrites = calls.filter((c) => /^UPDATE/i.test(c.sql) && /released_at|release_claimed/i.test(c.sql));
  assert.deepEqual(releaseWrites, [], 'release() must remain the only route to the payload');
  assert.equal(calls.filter((c) => /SET action_payload/i.test(c.sql)).length, 0, 'the approved artefact must never be rewritten');
});

// ═══ PART G — the recheck immediately before execution ═════════════════════

const AUTH_EVENT = { policy_id: 'pol-rfq', action_kind: 'email.send' };

test('a human-approved action is NOT blocked by the policy recheck', async () => {
  // This gate speaks only about policy authority. Blocking an action a person decided would be an
  // outage dressed as a control.
  const { deps } = fakeDb({ authEvent: null });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.valid, true);
  assert.equal(r.reason, 'not_policy_authorized');
});

test('a still-valid policy passes the recheck', async () => {
  const { deps } = fakeDb({ authEvent: AUTH_EVENT, policies: [makePolicy()], enactor: ADMIN });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.valid, true, r.reason);
  assert.equal(r.policyId, 'pol-rfq');
});

test('A POLICY REVOKED BETWEEN APPROVAL AND RELEASE BLOCKS THE RELEASE', async () => {
  // The gap between approval and execution is exactly where release()'s signatory check found a
  // departed signatory. This is the same precaution for the authority.
  const { deps } = fakeDb({ authEvent: AUTH_EVENT, policies: [makePolicy({ status: 'revoked' })], enactor: ADMIN });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.valid, false);
  assert.equal(r.reason, 'policy_revoked');
});

test('a policy that EXPIRED between approval and release blocks the release', async () => {
  const { deps } = fakeDb({ authEvent: AUTH_EVENT, policies: [makePolicy({ expires_at: '2026-12-01T00:00:00Z' })], enactor: ADMIN });
  assert.equal((await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, deps)).reason, 'policy_expired');
});

test('an enactor who left between approval and release blocks the release', async () => {
  const { deps } = fakeDb({ authEvent: AUTH_EVENT, policies: [makePolicy()], enactor: { ...ADMIN, is_active: 0 } });
  assert.equal((await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, deps)).reason, 'enactor_no_longer_active');
});

test('a stop placed between approval and release blocks the release', async () => {
  const { deps } = fakeDb({
    authEvent: AUTH_EVENT, policies: [makePolicy()], enactor: ADMIN,
    stops: [{ scope_type: 'capability', scope_key: 'email.send', reason: 'pausing all outbound email' }],
  });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.valid, false);
  assert.equal(r.reason, 'stopped');
});

test('tampered terms discovered at release time block the release', async () => {
  const { deps } = fakeDb({ authEvent: AUTH_EVENT, policies: [makePolicy({ terms_digest: 'deadbeef' })], enactor: ADMIN });
  assert.equal((await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, deps)).reason, 'policy_terms_digest_mismatch');
});

test('unreadable authorization provenance does not default to "a human approved it"', async () => {
  const { deps } = fakeDb({ failOn: /SELECT policy_id, action_kind FROM office_autonomy_policy_events/ });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.valid, false);
  assert.equal(r.reason, 'authorization_provenance_unreadable');
});

// ═══ PART H — proposal validation ══════════════════════════════════════════

test('a policy may not cover a capability the kill switch cannot stop by name', async () => {
  const { deps } = fakeDb({});
  await assert.rejects(
    () => policy.proposePolicy(CTX, { id: 'p1', actionKinds: ['payment.execute'], reason: 'pay suppliers' }, deps),
    /cannot stop by name/, 'K8 applied to the authorization side: unstoppable must mean non-autonomous'
  );
});

test('malformed bounds are rejected at proposal, not silently at every evaluation', async () => {
  const { deps } = fakeDb({});
  await assert.rejects(
    () => policy.proposePolicy(CTX, { id: 'p1', actionKinds: ['email.send'], reason: 'routine', bounds: { recipient_domains: ['*.com'] } }, deps),
    /malformed bounds/, 'a policy that never fires looks identical to a policy nobody needed'
  );
});

test('an unreadable expiry is rejected at proposal', async () => {
  const { deps } = fakeDb({});
  await assert.rejects(
    () => policy.proposePolicy(CTX, { id: 'p1', actionKinds: ['email.send'], reason: 'routine', expiresAt: 'soon' }, deps),
    /unreadable expiry/
  );
});

test('a proposed policy is inert until enacted, and returns the digest a human must approve', async () => {
  const { deps } = fakeDb({});
  const r = await policy.proposePolicy(CTX, {
    id: 'p1', actionKinds: ['email.send'], reason: 'routine supplier RFQs', proposedBy: 'agent:procurement',
    bounds: { max_per_day: 5 }, expiresAt: '2026-12-31T00:00:00Z',
  }, deps);
  assert.equal(r.status, 'pending');
  assert.match(r.termsDigest, /^[0-9a-f]{64}$/, 'the digest is what the enacting approval must carry');
  assert.equal(policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com' }, now: NOW,
    policy: { id: 'p1', status: 'pending', action_kinds: ['email.send'], bounds: {} },
  }).within, false);
});

test('revocation is available from any status and needs only a reason', async () => {
  const { deps, calls } = fakeDb({ policies: [makePolicy()] });
  const r = await policy.revokePolicy(CTX, { policyId: 'pol-rfq', actorUserId: 'u-naren', reason: 'pausing for review' }, deps);
  assert.equal(r.revoked, true);
  assert.match(calls.find((c) => /UPDATE office_autonomy_policies/.test(c.sql)).sql, /status <> 'revoked'/,
    'withdrawing autonomy must never be harder than granting it');
});

test('revocation without a reason is refused', async () => {
  const { deps } = fakeDb({});
  assert.equal((await policy.revokePolicy(CTX, { policyId: 'pol-rfq' }, deps)).reason, 'no_reason');
});

// ═══ PART I — pause is reversible, revoke is terminal ══════════════════════

test('A PAUSED POLICY AUTHORIZES NOTHING', async () => {
  const { deps, calls } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [makePolicy({ status: 'paused' })], enactor: ADMIN });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'no_active_policy', 'a paused policy must not even be a candidate');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0);
});

test('pause is arbitrated on active, resume on paused — so neither revives a revoked policy', async () => {
  const { deps, calls } = fakeDb({ policies: [makePolicy()] });
  assert.equal((await policy.pausePolicy(CTX, { policyId: 'pol-rfq', reason: 'reviewing the terms' }, deps)).paused, true);
  const pauseSql = calls.find((c) => /SET status='paused'/.test(c.sql));
  assert.match(pauseSql.sql, /status='active'/, 'pause must demand the status it expects to find');

  const { deps: d2, calls: c2 } = fakeDb({ policies: [makePolicy({ status: 'paused' })] });
  assert.equal((await policy.resumePolicy(CTX, { policyId: 'pol-rfq', reason: 'review complete' }, d2)).resumed, true);
  const resumeSql = c2.find((c) => /SET status='active'/.test(c.sql));
  assert.match(resumeSql.sql, /status='paused'/,
    'resume must demand paused, or it would be a route back from revoked — which is terminal');
});

test('pause and resume both require a reason', async () => {
  const { deps } = fakeDb({ policies: [makePolicy()] });
  assert.equal((await policy.pausePolicy(CTX, { policyId: 'pol-rfq' }, deps)).reason, 'no_reason');
  assert.equal((await policy.resumePolicy(CTX, { policyId: 'pol-rfq' }, deps)).reason, 'no_reason');
});

test('THE TERMS ARE FROZEN WHILE PAUSED TOO', () => {
  // Freezing only on 'active' would leave pause → rewrite the terms → resume as a way to change
  // what a human approved, which is the exact binding the trigger exists to protect.
  const ddl = policy.DDL.join('\n');
  assert.match(ddl, /IF OLD\.status IN \('active','paused'\)/,
    'the freeze trigger must cover paused, or a pause becomes an edit window');
  assert.match(ddl, /CHECK \(status IN \('pending','active','paused','revoked','superseded'\)\)/);
});

test('usage is reported for today and cumulatively', async () => {
  const { deps } = fakeDb({ usage: { [`pol-rfq|${policy.dayBucket(NOW)}`]: 3, 'pol-rfq|total': 11 } });
  // The fake answers the usage SELECT from its own map.
  const withSelect = {
    now: () => NOW,
    query: async (sql, params) => {
      if (/SELECT bucket, used FROM office_autonomy_policy_usage/.test(String(sql).replace(/\s+/g, ' '))) {
        return { rows: [{ bucket: policy.dayBucket(NOW), used: 3 }, { bucket: 'total', used: 11 }] };
      }
      return deps.query(sql, params);
    },
  };
  const u = await policy.usageFor(CTX, 'pol-rfq', {}, withSelect);
  assert.equal(u.today, 3);
  assert.equal(u.total, 11);
  assert.equal(u.day_bucket, policy.dayBucket(NOW));
});
