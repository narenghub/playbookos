'use strict';
// Founder Directive 005: rental underwriting (strategy C) and the Lake tax-parcel connector. Hand-computed.
const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeRental, monthlyPayment, RentalInputError } = require('./rental');
const tp = require('./connectors/lake-tax-parcels');

const RENTAL = {
  purchase_cents: 12000000, acquisition_closing_cents: 300000, renovation: { cents: 3000000, basis: 'contractor_quote' },
  rent: { monthly_cents: 180000, basis: 'approved_contract' }, vacancy_bps: 500,
  property_tax_annual_cents: 360000, insurance_annual_cents: 150000, maintenance_bps: 800, capex_bps: 500, management_bps: 800,
  loan: { amount_cents: 9000000, rate_bps: 700, term_years: 30, basis: 'lender_terms' },
};

test('rental: a level payment matches the standard amortisation figure', () => {
  assert.equal(monthlyPayment(9000000, 700, 30), 59877);    // $90,000 at 7% for 30 years = $598.77
  assert.equal(monthlyPayment(9000000, 900, 30), 72416);    // at 9% = $724.16
});

test('rental: NOI, DSCR, cash flow and cash-on-cash, line by line', () => {
  const r = analyzeRental(RENTAL);
  assert.equal(r.status, 'approvable');
  assert.equal(r.result.effective_gross_income_cents, 2052000);       // 21,600 − 5%
  assert.equal(r.result.operating_expenses_total_cents, 954960);      // 3,600 + 1,500 + 1,728 + 1,080 + 1,641.60
  assert.equal(r.result.noi_annual_cents, 1097040);
  assert.equal(r.result.debt_service_annual_cents, 718524);
  assert.equal(r.result.dscr_bps, 15268);
  assert.equal(r.result.cash_flow_annual_cents, 378516);
  assert.equal(r.result.cash_required_cents, 6300000);                // 153,000 total − 90,000 loan
  assert.equal(r.result.cash_on_cash_bps, 601);
  assert.equal(r.stress.rate_plus_2pts.dscr_bps, Math.round((1097040 * 10000) / (72416 * 12)));
  assert.equal(r.stress.rent_minus_10pct.noi_annual_cents, 936336);
});

test('rental: a HUD Fair Market Rent is a benchmark, never approvable income', () => {
  const r = analyzeRental({ ...RENTAL, rent: { monthly_cents: 180000, basis: 'hud_fmr' } });
  assert.equal(r.status, 'preliminary');
  assert.ok(r.not_approvable.some((x) => /benchmark/.test(x)));
  const assumed = analyzeRental({ ...RENTAL, loan: { ...RENTAL.loan, basis: 'assumed' } });
  assert.ok(assumed.not_approvable.some((x) => /lender's written terms/.test(x)));
});

test('rental: stress that leaves debt uncovered prevents approval; distress inputs are refused; missing inputs block', () => {
  const thin = analyzeRental({ ...RENTAL, loan: { amount_cents: 13000000, rate_bps: 700, term_years: 30, basis: 'lender_terms' } });
  assert.equal(thin.status, 'preliminary');
  assert.ok(thin.not_approvable.some((x) => /DSCR|debt not covered/.test(x)));
  assert.throws(() => analyzeRental({ ...RENTAL, days_to_sale: 20 }), RentalInputError);
  const { insurance_annual_cents, ...noIns } = RENTAL;
  const blocked = analyzeRental(noIns);
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blocked.missing, ['insurance_annual_cents']);
});

const PARCEL = { PIN: '0400000001', prop_class_pardat: 'RES', class_desc_pardat: 'RES-Residential', bedroom_count: 3, full_baths: 2, half_baths: 1,
  liv_sq_ft: 1500, improve_year_built: 1995, condition: 'A-AVERAGE CONDITION', lot_area_sf: 8000, neighborhood: '9200000',
  assess_total_taxyr: 80000, sale_amt1: null, sale_date1: Date.UTC(2026, 7, 1), doc_num1: '8000001', sale_amt2: 167000, sale_date2: Date.UTC(2017, 4, 18), doc_num2: '7000002' };

test('tax parcel facts: a transfer without a price is recorded as such, never as a sale; assessed value is labelled', () => {
  const f = tp.parcelFacts(PARCEL);
  const by = (field) => f.filter((x) => x.field === field);
  assert.equal(by('transaction_price').length, 1, 'only the priced transfer is a sale');
  assert.equal(by('transaction_price')[0].valueNumeric, 167000);
  assert.equal(by('recorded_transfer_1_without_price')[0].asOf, '2026-08-01');
  assert.equal(by('recorded_transfer_1_document')[0].valueText, '8000001');
  assert.match(by('recorded_transfer_1_document')[0].note, /not verified ownership/);
  assert.match(by('assessed_value')[0].note, /not market value/);
  assert.equal(by('living_sqft')[0].valueNumeric, 1500);
  assert.equal(tp.parcelFacts({ ...PARCEL, bedroom_count: 0 }).some((x) => x.field === 'bedrooms'), false, 'a zero bedroom count is "not recorded", not a fact');
});

test('comparables: selection rules go into the query; the radius widens only below three', async () => {
  const urls = [];
  const comp = (pin, price, sqft, x, y, ms) => ({ attributes: { PIN: pin, situs_addr_line_1: `${pin} EXAMPLE ST`, prop_class_pardat: 'RES', liv_sq_ft: sqft, sale_amt1: price, sale_date1: ms, doc_num1: `D${pin}`, INSIDE_X: x, INSIDE_Y: y } });
  let call = 0;
  const client = { async get(u) { urls.push(u); call++; const feats = call === 1 ? [comp('1', 300000, 1500, -87.87, 42.47, Date.UTC(2026, 5, 1))]
    : [comp('1', 300000, 1500, -87.87, 42.47, Date.UTC(2026, 5, 1)), comp('2', 330000, 1400, -87.875, 42.475, Date.UTC(2026, 3, 1)), comp('3', 285000, 1600, -87.86, 42.48, Date.UTC(2026, 1, 1))];
    return { status: 200, text: JSON.stringify({ features: feats }) }; } };
  const r = await tp.findComparables(client, { subject: PARCEL, lat: 42.472, lon: -87.868, today: '2026-12-07' });
  assert.equal(r.radius_miles, 1.0, 'widened because the first pass found one');
  assert.equal(r.comps.length, 3);
  const where = new URLSearchParams(urls[0].split('?')[1]).get('where');
  for (const part of ["sale_date1 >= date '2025-12-07'", 'sale_amt1 >= 25000', "prop_class_pardat = 'RES'", 'liv_sq_ft >= 1125 AND liv_sq_ft <= 1875', "PIN <> '0400000001'"])
    assert.ok(where.includes(part), `query lacks ${part}`);
  assert.ok(r.comps[0].distance_miles <= r.comps[1].distance_miles);
});

test('preliminary indication: median $/sqft × subject size, with its range; null below three comps', () => {
  const comps = [{ sale_amt1: 300000, liv_sq_ft: 1500 }, { sale_amt1: 330000, liv_sq_ft: 1400 }, { sale_amt1: 285000, liv_sq_ft: 1600 }];
  const p = tp.preliminaryIndication(1500, comps);   // $/sqft: 178.125, 200, 235.71 → median 200
  assert.equal(p.median_price_per_sqft, 200);
  assert.equal(p.indication, 300000);
  assert.equal(p.low, 267000);
  assert.equal(p.high, 354000);
  assert.match(p.status, /not an appraisal/);
  assert.equal(tp.preliminaryIndication(1500, comps.slice(0, 2)), null);
  assert.equal(tp.preliminaryIndication(null, comps), null);
});
