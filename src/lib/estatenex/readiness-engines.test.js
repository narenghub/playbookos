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
  // combined downside (Directive 012 §1): ARV 142,740 (−10%); renovation 28,750 (+25%); 7 months 10,500; closing 3,000;
  // resale 7% of 142,740 = 9,991.80; floor 10,000 → 142,740 − 28,750 − 10,500 − 3,000 − 9,991.80 − 10,000 = 80,498.20
  assert.equal(r.A.downside.max_offer_cents, 8049820);
  assert.equal(r.A.policy_max_offer_cents, 8049820); assert.equal(r.A.binding, 'combined downside');
  assert.equal(r.B.status, 'held'); assert.equal(r.C.status, 'held');
  assert.equal(r.D.verdict, 'continue research');
});

test('capital screen: a ceiling is never a price; no assessment-implied signal (Directive 008 §6)', () => {
  const { capitalScreen } = require('./readiness');
  const A = (mao, cash) => ({ strategies: { A: { max_offer_cents: mao, cash_required_cents: cash, downside: { max_offer_cents: mao - 1500000 } } } });
  assert.equal(capitalScreen(A(3600000, 8625000)).status, 'below_band');
  const ok = capitalScreen(A(11842125, 16867125));
  assert.equal(ok.status, 'compatible'); assert.equal(ok.price_basis, 'ceiling — not a price'); assert.equal(ok.concurrent_at_max, 1);
  assert.ok(!('discount_to_assessor_implied_pct' in ok) && !('assessor_implied_cents' in ok));
  assert.equal(capitalScreen(A(18015000, 25000000)).status, 'above_capital');
});

test('capital plan per property: cash and financed scenarios, hand-computed (Directive 008 §6)', () => {
  const { capitalPlan } = require('./readiness');
  const p = capitalPlan({ price_cents: 10000000, price_basis: 'asking price', arv_cents: 20000000, renovation_cents: 4000000, contingency_bps: 1000,
    holding_months: 4, holding_monthly_cents: 150000, closing_cents: 300000, resale_bps: 700,
    financing: { ltc_bps: 8500, ltv_arv_bps: 7000, rate_bps: 1200, points_bps: 200, fees_cents: 150000, source: 'fixture terms' } });
  // cash: 100,000 + 40,000 + 4,000 + 3,000 + 6,000 = 153,000; resale 14,000; profit 200,000 − 14,000 − 153,000 = 33,000
  assert.deepEqual(p.base.cash, { cash_required_cents: 15300000, total_cost_cents: 16700000, profit_cents: 3300000 });
  // loan = min(85% × 140,000 = 119,000, 70% × 200,000 = 140,000) = 119,000; points 2,380; interest 119,000 × 12% × 4/12 = 4,760
  assert.equal(p.base.financed.loan_cents, 11900000); assert.equal(p.base.financed.points_cents, 238000); assert.equal(p.base.financed.interest_cents, 476000);
  // cost 153,000 + 2,380 + 1,500 + 4,760 = 161,640; cash 161,640 − 119,000 = 42,640; profit 200,000 − 14,000 − 161,640 = 24,360
  assert.equal(p.base.financed.cash_required_cents, 4264000); assert.equal(p.base.financed.profit_cents, 2436000);
  assert.equal(p.meets_min_profit, true);
  // combined downside: resale 180,000 (−10%), renovation 50,000 (+25%), 7 months —
  // cash profit 180,000 − 12,600 − (100,000 + 50,000 + 5,000 + 3,000 + 10,500) = −1,100
  assert.equal(p.downside.cash.profit_cents, -110000);
});

test('financed maximum offer is solved independently and is consistent with the financed capital plan (Directive 009 §5)', () => {
  const { financedMaxOffer, capitalPlan } = require('./readiness');
  const terms = { ltc_bps: 8500, ltv_arv_bps: 8000, rate_bps: 1350, points_bps: 250, fees_cents: 150000, source: 'fixture' };
  const base = { arv_cents: 21362500, renovation_cents: 3750000, contingency_bps: 1000, holding_months: 4, holding_monthly_cents: 150000, closing_cents: 300000, resale_bps: 700 };
  const r = financedMaxOffer({ ...base, min_profit_cents: 3000000, financing: terms });
  assert.equal(r.binding, 'loan-to-cost');
  // At that price the financed profit is the minimum (to within a dollar of rounding), and a dollar more misses it.
  const at = capitalPlan({ ...base, price_cents: r.max_offer_cents, price_basis: 'x', financing: terms }).base.financed.profit_cents;
  assert.ok(at >= 3000000 - 100 && at <= 3000000 + 100, `profit at the financed ceiling ${at}`);
  assert.ok(r.max_offer_cents < 11842125, 'financed ceiling is below the cash ceiling for the same property');
  // a tight value cap switches regime
  const capped = financedMaxOffer({ ...base, min_profit_cents: 3000000, financing: { ...terms, ltv_arv_bps: 3000 } });
  assert.equal(capped.binding, 'value cap');
  assert.equal(financedMaxOffer({ ...base, arv_cents: 5000000, min_profit_cents: 3000000, financing: terms }), null);
});

test('financed capital plan counts draw float, draw fees and a liquidity reserve (Directive 010 §5)', () => {
  const { capitalPlan, financedMaxOffer } = require('./readiness');
  const terms = { ltc_bps: 8500, ltv_arv_bps: 8000, rate_bps: 1200, points_bps: 200, fees_cents: 100000, draws: 4, draw_fee_cents: 25000, reserve_months: 6, source: 'fixture' };
  const p = capitalPlan({ price_cents: 10000000, price_basis: 'x', arv_cents: 20000000, renovation_cents: 4000000, contingency_bps: 1000,
    holding_months: 4, holding_monthly_cents: 150000, closing_cents: 300000, resale_bps: 700, financing: terms }).base.financed;
  // loan min(85% × 140,000, 80% × 200,000) = 119,000; points 2,380; interest 119,000 × 12% × 4/12 = 4,760
  assert.equal(p.loan_cents, 11900000); assert.equal(p.points_cents, 238000); assert.equal(p.interest_cents, 476000);
  // 85,000 advanced at closing, 34,000 held back for renovation draws; 4 draws × $250
  assert.equal(p.purchase_advance_cents, 8500000); assert.equal(p.renovation_holdback_cents, 3400000); assert.equal(p.draw_fees_cents, 100000);
  // at closing: 100,000 + 3,000 + 2,380 + 1,000 − 85,000 = 21,380
  assert.equal(p.cash_at_closing_cents, 2138000);
  // all-in cost 153,000 + 2,380 + 1,000 + 1,000 + 4,760 = 162,140; own cash 43,140; one tranche in arrears 8,500 → peak 51,640
  assert.equal(p.cash_required_cents, 4314000); assert.equal(p.draw_float_cents, 850000); assert.equal(p.peak_cash_cents, 5164000);
  // reserve: six months of interest, 1,190 × 6 = 7,140 → capital needed 58,780; profit 200,000 − 14,000 − 162,140 = 23,860
  assert.equal(p.liquidity_reserve_cents, 714000); assert.equal(p.capital_needed_cents, 5878000); assert.equal(p.profit_cents, 2386000);
  // the financed ceiling includes the draw fees: profit at it is still the minimum
  const base = { arv_cents: 20000000, renovation_cents: 4000000, contingency_bps: 1000, holding_months: 4, holding_monthly_cents: 150000, closing_cents: 300000, resale_bps: 700 };
  const r = financedMaxOffer({ ...base, min_profit_cents: 3000000, financing: terms });
  const at = capitalPlan({ ...base, price_cents: r.max_offer_cents, price_basis: 'x', financing: terms }).base.financed.profit_cents;
  assert.ok(at >= 3000000 - 100 && at <= 3000000 + 100, `profit at the financed ceiling ${at}`);
});

test('investment policy: every rule evaluated; the ceiling passes and a dollar more fails (Directive 012 §1)', () => {
  const { evaluate, maxOffer, INVESTMENT_POLICY: P, ASSUMED_FINANCING } = require('./policy');
  const { capitalPlan } = require('./readiness');
  assert.equal(P.contingency_bps, 1500);
  const inputs = { arv_cents: 18000000, renovation_cents: 2500000, holding_months: 4, holding_monthly_cents: 150000, closing_cents: 300000, resale_bps: 700, financing: ASSUMED_FINANCING };
  // the combined downside is applied in full: lowering only the resale, or only the renovation, gives a higher downside profit
  const plan = capitalPlan({ ...inputs, price_cents: 8000000, price_basis: 'x' });
  const resaleOnly = capitalPlan({ ...inputs, arv_cents: 16200000, price_cents: 8000000, price_basis: 'x' }).base.financed.profit_cents;
  assert.ok(plan.downside.financed.profit_cents < resaleOnly, 'combined downside is worse than the resale cut alone');
  const r = maxOffer(inputs);
  assert.ok(r.at_ceiling.pass);
  const over = evaluate(capitalPlan({ ...inputs, contingency_bps: 1500, price_cents: r.max_offer_cents + 100, price_basis: 'x' }));
  assert.equal(over.pass, false); assert.deepEqual(r.binding, over.failed);
  // the 20% sensitivity case can only lower the ceiling
  assert.ok(maxOffer(inputs, { contingency_bps: P.sensitivity_contingency_bps }).max_offer_cents < r.max_offer_cents);
  // cash basis: return on invested cash is measured on the cash required. At $100,000: 100,000 + 37,500 + 5,625 + 3,000
  // + 6,000 = 152,125 invested; profit 200,000 − 14,000 − 152,125 = 33,875 — profitable, but 22.3% < 25%, so it fails
  const cash = evaluate(capitalPlan({ ...inputs, financing: null, arv_cents: 20000000, renovation_cents: 3750000, price_cents: 10000000, price_basis: 'x' }));
  assert.equal(cash.rules[0].value_cents, 3387500); assert.equal(cash.rules[2].value_bps, 2226);
  // and its combined downside: 180,000 − 12,600 − (100,000 + 46,875 + 7,031.25 + 3,000 + 10,500) = −6.25
  assert.equal(cash.rules[1].value_cents, -625);
  assert.deepEqual(cash.failed, ['combined downside profit', 'return on invested cash']);
  // no price works when the value cannot carry the costs
  assert.equal(maxOffer({ ...inputs, arv_cents: 6000000 }), null);
});

test('stale status is never actionable: cancelled/sold auctions and ended foreclosure cases defer without a live listing (Directive 013)', () => {
  const { classify } = require('./classification');
  const disc = { policy_inputs: null, capital_screen: {}, identity_status: 'provisional', ownership: {}, listing: null };
  // an early filing with nothing else is still a lead to research — it is NOT suppressed
  assert.equal(classify({ ...disc, foreclosure_case: { status: 'filed' } }).stage, 'discovered');
  for (const status of ['dismissed', 'reinstated', 'redeemed', 'sold']) {
    const c = classify({ ...disc, foreclosure_case: { status } });
    assert.equal(c.stage, 'rejected_or_deferred', status); assert.equal(c.outcome, 'deferred'); assert.match(c.reason, new RegExp(status));
  }
  for (const status of ['cancelled', 'sold', 'sold_to_plaintiff']) {
    const c = classify({ ...disc, ownership: { auction: { status } } });
    assert.equal(c.stage, 'rejected_or_deferred', status); assert.match(c.reason, /auction is/);
  }
  // a live listing is current evidence: a dismissed case does not suppress an active REO/agency listing
  assert.notEqual(classify({ ...disc, foreclosure_case: { status: 'dismissed' }, listing: { listing_status: 'active', asking_price_cents: null } }).stage, 'rejected_or_deferred');
  // a dismissed case with a newer SCHEDULED sale still routes to the judicial path, not to suppression
  assert.doesNotMatch(String(classify({ ...disc, foreclosure_case: { status: 'dismissed' }, ownership: { auction: { status: 'scheduled' } } }).reason), /foreclosure case is/);
  // an 'unknown' listing status is not live evidence
  assert.equal(classify({ ...disc, foreclosure_case: { status: 'dismissed' }, listing: { listing_status: 'unknown', asking_price_cents: null } }).stage, 'rejected_or_deferred');
});

test('acquisition classification: one stage each, with the reason and the evidence to advance (Directive 012 §4)', () => {
  const { classify } = require('./classification');
  const V = (status) => ({ after_repair: { status } });
  const pass = { title: 'pass', legal: 'pass', compliance: 'pass', why: {} };
  const fact = (v) => ({ value_text: v, verification_status: 'verified' });
  const base = { policy_inputs: { arv_cents: 1 }, capital_screen: { policy: { cash_max_offer_cents: 7000000, financed_max_offer_cents: 8000000 } },
    identity_status: 'verified', ownership: { verified_owner: { owner_name: 'x' } }, valuation: V('reviewed'), gates: pass,
    listing: { listing_status: 'active', asking_price_cents: 7900000 }, access: { occupancy: fact('vacant'), inspection_access: fact('confirmed') },
    renovation: { basis: 'inspected', status: 'complete' }, offer_approval: { id: 1 } };
  assert.equal(classify(base).stage, 'acquisition_approved');
  assert.equal(classify({ ...base, offer_approval: null }).stage, 'inspection_ready');
  const v = classify({ ...base, access: { occupancy: fact('vacant') } });
  assert.equal(v.stage, 'verified'); assert.deepEqual(v.evidence_to_advance, ['confirmed inspection access']);
  // an unverified vacancy claim does not count
  assert.equal(classify({ ...base, access: { occupancy: { value_text: 'vacant', verification_status: 'unverified' }, inspection_access: fact('confirmed') } }).stage, 'verified');
  const sc = classify({ ...base, valuation: V('preliminary') });
  assert.equal(sc.stage, 'screened'); assert.ok(sc.evidence_to_advance[0].includes('reviewed ARV'));
  assert.equal(classify({ ...base, policy_inputs: null, capital_screen: {} }).stage, 'discovered');
  // the qualifying ceiling is the FINANCED policy ceiling (the cash one is never used); above it is deferred, with the price to watch for
  assert.equal(classify({ ...base, capital_screen: { policy: { cash_max_offer_cents: 99999999, financed_max_offer_cents: 7000000 } } }).outcome, 'deferred');
  const d = classify({ ...base, listing: { listing_status: 'active', asking_price_cents: 9990000 } });
  assert.equal(d.outcome, 'deferred'); assert.equal(d.reason, 'asking $99,900 is above the policy ceiling $80,000');
  assert.ok(d.evidence_to_advance[0].startsWith('a price at or below $80,000'));
  // no price meets the policy → rejected; occupied → deferred; title conflict → rejected; listing gone → rejected
  assert.equal(classify({ ...base, capital_screen: { policy: { cash_max_offer_cents: null, financed_max_offer_cents: null } } }).outcome, 'rejected');
  assert.equal(classify({ ...base, access: { occupancy: fact('occupied') } }).outcome, 'deferred');
  assert.equal(classify({ ...base, gates: { ...pass, title: 'fail' } }).outcome, 'rejected');
  assert.equal(classify({ ...base, listing: { listing_status: 'sold', asking_price_cents: 1 } }).reason, 'the listing is sold');
  // auction-only properties leave the listing pipeline for the judicial-sale one (sheriff-sale-screening.test.js)
  assert.equal(classify({ ...base, listing: null, ownership: { verified_owner: {}, auction: { status: 'scheduled' } } }).pipeline, 'judicial_sale');
});

test('daily screen: a sheriff-sale property is screened ONLY on the cash-only judicial policy, capped by capital; never a financed or standard ceiling', () => {
  const R = require('./readiness');
  const P = require('./policy');
  const inputs = { arv_cents: 30600000, renovation_cents: 4000000, holding_months: 4, holding_monthly_cents: 93400, closing_cents: 300000, resale_bps: 700, financing: null };
  const J = P.judicialSaleScreen(inputs);
  const judicial = { property_id: 17, address: 'x', policy_inputs: inputs, judicial_sale_screen: J, decision: 'research',
    capital_screen: { status: 'compatible', max_offer_cents: 99900000, cash_required_at_ceiling_cents: 1, downside_max_offer_cents: 99900000 } };
  const s = R.dailyScreen(judicial);
  assert.strictEqual(s.basis, 'cash only — judicial sale');
  assert.strictEqual(s.financed_ceiling_cents, null);
  assert.notStrictEqual(s.max_offer_cents, 99900000);                       // the standard ceiling is never used
  assert.ok(s.max_offer_cents <= J.max_bid_cents && s.max_offer_cents <= s.capital_limited_bid_cents);
  assert.ok(s.cash_required_at_ceiling_cents <= R.CAPITAL_SCREEN.capital_cents.max);
  const listed = { ...judicial, judicial_sale_screen: null };
  assert.strictEqual(R.dailyScreen(listed).max_offer_cents, 99900000);    // a listed property keeps its own ceiling
  assert.strictEqual(R.dailyScreen({ ...listed, capital_screen: { status: 'above_capital' } }), null);
});

test('portfolio feasibility: founder-confirmed capital only, peak cash counted once, judicial cash-only (Directive 013 §5)', () => {
  const { portfolioFeasibility, capitalPlan } = require('./readiness');
  const inputs = { price_cents: 10000000, price_basis: 'asking', arv_cents: 20000000, renovation_cents: 3750000, holding_months: 6,
    holding_monthly_cents: 100000, closing_cents: 300000, resale_bps: 700 };
  const fin = { ltc_bps: 8500, ltv_arv_bps: 7000, rate_bps: 1200, points_bps: 200, fees_cents: 150000, source: 'stated test terms' };
  const cashPlan = capitalPlan(inputs); const finPlan = capitalPlan({ ...inputs, financing: fin });
  // no confirmation → nothing computed, whatever numbers are supplied
  assert.equal(portfolioFeasibility({ capital: { capital_cents: 20000000, reserve_cents: 4000000 }, plans: [] }).computed, false);
  assert.equal(portfolioFeasibility({ plans: [] }).computed, false);
  const capital = { capital_cents: 20000000, reserve_cents: 4000000, confirmed_by: 'founder', confirmed_on: '2026-12-24' };
  // cash project needs 100,000 + 37,500 + 5,625 + 3,000 + 6,000 = 152,125; free cash is 200,000 − 40,000 = 160,000
  const one = portfolioFeasibility({ capital, plans: [{ property_id: 1, judicial: false, plan: cashPlan }] });
  assert.equal(one.free_cash_cents, 16000000); assert.equal(one.projects[0].peak_cash_cents, 15212500); assert.equal(one.funded, 1);
  // two cash projects: the second is NOT funded from the same cash (no double counting)
  const two = portfolioFeasibility({ capital, plans: [{ property_id: 1, judicial: false, plan: cashPlan }, { property_id: 2, judicial: false, plan: cashPlan }] });
  assert.equal(two.funded, 1); assert.equal(two.projects[1].fits, false); assert.equal(two.unallocated_cents, 16000000 - 15212500);
  // deployed cash already in holdings reduces what is free
  assert.equal(portfolioFeasibility({ capital, deployed_cents: 1000000, plans: [{ property_id: 1, judicial: false, plan: cashPlan }] }).funded, 0);
  // a judicial sale ignores financing: charged the full cash requirement
  const j = portfolioFeasibility({ capital, plans: [{ property_id: 3, judicial: true, plan: finPlan }] });
  assert.equal(j.projects[0].basis, 'cash only — judicial sale'); assert.equal(j.projects[0].peak_cash_cents, finPlan.base.cash.cash_required_cents);
  // financed: charged peak cash PLUS the lender liquidity reserve, and the split adds up to the charge
  const f = portfolioFeasibility({ capital, plans: [{ property_id: 4, judicial: false, plan: finPlan }] }).projects[0];
  assert.equal(f.peak_cash_cents, finPlan.base.financed.capital_needed_cents);
  assert.equal(f.deposit_and_closing_cents + f.rehab_funding_cents + f.carrying_reserve_cents, f.peak_cash_cents);
  assert.equal(f.exit_risk_downside_profit_cents, finPlan.downside.financed.profit_cents);
  // the same property twice is refused
  assert.throws(() => portfolioFeasibility({ capital, plans: [{ property_id: 1, judicial: false, plan: cashPlan }, { property_id: 1, judicial: false, plan: cashPlan }] }), /counted once/);
});

test('ambiguous or stale case evidence never ranks as available (Directive 013 follow-through)', () => {
  const { classify, CASE_FRESH_DAYS } = require('./classification');
  const disc = { policy_inputs: null, capital_screen: {}, identity_status: 'provisional', ownership: {}, listing: null, as_of: '2026-12-24' };
  const amb = classify({ ...disc, foreclosure_case: { status: 'unknown', observed_at: '2026-12-23T12:00:00Z' } });
  assert.equal(amb.stage, 'rejected_or_deferred'); assert.match(amb.reason, /ambiguous/);
  assert.equal(CASE_FRESH_DAYS, 90);
  assert.equal(classify({ ...disc, foreclosure_case: { status: 'filed', observed_at: '2026-09-25T12:00:00Z' } }).stage, 'discovered', '90 days: still fresh');
  const old = classify({ ...disc, foreclosure_case: { status: 'filed', observed_at: '2026-09-24T12:00:00Z' } });
  assert.equal(old.stage, 'rejected_or_deferred'); assert.match(old.reason, /more than 90 days/);
  // a live listing is its own current evidence; an old case does not suppress it
  assert.notEqual(classify({ ...disc, foreclosure_case: { status: 'filed', observed_at: '2025-01-01T00:00:00Z' }, listing: { listing_status: 'active', asking_price_cents: null } }).stage, 'rejected_or_deferred');
});

test('portfolio feasibility is pure: repeated or interleaved calls never share or mutate cash', () => {
  const { portfolioFeasibility, capitalPlan } = require('./readiness');
  const plan = capitalPlan({ price_cents: 10000000, price_basis: 'asking', arv_cents: 20000000, renovation_cents: 3750000, holding_months: 6,
    holding_monthly_cents: 100000, closing_cents: 300000, resale_bps: 700 });
  const capital = Object.freeze({ capital_cents: 20000000, reserve_cents: 4000000, confirmed_by: 'founder', confirmed_on: '2026-12-24' });
  const plans = Object.freeze([Object.freeze({ property_id: 1, judicial: false, plan })]);
  const a = portfolioFeasibility({ capital, plans }); const b = portfolioFeasibility({ capital, plans });
  assert.deepEqual(a, b); assert.equal(a.funded, 1);
  assert.throws(() => portfolioFeasibility({ capital, deployed_cents: -1, plans }), /non-negative/);
  assert.equal(portfolioFeasibility({ capital: { ...capital, confirmed_by: '' }, plans }).computed, false);
});

test('the case-events importer is behind auth, the EstateNex tier and the grant; its permission is default-deny', () => {
  const router = require('../../api/estatenex.routes');
  const l = router.stack.find((x) => x.route && x.route.path === '/estatenex/imports/case-events' && x.route.methods.post);
  const names = l.route.stack.map((h) => h.handle.name);
  for (const n of ['requireEstateNexGrant']) assert.ok(names.indexOf(n) >= 0 && names.indexOf(n) < names.length - 1, n);
  assert.ok(names.length >= 4, 'auth, tier and grant run before the handler');
  assert.ok(!names.includes('operationalWriter'), 'not an associate write');
  const reg = require('../permissions/registry');
  const entry = (reg.REGISTRY || reg.FEATURES || reg).find ? (reg.REGISTRY || reg.FEATURES || reg).find((f) => f.key === 'estatenex.imports.case_events') : null;
  assert.ok(entry && entry.defaultDeny === true);
  const { TEMPLATES } = require('../permissions/templates');
  const holders = Object.entries(TEMPLATES).filter(([, t]) => JSON.stringify(t).includes('estatenex.imports.case_events')).map(([k]) => k).sort();
  assert.deepEqual(holders, ['admin', 'super_admin']);
});

test('exit decision: own flip, investor review (always blocked), rental unknowns, bad deals rejected (Directive 017)', () => {
  const { exitDecision, capitalPlan } = require('./readiness');
  const good = capitalPlan({ price_cents: 10000000, price_basis: 'asking', arv_cents: 22000000, renovation_cents: 3000000, holding_months: 5,
    holding_monthly_cents: 100000, closing_cents: 300000, resale_bps: 700 });
  const bad = capitalPlan({ price_cents: 10000000, price_basis: 'asking', arv_cents: 14000000, renovation_cents: 3000000, holding_months: 5,
    holding_monthly_cents: 100000, closing_cents: 300000, resale_bps: 700 });
  const cap = { capital_cents: 20000000, reserve_cents: 4000000, confirmed_by: 'founder', confirmed_on: '2026-12-29' };
  const ver = { condition_verified: true, title_verified: true };
  // no economics → insufficient evidence; rental lists what is missing, nothing invented
  const none = exitDecision({});
  assert.equal(none.route, 'insufficient_evidence'); assert.equal(none.rental.status, 'unknown'); assert.ok(none.rental.missing.includes('rent'));
  // bad economics → rejected and never offered to another investor, even with all evidence and capital
  const r = exitDecision({ plan: bad, capital: cap, evidence: ver, jurisdiction: 'IL' });
  assert.equal(r.route, 'rejected'); assert.equal(r.disposition.status, 'not_offered'); assert.equal(r.own_flip, null);
  // good economics, capital unconfirmed → own flip blocked; fit undetermined
  const u = exitDecision({ plan: good, evidence: ver, jurisdiction: 'IL' });
  assert.equal(u.route, 'own_flip_blocked'); assert.match(u.own_flip.blockers[0], /not founder-confirmed/); assert.equal(u.disposition.status, 'undetermined');
  // all gates pass → own flip, still needs founder approval
  const ok = exitDecision({ plan: good, capital: cap, evidence: ver, jurisdiction: 'IL' });
  assert.equal(ok.route, 'own_flip'); assert.match(ok.own_flip.status, /founder approval required/); assert.equal(ok.disposition.status, 'not_needed');
  // condition or title unverified → blocked even when cash fits
  assert.equal(exitDecision({ plan: good, capital: cap, evidence: { title_verified: true }, jurisdiction: 'IL' }).route, 'own_flip_blocked');
  const noTitle = exitDecision({ plan: good, capital: cap, evidence: { condition_verified: true }, jurisdiction: 'IL' });
  assert.equal(noTitle.route, 'own_flip_blocked'); assert.match(noTitle.own_flip.blockers.join(), /title not verified/);
  // profitable but too big for our capital → investor review, always blocked, with licensing, buyer demand and fee blockers
  const big = exitDecision({ plan: good, capital: { ...cap, capital_cents: 10000000 }, evidence: ver, jurisdiction: 'IL' });
  assert.equal(big.route, 'investor_disposition_review'); assert.equal(big.disposition.status, 'blocked');
  const bl = big.disposition.blockers.join(' | ');
  assert.match(bl, /counsel-approved/); assert.match(bl, /buyer demand/); assert.match(bl, /founder-approved fee/); assert.match(bl, /seller consent/);
  // cash already committed elsewhere: the same deal no longer fits once free cash is net of commitments
  const netFree = exitDecision({ plan: good, capital: cap, free_cash_cents: 1000000, evidence: ver, jurisdiction: 'IL' });
  assert.equal(netFree.route, 'investor_disposition_review'); assert.match(netFree.own_flip.blockers[0], /exceeds free capital 1000000/);
  // an unreviewed state blocks disposition outright through the compliance engine
  assert.equal(exitDecision({ plan: good, capital: { ...cap, capital_cents: 10000000 }, evidence: ver, jurisdiction: 'TX' }).disposition.compliance, 'blocked');
  // a judicial sale is judged on cash, even if a financed scenario exists
  const fin = capitalPlan({ price_cents: 10000000, price_basis: 'asking', arv_cents: 22000000, renovation_cents: 3000000, holding_months: 5, holding_monthly_cents: 100000,
    closing_cents: 300000, resale_bps: 700, financing: { ltc_bps: 8500, ltv_arv_bps: 7000, rate_bps: 1200, points_bps: 200, fees_cents: 150000, source: 'test terms' } });
  assert.equal(exitDecision({ plan: fin, judicial: true, capital: cap, evidence: ver }).own_flip.cash_required_cents, fin.base.cash.cash_required_cents);
});

test('portfolio summary: own-flip cash counted once in rank order; nothing without founder-confirmed capital', () => {
  const { portfolioSummary } = require('./readiness');
  const t = (id, cash) => ({ property_id: id, exit_decision: { own_flip: { cash_required_cents: cash } } });
  assert.equal(portfolioSummary([t(1, 100)], null).computed, false);
  assert.equal(portfolioSummary([t(1, 100)], { capital_cents: 1000, reserve_cents: 100 }).computed, false, 'unconfirmed');
  const cap = { capital_cents: 20000000, reserve_cents: 4000000, confirmed_by: 'founder', confirmed_on: '2026-12-29' };
  assert.equal(portfolioSummary([t(1, 100)], cap).computed, false, 'committed capital unknown → not computed');
  const none = { total_cents: 0 };
  const p = portfolioSummary([t(1, 9000000), t(2, 9000000), t(1, 9000000), t(3, 5000000), { property_id: 4, exit_decision: { own_flip: null } }], cap, none);
  assert.equal(p.free_cash_cents, 16000000);
  assert.deepEqual(p.projects.map((x) => [x.property_id, x.fits]), [[1, true], [2, false], [3, true]]);
  assert.equal(p.funded, 2); assert.equal(p.unallocated_cents, 16000000 - 9000000 - 5000000);
  // cash already committed elsewhere (holdings, unspent approved renovation, open offers) comes off first
  const busy = portfolioSummary([t(1, 9000000), t(3, 5000000)], cap, { total_cents: 8000000 });
  assert.equal(busy.free_cash_cents, 8000000); assert.deepEqual(busy.projects.map((x) => x.fits), [false, true]);
  // a filter only changes which candidates are shown; it can never raise the free cash
  const fewer = portfolioSummary([t(3, 5000000)], cap, { total_cents: 8000000 });
  assert.equal(fewer.free_cash_cents, busy.free_cash_cents);
});
