// ── THE COMMERCIAL UNITS: A ZERO MUST NEVER STAND IN FOR "I COULD NOT LOOK" ─
//
//   node --test src/lib/office/commercial-manager-commercial.test.js
//
// §4 widened the employee past the federal board into inquiries, prospects and follow-ups. Those
// three units read stores that may not exist on a given deployment, and that is what makes them
// dangerous in a way the board units were not:
//
//   A FOUNDER READING `inq_waiting=0` CONCLUDES NOBODY IS WAITING.
//
// If the inquiries table is absent, or the read failed, the honest answer is "not measured" and the
// damaging answer is 0 — identical on screen, opposite in meaning. The same collapse (Number(null)
// returning 0) has already been caught twice in this codebase: once in the budget ceiling, once in
// the founder briefing. So the first three tests here are about the distinction itself, not about
// counting.
//
// The remaining tests cover what an unattended worker gets wrong: it mislabels what it did, it
// claims a due date it could not read, it lets one broken store cost the founder the other four
// units, and it settles a claim without an account of the work.
//
// The structural claim — that no transport or model client is REACHABLE — is NOT asserted here.
// That is a property of the require graph and scripts/check-commercial-manager-isolation.js walks
// it. A test can only observe that no call was made, and absence of a call is not absence of a
// capability.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

const AUTONOMY = require.resolve('../autonomy');
const REGISTRY = require.resolve('./agent-registry');
const TRACKER = require.resolve('./opportunity-tracker');

const state = {
  stop: null,
  claims: [],
  claimAnswers: {},
  settles: [],
  sessions: [],
  ends: [],
  // Each store answers independently, so one can be made absent while the others still read.
  waiting: [],            // rows for awaitingBuyers
  enrich: [],             // rows for the id = ANY enrichment
  leads: [],
  conversations: [],
  throwFor: {},           // which store throws, and with what pg code
  claimThrowsFor: new Set(),
};

function install(mod, exports) {
  require.cache[mod] = { id: mod, filename: mod, loaded: true, exports };
}

install(AUTONOMY, {
  registerScopes: () => {},
  checkStopped: async () => state.stop,
  recordRefusal: () => {},
});

install(REGISTRY, {
  registerSession: async (ctx, args) => { state.sessions.push(args); return { ok: true }; },
  claimWork: async (ctx, args) => {
    state.claims.push(args);
    // claimWork THROWING is different from claimWork refusing. A refusal is the guard working; a
    // throw is a fault, and it escapes the unit's per-item try — which is what the shift's
    // fault-isolation wrapper has to contain.
    if (state.claimThrowsFor.has(args.subjectId)) {
      throw new Error(`claim machinery exploded for ${args.subjectId}`);
    }
    return state.claimAnswers[`${args.subjectType}:${args.subjectId}:${args.purpose}`]
      || state.claimAnswers[args.subjectId] || { claimed: true };
  },
  settleWork: async (ctx, args) => { state.settles.push(args); return { settled: true }; },
  endSession: async (ctx, args) => { state.ends.push(args); return { ok: true, unknown: 0 }; },
});

install(TRACKER, {
  listOpportunities: async () => [],
  assessAll: async () => ({ assessments: [] }),
});

const CM = require('./commercial-manager');

/** A pg-shaped error, because the units branch on `e.code` and not on the message. */
function pgError(code, message) {
  const e = new Error(message || `pg error ${code}`);
  e.code = code;
  return e;
}

/**
 * Routes a query to a store by what the SQL actually asks for.
 *
 * Whitespace is normalised ONCE here. The accessor's SQL is a multi-line template, and a fake that
 * matched the raw string silently matched nothing — which makes every count 0 and every test pass
 * for the wrong reason. That happened while writing these tests.
 */
function makeQuery() {
  // `params` is accepted so a test can assert WHAT a predicate was bound to, not only that the
  // statement mentions one.
  return async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ');

    if (/FROM inquiries WHERE id = ANY/i.test(s)) {
      if (state.throwFor.enrich) throw state.throwFor.enrich;
      return { rows: state.enrich };
    }
    if (/FROM inquiries WHERE status IN \('new','human_requested'\)/i.test(s)) {
      if (state.throwFor.waiting) throw state.throwFor.waiting;
      return { rows: state.waiting };
    }
    if (/FROM inquiries WHERE status NOT IN \('closed','order_placed'\)/i.test(s)) {
      if (state.throwFor.conversations) throw state.throwFor.conversations;
      return { rows: state.conversations };
    }
    if (/FROM leads/i.test(s)) {
      if (state.throwFor.leads) throw state.throwFor.leads;
      return { rows: state.leads };
    }
    if (/FROM research_outreach/i.test(s)) {
      if (state.throwFor.pipeline) throw state.throwFor.pipeline;
      // The SQL AND ITS BINDINGS are captured. A stub that returns a fixed row cannot notice a
      // company predicate going missing — mutation testing proved that: deleting the predicate
      // from this statement left every assertion here green, so the test read as coverage of a
      // company-scoped count while measuring nothing about the scoping.
      state.pipelineSql = s;
      state.pipelineParams = params || null;
      return { rows: [state.pipelineCounts] };
    }
    return { rows: [] };
  };
}

function reset() {
  state.pipelineCounts = { drafts_held: 0, organizations: 0, awaiting_pick: 0 };
  state.pipelineSql = null;
  state.pipelineParams = null;
  state.stop = null;
  state.claims = [];
  state.claimAnswers = {};
  state.settles = [];
  state.sessions = [];
  state.ends = [];
  state.waiting = [];
  state.enrich = [];
  state.leads = [];
  state.conversations = [];
  state.throwFor = {};
  state.claimThrowsFor = new Set();
}

const NOW = Date.parse('2026-12-09T12:00:00Z');
const daysAgo = (n) => new Date(NOW - n * 86400000).toISOString();
const ctx = Object.freeze({ companyId: 'co-1' });
const base = () => ({ sessionId: 'cm-co-1-2026-12-09', maxItems: 25, now: NOW,
  deps: { query: makeQuery() } });

// ── A ZERO IS NOT A STATE ───────────────────────────────────────────────────

test('an ABSENT inquiries table reports absent and a NULL count — never 0', async () => {
  reset();
  state.throwFor.waiting = pgError('42P01', 'relation "inquiries" does not exist');

  const r = await CM.triageWaitingInquiries(ctx, base());

  assert.equal(r.state, 'absent', 'a missing table is a state, not a count');
  assert.equal(r.waiting, null, 'the count must be null so no reader can print it as 0');
  assert.notStrictEqual(r.waiting, 0, 'reporting 0 here would tell a founder nobody is waiting');
  assert.match(r.detail, /does not exist/i);
  assert.equal(state.claims.length, 0, 'nothing may be claimed against a store that was not read');
});

test('an ABSENT leads table reports absent and a NULL count — never 0', async () => {
  reset();
  state.throwFor.leads = pgError('42P01');

  const r = await CM.qualifyNewProspects(ctx, base());

  assert.equal(r.state, 'absent');
  assert.equal(r.considered, null);
  assert.equal(r.claimed, 0);
});

test('a prospect already worked is counted as already_worked, not as needing work', async () => {
  reset();
  state.leads = [
    { id: 'L-done', company: 'Acme', classification: 'HOT', status: 'new', created_at: daysAgo(3) },
    { id: 'L-new', company: 'Beta', classification: 'WARM', status: 'new', created_at: daysAgo(1) },
  ];
  // The claim ledger refuses the one this employee already settled.
  state.claimAnswers['L-done'] = { claimed: false, reason: 'already_done' };

  const r = await CM.qualifyNewProspects(ctx, base());

  assert.equal(r.considered, 2, 'both status=new rows were read');
  assert.equal(r.already_worked, 1, 'the refused-as-done one is counted as already worked');
  assert.equal(r.qualified, 1, 'and only the genuinely new one is qualified');
  // The live defect this replaces: 38 hours of shifts reported the same four qualified prospects
  // as "4 unworked" because the count read leads.status, which qualifying never changes.
  assert.ok(!('unworked' in r),
    'there is no `unworked` field — it conflated "exists" with "needs work"');
});

test('a prospect held by someone else is NOT counted as already worked', async () => {
  reset();
  state.leads = [{ id: 'L1', classification: 'HOT', status: 'new', created_at: daysAgo(1) }];
  state.claimAnswers.L1 = { claimed: false, reason: 'held_by_another_session' };

  const r = await CM.qualifyNewProspects(ctx, base());

  assert.equal(r.considered, 1);
  assert.equal(r.already_worked, 0,
    'held elsewhere means somebody is working it now — not that the work is finished');
  assert.equal(r.skipped.length, 1);
});

test('a FAILED read reports unreadable, distinct from both absent and 0', async () => {
  reset();
  // Not a missing table — a live failure, e.g. a dropped connection mid-shift.
  state.throwFor.conversations = pgError('57P01', 'terminating connection due to administrator command');

  const r = await CM.followUpsDue(ctx, base());

  assert.equal(r.state, 'unreadable');
  assert.notEqual(r.state, 'absent', 'a broken read is not a missing table');
  assert.equal(r.open_conversations, null);
});

test('an empty store reports counted:0 — distinguishable from absent', async () => {
  reset();
  const r = await CM.triageWaitingInquiries(ctx, base());
  assert.equal(r.state, 'counted', 'a store that read cleanly and holds nothing is COUNTED');
  assert.equal(r.waiting, 0);
});

// ── THE SET IS NOT REDEFINED, AND OVERFLOW IS NOT SWALLOWED ─────────────────

test('triage takes its overflow note from the accessor rather than trimming silently', async () => {
  reset();
  // decision-sources caps at 50 and reports overflow when it sees CAP + 1. Fifty-one waiting rows
  // must surface as "the count is a floor", not as a tidy 50.
  state.waiting = Array.from({ length: 51 }, (_, i) => ({
    id: `i${i}`, buyer_name: `Buyer ${i}`, status: 'new', created_at: daysAgo(i + 1),
  }));

  const r = await CM.triageWaitingInquiries(ctx, { ...base(), maxItems: 3 });

  assert.ok(r.overflow, 'an overflow must be reported, not trimmed away');
  assert.match(r.overflow, /capped|floor/i);
});

test('triage ranks the longest-waiting buyer first', async () => {
  reset();
  state.waiting = [
    { id: 'fresh', buyer_name: 'New', status: 'new', created_at: daysAgo(1) },
    { id: 'stale', buyer_name: 'Old', status: 'new', created_at: daysAgo(40) },
    { id: 'mid', buyer_name: 'Mid', status: 'new', created_at: daysAgo(10) },
  ];
  state.enrich = state.waiting.map((w) => ({ ...w, buyer_type: 'research_lab' }));

  const r = await CM.triageWaitingInquiries(ctx, base());

  assert.deepEqual(r.ranked.map((x) => x.id), ['stale', 'mid', 'fresh']);
  assert.equal(r.ranked[0].days_waiting, 40);
  // And the claim order follows the ranking, so a capped shift works the worst cases first.
  assert.equal(state.claims[0].subjectId, 'stale');
});

test('triage survives a failed ENRICHMENT without losing the set it already knows', async () => {
  reset();
  state.waiting = [{ id: 'i1', buyer_name: 'B', status: 'new', created_at: daysAgo(5) }];
  state.throwFor.enrich = pgError('42703', 'column "buyer_type" does not exist');

  const r = await CM.triageWaitingInquiries(ctx, base());

  assert.equal(r.state, 'counted', 'the SET read fine; only the ranking detail was lost');
  assert.equal(r.waiting, 1);
  assert.equal(r.enrichment.state, 'absent', 'the degradation is reported, not hidden');
  assert.equal(r.triaged, 1, 'the buyer is still triaged on the waiting time the accessor gave');
});

// ── WHAT IT DID MUST BE LABELLED AS WHAT IT DID ─────────────────────────────

test('a prospect is claimed as `prospect` — the vocabulary the registry accepts', async () => {
  reset();
  state.leads = [{ id: 'L1', company: 'Acme', classification: 'HOT', estimated_value: 5000,
    status: 'new', created_at: daysAgo(2) }];

  await CM.qualifyNewProspects(ctx, base());

  assert.equal(state.claims.length, 1);
  assert.equal(state.claims[0].subjectType, 'prospect',
    'there is no `lead` subject type; inventing one creates a namespace nothing collides in');
  assert.equal(state.claims[0].purpose, 'classification');
});

test('a due follow-up is claimed as `status_update`, NEVER as `follow_up`', async () => {
  reset();
  state.conversations = [{ id: 'q1', buyer_company: 'Acme', status: 'in_conversation',
    last_email_at: daysAgo(20), followups_sent: 1 }];

  await CM.followUpsDue(ctx, base());

  assert.equal(state.claims.length, 1);
  assert.equal(state.claims[0].purpose, 'status_update',
    'a `follow_up` purpose would record an outbound act this employee cannot perform');
  assert.notEqual(state.claims[0].purpose, 'follow_up');
  // And the finding must say so in words a founder reads, not only in the purpose column.
  assert.match(state.settles[0].finding, /marked due, not sent/i);
});

test('every settled claim carries a finding — "it ran" cannot stand in for "what it did"', async () => {
  reset();
  state.waiting = [{ id: 'i1', buyer_name: 'B', status: 'new', created_at: daysAgo(3) }];
  state.enrich = [{ id: 'i1', buyer_type: 'generic_manufacturer', quantity_requested: 5,
    quantity_unit: 'kg', status: 'new', created_at: daysAgo(3) }];
  state.leads = [{ id: 'L1', company: 'Acme', classification: 'WARM', status: 'new',
    created_at: daysAgo(1) }];
  state.conversations = [{ id: 'q1', status: 'quote_sent', last_email_at: daysAgo(9) }];

  const opts = base();
  await CM.triageWaitingInquiries(ctx, opts);
  await CM.qualifyNewProspects(ctx, opts);
  await CM.followUpsDue(ctx, opts);

  assert.equal(state.settles.length, 3);
  for (const s of state.settles) {
    assert.equal(s.state, 'done');
    assert.ok(s.finding && s.finding.length > 10, `a settle must carry a real finding: ${s.finding}`);
    assert.ok(s.evidence && typeof s.evidence === 'object', 'and structured evidence');
  }
  // The quantity the buyer actually asked for reaches the finding, not just the count.
  assert.match(state.settles[0].finding, /5kg/);
});

// ── A DUE DATE NOBODY COULD READ IS NOT A DUE DATE ──────────────────────────

test('an UNPARSEABLE last_email_at is not counted as due — fail closed', async () => {
  reset();
  state.conversations = [
    { id: 'good', status: 'in_conversation', last_email_at: daysAgo(30) },
    { id: 'junk', status: 'in_conversation', last_email_at: 'last tuesday' },
    { id: 'empty', status: 'in_conversation', last_email_at: '' },
  ];

  const r = await CM.followUpsDue(ctx, base());

  assert.equal(r.due, 1, 'only the row whose date could be read is due');
  // BOTH junk forms are unreadable. `''` passes the SQL `IS NOT NULL` filter and reaches here, and
  // an empty string yields no silence duration any more than "last tuesday" does — so it is
  // unreadable rather than "never contacted". Two, not one.
  assert.equal(r.unreadable_timestamps, 2,
    'each unreadable timestamp is COUNTED, not dropped without trace');
  assert.deepEqual(state.claims.map((c) => c.subjectId), ['good']);
});

test('the silence threshold is a boundary, not an approximation', async () => {
  reset();
  const T = CM.FOLLOW_UP_SILENCE_DAYS;
  state.conversations = [
    { id: 'under', status: 'in_conversation', last_email_at: daysAgo(T - 1) },
    { id: 'exact', status: 'in_conversation', last_email_at: daysAgo(T) },
  ];

  const r = await CM.followUpsDue(ctx, base());

  assert.equal(r.due, 1);
  assert.deepEqual(state.claims.map((c) => c.subjectId), ['exact'],
    `exactly ${T} days of silence is due; ${T - 1} is not`);
});

// ── A REFUSED CLAIM IS THE GUARD WORKING ────────────────────────────────────

test('a refused claim is a SKIP, not a failure, and nothing is settled for it', async () => {
  reset();
  state.waiting = [{ id: 'held', buyer_name: 'B', status: 'new', created_at: daysAgo(4) }];
  state.claimAnswers.held = { claimed: false, reason: 'held_by_other_session' };

  const r = await CM.triageWaitingInquiries(ctx, base());

  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].reason, 'held_by_other_session');
  assert.equal(r.failed.length, 0, 'somebody else holding the work is the system working');
  assert.equal(r.triaged, 0);
  assert.equal(state.settles.length, 0, 'work that was not claimed must not be settled');
});

test('the per-shift ceiling bounds items TOUCHED, and the rest are left for the next shift', async () => {
  reset();
  state.waiting = Array.from({ length: 10 }, (_, i) => ({
    id: `i${i}`, buyer_name: 'B', status: 'new', created_at: daysAgo(10 - i),
  }));

  const r = await CM.triageWaitingInquiries(ctx, { ...base(), maxItems: 4 });

  assert.equal(r.waiting, 10, 'the full set is still reported');
  assert.equal(r.claimed, 4, 'only the ceiling is worked');
  assert.equal(state.claims.length, 4);
});

// ── ONE BROKEN STORE MUST NOT COST THE OTHER UNITS ──────────────────────────

test('a unit whose store is absent does not stop the shift filing the others', async () => {
  reset();
  state.throwFor.waiting = pgError('42P01');
  state.leads = [{ id: 'L1', company: 'Acme', classification: 'HOT', status: 'new',
    created_at: daysAgo(1) }];

  const r = await CM.runShift({ companyId: 'co-1', assessedBy: 'naren@abiozen.com', now: NOW,
    deps: { query: makeQuery() } });

  assert.equal(r.worked, true, 'the shift worked; one store was unreadable');
  assert.equal(r.inquiries.state, 'absent');
  assert.equal(r.prospects.state, 'counted');
  assert.equal(r.prospects.qualified, 1, 'the prospect was still qualified');
  assert.equal(r.ended.ok, true, 'and the session still closed');
});

test('a unit that THROWS is contained — the other units still file', async () => {
  reset();
  // A fault in the claim machinery itself, which escapes the unit's per-item try. Without the
  // shift's fault-isolation wrapper this takes down the whole shift, and the founder loses the
  // board assessment and the prospects because one inquiry's claim broke.
  state.waiting = [{ id: 'boom', buyer_name: 'B', status: 'new', created_at: daysAgo(3) }];
  state.claimThrowsFor.add('boom');
  state.leads = [{ id: 'L1', company: 'Acme', classification: 'HOT', status: 'new',
    created_at: daysAgo(1) }];
  state.conversations = [{ id: 'q1', status: 'quote_sent', last_email_at: daysAgo(14) }];

  const r = await CM.runShift({ companyId: 'co-1', assessedBy: 'naren@abiozen.com', now: NOW,
    deps: { query: makeQuery() } });

  assert.equal(r.worked, true, 'one broken unit is not a broken shift');
  assert.ok(r.inquiries.unit_fault, 'the faulting unit is marked as a fault, not as a count');
  assert.equal(r.inquiries.state, 'unreadable');
  assert.ok((r.unit_faults || []).some((u) => u.unit === 'inquiries'),
    'and the fault is listed so it reaches the log rather than being swallowed');
  assert.equal(r.prospects.qualified, 1, 'the prospect unit still ran');
  assert.equal(r.follow_ups.recorded, 1, 'and so did follow-ups');
  assert.equal(r.ended.ok, true, 'the session still closed, so held claims become unknown');
});

test('the shift still reports zero model calls and zero outbound with the new units', async () => {
  reset();
  state.waiting = [{ id: 'i1', buyer_name: 'B', status: 'new', created_at: daysAgo(2) }];
  state.leads = [{ id: 'L1', classification: 'HOT', status: 'new', created_at: daysAgo(1) }];
  state.conversations = [{ id: 'q1', status: 'quote_sent', last_email_at: daysAgo(14) }];

  const r = await CM.runShift({ companyId: 'co-1', assessedBy: 'naren@abiozen.com', now: NOW,
    deps: { query: makeQuery() } });

  assert.equal(r.ai_invocations, 0);
  assert.equal(r.outbound_actions, 0);
  assert.match(r.note, /no model call and no outbound action/i);
});

// ── A THIN QUEUE ASKS FOR WORK; AN UNMEASURABLE ONE DOES NOT ────────────────

const counted = (o) => Object.assign({ state: 'counted' }, o);

test('a queue below the floor requests governed discovery', async () => {
  reset();
  const report = {
    prospects: counted({ considered: 4, already_worked: 4 }),  // 0 actionable
    inquiries: counted({ waiting: 0 }),
    follow_ups: counted({ due: 0 }),
    demand_pipeline: counted({ drafts_held: 0 }),
  };

  const r = await CM.replenishPipeline(ctx, { ...base(), report });

  assert.equal(r.actionable, 0);
  assert.equal(r.requested, true, 'an empty queue must ask for more work rather than idle');
  assert.equal(state.claims[0].purpose, 'research');
  assert.equal(state.claims[0].window, 'day', 'one request per day, not one per shift');
  assert.match(state.settles[0].finding, /queue is thin/i);
});

test('a healthy queue does NOT request discovery — it does not spend for nothing', async () => {
  reset();
  const report = {
    prospects: counted({ considered: 10, already_worked: 2 }),  // 8 actionable
    inquiries: counted({ waiting: 1 }),
    follow_ups: counted({ due: 0 }),
    demand_pipeline: counted({ drafts_held: 0 }),
  };

  const r = await CM.replenishPipeline(ctx, { ...base(), report });

  assert.equal(r.actionable, 9);
  assert.equal(r.requested, false);
  assert.equal(state.claims.length, 0, 'nothing is claimed when there is work to do');
  assert.match(r.reason, /at or above the floor/i);
});

test('the floor is a boundary, not an approximation', async () => {
  reset();
  const atFloor = { prospects: counted({ considered: CM.PROSPECT_FLOOR, already_worked: 0 }),
    inquiries: counted({ waiting: 0 }), follow_ups: counted({ due: 0 }), demand_pipeline: counted({ drafts_held: 0 }) };
  const below = { prospects: counted({ considered: CM.PROSPECT_FLOOR - 1, already_worked: 0 }),
    inquiries: counted({ waiting: 0 }), follow_ups: counted({ due: 0 }), demand_pipeline: counted({ drafts_held: 0 }) };

  const a = await CM.replenishPipeline(ctx, { ...base(), report: atFloor });
  assert.equal(a.requested, false, `exactly ${CM.PROSPECT_FLOOR} is not below the floor`);

  reset();
  const b = await CM.replenishPipeline(ctx, { ...base(), report: below });
  assert.equal(b.requested, true, `${CM.PROSPECT_FLOOR - 1} is`);
});

test('an UNMEASURABLE queue refuses to request paid discovery — fail closed on spending', async () => {
  reset();
  const report = {
    prospects: { state: 'absent', considered: null },   // the leads table is gone
    inquiries: counted({ waiting: 0 }),
    follow_ups: counted({ due: 0 }),
    demand_pipeline: counted({ drafts_held: 0 }),
  };

  const r = await CM.replenishPipeline(ctx, { ...base(), report });

  assert.equal(r.state, 'unreadable');
  assert.equal(r.requested, false,
    'spending because a table could not be read is worse than idling for one shift');
  assert.match(r.reason, /unknown/i);
  assert.match(r.reason, /prospects:absent/);
  assert.equal(state.claims.length, 0);
});

test('a second thin shift the same day does not request a second run', async () => {
  reset();
  const report = { prospects: counted({ considered: 0, already_worked: 0 }),
    inquiries: counted({ waiting: 0 }), follow_ups: counted({ due: 0 }), demand_pipeline: counted({ drafts_held: 0 }) };
  // The day-window claim was settled by the earlier shift.
  state.claimAnswers['co-1'] = { claimed: false, reason: 'already_done' };

  const r = await CM.replenishPipeline(ctx, { ...base(), report });

  assert.equal(r.requested, false);
  assert.match(r.reason, /already requested today/i);
  assert.equal(state.settles.length, 0, 'and nothing is settled a second time');
});

test('the request is recorded with the numbers that justified it', async () => {
  reset();
  const report = { prospects: counted({ considered: 2, already_worked: 2 }),
    inquiries: counted({ waiting: 1 }), follow_ups: counted({ due: 0 }), demand_pipeline: counted({ drafts_held: 0 }) };

  await CM.replenishPipeline(ctx, { ...base(), report });

  const ev = state.settles[0].evidence;
  assert.equal(ev.actionable, 1);
  assert.equal(ev.floor, CM.PROSPECT_FLOOR);
  assert.deepEqual(ev.contributions, { prospects: 0, inquiries: 1, follow_ups: 0, demand_pipeline: 0 },
    'the per-source breakdown is kept, so a request can be audited rather than trusted');
  assert.equal(ev.requested_capability, 'clinical-demand-intelligence');
});

test('the shift runs replenish LAST, so it reads the units rather than re-counting', async () => {
  reset();
  state.leads = [{ id: 'L1', classification: 'HOT', status: 'new', created_at: daysAgo(1) }];

  const r = await CM.runShift({ companyId: 'co-1', assessedBy: 'naren@abiozen.com', now: NOW,
    deps: { query: makeQuery() } });

  assert.equal(r.replenish.state, 'counted');
  // 1 prospect qualified this shift (so 1 actionable), 0 waiting, 0 due → below the floor.
  assert.equal(r.replenish.actionable, 1);
  assert.equal(r.replenish.requested, true);
  // And it still spends nothing itself.
  assert.equal(r.ai_invocations, 0);
  assert.equal(r.outbound_actions, 0);
});

// ── A STOP THAT ARRIVES MID-SHIFT ───────────────────────────────────────────

test('a stop appearing mid-shift refuses the REMAINING units and says so', async () => {
  reset();
  state.waiting = [{ id: 'i1', buyer_name: 'B', status: 'new', created_at: daysAgo(3) }];
  state.leads = [{ id: 'L1', classification: 'HOT', status: 'new', created_at: daysAgo(1) }];
  state.conversations = [{ id: 'q1', status: 'quote_sent', last_email_at: daysAgo(14) }];

  // Null at the shift's opening check, then a stop. Five units over up to 125 items is a long time
  // to act on an answer read once at the start.
  let reads = 0;
  const AUT = require.cache[AUTONOMY].exports;
  const realCheck = AUT.checkStopped;
  AUT.checkStopped = async () => {
    reads += 1;
    return reads <= 2 ? null : { scope_type: 'agent', scope_key: CM.AGENT, reason: 'founder halt' };
  };
  const refusals = [];
  const realRecord = AUT.recordRefusal;
  AUT.recordRefusal = (r) => refusals.push(r);

  try {
    const r = await CM.runShift({ companyId: 'co-1', assessedBy: 'naren@abiozen.com', now: NOW,
      deps: { query: makeQuery() } });

    assert.equal(r.worked, true, 'the units that ran before the stop still filed');
    assert.ok(r.stopped_midshift, 'the shift records that it was stopped part-way');
    const skipped = ['qualify', 'deadlines', 'inquiries', 'prospects', 'follow_ups']
      .filter((k) => r[k] && r[k].state === 'skipped_stopped');
    assert.ok(skipped.length > 0, 'at least one later unit is marked skipped_stopped');
    // The damaging alternative is a later unit reporting counted:0 — "nothing waiting" — when the
    // truth is "it was never looked at".
    for (const k of skipped) {
      assert.notEqual(r[k].state, 'counted', `${k} must not report a count it never took`);
    }
    assert.ok(refusals.some((x) => /mid-shift/i.test(x.what || '')),
      'the mid-shift refusal is RECORDED, not merely returned');
  } finally {
    AUT.checkStopped = realCheck;
    AUT.recordRefusal = realRecord;
  }
});

// ── A ROW CEILING INTERPOLATED INTO SQL MUST BE A NUMBER ────────────────────

test('safeLimit coerces anything a caller could pass into a bounded integer', () => {
  assert.equal(CM.safeLimit(10), 10);
  // The real hazard: "25" + 1 is "251", not 26. A string ceiling that reached the template would
  // be concatenated into the SQL.
  assert.equal(CM.safeLimit('10'), 10, 'a numeric string becomes a number, not a concatenation');
  assert.equal(CM.safeLimit('1; DROP TABLE leads'), CM.DEFAULT_MAX_ITEMS,
    'a non-numeric string falls back rather than reaching the query');
  assert.equal(CM.safeLimit(null), CM.DEFAULT_MAX_ITEMS, 'Number(null) is 0 — it must not become a LIMIT 0');
  assert.equal(CM.safeLimit(undefined), CM.DEFAULT_MAX_ITEMS);
  assert.equal(CM.safeLimit(0), CM.DEFAULT_MAX_ITEMS, 'LIMIT 0 would silently return nothing');
  assert.equal(CM.safeLimit(-5), CM.DEFAULT_MAX_ITEMS);
  assert.equal(CM.safeLimit(NaN), CM.DEFAULT_MAX_ITEMS);
  assert.equal(CM.safeLimit(Infinity), CM.DEFAULT_MAX_ITEMS, 'Infinity is not a finite integer');
  assert.equal(CM.safeLimit(7.9), 7, 'floored, so the SQL never carries a decimal');
  assert.equal(CM.safeLimit(99999), 1000, 'and bounded, so one shift cannot ask for the whole table');
});

test('a string maxItems cannot reach the prospects query', async () => {
  reset();
  state.leads = [{ id: 'L1', classification: 'HOT', status: 'new', created_at: daysAgo(1) }];
  let seenSql = '';
  const query = async (sql) => {
    if (/FROM leads/i.test(String(sql))) seenSql = String(sql);
    return makeQuery()(sql);
  };

  await CM.qualifyNewProspects(ctx, { ...base(), maxItems: '5', deps: { query } });

  assert.match(seenSql, /LIMIT 6\b/, 'the string 5 became the integer 5, so the bound is 6');
  assert.doesNotMatch(seenSql, /LIMIT 51\b/, '"5" + 1 would have concatenated to 51');
});

test('a stop still refuses every commercial unit, not only the board units', async () => {
  reset();
  state.stop = { scope_type: 'agent', scope_key: CM.AGENT, reason: 'founder halt' };
  state.waiting = [{ id: 'i1', buyer_name: 'B', status: 'new', created_at: daysAgo(2) }];
  state.leads = [{ id: 'L1', classification: 'HOT', status: 'new', created_at: daysAgo(1) }];

  const r = await CM.runShift({ companyId: 'co-1', assessedBy: 'naren@abiozen.com', now: NOW,
    deps: { query: makeQuery() } });

  assert.equal(r.worked, false);
  assert.equal(r.refusal, 'stopped');
  assert.equal(state.claims.length, 0, 'a stopped shift claims no inquiry and no prospect');
  assert.equal(state.settles.length, 0);
});

// ── unit 7: the chain's last link ───────────────────────────────────────────
//
// The pipeline drafts a HELD email into research_outreach. If nothing surfaces it,
// the draft sits where only someone opening that one study's page would see it —
// which is the problem the pipeline exists to solve, moved one step later.

test('the held-draft count is bound to THIS company — it feeds a decision to spend money', async () => {
  // drafts_held decides whether to request another PAID discovery run. Counting another company's
  // pitches as work in hand would suppress a run this company needs, or justify one it does not.
  reset();
  state.pipelineCounts = { drafts_held: 7, organizations: 3, awaiting_pick: 12 };
  await CM.demandPipelineReport(ctx, { sessionId: 'S', now: NOW, deps: { query: makeQuery() } });

  assert.match(state.pipelineSql, /FROM research_outreach WHERE company_id = \$1/,
    'the draft count must carry a company predicate');
  assert.ok(Array.isArray(state.pipelineParams) && state.pipelineParams[0] === ctx.companyId,
    `the predicate must be bound to this company, got ${JSON.stringify(state.pipelineParams)}`);
  // And the two GLOBAL counts stay global on purpose: the directory and the public study registry
  // are shared, so there is no per-company number to report for them.
  assert.match(state.pipelineSql, /FROM research_organizations\)/,
    'the directory count is deliberately not company-scoped');
});

test('held drafts and unworked studies are reported, and the report is filed once a day', async () => {
  reset();
  state.pipelineCounts = { drafts_held: 7, organizations: 3, awaiting_pick: 12 };
  const out = await CM.demandPipelineReport(ctx, { sessionId: 'S', now: NOW, deps: { query: makeQuery() } });

  assert.equal(out.state, 'counted');
  assert.equal(out.drafts_held, 7);
  assert.equal(out.organizations, 3);
  assert.equal(out.awaiting_pick, 12);
  assert.equal(out.claimed, true);

  const claim = state.claims.find((c) => c.purpose === 'enrich' && c.subjectType === 'company');
  assert.ok(claim, 'the report is claimed so three shifts a day file one report');
  assert.equal(claim.window, 'day');

  const settle = state.settles.find((x) => x.purpose === 'enrich' && x.subjectType === 'company');
  assert.ok(settle, 'and settled with an account of what it found');
  assert.equal(settle.state, 'done');
  assert.match(settle.finding, /7 outreach draft\(s\) are prepared and HELD/);
  assert.match(settle.finding, /releasing a draft is a human act/);
  assert.equal(settle.evidence.produced_by, 'abiozen-demand-pipeline',
    'the evidence names which agent did the work, since this unit only counted it');
});

test('the second report of the day is refused, and that refusal is not an empty result', async () => {
  reset();
  state.pipelineCounts = { drafts_held: 4, organizations: 1, awaiting_pick: 2 };
  state.claimAnswers['company:co-1:enrich'] = { claimed: false, reason: 'already_done' };
  const out = await CM.demandPipelineReport(ctx, { sessionId: 'S', now: NOW, deps: { query: makeQuery() } });

  assert.equal(out.state, 'counted', 'the counts were still read');
  assert.equal(out.drafts_held, 4, 'and are still reported — a refused claim is not a zero');
  assert.equal(out.claimed, false);
  assert.match(out.reason, /already filed today/);
  assert.equal(state.settles.filter((x) => x.purpose === 'enrich').length, 0);
});

test('nothing to report files nothing — a daily non-event does not belong in the work log', async () => {
  reset();
  state.pipelineCounts = { drafts_held: 0, organizations: 0, awaiting_pick: 0 };
  state.pipelineSql = null;
  state.pipelineParams = null;
  const out = await CM.demandPipelineReport(ctx, { sessionId: 'S', now: NOW, deps: { query: makeQuery() } });
  assert.equal(out.state, 'counted');
  assert.equal(out.claimed, false);
  assert.match(out.reason, /produced nothing to report yet/);
  assert.equal(state.claims.filter((c) => c.purpose === 'enrich').length, 0,
    'no claim at all, so the day window is not consumed by a non-event');
});

test('a missing research-intelligence schema is absent, not zero drafts', async () => {
  reset();
  const err = new Error('relation "research_outreach" does not exist'); err.code = '42P01';
  state.throwFor.pipeline = err;
  const out = await CM.demandPipelineReport(ctx, { sessionId: 'S', now: NOW, deps: { query: makeQuery() } });
  assert.equal(out.state, 'absent');
  assert.equal(out.detail, 'the table does not exist in this database',
    'the state is a STRING plus a detail, like every sibling unit — not a nested object');
  assert.equal(out.drafts_held, null, 'null, not 0 — "no drafts" and "no table" are different answers');
  assert.equal(out.claimed, false);
});

test('an unreadable store is unreadable, and files no report on a number nobody measured', async () => {
  reset();
  const err = new Error('connection reset'); err.code = '08006';
  state.throwFor.pipeline = err;
  const out = await CM.demandPipelineReport(ctx, { sessionId: 'S', now: NOW, deps: { query: makeQuery() } });
  assert.equal(out.state, 'unreadable');
  assert.equal(out.awaiting_pick, null);
  assert.equal(state.settles.filter((x) => x.purpose === 'enrich').length, 0);
});

test('unit 7 does not collide with the two other company-subject claims', async () => {
  // deadlineWatch holds company/status_update and replenishPipeline holds
  // company/research. A third unit reusing either triple would silently refuse itself
  // every shift and look like "nothing to report".
  reset();
  state.pipelineCounts = { drafts_held: 1, organizations: 1, awaiting_pick: 1 };
  await CM.demandPipelineReport(ctx, { sessionId: 'S', now: NOW, deps: { query: makeQuery() } });
  const purposes = state.claims.filter((c) => c.subjectType === 'company').map((c) => c.purpose);
  assert.deepEqual(purposes, ['enrich']);
  assert.ok(!purposes.includes('status_update') && !purposes.includes('research'));
});

test('held drafts count as work in hand — it does not pay to discover what it already has', async () => {
  // THE DEFECT THIS PINS. The discovery pipeline writes held drafts into research_outreach, and
  // this unit decides whether to ask for MORE discovery. Counting only the sales tables meant
  // twenty-five prepared pitches could sit unworked while the floor of five looked unmet, and the
  // shift would request another paid run to find prospects it already had.
  reset();
  const report = {
    prospects: counted({ considered: 4, already_worked: 4 }),   // 0 actionable
    inquiries: counted({ waiting: 0 }),
    follow_ups: counted({ due: 0 }),
    demand_pipeline: counted({ drafts_held: 25 }),              // but 25 pitches are waiting
  };
  const r = await CM.replenishPipeline(ctx, { ...base(), report });
  assert.equal(r.actionable, 25);
  assert.equal(r.requested, false, 'it must not buy discovery while 25 drafts go unworked');
  assert.equal(r.contributions.demand_pipeline, 25);
});

test('an ABSENT research area is a known zero, not a reason to stop asking for work', async () => {
  // demandPipelineReport reports `absent` where research-intelligence was never migrated. Treating
  // that as unknown would make this refuse to request discovery for ever in exactly the
  // environments that have none of it.
  reset();
  const report = {
    prospects: counted({ considered: 0, already_worked: 0 }),
    inquiries: counted({ waiting: 0 }),
    follow_ups: counted({ due: 0 }),
    demand_pipeline: { state: 'absent', detail: 'never migrated here' },
  };
  const r = await CM.replenishPipeline(ctx, { ...base(), report });
  assert.equal(r.state, 'counted');
  assert.equal(r.requested, true, 'an empty queue in an environment without research-intel still asks');
  assert.equal(r.contributions.demand_pipeline, 0);
});

test('an UNREADABLE research area still blocks the request — unknown is not zero', async () => {
  reset();
  const report = {
    prospects: counted({ considered: 0, already_worked: 0 }),
    inquiries: counted({ waiting: 0 }),
    follow_ups: counted({ due: 0 }),
    demand_pipeline: { state: 'unreadable', detail: 'connection terminated' },
  };
  const r = await CM.replenishPipeline(ctx, { ...base(), report });
  assert.equal(r.state, 'unreadable');
  assert.equal(r.requested, false, 'it must not spend on a queue depth nobody could measure');
  assert.match(r.reason, /demand_pipeline:unreadable/);
});
