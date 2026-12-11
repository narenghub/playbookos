// node --test src/lib/estatenex/missing-info.test.js
//
// Regression: the full research record listed "building size" as missing on every property,
// because it looked for 'building_sqft' while the connectors write 'living_sqft'.
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { CHARACTERISTICS, missingCharacteristics } = require('./missing-info');

const items = (facts) => missingCharacteristics(facts).map((m) => m.item);

test('a known living area is not reported as missing building size', () => {
  assert.ok(!items([{ field: 'living_sqft', value_numeric: 1280 }]).includes('building size'));
  assert.ok(!items([{ field: 'living_sqft', value_numeric: '1280' }]).includes('building size'), 'pg numerics arrive as strings');
});

test('no living area, a zero and a null are all missing — unknown is never zero', () => {
  assert.ok(items([]).includes('building size'));
  assert.ok(items([{ field: 'living_sqft', value_numeric: 0 }]).includes('building size'));
  assert.ok(items([{ field: 'living_sqft', value_numeric: '0' }]).includes('building size'));
  assert.ok(items([{ field: 'living_sqft', value_numeric: null }]).includes('building size'));
  assert.ok(items([{ field: 'year_built', value_numeric: 0 }]).includes('year built'));
});

test('all four characteristics known → nothing missing', () => {
  assert.deepStrictEqual(items([
    { field: 'living_sqft', value_numeric: 1500 }, { field: 'bedrooms', value_numeric: 3 },
    { field: 'year_built', value_numeric: 1962 }, { field: 'assessed_value', value_numeric: 41000 },
  ]), []);
});

test('every field the list asks for is one a connector actually writes', () => {
  const dir = path.join(__dirname, 'connectors');
  const src = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  for (const [field] of CHARACTERISTICS) {
    const written = new RegExp(`add\\('[a-z]+', '${field}'|field: '${field}'`).test(src);
    assert.ok(written, `no connector writes '${field}', so it would always be reported missing`);
  }
});
