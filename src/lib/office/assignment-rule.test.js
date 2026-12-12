'use strict';
const test = require('node:test');
const assert = require('node:assert');

const RULE = require('./assignment-rule');
const { autoAssign } = require('./auto-assign');

// A Thursday, 15:00 UTC.
const NOW = new Date('2026-12-11T15:00:00Z');
const ctx = Object.freeze({ companyId: 'co-1' });

const member = (over = {}) => ({
  user_id: 'u-raj', display_name: 'Raj', eligible_categories: 'qualified_lead,customer_response',
  timezone: 'UTC', work_days: null, work_start_hour: null, work_end_hour: null,
  max_open_items: null, unavailable_until: null, unavailable_reason: null, active: true, ...over,
});
const item = (over = {}) => ({ id: 'it-1', category: 'qualified_lead', ...over });

// ── ELIGIBILITY IS NEVER IMPLIED ────────────────────────────────────────────

test('an empty directory assigns nobody and says the directory is empty', () => {
  const d = RULE.decideOwner({ item: item(), members: [], now: NOW });
  assert.strictEqual(d.assign, null);
  assert.strictEqual(d.reason, 'no_eligible_employee');
  assert.match(d.detail, /directory is empty/);
});

test('a member with NO eligible categories is eligible for nothing', () => {
  // The alternative — treating silence as "qualified for everything" — would hand a customer to
  // somebody nobody has said should have one.
  const d = RULE.decideOwner({ item: item(), members: [member({ eligible_categories: null })], now: NOW });
  assert.strictEqual(d.assign, null);
  assert.strictEqual(d.reason, 'no_eligible_employee');
  assert.match(d.considered[0].reasons.join(' '), /no eligible categories/);
});

test('a member eligible for another category is not eligible for this one', () => {
  const d = RULE.decideOwner({ item: item({ category: 'quotation' }), members: [member()], now: NOW });
  assert.strictEqual(d.assign, null);
  assert.match(d.considered[0].reasons.join(' '), /not eligible for quotation/);
});

test('an inactive member is never chosen', () => {
  const d = RULE.decideOwner({ item: item(), members: [member({ active: false })], now: NOW });
  assert.strictEqual(d.assign, null);
  assert.match(d.considered[0].reasons.join(' '), /inactive/);
});

test('an item with no category cannot be reasoned about', () => {
  const d = RULE.decideOwner({ item: { id: 'x' }, members: [member()], now: NOW });
  assert.strictEqual(d.assign, null);
  assert.strictEqual(d.reason, 'no_category');
});

// ── AVAILABILITY: UNKNOWN IS NOT AVAILABLE AND NOT UNAVAILABLE ──────────────

test('no recorded hours is unknown — not a reason to exclude, and the caveat is reported', () => {
  assert.strictEqual(RULE.withinWorkingHours(member(), NOW), null);
  const d = RULE.decideOwner({ item: item(), members: [member()], now: NOW });
  assert.strictEqual(d.assign, 'u-raj');
  assert.match(d.detail, /working hours are not recorded/);
});

test('recorded hours exclude somebody who is not there', () => {
  const night = member({ work_start_hour: 22, work_end_hour: 24 });
  assert.strictEqual(RULE.withinWorkingHours(night, NOW), false);
  const d = RULE.decideOwner({ item: item(), members: [night], now: NOW });
  assert.strictEqual(d.assign, null);
  assert.match(d.considered[0].reasons.join(' '), /outside recorded working hours/);
});

test('recorded hours include somebody who is', () => {
  const day = member({ work_start_hour: 9, work_end_hour: 17 });
  assert.strictEqual(RULE.withinWorkingHours(day, NOW), true);
  assert.strictEqual(RULE.decideOwner({ item: item(), members: [day], now: NOW }).assign, 'u-raj');
});

test('the timezone is applied, so the same instant is inside one person\'s day and outside another\'s', () => {
  // 15:00 UTC is 09:00 in Chicago and 20:30 in Kolkata. A member whose day is 9–17 LOCAL is
  // therefore working in Chicago and finished in Kolkata, from one instant.
  const chicago = member({ user_id: 'u-chi', timezone: 'America/Chicago', work_start_hour: 9, work_end_hour: 17 });
  const kolkata = member({ user_id: 'u-kol', timezone: 'Asia/Kolkata', work_start_hour: 9, work_end_hour: 17 });
  assert.strictEqual(RULE.withinWorkingHours(chicago, NOW), true);
  assert.strictEqual(RULE.withinWorkingHours(kolkata, NOW), false);
});

test('work days exclude a weekend even inside working hours', () => {
  const weekdays = member({ work_days: 'mon,tue,wed,thu,fri', work_start_hour: 9, work_end_hour: 17 });
  assert.strictEqual(RULE.withinWorkingHours(weekdays, NOW), true, 'the fixture instant is a Thursday');
  const saturday = new Date('2026-12-12T15:00:00Z');
  assert.strictEqual(RULE.withinWorkingHours(weekdays, saturday), false);
});

test('an unrecognised timezone is unknown, not available', () => {
  // A directory typo must not route a customer to somebody whose local time cannot be established.
  assert.strictEqual(RULE.withinWorkingHours(
    member({ timezone: 'Mars/Olympus', work_start_hour: 9, work_end_hour: 17 }), NOW), null);
});

test('a member on leave is excluded until their leave ends', () => {
  const away = member({ unavailable_until: '2026-12-20T00:00:00Z', unavailable_reason: 'annual leave' });
  const d = RULE.decideOwner({ item: item(), members: [away], now: NOW });
  assert.strictEqual(d.assign, null);
  assert.match(d.considered[0].reasons.join(' '), /unavailable until .*annual leave/);

  const back = member({ unavailable_until: '2026-12-01T00:00:00Z' });
  assert.strictEqual(RULE.decideOwner({ item: item(), members: [back], now: NOW }).assign, 'u-raj');
});

// ── WORKLOAD ────────────────────────────────────────────────────────────────

test('the least loaded eligible member wins', () => {
  const a = member({ user_id: 'u-a' });
  const b = member({ user_id: 'u-b' });
  const d = RULE.decideOwner({ item: item(), members: [a, b],
    workload: new Map([['u-a', 5], ['u-b', 1]]), now: NOW });
  assert.strictEqual(d.assign, 'u-b');
  assert.strictEqual(d.reason, 'lowest_workload');
});

test('a member at their cap is excluded; with no cap, load does not exclude', () => {
  const capped = member({ user_id: 'u-cap', max_open_items: 2 });
  const d = RULE.decideOwner({ item: item(), members: [capped],
    workload: new Map([['u-cap', 2]]), now: NOW });
  assert.strictEqual(d.assign, null);
  assert.match(d.considered[0].reasons.join(' '), /at capacity \(2\/2\)/);

  const uncapped = member({ user_id: 'u-cap' });
  const d2 = RULE.decideOwner({ item: item(), members: [uncapped],
    workload: new Map([['u-cap', 99]]), now: NOW });
  assert.strictEqual(d2.assign, 'u-cap');
  assert.match(d2.detail, /no capacity cap is recorded/);
});

test('the tie-break is deterministic, so the same inputs always give the same owner', () => {
  // Without this, two shifts a minute apart could route the same work to different people for no
  // reason anybody could reconstruct afterwards.
  const members = [member({ user_id: 'u-z' }), member({ user_id: 'u-a' })];
  const first = RULE.decideOwner({ item: item(), members, now: NOW }).assign;
  const second = RULE.decideOwner({ item: item(), members: [...members].reverse(), now: NOW }).assign;
  assert.strictEqual(first, 'u-a');
  assert.strictEqual(second, 'u-a');
});

// ── THE ORCHESTRATION ───────────────────────────────────────────────────────

function fakeScope({ members = [], workload = new Map(), assignThrows = null, openThrows = null } = {}) {
  const calls = { assigned: [], exceptions: [] };
  // ESCALATION IS A CALLBACK THE CALLER OWNS, not something auto-assign does itself:
  // office_exceptions.run_id is NOT NULL, and this module has no run and must not invent one.
  // The first version called scope.openException with no runId and every escalation would have
  // failed in production on that constraint — invisible to a stub, caught by a real Postgres.
  const escalate = async (e) => {
    if (openThrows) throw openThrows;
    calls.exceptions.push(e); return { id: e.id };
  };
  return { calls, escalate, scope: {
    listWorkforce: async () => members,
    workloadByUser: async () => workload,
    assignWorklistItem: async (_ctx, a) => {
      if (assignThrows) throw assignThrows;
      calls.assigned.push(a); return { id: a.itemKey };
    },
  } };
}

test('with NO escalate callback a gap is reported and NOT written to the exception queue', async () => {
  // Silently dropping the escalation would make an unstaffed category look like a quiet day.
  const f = fakeScope({ members: [] });
  const r = await autoAssign(ctx, { worklist: { items: [item()] }, actor: 'ai-coo', now: NOW,
    deps: { scope: f.scope } });
  assert.strictEqual(r.exceptions[0].state, 'not_escalated');
  assert.match(r.exceptions[0].error, /needs a run to be attributed to/);
  assert.strictEqual(r.unassignable.length, 1, 'the gap is still reported');
});

test('unowned items are assigned and already-owned ones are left alone', async () => {
  const f = fakeScope({ members: [member({ user_id: 'u-a' })] });
  const worklist = { items: [
    item({ id: 'it-1' }),
    item({ id: 'it-2', assigned_to: 'u-someone' }),
  ] };
  const r = await autoAssign(ctx, { worklist, actor: 'ai-coo', now: NOW, deps: { scope: f.scope } });
  assert.strictEqual(r.assigned.length, 1);
  assert.strictEqual(r.assigned[0].id, 'it-1');
  assert.strictEqual(r.skipped, 1, 'an item somebody already owns is not re-routed');
  assert.strictEqual(f.calls.assigned[0].assignedBy, 'ai-coo');
  assert.match(f.calls.assigned[0].note, /^automatic:/);
});

test('an item whose owner could not be READ is skipped, not reassigned', async () => {
  // owner_unknown means the assignment table was unreadable. Treating unknown as unassigned would
  // hand somebody else's customer to a second person.
  const f = fakeScope({ members: [member({ user_id: 'u-a' })] });
  const worklist = { items: [item({ id: 'it-1', missing: ['owner_unknown'] })] };
  const r = await autoAssign(ctx, { worklist, actor: 'ai-coo', now: NOW, deps: { scope: f.scope } });
  assert.strictEqual(r.assigned.length, 0);
  assert.strictEqual(r.skipped, 1);
});

test('work is spread as it is assigned, not all given to the same person', async () => {
  // The workload has to be updated AS the pass runs: reading the same stale count four times gives
  // the same lowest-loaded member every item.
  const f = fakeScope({ members: [member({ user_id: 'u-a' }), member({ user_id: 'u-b' })] });
  const worklist = { items: [item({ id: 'i1' }), item({ id: 'i2' }), item({ id: 'i3' }), item({ id: 'i4' })] };
  const r = await autoAssign(ctx, { worklist, actor: 'ai-coo', now: NOW, deps: { scope: f.scope } });
  assert.strictEqual(r.assigned.length, 4);
  const perOwner = {};
  for (const a of r.assigned) perOwner[a.owner] = (perOwner[a.owner] || 0) + 1;
  assert.deepStrictEqual(perOwner, { 'u-a': 2, 'u-b': 2 });
});

test('no eligible employee opens ONE exception for the category and assigns nothing', async () => {
  const f = fakeScope({ members: [] });
  const worklist = { items: [item({ id: 'i1' }), item({ id: 'i2' }), item({ id: 'i3' })] };
  const r = await autoAssign(ctx, { worklist, actor: 'ai-coo', now: NOW,
    escalate: f.escalate, deps: { scope: f.scope } });
  assert.strictEqual(r.assigned.length, 0);
  assert.strictEqual(r.unassignable.length, 3);
  assert.strictEqual(f.calls.exceptions.length, 1, 'one exception, not one per item');
  assert.match(f.calls.exceptions[0].reason, /3 qualified_lead item\(s\) have no eligible employee/);
  assert.match(f.calls.exceptions[0].reason, /directory is empty/);
  assert.match(f.calls.exceptions[0].id, /^ex-unassigned-co-1-qualified_lead-2026-12-11$/);
});

test('a duplicate exception for the same day is the steady state, not a failure', async () => {
  const dup = Object.assign(new Error('duplicate key'), { code: '23505' });
  const f = fakeScope({ members: [], openThrows: dup });
  const r = await autoAssign(ctx, { worklist: { items: [item()] }, actor: 'ai-coo', now: NOW,
    escalate: f.escalate, deps: { scope: f.scope } });
  assert.deepStrictEqual(r.exceptions, [{ category: 'qualified_lead', count: 1, state: 'already_open' }]);
});

test('an exception that could not be opened is never reported as opened', async () => {
  const f = fakeScope({ members: [], openThrows: Object.assign(new Error('nope'), { code: '42P01' }) });
  const r = await autoAssign(ctx, { worklist: { items: [item()] }, actor: 'ai-coo', now: NOW,
    escalate: f.escalate, deps: { scope: f.scope } });
  assert.strictEqual(r.exceptions[0].state, 'failed');
  assert.match(r.exceptions[0].error, /nope/);
});

test('an UNREADABLE directory assigns nothing and raises no staffing exception', async () => {
  // A database problem must not be reported as a staffing gap: it would send somebody to hire
  // people in response to a dropped table.
  const scope = {
    listWorkforce: async () => { throw new Error('relation does not exist'); },
    workloadByUser: async () => new Map(),
    assignWorklistItem: async () => { throw new Error('must not be called'); },
  };
  const r = await autoAssign(ctx, { worklist: { items: [item()] }, actor: 'ai-coo', now: NOW,
    escalate: async () => { throw new Error('must not be called'); }, deps: { scope } });
  assert.strictEqual(r.state, 'unreadable');
  assert.strictEqual(r.assigned.length, 0);
  assert.deepStrictEqual(r.exceptions, []);
});

test('a failed write is reported per item and does not stop the pass', async () => {
  const f = fakeScope({ members: [member({ user_id: 'u-a' })], assignThrows: new Error('write denied') });
  const r = await autoAssign(ctx, { worklist: { items: [item({ id: 'i1' }), item({ id: 'i2' })] },
    actor: 'ai-coo', now: NOW, deps: { scope: f.scope } });
  assert.strictEqual(r.assigned.length, 0);
  assert.strictEqual(r.unassignable.length, 2, 'both items were attempted');
  assert.strictEqual(r.unassignable[0].reason, 'write_failed');
});

test('the pass is bounded, so one shift cannot reshuffle an entire book', async () => {
  const f = fakeScope({ members: [member({ user_id: 'u-a' })] });
  const items = Array.from({ length: 10 }, (_, i) => item({ id: `i${i}` }));
  const r = await autoAssign(ctx, { worklist: { items }, actor: 'ai-coo', now: NOW,
    maxAssignments: 3, deps: { scope: f.scope } });
  assert.strictEqual(r.assigned.length, 3);
});

test('an actor is required — an assignment with no author is not a record', async () => {
  const f = fakeScope({ members: [member()] });
  const r = await autoAssign(ctx, { worklist: { items: [item()] }, now: NOW, deps: { scope: f.scope } });
  assert.strictEqual(r.state, 'refused');
  assert.strictEqual(f.calls.assigned.length, 0);
});
