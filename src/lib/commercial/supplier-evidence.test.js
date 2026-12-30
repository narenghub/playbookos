// SUPPLIER EVIDENCE — a capability statement is not a quotation.
//   node --test src/lib/commercial/supplier-evidence.test.js
//
// The property under test is a refusal, not a computation. Two real supplier
// replies sit behind these cases: one names a molecule and a 500 g / 1 kg pack,
// the other cites a US DMF. Both read like commercial progress. Neither carries
// a price, a currency, an incoterm or a validity date, so neither can price a
// 1 g order, and the system must say so rather than produce a number.
//
// Pure module, no database: every case here runs on the functions themselves.

const { test } = require('node:test');
const assert = require('node:assert');

const SE = require('./supplier-evidence');

// ---------------------------------------------------------------- completeness

test('a bare price is a capability statement, and names what is missing', () => {
  const r = SE.quoteCompleteness({ priceAmountMinor: 150000 });
  assert.strictEqual(r.classification, 'capability');
  assert.strictEqual(r.complete, false);
  // The recruiter must be told WHICH fields to go and ask for.
  assert.ok(r.missing.includes('currency'));
  assert.ok(r.missing.includes('incoterm'));
  assert.ok(r.missing.includes('quote validity date'));
  assert.ok(r.missing.some((m) => m.startsWith('price basis')));
});

test('all five required fields present makes it a quotation', () => {
  const r = SE.quoteCompleteness({
    priceAmountMinor: 150000, priceCurrency: 'USD', priceBasis: 'per_g',
    incoterm: 'CIF', quoteValidUntil: '2027-01-31',
  });
  assert.strictEqual(r.classification, 'quotation');
  assert.deepStrictEqual(r.missing, []);
  assert.deepStrictEqual(r.invalid, []);
});

test('a float price is refused — money is integer minor units', () => {
  const r = SE.quoteCompleteness({
    priceAmountMinor: 1500.75, priceCurrency: 'USD', priceBasis: 'per_g',
    incoterm: 'CIF', quoteValidUntil: '2027-01-31',
  });
  assert.ok(r.invalid.includes('priceAmountMinor'));
  assert.strictEqual(r.classification, 'capability');
});

test('an unrecognised basis is echoed back, not coerced', () => {
  const r = SE.quoteCompleteness({
    priceAmountMinor: 1500, priceCurrency: 'USD', priceBasis: 'per_gram',
    incoterm: 'CIF', quoteValidUntil: '2027-01-31',
  });
  // 'per_gram' is nearly 'per_g'. Guessing which one they meant is how a
  // 1000x pricing error gets in.
  assert.ok(r.invalid.includes('priceBasis:per_gram'));
  assert.strictEqual(r.classification, 'capability');
});

test('a quoted zero is a real price, not an absent one', () => {
  const r = SE.quoteCompleteness({
    priceAmountMinor: 0, priceCurrency: 'USD', priceBasis: 'per_pack',
    incoterm: 'DAP', quoteValidUntil: '2027-02-28',
  });
  // A waived sample charge is a commitment. Only null/undefined is absent.
  assert.strictEqual(r.classification, 'quotation');
  assert.deepStrictEqual(r.missing, []);
});

// -------------------------------------------------------------------- validity

test('no validity date is unknown, never valid', () => {
  const r = SE.quoteValidity(null, '2026-12-30');
  assert.strictEqual(r.state, 'unknown');
  // An absent expiry is not an infinite one.
  assert.notStrictEqual(r.state, 'valid');
});

test('a past validity date is expired', () => {
  assert.strictEqual(SE.quoteValidity('2026-11-30', '2026-12-30').state, 'expired');
});

test('validity is inclusive of its last day', () => {
  assert.strictEqual(SE.quoteValidity('2026-12-30', '2026-12-30').state, 'valid');
});

test('a non-date validity is reported, not parsed', () => {
  const r = SE.quoteValidity('30 days from quote', '2026-12-30');
  assert.strictEqual(r.state, 'unknown');
  assert.match(r.reason, /validity not a date/);
});

// ----------------------------------------------------------------- landed cost

test('a missing freight component is unknown, not a floor', () => {
  const r = SE.landedCostMinor({
    unitPriceMinor: 150000, dutyMinor: 0, handlingMinor: 2500, currency: 'USD',
  });
  assert.strictEqual(r.known, false);
  assert.ok(r.missing.includes('freightMinor'));
  // Treating absent freight as zero yields a confident number that is wrong.
  assert.strictEqual(r.landedMinor, undefined);
});

test('a complete build-up totals its components', () => {
  const r = SE.landedCostMinor({
    unitPriceMinor: 25000, freightMinor: 4200, dutyMinor: 625,
    handlingMinor: 250, currency: 'USD',
  });
  assert.strictEqual(r.known, true);
  assert.strictEqual(r.landedMinor, 30075);
  assert.strictEqual(r.currency, 'USD');
});

test('an explicit zero component is accepted', () => {
  const r = SE.landedCostMinor({
    unitPriceMinor: 25000, freightMinor: 0, dutyMinor: 0,
    handlingMinor: 0, currency: 'USD',
  });
  assert.strictEqual(r.known, true);
  assert.strictEqual(r.landedMinor, 25000);
});

test('no currency means no landed cost — nothing is converted', () => {
  const r = SE.landedCostMinor({
    unitPriceMinor: 25000, freightMinor: 4200, dutyMinor: 625, handlingMinor: 250,
  });
  assert.strictEqual(r.known, false);
  assert.ok(r.missing.includes('currency'));
});

test('a float component is refused', () => {
  const r = SE.landedCostMinor({
    unitPriceMinor: 250.5, freightMinor: 4200, dutyMinor: 625,
    handlingMinor: 250, currency: 'USD',
  });
  assert.strictEqual(r.known, false);
  assert.deepStrictEqual(r.invalid, ['unitPriceMinor']);
});

// ------------------------------------------------------------------ sell price

test('sell price at 35% margin on 10000 is 15385', () => {
  const r = SE.sellPriceMinor(10000, 0.35);
  assert.strictEqual(r.known, true);
  assert.strictEqual(r.sellMinor, 15385);
});

test('a 100% margin is refused rather than dividing by zero', () => {
  const r = SE.sellPriceMinor(10000, 1);
  assert.strictEqual(r.known, false);
  assert.match(r.reason, /margin must be/);
});

test('no landed cost means no sell price', () => {
  const r = SE.sellPriceMinor(null, 0.35);
  assert.strictEqual(r.known, false);
});

// ------------------------------------------------------------- the real case

test('a 500 g pack offer does not become a 1 g quote', () => {
  // Shape of the Alivus 15 Oct reply: molecule confirmed, pack size given,
  // no price, no currency, no incoterm, no validity.
  const r = SE.quoteCompleteness({
    priceAmountMinor: null, priceCurrency: null, priceBasis: null,
    incoterm: null, quoteValidUntil: null,
  });
  assert.strictEqual(r.classification, 'capability');
  assert.strictEqual(r.missing.length, 5);
  // And with no price there is nothing to build a landed cost from.
  assert.strictEqual(SE.landedCostMinor({ currency: 'USD' }).known, false);
});
