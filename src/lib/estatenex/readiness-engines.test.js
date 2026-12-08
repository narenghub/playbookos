'use strict';
// Founder Directive 006 §6, §7, §9, §10 — the deterministic engines. Figures hand-computed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { reviewValuation, ValuationInputError } = require('./valuation');
const { estimateRenovation, blankScope, RenovationInputError, CATEGORIES } = require('./renovation');
const { scoreOpportunity, ScoringInputError, DEFAULT_WEIGHTS } = require('./scoring');
const { compareStrategies } = require('./strategies');

const SUBJECT = { living_sqft: 1280, year_built: 1962, condition: 'unrenovated', property_class: 'RES' };
const RATES = { size_per_sqft: 50, age_per_year: 500, condition_step: 20000 };
const COMPS = [
  { id: 1, price: 140000, sale_date: '2026-02-12', living_sqft: 1512, year_built: 1955, condition: 'average', arms_length: 'verified_arms_length', arms_length_basis: 'fixture: listing history', included: true, property_class: 'RES', distance_miles: 0.21 },
  { id: 2, price: 182900, sale_date: '2026-07-14', living_sqft: 1125, year_built: 1960, condition: 'renovated', arms_length: 'verified_arms_length', arms_length_basis: 'fixture', included: true, property_class: 'RES', distance_miles: 0.26 },
  { id: 3, price: 110000, sale_date: '2026-05-26', living_sqft: 1094, year_built: 1950, condition: 'unrenovated', arms_length: 'verified_arms_length', arms_length_basis: 'fixture', included: true, property_class: 'RES', distance_miles: 0.28 },
  { id: 4, price: 92000, sale_date: '2026-07-15', living_sqft: 1214, year_built: 1955, condition: 'unrenovated', arms_length: 'not_arms_length', arms_length_basis: 'fixture', included: false, exclusion_reason: 'transfer from a lender (REO)', property_class: 'RES', distance_miles: 0.23 },
];
const VAL = { today: '2026-12-07', subject: SUBJECT, target: 'after_repair', reviewer: 'Fixture Reviewer', rates: RATES, comps: COMPS };

test('valuation: size, age and condition adjustments line by line; quartile scenarios', () => {
  const v = reviewValuation(VAL);
  assert.equal(v.status, 'reviewed');
  assert.deepEqual(v.comps.map((c) => c.adjusted_price), [151900, 191650, 165300, 92000 + (1280 - 1214) * 50 + 7 * 500 + 2 * 20000]);
  assert.deepEqual(v.comps[0].adjustments, { size: -11600, age: 3500, condition: 20000 });
  assert.deepEqual(v.scenarios, { conservative: 158600, base: 165300, optimistic: 178475 });
  assert.equal(v.included, 3);
});

test('valuation: anything short of three verified, reviewed comparables stays preliminary', () => {
  const unknownArms = reviewValuation({ ...VAL, comps: COMPS.map((c, i) => (i === 0 ? { ...c, arms_length: 'unknown' } : c)) });
  assert.equal(unknownArms.status, 'preliminary');
  assert.ok(unknownArms.not_reviewed_because.some((w) => /not verified as arm's length/.test(w)));
  assert.equal(reviewValuation({ ...VAL, reviewer: '' }).status, 'preliminary');
  assert.equal(reviewValuation({ ...VAL, rates: { ...RATES, age_per_year: undefined } }).status, 'preliminary');
  assert.equal(reviewValuation({ ...VAL, comps: COMPS.slice(1) }).status, 'preliminary');
  assert.equal(reviewValuation({ ...VAL, target: 'as_is', subject: { ...SUBJECT, condition: undefined } }).status, 'preliminary', 'as-is needs the subject condition');
});

test('valuation: refuses an included non-arm\'s-length sale, an unexplained exclusion, an unsupported verification, and distress inputs', () => {
  assert.throws(() => reviewValuation({ ...VAL, comps: [{ ...COMPS[3], included: true }] }), ValuationInputError);
  assert.throws(() => reviewValuation({ ...VAL, comps: [{ ...COMPS[0], included: false }] }), ValuationInputError);
  assert.throws(() => reviewValuation({ ...VAL, comps: [{ ...COMPS[0], arms_length_basis: '' }] }), ValuationInputError);
  assert.throws(() => reviewValuation({ ...VAL, days_to_sale: 30 }), ValuationInputError);
});

test('renovation: every category starts at "to inspect"; an incomplete scope is a floor, never a cost', () => {
  assert.equal(blankScope().length, CATEGORIES.length);
  assert.ok(blankScope().every((i) => i.status === 'to_inspect'));
  const r = estimateRenovation({ basis: 'screening', cost_book_ref: 'FX book 1', items: [{ category: 'painting', status: 'in_scope', quantity: 1280, unit: 'sqft', unit_cost_cents: 300 }] });
  assert.equal(r.status, 'incomplete');
  assert.equal(r.subtotal_cents, 384000);
  assert.equal(r.contingency_cents, 57600);           // 15% default
  assert.match(r.total_meaning, /floor/);
  assert.equal(r.pending_inspection.length, CATEGORIES.length - 1);
});

test('renovation: a complete inspected scope needs quote references; defects are never inferred', () => {
  const all = CATEGORIES.map((category) => ({ category, status: 'not_needed' }));
  all[0] = { category: 'roofing', status: 'in_scope', labor_cents: 400000, materials_cents: 350000, quote_ref: 'FX-Q1' };
  const ok = estimateRenovation({ basis: 'inspected', items: all, contingency_bps: 1000 });
  assert.equal(ok.status, 'complete'); assert.equal(ok.total_cents, 825000);
  all[0] = { ...all[0], quote_ref: undefined };
  assert.equal(estimateRenovation({ basis: 'inspected', items: all }).status, 'invalid');
  for (const k of ['year_built', 'age', 'foreclosure_status']) assert.throws(() => estimateRenovation({ basis: 'screening', items: [], [k]: 1 }), RenovationInputError);
  assert.equal(estimateRenovation({ basis: 'screening', items: [{ category: 'other', status: 'to_inspect', note: 'garage door' }] }).status, 'incomplete', 'ordinary words like "garage" are fine');
});

test('scoring: weights must total 100; missing evidence lowers confidence; gates hold the recommendation', () => {
  assert.throws(() => scoreOpportunity({ weights: { ...DEFAULT_WEIGHTS, profitability: 30 } }), ScoringInputError);
  const s = scoreOpportunity({ components: { profitability: { conservative_profit_cents: 3000000, min_profit_cents: 3000000 },
    capital_affordability: { cash_required_cents: 10000000, available_capital_cents: 15000000 } }, gates: { legal: 'pass', title: 'pass', compliance: 'pass', capital: 'pass' } });
  assert.equal(s.components.profitability.points, 12.5);
  assert.equal(s.components.capital_affordability.points, 6.7);
  assert.equal(s.confidence_pct, 45);
  assert.equal(s.recommendation, 'research_further');
  const strong = scoreOpportunity({ components: { profitability: { conservative_profit_cents: 6000000, min_profit_cents: 3000000 },
    capital_affordability: { cash_required_cents: 0, available_capital_cents: 1 }, valuation_evidence: { status: 'reviewed', included: 5, spread_bps: 1000 },
    renovation_feasibility: { status: 'complete', basis: 'inspected', total_cents: 1, max_cents: 2 }, ownership_title_readiness: { owner_verified: true, title_commitment: true },
    local_resale_demand: { recorded_sales_12m_half_mile: 20 }, operational_proximity: { miles_from_base: 0 } }, gates: { legal: 'pass', title: 'pass', compliance: 'unknown', capital: 'pass' } });
  assert.equal(strong.score, 100);
  assert.equal(strong.recommendation, 'research_further', 'a perfect score is held by one open gate');
  assert.equal(scoreOpportunity({ components: {}, gates: { legal: 'fail' } }).recommendation, 'reject_or_defer');
  assert.throws(() => scoreOpportunity({ components: { profitability: { days_to_sale: 10 } } }), ScoringInputError);
});

test('strategies: A computed at the conservative value with a downside; B and C held without legal basis or rent', () => {
  const v = reviewValuation(VAL);
  const reno = estimateRenovation({ basis: 'screening', cost_book_ref: 'FX', items: CATEGORIES.map((category) => ({ category, status: category === 'kitchen' ? 'in_scope' : 'not_needed', quantity: 1, unit_cost_cents: 2000000 })) });
  const r = compareStrategies({ valuation: v, as_is_value_cents: 5000000, renovation: reno, min_profit_cents: 3000000, available_capital_cents: 15000000,
    costs: { holding_months: 4, holding_cost_monthly_cents: 150000, financing_cost_cents: 0, acquisition_closing_cents: 300000, resale_cost_bps: 700 } });
  // conservative ARV 158,600: costs 23,000 reno + 6,000 holding + 3,000 closing + 11,102 resale = 43,102; MAO = 158,600 − 43,102 − 30,000 = 85,498
  assert.equal(r.A.max_offer_cents, 8549800);
  assert.equal(r.A.downside.max_offer_cents, 8549800 - 575000 - 450000);
  assert.equal(r.B.status, 'held'); assert.equal(r.C.status, 'held');
  assert.equal(r.D.verdict, 'continue research');
});
