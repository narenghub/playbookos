'use strict';
// Sheriff-sale preliminary screening and existing-financing research (founder direction, 9 Dec 2026).
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('./policy');
const { capitalPlan } = require('./readiness');
const { classify } = require('./classification');
const { financingResearch } = require('./financing-research');

const inputs = { arv_cents: 25000000, renovation_cents: 2500000, holding_months: 4, holding_monthly_cents: 150000, closing_cents: 300000, resale_bps: 700 };
const J = P.JUDICIAL_SALE_POLICY;

test('J1 the preliminary maximum bid is the highest cash price that meets every unchanged rule under the sheriff-sale assumptions', () => {
  const js = P.judicialSaleScreen(inputs);
  assert.equal(js.basis, 'cash — judicial sale');
  assert.equal(js.assumptions.renovation_cents, 5000000);           // the $50,000 floor replaces a $25,000 estimate
  assert.equal(js.assumptions.possession_allowance_cents, 500000);  // at least $5,000
  assert.equal(js.assumptions.holding_months, 7);                   // three more months
  assert.equal(js.assumptions.contingency_bps, 1500);
  const adjusted = { ...inputs, renovation_cents: 5000000, closing_cents: 800000, holding_months: 7, contingency_bps: 1500, price_basis: 't' };
  const at = (price) => P.evaluate(capitalPlan({ ...adjusted, price_cents: price }));
  const ok = at(js.max_bid_cents);
  assert.equal(ok.pass, true);
  assert.equal(ok.basis, 'cash');
  const rule = (r) => ok.rules.find((x) => x.rule === r);
  assert.ok(rule('projected profit').value_cents >= 3000000);
  assert.ok(rule('combined downside profit').value_cents >= 1000000);
  assert.ok(rule('return on invested cash').value_bps >= 2500);
  assert.equal(at(js.max_bid_cents + 100).pass, false);             // one dollar more fails a rule
  assert.ok(js.max_bid_cents < P.maxOffer(inputs).max_offer_cents); // harsher than the ordinary cash ceiling
});

test('J2 a larger renovation estimate or possession allowance is kept; the floors are only floors', () => {
  const js = P.judicialSaleScreen({ ...inputs, renovation_cents: 7000000 }, { possession_allowance_cents: 900000 });
  assert.equal(js.assumptions.renovation_cents, 7000000);
  assert.equal(js.assumptions.possession_allowance_cents, 900000);
  assert.equal(P.judicialSaleScreen(null), null);
});

test('J3 bidding is disabled and the prerequisites are the five the founder set', () => {
  assert.equal(J.bidding_enabled, false);
  assert.equal(P.judicialSaleScreen(inputs).bidding_enabled, false);
  assert.equal(J.bid_prerequisites.length, 5);
  for (const k of ['opening bid verified', 'title review', 'occupancy risk', 'auction terms', 'founder approval']) {
    assert.ok(J.bid_prerequisites.some((p) => p.includes(k)), k);
  }
});

const V = (status) => ({ after_repair: { status } });
const auction = (extra = {}) => ({ verified_owner: { owner_name: 'x' }, auction: { status: 'scheduled', opening_bid_cents: null, ...extra } });
const judicialBase = { listing: null, policy_inputs: inputs, capital_screen: { policy: { financed_max_offer_cents: 8000000 } }, identity_status: 'verified',
  ownership: auction(), valuation: V('reviewed'), gates: { title: 'pass', legal: 'pass', compliance: 'pass', why: {} },
  judicial_sale_screen: { max_bid_cents: 10437500 },
  // everything that would approve a LISTED property — none of it may move a judicial sale past `verified`
  access: { occupancy: { value_text: 'vacant', verification_status: 'verified' }, inspection_access: { value_text: 'confirmed', verification_status: 'verified' } },
  renovation: { basis: 'inspected', status: 'complete' }, offer_approval: { id: 1 } };

test('J4 a judicial sale stops at `verified`, whatever else is approved, and lists the bid prerequisites', () => {
  const c = classify(judicialBase);
  assert.equal(c.pipeline, 'judicial_sale');
  assert.equal(c.stage, 'verified');
  assert.equal(c.bidding_enabled, false);
  assert.equal(c.ceiling_cents, 10437500);
  assert.deepEqual(c.evidence_to_advance, [...J.bid_prerequisites]);
});

test('J5 research before the opening bid: discovered without a value, screened until verified, never deferred for lack of a bid', () => {
  assert.equal(classify({ ...judicialBase, policy_inputs: null, judicial_sale_screen: null }).stage, 'discovered');
  const s = classify({ ...judicialBase, valuation: V('preliminary') });
  assert.equal(s.stage, 'screened');
  assert.ok(s.evidence_to_advance.some((e) => e.includes('reviewed ARV')));
  assert.equal(s.opening_bid_cents, null);
});

test('J6 an opening bid above the preliminary maximum defers; at it does not; no passing bid rejects', () => {
  const over = classify({ ...judicialBase, ownership: auction({ opening_bid_cents: 10437600 }) });
  assert.equal(over.outcome, 'deferred');
  assert.equal(over.reason, 'published opening bid $104,376 is above the preliminary maximum bid $104,375');
  assert.equal(classify({ ...judicialBase, ownership: auction({ opening_bid_cents: 10437500 }) }).stage, 'verified');
  assert.equal(classify({ ...judicialBase, judicial_sale_screen: { max_bid_cents: null } }).outcome, 'rejected');
});

test('F1 financing research with no recorder data says it has not searched, and infers nothing', () => {
  const f = financingResearch([]);
  assert.equal(f.recorded_mortgages.searched, false);
  assert.equal(f.strategies.seller_financing.applies, 'unknown — mortgages not yet searched');
  assert.equal(f.favourable_financing.identified, false);
  assert.ok(f.missing[0].includes('recorded mortgages'));
});

test('F2 a recorded mortgage gives an original amount, never a balance, rate or assumability', () => {
  const f = financingResearch([
    { lien_type: 'mortgage', holder_name: 'Bank A', recorded_amount: '180000.00', recorded_on: '2021-03-01', document_number: 'D1', lien_status: 'recorded' },
    { lien_type: 'mortgage', holder_name: 'Bank B', recorded_amount: '90000.00', recorded_on: '2009-01-01', document_number: 'D0', lien_status: 'released' },
    { lien_type: 'tax_lien', holder_name: 'County', recorded_amount: '4000.00', lien_status: 'recorded' }]);
  assert.equal(f.recorded_mortgages.open, 1);
  assert.equal(f.recorded_mortgages.released, 1);
  const [l] = f.loans;
  assert.equal(l.original_amount.value, '$180,000');
  assert.ok(l.original_amount.basis.includes('not a balance'));
  assert.equal(l.rate.bps, null);
  assert.equal(l.assumable.value, null);
  // a 2021 recording date is NOT evidence of a favourable rate
  assert.equal(f.favourable_financing.identified, false);
  assert.ok(f.missing.some((m) => m.includes('interest rate')));
  assert.ok(f.missing.some((m) => m.includes('current balance')));
  assert.equal(f.strategies.assumption.applies, 'unknown — no open mortgage has verified assumability');
});

test('F3 favourable financing and assumability come only from verified terms, with their source', () => {
  const liens = [{ lien_type: 'mortgage', holder_name: 'Bank A', recorded_amount: '180000.00', document_number: 'D1', lien_status: 'recorded' }];
  const f = financingResearch(liens, { loan_terms: [{ document_number: 'D1', rate_bps: 300, programme: 'FHA', assumable: true, source: 'recorded instrument D1, read by reviewer' }] });
  assert.equal(f.favourable_financing.identified, true);
  assert.equal(f.favourable_financing.loans[0].source, 'recorded instrument D1, read by reviewer');
  assert.equal(f.strategies.assumption.applies, 'a loan verified as assumable exists');
  // terms for a different document do not attach
  assert.equal(financingResearch(liens, { loan_terms: [{ document_number: 'OTHER', rate_bps: 300, source: 's' }] }).favourable_financing.identified, false);
});

test('F4 execution is disabled for every financing strategy', () => {
  const f = financingResearch([{ lien_type: 'mortgage', lien_status: 'recorded', document_number: 'D1' }]);
  assert.equal(f.execution.enabled, false);
  for (const k of ['subject_to', 'assumption', 'seller_financing']) {
    assert.equal(f.strategies[k].status, 'research_only');
    assert.equal(f.strategies[k].execution.enabled, false);
  }
  // free-and-clear is an indication only once mortgages were searched and none is open
  assert.ok(financingResearch([{ lien_type: 'mortgage', lien_status: 'released' }]).strategies.seller_financing.applies.includes('to be confirmed by a title search'));
});
