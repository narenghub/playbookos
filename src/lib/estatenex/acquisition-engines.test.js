'use strict';
// Founder Directive 004 §5, §8, §14 — the deterministic engines. Figures are hand-computed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeTimeline, addMonths } = require('./timeline');
const { analyzeOffer, OfferInputError } = require('./offer');
const { evaluate, lintDraft, ALTERNATIVES_NOTICE } = require('./compliance');

const byKey = (t) => Object.fromEntries(t.dates.map((d) => [d.key, d]));

test('timeline: Illinois statutory periods from service and judgment', () => {
  const t = computeTimeline({ today: '2026-12-07', jurisdiction: 'IL', filed_on: '2026-03-02', served_on: '2026-03-20',
    judgment_on: '2026-11-02', sale_date: '2027-03-09' });
  const d = byKey(t);
  assert.equal(d.reinstatement_ends.date, '2026-06-18');           // 20 Mar + 90 days
  assert.equal(d.redemption_ends.date, '2027-02-02');              // later of 20 Oct 2026 (7 mo) and 2 Feb 2027 (3 mo)
  assert.equal(d.redemption_ends.basis, '735 ILCS 5/15-1603(b)(1)');
  assert.equal(d.earliest_sale.date, '2027-02-02');
  assert.equal(d.sale_notice_window.date, '2027-01-23');           // 45 days before
  assert.equal(d.sale_notice_window.date_end, '2027-03-02');       // 7 days before
  assert.equal(t.days_to_sale, 92);
  assert.equal(t.band, 'more_than_90');
  assert.equal(t.in_target_window, true);
  assert.equal(t.first_documented_event.key, 'filed_on');
  assert.ok(d.redemption_ends.confirm.includes('court record'));
  assert.ok(t.reminders.some((r) => /does not postpone or cancel/.test(r)));
});

test('timeline: the 7-month leg wins when judgment comes early; abandonment shortens to 30 days', () => {
  const a = byKey(computeTimeline({ today: '2026-12-07', jurisdiction: 'IL', served_on: '2026-06-01', judgment_on: '2026-07-01' }));
  assert.equal(a.redemption_ends.date, '2027-01-01');               // 1 Jun + 7 mo beats 1 Jul + 3 mo
  const b = byKey(computeTimeline({ today: '2026-12-07', jurisdiction: 'IL', served_on: '2026-06-01', judgment_on: '2026-07-01', abandoned_finding: true }));
  assert.equal(b.redemption_ends.date, '2026-07-31');
  assert.equal(b.redemption_ends.basis, '735 ILCS 5/15-1603(b)(4)');
  assert.equal(addMonths(new Date('2027-01-31T00:00:00Z'), 1).toISOString().slice(0, 10), '2027-02-28');
});

test('timeline: bands, and missing inputs are named gaps, never guesses', () => {
  const band = (sale) => computeTimeline({ today: '2026-12-07', jurisdiction: 'IL', sale_date: sale }).band;
  assert.equal(band('2026-12-08'), 'under_45');
  assert.equal(band('2027-01-21'), '45_to_90');     // 45 days
  assert.equal(band('2027-03-07'), '45_to_90');     // 90 days
  assert.equal(band('2027-03-08'), 'more_than_90'); // 91 days
  assert.equal(band('2026-12-01'), 'sale_passed');
  assert.equal(band(undefined), 'no_auction_scheduled');
  const t = computeTimeline({ today: '2026-12-07', jurisdiction: 'IL', sale_date: '2026-12-22' });
  assert.equal(byKey(t).reinstatement_ends, undefined);
  assert.ok(t.gaps.some((g) => /service date/.test(g)));
  assert.equal(t.expedited_review, true);
  assert.equal(computeTimeline({ today: '2026-12-07', jurisdiction: 'IL', sale_date: '2027-01-05', sale_status: 'cancelled' }).band, 'no_auction_scheduled');
});

test('timeline: refuses the clock, unknown inputs and non-dates; no rules for other states', () => {
  assert.throws(() => computeTimeline({ jurisdiction: 'IL' }), /today is required/);
  assert.throws(() => computeTimeline({ today: '2026-12-07', jurisdiction: 'IL', owner_motivation: 'high' }), /unknown input/);
  assert.throws(() => computeTimeline({ today: '2026-12-07', jurisdiction: 'IL', served_on: '2026-02-30' }), /not a calendar date/);
  const o = computeTimeline({ today: '2026-12-07', jurisdiction: 'OH', served_on: '2026-01-01' });
  assert.equal(o.dates.length, 0);
  assert.match(o.gaps[0], /no timeline rules/);
});

const FLIP = {
  strategy: 'fix_and_flip',
  arv: { cents: 25000000, basis: 'verified' },
  as_is_value: { cents: 15000000, basis: 'verified' },
  renovation: { cents: 4000000, basis: 'contractor_quote' },
  contingency_bps: 1000, holding_months: 4, holding_cost_monthly_cents: 150000,
  financing_cost_cents: 600000, acquisition_closing_cents: 300000, resale_cost_bps: 700,
  min_profit_cents: 3000000,
  seller: { obligations: [{ kind: 'mortgage_payoff', label: 'First mortgage', amount_cents: 9000000, verified: true, evidence: 'payoff statement 2026-12-01' }], closing_cost_cents: 250000 },
};

test('offer: maximum allowable offer, profit and seller proceeds, line by line', () => {
  const r = analyzeOffer(FLIP);
  // costs: 40,000 + 4,000 + 6,000 + 6,000 + 3,000 + 17,500 = 76,500 ; MAO = 250,000 − 76,500 − 30,000 = 143,500
  assert.equal(r.status, 'approvable');
  assert.equal(r.result.total_costs_excluding_purchase_cents, 7650000);
  assert.equal(r.result.maximum_allowable_offer_cents, 14350000);
  assert.equal(r.result.projected_company_profit_cents, 3000000);
  assert.equal(r.result.seller.net_proceeds_cents, 14350000 - 9000000 - 250000);
  assert.equal(r.result.seller.estimated_equity_cents, 6000000);
  assert.equal(r.lines.reduce((s, l) => s + l.cents, 0), 14350000, 'the lines add up to the MAO');
});

test("offer: the owner's deadline cannot change the number — it is not even an input", () => {
  for (const k of ['days_to_sale', 'auction_date', 'foreclosure_status', 'motivation', 'sale_date'])
    assert.throws(() => analyzeOffer({ ...FLIP, [k]: 1 }), OfferInputError, k);
  assert.throws(() => analyzeOffer({ ...FLIP, seller: { ...FLIP.seller, urgency: 'high' } }), OfferInputError);
});

test('offer: missing inputs block; estimates and recorded amounts keep it preliminary', () => {
  const { renovation, ...noReno } = FLIP;
  const b = analyzeOffer(noReno);
  assert.equal(b.status, 'blocked');
  assert.deepEqual(b.missing, ['renovation']);
  assert.equal(b.result, null);
  const p = analyzeOffer({ ...FLIP, arv: { cents: 25000000, basis: 'preliminary' },
    seller: { obligations: [{ kind: 'mortgage_payoff', label: 'Recorded mortgage', amount_cents: 12000000, verified: false }], closing_cost_cents: 250000 } });
  assert.equal(p.status, 'preliminary');
  assert.ok(p.not_approvable.some((x) => /arv is preliminary/.test(x)));
  assert.ok(p.not_approvable.some((x) => /not a current balance/.test(x)));
  assert.match(p.result.seller.net_proceeds_basis, /estimate/);
  // verified:true without evidence is still unverified
  const q = analyzeOffer({ ...FLIP, seller: { obligations: [{ kind: 'mortgage_payoff', amount_cents: 1, verified: true }], closing_cost_cents: 0 } });
  assert.equal(q.status, 'preliminary');
  assert.equal(analyzeOffer({ ...FLIP, seller: undefined }).status, 'blocked');
  const unknown = analyzeOffer({ ...FLIP, seller: null });
  assert.equal(unknown.status, 'preliminary', 'unknown obligations: computed, never approvable');
  assert.equal(unknown.result.maximum_allowable_offer_cents, 14350000);
  assert.equal(unknown.result.seller.status, 'unavailable');
  assert.ok(unknown.not_approvable.some((x) => /obligations are unknown/.test(x)));
});

test('offer: a short sale is flagged, not priced in; an over-MAO offer is not approvable', () => {
  const r = analyzeOffer({ ...FLIP, seller: { obligations: [{ kind: 'mortgage_payoff', amount_cents: 20000000, verified: true, evidence: 'payoff' }], closing_cost_cents: 250000 } });
  assert.equal(r.result.maximum_allowable_offer_cents, 14350000, 'obligations do not move the MAO');
  assert.ok(r.result.seller.net_proceeds_cents < 0);
  assert.match(r.result.seller.shortfall_note, /short sale/);
  const o = analyzeOffer({ ...FLIP, offer_cents: 15000000 });
  assert.equal(o.status, 'preliminary');
  assert.equal(o.result.projected_company_profit_cents, 2350000);
});

test('offer: wholesale — the assignment fee is capped by the end buyer\'s profit', () => {
  const r = analyzeOffer({ ...FLIP, strategy: 'wholesale', offer_cents: 13000000,
    wholesale: { end_buyer_min_profit_cents: 2500000 } });
  // end buyer max = 250,000 − 76,500 − 25,000 = 148,500 ; max fee = 148,500 − 130,000 = 18,500
  assert.equal(r.result.wholesale.end_buyer_maximum_price_cents, 14850000);
  assert.equal(r.result.wholesale.maximum_supportable_assignment_fee_cents, 1850000);
  assert.equal(r.result.wholesale.end_buyer_projected_profit_cents, 2500000);
  const greedy = analyzeOffer({ ...FLIP, strategy: 'wholesale', offer_cents: 13000000, wholesale: { end_buyer_min_profit_cents: 2500000, assignment_fee_cents: 2000000 } });
  assert.ok(greedy.not_approvable.some((x) => /end buyer below/.test(x)));
});

test('compliance: Illinois distressed property needs counsel; conveyance structures are blocked', () => {
  const a = evaluate({ jurisdiction: 'IL', units: 1, distress: { in_foreclosure: true }, strategy: 'fix_and_flip', structure: 'purchase', channels: ['mail'] });
  assert.equal(a.result, 'requires_counsel');
  assert.ok(a.findings.some((f) => f.code === 'MRFA_DISTRESSED_PROPERTY'));
  const b = evaluate({ jurisdiction: 'IL', units: 1, distress: { in_foreclosure: true }, strategy: 'fix_and_flip', structure: 'leaseback' });
  assert.equal(b.result, 'blocked');
  const c = evaluate({ jurisdiction: 'IL', units: 2, distress: { in_foreclosure: false, tax_sale_risk: false, loan_30_days_delinquent: false }, strategy: 'fix_and_flip', structure: 'purchase', channels: ['mail'] });
  assert.equal(c.result, 'clear');
  const u = evaluate({ jurisdiction: 'IL', units: 1, distress: {}, strategy: 'fix_and_flip', structure: 'purchase' });
  assert.ok(u.findings.some((f) => f.code === 'DISTRESS_STATUS_UNKNOWN'), 'unknown distress is not treated as clear');
});

test('compliance: second assignment in 12 months without a licence is blocked; other states are blocked', () => {
  assert.equal(evaluate({ jurisdiction: 'IL', units: 1, distress: { in_foreclosure: false, tax_sale_risk: false, loan_30_days_delinquent: false }, strategy: 'wholesale', assignments_last_12_months: 1 }).result, 'blocked');
  assert.equal(evaluate({ jurisdiction: 'IN', units: 1, distress: {}, strategy: 'fix_and_flip' }).result, 'blocked');
  assert.ok(evaluate({ jurisdiction: 'IL', units: 1, distress: { in_foreclosure: false, tax_sale_risk: false, loan_30_days_delinquent: false }, channels: ['phone'] })
    .findings.some((f) => f.code === 'TELEPHONE_OUTREACH'));
});

test('draft lint: prohibited language is caught, the alternatives notice is required and not itself flagged', () => {
  const good = `We would like to make an offer of $143,500 for 100 Example Ridge Dr, based on the figures attached.\n\n${ALTERNATIVES_NOTICE}`;
  assert.deepEqual(lintDraft(good), { ok: true, issues: [] });
  assert.equal(lintDraft('We would like to make an offer.').issues[0].code, 'ALTERNATIVES_NOTICE_MISSING');
  for (const bad of ['We can save your home.', 'This will buy you time.', 'Avoid foreclosure with us.', 'Guaranteed closing.',
    'As your advisor we suggest…', 'Act now before it\'s too late.', 'Our rescue program'])
    assert.equal(lintDraft(`${bad}\n${ALTERNATIVES_NOTICE}`).ok, false, bad);
});
