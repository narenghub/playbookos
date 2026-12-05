// COMMERCIAL TERMS, THEIR HASH, AND THE BINDING TO AN APPROVAL.
//   node --test src/lib/office/commercial-terms.test.js
//
// Owner directive 2026-12-05 item 2: "Bind proposed bid price, verified supplier quotations, landed
// cost components and calculated profitability to the exact approved proposal version. Material
// changes must invalidate the previous approval and require reapproval. Never allow submission-time
// request values to substitute for approved commercial evidence."
//
// The database half is scripts/check-commercial-terms-binding-db.js, which runs the two CHECK
// constraints against a real Postgres — because a constraint that was never applied to a live
// cluster is a comment, and the first version of one of those constraints was WRONG in a way only a
// real Postgres showed (three-valued logic: `NULL = 'aaa'` is NULL, and a CHECK only fails on
// FALSE, so the predicate passed).

const { test } = require('node:test');
const assert = require('node:assert');
const CT = require('./commercial-terms');
const BID = require('./bid-workflow');
const LC = require('./landed-cost');

const TERMS = Object.freeze({
  currency: 'USD',
  bid_price: 1500,
  landed_cost: { unit_cost: 100, quantity: 10, freight: 200, duties: 0, packaging: 0 },
  supplier_quote_ref: 'Q-2026-001',
  supplier_quote_verified_at: '2026-12-01T00:00:00.000Z',
});

// ── the canonical form ──────────────────────────────────────────────────────

test('key order does not change the hash', () => {
  // If it did, the binding would invalidate an approval over a reordered request body — a false
  // alarm, and false alarms teach people to re-approve without reading.
  const reordered = {
    supplier_quote_verified_at: TERMS.supplier_quote_verified_at,
    landed_cost: { freight: 200, packaging: 0, duties: 0, quantity: 10, unit_cost: 100 },
    bid_price: 1500,
    supplier_quote_ref: 'Q-2026-001',
    currency: 'USD',
  };
  assert.strictEqual(CT.termsHash(TERMS), CT.termsHash(reordered));
});

test('pg types round-trip: NUMERIC as a string and TIMESTAMPTZ as a Date hash the same', () => {
  // This is not hypothetical — it is exactly what `SELECT * FROM opportunity_proposals` returns,
  // and a hash that moved on read-back would fail the binding on every second request.
  const fromPg = {
    currency: 'USD',
    bid_price: '1500.00',
    landed_cost: { unit_cost: '100', quantity: 10, freight: '200', duties: '0', packaging: '0' },
    supplier_quote_ref: 'Q-2026-001',
    supplier_quote_verified_at: new Date('2026-12-01T00:00:00.000Z'),
  };
  assert.strictEqual(CT.termsHash(fromPg), CT.termsHash(TERMS));
});

test('whitespace and case on the identifiers are normalized, not treated as a change', () => {
  assert.strictEqual(
    CT.termsHash({ ...TERMS, currency: ' usd ', supplier_quote_ref: '  Q-2026-001  ' }),
    CT.termsHash(TERMS),
  );
});

test('an absent cost component is NOT the same as a declared zero', () => {
  // The distinction the whole landed-cost module rests on: an omitted duty was never costed, a
  // declared 0 was costed and came to nothing. Collapsing them would let an uncosted component
  // pass as complete.
  const declared = CT.termsHash(TERMS);
  const absent = CT.termsHash({
    ...TERMS,
    landed_cost: { unit_cost: 100, quantity: 10, freight: 200, packaging: 0 },
  });
  assert.notStrictEqual(declared, absent);
});

test('empty terms hash to null, not to the hash of an all-null object', () => {
  // The DB constraint keys on IS NULL. A hash of nothing would make "no commercial evidence"
  // indistinguishable from "a specific set of blank terms".
  assert.strictEqual(CT.termsHash({}), null);
  assert.strictEqual(CT.termsHash({ landed_cost: {} }), null);
  assert.ok(CT.isEmpty({}));
  assert.ok(!CT.isEmpty(TERMS));
});

// ── what counts as a material change ────────────────────────────────────────

test('every MATERIAL field moves the hash', () => {
  const variants = {
    currency: 'EUR',
    bid_price: 1600,
    supplier_quote_ref: 'Q-2026-002',
    supplier_quote_verified_at: '2026-12-02T00:00:00.000Z',
  };
  for (const [field, value] of Object.entries(variants)) {
    const changed = { ...TERMS, [field]: value };
    assert.notStrictEqual(CT.termsHash(changed), CT.termsHash(TERMS), `${field} did not move the hash`);
    assert.deepStrictEqual(CT.materialChanges(TERMS, changed), [field]);
  }
});

test('a change to ANY cost component is material, and is named', () => {
  for (const c of ['unit_cost', 'quantity', 'freight', 'duties', 'packaging', 'other_direct']) {
    const changed = { ...TERMS, landed_cost: { ...TERMS.landed_cost, [c]: 999 } };
    assert.deepStrictEqual(CT.materialChanges(TERMS, changed), [`landed_cost.${c}`]);
  }
});

test('the SAME cost under a DIFFERENT quotation is still a material change', () => {
  // A different quote is different evidence at the same number: a different promise, from a
  // different supplier, with a different validity. An approver's decision could reasonably differ.
  const changed = { ...TERMS, supplier_quote_ref: 'Q-OTHER-SUPPLIER' };
  assert.deepStrictEqual(CT.materialChanges(TERMS, changed), ['supplier_quote_ref']);
});

test('re-verifying the SAME quotation at a LATER date is a material change', () => {
  // A quote verified before a price change is not evidence for the price after it, so WHEN it was
  // verified is part of what was approved.
  const changed = { ...TERMS, supplier_quote_verified_at: '2026-12-04T00:00:00.000Z' };
  assert.deepStrictEqual(CT.materialChanges(TERMS, changed), ['supplier_quote_verified_at']);
});

test('MATERIAL is an explicit list, not Object.keys of whatever columns exist', () => {
  // The set of facts requiring re-approval is a commercial judgement. If it were derived from the
  // schema, adding a column would silently start or stop requiring re-approval.
  assert.deepStrictEqual([...CT.MATERIAL].sort(), [
    'bid_price', 'currency', 'landed_cost', 'supplier_quote_ref', 'supplier_quote_verified_at',
  ]);
});

// ── the binding ─────────────────────────────────────────────────────────────

test('equal hashes are bound', () => {
  const r = CT.approvalStillBound({ commercial_terms_hash: 'a', commercial_approved_hash: 'a' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.reason, 'bound');
});

test('terms that moved after approval are NOT bound', () => {
  const r = CT.approvalStillBound({ commercial_terms_hash: 'b', commercial_approved_hash: 'a' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'terms_changed_after_approval');
});

test('terms present with NO approved hash are NOT bound', () => {
  // The shape a route produces if it approves without capturing the binding. The DB constraint
  // refuses it too — but only after it was corrected for three-valued logic, so this is asserted in
  // both places on purpose.
  const r = CT.approvalStillBound({ commercial_terms_hash: 'a', commercial_approved_hash: null });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'approved_without_terms');
});

test('terms REMOVED after approval are NOT bound', () => {
  const r = CT.approvalStillBound({ commercial_terms_hash: null, commercial_approved_hash: 'a' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'terms_removed_after_approval');
});

test('a proposal with no commercial terms at all reads as the legacy case', () => {
  // Every proposal approved before 2026-12-05 is this shape. It must not be reported as a binding
  // failure, and it must not be submittable either — canSubmit refuses it for want of a projection,
  // which the next block asserts.
  const r = CT.approvalStillBound({});
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.reason, 'no_commercial_terms');
});

// ── canSubmit, where the binding actually bites ─────────────────────────────

const approved = (extra = {}) => ({
  id: 'prop-1', state: 'approved', evidence_basis: 'real_registry', ...extra,
});
const projectionFrom = (t) => LC.projectedProfit({
  bid_price: t.bid_price,
  landed: LC.landedCost(t.landed_cost, { currency: t.currency }),
});

test('a bound proposal with a positive projection may be submitted', () => {
  const hash = CT.termsHash(TERMS);
  const r = BID.canSubmit(
    approved({ commercial_terms_hash: hash, commercial_approved_hash: hash }),
    { submittedBy: 'naren', method: 'sam_gov_portal', projected: projectionFrom(TERMS) },
  );
  assert.strictEqual(r.ok, true, r.because);
  assert.strictEqual(r.next_action, 'record_submission');
});

test('an UNBOUND proposal is refused even when the projection is positive', () => {
  // The case the whole change exists for: the numbers are fine, and nobody approved them.
  const r = BID.canSubmit(
    approved({ commercial_terms_hash: CT.termsHash({ ...TERMS, bid_price: 1600 }),
      commercial_approved_hash: CT.termsHash(TERMS) }),
    { submittedBy: 'naren', method: 'sam_gov_portal', projected: projectionFrom(TERMS) },
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'COMMERCIAL_TERMS_NOT_BOUND');
  assert.match(r.because, /changed since this proposal was approved/);
});

test('a legacy proposal with no terms is refused for want of a PROJECTION, not of a binding', () => {
  // Both controls exist, and they refuse for different reasons. The binding escape for legacy rows
  // is not a hole, because this is what stops them.
  const r = BID.canSubmit(approved(), { submittedBy: 'naren', method: 'sam_gov_portal' });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 'NO_PROJECTED_PROFIT');
});

test('the binding is checked AFTER the projection, so the more basic refusal is reported first', () => {
  // An unbound proposal with no projection should be told about the projection: it is the earlier
  // problem, and reporting the binding first would send somebody to re-approve terms that cannot
  // support a submission anyway.
  const r = BID.canSubmit(
    approved({ commercial_terms_hash: 'b', commercial_approved_hash: 'a' }),
    { submittedBy: 'naren', method: 'sam_gov_portal' },
  );
  assert.strictEqual(r.code, 'NO_PROJECTED_PROFIT');
});

test('the three profitability kinds never share a numeric field name', () => {
  const landed = LC.landedCost(TERMS.landed_cost, { currency: 'USD' });
  const bases = [
    LC.projectedProfit({ bid_price: 1500, landed }),
    LC.grossMargin({ award_value: 1500, landed }),
    LC.realizedProfit({ amount_received: 1500, actual_costs: 1300 }),
  ];
  assert.deepStrictEqual(bases.map((b) => b.basis), ['proposed_bid', 'awarded_contract', 'realized']);
  assert.deepStrictEqual(bases.map((b) => b.is_realized), [false, false, true]);
  // A bare `margin` or `gross_profit` on any of them is the field name that lets a forecast be read
  // as fact.
  for (const b of bases) {
    assert.ok(!('margin' in b), `a bare margin appeared on ${b.basis}`);
    assert.ok(!('gross_profit' in b), `a bare gross_profit appeared on ${b.basis}`);
  }
});
