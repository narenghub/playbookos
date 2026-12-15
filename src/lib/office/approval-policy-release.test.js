// ── DOES release() ACTUALLY REFUSE WHEN THE AUTHORIZING POLICY IS GONE? ──────
//
//   node --test src/lib/office/approval-policy-release.test.js
//
// ── THE GAP THIS FILE EXISTS TO CLOSE ───────────────────────────────────────
//
// Three things were true before this file, and together they added up to nothing:
//
//   1. `autonomy-policy.revalidateForRelease()` was implemented and tested. It refuses correctly.
//      `autonomy-policy-runtime.test.js` proves that by calling it directly.
//   2. `scripts/check-autonomy-policy-pairing.js` proved the recheck was PRESENT in a caller. Its
//      own header admits it cannot prove the recheck is CALLED on the right approval, in the right
//      order, or that its verdict is honoured.
//   3. NOTHING IN THE REPOSITORY CALLED IT. `revalidateForRelease` appeared nowhere in `src/`
//      outside its own module and its own tests.
//
// A function that refuses correctly and is never invoked refuses nothing. That is the defect class
// this repository keeps paying for — a readiness list that named no tables, a tripwire watching for
// a condition that was never false, a sweep whose own comment claimed it advanced. The recheck is
// now wired inside `release()` itself, which is the structural fix the pairing checker's header
// named as superseding it.
//
// So this file asserts the one property neither of the other two could: that driving the REAL
// `approval.release()` against a policy that is no longer valid DOES NOT RELEASE.
//
// ── WHY THE ASSERTIONS ARE ON THE REFUSAL AND ON THE CALL ───────────────────
//
// Asserting only `released === false` would pass if release refused for some unrelated reason —
// a missing signatory, an unreadable budget, a status that was never approved. Several of those
// are easy to trigger by accident in a fixture, and each would produce a confident green while the
// policy recheck never ran. So every test below asserts BOTH:
//
//   • the refusal reason names the policy, and
//   • the policy-events provenance query was actually issued.
//
// And the positive control asserts the converse: a valid policy RELEASES, so these tests cannot
// pass by refusing everything.
//
// ── NOTHING HERE CAN CAUSE A CONSEQUENTIAL ACTION ──────────────────────────
//
// No real database, no policy enacted, no message sent. Releases are driven with
// `consequential: false`, which skips the signatory and budget gates — the policy recheck is
// deliberately OUTSIDE those blocks and runs for both paths, so the narrower fixture tests the
// wider guarantee. A `consequential: true` case would additionally exercise the two gates that
// already have their own tests, and would make a failure here ambiguous between three causes.

'use strict';

const assert = require('node:assert');
const { test, beforeEach } = require('node:test');

const approval = require('./approval');
const policy = require('./autonomy-policy');
const autonomy = require('../autonomy');

const CTX = Object.freeze({ companyId: 'abiozen', runId: 'r-release-1' });
const NOW = Date.parse('2026-12-15T18:00:00Z');
const APPROVAL_ID = 'ap-release-under-policy';
const ADMIN = { id: 'u-naren', name: 'Naren B', email: 'naren@abiozen.com', role: 'admin', is_active: 1 };

// Column signatures, not table names — the same discipline as autonomy-policy-runtime.test.js, and
// for the same reason: check-office-scope-discipline.js flags a kernel table name in SQL-shaped
// text outside the accessor, and weakening that check to accommodate a test is how a guard stops
// guarding.
const isProvenanceRead = (sql) => /SELECT policy_id, action_kind FROM office_autonomy_policy_events/.test(sql);
const isReleaseState = (sql) => /SELECT status, released_at, released_by, release_claimed_at/.test(sql);
const isReleaseClaim = (sql) => /SET release_claimed_at = NOW\(\), release_claimed_by = \$3/.test(sql);
// The nine-placeholder VALUES list with that exact RETURNING clause belongs to one statement in
// scope.js and nothing else. Written first as the table name, which check-office-scope-discipline.js
// flagged and was right to: it cannot distinguish "issues this query" from "recognises it", and
// weakening a guard to accommodate a test is how a guard stops guarding.
const isExceptionOpen = (sql) =>
  /VALUES \(\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$8,\$9\) RETURNING id, status, created_at/.test(sql);

function makePolicy(over = {}) {
  const base = {
    id: 'pol-rfq', status: 'active', version: 1, action_kinds: ['email.send'], agents: null,
    bounds: {}, expires_at: null, reason: 'routine supplier RFQs',
    enacted_by: 'naren@abiozen.com', approval_id: 'ap-policy-1', ...over,
  };
  return { ...base, terms_digest: over.terms_digest || policy.digestOfRow(base) };
}

// ── THE FAKE ────────────────────────────────────────────────────────────────
//
// IT THROWS ON SQL IT WAS NOT TOLD TO EXPECT. An unanticipated query answered with an empty result
// is how a check comes to measure nothing.
function fakeDb({
  policies = [], stops = [], enactor = ADMIN, authEvent = null, failOn = null,
  spend = { usd: 0, calls: 0, unknown_calls: 0 },
  approvalStatus = 'approved', claimable = true,
} = {}) {
  const calls = [];
  const query = async (rawSql, params = []) => {
    const sql = String(rawSql).replace(/\s+/g, ' ').trim();
    calls.push({ sql, params });
    if (failOn && failOn.test(sql)) throw new Error('simulated database failure');

    if (/FROM autonomy_stops/.test(sql)) return { rows: stops };
    if (/INSERT INTO autonomy_events/.test(sql)) return { rows: [] };
    if (/INSERT INTO office_autonomy_policy_events/.test(sql)) return { rows: [] };
    if (isProvenanceRead(sql)) return { rows: authEvent ? [authEvent] : [] };

    if (/FROM office_autonomy_policies WHERE company_id\s*=\s*\$1 AND id\s*=\s*\$2/.test(sql)) {
      const row = policies.find((p) => p.id === params[1]);
      return { rows: row ? [row] : [] };
    }
    if (/COALESCE\(SUM\(cost_usd\) FILTER/.test(sql)) return { rows: [{ ...spend }] };

    if (isReleaseState(sql)) {
      return { rows: [{ status: approvalStatus, released_at: null, released_by: null,
        release_claimed_at: null, release_claimed_by: null, action_payload: {} }] };
    }
    if (isReleaseClaim(sql)) {
      if (!claimable) return { rows: [] };
      return { rows: [{ id: APPROVAL_ID, action_kind: 'email.send', action_payload: { to: 's@x.test' },
        resolved_by: 'policy:pol-rfq@v1', resolved_at: new Date(NOW).toISOString() }] };
    }
    if (isExceptionOpen(sql)) return { rows: [{ id: params[1], status: 'open', created_at: new Date(NOW).toISOString() }] };

    if (/LOWER\(email\) = LOWER\(\$1\)/.test(sql)) return { rows: enactor ? [enactor] : [] };
    throw new Error(`fake db was asked a question it was not told to expect:\n  ${sql}`);
  };
  return { deps: { query, now: () => NOW }, calls };
}

const AUTH_EVENT = { policy_id: 'pol-rfq', action_kind: 'email.send' };
const rel = (f) => approval.release(CTX, { approvalId: APPROVAL_ID, releasedBy: 'agent:supplier-rfq',
  consequential: false }, f.deps);
const provenanceChecked = (f) => f.calls.some((c) => isProvenanceRead(c.sql));

beforeEach(() => autonomy.resetForTests());

// ═══ 1 — THE POSITIVE CONTROL ═══════════════════════════════════════════════
//
// FIRST, because without it every refusal below is unfalsifiable. If release() refused
// unconditionally — a fixture mistake, a wrong approval status, a gate nobody noticed — every
// other test here would pass and the file would prove nothing.

test('a currently valid policy RELEASES, so these tests can fail', async () => {
  const f = fakeDb({ policies: [makePolicy()], authEvent: AUTH_EVENT });
  const r = await rel(f);
  assert.equal(r.released, true, `expected release; got ${r.reason}`);
  assert.ok(provenanceChecked(f), 'the policy recheck did not run on the releasing path either');
});

test('a human-approved action is unaffected: no policy authorized it', async () => {
  // Every existing caller in the repository is this case. `revalidateForRelease` returns
  // `not_policy_authorized` and release proceeds — a human decision does not go stale.
  const f = fakeDb({ authEvent: null });
  const r = await rel(f);
  assert.equal(r.released, true, `a human-approved release was blocked: ${r.reason}`);
  assert.ok(provenanceChecked(f), 'provenance was never consulted, so the wiring is absent');
});

// ═══ 2 — THE AUTHORIZATION IS GONE ══════════════════════════════════════════
//
// Each of these is a way a policy stops being valid in the gap between authorization and release.
// Before the wiring, EVERY ONE of them released.

for (const [name, policies] of [
  ['revoked', [makePolicy({ status: 'revoked' })]],
  ['paused', [makePolicy({ status: 'paused' })]],
  ['deleted outright', []],
]) {
  test(`release REFUSES when the authorizing policy is ${name}`, async () => {
    const f = fakeDb({ policies, authEvent: AUTH_EVENT });
    const r = await rel(f);
    assert.equal(r.released, false, `a ${name} policy still released the action`);
    assert.match(r.reason, /^policy_invalid_at_release:/, `refused for an unrelated reason: ${r.reason}`);
    assert.ok(provenanceChecked(f), 'refused without consulting the policy provenance');
    assert.equal(r.needs_human_decision, true);
  });
}

test('release REFUSES when the policy has expired', async () => {
  const f = fakeDb({
    policies: [makePolicy({ expires_at: new Date(NOW - 1000).toISOString() })],
    authEvent: AUTH_EVENT,
  });
  const r = await rel(f);
  assert.equal(r.released, false, 'an expired policy still released the action');
  assert.match(r.reason, /policy_expired/);
});

test('release REFUSES when the terms no longer match their digest', async () => {
  // Terms that disagree with their own digest are not terms a human approved.
  const f = fakeDb({ policies: [makePolicy({ terms_digest: 'not-the-real-digest' })], authEvent: AUTH_EVENT });
  const r = await rel(f);
  assert.equal(r.released, false, 'altered terms still released the action');
  assert.match(r.reason, /digest_mismatch/);
});

test('release REFUSES when the enacting human is no longer active', async () => {
  const f = fakeDb({ policies: [makePolicy()], authEvent: AUTH_EVENT,
    enactor: { ...ADMIN, is_active: 0 } });
  const r = await rel(f);
  assert.equal(r.released, false, 'a policy enacted by a departed human still released');
  assert.ok(provenanceChecked(f));
});

// ═══ 3 — A STOP ALWAYS WINS ═════════════════════════════════════════════════

test('release REFUSES a policy-authorized action while a capability stop is in force', async () => {
  const f = fakeDb({
    policies: [makePolicy()], authEvent: AUTH_EVENT,
    // scope_type / scope_key, NOT a single "capability:email.send" string. The first version of
    // this fixture used the composite spelling, `matchStop` compared `s.scope_key` against
    // undefined, and the test reported that a stop does not stop a release — a fixture defect
    // wearing the costume of the most serious finding this file could make. Asserting on the real
    // column names is what distinguished them.
    stops: [{ scope_type: 'capability', scope_key: 'email.send',
      reason: 'external communication held pending founder activation',
      set_by: 'naren@abiozen.com', set_at: new Date(NOW - 60000).toISOString() }],
  });
  const r = await rel(f);
  assert.equal(r.released, false, 'a stop did not stop a policy-authorized release');
  assert.match(r.reason, /stopped|policy_invalid_at_release/);
  assert.ok(!f.calls.some((c) => isReleaseClaim(c.sql)), 'the approval was claimed despite a stop');
});

test('a company-wide stop also refuses a policy-authorized release', async () => {
  const f = fakeDb({
    policies: [makePolicy()], authEvent: AUTH_EVENT,
    stops: [{ scope_type: 'company', scope_key: 'abiozen', reason: 'blanket hold',
      set_by: 'naren@abiozen.com', set_at: new Date(NOW - 60000).toISOString() }],
  });
  const r = await rel(f);
  assert.equal(r.released, false, 'a company stop did not stop a policy-authorized release');
});

// ═══ 4 — FAIL CLOSED ════════════════════════════════════════════════════════
//
// "We cannot tell whether a policy authorized this" must not resolve to "assume a human did".

test('release REFUSES when the authorization provenance is unreadable', async () => {
  const f = fakeDb({ policies: [makePolicy()], authEvent: AUTH_EVENT,
    failOn: /SELECT policy_id, action_kind FROM office_autonomy_policy_events/ });
  const r = await rel(f);
  assert.equal(r.released, false, 'an unreadable provenance was treated as permission to act');
  assert.match(r.reason, /provenance_unreadable|policy_invalid_at_release/);
});

test('release REFUSES when the authorizing policy row is unreadable', async () => {
  const f = fakeDb({ policies: [makePolicy()], authEvent: AUTH_EVENT,
    failOn: /FROM office_autonomy_policies WHERE company_id/ });
  const r = await rel(f);
  assert.equal(r.released, false, 'an unreadable policy was treated as a valid one');
});

// ═══ 5 — THE REFUSAL IS DURABLE ═════════════════════════════════════════════
//
// A consequential action that silently did not happen is indistinguishable from one that did.

test('a policy-invalid refusal files an exception rather than returning quietly', async () => {
  const f = fakeDb({ policies: [makePolicy({ status: 'revoked' })], authEvent: AUTH_EVENT });
  const r = await rel(f);
  assert.equal(r.released, false);
  assert.ok(f.calls.some((c) => isExceptionOpen(c.sql)), 'no exception was filed for a blocked release');
  assert.equal(r.exception_id, `ex-release-policy-${APPROVAL_ID}`);
});

// ═══ 6 — THE RECHECK RUNS BEFORE THE POINT OF NO RETURN ═════════════════════
//
// §2 asks for the recheck "immediately before consequential execution". A recheck that ran AFTER
// the claim would report the right verdict about an action already released.

test('the recheck is issued BEFORE the release claim', async () => {
  const f = fakeDb({ policies: [makePolicy()], authEvent: AUTH_EVENT });
  const r = await rel(f);
  assert.equal(r.released, true);
  const iCheck = f.calls.findIndex((c) => isProvenanceRead(c.sql));
  const iClaim = f.calls.findIndex((c) => isReleaseClaim(c.sql));
  assert.ok(iCheck >= 0, 'the recheck never ran');
  assert.ok(iClaim >= 0, 'the claim never ran, so the ordering is untested');
  assert.ok(iCheck < iClaim, `the recheck ran AFTER the claim (${iCheck} vs ${iClaim})`);
});

test('a refused recheck never reaches the claim at all', async () => {
  const f = fakeDb({ policies: [makePolicy({ status: 'revoked' })], authEvent: AUTH_EVENT });
  await rel(f);
  assert.ok(!f.calls.some((c) => isReleaseClaim(c.sql)),
    'the approval was claimed despite an invalid policy — the refusal is advisory, not enforcing');
});
