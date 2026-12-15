// ── CAN THE ACTING AGENT BE FORGED? ─────────────────────────────────────────
//
//   node --test src/lib/office/agent-identity-authorization.test.js
//
// Directive 2026-12-15 §1: "Verify that agent identity comes from authenticated execution context
// and cannot be spoofed through caller-supplied payloads. Do not use unrestricted `agents: null`
// policies as a workaround."
//
// A policy may name the agents it authorizes. That turns "which agent is this?" from a label into a
// security question, because whatever answers it decides whether a narrow policy applies. There
// were three possible answers and two were forgeable:
//
//   1. a caller-supplied `agent` parameter — the caller's assertion about itself;
//   2. a field on ctx — tempting, since `resolveCompanyContext` reads the run already, but
//      `assertContext` only requires a frozen object carrying a companyId, and the API routes
//      legitimately hand-build `Object.freeze({ companyId })`. So a hand-built context naming a
//      trusted agent satisfies it too;
//   3. `agent_runs.agent`, written by the worker that opened the run.
//
// Only (3) is authenticated. This file proves the implementation uses it, that (1) and (2) do not
// work, and — the part that matters most — that agent-scoped authorization ACTUALLY AUTHORIZES.
// A restriction that can never be satisfied is not security, it is the always-refusing guard this
// repository keeps finding, and it would push the next person toward `agents: null`, which the
// directive forbids and which would authorize every agent at once.
//
// ── NOTHING HERE CAN CAUSE A CONSEQUENTIAL ACTION ──────────────────────────
//
// No real database, no policy enacted, no message sent. Nothing is released: these tests stop at
// the authorization decision, which is where agent identity is consumed.

'use strict';

const assert = require('node:assert');
const { test, beforeEach } = require('node:test');

const scope = require('./scope');
const context = require('./context');
const policyMod = require('./autonomy-policy');
const autonomy = require('../autonomy');

const COMPANY = 'abiozen';
const RUN = 'run-authentic';
const TRUSTED = 'abiozen-demand-pipeline';
const UNTRUSTED = 'some-other-agent';
const NOW = Date.parse('2026-12-15T15:00:00Z');
const DAY = policyMod.dayBucket(NOW);

// The context as a worker actually receives it: frozen, carrying the run it was resolved from.
const CTX = Object.freeze({ companyId: COMPANY, objectiveId: null, runId: RUN });

const ADMIN = { id: 'u-naren', name: 'Naren B', email: 'naren@abiozen.com', role: 'admin', is_active: 1 };

// Column signatures rather than kernel table names — check-office-scope-discipline.js flags a
// kernel table in SQL-shaped text outside the accessor and cannot tell "issues this query" from
// "recognises it". agent_runs is not a kernel table, so it is named directly.
const isApprovalInsert = (sql) => /VALUES \(\$1,\$2,\$3,\$4,\$5,\$6,\$7,\$8\) RETURNING id, status, created_at/.test(sql);
const isAgentRead = (sql) => /SELECT agent FROM agent_runs WHERE run_id = \$1 AND company_id = \$2/.test(sql);
const isApprovalReview = (sql) => /action_kind, action_payload/.test(sql);
const isDecide = (sql) => /SET status = \$3, resolved_at = NOW\(\)/.test(sql);
const isClaim = (sql) => /INSERT INTO office_autonomy_policy_usage/.test(sql);

const BOUNDS_FLOOR = Object.freeze({
  max_per_day: 5, max_total: 50, max_ai_spend_usd_per_day: 1,
  recipient_domains: ['example.test'],
});

function makePolicy(over = {}) {
  const base = {
    // COMPLETE BY DEFAULT: since 2026-12-15 a policy missing any mandatory commercial limit
    // authorizes nothing, so an unbounded fixture would make every test here measure that one
    // refusal rather than the identity question it was written for.
    id: 'pol-campaign', status: 'active', version: 1, action_kinds: ['email.send'],
    agents: [TRUSTED], expires_at: '2027-12-31T00:00:00Z', bounds: { ...BOUNDS_FLOOR },
    reason: 'routine commercial campaign',
    enacted_by: 'naren@abiozen.com', approval_id: 'ap-policy-1', ...over,
  };
  // Overrides MERGE onto the floor: tests here override one cap to drive an exhaustion, and a
  // wholesale replacement would strip the other mandatory limits and refuse for the wrong reason.
  if (over.bounds) base.bounds = { ...BOUNDS_FLOOR, ...over.bounds };
  return { ...base, terms_digest: over.terms_digest || policyMod.digestOfRow(base) };
}

// ── THE FAKE ────────────────────────────────────────────────────────────────
//
// IT THROWS ON SQL IT WAS NOT TOLD TO EXPECT. An unanticipated query answered with an empty result
// is how a check comes to measure nothing.
function fakeDb({ runAgent = TRUSTED, runCompany = COMPANY, policies = [], stops = [],
  usage = {}, agentReadFails = false } = {}) {
  const calls = [];
  const used = { ...usage };
  const approvals = new Map();

  const query = async (rawSql, params = []) => {
    const sql = String(rawSql).replace(/\s+/g, ' ').trim();
    calls.push({ sql, params });

    if (isAgentRead(sql)) {
      if (agentReadFails) throw new Error('simulated run lookup failure');
      const [runId, companyId] = params;
      // Scoped by BOTH, so a forged context pairing one company's id with another company's run
      // resolves to no agent rather than that other company's agent.
      if (runId === RUN && companyId === runCompany) return { rows: [{ agent: runAgent }] };
      return { rows: [] };
    }

    if (isApprovalInsert(sql)) {
      const [id, companyId, runId, , actionKind, payload, reason] = params;
      approvals.set(id, { id, company_id: companyId, run_id: runId, action_kind: actionKind,
        action_payload: JSON.parse(payload), reason, status: 'pending' });
      return { rows: [{ id, status: 'pending', created_at: new Date(NOW).toISOString() }] };
    }

    if (/FROM autonomy_stops/.test(sql)) return { rows: stops };
    if (/INSERT INTO autonomy_events/.test(sql)) return { rows: [] };
    if (/INSERT INTO office_autonomy_policy_events/.test(sql)) return { rows: [] };
    if (/SELECT policy_id, action_kind FROM office_autonomy_policy_events/.test(sql)) return { rows: [] };

    if (/FROM office_autonomy_policies WHERE company_id\s*=\s*\$1 AND id\s*=\s*\$2/.test(sql)) {
      const row = policies.find((p) => p.id === params[1]);
      return { rows: row ? [row] : [] };
    }
    if (/FROM office_autonomy_policies/.test(sql) && /^\s*SELECT/i.test(sql)) {
      const wanted = params[1];
      return { rows: wanted ? policies.filter((p) => p.status === wanted) : policies };
    }

    if (isClaim(sql)) {
      const [, pid, bucket, cap] = params;
      const key = `${pid}|${bucket}`;
      const cur = used[key] || 0;
      if (cur < Number(cap)) { used[key] = cur + 1; return { rows: [{ used: used[key] }] }; }
      return { rows: [] };
    }
    if (/UPDATE office_autonomy_policy_usage SET used = used - 1/.test(sql)) {
      const key = `${params[1]}|${params[2]}`;
      if ((used[key] || 0) > 0) used[key] -= 1;
      return { rows: [] };
    }
    if (/COALESCE\(SUM\(cost_usd\) FILTER/.test(sql)) return { rows: [{ usd: 0, calls: 0, unknown_calls: 0 }] };

    if (isApprovalReview(sql)) {
      const r = approvals.get(params[1]);
      return { rows: r ? [r] : [] };
    }
    if (isDecide(sql)) {
      const r = approvals.get(params[1]);
      if (!r || r.status !== 'pending') return { rows: [] };
      r.status = params[2] === 'approved' ? 'approved' : params[2];
      return { rows: [{ id: r.id, status: r.status, resolution: params[4] }] };
    }

    if (/LOWER\(email\) = LOWER\(\$1\)/.test(sql)) return { rows: [ADMIN] };
    if (/FROM users WHERE id = \$1/.test(sql)) return { rows: [] };
    throw new Error(`fake db was asked a question it was not told to expect:\n  ${sql}`);
  };

  return { deps: { query, now: () => NOW }, calls, used };
}

let seq = 0;
const ask = (f, ctx = CTX, extra = {}) => scope.requestApproval(ctx, {
  id: `ap-agent-${++seq}`, runId: RUN, actionKind: 'email.send',
  actionPayload: { to: 'buyer@example.test', subject: 'RFQ' },
  reason: 'routine commercial campaign', ownerUserId: null, ...extra,
}, f.deps);

beforeEach(() => autonomy.resetForTests());

// ═══ 1 — THE POSITIVE CONTROL: AGENT-SCOPED AUTHORIZATION WORKS ═════════════
//
// FIRST, because every refusal below is unfalsifiable without it. If agent-scoped policies could
// never authorize anything, all the spoofing tests would pass while the feature was useless — and
// the next person would reach for `agents: null`, authorizing every agent at once.

test('a policy naming the run\'s agent DOES auto-approve — the restriction is satisfiable', async () => {
  // The policy carries max_per_day deliberately. Written first with `bounds: {}`, which authorized
  // correctly and claimed nothing — there is no unit to claim when no limit is configured. That is
  // right, and it is also a governance fact worth stating out loud: A POLICY WITH EMPTY BOUNDS
  // AUTHORIZES WITHOUT ANY DAILY LIMIT. The first standing campaign policy must therefore set
  // explicit caps rather than rely on a default that does not exist.
  const f = fakeDb({ runAgent: TRUSTED, policies: [makePolicy({ agents: [TRUSTED], bounds: { max_per_day: 5 } })] });
  const r = await ask(f);
  assert.equal(r.status, 'approved', `expected auto-approval; policy said ${JSON.stringify(r.policy)}`);
  assert.equal(r.policy.autoApproved, true);
  assert.ok(f.calls.some((c) => isAgentRead(c.sql)), 'the agent was never read from the run');
  assert.ok(f.calls.some((c) => isClaim(c.sql)), 'no usage unit was claimed against a capped policy');
  assert.equal(f.used[`pol-campaign|${DAY}`], 1, 'the claimed unit was not recorded for today');
});

test('a capped policy stops authorizing once the day\'s units are spent', async () => {
  // The cap is the limit, and it is enforced by the claim rather than by a read-then-write.
  const f = fakeDb({ runAgent: TRUSTED, policies: [makePolicy({ agents: [TRUSTED], bounds: { max_per_day: 1 } })] });
  const first = await ask(f);
  assert.equal(first.status, 'approved', 'the first action within the cap was refused');
  const second = await ask(f);
  assert.equal(second.status, 'pending', 'the cap did not stop a second action');
  assert.equal(f.used[`pol-campaign|${DAY}`], 1, 'more units were spent than the cap allows');
});

// ═══ 2 — THE AGENT COMES FROM THE RUN ═══════════════════════════════════════

test('a policy naming a DIFFERENT agent refuses, naming the unprovable restriction', async () => {
  const f = fakeDb({ runAgent: UNTRUSTED, policies: [makePolicy({ agents: [TRUSTED] })] });
  const r = await ask(f);
  assert.equal(r.status, 'pending', 'an untrusted agent was auto-approved');
  assert.equal(r.policy.autoApproved, false);
  assert.match(r.policy.reason, /no_policy_covers_this_action/);
  assert.match(String(r.policy.detail), /agent/);
});

test('a run carrying NO agent refuses an agent-scoped policy as unprovable', async () => {
  const f = fakeDb({ runAgent: null, policies: [makePolicy({ agents: [TRUSTED] })] });
  const r = await ask(f);
  assert.equal(r.status, 'pending', 'an action with no establishable agent was auto-approved');
  assert.match(String(r.policy.detail), /agent_not_supplied_so_restriction_unprovable/);
});

test('an unreadable run is an unestablished identity, not an unrestricted one', async () => {
  const f = fakeDb({ agentReadFails: true, policies: [makePolicy({ agents: [TRUSTED] })] });
  const r = await ask(f);
  assert.equal(r.status, 'pending', 'a failed identity lookup authorized the action');
});

// ═══ 3 — THE TWO FORGERIES ══════════════════════════════════════════════════

test('a caller-supplied `agent` CANNOT name the acting agent', async () => {
  // The parameter was removed, so passing it must have no effect whatsoever. Asserting the refusal
  // alone would not prove that: it would also hold if the parameter were read and simply mismatched.
  // So the run says UNTRUSTED, the caller claims TRUSTED, and the policy trusts TRUSTED.
  const f = fakeDb({ runAgent: UNTRUSTED, policies: [makePolicy({ agents: [TRUSTED] })] });
  const r = await ask(f, CTX, { agent: TRUSTED });
  assert.equal(r.status, 'pending', 'a caller named a trusted agent and was authorized as one');
  assert.equal(r.policy.autoApproved, false);
});

test('an agent on a hand-built frozen context CANNOT name the acting agent', async () => {
  // src/api/*.routes.js legitimately hand-build Object.freeze({ companyId }), and assertContext
  // accepts any frozen object with a companyId — so this shape is reachable, not hypothetical.
  const forged = Object.freeze({ companyId: COMPANY, objectiveId: null, runId: RUN, agent: TRUSTED });
  const f = fakeDb({ runAgent: UNTRUSTED, policies: [makePolicy({ agents: [TRUSTED] })] });
  const r = await ask(f, forged);
  assert.equal(r.status, 'pending', 'a forged context field was accepted as a resolved identity');
  assert.ok(f.calls.some((c) => isAgentRead(c.sql)), 'the run was never consulted');
});

test('a context pairing one company with another company\'s run resolves to no agent', async () => {
  // Defence in depth: the run id alone would answer correctly for an honest caller. Scoping by
  // company as well means a forged pairing cannot borrow another company's agent identity.
  const f = fakeDb({ runAgent: TRUSTED, runCompany: 'some-other-company',
    policies: [makePolicy({ agents: [TRUSTED] })] });
  const r = await ask(f);
  assert.equal(r.status, 'pending', 'an agent was borrowed across a company boundary');
});

// ═══ 4 — THE READ ITSELF ════════════════════════════════════════════════════

test('agentForRun returns null rather than throwing on a missing run', async () => {
  const f = fakeDb({ runAgent: TRUSTED });
  const got = await context.agentForRun({ runId: 'no-such-run', companyId: COMPANY }, f.deps);
  assert.equal(got, null);
});

test('agentForRun requires both a run and a company', async () => {
  const f = fakeDb();
  assert.equal(await context.agentForRun({ runId: null, companyId: COMPANY }, f.deps), null);
  assert.equal(await context.agentForRun({ runId: RUN, companyId: null }, f.deps), null);
  assert.ok(!f.calls.some((c) => isAgentRead(c.sql)), 'an incomplete identity still hit the database');
});

test('an empty-string agent is treated as no agent', async () => {
  const f = fakeDb({ runAgent: '' });
  assert.equal(await context.agentForRun({ runId: RUN, companyId: COMPANY }, f.deps), null);
});

// ═══ 5 — A STOP STILL WINS OVER A TRUSTED AGENT ═════════════════════════════

test('the trusted agent is still refused while a capability stop is in force', async () => {
  const f = fakeDb({
    runAgent: TRUSTED, policies: [makePolicy({ agents: [TRUSTED] })],
    stops: [{ scope_type: 'capability', scope_key: 'email.send',
      reason: 'external communication held pending founder activation',
      set_by: 'naren@abiozen.com', set_at: new Date(NOW - 60000).toISOString() }],
  });
  const r = await ask(f);
  assert.equal(r.status, 'pending', 'a stop did not stop a trusted agent');
  assert.match(r.policy.reason, /stopped/);
});

// ═══ 6 — THE STOP IS LOOKED UP BY THE NAME AN OPERATOR ACTUALLY HOLDS ═══════
//
// `stopFor` passed the action kind straight through as `capability`, so a BUSINESS kind made the
// policy path ask the kill switch about `capability:send_prospect_outreach_email` — a scope nothing
// in this system sets or reads. The operator's hold on external communication is
// `capability:email.send`, which is what the transport checks. Only proposePolicy's refusal of
// business kinds kept that mismatch unreachable; once a business kind can be authorized, the stop
// lookup has to resolve to the same capability or the hold is missed.

test('a capability:email.send hold refuses a BUSINESS-kind action, not just a capability-kind one', async () => {
  const f = fakeDb({
    runAgent: TRUSTED, policies: [makePolicy({ agents: [TRUSTED], bounds: { max_per_day: 5 } })],
    stops: [{ scope_type: 'capability', scope_key: 'email.send',
      reason: 'external communication held pending founder activation',
      set_by: 'naren@abiozen.com', set_at: new Date(NOW - 60000).toISOString() }],
  });
  const r = await ask(f, CTX, { actionKind: 'send_prospect_outreach_email' });
  assert.equal(r.status, 'pending', 'an email.send hold did not reach a business-kind email action');
  assert.match(r.policy.reason, /stopped/);
  assert.ok(!f.calls.some((c) => isClaim(c.sql)), 'a unit was spent on an action a stop forbade');
});

test('a business kind is covered by a policy declared over its capability', async () => {
  // The positive control for the mapping: without it the refusal above would be indistinguishable
  // from "business kinds are never authorized at all", which was the state before 2026-12-15.
  const f = fakeDb({ runAgent: TRUSTED, policies: [makePolicy({ agents: [TRUSTED], bounds: { max_per_day: 5 } })] });
  const r = await ask(f, CTX, { actionKind: 'send_prospect_outreach_email' });
  assert.equal(r.status, 'approved', `a business kind was not authorized: ${JSON.stringify(r.policy)}`);
});

test('a GOVERNANCE kind is refused even to the trusted agent under an active policy', async () => {
  const f = fakeDb({ runAgent: TRUSTED, policies: [makePolicy({ agents: [TRUSTED], bounds: { max_per_day: 5 } })] });
  const r = await ask(f, CTX, { actionKind: 'authorize_campaign' });
  assert.equal(r.status, 'pending', 'a campaign authorization was granted autonomously');
});
