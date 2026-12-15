// ── DOES THE AUTHORIZATION HOLD WHEN THINGS GO WRONG WHILE IT IS RUNNING? ────
//
//   node --test src/lib/office/autonomy-policy-runtime.test.js
//
// autonomy-policy.test.js establishes the DECISIONS: what the terms mean, what refuses, what the
// audit records. This file establishes the RUNTIME: what happens when two agents arrive at the
// last unit at the same moment, when a policy is revoked in the gap between approval and
// transmission, when the worker dies mid-claim, when the database answers something nobody
// expected, when the same approval is retried, and when an operator pulls the stop.
//
// ── WHY A SEPARATE FILE, AND WHY IT DRIVES THE SHIPPED FUNCTIONS ─────────────
//
// Directive 2026-12-09, Phase B: "Do not rely solely on a static pairing checker as proof of
// runtime enforcement." scripts/check-autonomy-policy-pairing.js proves the recheck is PRESENT in
// a caller; it cannot prove the recheck REFUSES. Its own header says so. So every test below calls
// `policy.considerForAutoApproval` and `policy.revalidateForRelease` — the real exported
// functions, against an injected fake database. Nothing here reimplements the logic it is
// measuring; a test that reimplements the thing under test proves the two implementations agree
// and nothing else.
//
// ── THE FAKE DATABASE'S TWO NON-NEGOTIABLE PROPERTIES ───────────────────────
//
//   1. IT THROWS ON SQL IT WAS NOT TOLD TO EXPECT. An unanticipated query answered with an empty
//      result is how a check comes to measure nothing — five guards in this repository have been
//      found passing while testing nothing.
//
//   2. ITS USAGE CLAIM IS ATOMIC THE WAY THE REAL UPSERT IS: the read of `used`, the comparison
//      with the cap and the write happen with NO `await` between them, which is what a single
//      `INSERT ... ON CONFLICT DO UPDATE ... WHERE used < $4` gives you. A fake that granted every
//      claim would hide the one property the concurrency test exists to establish — so this file
//      also runs the SAME scenario against a deliberately non-atomic fake and asserts the test
//      catches it (`nonAtomicUsage`). A test that cannot fail proves nothing.
//
// ── WHY THE FAKE DISPATCHES ON COLUMN SIGNATURES ────────────────────────────
//
// scripts/check-office-scope-discipline.js flags a kernel table name appearing in SQL-shaped text
// anywhere outside the accessor, and it cannot distinguish "issues this query" from "recognises
// it". The check is right to be blunt; weakening it to accommodate a test file is how a guard
// stops guarding. So the predicates below match the COLUMN SIGNATURE that only the statement in
// question carries, which is stricter than a table name: a different query against the same table
// no longer matches and falls through to the dispatcher's throw.
//
// ── NOTHING HERE CAN CAUSE A CONSEQUENTIAL ACTION ───────────────────────────
//
// No policy is enacted, no message is sent, no real database is touched. `considerForAutoApproval`
// moves an item from "waiting for a human" to "approved"; it cannot move it to "done".

'use strict';

const assert = require('node:assert');
const { test, beforeEach } = require('node:test');

const policy = require('./autonomy-policy');
const autonomy = require('../autonomy');

const CTX = Object.freeze({ companyId: 'abiozen' });
const NOW = Date.parse('2026-12-09T20:00:00Z');
const DAY = policy.dayBucket(NOW);

// Column signatures, not table names. See the header.
const isApprovalRead = (sql) => /action_kind, action_payload/.test(sql);
const isApprovalWrite = (sql) => /SET status = \$3, resolved_at = NOW\(\)/.test(sql);
const isSpendRead = (sql) => /COALESCE\(SUM\(cost_usd\) FILTER/.test(sql);
const isClaim = (sql) => /INSERT INTO office_autonomy_policy_usage/.test(sql);
const isRelease = (sql) => /UPDATE office_autonomy_policy_usage SET used = used - 1/.test(sql);

const ADMIN = { id: 'u-naren', name: 'Naren B', email: 'naren@abiozen.com', role: 'admin', is_active: 1 };

// THE ACTING AGENT, SUPPLIED EXPLICITLY. Since 2026-12-15 a policy must name the agents it
// authorizes — `agents: null` is the unrestricted authority the directive forbids — so every
// authorization here names one, as a real caller does by reading it from its run. Without it
// withinBounds refuses with `agent_not_supplied_so_restriction_unprovable`, which is correct and
// would make every test in this file measure that one refusal.
const AGENT = 'procurement-agent';

const MANDATORY_BOUNDS_FLOOR = Object.freeze({
  max_per_day: 50, max_total: 500, max_ai_spend_usd_per_day: 2,
  recipient_domains: ['x.com', 'acme.com', 'abiozen.com', 'supplier.com',
    'spectrumchemical.com', 'example.test', 'supplier.test'],
});

function makePolicy(over = {}) {
  const base = {
    // COMPLETE BY DEFAULT since 2026-12-15: an unbounded policy no longer authorizes anything
    // (missingCommercialLimits), so a fixture without limits would refuse for being incomplete and
    // every test here would measure that one refusal instead of the thing it was written for. A
    // test that overrides `bounds` replaces this object wholesale, which is what the withinBounds
    // tests want — they probe one bound at a time and never reach the completeness gate.
    id: 'pol-rfq', status: 'active', version: 1, action_kinds: ['email.send'],
    agents: ['procurement-agent'], expires_at: '2027-12-31T00:00:00Z',
    bounds: {
      max_per_day: 50, max_total: 500, max_ai_spend_usd_per_day: 2,
      // The domains these suites legitimately send to. `evil.com` and `elsewhere.net` are
      // DELIBERATELY ABSENT — they are the negative controls for the recipient allowlist, and
      // adding them to make a fixture convenient would delete the tests that use them.
      recipient_domains: ['x.com', 'acme.com', 'abiozen.com', 'supplier.com',
        'spectrumchemical.com', 'example.test', 'supplier.test'],
    },
    reason: 'routine supplier RFQs',
    enacted_by: 'naren@abiozen.com', approval_id: 'ap-policy-1', ...over,
  };
  // BOUNDS ARE MERGED HERE, not replaced. Tests in this file override one cap at a time
  // (`{ max_per_day: 1 }`) to drive a race or an exhaustion, and since 2026-12-15 a policy missing
  // any mandatory limit authorizes nothing — so a wholesale override would make every one of them
  // refuse for incompleteness instead of for the cap under test. autonomy-policy.test.js keeps
  // REPLACEMENT semantics on purpose: its withinBounds tests probe a single bound in isolation and
  // never reach the completeness gate.
  if (over.bounds) base.bounds = { ...MANDATORY_BOUNDS_FLOOR, ...over.bounds };
  // recipient_domains ONLY for the capabilities that reach a person — the same condition the
  // mandatory rule itself uses. Applied unconditionally it broke every llm.call test: a recipient
  // restriction cannot be satisfied by a payload that has no recipient, so withinBounds refused and
  // the failures read as `no_policy_covers_this_action`.
  // ONLY the floor's own injection is removed, never a restriction the test asked for. Deleting it
  // unconditionally also stripped it from tests that deliberately pair a recipient-shaped key with a
  // non-sending kind to prove it STILL refuses — which silently deleted the property they exist to
  // keep. The test's own `recipient_domains` always wins.
  const askedForDomains = !!(over.bounds && over.bounds.recipient_domains);
  const kindsOf = Array.isArray(base.action_kinds) ? base.action_kinds : [];
  if (!askedForDomains && !kindsOf.some((k) => ['email.send', 'whatsapp.send'].includes(k))) {
    delete base.bounds.recipient_domains;
  }
  return { ...base, terms_digest: over.terms_digest || policy.digestOfRow(base) };
}

const approvalRow = (id, payload, over = {}) => ({
  id, company_id: 'abiozen', run_id: 'r1', action_kind: 'email.send',
  action_payload: payload, status: 'pending', reason: 'supplier RFQ', ...over,
});

// ── THE FAKE ────────────────────────────────────────────────────────────────
//
// `approvals` is a MAP, because the concurrency and retry tests need more than one row and need
// the decision write to be ARBITRATED the way scope.decideApproval is — it updates only where the
// status is still pending, and that arbitration must not be the thing that silently enforces a
// usage limit the test believes it is measuring.
function fakeDb({
  approvals = [], policies = [], stops = [], enactor = ADMIN, usage = {},
  authEvent = null, failOn = null,
  spend = { usd: 0, calls: 0, unknown_calls: 0 },
  nonAtomicUsage = false,            // the negative control: ignore the WHERE clause
  beforeClaim = null,                // a barrier, for making two calls arrive together
  onDecide = null,                   // override the decision write (ambiguous-response tests)
  failReleaseOn = null,              // regex: which release buckets fail to give the unit back
} = {}) {
  const calls = [];
  const used = { ...usage };
  const rows = new Map(approvals.map((a) => [a.id, { ...a }]));

  const query = async (rawSql, params = []) => {
    const sql = String(rawSql).replace(/\s+/g, ' ').trim();
    calls.push({ sql, params });
    if (failOn && failOn.test(sql)) throw new Error('simulated database failure');

    if (/FROM autonomy_stops/.test(sql)) return { rows: stops };
    if (/INSERT INTO autonomy_events/.test(sql)) return { rows: [] };
    if (/INSERT INTO office_autonomy_policy_events/.test(sql)) return { rows: [] };

    if (/SELECT policy_id, action_kind FROM office_autonomy_policy_events/.test(sql)) {
      return { rows: authEvent ? [authEvent] : [] };
    }

    // ── THE ATOMIC CLAIM ────────────────────────────────────────────────────
    //
    // The barrier is awaited BEFORE the read, never between the read and the write: that is what
    // makes this an honest model of one statement. Two calls held at the barrier and released
    // together still serialise here, exactly as two concurrent UPSERTs serialise in Postgres.
    if (isClaim(sql)) {
      if (beforeClaim) await beforeClaim(params);
      const [, pid, bucket, cap] = params;
      const key = `${pid}|${bucket}`;
      const cur = used[key] || 0;
      if (nonAtomicUsage) {
        // THE DEFECT, MODELLED: increment regardless of the ceiling, as a read-then-write under
        // concurrency does. Used only by the negative control.
        used[key] = cur + 1;
        return { rows: [{ used: used[key] }] };
      }
      if (cur < Number(cap)) { used[key] = cur + 1; return { rows: [{ used: used[key] }] }; }
      return { rows: [] };
    }
    if (isRelease(sql)) {
      const [, pid, bucket] = params;
      if (failReleaseOn && failReleaseOn.test(bucket)) throw new Error('simulated release failure');
      const key = `${pid}|${bucket}`;
      if ((used[key] || 0) > 0) used[key] -= 1;
      return { rows: [] };
    }

    if (/FROM office_autonomy_policies WHERE company_id\s*=\s*\$1 AND id\s*=\s*\$2/.test(sql)) {
      const row = policies.find((p) => p.id === params[1]);
      return { rows: row ? [row] : [] };
    }
    if (/FROM office_autonomy_policies/.test(sql) && /^\s*SELECT/i.test(sql)) {
      const wanted = params[1];
      return { rows: wanted ? policies.filter((p) => p.status === wanted) : policies };
    }

    if (isSpendRead(sql)) return { rows: [{ ...spend }] };

    if (isApprovalRead(sql)) {
      const r = rows.get(params[1]);
      return { rows: r ? [r] : [] };
    }
    if (isApprovalWrite(sql)) {
      if (onDecide) return onDecide(params, rows);
      const r = rows.get(params[1]);
      // Arbitrated on pending, as scope.decideApproval is.
      if (!r || r.status !== 'pending') return { rows: [] };
      r.status = 'approved';
      return { rows: [{ id: r.id, status: 'approved', resolution: params[4] }] };
    }

    if (/LOWER\(email\) = LOWER\(\$1\)/.test(sql)) return { rows: enactor ? [enactor] : [] };
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: [] };
    throw new Error(`fake db was asked a question it was not told to expect:\n  ${sql}`);
  };

  return { deps: { query, now: () => NOW }, calls, used, rows };
}

const decisionsIn = (calls) => calls.filter((c) => isApprovalWrite(c.sql));
const claimsIn = (calls) => calls.filter((c) => isClaim(c.sql));

beforeEach(() => autonomy.resetForTests());

// ═══ 1 — CONCURRENT POLICY EXECUTION ════════════════════════════════════════
//
// "Enforce atomic usage accounting so concurrent agents cannot exceed policy limits." Two
// authorizations for two DIFFERENT approvals racing for the last unit of max_per_day: 1. Two
// different approvals matters: with one approval the decision write's own arbitration would refuse
// the second, and the test would pass while measuring the wrong mechanism.

async function raceForLastUnit(extra = {}) {
  let release;
  const gate = new Promise((r) => { release = r; });
  let arrived = 0;
  let unblock;
  const bothArrived = new Promise((r) => { unblock = r; });

  const db = fakeDb({
    approvals: [approvalRow('ap-A', { to: 'a@x.com' }), approvalRow('ap-B', { to: 'b@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 1 } })],
    beforeClaim: async () => {
      arrived += 1;
      if (arrived >= 2) unblock();
      await gate;            // hold BOTH here, then let them through together
    },
    ...extra,
  });

  const a = policy.considerForAutoApproval(CTX, { approvalId: 'ap-A', agent: AGENT }, db.deps);
  const b = policy.considerForAutoApproval(CTX, { approvalId: 'ap-B', agent: AGENT }, db.deps);
  await bothArrived;         // neither has read `used` yet
  release();
  const [ra, rb] = await Promise.all([a, b]);
  return { db, ra, rb, winners: [ra, rb].filter((r) => r.autoApproved) };
}

test('TWO CONCURRENT AUTHORIZATIONS RACING FOR THE LAST UNIT: EXACTLY ONE WINS', async () => {
  const { db, ra, rb, winners } = await raceForLastUnit();

  assert.equal(winners.length, 1,
    `exactly one of two concurrent authorizations may take the last unit of max_per_day: 1 — `
    + `got ${winners.length} (${JSON.stringify([ra.reason, rb.reason])})`);
  const loser = [ra, rb].find((r) => !r.autoApproved);
  assert.equal(loser.reason, 'limit_reached');
  assert.equal(loser.limit, 'max_per_day');

  // The ceiling held in the accounting, not merely in the return values.
  assert.equal(db.used[`pol-rfq|${DAY}`], 1, 'the day must end with exactly one unit consumed');
  // And only ONE decision was written: a refusal must not reach the kernel write at all.
  assert.equal(decisionsIn(db.calls).length, 1);

  // Both calls genuinely reached the claim — otherwise the race never happened and this test
  // would be measuring two sequential calls.
  // COUNTED ON THE DAY BUCKET, which is the cap being raced for. The fixture now also carries the
  // mandatory `max_total`, so each authorization claims two buckets and the loser stops after the
  // daily claim fails — three claims in total, not two. Counting every claim measured the number of
  // CAPS, not the number of racers.
  assert.equal(claimsIn(db.calls).filter((c) => c.params[2] === DAY).length, 2,
    'both authorizations must have attempted the daily claim');
});

test('THE LIMIT LIVES IN THE WHERE CLAUSE — a read-then-write could not do this', async () => {
  const { db } = await raceForLastUnit();
  const claim = claimsIn(db.calls)[0];
  assert.match(claim.sql, /ON CONFLICT .* DO UPDATE/, 'the claim must be a single statement');
  assert.match(claim.sql, /WHERE office_autonomy_policy_usage\.used < \$4/,
    'the database must decide whether the unit was available; two agents both reading "0 of 1" and '
    + 'both proceeding is the lost update this bound exists to prevent');
});

test('NEGATIVE CONTROL: the race test DETECTS a non-atomic implementation', async () => {
  // The control that makes the test above mean something. With a fake that ignores the WHERE
  // clause — precisely what a read-then-write degrades to under concurrency — BOTH authorizations
  // get through and the ceiling is exceeded. If this ever reports one winner, the test above has
  // stopped being able to fail and must be repaired rather than trusted.
  const { db, winners } = await raceForLastUnit({ nonAtomicUsage: true });

  assert.equal(winners.length, 2,
    'with a non-atomic claim both authorizations must get through — if they do not, the atomicity '
    + 'test above cannot distinguish a correct implementation from a broken one');
  assert.equal(db.used[`pol-rfq|${DAY}`], 2, 'the non-atomic fake must visibly exceed the cap of 1');
  assert.equal(decisionsIn(db.calls).length, 2, 'and must visibly write two decisions');

  // Stated as the assertion the real scenario makes, so the sensitivity is explicit: the same
  // predicate that passes above fails here.
  assert.throws(() => assert.equal(winners.length, 1), /AssertionError/,
    'the atomicity assertion must be the thing that fails against a non-atomic claim');
});

test('a concurrent race for a cumulative limit behaves the same way', async () => {
  // max_total shares the one atomic path, with bucket 'total' instead of a day bucket. Proving it
  // separately matters because the daily bucket rolls over and the cumulative one never does.
  let release; const gate = new Promise((r) => { release = r; });
  let arrived = 0; let unblock; const both = new Promise((r) => { unblock = r; });
  const db = fakeDb({
    approvals: [approvalRow('ap-A', { to: 'a@x.com' }), approvalRow('ap-B', { to: 'b@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 50, max_total: 1 } })],
    beforeClaim: async (params) => {
      if (params[2] !== 'total') return;     // only serialise at the cumulative bucket
      arrived += 1; if (arrived >= 2) unblock();
      await gate;
    },
  });
  const a = policy.considerForAutoApproval(CTX, { approvalId: 'ap-A', agent: AGENT }, db.deps);
  const b = policy.considerForAutoApproval(CTX, { approvalId: 'ap-B', agent: AGENT }, db.deps);
  await both; release();
  const [ra, rb] = await Promise.all([a, b]);
  const winners = [ra, rb].filter((r) => r.autoApproved);
  assert.equal(winners.length, 1);
  assert.equal([ra, rb].find((r) => !r.autoApproved).limit, 'max_total');
  assert.equal(db.used['pol-rfq|total'], 1);
  // THE LOSER GAVE ITS DAILY UNIT BACK. Otherwise a cumulative ceiling would silently burn the
  // day's allowance for work that never happened.
  assert.equal(db.used[`pol-rfq|${DAY}`], 1, 'the loser must not have kept a daily unit');
});

// ═══ 2 — REVOCATION BETWEEN AUTHORIZATION AND TRANSMISSION ══════════════════
//
// §2: "Recheck policy validity and applicable limits immediately before consequential execution."
// The gap is real and nothing in the approval row closes it: an approval approved at 10:00 and
// released at 15:00 was authorized by a policy that may no longer exist. These tests authorize
// first, THEN change the world, then recheck — rather than constructing the end state directly,
// because the sequence is the thing being tested.

const AUTH_EVENT = { policy_id: 'pol-rfq', action_kind: 'email.send' };

async function authorizeThen(mutate) {
  const live = makePolicy({ bounds: { max_per_day: 5 } });
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [live],
    authEvent: AUTH_EVENT,
  });
  const authz = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(authz.autoApproved, true, `authorization must succeed first: ${authz.reason}`);

  // Now the world changes, in the gap.
  mutate(db, live);
  autonomy.resetForTests();          // the stop cache must not answer from before the change
  return { db, recheck: await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, db.deps) };
}

test('A POLICY REVOKED IN THE GAP REFUSES THE RELEASE', async () => {
  const { recheck } = await authorizeThen((db, live) => { live.status = 'revoked'; });
  assert.equal(recheck.valid, false);
  assert.equal(recheck.reason, 'policy_revoked');
  assert.equal(recheck.policyId, 'pol-rfq');
});

test('A POLICY PAUSED IN THE GAP REFUSES THE RELEASE', async () => {
  // Pause is the reversible control, and a reversible control that did not stop work in flight
  // would be a label rather than a brake.
  const { recheck } = await authorizeThen((db, live) => { live.status = 'paused'; });
  assert.equal(recheck.valid, false);
  assert.equal(recheck.reason, 'policy_paused');
});

test('A POLICY THAT EXPIRED IN THE GAP REFUSES THE RELEASE', async () => {
  // The clock is fixed at NOW, so the expiry is moved into the past rather than time moved
  // forward. The digest is recomputed from the row, so it must be recomputed after the edit or the
  // refusal would come from a digest mismatch and this test would be measuring tamper detection.
  const { recheck } = await authorizeThen((db, live) => {
    live.expires_at = '2026-12-01T00:00:00Z';
    live.terms_digest = policy.digestOfRow(live);
  });
  assert.equal(recheck.valid, false);
  assert.equal(recheck.reason, 'policy_expired');
});

test("AN ENACTOR DEACTIVATED IN THE GAP REFUSES THE RELEASE", async () => {
  // Autonomy must not keep running on a departed person's authority — the same failure
  // release()'s own signatory check exists because of, arriving by a different route.
  const { recheck } = await authorizeThen((db) => {
    db.deps.query = ((orig) => async (sql, params) => {
      if (/LOWER\(email\) = LOWER\(\$1\)/.test(String(sql).replace(/\s+/g, ' '))) {
        return { rows: [{ ...ADMIN, is_active: 0 }] };
      }
      return orig(sql, params);
    })(db.deps.query);
  });
  assert.equal(recheck.valid, false);
  assert.equal(recheck.reason, 'enactor_no_longer_active');
});

test('AN ENACTOR DEMOTED IN THE GAP REFUSES THE RELEASE', async () => {
  const { recheck } = await authorizeThen((db) => {
    db.deps.query = ((orig) => async (sql, params) => {
      if (/LOWER\(email\) = LOWER\(\$1\)/.test(String(sql).replace(/\s+/g, ' '))) {
        return { rows: [{ ...ADMIN, role: 'sales' }] };
      }
      return orig(sql, params);
    })(db.deps.query);
  });
  assert.equal(recheck.valid, false);
  assert.match(recheck.reason, /enactor_role_revoked/);
});

test('A POLICY DELETED IN THE GAP REFUSES THE RELEASE', async () => {
  const { recheck } = await authorizeThen((db, live) => { live.id = 'pol-gone'; });
  assert.equal(recheck.valid, false);
  assert.equal(recheck.reason, 'authorizing_policy_gone');
});

test('A HUMAN-APPROVED ACTION IS NOT BLOCKED BY THE POLICY RECHECK', async () => {
  // The symmetrical property, and the one most easily lost. This gate speaks only about POLICY
  // authority: an action a person decided carries no authorizing policy event, and blocking it
  // would be an outage dressed as a control. "A boundary that refuses everything, including valid
  // work, is not a boundary."
  const db = fakeDb({ authEvent: null });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-human' }, db.deps);
  assert.equal(r.valid, true);
  assert.equal(r.reason, 'not_policy_authorized');
  // And it did not go looking for a policy, an enactor or a stop on the way.
  assert.equal(db.calls.filter((c) => /FROM office_autonomy_policies/.test(c.sql)).length, 0);
  assert.equal(db.calls.filter((c) => /FROM autonomy_stops/.test(c.sql)).length, 0);
});

test('an unreadable authorization provenance does not default to "a human approved it"', async () => {
  const db = fakeDb({ failOn: /SELECT policy_id, action_kind FROM office_autonomy_policy_events/ });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, db.deps);
  assert.equal(r.valid, false, 'if we cannot tell whether a policy authorized this, we must not assume a human did');
  assert.equal(r.reason, 'authorization_provenance_unreadable');
});

// ═══ 3 — WORKER INTERRUPTION AND RECOVERY ══════════════════════════════════
//
// A unit is claimed, and then the process dies before the decision is written. There is no
// transaction spanning the two — the claim and the kernel decision are separate statements by
// design, because the decision must go through the same arbitrated path a human's does. So the
// question is not "is it atomic end to end" (it is not) but "WHICH WAY DOES IT FAIL".

test('A DECISION THAT THROWS RELEASES EVERY UNIT IT CLAIMED', async () => {
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5, max_total: 50 } })],
    onDecide: () => { throw new Error('connection terminated unexpectedly'); },
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'decision_failed');
  assert.equal(db.used[`pol-rfq|${DAY}`] || 0, 0, 'the daily unit must be given back');
  assert.equal(db.used['pol-rfq|total'] || 0, 0, 'the cumulative unit must be given back');
});

test('A LOST RACE ON THE DECISION WRITE RELEASES EVERY UNIT IT CLAIMED', async () => {
  // The row stopped being pending between the read and the write — a human decided it first. Not
  // an error: the arbitration worked. But the units must come back, or losing a race would cost
  // the day's allowance.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5, max_total: 50 } })],
    onDecide: () => ({ rows: [] }),
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.reason, 'no_longer_pending');
  assert.equal(db.used[`pol-rfq|${DAY}`] || 0, 0);
  assert.equal(db.used['pol-rfq|total'] || 0, 0);
});

test('WHEN THE RELEASE ITSELF FAILS, THE ERROR IS OVER-COUNTING — NEVER UNDER-COUNTING', async () => {
  // The one case that CANNOT be recovered in-process: the claim succeeded, the decision failed,
  // and giving the unit back also failed. releaseUsage swallows its own error by design, and that
  // choice has a direction: the unit stays counted. Counting an action that did not happen costs
  // one unit of autonomy; failing to count one that did would let a founder-set ceiling be
  // exceeded. This test pins the direction, so a later "fix" that made releaseUsage rethrow — or
  // that moved the release before the claim — would be caught.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5 } })],
    onDecide: () => { throw new Error('process terminated'); },
    failReleaseOn: /^day:/,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);

  assert.equal(r.autoApproved, false, 'an unrecoverable release failure is still a refusal');
  assert.equal(r.reason, 'decision_failed');
  assert.equal(db.used[`pol-rfq|${DAY}`], 1,
    'the unit stays counted: the only acceptable error here is one too MANY, so that a limit can '
    + 'never be exceeded by a crash');

  // The subsequent authorization must see the lost unit. That is what makes the over-count real
  // rather than cosmetic.
  autonomy.resetForTests();
  const db2 = fakeDb({
    approvals: [approvalRow('ap-2', { to: 'b@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 1 } })],
    usage: { [`pol-rfq|${DAY}`]: 1 },
  });
  const after = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-2', agent: AGENT }, db2.deps);
  assert.equal(after.autoApproved, false);
  assert.equal(after.reason, 'limit_reached');
});

test('A CLAIM THAT CANNOT BE MADE AT ALL IS A REFUSAL, NOT AN UNMETERED APPROVAL', async () => {
  // The worker dying is one shape; the accounting being unavailable is the other. An approval
  // granted because the meter was broken is the worst outcome available here.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5 } })],
    failOn: /INSERT INTO office_autonomy_policy_usage/,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.reason, 'usage_accounting_unavailable');
  assert.equal(decisionsIn(db.calls).length, 0, 'no decision may be written when the meter is unreadable');
});

test('A BUSINESS-ACTION MARKER THAT CANNOT BE RELEASED LEAVES ITS COUNTER STANDING', async () => {
  // The asymmetric release order, pinned. The marker says "this prospect was already counted
  // today"; the counter is the unit standing behind that claim. If the marker cannot be given
  // back, releasing the counter would leave a key that looks counted with nothing counted — and
  // the NEXT authorization for that key would be classified a repeat and proceed uncounted. So the
  // counter is deliberately left claimed. Over-counting again, never under.
  const bounds = {
    max_per_day: 10, max_business_actions_per_day: 3,
    business_action_unit: 'prospect', business_action_key_field: 'prospect_id',
  };
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { prospect_id: 'P-1' }, { action_kind: 'llm.call' })],
    policies: [makePolicy({ action_kinds: ['llm.call'], bounds })],
    onDecide: () => { throw new Error('process terminated'); },
    failReleaseOn: /^bkey:/,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, false);

  const marker = policy.businessActionBuckets(NOW, 'prospect', 'p-1').marker;
  const counter = policy.businessActionBuckets(NOW, 'prospect', 'p-1').counter;
  assert.equal(db.used[`pol-rfq|${marker}`], 1, 'the marker could not be released, so it stands');
  assert.equal(db.used[`pol-rfq|${counter}`], 1,
    'and the counter must NOT have been released: a marker with no unit behind it would let the '
    + 'next authorization for this prospect proceed uncounted');
});

// ═══ 4 — AMBIGUOUS PROVIDER RESPONSES ══════════════════════════════════════
//
// The decision write is the last thing that happens and the only thing that cannot be undone. Its
// result is read, not asserted — the defect class this module has already paid for twice
// (`checkStopped` returns the stop object, not `{ stopped: true }`). NONE of these may yield
// autoApproved: true.

const AMBIGUOUS = [
  ['no row at all (lost race)', () => ({ rows: [] }), 'no_longer_pending'],
  ['an empty row', () => ({ rows: [{}] }), 'decision_shape_unexpected'],
  ['a row with no id', () => ({ rows: [{ status: 'approved' }] }), 'decision_shape_unexpected'],
  ['a row with no status', () => ({ rows: [{ id: 'ap-1' }] }), 'decision_shape_unexpected'],
  ['a row still reporting pending', () => ({ rows: [{ id: 'ap-1', status: 'pending' }] }), 'decision_shape_unexpected'],
  ['a row reporting rejected', () => ({ rows: [{ id: 'ap-1', status: 'rejected' }] }), 'decision_shape_unexpected'],
  ['a truthy non-object', () => ({ rows: ['approved'] }), 'decision_shape_unexpected'],
  ['a thrown error', () => { throw new Error('provider closed the connection'); }, 'decision_failed'],
];

for (const [name, onDecide, expected] of AMBIGUOUS) {
  test(`AN AMBIGUOUS DECISION RESPONSE — ${name} — IS NEVER AN APPROVAL`, async () => {
    const db = fakeDb({
      approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
      policies: [makePolicy({ bounds: { max_per_day: 5 } })],
      onDecide,
    });
    const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
    assert.notEqual(r.autoApproved, true,
      `${name} must not be reported as an approval — a caller would proceed to release() believing `
      + 'it had an answer');
    assert.equal(r.reason, expected);
    assert.equal(r.policyId, 'pol-rfq', 'the refusal must still name the policy it was evaluating');
  });
}

test('an ambiguous response never throws out of the function', async () => {
  // NEVER THROWS is a contract, not a nicety: a caller that treats an exception as the only
  // failure mode would read `undefined.autoApproved` as falsy only by luck.
  for (const [, onDecide] of AMBIGUOUS) {
    const db = fakeDb({
      approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
      policies: [makePolicy({ bounds: { max_per_day: 5 } })], onDecide,
    });
    const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
    assert.equal(typeof r, 'object');
    assert.equal(typeof r.reason, 'string');
    autonomy.resetForTests();
  }
});

// ═══ 5 — RETRY AND DUPLICATE-ACTION PREVENTION ═════════════════════════════

test('TWO AUTHORIZATIONS OF THE SAME APPROVAL CONSUME ONE UNIT AND WRITE ONE DECISION', async () => {
  // A retried worker, a duplicated queue message, an operator clicking twice. The second call must
  // not spend a second unit of the day's allowance and must not produce a second decision.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5, max_total: 50 } })],
  });
  const first = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(first.autoApproved, true, first.reason);

  autonomy.resetForTests();
  const second = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);

  assert.equal(second.autoApproved, false);
  assert.equal(second.reason, 'not_pending:approved',
    'the already-decided state must be detected BEFORE anything is claimed');
  assert.equal(db.used[`pol-rfq|${DAY}`], 1, 'a retry must not consume a second daily unit');
  assert.equal(db.used['pol-rfq|total'], 1, 'nor a second cumulative unit');
  assert.equal(decisionsIn(db.calls).length, 1, 'one human-equivalent decision, written once');
  assert.equal(claimsIn(db.calls).length, 2, 'the first call claimed both buckets; the retry claimed none');
});

test('TWO CONCURRENT AUTHORIZATIONS OF THE SAME APPROVAL PRODUCE ONE DECISION', async () => {
  // The retry above is sequential and is caught by the status read. Concurrently, both calls see
  // 'pending' and both reach the write — where the kernel's arbitration on status='pending' is
  // what makes one of them lose. That is the property being measured here, and the loser must give
  // its units back.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5 } })],
  });
  const [ra, rb] = await Promise.all([
    policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps),
    policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps),
  ]);
  const winners = [ra, rb].filter((r) => r.autoApproved);
  assert.equal(winners.length, 1, 'one human decision must never become two');
  assert.equal([ra, rb].find((r) => !r.autoApproved).reason, 'no_longer_pending');
  assert.equal(db.used[`pol-rfq|${DAY}`], 1, 'the loser must have returned its unit');
  assert.equal(decisionsIn(db.calls).filter((c) => c.params[2] === 'approved').length, 2,
    'both attempted the arbitrated write — otherwise this test is not measuring arbitration');
});

test('SEVERAL AUTHORIZATIONS FOR ONE PROSPECT CONSUME ONE BUSINESS-ACTION UNIT', async () => {
  // Phase B, exactly: "one prospect may take several llm.call authorizations". With a ceiling of
  // ONE prospect per day, three authorizations for the same prospect must all be granted and the
  // prospect must be counted once — otherwise `max_business_actions_per_day` would be a renamed
  // invocation limit, which is the misreporting the directive forbids.
  const bounds = {
    max_per_day: 20, max_business_actions_per_day: 1,
    business_action_unit: 'prospect', business_action_key_field: 'prospect_id',
  };
  const db = fakeDb({
    approvals: ['ap-1', 'ap-2', 'ap-3'].map((id) =>
      approvalRow(id, { prospect_id: 'P-7' }, { action_kind: 'llm.call' })),
    policies: [makePolicy({ action_kinds: ['llm.call'], bounds })],
  });
  const out = [];
  for (const id of ['ap-1', 'ap-2', 'ap-3']) {
    autonomy.resetForTests();
    out.push(await policy.considerForAutoApproval(CTX, { approvalId: id, agent: AGENT }, db.deps));
  }
  assert.deepEqual(out.map((r) => r.autoApproved), [true, true, true],
    out.map((r) => r.reason).join(' | '));

  const { counter } = policy.businessActionBuckets(NOW, 'prospect', 'p-7');
  assert.equal(db.used[`pol-rfq|${counter}`], 1, 'one prospect, counted once');
  assert.equal(db.used[`pol-rfq|${DAY}`], 3, 'three AUTHORIZATIONS, counted as three');

  // The dimensions are reported separately on the result, so a caller cannot mistake one for the
  // other. The first call counted the prospect; the next two did not.
  assert.deepEqual(out.map((r) => r.businessAction.counted), [true, false, false]);
  assert.deepEqual(out.map((r) => r.businessAction.unit), ['prospect', 'prospect', 'prospect']);
});

test('A REPEAT AUTHORIZATION IS PERMITTED EVEN WHEN THE BUSINESS-ACTION CEILING IS FULL', async () => {
  // THE BUG THIS TEST FOUND. The first implementation claimed the COUNTER before the marker, so
  // with a ceiling of 1 the second `llm.call` for the prospect already being researched was
  // refused `business_action_limit_reached` — the ceiling eating its own in-flight work, where
  // prospect number 100 could be started and then not finished.
  //
  // The marker is consulted first for exactly this reason, and this test is what holds that
  // ordering in place. It is the positive half of the ceiling: a limit that refuses valid work is
  // an outage, not a boundary.
  const bounds = {
    max_per_day: 20, max_business_actions_per_day: 1,
    business_action_unit: 'prospect', business_action_key_field: 'prospect_id',
  };
  const { counter } = policy.businessActionBuckets(NOW, 'prospect', 'p-7');
  const db = fakeDb({
    approvals: [approvalRow('ap-late', { prospect_id: 'P-7' }, { action_kind: 'llm.call' })],
    policies: [makePolicy({ action_kinds: ['llm.call'], bounds })],
    // The day is ALREADY at its ceiling, and this prospect is the one it was spent on.
    usage: { [`pol-rfq|${counter}`]: 1,
      [`pol-rfq|${policy.businessActionBuckets(NOW, 'prospect', 'p-7').marker}`]: 1 },
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-late', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, true,
    `a further authorization for a prospect already counted today must be permitted at the `
    + `ceiling, or the hundredth prospect can be started and never finished: ${r.reason}`);
  assert.equal(r.businessAction.counted, false, 'and it must not be counted a second time');
  assert.equal(db.used[`pol-rfq|${counter}`], 1, 'the ceiling must still read exactly one');
});

test('THE ONE IRREDUCIBLE SKEW IS REPORTED, NOT HIDDEN', async () => {
  // A NEW key arrives, the ceiling is already full, and the compensating marker release then
  // FAILS. There is no transaction spanning the two claims — deliberately, because the decision
  // they guard must go through the arbitrated kernel path — so the marker is left standing with
  // nothing counted behind it, and one later authorization for that key would be classified a
  // repeat and proceed uncounted.
  //
  // The action is still REFUSED, the skew is bounded at one unit, and it is named on the result
  // and written to the policy event log so an operator sees it rather than inferring it from a
  // count that does not add up.
  const bounds = {
    max_per_day: 20, max_business_actions_per_day: 1,
    business_action_unit: 'prospect', business_action_key_field: 'prospect_id',
  };
  const db = fakeDb({
    approvals: [approvalRow('ap-new', { prospect_id: 'P-NEW' }, { action_kind: 'llm.call' })],
    policies: [makePolicy({ action_kinds: ['llm.call'], bounds })],
    usage: { [`pol-rfq|${policy.businessActionBuckets(NOW, 'prospect', 'p-7').counter}`]: 1 },
    failReleaseOn: /^bkey:/,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-new', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, false, 'the action over the ceiling is still refused');
  assert.equal(r.reason, 'business_action_limit_reached');
  assert.equal(r.markerOrphaned, true, 'the skew must be reported on the result');
  assert.equal(decisionsIn(db.calls).length, 0);
  assert.ok(db.calls.some((c) => /INSERT INTO office_autonomy_policy_events/.test(c.sql)
    && String(c.params[4]) === 'business_action_marker_orphaned'),
    'and must be written to the policy event log under its own outcome');
});

test('A DIFFERENT PROSPECT ON A FULL DAY IS REFUSED', async () => {
  const bounds = {
    max_per_day: 20, max_business_actions_per_day: 1,
    business_action_unit: 'prospect', business_action_key_field: 'prospect_id',
  };
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { prospect_id: 'P-7' }, { action_kind: 'llm.call' }),
      approvalRow('ap-2', { prospect_id: 'P-8' }, { action_kind: 'llm.call' })],
    policies: [makePolicy({ action_kinds: ['llm.call'], bounds })],
  });
  assert.equal((await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps)).autoApproved, true);
  autonomy.resetForTests();
  const second = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-2', agent: AGENT }, db.deps);
  assert.equal(second.autoApproved, false);
  assert.equal(second.reason, 'business_action_limit_reached');
  assert.equal(second.businessActionUnit, 'prospect');
  assert.equal(second.cap, 1);
  // The refused action must not have kept the authorization unit it claimed on the way in.
  assert.equal(db.used[`pol-rfq|${DAY}`], 1, 'the refusal must have returned its authorization unit');
  assert.equal(decisionsIn(db.calls).length, 1);
});

test('ONE SUPPLIER WRITTEN TWO WAYS IS ONE INQUIRY, NOT TWO', async () => {
  // `RFQ@Supplier.com ` and `rfq@supplier.com` are one supplier. Counting them as two inquiries
  // would understate the day against its own ceiling — it would let eleven inquiries through a
  // ceiling of ten by varying the capitalisation — so the derived key is trimmed and lowercased.
  const bounds = {
    recipient_domains: ['supplier.com'], require_fields: ['subject'],
    max_per_day: 20, max_business_actions_per_day: 1,
    business_action_unit: 'supplier_inquiry', business_action_key_field: 'to',
  };
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'rfq@supplier.com', subject: 'RFQ' }),
      approvalRow('ap-2', { to: '  RFQ@Supplier.com ', subject: 'RFQ again' })],
    policies: [makePolicy({ bounds })],
  });
  const first = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(first.autoApproved, true, first.reason);
  assert.equal(first.businessAction.counted, true);

  autonomy.resetForTests();
  const second = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-2', agent: AGENT }, db.deps);
  assert.equal(second.autoApproved, true, second.reason);
  assert.equal(second.businessAction.counted, false,
    'the same supplier under a different capitalisation must not consume a second inquiry');

  const { counter } = policy.businessActionBuckets(NOW, 'supplier_inquiry', 'rfq@supplier.com');
  assert.equal(db.used[`pol-rfq|${counter}`], 1);
});

test('AN ACTION WHOSE BUSINESS IDENTITY CANNOT BE READ IS REFUSED, NOT COUNTED AS NEW', async () => {
  // Unprovable is refused. Without an identity every authorization would look new — and the
  // ceiling would mean nothing at all.
  const bounds = {
    max_per_day: 20, max_business_actions_per_day: 50,
    business_action_unit: 'prospect', business_action_key_field: 'prospect_id',
  };
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { note: 'researching somebody' }, { action_kind: 'llm.call' })],
    policies: [makePolicy({ action_kinds: ['llm.call'], bounds })],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, false);
  assert.match(r.detail, /business_action_key_missing:prospect_id/);
  assert.equal(decisionsIn(db.calls).length, 0);
  assert.equal(claimsIn(db.calls).length, 0, 'it must be refused before any unit is claimed');
});

// ═══ 6 — EMERGENCY-STOP ENFORCEMENT ════════════════════════════════════════
//
// K8: "an operator who cannot type a stop that halts this module has a module that cannot be
// switched off." A stop at EVERY scope type must halt policy authorization, and none may write a
// decision. matchStop compares scope keys by exact string equality, so a stop naming a key no
// caller passes matches nothing for ever while looking like protection — which is why each key
// here is the one the module actually declares.

const STOPS = [
  ['global', { scope_type: 'global', scope_key: '', reason: 'founder halted all autonomous work' }],
  ['company', { scope_type: 'company', scope_key: 'abiozen', reason: 'ABIOZEN paused pending review' }],
  ['agent', { scope_type: 'agent', scope_key: 'autonomy-policy', reason: 'policy authorization paused' }],
  ['capability', { scope_type: 'capability', scope_key: 'email.send', reason: 'all outbound mail paused' }],
  ['workflow', { scope_type: 'workflow', scope_key: 'policy-authorization', reason: 'this workflow paused' }],
];

for (const [kind, stop] of STOPS) {
  test(`A STOP AT SCOPE ${kind.toUpperCase()} HALTS POLICY AUTHORIZATION AND WRITES NO DECISION`, async () => {
    const db = fakeDb({
      approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
      policies: [makePolicy({ bounds: { max_per_day: 5 } })],
      stops: [stop],
    });
    const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
    assert.equal(r.autoApproved, false);
    assert.equal(r.reason, 'stopped', `a ${kind} stop must halt this module`);
    assert.equal(r.stop.scope_type, kind);
    assert.equal(r.stop.scope_key, stop.scope_key);
    assert.equal(decisionsIn(db.calls).length, 0, 'a stop must prevent the decision being written at all');
    assert.equal(claimsIn(db.calls).length, 0, 'and must be consulted before any unit is claimed');
    assert.ok(db.calls.some((c) => /INSERT INTO autonomy_events/.test(c.sql)),
      'the refusal must be recorded in the autonomy event log');
  });

  test(`A STOP AT SCOPE ${kind.toUpperCase()} ALSO BLOCKS THE PRE-RELEASE RECHECK`, async () => {
    // A stop placed after authorization must still halt the transmission. Otherwise the kill
    // switch would only work against work that had not yet been approved.
    const db = fakeDb({
      authEvent: AUTH_EVENT, policies: [makePolicy()], stops: [stop],
    });
    const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, db.deps);
    assert.equal(r.valid, false);
    assert.equal(r.reason, 'stopped');
  });
}

test('A STOP NAMING A KEY THIS MODULE NEVER PASSES DOES NOT HALT IT — and the keys are registered', async () => {
  // The control that gives the five tests above their meaning. If every stop halted everything,
  // they would pass against a module that ignored scope entirely. And a key an operator cannot
  // type is not a stop at all: validate() rejects keys that match nothing, so the module must have
  // registered its own.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5 } })],
    stops: [{ scope_type: 'agent', scope_key: 'some-other-agent', reason: 'unrelated' },
      { scope_type: 'company', scope_key: 'another-company', reason: 'unrelated' },
      { scope_type: 'capability', scope_key: 'whatsapp.send', reason: 'unrelated' }],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, true, `an unrelated stop must not halt this action: ${r.reason}`);

  assert.ok(autonomy.knownScopeKeys('agent').includes('autonomy-policy'),
    'the agent key must be registered or `stop agent=autonomy-policy` is rejected as naming nothing');
  assert.ok(autonomy.knownScopeKeys('workflow').includes('policy-authorization'),
    'the workflow key must be registered');
});

test('AN UNREADABLE STOP TABLE IS A REFUSAL — the fail-closed path', async () => {
  // When kill-state cannot be determined, a consequential action is refused. checkStopped returns
  // a synthetic global stop carrying `unknown: true` rather than throwing, and that is read as a
  // refusal rather than asserted as a shape — the defect that would have silently disabled the
  // kill switch for every policy decision.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5 } })],
    failOn: /FROM autonomy_stops/,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.reason, 'kill_state_unknown');
  assert.equal(decisionsIn(db.calls).length, 0);
  assert.equal(claimsIn(db.calls).length, 0, 'no unit may be spent on an action refused for an unknown kill state');
});

test('A MALFORMED STOP ROW IS A REFUSAL — the defensive path, which nothing else reaches', async () => {
  // FOUND BY MUTATION TESTING. Breaking `stopFor`'s catch — making it return null, i.e. permission
  // — changed nothing, because the test above exercises checkStopped's OWN fail-closed path:
  // checkStopped catches a query failure itself and manufactures the synthetic global stop, so the
  // catch in stopFor never ran. A guard no test can reach is a guard that is not known to work.
  //
  // So this drives the one way checkStopped CAN throw: a stop row the matcher cannot read. The row
  // is answered successfully and then `matchStop` dereferences it. "Defensive only: checkStopped is
  // written not to throw. If it ever does, that is not permission."
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5 } })],
    stops: [null],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, false, 'an unreadable kill state must never be read as permission');
  assert.equal(r.reason, 'kill_state_unknown');
  assert.equal(decisionsIn(db.calls).length, 0);
  assert.equal(claimsIn(db.calls).length, 0);
});

test('A MALFORMED STOP ROW ALSO BLOCKS THE PRE-RELEASE RECHECK', async () => {
  const db = fakeDb({ authEvent: AUTH_EVENT, policies: [makePolicy()], stops: [null] });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, db.deps);
  assert.equal(r.valid, false);
  assert.equal(r.reason, 'kill_state_unknown');
});

test('AN UNREADABLE STOP TABLE ALSO BLOCKS THE PRE-RELEASE RECHECK', async () => {
  const db = fakeDb({
    authEvent: AUTH_EVENT, policies: [makePolicy()], failOn: /FROM autonomy_stops/,
  });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, db.deps);
  assert.equal(r.valid, false);
  assert.equal(r.reason, 'kill_state_unknown');
});

// ═══ 7 — ATOMIC USAGE ACCOUNTING, THE REMAINING INTERACTIONS ═══════════════

test('THE DAILY AND CUMULATIVE LIMITS INTERACT: either can be the binding one', async () => {
  // Daily binds first.
  {
    const db = fakeDb({
      approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
      policies: [makePolicy({ bounds: { max_per_day: 1, max_total: 100 } })],
      usage: { [`pol-rfq|${DAY}`]: 1 },
    });
    const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
    assert.equal(r.limit, 'max_per_day');
    assert.equal(db.used['pol-rfq|total'] || 0, 0, 'the cumulative bucket must not have been touched');
  }
  // Cumulative binds first, and RELEASES the daily unit it had already taken — otherwise a
  // cumulative ceiling would silently burn the day's allowance for other work.
  autonomy.resetForTests();
  {
    const db = fakeDb({
      approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
      policies: [makePolicy({ bounds: { max_per_day: 100, max_total: 1 } })],
      usage: { 'pol-rfq|total': 1 },
    });
    const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
    assert.equal(r.limit, 'max_total');
    assert.equal(db.used[`pol-rfq|${DAY}`] || 0, 0, 'the daily unit must be given back');
  }
});

test('A CAP OF ZERO AUTHORIZES NOTHING, IN EVERY DIMENSION', async () => {
  // A deliberate zero is a decision, not an absence — the reading budget.js arrived at for a $0
  // objective budget, applied to each of the three kinds of limit.
  const cases = [
    ['max_per_day', { max_per_day: 0 }, 'limit_reached'],
    ['max_total', { max_per_day: 5, max_total: 0 }, 'limit_reached'],
    ['max_business_actions_per_day', {
      max_per_day: 5, max_business_actions_per_day: 0,
      business_action_unit: 'prospect', business_action_key_field: 'prospect_id',
    }, 'business_action_limit_reached'],
    ['max_ai_spend_usd_per_day', { max_per_day: 5, max_ai_spend_usd_per_day: 0 }, 'ai_spend_cap_reached'],
  ];
  for (const [name, bounds, expected] of cases) {
    autonomy.resetForTests();
    const db = fakeDb({
      approvals: [approvalRow('ap-1', { to: 'a@x.com', prospect_id: 'P-1' })],
      policies: [makePolicy({ bounds })],
    });
    const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
    assert.equal(r.autoApproved, false, `${name}: a cap of 0 must authorize nothing`);
    assert.equal(r.reason, expected, name);
    assert.equal(decisionsIn(db.calls).length, 0, name);
  }
});

// ── THE MONETARY DIMENSION, THROUGH THE EXISTING BUDGET MECHANISM ───────────
//
// These drive the REAL office/budget.js assess() against the fake ledger read, rather than
// injecting a fake budget: the point is that the ceiling is applied through the mechanism that
// already measures and reports spend, not through a second budget system.

test("THE FOUNDER'S DAILY SPEND CEILING REFUSES ONCE MEASURED SPEND REACHES IT", async () => {
  const bounds = { max_per_day: 100, max_ai_spend_usd_per_day: 20 };
  // Under the ceiling: allowed.
  {
    const db = fakeDb({
      approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
      policies: [makePolicy({ bounds })],
      spend: { usd: 19.999, calls: 400, unknown_calls: 0 },
    });
    const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
    assert.equal(r.autoApproved, true, r.reason);
    assert.equal(r.aiSpendCapUsd, 20);
    assert.ok(db.calls.some((c) => isSpendRead(c.sql)),
      'the ceiling must be measured against the ledger the dashboard reports, not asserted');
  }
  // At the ceiling: refused. At, not over — a ceiling reached is a ceiling.
  autonomy.resetForTests();
  {
    const db = fakeDb({
      approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
      policies: [makePolicy({ bounds })],
      spend: { usd: 20, calls: 400, unknown_calls: 0 },
    });
    const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
    assert.equal(r.autoApproved, false);
    assert.equal(r.reason, 'ai_spend_cap_reached');
    assert.equal(r.capUsd, 20);
    assert.equal(decisionsIn(db.calls).length, 0);
    assert.equal(claimsIn(db.calls).length, 0,
      'a spend refusal must cost no unit of autonomy — it is checked before the claim');
  }
});

test('SPEND THAT CANNOT BE PROVEN UNDER THE CEILING IS REFUSED, NOT ASSUMED UNDER IT', async () => {
  // budget.js's own finding: measured spend is a LOWER BOUND whenever a call returned no provider
  // usage. $3 measured with 7 unmeasured calls is not evidence of being under $20.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 100, max_ai_spend_usd_per_day: 20 } })],
    spend: { usd: 3, calls: 50, unknown_calls: 7 },
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'ai_spend_unprovable');
  assert.match(r.detail, /LOWER BOUND|unmeasured/i);
});

test('AN UNREADABLE SPEND LEDGER IS NOT PERMISSION TO SPEND', async () => {
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 100, max_ai_spend_usd_per_day: 20 } })],
    failOn: /COALESCE\(SUM\(cost_usd\) FILTER/,
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, false);
  assert.equal(r.reason, 'ai_spend_unreadable');
  assert.equal(decisionsIn(db.calls).length, 0);
});

test('A POLICY WITH NO SPEND BOUND AUTHORIZES NOTHING, AND READS THE LEDGER NOT AT ALL', async () => {
  // ── THE PREMISE CHANGED ON 2026-12-15, AND THE PROPERTY DID NOT ──────────
  //
  // This was the negative control for the three spend tests above: if the ledger were consulted
  // unconditionally, they could be passing for a reason unrelated to the bound. It asserted that a
  // policy WITHOUT a spend bound authorizes and skips the ledger.
  //
  // `max_ai_spend_usd_per_day` is now a mandatory limit — directive 2026-12-15, "missing mandatory
  // commercial limits must cause authorization to refuse" — so such a policy no longer authorizes
  // at all. The observable property this test was written to protect is unchanged and is still
  // asserted: THE LEDGER IS NOT READ. It is now not read for a stronger reason, because the policy
  // is refused before anything is claimed or spent.
  //
  // The consequence worth stating: within the authorization path, `aiSpendGate`'s no-bound
  // short-circuit is now unreachable, because a policy that reaches it always carries a bound. It is
  // retained for direct callers of the bounds-level API.
  //
  // `bounds` is spelled out rather than taken from the floor, since the floor supplies the very
  // limit this test removes.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({
      // `undefined` rather than omission: makePolicy MERGES bounds onto the mandatory floor, so
      // leaving the key out would let the floor supply the very ceiling this test removes.
      bounds: { max_per_day: 5, max_total: 50, recipient_domains: ['x.com'],
        max_ai_spend_usd_per_day: undefined },
      agents: [AGENT], expires_at: '2027-12-31T00:00:00Z',
    })],
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, false, 'a policy with no spend ceiling authorized an action');
  assert.match(String(r.detail), /missing_mandatory_limits:.*max_ai_spend_usd_per_day/,
    `refused, but not for the missing ceiling: ${r.detail}`);
  assert.equal(db.calls.filter((c) => isSpendRead(c.sql)).length, 0,
    'the ledger was read for a policy that was refused before it could spend');
});

test('THE SPEND CEILING IS RECHECKED IMMEDIATELY BEFORE RELEASE — the day only moves upward', async () => {
  // Authorize while spend is low, then let the day's spend rise past the ceiling, then recheck.
  // This is the limit most likely to have changed in the gap, and §2 asks for "policy validity AND
  // applicable limits" to be rechecked.
  const bounds = { max_per_day: 100, max_ai_spend_usd_per_day: 20 };
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds })],
    authEvent: AUTH_EVENT,
    spend: { usd: 1, calls: 20, unknown_calls: 0 },
  });
  const authz = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(authz.autoApproved, true, authz.reason);
  const unitsAfterAuth = db.used[`pol-rfq|${DAY}`];
  assert.equal(unitsAfterAuth, 1);

  // The day's spend rises past the ceiling between approval and transmission.
  db.deps.query = ((orig) => async (sql, params) => {
    if (isSpendRead(String(sql).replace(/\s+/g, ' '))) {
      return { rows: [{ usd: 24.5, calls: 900, unknown_calls: 0 }] };
    }
    return orig(sql, params);
  })(db.deps.query);
  autonomy.resetForTests();

  const recheck = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, db.deps);
  assert.equal(recheck.valid, false);
  assert.equal(recheck.reason, 'ai_spend_cap_reached');
  assert.equal(recheck.capUsd, 20);

  // AND IT DID NOT RE-CLAIM A COUNT. The counts are a property of the authorization; charging a
  // second unit at release would make one action cost two against its ceiling.
  assert.equal(db.used[`pol-rfq|${DAY}`], unitsAfterAuth,
    'the recheck must not claim a second usage unit');
});

test('A STILL-VALID POLICY UNDER ITS CEILING PASSES THE RECHECK', async () => {
  // The positive half. Everything above refuses; a control that only ever refuses is an outage.
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'a@x.com' })],
    policies: [makePolicy({ bounds: { max_per_day: 5, max_ai_spend_usd_per_day: 20 } })],
    authEvent: AUTH_EVENT,
    spend: { usd: 2.25, calls: 60, unknown_calls: 0 },
  });
  const r = await policy.revalidateForRelease(CTX, { approvalId: 'ap-1' }, db.deps);
  assert.equal(r.valid, true, r.reason);
  assert.equal(r.reason, 'policy_still_valid');
  assert.equal(r.aiSpendCapUsd, 20);
  assert.equal(r.releaseCapUsd, null, 'the advisory bound is absent here and must report as null');
});

test('THE AUDIT RECORDS THE THREE DIMENSIONS SEPARATELY', async () => {
  // "Do not report an AI invocation limit as a prospect, email or commercial action limit." The
  // audit is where that instruction either holds or quietly fails: a single "count" field would
  // leave a reader to guess which of the three it was.
  const bounds = {
    max_per_day: 20, max_total: 200, max_business_actions_per_day: 10,
    business_action_unit: 'supplier_inquiry', business_action_key_field: 'to',
    max_ai_spend_usd_per_day: 20,
  };
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { to: 'rfq@spectrumchemical.com', subject: 'RFQ', body: 'quote' })],
    policies: [makePolicy({ bounds })],
    spend: { usd: 4.5, calls: 90, unknown_calls: 0 },
  });
  const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  assert.equal(r.autoApproved, true, r.reason);

  assert.equal(r.authorizationsClaimed, 2, 'two authorization buckets: daily and cumulative');
  assert.deepEqual(r.businessAction, { unit: 'supplier_inquiry', cap: 10, counted: true });
  assert.equal(r.aiSpendCapUsd, 20);

  const ev = db.calls.find((c) => /INSERT INTO office_autonomy_policy_events/.test(c.sql)
    && String(c.params[4]) === 'auto_approved');
  assert.ok(ev, 'the approval must be recorded in the policy event log');
  const detail = JSON.parse(ev.params[7]);
  assert.equal(detail.authorizations_claimed, 2);
  assert.equal(detail.business_action.unit, 'supplier_inquiry');
  assert.equal(detail.business_action.counted, true);
  assert.equal(detail.ai_spend_cap_usd, 20);
  assert.equal(detail.ai_spend_measured_usd, 4.5);
  // The three are distinguishable in the record, which is the whole requirement.
  assert.notEqual(detail.authorizations_claimed, detail.business_action.cap);
});

// ═══ 8 — recipient_domains MUST AUTHORIZE A REAL PAYLOAD ═══════════════════
//
// The bound shipped unable to authorize anything. Every frozen payload this repository produces
// carries recipient-SHAPED keys that are not destinations, an unrecognised shaped key refuses, and
// so the allowlist refused all three live shapes — while reading, to anyone looking at a policy, as
// though recipients were constrained. A boundary that refuses everything including valid work is an
// outage wearing the shape of a boundary.
//
// ── THE FIXTURES ARE THE REAL KEY SETS, READ FROM THE BUILDERS ──────────────
//
// Not guessed, and not taken from the report: read out of `freezeBuyerEmail`
// (agents/buyer-email-approval.js), the supplier freeze (agents/supplier-email-approval.js) and the
// `send_rfq_email` payload (office/procurement-rfq.js). The third was not in the report and carries
// two further defects' worth of shape: `cc_names`/`cc_user_ids`, and a STRUCTURED `recipients`
// array.
//
// Anchoring the drift control on these shapes rather than on a key list in another module is
// deliberate: a superset relation between two hand-maintained lists stays green exactly when the
// PAYLOAD changes and neither list does, which is the case that matters.

const SUPPLIER_DOMAIN = 'spectrumchemical.com';

const FROZEN_PAYLOADS = {
  // kind 'buyer_email', freezeBuyerEmail
  buyer_email: {
    kind: 'buyer_email', inquiry_id: 'inq-1',
    buyer_email: `purchasing@${SUPPLIER_DOMAIN}`, buyer_company: 'Spectrum',
    from: 'Abiozen Sales <sales@abiozen.com>', reply_to: 'sales@abiozen.com',
    to: `purchasing@${SUPPLIER_DOMAIN}`, cc: null,
    subject: 'Quotation: 2-propanol ACS', body_text: 'Please find our quotation.',
    html: '<p>Please find our quotation.</p>', attachments: [],
    commercial: {}, commercial_digest: 'abc', display_name: 'Abiozen Sales',
    signed_by_user_id: 'u-naren', signed_by_email: 'naren@abiozen.com', signed_by_name: 'Naren B',
    transport_digest: 'td-1', frozen_at: '2026-12-09T19:00:00Z',
  },
  // kind 'supplier_email', the supplier freeze
  supplier_email: {
    kind: 'supplier_email', supplier_id: 's-1', supplier_name: 'Spectrum',
    supplier_company: 'Spectrum Chemical', supplier_cage: null,
    from: 'Abiozen Procurement <procurement@abiozen.com>', reply_to: 'procurement@abiozen.com',
    to: `rfq@${SUPPLIER_DOMAIN}`, cc: null,
    subject: 'RFQ: 2-propanol ACS', body_text: 'Please quote.', html: '<p>Please quote.</p>',
    attachments: [], display_name: 'Abiozen Procurement',
    signed_by_user_id: 'u-naren', signed_by_email: 'naren@abiozen.com', signed_by_name: 'Naren B',
    transport_digest: 'td-2', frozen_at: '2026-12-09T19:00:00Z',
  },
  // actionKind 'send_rfq_email', procurement-rfq. The structured-recipients shape.
  send_rfq_email: {
    rfq_id: 'rfq-1', supplier_id: 's-1', supplier_name: 'Spectrum',
    to: `rfq@${SUPPLIER_DOMAIN}`, subject: 'RFQ: 2-propanol ACS', body: 'Please quote.',
    approved_molecule_name: '2-propanol', approved_cas: '67-63-0', identity_decision_id: 'd-1',
    signed_by_name: 'Naren B', signed_by_title: 'CEO', signed_by_email: 'naren@abiozen.com',
    signed_by_user_id: 'u-naren', signed_by_role: 'admin',
    from: 'Naren B · Abiozen <naren@abiozen.com>', from_email: 'naren@abiozen.com',
    from_name: 'Naren B', from_user_id: 'u-naren',
    sender_provenance: 'derived from the resolved active signatory',
    intent_key: 'rfq-1:s-1', attempt: 1,
    cc: [], cc_names: [], cc_user_ids: [], bcc: [],
    recipients: [{ kind: 'to', email: `rfq@${SUPPLIER_DOMAIN}`, name: 'Spectrum',
      relationship: 'external supplier', why: 'the supplier selected for RFQ rfq-1' }],
  },
};

const sendingBounds = (over = {}) => ({
  recipient_domains: [SUPPLIER_DOMAIN],
  require_fields: ['subject', 'signed_by_email'],
  max_per_day: 10, ...over,
});

for (const [shape, payload] of Object.entries(FROZEN_PAYLOADS)) {
  test(`A REAL FROZEN ${shape.toUpperCase()} PAYLOAD IS AUTHORIZED, END TO END`, async () => {
    // Not the pure predicate — the whole authorization path, so that a payload the allowlist
    // accepts actually reaches an approved decision.
    const db = fakeDb({
      approvals: [approvalRow('ap-1', payload)],
      policies: [makePolicy({ bounds: sendingBounds() })],
    });
    const r = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
    assert.equal(r.autoApproved, true,
      `the ${shape} payload must be authorizable — a recipient allowlist that refuses every real `
      + `payload is an outage wearing the shape of a boundary: ${r.reason} ${r.detail || ''}`);
    assert.equal(decisionsIn(db.calls).length, 1);
  });
}

test('THE REPORTED DEFECT, AS A NAMED REGRESSION TEST', () => {
  // The exact shape that was refused: buyer_email, reply_to and signed_by_email are all
  // recipient-shaped and none was a known key, so the bound returned
  // `unreadable_recipient_field:buyer_email,reply_to,signed_by_email` for every live buyer email.
  const r = policy.withinBounds({ agent: AGENT,
    actionKind: 'email.send', now: NOW,
    payload: { buyer_email: 'buyer@acme.com', reply_to: 'sales@abiozen.com',
      signed_by_email: 'naren@abiozen.com', subject: 'Quotation', html: '<p>x</p>',
      to: 'buyer@acme.com' },
    policy: makePolicy({ bounds: { recipient_domains: ['acme.com'] } }),
  });
  assert.equal(r.within, true, r.reason);
});

test('A SENDER-SIDE KEY IS NEVER A DESTINATION, AND THE TWO LISTS ARE DISJOINT', () => {
  // THE FIX THAT WOULD HAVE BEEN WRONG. Adding reply_to / from_email / signed_by_email to the
  // destination list would make this bound require Abiozen's own domain in an allowlist about who
  // may be WRITTEN TO — so "you may only write to spectrumchemical.com" would have to also permit
  // abiozen.com, and a payload whose `to` was an Abiozen address would then pass a bound written
  // to keep mail inside one supplier.
  for (const k of ['reply_to', 'from_email', 'signed_by_email', 'cc_names', 'cc_user_ids', 'buyer_email']) {
    assert.ok(!policy.RECIPIENT_DESTINATION_KEYS.includes(k), `"${k}" must not be a destination`);
    assert.ok(Object.prototype.hasOwnProperty.call(policy.RECIPIENT_NON_DESTINATION_KEYS, k),
      `"${k}" must be a RECORDED non-destination, not merely absent — absence is how it came to `
      + 'refuse every real payload');
  }
  for (const k of policy.RECIPIENT_DESTINATION_KEYS) {
    assert.ok(!Object.prototype.hasOwnProperty.call(policy.RECIPIENT_NON_DESTINATION_KEYS, k),
      `"${k}" is in BOTH lists; the classification would depend on which was consulted first`);
  }

  // And the property that depends on it, measured rather than asserted structurally: the allowlist
  // names ONLY the supplier domain, and a payload whose sender side is entirely abiozen.com is
  // still authorized. This is what fails if somebody "fixes" the bound by widening it.
  const r = policy.withinBounds({ agent: AGENT,
    actionKind: 'email.send', payload: FROZEN_PAYLOADS.send_rfq_email, now: NOW,
    policy: makePolicy({ bounds: { recipient_domains: [SUPPLIER_DOMAIN] } }),
  });
  assert.equal(r.within, true,
    `a policy restricted to ${SUPPLIER_DOMAIN} must not need abiozen.com in its allowlist: ${r.reason}`);
});

test('EVERY RECIPIENT-SHAPED KEY IN EVERY REAL PAYLOAD SHAPE IS CLASSIFIED', () => {
  // THE DRIFT CONTROL. A new recipient-shaped field on a frozen payload must be classified
  // deliberately — destination, or recorded non-destination — and until it is, this test fails
  // rather than the bound silently refusing that whole payload shape in production.
  let shapedSeen = 0;
  for (const [shape, payload] of Object.entries(FROZEN_PAYLOADS)) {
    for (const k of Object.keys(payload)) {
      if (!policy.RECIPIENT_SHAPED.test(k)) continue;
      shapedSeen++;
      const dest = policy.RECIPIENT_DESTINATION_KEYS.includes(k);
      const non = Object.prototype.hasOwnProperty.call(policy.RECIPIENT_NON_DESTINATION_KEYS, k);
      assert.ok(dest || non,
        `${shape}.${k} is recipient-shaped and classified as neither a destination nor a recorded `
        + 'non-destination, so a recipient_domains policy would refuse every payload of this shape');
    }
  }
  assert.ok(shapedSeen >= 12, `expected the real shapes to carry many shaped keys, saw ${shapedSeen}`);
});

test('EVERY RECORDED NON-DESTINATION IS SHAPED, AND CARRIES ITS REASON', () => {
  // A key in this list that the regex cannot see would be dead weight reading as protection: a
  // reviewer would believe `from` is being classified, when it is simply invisible to the pattern.
  const entries = Object.entries(policy.RECIPIENT_NON_DESTINATION_KEYS);
  assert.ok(entries.length >= 5, 'the list must be populated or this test passes vacuously');
  for (const [k, why] of entries) {
    assert.ok(policy.RECIPIENT_SHAPED.test(k),
      `"${k}" is not recipient-shaped, so classifying it does nothing — the predicate never sees it`);
    assert.ok(why && String(why).length > 30,
      `"${k}" is excluded from the allowlist with no recorded reason; an unexplained exclusion is `
      + 'how a bound quietly stops bounding');
  }
});

test('AN UNRECOGNISED RECIPIENT-SHAPED KEY STILL REFUSES — the property worth keeping', () => {
  // The whole reason the bound had a closed list. A `bcc_list` this module skipped would make the
  // allowlist prove nothing about where the message actually goes.
  for (const key of ['bcc_list', 'extra_recipient', 'deliver_to_address', 'alt_emails']) {
    const payload = { ...FROZEN_PAYLOADS.supplier_email, [key]: ['leak@elsewhere.net'] };
    const r = policy.withinBounds({ agent: AGENT,
      actionKind: 'email.send', payload, now: NOW,
      policy: makePolicy({ bounds: { recipient_domains: [SUPPLIER_DOMAIN] } }),
    });
    assert.equal(r.within, false, `"${key}" must not be skipped`);
    assert.equal(r.reason, `unreadable_recipient_field:${key}`);
  }
});

test('A STRUCTURED RECIPIENT LIST IS READ, NOT STRINGIFIED', () => {
  // THE SECOND DEFECT, found by reading the third builder rather than from the report. The
  // `send_rfq_email` payload records recipients as objects on purpose — "recipient provenance is
  // consequential provenance" — and `String(entry)` over them yielded `[object Object]`, so the
  // most carefully built payload in the repository was refused twice over.
  const bounds = { recipient_domains: [SUPPLIER_DOMAIN] };

  const clean = policy.withinBounds({ agent: AGENT,
    actionKind: 'email.send', payload: FROZEN_PAYLOADS.send_rfq_email, now: NOW,
    policy: makePolicy({ bounds }),
  });
  assert.equal(clean.within, true, clean.reason);
  assert.doesNotMatch(String(clean.reason), /object/i);

  // AND IT IS GENUINELY CHECKED, not merely tolerated: an out-of-allowlist address inside a
  // structured entry must be caught. Without this the "fix" could have been to ignore objects,
  // which would be the decorative-allowlist failure once more.
  const leaky = policy.withinBounds({ agent: AGENT,
    actionKind: 'email.send', now: NOW, policy: makePolicy({ bounds }),
    payload: { ...FROZEN_PAYLOADS.send_rfq_email,
      recipients: [{ kind: 'to', email: `rfq@${SUPPLIER_DOMAIN}` },
        { kind: 'cc', email: 'leak@elsewhere.net', why: 'copied in' }] },
  });
  assert.equal(leaky.within, false);
  assert.equal(leaky.reason, 'recipient_domain_not_allowed:elsewhere.net');

  // An entry that cannot be reduced to an address refuses — unprovable is refused, and `kind` is
  // not read as an address even though its value is the literal string 'to'.
  for (const entry of [{ kind: 'to', name: 'Spectrum', why: 'no address recorded' },
    { kind: 'to', email: { nested: `rfq@${SUPPLIER_DOMAIN}` } },
    { kind: 'to', email: '   ' }]) {
    const r = policy.withinBounds({ agent: AGENT,
      actionKind: 'email.send', now: NOW, policy: makePolicy({ bounds }),
      payload: { ...FROZEN_PAYLOADS.send_rfq_email, recipients: [entry] },
    });
    assert.equal(r.within, false, `entry ${JSON.stringify(entry)} must refuse`);
    assert.equal(r.reason, 'recipient_object_without_readable_address:recipients');
  }
});

test('THE ALLOWLIST BEHAVIOUR IS UNCHANGED FOR THE CASES IT ALREADY GOT RIGHT', () => {
  // Regression guard on the half that worked: a bcc outside the allowlist, a wildcard, a
  // display-name list, and no recipient at all.
  const bounds = { recipient_domains: [SUPPLIER_DOMAIN] };
  const w = (payload, b = bounds) => policy.withinBounds({ agent: AGENT,
    actionKind: 'email.send', payload, now: NOW, policy: makePolicy({ bounds: b }) }).reason;

  assert.equal(w({ to: `a@${SUPPLIER_DOMAIN}`, bcc: 'leak@elsewhere.net' }),
    'recipient_domain_not_allowed:elsewhere.net');
  assert.equal(w({ to: `a@${SUPPLIER_DOMAIN}` }, { recipient_domains: ['*.com'] }),
    'recipient_domains_must_be_literal');
  assert.equal(w({ body: 'hello', reply_to: 'sales@abiozen.com' }),
    'no_recipient_present_so_allowlist_unprovable');
  assert.equal(w({ to: `A Buyer <a@${SUPPLIER_DOMAIN}>, b@elsewhere.net` }),
    'recipient_domain_not_allowed:elsewhere.net');
  assert.equal(w({ to: `A Buyer <a@${SUPPLIER_DOMAIN}>, b@${SUPPLIER_DOMAIN}` }),
    'within_declared_terms');
});

test('A REPEAT AUTHORIZATION IS RECORDED AS A REPEAT, NOT AS A NEW BUSINESS ACTION', async () => {
  const bounds = {
    max_per_day: 20, max_business_actions_per_day: 10,
    business_action_unit: 'prospect', business_action_key_field: 'prospect_id',
  };
  const db = fakeDb({
    approvals: [approvalRow('ap-1', { prospect_id: 'P-1' }, { action_kind: 'llm.call' }),
      approvalRow('ap-2', { prospect_id: 'P-1' }, { action_kind: 'llm.call' })],
    policies: [makePolicy({ action_kinds: ['llm.call'], bounds })],
  });
  await policy.considerForAutoApproval(CTX, { approvalId: 'ap-1', agent: AGENT }, db.deps);
  autonomy.resetForTests();
  const second = await policy.considerForAutoApproval(CTX, { approvalId: 'ap-2', agent: AGENT }, db.deps);
  assert.equal(second.autoApproved, true, second.reason);
  assert.equal(second.businessAction.counted, false);

  const evs = db.calls.filter((c) => /INSERT INTO office_autonomy_policy_events/.test(c.sql)
    && String(c.params[4]) === 'auto_approved');
  assert.equal(evs.length, 2);
  assert.equal(JSON.parse(evs[1].params[7]).business_action.repeat, true);
});
