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
// Namespaced too, because the pharmaceutical block below asserts on SUPPLY_CHANNEL and
// PRODUCT_CLASSES: a class that is named and not barred is the condition that fix exists to end,
// and checking the verdict alone would not catch a class quietly moved back into `reaches`.
const FF = require('./fulfillment-feasibility');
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

// ── FINISHED PHARMACEUTICALS AND CONTROLLED SUBSTANCES ─────────────────────
//
// Owner directive 2026-12-06 item 1. Measured before the fix, through this same function:
//
//   Morphine Sulfate Oral Solution  → research_chemical   ← a class SUPPLY_CHANNEL REACHES
//   Sodium Chloride Injection, USP  → generic_api         ← also reaches
//   Fentanyl Citrate Injection      → generic_api         ← also reaches
//   Oxycodone HCl Tablets           → unknown
//   Roflumilast Tablets             → unknown
//
// Three finished dosage forms, two of them Schedule II, in classes the supply channel reaches.
// The mechanism for the first was the weak title token `sulfate`.
//
// HALF OF THIS BLOCK IS NEGATIVE CONTROLS, because the expensive failure here is not missing a
// drug — it is barring ABIOZEN's actual business. Sodium bicarbonate is both an API the company
// could supply and a finished drug the VA buys.

const pharma = (title, description, psc = '6505', naics = '325412') =>
  FF.assessFeasibility({ title, description, psc_code: psc, naics_code: naics });

test('a DEA-scheduled substance is refused, whatever form it is in', () => {
  for (const [title, desc] of [
    ['6505--Morphine Sulfate Oral Solution', 'morphine sulfate oral solution 100mg/5mL'],
    ['6505--Oxycodone Hydrochloride Tablets', 'oxycodone hydrochloride tablets USP 5mg'],
    ['6505--Fentanyl Citrate Injection', 'fentanyl citrate injection, USP 50mcg/mL'],
    ['6505--Ketamine Hydrochloride Injection', 'ketamine hydrochloride injection USP'],
    ['Alprazolam Tablets', 'alprazolam tablets USP 0.25mg'],
  ]) {
    const r = pharma(title, desc);
    assert.equal(r.product_class, 'controlled_substance', `${title} must be controlled_substance`);
    assert.equal(r.verdict, 'NOT_FEASIBLE', `${title} must be refused`);
  }
});

test('the controlled-substance refusal names the licence, not the catalogue', () => {
  // The supply-channel check also blocks it, and "no partner reaches this class" is true and is
  // not the reason. A reader deciding whether to pursue needs the one that names the remedy.
  const r = pharma('6505--Morphine Sulfate Oral Solution', 'morphine sulfate oral solution');
  assert.match(r.checks.proprietary_oem.detail, /DEA registration/);
  assert.match(r.checks.proprietary_oem.detail, /IN ANY FORM/);
  // Recorded as absent and updateable, never as a permanent exclusion.
  assert.match(r.checks.proprietary_oem.detail, /NO DEA REGISTRATION IS ON RECORD/);
});

test('a DEA-scheduled REFERENCE STANDARD is refused too, and that is intentional', () => {
  // A morphine sulfate reference standard needs the same registration as a morphine tablet, so
  // the licence bar dominates reference_standard on purpose. Locked as a decision, not an
  // accident, because the obvious "fix" later would be to let reference standards through.
  const r = pharma('Morphine Sulfate USP Reference Standard',
    'USP reference standard 100 mg for analytical use', '6810', '325411');
  assert.equal(r.product_class, 'controlled_substance');
  assert.equal(r.verdict, 'NOT_FEASIBLE');
});

test('a finished dosage form is refused and distinguished from its active ingredient', () => {
  for (const [title, desc] of [
    ['6505--Sodium Chloride Injection, USP', 'sodium chloride injection, USP 0.9% 1000mL'],
    ['6505--Pantoprazole Sodium DR Tablets', 'pantoprazole sodium delayed-release tablets 40mg'],
    ['6505--Albuterol Oral Inhaler', 'albuterol oral inhaler CFC free 17g'],
    ['6505--Nitroglycerin Sublingual Tablets', 'nitroglycerin sublingual tablets 0.4mg'],
    ['6505--Roflumilast Tablets', 'roflumilast tablets 500mcg'],
  ]) {
    const r = pharma(title, desc);
    assert.equal(r.product_class, 'finished_dosage_form', `${title} must be finished_dosage_form`);
    assert.equal(r.verdict, 'NOT_FEASIBLE', `${title} must be refused`);
    assert.match(r.checks.proprietary_oem.detail, /ANDA or NDA/);
  }
});

// ── NEGATIVE CONTROLS: THE BUSINESS MUST SURVIVE THE FIX ───────────────────

test('NEGATIVE CONTROL: an API stays in scope', () => {
  const r = pharma('Ibuprofen active pharmaceutical ingredient', 'bulk drug substance, 25 kg',
    '6810', '325411');
  assert.equal(r.product_class, 'generic_api');
  assert.notEqual(r.verdict, 'NOT_FEASIBLE');
  assert.ok(FF.SUPPLY_CHANNEL.reaches.includes('generic_api'));
});

test('NEGATIVE CONTROL: a non-scheduled reference standard stays in scope', () => {
  const r = pharma('Caffeine USP Reference Standard', 'USP reference standard 200 mg',
    '6810', '325411');
  assert.equal(r.product_class, 'reference_standard');
  assert.notEqual(r.verdict, 'NOT_FEASIBLE');
});

test('NEGATIVE CONTROL: research chemicals stay in scope', () => {
  for (const [title, desc] of [
    ['68--POTASSIUM CHROMATE', 'potassium chromate 8 percent solution'],
    ['68--SODIUM HYDROXIDE', 'sodium hydroxide pellets ACS reagent grade'],
    ['68--CHARCOAL, ACTIVATED', 'activated charcoal, granular'],
  ]) {
    const r = pharma(title, desc, '6810', '325199');
    assert.notEqual(r.verdict, 'NOT_FEASIBLE', `${title} must NOT be refused`);
    assert.notEqual(r.product_class, 'finished_dosage_form');
    assert.notEqual(r.product_class, 'controlled_substance');
  }
});

test('NEGATIVE CONTROL: a TABLET COMPUTER is not a drug', () => {
  // `tablets?` is a dosage form and also a computer. PSC 7021 buys them by the pallet, which is
  // why a dosage form requires a pharmaceutical context and never stands alone.
  const r = FF.assessFeasibility({
    title: 'Tablet Computer, Rugged',
    description: 'rugged tablet computer with docking station',
    psc_code: '7021', naics_code: '334111',
  });
  assert.notEqual(r.product_class, 'finished_dosage_form');
});

test('NEGATIVE CONTROL: injection MOULDING is not an injection', () => {
  const r = FF.assessFeasibility({
    title: 'Injection Molding Services',
    description: 'plastic injection molding of equipment housings',
    psc_code: '3690', naics_code: '326199',
  });
  assert.notEqual(r.product_class, 'finished_dosage_form');
});

test('NEGATIVE CONTROL: a contract "Schedule II" line is not a controlled substance', () => {
  // The bare token `Schedule II` is deliberately absent from the pattern: a federal solicitation
  // says "Schedule" about contract line items far more often than about drugs, and a false
  // NOT_FEASIBLE removes a real opportunity from the board.
  const r = FF.assessFeasibility({
    title: '68--SODIUM HYDROXIDE',
    description: 'See Schedule II for the delivery schedule and Schedule III for pricing. '
      + 'sodium hydroxide pellets, ACS reagent grade.',
    psc_code: '6810', naics_code: '325199',
  });
  assert.notEqual(r.product_class, 'controlled_substance');
});

// ── UNKNOWN AND AMBIGUOUS REQUIRE A PERSON ─────────────────────────────────

test('an UNKNOWN class requires human verification, and says why', () => {
  const r = FF.assessFeasibility({
    title: '68--SCALE PREVENTION COMPO',
    description: 'Proposed procurement for NSN 6850015748506 SCALE PREVENTION COMPO: '
      + 'Line 0001 Qty 427 UI BX',
    psc_code: '6810', naics_code: '325998',
  });
  assert.equal(r.product_class, 'unknown');
  assert.equal(r.requires_human_verification, true);
  // UNPROVEN must not be allowed to read as "merely unevidenced" when it means "unclassified".
  assert.match(r.human_verification_because, /unclassified, not merely unevidenced/);
});

test('an AMBIGUOUS class — one generic word in the title — requires human verification', () => {
  const r = pharma('68--POTASSIUM CHROMATE', 'potassium chromate 8 percent', '6810', '325199');
  assert.equal(r.requires_human_verification, true);
  assert.match(r.human_verification_because, /single generic word in the title/);
});

test('a confidently classified requirement does NOT require human verification', () => {
  // Otherwise the flag means nothing: a field that is always true is not a signal.
  for (const r of [
    pharma('Ibuprofen active pharmaceutical ingredient', 'bulk drug substance', '6810', '325411'),
    pharma('Caffeine USP Reference Standard', 'USP reference standard 200 mg', '6810', '325411'),
    pharma('6505--Roflumilast Tablets', 'roflumilast tablets 500mcg'),
  ]) {
    assert.equal(r.requires_human_verification, false);
    assert.equal(r.human_verification_because, null);
  }
});

test('both new classes are barred in the supply channel, not merely classified', () => {
  // A class that is named and not barred is the condition this fix exists to end.
  for (const c of ['finished_dosage_form', 'controlled_substance']) {
    assert.ok(FF.PRODUCT_CLASSES.includes(c), `${c} must be a declared class`);
    assert.ok(FF.SUPPLY_CHANNEL.does_not_reach.includes(c), `${c} must be barred`);
    assert.ok(!FF.SUPPLY_CHANNEL.reaches.includes(c), `${c} must not be reachable`);
  }
});

test('the verification requirement reaches the BOARD, not just the engine', () => {
  // A field computed and dropped is an orphan, and an orphan field cannot "require" anything of
  // anybody. This is the same defect the gate refused this release for two commits ago — three
  // routes the dashboard could not call — in a quieter form, so it is locked here.
  const src = require('fs').readFileSync(
    require('path').join(__dirname, 'board.js'), 'utf8');
  for (const field of ['requires_human_verification', 'human_verification_because', 'product_class']) {
    assert.match(src, new RegExp(`${field}:`),
      `board.js must carry ${field} — computing it and dropping it shows nobody anything`);
  }
});
