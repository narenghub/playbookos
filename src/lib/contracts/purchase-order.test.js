'use strict';

//
// The test that matters here is the refusal. On 2026-12-05 a supplier RFQ went out carrying
// quantities of 4 and 2 for a requirement whose notice stated 32 and 250, past two human reviews.
// A warning would have been read the same way the first two were; this is a refusal.
//

const test = require('node:test');
const assert = require('node:assert/strict');

const { canPrepare, canIssue, REFUSALS } = require('./purchase-order');

const stated = {
  id: 'li-1', clin: '0001', quantity: 427, unit_of_issue: 'BX', quantity_source: 'stated',
};
const positional = {
  id: 'li-2', clin: '0001', quantity: 32, unit_of_issue: 'EA', quantity_source: 'positional',
};
const positionalConfirmed = {
  ...positional, quantity_confirmed_by: 'naren@abiozen.com', quantity_confirmed_at: '2026-12-06T10:00:00Z',
};

test('a STATED quantity may be ordered — the document said it', () => {
  const r = canPrepare(stated, { supplierName: 'INTEK', quantity: 427 });
  assert.equal(r.ok, true);
  assert.match(r.because, /427 BX/);
});

test('a POSITIONAL quantity is REFUSED until a person confirms it', () => {
  const r = canPrepare(positional, { supplierName: 'Microset', quantity: 32 });
  assert.equal(r.ok, false);
  assert.equal(r.refused, REFUSALS.UNCONFIRMED_QUANTITY);
  assert.equal(r.requiresConfirmation, true);
  // The reason must say WHY the reading is uncertain, not merely that it is.
  assert.match(r.because, /inferred from order rather than stated/);
});

test('confirmation unblocks it, and only a complete confirmation counts', () => {
  assert.equal(canPrepare(positionalConfirmed, { supplierName: 'Microset', quantity: 32 }).ok, true);
  // Half a confirmation is not one. A `confirmed_by` with no timestamp is an unfinished write, and
  // treating it as consent is how an audit trail acquires a confirmation nobody made.
  const halfA = { ...positional, quantity_confirmed_by: 'someone' };
  const halfB = { ...positional, quantity_confirmed_at: '2026-12-06T10:00:00Z' };
  assert.equal(canPrepare(halfA, { supplierName: 'X', quantity: 32 }).ok, false);
  assert.equal(canPrepare(halfB, { supplierName: 'X', quantity: 32 }).ok, false);
});

test('a missing unit of issue is refused rather than defaulted', () => {
  // 427 of an unstated unit is not a quantity. BX and EA differ by a whole packaging factor, and a
  // defaulted unit makes that error silently — the same shape as the 4 and 2.
  const r = canPrepare({ ...stated, unit_of_issue: null }, { supplierName: 'INTEK', quantity: 427 });
  assert.equal(r.ok, false);
  assert.equal(r.refused, REFUSALS.NO_UNIT);
});

test('ordering more than the award is refused, cumulatively', () => {
  // Not just this order: the total against the CLIN. Three orders of 200 against an award of 427
  // is an over-commitment that each individual order looks innocent of.
  const r = canPrepare(stated, { supplierName: 'INTEK', quantity: 200, alreadyOrdered: 300 });
  assert.equal(r.ok, false);
  assert.equal(r.refused, REFUSALS.QUANTITY_EXCEEDS_AWARD);
  assert.match(r.because, /500/);
  assert.match(r.because, /427/);
  // At exactly the award it is allowed — the boundary is a limit, not a margin.
  assert.equal(canPrepare(stated, { supplierName: 'INTEK', quantity: 127, alreadyOrdered: 300 }).ok, true);
});

test('a purchase order must be against a line item and a named supplier', () => {
  assert.equal(canPrepare(null, { supplierName: 'X', quantity: 1 }).refused, REFUSALS.NO_LINE_ITEM);
  assert.equal(canPrepare(stated, { supplierName: '  ', quantity: 1 }).refused, REFUSALS.NO_SUPPLIER);
});

test('issuing requires BOTH an approval and a resolved signatory', () => {
  const po = { id: 'po-1' };
  assert.equal(canIssue(po, { approvalId: null, signatoryUserId: 'u1' }).refused, REFUSALS.NO_APPROVAL);
  assert.equal(canIssue(po, { approvalId: 'a1', signatoryUserId: null }).refused, REFUSALS.NO_SIGNATORY);
  assert.equal(canIssue(po, { approvalId: 'a1', signatoryUserId: 'u1' }).ok, true);
});

test('preparing is not issuing — an internal draft commits nothing', () => {
  // The separation is the point: a prepared order can be reviewed, and the moment a commitment
  // leaves the building is a separate, separately-authorised act.
  const prep = canPrepare(stated, { supplierName: 'INTEK', quantity: 427 });
  assert.equal(prep.ok, true);
  assert.equal(canIssue({ id: 'po-1' }, {}).ok, false,
    'a prepared order with no approval must still be unissuable');
});

test('refusals never throw and always explain', () => {
  for (const bad of [undefined, null, {}, { id: 'x' }]) {
    const r = canPrepare(bad, {});
    assert.equal(r.ok, false);
    assert.equal(typeof r.because, 'string');
    assert.ok(r.because.length > 20, 'a refusal with no reason is an error message, not a control');
  }
});
