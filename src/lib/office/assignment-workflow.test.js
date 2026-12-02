// node --test src/lib/office/assignment-workflow.test.js
//
// The assertions that matter are the ones about SILENCE, because silence is what this module
// exists to make visible, and silence is exactly what a status column cannot express.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const W = require('./assignment-workflow');

const NOW = new Date('2026-12-02T18:00:00Z');
const hoursAgo = (h) => new Date(NOW.getTime() - h * 3_600_000);
const dayOffset = (n) => {
  const d = new Date(NOW.getTime() + n * 86_400_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};

const row = (over = {}) => ({
  id: 'asg-1',
  opportunity_id: 'opp-1',
  responsibility: 'confirm_deadline',
  assigned_to: 'alice',
  assigned_by: 'naren',
  assigned_at: hoursAgo(1),
  due_on: dayOffset(10),
  status: 'open',
  acknowledged_at: null,
  acknowledged_by: null,
  escalated_at: null,
  escalated_to: null,
  escalation_reason: null,
  resolution: null,
  ...over,
});

// ── DUE DATES ARE DATES ─────────────────────────────────────────────────────

test('a date due today is 0 days away, not overdue', () => {
  // Comparing a DATE column as an instant makes everything due today read as overdue from 00:00
  // UTC, which in Chicago is the previous evening. This repository has paid for that once already.
  assert.strictEqual(W.daysUntilDue(dayOffset(0), NOW), 0);
  assert.strictEqual(W.daysUntilDue(dayOffset(1), NOW), 1);
  assert.strictEqual(W.daysUntilDue(dayOffset(-1), NOW), -1);
});

test('a Date and an ISO string give the same answer', () => {
  // Postgres returns a Date; JSON returns a string. A module that handles one silently mis-sorts
  // the other.
  assert.strictEqual(W.daysUntilDue(new Date('2026-12-05T00:00:00Z'), NOW),
    W.daysUntilDue('2026-12-05', NOW));
});

test('an unparseable or missing due date is null, never 0', () => {
  // 0 would read as "due today" and sort to the top of the board.
  assert.strictEqual(W.daysUntilDue(null, NOW), null);
  assert.strictEqual(W.daysUntilDue('not a date', NOW), null);
});

// ── ACKNOWLEDGMENT IS THE ASSIGNEE'S, AND NOBODY ELSE'S ─────────────────────

test('only the assignee may acknowledge', () => {
  assert.strictEqual(W.canAcknowledge(row(), 'alice').ok, true);
  const no = W.canAcknowledge(row(), 'naren');
  assert.strictEqual(no.ok, false);
  // Including the assigner. The record's whole value is that a NAMED PERSON said they have it;
  // one entered on their behalf answers a different question from the one escalation asks.
  assert.match(no.because, /only alice can acknowledge/);
});

test('acknowledgment happens once', () => {
  const r = W.canAcknowledge(row({ acknowledged_at: hoursAgo(1), acknowledged_by: 'alice' }), 'alice');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.already, true);
});

test('a closed assignment cannot be acknowledged', () => {
  for (const s of ['done', 'cancelled']) {
    assert.strictEqual(W.canAcknowledge(row({ status: s }), 'alice').ok, false, s);
  }
});

// ── SILENCE IS THE SIGNAL ───────────────────────────────────────────────────

test('an unacknowledged assignment escalates once the grace window passes', () => {
  assert.strictEqual(W.escalationDue(row({ assigned_at: hoursAgo(2) }), { now: NOW }), null);
  const e = W.escalationDue(row({ assigned_at: hoursAgo(30) }), { now: NOW });
  assert.strictEqual(e.cause, 'silent');
  assert.strictEqual(e.to, 'naren', 'an escalation goes to the person who assigned it');
  assert.match(e.reason, /has not confirmed receipt/);
});

test('acknowledging stops the silence clock', () => {
  const ack = row({ assigned_at: hoursAgo(72), acknowledged_at: hoursAgo(70), acknowledged_by: 'alice' });
  assert.strictEqual(W.escalationDue(ack, { now: NOW }), null);
});

test('a near deadline escalates an unacknowledged item regardless of the grace window', () => {
  // Assigned one hour ago, so the silence rule would not fire — but it is due in a day and nobody
  // has said they have it, which is the case the grace window is too slow for.
  const e = W.escalationDue(row({ assigned_at: hoursAgo(1), due_on: dayOffset(1) }), { now: NOW });
  assert.strictEqual(e.cause, 'due_unack');
});

test('overdue outranks every other cause', () => {
  // The message must name the WORST thing, not the first thing noticed.
  const e = W.escalationDue(row({ assigned_at: hoursAgo(200), due_on: dayOffset(-3) }), { now: NOW });
  assert.strictEqual(e.cause, 'overdue');
  assert.match(e.reason, /Overdue by 3 day/);
});

test('an acknowledged assignment still escalates when it goes overdue', () => {
  // Acknowledgment is not progress. Somebody said they had it and then the date passed.
  const e = W.escalationDue(row({
    due_on: dayOffset(-1), acknowledged_at: hoursAgo(50), acknowledged_by: 'alice',
  }), { now: NOW });
  assert.strictEqual(e.cause, 'overdue');
});

test('a closed assignment never escalates', () => {
  for (const s of ['done', 'cancelled']) {
    assert.strictEqual(
      W.escalationDue(row({ status: s, due_on: dayOffset(-5) }), { now: NOW }), null, s);
  }
});

// ── ESCALATION IS AN EVENT, SO IT DOES NOT REPEAT ───────────────────────────

test('an already-escalated assignment does not re-escalate for the same cause', () => {
  // Raising the same alarm twice turns the signal into noise, which is how an escalation column
  // becomes one people filter out.
  const escalated = row({
    assigned_at: hoursAgo(40), escalated_at: hoursAgo(2), escalated_to: 'naren',
    escalation_reason: 'Unacknowledged for 38h since assignment. alice has not confirmed receipt.',
  });
  assert.strictEqual(W.escalationDue(escalated, { now: NOW }), null);
});

test('but it DOES re-escalate when the cause gets worse', () => {
  // Escalated for silence, and has now gone overdue. That is new information and must reach a
  // person, even though the row already carries an escalation.
  const escalated = row({
    assigned_at: hoursAgo(80), due_on: dayOffset(-2),
    escalated_at: hoursAgo(20), escalated_to: 'naren',
    escalation_reason: 'Unacknowledged for 60h since assignment. alice has not confirmed receipt.',
  });
  const e = W.escalationDue(escalated, { now: NOW });
  assert.ok(e, 'a worse cause was swallowed by the already-escalated check');
  assert.strictEqual(e.cause, 'overdue');
});

test('an overdue escalation does not repeat itself', () => {
  const escalated = row({
    due_on: dayOffset(-4),
    escalated_at: hoursAgo(5), escalated_to: 'naren',
    escalation_reason: 'Overdue by 3 day(s) and still open. Assigned to alice for confirm_deadline.',
  });
  assert.strictEqual(W.escalationDue(escalated, { now: NOW }), null);
});

// ── CLOSING IS AN ACCOUNT ───────────────────────────────────────────────────

test('a terminal status without an account is refused', () => {
  const bad = W.canResolve(row(), 'alice', { status: 'done', resolution: 'ok' });
  assert.strictEqual(bad.ok, false);
  assert.match(bad.because, /status flip this is built to prevent/);
  assert.strictEqual(
    W.canResolve(row(), 'alice', { status: 'done', resolution: 'Deadline confirmed against SAM: 2026-12-14T17:00Z.' }).ok,
    true);
});

test('open and blocked are not resolutions', () => {
  for (const s of ['open', 'blocked', 'nonsense', null]) {
    assert.strictEqual(W.canResolve(row(), 'alice', { status: s, resolution: 'a'.repeat(20) }).ok,
      false, String(s));
  }
});

// ── THE BOARD ───────────────────────────────────────────────────────────────

test('attention names a state, a reason, an action and an actor', () => {
  const a = W.attention(row({ assigned_at: hoursAgo(40) }), { now: NOW });
  assert.strictEqual(a.state, 'silent');
  assert.strictEqual(a.next_action, 'escalate');
  assert.strictEqual(a.next_actor, 'naren');
  assert.ok(a.because.length > 10);
});

test('an acknowledged in-progress item asks the assignee to complete it', () => {
  const a = W.attention(row({ acknowledged_at: hoursAgo(1), acknowledged_by: 'alice' }), { now: NOW });
  assert.strictEqual(a.state, 'in_progress');
  assert.strictEqual(a.next_action, 'complete');
  assert.strictEqual(a.next_actor, 'alice');
});

test('a closed item carries its account and asks for nothing', () => {
  const a = W.attention(row({ status: 'done', resolution: 'Confirmed with the CO by email.' }), { now: NOW });
  assert.strictEqual(a.severity, 0);
  assert.strictEqual(a.next_action, null);
});

test('the board puts the worst first and is deterministic', () => {
  const rows = [
    row({ id: 'c', acknowledged_at: hoursAgo(1), acknowledged_by: 'alice' }),   // in_progress
    row({ id: 'a', due_on: dayOffset(-2) }),                                    // overdue
    row({ id: 'b', assigned_at: hoursAgo(40) }),                                // silent
  ];
  const order = W.boardOrder(rows, { now: NOW }).map((r) => r.id);
  assert.deepStrictEqual(order, ['a', 'b', 'c']);
  // Two renders of the same board must be the same board.
  assert.deepStrictEqual(W.boardOrder(rows, { now: NOW }).map((r) => r.id), order);
});

test('an assignment with no due date does not sort above a real deadline', () => {
  const rows = [row({ id: 'nodate', due_on: null, acknowledged_at: hoursAgo(1), acknowledged_by: 'alice' }),
    row({ id: 'soon', due_on: dayOffset(3), acknowledged_at: hoursAgo(1), acknowledged_by: 'alice' })];
  assert.deepStrictEqual(W.boardOrder(rows, { now: NOW }).map((r) => r.id), ['soon', 'nodate']);
});
