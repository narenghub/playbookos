// ── THE EMPLOYEE'S SHIFT: WHAT IT MUST REFUSE, AND WHAT IT MUST NOT CLAIM ───
//
//   node --test src/lib/office/commercial-manager.test.js
//
// commercial-manager.js runs unattended on a schedule. The properties worth testing are therefore
// not "it works" but the four ways an unattended worker goes wrong:
//
//   it runs while stopped        — the kill switch is read wrongly, or its answer is a truthy object
//                                  read as a boolean, and the employee works through a halt
//   it duplicates another worker — a refused claim is treated as a failure to retry, or a restart
//                                  invents a new identity and so collides with its own prior self
//   it reports a crash as clean  — an interrupted shift settles or abandons claims silently
//   it exceeds its bounds        — one shift works the whole board
//
// Each has a test below, and each test is driven through the real control flow with fakes at the
// edges. The structural claim — that no transport or model client is REACHABLE from this module —
// is not asserted here: it is a property of the require graph, and
// scripts/check-commercial-manager-isolation.js walks it. A test in this file could only assert the
// absence of a call, and absence of a call is not absence of a capability.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

// ── FAKES, INSTALLED BEFORE THE MODULE LOADS ────────────────────────────────
//
// commercial-manager calls autonomy.registerScopes at load, so autonomy must already be the fake
// when it is required. registry and tracker are destructured-free (`registry.claimWork`), but they
// are captured as module objects at load, so they are replaced in the cache for the same reason.

const AUTONOMY = require.resolve('../autonomy');
const REGISTRY = require.resolve('./agent-registry');
const TRACKER = require.resolve('./opportunity-tracker');

const state = {
  stop: null,
  refusals: [],
  scopes: [],
  claims: [],          // every claimWork call
  claimAnswers: {},    // subjectId -> {claimed, reason}
  settles: [],         // every settleWork call
  sessions: [],        // every registerSession call
  ends: [],            // every endSession call
  board: [],
  assessCalls: [],
  assessThrowsFor: new Set(),
  listThrows: null,
};

function install(mod, exports) {
  require.cache[mod] = { id: mod, filename: mod, loaded: true, exports };
}

install(AUTONOMY, {
  registerScopes: (s) => state.scopes.push(s),
  // Returns the STOP OBJECT or null — never a boolean. This is the contract, and a fake that
  // returned {stopped:true} would let the module's `if (stop)` pass for the wrong reason.
  checkStopped: async () => state.stop,
  recordRefusal: (r) => state.refusals.push(r),
});

install(REGISTRY, {
  registerSession: async (ctx, args) => { state.sessions.push({ ctx, args }); return { ok: true }; },
  claimWork: async (ctx, args) => {
    state.claims.push(args);
    return state.claimAnswers[args.subjectId] || { claimed: true };
  },
  settleWork: async (ctx, args) => { state.settles.push(args); return { settled: true }; },
  endSession: async (ctx, args) => { state.ends.push(args); return { ok: true, unknown: 0 }; },
});

install(TRACKER, {
  listOpportunities: async (q, companyId, f) => {
    if (state.listThrows) throw new Error(state.listThrows);
    if (f && f.biddableOnly) return state.board.filter((r) => r.is_biddable);
    return state.board;
  },
  assessAll: async (q, args) => {
    state.assessCalls.push(args);
    const id = (args.opportunityIds || [])[0];
    if (state.assessThrowsFor.has(id)) throw new Error(`assessment exploded for ${id}`);
    return { assessments: [{ qualification: 'qualified' }] };
  },
});

const CM = require('./commercial-manager');

function reset() {
  state.stop = null;
  state.refusals = [];
  state.claims = [];
  state.claimAnswers = {};
  state.settles = [];
  state.sessions = [];
  state.ends = [];
  state.board = [];
  state.assessCalls = [];
  state.assessThrowsFor = new Set();
  state.listThrows = null;
}

const deps = { query: async () => ({ rows: [] }) };
const BASE = { companyId: 'co-1', assessedBy: 'naren@abiozen.com', deps };
const DAY = Date.parse('2026-12-09T12:00:00Z');

const opp = (id, extra = {}) => ({ id, title: `Opp ${id}`, is_biddable: true, ...extra });

// ── IT MUST NOT RUN WHILE STOPPED ───────────────────────────────────────────

test('a stop refuses the shift, records a refusal, and claims nothing', async () => {
  reset();
  state.stop = { scope_type: 'agent', scope_key: CM.AGENT, reason: 'founder halt' };
  state.board = [opp('o1')];

  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.equal(r.worked, false);
  assert.equal(r.refusal, 'stopped');
  assert.equal(state.claims.length, 0, 'a stopped shift must not claim work');
  assert.equal(state.assessCalls.length, 0, 'a stopped shift must not assess');
  assert.equal(state.sessions.length, 0, 'a stopped shift must not open a session');
  assert.equal(state.refusals.length, 1, 'the refusal must be recorded, not merely returned');
});

test('an UNREADABLE kill state refuses — fail closed', async () => {
  reset();
  // checkStopped manufactures a synthetic global stop with unknown:true when the stop table cannot
  // be read. "I do not know whether I am stopped" must not mean "proceed".
  state.stop = { unknown: true, reason: 'stop table unreadable' };
  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.equal(r.worked, false);
  assert.equal(r.refusal, 'stopped');
  assert.equal(r.stop_unknown, true);
  assert.match(state.refusals[0].detail, /unreadable/i);
});

test('the stop object is read as an object, not coerced to a boolean field', async () => {
  reset();
  // A stop with no `stopped` property at all. A caller written as `if (stop && stop.stopped)` reads
  // this as "not stopped" and works straight through a halt — the exact defect this guards.
  state.stop = { scope_type: 'workflow', scope_key: CM.WORKFLOW };
  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.equal(r.refusal, 'stopped', 'a stop object without a .stopped field must still stop the shift');
});

// ── IT MUST NOT DUPLICATE WORK ──────────────────────────────────────────────

test('the session id is stable across restarts on the same day', () => {
  const a = CM.sessionIdFor('co-1', DAY);
  const b = CM.sessionIdFor('co-1', DAY + 3 * 3600 * 1000);
  assert.equal(a, b, 'a restarted employee must re-register the same identity, not appear as a second worker');
  assert.notEqual(a, CM.sessionIdFor('co-1', DAY + 86400000), 'a new day is a new shift');
  assert.notEqual(a, CM.sessionIdFor('co-2', DAY), 'two companies are two employees');
});

test('a refused claim is a skip, not a failure, and the item is not touched', async () => {
  reset();
  state.board = [opp('o1'), opp('o2')];
  state.claimAnswers.o1 = { claimed: false, reason: 'held_by_another_session' };

  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.equal(r.worked, true);
  assert.deepEqual(r.qualify.skipped, [{ id: 'o1', reason: 'held_by_another_session' }]);
  assert.deepEqual(r.qualify.failed, [], 'somebody else holding the work is not a failure');
  const assessed = state.assessCalls.map((c) => c.opportunityIds[0]);
  assert.deepEqual(assessed, ['o2'], 'the unclaimed item must not be assessed');
});

test('every item is claimed before it is assessed', async () => {
  reset();
  state.board = [opp('o1')];
  await CM.runShift({ ...BASE, now: DAY });
  // Counts the OPPORTUNITY claims rather than every claim the shift makes. The exact total was 2,
  // then 3 when the shift gained a replenishment request — a global count encodes how many units
  // exist, which is not what this test is about and breaks whenever one is added. What must hold is
  // that each opportunity on the board is claimed exactly once before it is assessed.
  const oppClaims = state.claims.filter((x) => x.subjectType === 'opportunity');
  assert.equal(oppClaims.length, 1, 'exactly one claim for the one opportunity on the board');
  const c = state.claims.find((x) => x.subjectId === 'o1');
  assert.equal(c.subjectType, 'opportunity');
  assert.equal(c.purpose, 'classification');
  assert.equal(c.window, 'once', 'an opportunity is assessed once ever, not once per shift');
  assert.equal(c.agent, CM.AGENT);
});

test('the daily report is claimed in a DAY window, so it is filed again tomorrow', async () => {
  reset();
  state.board = [];
  await CM.runShift({ ...BASE, now: DAY });
  const c = state.claims.find((x) => x.purpose === 'status_update');
  assert.ok(c, 'the deadline report was never claimed');
  assert.equal(c.window, 'day');
  assert.equal(c.subjectType, 'company');
});

// ── IT MUST NOT REPORT A CRASH AS CLEAN ─────────────────────────────────────

test('an assessment that throws leaves the claim HELD — never settled as done', async () => {
  reset();
  state.board = [opp('o1')];
  state.assessThrowsFor.add('o1');

  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.equal(r.qualify.failed.length, 1);
  assert.match(r.qualify.failed[0].error, /exploded/);
  const settledForO1 = state.settles.filter((s) => s.subjectId === 'o1');
  assert.deepEqual(settledForO1, [],
    'a claim whose work threw must not be settled: whether a row was written is unknown, and '
    + 'endSession marking it unknown is the honest outcome');
});

test('the session is ended even when the shift faults', async () => {
  reset();
  state.listThrows = 'board unreadable';
  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.equal(state.ends.length, 1, 'endSession must run in a finally — held claims become unknown there');
  assert.equal(state.ends[0].sessionId, CM.sessionIdFor('co-1', DAY));
});

test('a settled claim always carries a finding', async () => {
  reset();
  state.board = [opp('o1')];
  await CM.runShift({ ...BASE, now: DAY });
  for (const s of state.settles) {
    assert.equal(s.state, 'done');
    assert.ok(s.finding && String(s.finding).trim().length >= 5,
      `a settled claim with no account of what happened answers nothing later: ${JSON.stringify(s)}`);
  }
});

// ── IT MUST STAY INSIDE ITS BOUNDS ──────────────────────────────────────────

test('one shift works at most maxItems opportunities', async () => {
  reset();
  state.board = Array.from({ length: 40 }, (_, i) => opp(`o${i}`));
  const r = await CM.runShift({ ...BASE, now: DAY, maxItems: 5 });
  assert.equal(state.assessCalls.length, 5, 'the ceiling is on items touched');
  assert.equal(r.qualify.considered, 40, 'the full backlog is still reported, so the ceiling is visible');
  assert.equal(r.qualify.assessed, 5);
});

test('already-assessed opportunities are not reassessed', async () => {
  reset();
  state.board = [opp('o1', { qualification: 'qualified' }), opp('o2', { assessed_at: '2026-12-01' }), opp('o3')];
  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.equal(r.qualify.considered, 1);
  assert.deepEqual(state.assessCalls.map((c) => c.opportunityIds[0]), ['o3']);
});

// ── WHAT IT TELLS THE ASSESSOR, AND WHAT IT TELLS THE READER ───────────────

test('evidenceBasis is always real_registry, and the author is always named', async () => {
  reset();
  state.board = [opp('o1')];
  await CM.runShift({ ...BASE, now: DAY });
  const call = state.assessCalls[0];
  assert.equal(call.evidenceBasis, 'real_registry',
    "the employee works the real board; 'fixture' here would record fabricated evidence against it");
  assert.equal(call.assessedBy, 'naren@abiozen.com');
  assert.deepEqual(call.opportunityIds, ['o1'], 'assessAll must be narrowed, never run across the whole board');
});

test('a shift with no assessing actor is refused before anything is claimed', async () => {
  reset();
  state.board = [opp('o1')];
  const r = await CM.runShift({ companyId: 'co-1', deps, now: DAY });
  assert.equal(r.worked, false);
  assert.equal(r.refusal, 'no_assessing_actor');
  assert.equal(state.claims.length, 0);
});

test('missing company, context or query are refusals rather than throws', async () => {
  reset();
  assert.equal((await CM.runShift({ assessedBy: 'x', deps })).refusal, 'no_company_id');
  assert.equal((await CM.runShift({ companyId: 'c', assessedBy: 'x' })).refusal, 'no_query');
});

test('the report states zero model calls and zero outbound actions', async () => {
  reset();
  state.board = [opp('o1')];
  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.equal(r.ai_invocations, 0);
  assert.equal(r.outbound_actions, 0);
  assert.match(r.note, /terminates at a held approval/i);
});

test('the deadline report sorts by urgency and reports days left', async () => {
  reset();
  const soon = new Date(DAY + 3 * 86400000).toISOString();
  const later = new Date(DAY + 20 * 86400000).toISOString();
  state.board = [opp('far', { response_deadline: later }), opp('near', { response_deadline: soon })];
  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.deepEqual(r.deadlines.urgent.map((u) => u.id), ['near', 'far']);
  assert.equal(r.deadlines.urgent[0].days_left, 3);
});

test('summariseAssessment does not invent a verdict the assessor did not give', () => {
  assert.match(CM.summariseAssessment({ assessments: [{ qualification: 'qualified' }] }, { id: 'o1' }), /qualified/);
  assert.match(CM.summariseAssessment(null, { id: 'o1' }), /not reported by the assessor/);
  assert.match(CM.summariseAssessment({}, { id: 'o1' }), /not reported by the assessor/);
});

test('the agent declares its kill-switch scopes at load', () => {
  assert.ok(state.scopes.length >= 1, 'registerScopes was never called — an operator could not halt this by name');
  const flat = JSON.stringify(state.scopes);
  assert.ok(flat.includes(CM.AGENT), `the agent scope key is not registered: ${flat}`);
  assert.ok(flat.includes(CM.WORKFLOW), `the workflow scope key is not registered: ${flat}`);
});

// ── THE FAKES MUST BE CAPABLE OF OBSERVING A REAL CALL ──────────────────────
//
// Six assertions above are of the form "length === 0". Those pass trivially if the fakes are never
// reached, so this proves the happy path drives every recorder. Without it, the refusal tests are
// vacuous.
test('the fakes observe the full happy path', async () => {
  reset();
  state.board = [opp('o1', { response_deadline: new Date(DAY + 5 * 86400000).toISOString() })];
  const r = await CM.runShift({ ...BASE, now: DAY });
  assert.equal(r.worked, true, `the shift did not work: ${JSON.stringify(r)}`);
  assert.equal(state.sessions.length, 1, 'registerSession was never observed');
  assert.ok(state.claims.length >= 2, 'claimWork was never observed');
  assert.equal(state.assessCalls.length, 1, 'assessAll was never observed');
  assert.ok(state.settles.length >= 2, 'settleWork was never observed');
  assert.equal(state.ends.length, 1, 'endSession was never observed');
  assert.equal(state.refusals.length, 0, 'the happy path recorded a refusal');
});
