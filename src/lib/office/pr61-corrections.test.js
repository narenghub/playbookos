'use strict';
const { test } = require('node:test'); const assert = require('node:assert');
const { statedQuantity, inKg } = require('../quantity-unit');
const R = require('./enquiry-reference');
const { nextBatch } = require('./procurement-preparation');

test('a unit is stated or it is unknown, and mg is converted', () => {
  for (const u of [null, undefined, '', ' ', 'lb', 'x', 'g/kg', 'units', 0, {}]) assert.equal(statedQuantity(5, u).unit, null, String(u));
  assert.deepEqual(statedQuantity(500, 'mg'), { quantity: 0.5, unit: 'g' }); assert.deepEqual(statedQuantity('5', ' KG '), { quantity: 5, unit: 'kg' });
  assert.deepEqual(statedQuantity(250, 'grams'), { quantity: 250, unit: 'g' });
  for (const q of [null, '', ' ', 0, -1, 'NaN', '5kg', Infinity, [5], true]) assert.equal(statedQuantity(q, 'g').quantity, null, String(q));
  assert.equal(inKg(250, 'g'), 0.25); assert.equal(inKg(100, 'mg'), 0.0001); assert.equal(inKg(5, null), null);
});
test('the reference is valid only as the storefront signed it', () => {
  const k = { secret: 's' }; const v = R.build({ ref: 'abiozen:rfq:rfq_1', buyer: 'A@B.example', ...k });
  assert.deepEqual(R.verify([v], k), { ok: true, ref: 'abiozen:rfq:rfq_1', buyer: 'a@b.example' });
  assert.equal(R.verify([v.replace(/ /g, '\r\n ')], k).ok, true, 'a folded header is the same header');
  const why = (x, o = k) => R.verify(x, o).reason;
  assert.equal(why([]), 'no_reference'); assert.equal(why([v, v]), 'malformed_reference'); assert.equal(why([v], { secret: '' }), 'reference_cannot_be_checked');
  assert.equal(why([v.replace('rfq_1', 'rfq_2')]), 'forged_reference'); assert.equal(why([v], { secret: 'other' }), 'forged_reference');
  assert.equal(why([v.replace('v1', 'v2')]), 'malformed_reference'); assert.equal(why([v], { ...k, company: 'golfnex' }), 'reference_of_another_company');
});
test('the value the storefront tests also assert (abiozen/orders/tests_enquiry_alert_reference_dec23.py)', () => {
  assert.equal(R.build({ ref: 'abiozen:rfq:rfq_1', buyer: 'buyer@lab.example.org', secret: 'shared-test-value' }),
    'v1 ref=abiozen:rfq:rfq_1 buyer=YnV5ZXJAbGFiLmV4YW1wbGUub3Jn sig=06169e80cdfe6cbcbf5347cf573adf9361358e29befc872b2973ef2b07f79c07');
});
test('rotation reaches everything, whatever is added or removed', () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ subject: `s${String(i).padStart(4, '0')}` }));
  for (const n of [0, 1, 49, 50, 51, 130]) {
    let at = ''; const seen = new Set();
    for (let i = 0; i < Math.ceil(n / 50); i += 1) { const b = nextBatch(mk(n), at); assert.ok(b.length <= 50); b.forEach((x) => seen.add(x.subject)); at = b[b.length - 1].subject; }
    assert.equal(seen.size, n);
  }
  assert.equal(nextBatch(mk(3), 's0001-gone')[0].subject, 's0002', 'a removed place continues at the next one');
});
