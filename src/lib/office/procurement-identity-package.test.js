// ── THE SEVEN-ITEM PACKAGE, AGAINST THE TWO REAL SOLICITATIONS ──────────────
//
//   node --test src/lib/office/procurement-identity-package.test.js ; echo $?
//
// Owner directive 2026-12-04: *"Use the actual Microset and INTEK solicitation records as
// regression cases, with positive and negative controls."*
//
// The fixture is genuine federal text retrieved on 2026-12-04 — the item schedule and shelf-life
// clause from the 57-page SF-1449 for SPMYM227Q0262, and the notice body for SPE4A627T226M
// verbatim. Provenance is recorded inside the fixture.
//
// EVERY CASE HAS A CONTROL IN BOTH DIRECTIONS. A suite where each assertion expects a refusal
// passes completely if the code under test is simply broken, and this package's whole purpose is
// to stop optimistic answers — so the positive controls are not decoration, they are the thing
// that makes the negative ones mean something.

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('path');

const FB = require('./far-boilerplate');
const DT = require('./delivery-terms');
const LC = require('./landed-cost');
const F = require('./fulfillment-feasibility');
const PI = require('../procurement/procurement-identity');
const EARLY = require('./early-signals');

// eslint-disable-next-line import/no-dynamic-require
const FX = require(path.join(__dirname, '..', '..', '..', 'fixtures', 'federal-identity-regression-2026-12-04.json'));

const TODAY = '2026-12-04';

/** The Microset notice as the application would hold it: title plus the real document text. */
function microsetOpp(extra = {}) {
  const m = FX.microset;
  return {
    solicitation_number: m.solicitation_number,
    title: m.title,
    description: `${m.item_schedule}\n${m.shelf_life_clause}\n${m.delivery_schedule}`,
    response_deadline: m.response_deadline,
    naics: m.naics,
    psc: m.psc,
    ...extra,
  };
}

function intekOpp(extra = {}) {
  const i = FX.intek;
  return {
    solicitation_number: i.solicitation_number,
    title: i.title,
    description: i.description,
    response_deadline: i.response_deadline,
    naics: i.naics,
    psc: i.psc,
    ...extra,
  };
}

const ctx = (o = {}) => ({ capabilities: [], verification: {}, supplierQuotes: {}, today: TODAY, ...o });

// ─────────────────────────────────────────────────────────────────────────────
// 5. FAR BOILERPLATE CANNOT ESTABLISH PRODUCT IDENTITY OR SUPPLY CAPABILITY
// ─────────────────────────────────────────────────────────────────────────────

test('the word that caused it is still in the fixture — the case is live', () => {
  // If this fails the fixture has drifted and every assertion below is testing nothing.
  assert.match(FX.microset.shelf_life_clause, /solvents/i,
    'the shelf-life clause must still contain "solvents" or this regression case is vacuous');
});

test('NEGATIVE CONTROL: FAR clause text no longer classifies Microset as a research chemical', () => {
  const c = F.classifyProduct(microsetOpp());
  assert.notStrictEqual(c.product_class, 'research_chemical',
    `classified ${c.product_class} on basis "${c.basis}" — a DoD shelf-life marking clause `
    + 'mentioning solvents is contract terms, not a product description');
});

test('POSITIVE CONTROL: a genuine chemical title still classifies as a research chemical', () => {
  const c = F.classifyProduct({
    solicitation_number: 'CONTROL-1',
    title: 'SODIUM HYDROXIDE, TECHNICAL GRADE',
    description: 'Proposed procurement. Quantity 400 LB.',
  });
  assert.strictEqual(c.product_class, 'research_chemical',
    `a chemical named in the TITLE must still be read as one; got ${c.product_class}`);
});

test('POSITIVE CONTROL: strong multi-word signals still match from the body', () => {
  const c = F.classifyProduct({
    solicitation_number: 'CONTROL-2',
    title: 'Procurement notice',
    description: 'The contractor shall provide custom synthesis of two building block intermediates.',
  });
  assert.strictEqual(c.product_class, 'research_chemical', `got ${c.product_class}`);
});

test('POSITIVE CONTROL: the Roche case is untouched — a named diagnostic OEM still dominates', () => {
  const c = F.classifyProduct({
    solicitation_number: 'CONTROL-3',
    title: 'Roche cobas reagent and consumable supply',
    description: 'Reagents and consumables for the installed analyzer.',
  });
  assert.strictEqual(c.product_class, 'oem_diagnostic_consumable', `got ${c.product_class}`);
});

test('stripping removes clause text and keeps the item schedule', () => {
  const stripped = FB.stripFarBoilerplate(FX.microset.item_schedule);
  assert.match(stripped, /REPLICATION COMPOUND/, 'the nomenclature must survive stripping');
  const ratio = FB.boilerplateRatio(FX.microset.shelf_life_clause);
  assert.ok(ratio >= 0 && ratio <= 1, `ratio out of range: ${ratio}`);
});

test('NEGATIVE CONTROL: stripping does not empty a document that is all description', () => {
  const plain = 'Proposed procurement for NSN 6850015748506 SCALE PREVENTION CO: Line 0001 Qty 227 UI BX.';
  assert.strictEqual(FB.stripFarBoilerplate(plain), plain,
    'a notice with no clause text must pass through unchanged');
});

// ─────────────────────────────────────────────────────────────────────────────
// 3 + 4. APPROVED-SOURCE RESTRICTIONS CANNOT PRODUCE A FALSE AUTHORIZATION PASS
// ─────────────────────────────────────────────────────────────────────────────

test('early-signals still reads the approved sources off the real INTEK notice', () => {
  const s = EARLY.earlySignals(intekOpp());
  assert.strictEqual(s.approvedSources.restricted, true);
  assert.deepStrictEqual(s.approvedSources.cages.sort(), ['1UHZ1', '1WAH6']);
});

test('THE DEFECT: feasibility no longer reports ok on a restricted award', () => {
  const a = F.assessFeasibility(intekOpp(), ctx());
  const c = a.checks.approved_source_restriction;
  assert.ok(c, 'the approved_source_restriction check must exist');
  assert.strictEqual(c.status, 'blocked',
    `approved_source_restriction returned ${c.status} — "${c.detail}". On 2026-12-04 the single `
    + 'oem_authorization check returned ok for this exact notice while early-signals returned '
    + 'restricted:true in the same directory');
  assert.match(c.detail, /1UHZ1/, 'the refusal must name the CAGE codes it read');
});

test('the two restrictions are SEPARATE checks and can disagree', () => {
  const a = F.assessFeasibility(intekOpp(), ctx());
  assert.ok(a.checks.approved_source_restriction, 'approved_source_restriction missing');
  assert.ok(a.checks.distributor_authorization, 'distributor_authorization missing');
  assert.notStrictEqual(
    a.checks.approved_source_restriction.status,
    'ok',
    'the Government restriction is unsatisfied on this notice',
  );
  // And the manufacturer question is a DIFFERENT question, unread here rather than passed.
  assert.strictEqual(a.checks.distributor_authorization.status, 'unknown',
    'no authorised-distribution clause is in this notice, which is unread — not permission');
});

test('POSITIVE CONTROL: being a listed source satisfies the restriction', () => {
  const a = F.assessFeasibility(intekOpp(), ctx({ weAreApprovedSource: true }));
  assert.strictEqual(a.checks.approved_source_restriction.status, 'ok',
    'a recorded approved source must satisfy it, or the gate can never be passed');
});

test('POSITIVE CONTROL: traceable supply of a listed source satisfies it', () => {
  const a = F.assessFeasibility(intekOpp(), ctx({ traceableSupplyOf: '1UHZ1' }));
  assert.strictEqual(a.checks.approved_source_restriction.status, 'ok');
});

test('NEGATIVE CONTROL: traceable supply of an UNLISTED cage does NOT satisfy it', () => {
  const a = F.assessFeasibility(intekOpp(), ctx({ traceableSupplyOf: 'ZZZZZ' }));
  assert.strictEqual(a.checks.approved_source_restriction.status, 'blocked',
    'supplying somebody who is not an approved source is not satisfaction');
});

test('NEGATIVE CONTROL: an authorised-distribution clause blocks without a letter', () => {
  const o = intekOpp({
    description: `${FX.intek.description}\nOfferors shall provide a letter of authorization from the manufacturer.`,
  });
  const a = F.assessFeasibility(o, ctx({ weAreApprovedSource: true }));
  assert.strictEqual(a.checks.distributor_authorization.status, 'blocked',
    'the clause is present and no authorization is on record');
  // And satisfying the OTHER restriction did not satisfy this one.
  assert.strictEqual(a.checks.approved_source_restriction.status, 'ok',
    'the two must be independent');
});

test('POSITIVE CONTROL: a recorded OEM authorization satisfies the distributor check', () => {
  const o = intekOpp({
    description: `${FX.intek.description}\nOfferors shall provide a letter of authorization from the manufacturer.`,
  });
  const a = F.assessFeasibility(o, ctx({ oemAuthorizationOnRecord: true }));
  assert.strictEqual(a.checks.distributor_authorization.status, 'ok');
});

// ─────────────────────────────────────────────────────────────────────────────
// 1 + 2. NSN AND OEM IDENTITIES, VERIFIED WITHOUT INVENTING CAS NUMBERS
// ─────────────────────────────────────────────────────────────────────────────

test('the real INTEK notice resolves to a FEDERAL identity', () => {
  const r = PI.requiredIdentityType(intekOpp());
  assert.strictEqual(r.type, 'federal', `got ${r.type}: ${r.because}`);
  assert.strictEqual(r.nsn, '6850-01-574-8506', `got ${r.nsn}`);
});

test('the real Microset part number resolves to an OEM identity', () => {
  const r = PI.requiredIdentityType({ ...microsetOpp(), part_number: 'MSMC265101TH' });
  assert.strictEqual(r.type, 'oem', `got ${r.type}: ${r.because}`);
});

test('a notice with neither is UNRESOLVED, not defaulted to molecule', () => {
  const r = PI.requiredIdentityType({ title: 'Procurement notice', description: 'Supplies.' });
  assert.strictEqual(r.type, 'unresolved',
    'defaulting to the molecule path is how a part-number purchase reaches a guard that wants a CAS');
});

test('THE RULE: a CAS filed against an OEM identity is REFUSED, never used', () => {
  const d = PI.decideOemIdentity({
    manufacturer: 'Microset Products Ltd',
    part_number: 'MSMC265101TH',
    cas_number: '63148-62-9',       // a real silicone CAS — plausible, and still wrong here
  });
  assert.strictEqual(d.decision, 'refuse');
  assert.strictEqual(d.reason, 'cas_on_non_molecule');
});

test('THE RULE: a CAS filed against a FEDERAL identity is REFUSED', () => {
  const d = PI.decideFederalIdentity({ nsn: '6850-01-574-8506', cas_number: '7647-14-5' });
  assert.strictEqual(d.decision, 'refuse');
  assert.strictEqual(d.reason, 'cas_on_non_molecule');
});

test('an allowed OEM identity carries cas_number: null — not absent, not blank', () => {
  const d = PI.decideOemIdentity({ manufacturer: 'Microset Products Ltd', part_number: 'MSMC50101THG' });
  assert.strictEqual(d.decision, 'allow');
  assert.strictEqual(d.identity.cas_number, null,
    'an explicit null states that no CAS applies; an absent key invites one being filled in');
});

test('OEM: a manufacturer without a part number is refused', () => {
  const d = PI.decideOemIdentity({ manufacturer: 'Microset Products Ltd' });
  assert.strictEqual(d.reason, 'part_number_absent');
});

test('OEM: a disputed part number is refused, like a disputed CAS', () => {
  const d = PI.decideOemIdentity(
    { manufacturer: 'Microset Products Ltd', part_number: 'MSMC265101TH' },
    { manufacturer: 'Microset Products Ltd', part_number: 'MSMC50101THG' },
  );
  assert.strictEqual(d.reason, 'part_number_disputed');
});

test('FEDERAL: a well-formed NSN is normalised, and an ill-formed one refused', () => {
  assert.strictEqual(PI.normaliseNsn('6850015748506'), '6850-01-574-8506');
  assert.strictEqual(PI.normaliseNsn('6850-01-574-8506'), '6850-01-574-8506');
  assert.strictEqual(PI.normaliseNsn('685001574850'), null, '12 digits is not an NSN');
  const d = PI.decideFederalIdentity({ nsn: 'not-an-nsn' });
  assert.strictEqual(d.reason, 'nsn_malformed');
});

test('FEDERAL: the real restriction refuses until a source is evidenced', () => {
  const d = PI.decideFederalIdentity({
    nsn: '6850-01-574-8506', cages: ['1UHZ1', '1WAH6'], part_number: 'CHTC-CA-6',
  });
  assert.strictEqual(d.reason, 'approved_source_unsatisfied');
});

test('FEDERAL: a cited specification refuses until conformance is evidenced', () => {
  const d = PI.decideFederalIdentity({
    nsn: '6850-01-574-8506', cages: ['1UHZ1'], we_are_approved_source: true,
    specifications: ['MIL-PRF-32217'],
  });
  assert.strictEqual(d.reason, 'specification_unverified');
});

test('POSITIVE CONTROL: a fully evidenced federal identity is ALLOWED', () => {
  const d = PI.decideFederalIdentity({
    nsn: '6850-01-574-8506', cages: ['1UHZ1'], part_number: 'CHTC-CA-6',
    specifications: ['MIL-PRF-32217'],
    we_are_approved_source: true, spec_conformance_evidence: true,
  });
  assert.strictEqual(d.decision, 'allow', `refused: ${d.because}`);
  assert.strictEqual(d.identity.cas_number, null);
  assert.strictEqual(d.identity.nsn, '6850-01-574-8506');
});

test('MIL-PRF-32217 is read however the parts data renders it', () => {
  // The real rendering, measured on NSN 6850-01-574-8506: "CHTCCA6, CHTC-CA-6, MILPRF32217".
  // No separators. A hyphen-requiring pattern missed it entirely, which meant a cited
  // specification went undetected and specification_unverified never fired — a false pass.
  const specs = PI.specificationsIn('CHTCCA6, CHTC-CA-6, MILPRF32217');
  assert.ok(specs.includes('MIL-PRF-32217'), `got ${JSON.stringify(specs)}`);
});

test('the same spec written three ways compares equal', () => {
  const forms = ['MILPRF32217', 'MIL-PRF-32217', 'mil-prf-32217'];
  const canon = [...new Set(forms.map(PI.canonicaliseSpec))];
  assert.deepStrictEqual(canon, ['MIL-PRF-32217'],
    `three renderings of one spec must collapse to one: ${JSON.stringify(canon)}`);
});

test('NEGATIVE CONTROL: a revision letter is NOT collapsed away', () => {
  assert.notStrictEqual(
    PI.canonicaliseSpec('MIL-PRF-32217A'),
    PI.canonicaliseSpec('MIL-PRF-32217'),
    'MIL-PRF-32217 and MIL-PRF-32217A are different documents; collapsing them would accept '
    + 'conformance evidence for the wrong revision',
  );
});

test('a caller-supplied spec is canonicalised on the same path as a parsed one', () => {
  const d = PI.decideFederalIdentity({
    nsn: '6850-01-574-8506', cages: ['1UHZ1'], we_are_approved_source: true,
    specifications: ['milprf32217'],          // hand-typed, lower case, no hyphens
  });
  assert.strictEqual(d.reason, 'specification_unverified',
    'a hand-typed spec must still demand conformance evidence');
  assert.ok(d.specifications.includes('MIL-PRF-32217'),
    `the refusal must name the canonical spec: ${JSON.stringify(d.specifications)}`);
});

test('a CAGE containing I or O is flagged as a transcription error', () => {
  assert.strictEqual(PI.isCage('1UHZ1'), true);
  assert.strictEqual(PI.isCage('1UHZI'), false, 'I is excluded by convention');
  assert.strictEqual(PI.isCage('1UHZO'), false, 'O is excluded by convention');
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. EXISTING MOLECULAR PROCUREMENT CONTINUES WORKING
// ─────────────────────────────────────────────────────────────────────────────

test('the CAS guard is DELEGATED to, not reimplemented', async () => {
  let called = null;
  const fakeGuard = {
    guardSend: async (_q, rfq) => { called = rfq; return { allow: true, decision: 'allow' }; },
  };
  const d = await PI.decideIdentity(
    { type: 'molecule', filed: { molecule_name: 'Tramadol Hydrochloride', cas_number: '36282-47-0' } },
    { guard: fakeGuard, query: async () => ({ rows: [] }) },
  );
  assert.strictEqual(d.decision, 'allow');
  assert.strictEqual(d.delegated_to, 'rfq-identity-guard');
  assert.ok(called, 'the real guard interface must be the thing called');
  assert.strictEqual(called.cas_number, '36282-47-0', 'the filed facts must pass through unchanged');
});

test('a molecule refusal from the guard is carried through, not softened', async () => {
  const fakeGuard = {
    guardSend: async () => ({ allow: false, reason: 'cas_disputed' }),
  };
  const d = await PI.decideIdentity(
    { type: 'molecule', filed: { molecule_name: 'Tramadol', cas_number: '27203-92-5' } },
    { guard: fakeGuard, query: async () => ({ rows: [] }) },
  );
  assert.strictEqual(d.decision, 'refuse');
  assert.strictEqual(d.reason, 'cas_disputed', 'the guard\'s own reason must survive the dispatcher');
});

test('the CAS guard module is untouched by this package', () => {
  const guard = require('../procurement/rfq-identity-guard');
  for (const k of ['GUARD_VERSION', 'DECISIONS', 'CAS_CLASSES', 'REFUSAL_REASONS',
    'classifyFiledCas', 'decide', 'persist', 'guardSend']) {
    assert.ok(k in guard, `rfq-identity-guard no longer exports ${k}`);
  }
  assert.ok(guard.REFUSAL_REASONS.includes('cas_disputed'),
    'the CAS guard\'s own refusal vocabulary must be intact');
});

// ─────────────────────────────────────────────────────────────────────────────
// 6 (directive item). RESPONSE DEADLINE, SUPPLIER LEAD TIME, DELIVERY DEADLINE
// ─────────────────────────────────────────────────────────────────────────────

test('THE DEFECT: 334 DAYS ADO is read off the real INTEK notice', () => {
  const t = DT.readDeliveryTerms(intekOpp());
  assert.ok(t, 'the delivery requirement must be read');
  assert.strictEqual(t.days, 334, `got ${t.days}`);
  assert.strictEqual(t.countedFrom, 'order');
});

test('THE DEFECT: a tight response window is NOT reported as a lead-time problem', () => {
  const a = F.assessFeasibility(intekOpp(), ctx());
  const lead = a.checks.fulfilment_lead_time;
  assert.doesNotMatch(lead.detail, /day\(s\) to respond/,
    `fulfilment_lead_time said "${lead.detail}" — on 2026-12-04 it reported "7 day(s) to respond — `
    + 'too little to establish a supply route" about a 334-day delivery window');
  assert.ok(a.checks.response_window, 'the response deadline must have its own check');
});

test('contract delivery and the bid deadline are independent', () => {
  const far = DT.timeline({
    responseDeadline: '2026-12-06',          // two days
    contractDelivery: { days: 334, dayKind: 'calendar', countedFrom: 'order', basis: 'ADO' },
    supplierLeadDays: 60,
    today: TODAY,
  });
  assert.strictEqual(far.response.status, 'very_tight');
  assert.strictEqual(far.delivery.status, 'ok',
    'a 60-day lead time inside a 334-day window is feasible however tight the bid deadline is');
});

test('NEGATIVE CONTROL: a lead time exceeding the window IS blocked', () => {
  const t = DT.timeline({
    responseDeadline: '2027-06-01',           // plenty of time to bid
    contractDelivery: { days: 14, dayKind: 'work', countedFrom: 'award', basis: '14 Work Days' },
    supplierLeadDays: 90,
    today: TODAY,
  });
  assert.strictEqual(t.response.status, 'open');
  assert.strictEqual(t.delivery.status, 'blocked', 'a long lead time in a short window must block');
});

test('an unstated delivery window is unknown, never urgent', () => {
  const t = DT.timeline({ responseDeadline: '2026-12-20', contractDelivery: null, supplierLeadDays: 10, today: TODAY });
  assert.strictEqual(t.delivery.status, 'unknown');
  assert.match(t.delivery.because, /NOT urgency/);
});

test('14 work days is read off the real Microset delivery schedule', () => {
  const t = DT.readDeliveryTerms(microsetOpp());
  assert.ok(t, 'the Microset delivery requirement must be read');
  assert.strictEqual(t.dayKind, 'work', `got ${t.dayKind}`);
  assert.strictEqual(t.days, 14, `got ${t.days}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. MISSING COST COMPONENTS CANNOT PRODUCE A MISLEADING PROFITABILITY VERDICT
// ─────────────────────────────────────────────────────────────────────────────

test('a goods-only quote yields NO margin number', () => {
  const landed = LC.landedCost({ unit_cost: 80, quantity: 250 });   // no freight, no duties
  assert.strictEqual(landed.complete, false);
  const gm = LC.grossMargin({ award_value: 31200, landed });
  assert.strictEqual(gm.status, 'unknown');
  assert.strictEqual(gm.expected_margin, null, 'a partial cost must not produce a margin at any confidence');
  assert.strictEqual(gm.basis, 'awarded_contract');
  assert.strictEqual(gm.is_realized, false, 'an award value is an obligation, not money received');
  assert.ok(gm.missing.includes('freight'), `missing did not name freight: ${gm.missing}`);
});

test('POSITIVE CONTROL: a complete landed cost DOES produce a margin', () => {
  const landed = LC.landedCost(
    { unit_cost: 80, quantity: 250, freight: 2400, duties: 0, packaging: 350, other_direct: 0 },
    { applicable: ['duties', 'packaging'] },
  );
  assert.strictEqual(landed.complete, true, landed.because);
  const gm = LC.grossMargin({ award_value: 31200, landed });
  assert.strictEqual(gm.status, 'ok');
  assert.ok(gm.expected_margin > 0 && gm.expected_margin < 1, `margin out of range: ${gm.expected_margin}`);
  assert.strictEqual(gm.is_realized, false);
  assert.ok(!('margin' in gm), 'a bare `margin` is the field name that lets a forecast read as fact');
  assert.strictEqual(gm.landed_total, 80 * 250 + 2400 + 350);
});

test('freight: 0 is EVIDENCE; freight absent is not', () => {
  const withZero = LC.landedCost({ unit_cost: 10, quantity: 5, freight: 0 }, { applicable: [] });
  assert.strictEqual(withZero.complete, true, 'an asserted zero is a value');
  const without = LC.landedCost({ unit_cost: 10, quantity: 5 }, { applicable: [] });
  assert.strictEqual(without.complete, false, 'an absent component must never default to zero');
});

test('a negative margin is BLOCKED, not merely reported', () => {
  const landed = LC.landedCost(
    { unit_cost: 200, quantity: 250, freight: 5000, duties: 0, packaging: 0, other_direct: 0 },
    { applicable: ['duties', 'packaging'] },
  );
  const gm = LC.grossMargin({ award_value: 31200, landed });
  assert.strictEqual(gm.status, 'blocked', `got ${gm.status} on a loss-making landed cost`);
});

test('distributor list pricing is not an award value', () => {
  const landed = LC.landedCost(
    { unit_cost: 60, quantity: 250, freight: 1000, duties: 0, packaging: 0, other_direct: 0 },
    { applicable: ['duties', 'packaging'] },
  );
  const gm = LC.grossMargin({ award_value: null, landed });
  assert.strictEqual(gm.status, 'unknown');
  assert.match(gm.because, /list pricing is NOT an award value/i);
});

// ─────────────────────────────────────────────────────────────────────────────
// 1 (verification). MISSING SUPPLIER EVIDENCE PREVENTS COMMERCIAL QUALIFICATION
// ─────────────────────────────────────────────────────────────────────────────

test('with no supplier quote, neither real opportunity can qualify', () => {
  for (const opp of [microsetOpp(), intekOpp()]) {
    const a = F.assessFeasibility(opp, ctx());
    assert.notStrictEqual(a.verdict, 'FEASIBLE',
      `${opp.solicitation_number} reached ${a.verdict} with no supplier quote on record`);
    assert.strictEqual(a.checks.estimated_gross_margin.status, 'unknown');
    assert.strictEqual(a.checks.estimated_gross_margin.value, null,
      'no margin number may exist without a quote');
  }
});

test('the module never returns FEASIBLE — the strongest verdict is UNPROVEN', () => {
  const a = F.assessFeasibility(microsetOpp(), ctx({
    weAreApprovedSource: true, oemAuthorizationOnRecord: true,
  }));
  assert.ok(['UNPROVEN', 'NOT_FEASIBLE'].includes(a.verdict), `got ${a.verdict}`);
});

// ─────────────────────────────────────────────────────────────────────────────
// 7 (verification). GENUINE AND SYNTHETIC EVIDENCE REMAIN SEPARATED
// ─────────────────────────────────────────────────────────────────────────────

test('bid-workflow still distinguishes real_registry from fixture', () => {
  const B = require('./bid-workflow');
  assert.strictEqual(B.REAL, 'real_registry');
  assert.strictEqual(B.FIXTURE, 'fixture');
  assert.notStrictEqual(B.REAL, B.FIXTURE, 'the distinction must not collapse');
});

test('the fixture declares its own provenance', () => {
  assert.ok(FX._provenance, 'a regression fixture of real federal text must say where it came from');
  assert.strictEqual(FX._provenance.retrieved, '2026-12-04');
  assert.match(FX._provenance.source, /sam\.gov/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. assessAll's OPTIONAL NARROWING — it may narrow, and must never widen
//
// Added because the absence of this made the lifecycle undemonstrable: assessAll wrote an
// assessment for every current opportunity in the company, a verification may only write to rows
// it created, so the assessment stage could not run on a real board — and with no assessment the
// proposal route correctly refuses with NOT_ASSESSED. The parameter narrows only. These tests use
// an injected query function and need no database, so they assert the SQL and the parameters
// directly rather than inferring intent from a result.
// ─────────────────────────────────────────────────────────────────────────────

const TRACKER = require('./opportunity-tracker');

/** Captures the SELECT assessAll issues, and returns no rows so nothing is written. */
function spyQuery() {
  const calls = [];
  const q = async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; };
  q.calls = calls;
  return q;
}
const BASE = { companyId: 'co-x', assessedBy: 'tester', capabilities: [], evidenceBasis: 'fixture' };

test('assessAll narrows to the given ids, and still scopes to the company', async () => {
  const q = spyQuery();
  await TRACKER.assessAll(q, { ...BASE, opportunityIds: ['opp-a', 'opp-b'] });
  const { sql, params } = q.calls[0];
  assert.match(sql, /AND id = ANY\(\$2\)/, 'the id filter must be present');
  assert.match(sql, /company_id = \$1/, 'company scope must survive narrowing');
  assert.match(sql, /is_current/, 'the current-version filter must survive narrowing');
  assert.deepStrictEqual(params, ['co-x', ['opp-a', 'opp-b']]);
});

test('assessAll without ids is byte-for-byte the previous behaviour', async () => {
  const q = spyQuery();
  await TRACKER.assessAll(q, { ...BASE });
  const { sql, params } = q.calls[0];
  assert.doesNotMatch(sql, /id = ANY/, 'no id filter when none was asked for');
  assert.deepStrictEqual(params, ['co-x'], 'one parameter only, exactly as before');
});

// ─────────────────────────────────────────────────────────────────────────────
// AN EXPLICIT FILTER THAT IS EMPTY OR MALFORMED MUST REFUSE, NOT SWEEP.
//
// The earlier version of these two tests asserted the OPPOSITE — that a bad filter was ignored and
// the run fell back to company-wide. That was wrong, and wrong in the expensive direction: assessAll
// WRITES one assessment row per opportunity, so "ignored" meant a caller whose filter came back
// empty silently assessed the entire company. The tests encoded the defect, so they are inverted
// here rather than extended.
//
// Each case asserts BOTH that it throws AND that no query was issued — a refusal that still ran the
// SELECT would mean the sweep happened and the error arrived afterwards.
// ─────────────────────────────────────────────────────────────────────────────

test('an EXPLICIT empty id list is refused, and no query is issued', async () => {
  const q = spyQuery();
  await assert.rejects(
    () => TRACKER.assessAll(q, { ...BASE, opportunityIds: [] }),
    /non-empty array|company-wide sweep/,
  );
  assert.equal(q.calls.length, 0, 'it must refuse BEFORE selecting — otherwise the sweep already ran');
});

test('a malformed opportunityIds is refused rather than interpolated or ignored', async () => {
  for (const bad of ['opp-a', 42, {}, null, true, [''], ['opp-a', ''], ['opp-a', 42], ['opp-a', null], [[]]]) {
    const q = spyQuery();
    await assert.rejects(
      () => TRACKER.assessAll(q, { ...BASE, opportunityIds: bad }),
      /non-empty array|company-wide sweep/,
      `should have refused: ${JSON.stringify(bad)}`,
    );
    assert.equal(q.calls.length, 0, `no query may be issued for ${JSON.stringify(bad)}`);
  }
});

test('the refusal says why, so a caller is not tempted to pass [] again', async () => {
  await assert.rejects(
    () => TRACKER.assessAll(spyQuery(), { ...BASE, opportunityIds: [] }),
    (e) => /WRITES/.test(e.message) && /Omit the key/.test(e.message),
    'the message must name the consequence and the correct way to ask for a sweep',
  );
});

test('a sweep is still reachable — by omitting the key, which is the documented route', async () => {
  const q = spyQuery();
  await TRACKER.assessAll(q, { ...BASE });               // no opportunityIds key at all
  assert.doesNotMatch(q.calls[0].sql, /id = ANY/);
  assert.deepStrictEqual(q.calls[0].params, ['co-x']);
});

// ── AN EXPLICIT `undefined` IS A SUPPLIED FILTER, NOT AN ABSENT ONE ──────────
//
// THIS TEST PREVIOUSLY ASSERTED THE OPPOSITE, and it was wrong. It read "an explicitly undefined
// key is treated as absent, so spread callers still sweep", justified by
// `{ ...opts, opportunityIds: undefined }` being a normal shape when options are built
// conditionally.
//
// That shape is normal. It is also exactly what a missed `await`, a typo'd property name, or an
// absent map entry produces — and none of those look like an error at the call site. The two cases
// are indistinguishable by value, so the question has to be whether the caller WROTE the key, and
// the tie has to break toward refusing: this function writes one assessment row per opportunity, so
// the cost of guessing wrong is rows against every opportunity in the company under an `assessed_by`
// that never asked for them. A caller genuinely building options conditionally can build the OBJECT
// conditionally, which costs one line and says what it means.
test('an explicitly undefined filter REFUSES and does not sweep', async () => {
  const q = spyQuery();
  await assert.rejects(
    () => TRACKER.assessAll(q, { ...BASE, opportunityIds: undefined }),
    /supplied but is not a non-empty array/,
  );
  // A refusal that still ran the SELECT would mean the sweep happened.
  assert.strictEqual(q.calls.length, 0);
});

test('an explicitly null filter REFUSES and does not sweep', async () => {
  const q = spyQuery();
  await assert.rejects(
    () => TRACKER.assessAll(q, { ...BASE, opportunityIds: null }),
    /supplied but is not a non-empty array/,
  );
  assert.strictEqual(q.calls.length, 0);
});

test('an omitted key and a supplied-undefined key have DISTINCT behaviour', async () => {
  // The whole point. Same resulting VALUE for `opportunityIds`; opposite outcomes, because the
  // difference that matters is in the caller's code, not in the value.
  const omitted = spyQuery();
  await TRACKER.assessAll(omitted, { ...BASE });
  assert.strictEqual(omitted.calls.length, 1);
  assert.doesNotMatch(omitted.calls[0].sql, /id = ANY/);

  const supplied = spyQuery();
  await assert.rejects(() => TRACKER.assessAll(supplied, { ...BASE, opportunityIds: undefined }));
  assert.strictEqual(supplied.calls.length, 0);
});

test('a key present on the prototype is not a supplied filter', async () => {
  // `hasOwnProperty.call` rather than `'opportunityIds' in args`: an options object whose prototype
  // happens to carry the name must not be read as the caller having asked to narrow.
  const proto = { opportunityIds: ['opp-a'] };
  const q = spyQuery();
  await TRACKER.assessAll(q, Object.assign(Object.create(proto), BASE));
  assert.strictEqual(q.calls.length, 1);
  assert.doesNotMatch(q.calls[0].sql, /id = ANY/);
  assert.deepStrictEqual(q.calls[0].params, ['co-x']);
});

test('narrowing did NOT weaken the evidenceBasis requirement', async () => {
  await assert.rejects(
    () => TRACKER.assessAll(spyQuery(), { companyId: 'co-x', assessedBy: 't', capabilities: [], opportunityIds: ['opp-a'] }),
    /evidenceBasis/,
    'a default basis is still refused, narrowed or not',
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// PROJECTED PROFITABILITY — the question that is answerable BEFORE submitting.
//
// grossMargin needs an AWARD VALUE, which does not exist until after an award, so "no margin yet"
// was the correct and permanent answer right up to the moment of submission. A bid could be
// assembled, approved and submitted with nobody having computed whether it made money.
//
// These assert the projection AND that it can never be confused with realized profit, which is the
// failure mode that keeps recurring here: published list pricing arriving as "contract value".
// ─────────────────────────────────────────────────────────────────────────────

const BIDW = require('./bid-workflow');

const completeLanded = () => LC.landedCost(
  { unit_cost: 80, quantity: 10, freight: 150, duties: 60, packaging: 40 },
  { applicable: ['duties', 'packaging'] },
);

test('a complete landed cost and a proposed bid price yield a projected profit and margin', () => {
  const landed = completeLanded();
  assert.equal(landed.complete, true, 'precondition: the landed cost must be complete');
  const p = LC.projectedProfit({ bid_price: 1500, landed });
  assert.equal(p.status, 'ok');
  // 80*10 + 150 + 60 + 40 = 1050. 1500 - 1050 = 450. 450/1500 = 0.30
  assert.equal(p.landed_total, 1050);
  assert.equal(p.projected_gross_profit, 450);
  assert.equal(Number(p.projected_margin.toFixed(4)), 0.3);
});

test('a PARTIAL landed cost yields no projection at all, not a smaller one', () => {
  const partial = LC.landedCost({ unit_cost: 80, quantity: 10 });   // no freight
  assert.equal(partial.complete, false, 'precondition: this landed cost is incomplete');
  const p = LC.projectedProfit({ bid_price: 1500, landed: partial });
  assert.equal(p.status, 'unknown');
  assert.equal(p.projected_gross_profit, null, 'a number here would overstate profit');
  assert.equal(p.projected_margin, null);
  assert.match(p.because, /not subtracted/);
});

test('no proposed bid price yields no projection — and says a list price is not one', () => {
  for (const price of [undefined, null, 0, -5, '', 'tbd']) {
    const p = LC.projectedProfit({ bid_price: price, landed: completeLanded() });
    assert.equal(p.status, 'unknown', `should be unknown for ${JSON.stringify(price)}`);
    assert.equal(p.projected_gross_profit, null);
    assert.deepStrictEqual(p.missing, ['bid_price']);
  }
});

test('a bid at or below landed cost is BLOCKED, not merely a thin margin', () => {
  for (const price of [1050, 1000, 1]) {
    const p = LC.projectedProfit({ bid_price: price, landed: completeLanded() });
    assert.equal(p.status, 'blocked', `${price} is at or below a landed cost of 1050`);
    assert.ok(p.projected_gross_profit <= 0);
    assert.match(p.because, /at or below|projected loss/);
  }
});

test('a projection is never shaped like a realized margin — the fields do not collide', () => {
  const landed = completeLanded();
  const proj = LC.projectedProfit({ bid_price: 1500, landed });
  const real = LC.grossMargin({ award_value: 1500, landed });
  // The arithmetic is deliberately identical; the LABELLING is what must differ.
  assert.equal(proj.basis, 'proposed_bid');
  assert.equal(proj.is_realized, false);
  assert.ok(!('margin' in proj), 'a projection must not expose the realized field name `margin`');
  assert.ok(!('projected_margin' in real), 'a realized margin must not expose a projected field');
  assert.ok(!('projected_gross_profit' in real));
  assert.match(proj.because, /PROJECTION, not an award/);
  assert.match(real.because, /award value/);
});

test('an award value is NOT accepted as a stand-in for a proposed bid price', () => {
  // Passing the award-shaped key alone must leave the projection unknown, rather than quietly
  // projecting off a number that describes a different thing.
  const p = LC.projectedProfit({ award_value: 1500, landed: completeLanded() });
  assert.equal(p.status, 'unknown');
  assert.deepStrictEqual(p.missing, ['bid_price']);
});

test('canSubmit REFUSES a proposal with no projected profitability', () => {
  const r = BIDW.canSubmit(
    { id: 'prop-1', state: 'approved', evidence_basis: 'real_registry' },
    { submittedBy: 'naren', method: 'piee' },
  );
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NO_PROJECTED_PROFIT');
  assert.match(r.because, /projected gross profit and margin must exist and be positive/);
});

test('canSubmit REFUSES when the projection is blocked or unknown', () => {
  const landed = completeLanded();
  for (const projected of [
    LC.projectedProfit({ bid_price: 1000, landed }),                                 // blocked
    LC.projectedProfit({ bid_price: 1500, landed: LC.landedCost({ unit_cost: 1 }) }), // unknown
  ]) {
    const r = BIDW.canSubmit(
      { id: 'prop-1', state: 'approved', evidence_basis: 'real_registry' },
      { submittedBy: 'naren', method: 'piee', projected },
    );
    assert.equal(r.ok, false, `status ${projected.status} must refuse`);
    assert.equal(r.code, 'NO_PROJECTED_PROFIT');
  }
});

test('canSubmit allows it once the projection is positive — and the FIXTURE bar still wins', () => {
  const projected = LC.projectedProfit({ bid_price: 1500, landed: completeLanded() });
  assert.equal(projected.status, 'ok');
  assert.equal(BIDW.canSubmit(
    { id: 'prop-1', state: 'approved', evidence_basis: 'real_registry' },
    { submittedBy: 'naren', method: 'piee', projected },
  ).ok, true);
  // A profitable projection must not buy a fixture proposal a way through.
  const fx = BIDW.canSubmit(
    { id: 'prop-2', state: 'approved', evidence_basis: 'fixture' },
    { submittedBy: 'naren', method: 'piee', projected },
  );
  assert.equal(fx.ok, false);
  assert.equal(fx.code, 'FIXTURE', 'the fixture bar is checked before profitability, and still holds');
});
