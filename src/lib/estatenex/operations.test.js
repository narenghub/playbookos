'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeFinancials } = require('./operations');
const S = require('./operations-schema');

let id = 0;
const e = (category, dollars, date, { reversal = false } = {}) => {
  const natural = S.LEDGER_CATEGORIES[category];
  return { id: ++id, category, amount_cents: dollars * 100, occurred_on: date,
    direction: reversal ? (natural === 'outflow' ? 'inflow' : 'outflow') : natural, reverses_id: reversal ? 1 : null };
};

test('a cash flip: cost, profit, peak capital and return, by hand', () => {
  const f = computeFinancials([
    e('acquisition_price', 100000, '2027-01-10'), e('acquisition_cost', 3000, '2027-01-10'),
    e('renovation', 20000, '2027-02-01'), e('renovation', 15000, '2027-03-01'),
    e('holding_cost', 6000, '2027-04-01'),
    e('resale_proceeds', 200000, '2027-05-01'), e('selling_cost', 14000, '2027-05-01'),
  ]);
  // cost = 100,000 + 3,000 + 35,000 + 6,000 + 14,000 = 158,000; profit = 42,000
  assert.equal(f.total_cost_cents, 15800000);
  assert.equal(f.actual_profit_cents, 4200000);
  // cash out before the sale: 100k + 3k + 20k + 15k + 6k = 144,000 — the peak
  assert.equal(f.peak_capital_cents, 14400000);
  assert.equal(f.roic_bps, Math.floor((4200000 * 10000) / 14400000));   // 29.16%
  assert.equal(f.net_cash_cents, 4200000);
  assert.equal(f.capital_recovered, true);
});

test('loans move cash but are neither cost nor profit; the peak falls by the loan', () => {
  const f = computeFinancials([
    e('acquisition_price', 100000, '2027-01-10'), e('financing_proceeds', 80000, '2027-01-10'), e('financing_cost', 9000, '2027-04-30'),
    e('renovation', 30000, '2027-02-01'),
    e('resale_proceeds', 200000, '2027-05-01'), e('loan_repayment', 80000, '2027-05-01'), e('selling_cost', 14000, '2027-05-01'),
  ]);
  assert.equal(f.total_cost_cents, (100000 + 9000 + 30000 + 14000) * 100);
  assert.equal(f.actual_profit_cents, (200000 - 153000) * 100);
  assert.equal(f.loan_outstanding_cents, 0);
  // company cash: −100k +80k −30k −9k = −59k peak before the sale
  assert.equal(f.peak_capital_cents, 5900000);
  assert.equal(f.net_cash_cents, f.actual_profit_cents);
});

test('a reversal removes exactly the reversed amount from its category', () => {
  const f = computeFinancials([e('acquisition_price', 100000, '2027-01-10'), e('renovation', 5000, '2027-02-01'), e('renovation', 5000, '2027-02-02', { reversal: true })]);
  assert.equal(f.renovation_cents, 0);
  assert.equal(f.total_cost_cents, 10000000);
  assert.equal(f.sold, false);
  assert.equal(f.actual_profit_cents, null);
  assert.equal(f.roic_bps, null);
});

test('a loss is reported as a loss, and capital is not recovered', () => {
  const f = computeFinancials([e('acquisition_price', 150000, '2027-01-10'), e('renovation', 40000, '2027-02-01'),
    e('resale_proceeds', 180000, '2027-05-01'), e('selling_cost', 12000, '2027-05-01')]);
  assert.equal(f.actual_profit_cents, -2200000);
  assert.equal(f.capital_recovered, false);
  assert.ok(f.roic_bps < 0);
});

test('a judicial deposit counts toward the acquisition, and a refund reduces cost', () => {
  const f = computeFinancials([e('auction_deposit', 10000, '2027-01-12'), e('acquisition_price', 80000, '2027-01-13'), e('refund', 500, '2027-02-01')]);
  assert.equal(f.acquisition_cents, 9000000);
  assert.equal(f.total_cost_cents, 8950000);
});

test('every ledger category has exactly one direction and the cost list matches the outflow categories', () => {
  for (const [k, d] of Object.entries(S.LEDGER_CATEGORIES)) assert.ok(['inflow', 'outflow'].includes(d), k);
  const { COST } = require('./operations');
  for (const k of COST) assert.equal(S.LEDGER_CATEGORIES[k], 'outflow', `${k} is a cost`);
  assert.equal(S.LEDGER_CATEGORIES.loan_repayment, 'outflow');
  assert.ok(!COST.includes('loan_repayment'), 'a loan repayment is not a cost');
});

test('dates from the database (Date objects) order by calendar day, not by their text', () => {
  const d = (y, m, dd) => new Date(y, m - 1, dd);
  const f = computeFinancials([
    { ...e('acquisition_price', 100000, null), occurred_on: d(2027, 1, 14) },     // a Thursday
    { ...e('renovation', 20000, null), occurred_on: d(2027, 2, 1) },              // a Monday — sorts before "Thu" as text
    { ...e('resale_proceeds', 150000, null), occurred_on: d(2027, 5, 1) },
  ]);
  assert.equal(f.peak_capital_cents, 12000000);
});
