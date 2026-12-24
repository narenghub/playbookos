'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assessQuoteEvidence } = require('./quote-evidence');

const good = { molecule_name: 'X', verified_by: 'a.person', verified_at: '2026-12-23', documented_cost_usd: 850,
  documented_cost_qty_kg: 0.5, cost_basis: 'supplier quotation 1, freight 2' };
const ask = (p, qtyKg = 0.5, total = 1000) => assessQuoteEvidence({ pricing: p && { ...good, ...p }, qtyKg, total });

test('exactly 15% is allowed and anything less is not', () => {
  assert.equal(ask({}).ok, true);
  assert.equal(ask({ documented_cost_usd: 851 }).reason, 'margin_below_minimum');
});
test('missing evidence is a refusal, never a default', () => {
  assert.equal(ask(null).reason, 'no_pricing');
  for (const p of [{ verified_by: null }, { verified_at: null }]) assert.equal(ask(p).reason, 'price_not_verified');
  for (const p of [{ documented_cost_usd: null }, { documented_cost_usd: 0 }, { documented_cost_usd: -5 },
    { documented_cost_qty_kg: null }, { cost_basis: null }, { cost_basis: 'est.' }]) assert.equal(ask(p).reason, 'cost_not_documented');
});
test('a cost for one quantity does not price another', () => {
  for (const kg of [0.4, 0.6, 25, 0, null, NaN]) assert.equal(ask({}, kg).reason, 'cost_is_for_another_quantity');
});
