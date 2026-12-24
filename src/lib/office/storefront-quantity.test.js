'use strict';
// The storefront sends what the buyer chose. The same table is asserted there, from the form to these two
// fields, in abiozen/orders/tests_quantity_unit_dec24.py; here, from the two fields to what is stored.
const { test } = require('node:test'); const assert = require('node:assert');
const { statedQuantity, inKg } = require('../quantity-unit');

const CASES = [ // quantity, quantity_unit -> stored quantity, stored unit, kilograms
  ['5', 'g', 5, 'g', 0.005], ['5', 'kg', 5, 'kg', 5], ['250', 'mg', 0.25, 'g', 0.00025], ['0.25', 'kg', 0.25, 'kg', 0.25],
  ['1000', 'g', 1000, 'g', 1], [250, 'mg', 0.25, 'g', 0.00025],
  ['5', null, 5, null, null], [null, 'g', null, 'g', null], [null, 'kg', null, 'kg', null], [null, null, null, null, null],
];
test('5 g is not 5 kg, and an unknown unit is not either', () => {
  for (const [q, u, quantity, unit, kg] of CASES) {
    assert.deepEqual(statedQuantity(q, u), { quantity, unit }, `${q} ${u}`); assert.equal(inKg(q, u), kg, `${q} ${u}`);
  }
});
