// node --test src/lib/office/bid-workflow.test.js
//
// Three things are worth asserting here and the rest is bookkeeping:
//   · an open verification task blocks assembly
//   · unmet requirements block approval
//   · a fixture can never be approved and can never reach a submission
//
// Each has a database constraint behind it. These tests cover the SENTENCE a person sees, which
// the constraint cannot give them.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const B = require('./bid-workflow');

const proposal = (over = {}) => ({
  id: 'p1', state: 'ready_for_approval', evidence_basis: 'real_registry',
  unmet_requirements: [], ...over,
});

// ── ASSEMBLY ────────────────────────────────────────────────────────────────

test('an open verification task blocks assembly', () => {
  // Without this rule, "we raised a task" and "we proceeded anyway" are the same state.
  const r = B.canAssemble({ assessed: true, openVerificationTasks: 2 });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'OPEN_GAPS');
  assert.strictEqual(r.next_action, 'settle_verification_tasks');
});

test('assembly is allowed once nothing is outstanding', () => {
  assert.strictEqual(B.canAssemble({ assessed: true, openVerificationTasks: 0 }).ok, true);
});

test('an unassessed opportunity cannot be assembled', () => {
  assert.strictEqual(B.canAssemble({ assessed: false }).code, 'NOT_ASSESSED');
});

test('a closed solicitation cannot be assembled', () => {
  // Propylene Glycol, 2026-12-02: the record looked workable and had shut seven hours earlier.
  const r = B.canAssemble({ assessed: true, openVerificationTasks: 0, deadlinePassed: true });
  assert.strictEqual(r.code, 'CLOSED');
});

// ── APPROVAL ────────────────────────────────────────────────────────────────

test('unmet requirements block approval, and the message names them', () => {
  const r = B.canApprove(proposal({ unmet_requirements: ['ISO/IEC 17025', 'NYSDOH ELAP'] }),
    'naren', { approvalId: 'appr-1' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'UNMET_REQUIREMENTS');
  assert.match(r.because, /ISO\/IEC 17025/);
  assert.match(r.because, /the package a person approves must be the package that was checked/);
});

test('A FIXTURE CAN NEVER BE APPROVED', () => {
  const r = B.canApprove(proposal({ evidence_basis: 'fixture' }), 'naren', { approvalId: 'appr-1' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'FIXTURE');
});

test('the fixture bar is reported before the gap bar', () => {
  // A demonstration run must be told what it actually hit. Reporting its fixture gaps first would
  // send somebody off to close gaps that were never the obstacle.
  const r = B.canApprove(
    proposal({ evidence_basis: 'fixture', unmet_requirements: ['anything'] }),
    'naren', { approvalId: 'appr-1' });
  assert.strictEqual(r.code, 'FIXTURE');
});

test('approval must name the approval record it rests on', () => {
  const r = B.canApprove(proposal(), 'naren', {});
  assert.strictEqual(r.code, 'NO_APPROVAL_RECORD');
  assert.match(r.because, /is a checkbox/);
});

test('a clean proposal with an approval record and a person is approvable', () => {
  assert.strictEqual(B.canApprove(proposal(), 'naren', { approvalId: 'appr-1' }).ok, true);
});

// ── SUBMISSION IS RECORDED, NEVER PERFORMED ─────────────────────────────────

test('the module exposes no way to submit anything', () => {
  // Structural, not incidental. The owner's standing instruction is "no bid submission", and a
  // system that CAN submit while being told not to is one flag away from doing it.
  for (const name of Object.keys(B)) {
    assert.ok(!/^(submit|send|transmit|post)[A-Z]?/.test(name),
      `bid-workflow exports ${name}, which reads like it performs a submission`);
  }
});

test('an unapproved proposal cannot have a submission recorded', () => {
  for (const s of ['draft', 'ready_for_approval', 'rejected', 'withdrawn']) {
    const r = B.canSubmit(proposal({ state: s }), { submittedBy: 'naren', method: 'sam_gov_portal' });
    assert.strictEqual(r.ok, false, s);
    assert.strictEqual(r.code, 'NOT_APPROVED');
    assert.match(r.because, /assert an approval that never happened/);
  }
});

test('a fixture can never reach a submission record', () => {
  const r = B.canSubmit(proposal({ state: 'approved', evidence_basis: 'fixture' }),
    { submittedBy: 'naren', method: 'email' });
  assert.strictEqual(r.code, 'FIXTURE');
});

test('a submission names a person', () => {
  const r = B.canSubmit(proposal({ state: 'approved' }), { method: 'email' });
  assert.strictEqual(r.code, 'NO_SUBMITTER');
  assert.match(r.because, /The system submitted it/);
});

// A positive PROJECTED profitability is now a precondition of recording a submission, so this test
// supplies one. It used to pass without any profitability at all, which was the gap: a bid could be
// approved and submitted with nobody having computed whether it made money at the offered price.
// The shape is the real one — landedCost() + projectedProfit(), not a hand-written object — so a
// change to either would surface here rather than being asserted around.
const LCT = require('./landed-cost');
const positiveProjection = () => LCT.projectedProfit({
  bid_price: 1500,
  landed: LCT.landedCost(
    { unit_cost: 80, quantity: 10, freight: 150, duties: 60, packaging: 40 },
    { applicable: ['duties', 'packaging'] },
  ),
});

test('an approved real proposal may have a submission recorded', () => {
  const projected = positiveProjection();
  assert.strictEqual(projected.status, 'ok', 'precondition: the projection must be positive');
  assert.strictEqual(
    B.canSubmit(proposal({ state: 'approved' }),
      { submittedBy: 'naren', method: 'piee', projected }).ok, true);
});

test('…and may NOT without one — the precondition is real, not decorative', () => {
  const r = B.canSubmit(proposal({ state: 'approved' }), { submittedBy: 'naren', method: 'piee' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'NO_PROJECTED_PROFIT');
});

// ── OUTCOME ─────────────────────────────────────────────────────────────────

test('an award amount belongs only to a win', () => {
  const sub = { outcome: 'pending' };
  assert.strictEqual(
    B.canRecordOutcome(sub, { outcome: 'lost', actor: 'naren', awardAmountUsd: 50000 }).code,
    'AWARD_WITHOUT_WIN');
  assert.strictEqual(
    B.canRecordOutcome(sub, { outcome: 'won', actor: 'naren', awardAmountUsd: 50000 }).ok, true);
});

test('an outcome is recorded once', () => {
  assert.strictEqual(
    B.canRecordOutcome({ outcome: 'won' }, { outcome: 'lost', actor: 'naren' }).code, 'ALREADY');
});

test('pending is not an outcome somebody records', () => {
  assert.strictEqual(
    B.canRecordOutcome({ outcome: 'pending' }, { outcome: 'pending', actor: 'naren' }).code,
    'BAD_OUTCOME');
});

// ── STAGES ──────────────────────────────────────────────────────────────────

test('an open verification task holds the opportunity at verifying', () => {
  const s = B.stage({ assessed: true, openVerificationTasks: 1 });
  assert.strictEqual(s.stage, 'verifying');
  assert.strictEqual(s.next_action, 'settle_verification_tasks');
});

test('the stages run through to decided', () => {
  assert.strictEqual(B.stage({ assessed: false }).stage, 'discovered');
  assert.strictEqual(B.stage({ assessed: true }).stage, 'assemblable');
  assert.strictEqual(B.stage({ assessed: true, proposals: [proposal({ state: 'draft' })] }).stage,
    'assembling');
  assert.strictEqual(B.stage({ assessed: true, proposals: [proposal()] }).stage, 'awaiting_approval');
  assert.strictEqual(
    B.stage({ assessed: true, proposals: [proposal({ state: 'approved' })] }).stage, 'approved');
  assert.strictEqual(
    B.stage({ assessed: true, proposals: [proposal({ state: 'approved' })],
      submissions: [{ outcome: 'pending' }] }).stage, 'submitted');
  assert.strictEqual(
    B.stage({ assessed: true, submissions: [{ outcome: 'won' }] }).stage, 'decided');
});

test('attention returns the same shape the assignment board uses', () => {
  // One renderer draws a mixed board without knowing which kind of row it holds.
  const a = B.attention({ assessed: true, openVerificationTasks: 3 });
  for (const k of ['state', 'severity', 'because', 'next_action', 'next_actor']) {
    assert.ok(k in a, `attention is missing ${k}`);
  }
  assert.strictEqual(B.attention({ assessed: true, proposals: [proposal()] }).next_actor, 'owner');
});

// ── THE SUPPLIER-QUOTATION BAR (owner directive 2026-12-06 item 4) ──────────
//
// "Distinguish historical award pricing from current supplier quotations." These lock the
// distinction at the approval gate, where it has money behind it.

const QREF = require('./quotation-schema').REF_PREFIX;

const named = {
  state: 'ready_for_approval', evidence_basis: 'real_registry', unmet_requirements: [],
  supplier_quote_ref: `${QREF}abc`,
};
const goodQuote = {
  id: `${QREF}abc`, supplier_name: 'INTEK Marine Technology, LLC', is_test: false,
  evidence_kind: 'supplier_email', verified_by: 'naren@abiozen.com',
  verified_at: '2026-12-06T10:00:00Z',
};

test('a proposal naming NO quotation is unchanged — the bar only fires on a claim', () => {
  // Commercial terms are enforced at SUBMISSION by the projected-profitability precondition.
  // Moving that gate earlier would be a regression, not a fix.
  const r = B.canApprove({ ...named, supplier_quote_ref: null }, 'naren@abiozen.com',
    { approvalId: 'appr-1' });
  assert.equal(r.ok, true);
});

test('a proposal naming a quotation is approved when the quotation is evidence', () => {
  const r = B.canApprove(named, 'naren@abiozen.com', { approvalId: 'appr-1', quotation: goodQuote });
  assert.equal(r.ok, true);
});

test('OMITTING the quotation is a REFUSAL, not a pass', () => {
  // The shape every bypass in this project has taken: a check that can be skipped by not asking.
  const r = B.canApprove(named, 'naren@abiozen.com', { approvalId: 'appr-1' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'QUOTATION_NOT_EVIDENCE');
});

test('labelled test evidence cannot carry an approval through canApprove either', () => {
  const r = B.canApprove(named, 'naren@abiozen.com', {
    approvalId: 'appr-1',
    quotation: { ...goodQuote, is_test: true, evidence_kind: 'isolated_test' },
  });
  assert.equal(r.code, 'QUOTATION_NOT_EVIDENCE');
  assert.match(r.because, /test evidence/i);
});

test('an unverified quotation cannot carry an approval', () => {
  const r = B.canApprove(named, 'naren@abiozen.com', {
    approvalId: 'appr-1', quotation: { ...goodQuote, verified_by: null, verified_at: null },
  });
  assert.equal(r.code, 'QUOTATION_NOT_EVIDENCE');
});

test('an award history cannot carry an approval — it prices a competitor, not us', () => {
  const r = B.canApprove(named, 'naren@abiozen.com', {
    approvalId: 'appr-1', quotation: { ...goodQuote, evidence_kind: 'published_price' },
  });
  assert.equal(r.code, 'QUOTATION_NOT_EVIDENCE');
});

test('the fixture bar still precedes the quotation bar', () => {
  // A demonstration run must be told what it actually hit.
  const r = B.canApprove({ ...named, evidence_basis: 'fixture' }, 'naren@abiozen.com',
    { approvalId: 'appr-1' });
  assert.equal(r.code, 'FIXTURE');
});

// ── THE DEADLINE BOUNDARY, WITHOUT A CALENDAR ──────────────────────────────
// The proposal route asks deadlinePassed(deadline, Date.now()). These pin expired, valid and the
// exact boundary at fixed instants, so they cannot expire the way the e2e fixtures did.
test('deadlinePassed: expired, valid and the exact boundary', () => {
  const due = new Date('2026-12-11T17:00:00.000Z');
  assert.strictEqual(B.deadlinePassed(due, due.getTime() + 1), true, 'one millisecond after is expired');
  assert.strictEqual(B.deadlinePassed(due, due.getTime() + 86400000), true, 'a day after is expired');
  assert.strictEqual(B.deadlinePassed(due, due.getTime()), false, 'the deadline instant itself is still open');
  assert.strictEqual(B.deadlinePassed(due, due.getTime() - 1), false, 'one millisecond before is valid');
  assert.strictEqual(B.deadlinePassed(null, due.getTime()), false, 'an unknown deadline is not a passed one');
});

test('deadlinePassed: a date-only deadline is judged at 00:00 UTC on that date (existing behaviour)', () => {
  const dateOnly = new Date('2026-12-11');
  assert.strictEqual(B.deadlinePassed(dateOnly, Date.parse('2026-12-10T23:59:59.999Z')), false);
  assert.strictEqual(B.deadlinePassed(dateOnly, Date.parse('2026-12-11T00:00:00.001Z')), true);
});

test('a recorded no-bid takes the opportunity off the board, with its reason and date', () => {
  const s = B.stage({
    assessed: true,
    review: {
      decision: 'no_bid', rationale: 'Set aside for 8(a) participants; we are not one.',
      eligibility_restriction: '8(a) sole source', assessed_on: '2026-12-12',
    },
  });
  assert.strictEqual(s.stage, 'no_bid');
  assert.match(s.because, /2026-12-12/);
  assert.match(s.because, /8\(a\) sole source/);
  assert.strictEqual(s.next_action, null);
});

test('a no-bid never hides a live proposal or a recorded submission', () => {
  const review = { decision: 'no_bid', rationale: 'ruled out earlier', assessed_on: '2026-12-12' };
  assert.notStrictEqual(B.stage({ assessed: true, review, proposals: [proposal()] }).stage, 'no_bid');
  assert.strictEqual(
    B.stage({ assessed: true, review, submissions: [{ outcome: 'lost' }] }).stage, 'decided');
});

test('a bid or undecided review does not end the journey', () => {
  for (const decision of ['bid', 'undecided']) {
    const s = B.stage({ assessed: true, review: { decision, rationale: 'still looking' } });
    assert.strictEqual(s.stage, 'assemblable');
  }
});
