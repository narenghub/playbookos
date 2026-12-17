'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { underwrite, UnderwritingInputError, RENOVATION_TIERS } = require('./underwriting');
const POLICY = require('./policy');
const { capitalPlan } = require('./readiness');

const D = (d) => d * 100;
const base = (over = {}) => ({
  arv: { conservative_cents: D(191000), base_cents: D(225000), optimistic_cents: D(251000), basis: 'preliminary' },
  renovation: { tier: 'light' },
  capital: { available_cents: D(200000), protected_reserve_cents: D(40000), confirmed: false },
  ...over,
});

test('missing resale value or renovation blocks the underwriting and names what is missing', () => {
  const r = underwrite({ renovation: { tier: 'light' }, capital: { available_cents: 1, protected_reserve_cents: 0 } });
  assert.equal(r.status, 'blocked');
  assert.ok(r.missing.includes('conservative resale value'));
  const r2 = underwrite({ arv: { conservative_cents: D(150000) }, renovation: { tier: 'heavy' } });
  assert.equal(r2.status, 'blocked');
  assert.ok(r2.missing.includes('renovation amount (heavy tier)'));
  assert.ok(r2.missing.includes('available capital') && r2.missing.includes('protected reserve'));
});

test('an input describing the owner\'s circumstances is refused', () => {
  assert.throws(() => underwrite({ ...base(), days_to_auction: 10 }), UnderwritingInputError);
  assert.throws(() => underwrite({ ...base(), motivation: 'high' }), UnderwritingInputError);
});

test('resale cases must be ordered and money must be integer cents', () => {
  assert.throws(() => underwrite(base({ arv: { conservative_cents: D(230000), base_cents: D(200000) } })), /ordered/);
  assert.throws(() => underwrite(base({ arv: { conservative_cents: 19100.5 } })), UnderwritingInputError);
  assert.throws(() => underwrite(base({ capital: { available_cents: D(10000), protected_reserve_cents: D(20000) } })), /reserve exceeds/);
});

test('the tier uses the top of the founder band', () => {
  const r = underwrite(base());
  assert.equal(r.inputs.renovation.cents, RENOVATION_TIERS.light.max_cents);
  assert.equal(r.assumptions.renovation_cents, D(35000));
});

test('the maximum profitable offer is exactly the policy ceiling on the conservative case', () => {
  const r = underwrite(base());
  const m = POLICY.maxOffer({ arv_cents: D(191000), renovation_cents: D(35000), holding_months: 4, holding_monthly_cents: 150000,
    closing_cents: 300000, resale_bps: 700, financing: null });
  assert.equal(r.ceilings.max_profitable_offer_cents, m.max_offer_cents);
  // At the ceiling every rule holds; one dollar more breaks one.
  assert.equal(r.at_ceiling.passes_policy, true);
  const over = POLICY.evaluate(capitalPlan({ arv_cents: D(191000), renovation_cents: D(35000), holding_months: 4, holding_monthly_cents: 150000,
    closing_cents: 300000, resale_bps: 700, contingency_bps: 1500, price_cents: m.max_offer_cents + 100, price_basis: 'x' }));
  assert.equal(over.pass, false);
});

test('the recommended ceiling is the LOWER of the policy and the capital-affordable offer', () => {
  const rich = underwrite(base({ capital: { available_cents: D(1000000), protected_reserve_cents: D(50000) } }));
  assert.equal(rich.ceilings.recommended_ceiling_cents, rich.ceilings.max_profitable_offer_cents);
  assert.equal(rich.ceilings.ceiling_limited_by, 'investment policy');

  const tight = underwrite(base({ capital: { available_cents: D(120000), protected_reserve_cents: D(40000) } }));
  assert.ok(tight.ceilings.capital_affordable_offer_cents < tight.ceilings.max_profitable_offer_cents);
  assert.equal(tight.ceilings.recommended_ceiling_cents, tight.ceilings.capital_affordable_offer_cents);
  assert.equal(tight.ceilings.ceiling_limited_by, 'capital after the protected reserve');
  // the affordable price really fits the budget, and $1 more does not
  assert.ok(tight.at_ceiling.cash_required_cents <= D(80000));
  assert.ok(tight.findings.some((f) => /capital, not the investment policy/.test(f)));
});

test('insufficient capital at any price is reported as a finding, not hidden', () => {
  const r = underwrite(base({ capital: { available_cents: D(60000), protected_reserve_cents: D(40000) } }));
  assert.equal(r.ceilings.capital_affordable_offer_cents, null);
  assert.ok(r.ceilings.max_profitable_offer_cents > 0, 'the policy alone would allow an offer');
  assert.equal(r.ceilings.recommended_ceiling_cents, null, 'but no offer fits the capital, so there is no ceiling');
  assert.ok(r.findings.some((f) => /insufficient capital/.test(f)));
});

test('a deal that cannot meet the policy has no profitable offer', () => {
  const r = underwrite(base({ arv: { conservative_cents: D(60000) }, renovation: { tier: 'medium' } }));
  assert.equal(r.ceilings.max_profitable_offer_cents, null);
  assert.equal(r.ceilings.recommended_ceiling_cents, null);
  assert.ok(r.findings.some((f) => /no purchase price meets/.test(f)));
});

test('a judicial sale uses the harsher sheriff-sale assumptions and the cash basis', () => {
  const r = underwrite(base({ acquisition: 'judicial', renovation: { tier: 'cosmetic' }, financing: 'assumed' }));
  assert.equal(r.assumptions.renovation_cents, POLICY.JUDICIAL_SALE_POLICY.assumed_renovation_cents);
  assert.equal(r.assumptions.possession_allowance_cents, POLICY.JUDICIAL_SALE_POLICY.min_possession_allowance_cents);
  assert.equal(r.ceilings.max_profitable_offer_basis, 'cash');
  const screen = POLICY.judicialSaleScreen({ arv_cents: D(191000), renovation_cents: D(20000), holding_months: 4, holding_monthly_cents: 150000,
    closing_cents: 300000, resale_bps: 700 });
  assert.equal(r.ceilings.max_profitable_offer_cents, screen.max_bid_cents);
});

test('financed underwriting uses the policy\'s financed ceiling and stated terms need a source', () => {
  const r = underwrite(base({ financing: 'assumed', capital: { available_cents: D(1000000), protected_reserve_cents: 0 } }));
  const m = POLICY.maxOffer({ arv_cents: D(191000), renovation_cents: D(35000), holding_months: 4, holding_monthly_cents: 150000,
    closing_cents: 300000, resale_bps: 700, financing: POLICY.ASSUMED_FINANCING });
  assert.equal(r.ceilings.max_profitable_offer_basis, 'financed');
  assert.equal(r.ceilings.max_profitable_offer_cents, m.max_offer_cents);
  assert.throws(() => underwrite(base({ financing: { rate_bps: 1200, points_bps: 200, ltc_bps: 8500, ltv_arv_bps: 7000 } })), /source/);
});

test('the price check flags a price above the ceiling, across all three cases', () => {
  const r = underwrite(base({ price: { cents: D(199900), basis: 'asking' } }));
  assert.equal(r.price_check.within_ceiling, false);
  assert.ok(r.cases.conservative.profit_cents < r.cases.base.profit_cents && r.cases.base.profit_cents < r.cases.optimistic.profit_cents);
  assert.ok(r.findings.some((f) => /above the recommended ceiling/.test(f)));
  const ok = underwrite(base({ price: { cents: D(50000), basis: 'negotiated' } }));
  assert.equal(ok.price_check.within_ceiling, true);
});

test('approvable needs verified value, a contractor quote and confirmed capital — nothing less', () => {
  const full = { arv: { conservative_cents: D(191000), basis: 'verified' }, renovation: { cents: D(30000), basis: 'contractor_quote' },
    capital: { available_cents: D(200000), protected_reserve_cents: D(40000), confirmed: true } };
  assert.equal(underwrite(full).status, 'approvable');
  assert.equal(underwrite({ ...full, arv: { ...full.arv, basis: 'preliminary' } }).status, 'preliminary');
  assert.equal(underwrite({ ...full, renovation: { cents: D(30000), basis: 'estimate' } }).status, 'preliminary');
  assert.equal(underwrite({ ...full, capital: { ...full.capital, confirmed: false } }).status, 'preliminary');
});
