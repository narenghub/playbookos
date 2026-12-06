'use strict';

//
// THE QUANTITY THE DIRECTOR CAUGHT.
//
// On 2026-12-05 a supplier RFQ carried quantities of 4 and 2 for a requirement whose notice states
// 32 and 250. On 2026-12-06 the operational-evidence screenshots showed the cause still live: the
// Microset detail rendered "32 Each 250 Each" under FROM THE NOTICE, while the feasibility panel
// immediately beneath it said *"no quantities stated in the notice"*.
//
// Both halves came from the same gap. `office/requirement-extraction.js` already existed, was
// deterministic, and already returned {32, each} and {250, each} for this exact text — and NOTHING
// IN THE PRODUCT CALLED IT. Its only non-test caller was a demo script, `solicitation_requirements`
// held zero rows, and `fulfillment-feasibility.js` ran its own narrower regex over prose instead.
//
// There was no test file for fulfillment-feasibility.js at all, which is how a false sentence sat
// in front of the Director through two reviews. This is that file.
//
// What is locked here is the PROPERTY, not the wording: a notice that states quantities must never
// produce an assessment claiming it states none.
//

const test = require('node:test');
const assert = require('node:assert/strict');

const { assessFeasibility } = require('./fulfillment-feasibility');
const EXT = require('./requirement-extraction');
const FIXTURE = require('../../../fixtures/federal-identity-regression-2026-12-04.json');

const oppFrom = (r, textField) => ({
  solicitation_number: r.solicitation_number,
  title: r.title,
  description: r[textField],
  naics_code: r.naics,
  psc_code: r.psc,
  response_deadline: r.response_deadline,
});

const moqOf = (opp) => assessFeasibility(opp, {}).checks.minimum_order_quantity;

test('THE REGRESSION: a notice stating 32 and 250 never reports "no quantities stated"', () => {
  const opp = oppFrom(FIXTURE.microset, 'item_schedule');
  // Guard the premise first. If the fixture ever stops containing these, this test must fail
  // loudly rather than quietly passing on text that no longer carries the quantities.
  assert.match(opp.description, /\b32\b/, 'fixture must still contain 32');
  assert.match(opp.description, /\b250\b/, 'fixture must still contain 250');

  const moq = moqOf(opp);
  assert.doesNotMatch(moq.detail, /no quantities stated in the notice/i,
    'the exact false sentence the Director saw on screen must never return');
  assert.match(moq.detail, /32 each/, 'the assessment must state the quantity the notice states');
  assert.match(moq.detail, /250 each/);
});

test('the verdict stays unknown — the supplier side of the comparison really is missing', () => {
  // The fix corrects what is SAID, not what is concluded. Supplier MOQ is genuinely not on record,
  // so `unknown` was always the right verdict and must not drift to `ok` just because the
  // government side is now readable. Half a comparison is not a comparison.
  assert.equal(moqOf(oppFrom(FIXTURE.microset, 'item_schedule')).status, 'unknown');
  assert.equal(moqOf(oppFrom(FIXTURE.intek, 'description')).status, 'unknown');
});

test('DIBBS one-line notation is read: 427 BX becomes 427 box, not 427 each', () => {
  const opp = oppFrom(FIXTURE.intek, 'description');
  assert.match(opp.description, /Qty 427\s+UI BX/, 'fixture must still carry the DIBBS line');
  const moq = moqOf(opp);
  assert.match(moq.detail, /427 box/,
    'BX is a unit-of-issue code; reading it as "each" would understate a shipment by a whole '
    + 'packaging factor');
  assert.doesNotMatch(moq.detail, /427 each/);
});

test('an unreadable notice says the quantity is UNREAD, not that none was stated', () => {
  const opp = {
    solicitation_number: 'TEST-NO-QTY', title: 'Services',
    description: 'All responsible sources may submit a quote.', naics_code: '325998', psc_code: '6850',
  };
  const moq = moqOf(opp);
  // The distinction is the whole lesson: "I could not read one" and "there is not one" are
  // different claims, and only the first is ours to make. Asserted against the sentence that
  // carries that distinction, rather than against a phrase I guessed at — my first version of
  // this assertion looked for "could not be READ" when the message says "no quantity could be
  // READ", so the test failed while the code was right.
  assert.match(moq.detail, /statement about extraction, not about the document/i);
  assert.doesNotMatch(moq.detail, /no quantities stated in the notice/i);
});

test('an explicit minimum-order clause still wins over extraction', () => {
  const opp = {
    solicitation_number: 'TEST-MOQ', title: 'Compound',
    description: 'Minimum order quantity is 500 units per delivery order.',
    naics_code: '325998', psc_code: '6850',
  };
  assert.match(moqOf(opp).detail, /the notice states:/,
    'a stated MOQ clause is a direct answer and must not be displaced by an inferred quantity');
});

// ── the extractor contract this file now depends on ────────────────────────

test('the extractor reads both real notices — the integration has something to integrate', () => {
  const q = (r, f) => EXT.extractRequirements({ title: r.title, description: r[f] })
    .filter((x) => x.requirement_kind === 'quantity');

  const micro = q(FIXTURE.microset, 'item_schedule');
  assert.ok(micro.some((x) => x.quantity_value === 32 && x.quantity_unit === 'each'));
  assert.ok(micro.some((x) => x.quantity_value === 250 && x.quantity_unit === 'each'));

  const intek = q(FIXTURE.intek, 'description');
  assert.ok(intek.some((x) => x.quantity_value === 427 && x.quantity_unit === 'box'));
});

test('a stated association is more confident than an inferred one', () => {
  // The flattened SF-1449 table puts quantities and line numbers in separate column runs, so their
  // pairing is read from ORDER. DIBBS puts line, quantity and unit on one line, so the pairing is
  // STATED. Those are not the same kind of fact and the confidence must not pretend they are.
  const micro = EXT.extractRequirements({
    title: FIXTURE.microset.title, description: FIXTURE.microset.item_schedule,
  }).filter((x) => x.requirement_kind === 'quantity');
  const intek = EXT.extractRequirements({
    title: FIXTURE.intek.title, description: FIXTURE.intek.description,
  }).filter((x) => x.requirement_kind === 'quantity');

  assert.ok(intek[0].extraction_confidence > micro[0].extraction_confidence,
    'a one-line "Line 0001 Qty 427 UI BX" states the association; a flattened table only implies it');
});

test('an unrecognised unit-of-issue code yields no quantity rather than a defaulted one', () => {
  // 427 of an unknown unit is not 427 each. A defaulted unit is the same class of error as the 4
  // and 2 that reached a supplier — a plausible number with nothing behind it.
  const out = EXT.extractRequirements({
    title: 'Test', description: 'Line 0001 Qty 427    UI ZZ  Deliver To: SOMEWHERE',
  }).filter((x) => x.requirement_kind === 'quantity');
  assert.equal(out.length, 0, 'ZZ is not a unit-of-issue code, so no quantity may be claimed');
});

test('unit-of-issue codes do not leak into the laboratory vocabulary', () => {
  // GL (gallon) and LB (pound) collide with g/L in the lab units. They are only meaningful inside
  // the `Qty N UI XX` notation that declares them, so a bare "5 GL" in prose must not become a
  // quantity through this route.
  const out = EXT.extractRequirements({
    title: 'Test', description: 'Store between 5 GL and 10 LB of material in the cabinet.',
  }).filter((x) => x.requirement_kind === 'quantity' && ['gallon', 'pound'].includes(x.quantity_unit));
  assert.equal(out.length, 0);
});

// ── item 1: order quantities are not package sizes ─────────────────────────

test('265 mL and 50 mL are package sizes, not order quantities', () => {
  // Directive 2026-12-06: "Do not treat 265 mL and 50 mL as order quantities." They are how big a
  // cartridge is, not how many to send. Ordering 265 of anything because of it is the 4-and-2
  // failure arrived at from the other end.
  const out = EXT.extractRequirements({
    title: FIXTURE.microset.title, description: FIXTURE.microset.item_schedule,
  });
  const qty = out.filter((x) => x.requirement_kind === 'quantity');
  const pkg = out.filter((x) => /Package size/.test(x.description || ''));

  assert.deepEqual(qty.map((x) => `${x.quantity_value} ${x.quantity_unit}`).sort(),
    ['250 each', '32 each'], 'only the column-run quantities are order quantities');
  assert.ok(pkg.some((x) => /265 mL/.test(x.specification)));
  assert.ok(pkg.some((x) => /50 mL/.test(x.specification)));
  // A package size must carry NO quantityValue, so nothing downstream can mistake it for a count
  // by reading the field instead of the kind.
  for (const p of pkg) assert.equal(p.quantity_value, null);
});

test('the feasibility message lists order quantities only', () => {
  const moq = moqOf(oppFrom(FIXTURE.microset, 'item_schedule'));
  assert.match(moq.detail, /32 each/);
  assert.match(moq.detail, /250 each/);
  assert.doesNotMatch(moq.detail, /265 mL/, 'a package size in a quantity sentence invites an order for 265');
  assert.doesNotMatch(moq.detail, /50 mL/);
});

// ── item 1: delivery requirement is not a response deadline ────────────────

test('334 DAYS ADO is a delivery requirement and stays relative', () => {
  const out = EXT.extractRequirements({
    title: FIXTURE.intek.title, description: FIXTURE.intek.description,
  }).filter((x) => x.requirement_kind === 'delivery');

  assert.equal(out.length, 1);
  assert.match(out[0].delivery_terms, /334 days ADO/);
  // ADO is measured from an order that does not exist yet. Anchoring it to today or to the
  // response deadline would manufacture a date the notice never stated.
  assert.equal(out[0].required_by, null,
    'a relative delivery term must not be resolved into an absolute date');
  assert.match(out[0].description, /not the solicitation response deadline/);
});

test('a delivery requirement never displaces the response deadline', () => {
  // The two live in different places by design: response_deadline is a column on the opportunity;
  // the delivery obligation is an extracted requirement. Quoting late kills the bid; promising the
  // response date as a delivery date makes the contract unperformable.
  const r = FIXTURE.intek;
  const deliveries = EXT.extractRequirements({ title: r.title, description: r.description })
    .filter((x) => x.requirement_kind === 'delivery');
  assert.ok(deliveries.length > 0);
  assert.notEqual(r.response_deadline, null);
  assert.ok(!deliveries.some((d) => d.required_by === r.response_deadline));
});
