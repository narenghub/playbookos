// ── CAN A POLICY AUTHORIZE SOMETHING IT CANNOT PROVE IS IN BOUNDS? ───────────
//
//   node --test src/lib/office/autonomy-policy.test.js
//
// This module is the only thing in the system that can approve a consequential action without a
// human looking at it. Every test below is therefore adversarial: not "does the happy path work"
// but "what does it do when the payload is shaped so that a careless check would pass".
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
// query returning an empty result is how a check comes to measure nothing.

'use strict';

const assert = require('node:assert');
const { test, beforeEach } = require('node:test');

const policy = require('./autonomy-policy');
const autonomy = require('../autonomy');

const CTX = Object.freeze({ companyId: 'abiozen' });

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
function fakeDb({ approval = null, policies = [], stops = [], usedToday = 0, actor = null, failOn = null } = {}) {
  const calls = [];
  const query = async (sql, params = []) => {
    calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    if (failOn && failOn.test(String(sql))) throw new Error('simulated database failure');

    if (/SELECT scope_type, scope_key, reason FROM autonomy_stops/.test(sql)) return { rows: stops };
    if (/INSERT INTO autonomy_events/.test(sql)) return { rows: [] };
    if (/INSERT INTO office_autonomy_policy_events/.test(sql)) return { rows: [] };
    if (/COUNT\(\*\)::int AS c FROM office_autonomy_policy_events/.test(sql)) return { rows: [{ c: usedToday }] };
    if (/FROM office_autonomy_policies/.test(sql) && /^\s*SELECT/i.test(sql)) return { rows: policies };
    if (/UPDATE office_autonomy_policies/.test(sql)) return { rows: policies.length ? [policies[0]] : [] };
    if (/INSERT INTO office_autonomy_policies/.test(sql)) return { rows: [{ id: params[0], status: 'pending' }] };
    if (isApprovalRead(sql)) return { rows: approval ? [approval] : [] };
    if (isApprovalWrite(sql)) {
      // Mirrors the kernel: arbitrated on status='pending'.
      if (!approval || approval.status !== 'pending') return { rows: [] };
      return { rows: [{ id: approval.id, status: 'approved', resolution: params[4] }] };
    }
    if (/FROM users WHERE id/.test(sql)) return { rows: actor ? [actor] : [] };
    throw new Error(`fake db was asked a question it was not told to expect:\n  ${sql}`);
  };
  return { deps: { query }, calls };
}

const activePolicy = (over = {}) => ({
  id: 'pol-rfq', status: 'active', action_kinds: ['email.send'],
  bounds: {}, reason: 'routine supplier RFQs', enacted_by: 'naren@abiozen.com',
  approval_id: 'ap-policy-1', ...over,
});

const pendingApproval = (payload, over = {}) => ({
  id: 'ap-1', company_id: 'abiozen', run_id: 'r1', action_kind: 'email.send',
  action_payload: payload, status: 'pending', reason: 'supplier RFQ', ...over,
});

beforeEach(() => autonomy.resetForTests());

// ═══ PART A — withinBounds, the pure predicate ══════════════════════════════

test('a PENDING policy authorizes nothing', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com' },
    policy: activePolicy({ status: 'pending' }),
  });
  assert.equal(r.within, false);
  assert.equal(r.reason, 'policy_not_active');
});

test('a REVOKED policy authorizes nothing', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com' },
    policy: activePolicy({ status: 'revoked' }),
  });
  assert.equal(r.within, false);
});

test('action kind is exact membership, never a prefix match', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send.bulk', payload: {}, policy: activePolicy(),
  });
  assert.equal(r.within, false, 'email.send must not authorize email.send.bulk');
  assert.equal(r.reason, 'action_kind_not_declared');
});

test('a bound this module does not understand is a REFUSAL, not an ignored field', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com' },
    policy: activePolicy({ bounds: { max_recipients: 3 } }),
  });
  assert.equal(r.within, false, 'a policy must never appear to constrain something unenforced');
  assert.match(r.reason, /unknown_bound:max_recipients/);
});

test('a declared ceiling with NO readable amount is unprovable, so refused', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com', body: 'please quote' },
    policy: activePolicy({ bounds: { max_amount_usd: 500 } }),
  });
  assert.equal(r.within, false, 'absence of an amount is not evidence of a small amount');
  assert.equal(r.reason, 'amount_not_present_so_ceiling_unprovable');
});

test('TWO DIFFERENT amounts in one payload are ambiguous, so refused', () => {
  // The defect this exists for: a $40,000 commitment passing a $500 ceiling because the payload
  // also carried a $12 line item and the check happened to read that key first.
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com', amount: 12, total_usd: 40000 },
    policy: activePolicy({ bounds: { max_amount_usd: 500 } }),
  });
  assert.equal(r.within, false);
  assert.match(r.reason, /amount_ambiguous/);
  assert.match(r.reason, /40000/);
});

test('the same amount under two aliases is not ambiguous', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com', amount: 400, amount_usd: 400 },
    policy: activePolicy({ bounds: { max_amount_usd: 500 } }),
  });
  assert.equal(r.within, true, r.reason);
});

test('an amount over the ceiling is refused, at the ceiling is allowed', () => {
  const over = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com', amount_usd: 500.01 },
    policy: activePolicy({ bounds: { max_amount_usd: 500 } }),
  });
  assert.equal(over.within, false);
  assert.match(over.reason, /amount_over_ceiling/);

  const at = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com', amount_usd: 500 },
    policy: activePolicy({ bounds: { max_amount_usd: 500 } }),
  });
  assert.equal(at.within, true, at.reason);
});

test('a non-numeric amount is unreadable, so refused', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com', amount_usd: 'about five hundred' },
    policy: activePolicy({ bounds: { max_amount_usd: 500 } }),
  });
  assert.equal(r.within, false);
  assert.match(r.reason, /amount_unreadable/);
});

test('A BCC OUTSIDE THE ALLOWLIST IS REFUSED EVEN WHEN "to" IS CLEAN', () => {
  // Checking only `to` is how an allowlist becomes decorative.
  const r = policy.withinBounds({
    actionKind: 'email.send',
    payload: { to: 'buyer@spectrumchemical.com', bcc: 'leak@elsewhere.net' },
    policy: activePolicy({ bounds: { recipient_domains: ['spectrumchemical.com'] } }),
  });
  assert.equal(r.within, false);
  assert.equal(r.reason, 'recipient_domain_not_allowed:elsewhere.net');
});

test('A RECIPIENT-SHAPED FIELD THIS MODULE CANNOT READ IS REFUSED, NOT SKIPPED', () => {
  // `bcc_list` is not in the closed key set. Skipping it would mean the allowlist proved nothing
  // about where the message actually goes.
  const r = policy.withinBounds({
    actionKind: 'email.send',
    payload: { to: 'buyer@spectrumchemical.com', bcc_list: ['leak@elsewhere.net'] },
    policy: activePolicy({ bounds: { recipient_domains: ['spectrumchemical.com'] } }),
  });
  assert.equal(r.within, false);
  assert.equal(r.reason, 'unreadable_recipient_field:bcc_list');
});

test('comma-separated and display-name recipients are both parsed', () => {
  const ok = policy.withinBounds({
    actionKind: 'email.send',
    payload: { to: 'A Buyer <a@x.com>, b@x.com' },
    policy: activePolicy({ bounds: { recipient_domains: ['x.com'] } }),
  });
  assert.equal(ok.within, true, ok.reason);

  const bad = policy.withinBounds({
    actionKind: 'email.send',
    payload: { to: 'A Buyer <a@x.com>, b@evil.com' },
    policy: activePolicy({ bounds: { recipient_domains: ['x.com'] } }),
  });
  assert.equal(bad.within, false, 'the second address in a list must be checked too');
});

test('a wildcard is not an allowlist', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com' },
    policy: activePolicy({ bounds: { recipient_domains: ['*.com'] } }),
  });
  assert.equal(r.within, false);
  assert.equal(r.reason, 'recipient_domains_must_be_literal');
});

test('an allowlist with no recipient to check is unprovable, so refused', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { body: 'hello' },
    policy: activePolicy({ bounds: { recipient_domains: ['x.com'] } }),
  });
  assert.equal(r.within, false);
  assert.equal(r.reason, 'no_recipient_present_so_allowlist_unprovable');
});

test('an empty-string required field counts as missing', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com', subject: '   ' },
    policy: activePolicy({ bounds: { require_fields: ['subject'] } }),
  });
  assert.equal(r.within, false);
  assert.equal(r.reason, 'required_field_missing:subject');
});

test('a non-object payload is refused', () => {
  for (const p of [null, undefined, 'a string', ['an', 'array']]) {
    const r = policy.withinBounds({ actionKind: 'email.send', payload: p, policy: activePolicy() });
    assert.equal(r.within, false, `payload ${JSON.stringify(p)} must be refused`);
  }
});

test('all bounds satisfied together is the one case that passes', () => {
  const r = policy.withinBounds({
    actionKind: 'email.send',
    payload: {
      to: 'rfq@spectrumchemical.com', subject: 'RFQ: 2-propanol ACS',
      body: 'Please quote.', amount_usd: 250,
    },
    policy: activePolicy({
      bounds: {
        max_amount_usd: 500,
        recipient_domains: ['spectrumchemical.com'],
        require_fields: ['subject', 'body'],
        max_per_day: 5,
      },
    }),
  });
  assert.equal(r.within, true, r.reason);
});

// ═══ PART B — considerForAutoApproval, the integration point ════════════════

test('IT SHIPS INERT: with no policy enacted, nothing is auto-approved', async () => {
  const { deps, calls } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [] });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'no_active_policy');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0,
    'no decision may be written when no policy exists');
});

test('BOUNDS ARE CHECKED AGAINST THE STORED PAYLOAD, NOT THE CALLER\'S CLAIM', async () => {
  // The stored artefact is a $99,000 action. A caller passing a flattering payload must not
  // change the verdict — and in fact cannot, because the function takes no payload at all.
  const { deps } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com', amount_usd: 99000 }),
    policies: [activePolicy({ bounds: { max_amount_usd: 500 } })],
  });
  const r = await policy.considerForAutoApproval(
    CTX, { approvalId: 'ap-1', actionPayload: { amount_usd: 1 }, amount_usd: 1 }, deps
  );
  assert.equal(r.autoApproved, false);
  assert.match(r.detail, /amount_over_ceiling:99000>500/);
});

test('a non-pending approval is never re-decided', async () => {
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com' }, { status: 'rejected' }),
    policies: [activePolicy()],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'not_pending:rejected');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0);
});

test('A STOP ALWAYS WINS, even when the policy covers the action perfectly', async () => {
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com' }),
    policies: [activePolicy()],
    stops: [{ scope_type: 'global', scope_key: '', reason: 'founder halted all outbound mail' }],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'stopped');
  assert.match(r.detail, /founder halted/);
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0,
    'a stop must prevent the decision being written at all');
  assert.ok(calls.some((c) => /INSERT INTO autonomy_events/.test(c.sql)),
    'the refusal must be recorded in the autonomy event log');
});

test('a stop naming THIS MODULE by agent name halts it', async () => {
  // K8: if this key did not match, the one component that acts without asking could not be
  // switched off by name.
  const { deps } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com' }),
    policies: [activePolicy()],
    stops: [{ scope_type: 'agent', scope_key: 'autonomy-policy', reason: 'pausing policy authorization' }],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'stopped');
  assert.equal(r.stop.scope_type, 'agent');
});

test('"autonomy-policy" and "policy-authorization" are registered scope keys', () => {
  // A stop an operator cannot type is not a stop. validate() rejects keys that match nothing.
  // knownScopeKeys takes the scope TYPE and returns that vocabulary; it returns null for
  // 'company' (free text by design) and for 'global' (no key).
  assert.ok(autonomy.knownScopeKeys('agent').includes('autonomy-policy'),
    'agent key must be registered or `stop agent=autonomy-policy` is rejected as naming nothing');
  assert.ok(autonomy.knownScopeKeys('workflow').includes('policy-authorization'),
    'workflow key must be registered');
});

test('UNKNOWABLE KILL STATE IS A REFUSAL (the fail-closed path)', async () => {
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com' }),
    policies: [activePolicy()],
    failOn: /FROM autonomy_stops/,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'kill_state_unknown');
  assert.equal(calls.filter((c) => isApprovalWrite(c.sql)).length, 0);
});

test('an unreadable approval is a refusal, not an exception', async () => {
  const { deps } = fakeDb({ approval: pendingApproval({}), policies: [activePolicy()], failOn: /action_kind, action_payload/ });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false, 'must not throw: a caller treating an exception as the only '
    + 'failure mode would proceed to release() believing it had an answer');
  assert.equal(r.reason, 'approval_unreadable');
});

test('unreadable policy state is not permission', async () => {
  const { deps } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), failOn: /FROM office_autonomy_policies/ });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'policies_unreadable');
});

test('an unfrozen or absent context is refused without throwing', async () => {
  const { deps } = fakeDb({});
  assert.equal((await policy.considerForAutoApproval({ companyId: 'abiozen' }, { approvalId: 'ap-1' }, deps)).reason,
    'no_company_context', 'an unfrozen context is not a resolved context');
  assert.equal((await policy.considerForAutoApproval(null, { approvalId: 'ap-1' }, deps)).reason, 'no_company_context');
});

test('the daily ceiling is enforced from the durable event log', async () => {
  const p = activePolicy({ bounds: { max_per_day: 3 } });
  const atCap = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [p], usedToday: 3 });
  const r1 = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, atCap.deps);
  assert.equal(r1.autoApproved, false);
  assert.equal(r1.reason, 'rate_ceiling_reached');
  assert.equal(atCap.calls.filter((c) => isApprovalWrite(c.sql)).length, 0);

  autonomy.resetForTests();
  const underCap = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [p], usedToday: 2 });
  const r2 = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, underCap.deps);
  assert.equal(r2.autoApproved, true, r2.reason);
});

test('THE AUDIT NAMES BOTH THE POLICY AND THE HUMAN WHO ENACTED IT', async () => {
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ to: 'rfq@spectrumchemical.com', subject: 'RFQ', body: 'quote please' }),
    policies: [activePolicy({ bounds: { recipient_domains: ['spectrumchemical.com'], require_fields: ['subject', 'body'] } })],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, true, r.reason);
  assert.equal(r.policyId, 'pol-rfq');

  const decision = calls.find((c) => isApprovalWrite(c.sql));
  assert.ok(decision, 'the decision must be written through the kernel path');
  assert.equal(decision.params[2], 'approved');
  assert.match(decision.params[3], /policy:pol-rfq/, 'resolved_by must name the policy');
  assert.match(decision.params[3], /naren@abiozen\.com/,
    '"approved by a policy" with no human in the string is not an audit trail');
  assert.match(decision.sql, /status = 'pending'/,
    'the decision must remain arbitrated on pending, exactly as a human decision is');
});

test('losing the race to a human leaves no second decision', async () => {
  // The row stopped being pending between the read and the write. Not an error — the arbitration
  // worked.
  const { deps } = fakeDb({ approval: pendingApproval({ to: 'a@x.com' }), policies: [activePolicy()] });
  // Make the UPDATE claim nothing, as the kernel would.
  const wrapped = { query: async (sql, params) => (isApprovalWrite(sql) ? { rows: [] } : deps.query(sql, params)) };
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, wrapped);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'no_longer_pending');
});

test('approving does NOT release, and does not touch the payload', async () => {
  const { deps, calls } = fakeDb({
    approval: pendingApproval({ to: 'a@x.com' }), policies: [activePolicy()],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1' }, deps);
  assert.equal(r.autoApproved, true, r.reason);
  // NOTE on how this assertion is written. The first version matched /release|claim/ against the
  // SQL text, which flagged `approvalForReview`'s SELECT because its column list contains
  // `released_at` — a check measuring the appearance of a word rather than the occurrence of an
  // act. Assert on WRITES to the release columns instead.
  const releaseWrites = calls.filter((c) => /^UPDATE/i.test(c.sql) && /released_at|release_claimed/i.test(c.sql));
  assert.deepEqual(releaseWrites, [], 'release() must remain the only route to the payload');
  assert.equal(calls.filter((c) => /SET action_payload/i.test(c.sql)).length, 0,
    'the approved artefact must never be rewritten');
});

// ═══ PART C — enactment is the human step ═══════════════════════════════════

const ADMIN = { id: 'u-naren', name: 'Naren B', email: 'naren@abiozen.com', role: 'admin', is_active: 1 };

test('an INACTIVE admin cannot enact a policy', async () => {
  const { deps } = fakeDb({ policies: [activePolicy({ status: 'pending' })], actor: { ...ADMIN, is_active: 0 } });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-x', actorUserId: 'u-naren' }, deps);
  assert.equal(r.enacted, false);
  assert.equal(r.reason, 'actor_not_active', 'a role revoked yesterday must not enact autonomy today');
});

test('a non-admin cannot enact a policy', async () => {
  const { deps } = fakeDb({ policies: [activePolicy({ status: 'pending' })], actor: { ...ADMIN, role: 'sales' } });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-x', actorUserId: 'u-naren' }, deps);
  assert.equal(r.enacted, false);
  assert.equal(r.reason, 'actor_role_insufficient');
});

test('enactment WITHOUT an approval id is refused', async () => {
  const { deps } = fakeDb({ actor: ADMIN });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', actorUserId: 'u-naren' }, deps);
  assert.equal(r.enacted, false);
  assert.equal(r.reason, 'no_approval_id', 'autonomy must always trace to a recorded human decision');
});

test('an unverifiable actor is refused', async () => {
  const { deps } = fakeDb({ actor: ADMIN, failOn: /FROM users WHERE id/ });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-x', actorUserId: 'u-naren' }, deps);
  assert.equal(r.enacted, false);
  assert.equal(r.reason, 'actor_unverifiable');
});

test('an active admin with an approval id enacts, and the row records who', async () => {
  const { deps, calls } = fakeDb({ policies: [activePolicy({ status: 'pending' })], actor: ADMIN });
  const r = await policy.enactPolicy(CTX, { policyId: 'pol-rfq', approvalId: 'ap-x', actorUserId: 'u-naren' }, deps);
  assert.equal(r.enacted, true, r.reason);
  const upd = calls.find((c) => /UPDATE office_autonomy_policies/.test(c.sql));
  assert.match(upd.sql, /status='pending'/, 'enactment must be arbitrated, not preceded by a trusted SELECT');
  assert.equal(upd.params[2], 'naren@abiozen.com');
  assert.equal(upd.params[3], 'ap-x');
});

test('revocation is available from any status and needs only a reason', async () => {
  const { deps, calls } = fakeDb({ policies: [activePolicy()] });
  const r = await policy.revokePolicy(CTX, { policyId: 'pol-rfq', actorUserId: 'u-naren', reason: 'pausing for review' }, deps);
  assert.equal(r.revoked, true);
  const upd = calls.find((c) => /UPDATE office_autonomy_policies/.test(c.sql));
  assert.match(upd.sql, /status <> 'revoked'/,
    'withdrawing autonomy must never be harder than granting it');
});

test('revocation without a reason is refused', async () => {
  const { deps } = fakeDb({});
  assert.equal((await policy.revokePolicy(CTX, { policyId: 'pol-rfq' }, deps)).reason, 'no_reason');
});

test('a policy may not cover a capability the kill switch cannot stop by name', async () => {
  const { deps } = fakeDb({});
  await assert.rejects(
    () => policy.proposePolicy(CTX, { id: 'p1', actionKinds: ['payment.execute'], reason: 'pay suppliers' }, deps),
    /cannot stop by name/,
    'K8 applied to the authorization side: unstoppable must mean non-autonomous'
  );
});

test('malformed bounds are rejected at proposal, not silently at every evaluation', async () => {
  const { deps } = fakeDb({});
  await assert.rejects(
    () => policy.proposePolicy(CTX, {
      id: 'p1', actionKinds: ['email.send'], reason: 'routine', bounds: { recipient_domains: ['*.com'] },
    }, deps),
    /malformed bounds/,
    'a policy that never fires looks identical to a policy nobody needed'
  );
});

test('a proposed policy is inert until enacted', async () => {
  const { deps } = fakeDb({});
  const r = await policy.proposePolicy(CTX, {
    id: 'p1', actionKinds: ['email.send'], reason: 'routine supplier RFQs', proposedBy: 'agent:procurement',
  }, deps);
  assert.equal(r.status, 'pending');
  assert.equal(policy.withinBounds({
    actionKind: 'email.send', payload: { to: 'a@x.com' },
    policy: { id: 'p1', status: 'pending', action_kinds: ['email.send'], bounds: {} },
  }).within, false);
});
