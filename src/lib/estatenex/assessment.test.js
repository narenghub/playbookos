'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { assessorImpliedValue, cookClassCode } = require('./assessment');

const cook = (cls, value, extra = {}) => assessorImpliedValue({ state: 'IL', county: 'Cook', propertyClass: cls, value, ...extra });
const lake = (cls, value, extra = {}) => assessorImpliedValue({ state: 'IL', county: 'Lake', propertyClass: cls, value, ...extra });

test('Cook residential classes are 10%, so the implied value is ten times the assessed value', () => {
  // 2-02 / 2-03 / 2-11: one-story residences and a 2–6 unit apartment building — all major class 2.
  for (const cls of ['202', '2-03', '211', 'Class 203 – One-story residence', '234']) {
    const r = cook(cls, 22000);
    assert.strictEqual(r.value, 220000, cls);
    assert.strictEqual(r.level, 0.10, cls);
    assert.match(r.basis, /10%/);
  }
});

test('the old ⅓ rule would have understated a Cook home about 3.3×', () => {
  const assessed = 22000;
  assert.strictEqual(cook('203', assessed).value, 220000);
  assert.notStrictEqual(cook('203', assessed).value, Math.round(assessed / (1 / 3)));   // 66,000 — the defect
});

test('Cook multi-family (class 3) is 10% and commercial (class 5) is 25%', () => {
  assert.strictEqual(cook('313', 50000).value, 500000);
  assert.strictEqual(cook('5-17', 50000).value, 200000);
  assert.strictEqual(cook('5-17', 50000).level, 0.25);
});

test('Cook farmland, incentive and exempt classes are not converted', () => {
  assert.strictEqual(cook('239', 5000).value, null);
  assert.match(cook('239', 5000).reason, /farm/);
  assert.strictEqual(cook('6-63', 5000).value, null);
  assert.strictEqual(cook('EX', 5000).value, null);
});

test('Lake residential records keep the statutory ⅓ level', () => {
  // As the Lake Tax Parcel layer delivers them: class_desc_pardat 'RES-Residential', assess_total_taxyr in dollars.
  const r = lake('RES-Residential', 68217);
  assert.strictEqual(r.value, 204651);
  assert.strictEqual(r.level, 1 / 3);
  assert.match(r.basis, /33⅓%/);
  assert.strictEqual(lake('FARM-Farm', 10000).value, null);
});

test('an equalized value is refused rather than divided by the assessment level', () => {
  const r = cook('203', 66000, { valueKind: 'equalized' });
  assert.strictEqual(r.value, null);
  assert.match(r.reason, /equalized/);
  assert.strictEqual(lake('RES-Residential', 66000, { valueKind: 'equalized' }).value, null);
});

test("the assessor's own market estimate is passed through, and still labelled as an assessor estimate", () => {
  const r = cook('203', 245000, { valueKind: 'market_estimate', assessmentYear: 2026 });
  assert.strictEqual(r.value, 245000);
  assert.match(r.label, /not a market value and not an ARV/);
});

test('missing value, class, county or a non-Illinois state yields null with a reason, never a guess', () => {
  for (const r of [cook('203', 0), cook('203', null), cook(null, 22000), lake('', 22000),
    assessorImpliedValue({ state: 'IL', county: '', propertyClass: '203', value: 22000 }),
    assessorImpliedValue({ state: 'IN', county: 'Lake', propertyClass: 'RES', value: 22000 })]) {
    assert.strictEqual(r.value, null);
    assert.ok(r.reason);
  }
});

test('every result carries the not-market-value label', () => {
  for (const r of [cook('203', 22000), lake('RES-Residential', 68217), cook('239', 1)]) assert.match(r.label, /not a market value/);
});

test('class-code parsing', () => {
  assert.strictEqual(cookClassCode('2-03'), '203');
  assert.strictEqual(cookClassCode('203'), '203');
  assert.strictEqual(cookClassCode('Class 2-11 apartment'), '211');
  assert.strictEqual(cookClassCode('RES-Residential'), null);
});

test('readiness and the pilot use the county-aware rule, not a flat ⅓', () => {
  const fs = require('fs'); const path = require('path');
  for (const f of ['readiness.js', 'pilot.js']) {
    const src = fs.readFileSync(path.join(__dirname, f), 'utf8');
    assert.ok(!/\/\s*ILLINOIS_ASSESSMENT_LEVEL/.test(src), `${f} still divides by the flat Illinois level`);
    assert.match(src, /assessorImpliedValue\(/, f);
  }
});
