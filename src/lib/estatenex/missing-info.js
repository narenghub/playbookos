'use strict';

// Which property characteristics the full research record lists as MISSING.
//
// The field names are the ones the county connectors actually write (lake-tax-parcels.js and the
// Cook characteristics import). This list used to ask for 'building_sqft', a field no connector
// writes, so "building size" showed as missing on every property even when the living area was
// known. The regression test pins the names against what the connectors emit.
//
// A recorded value of 0 is not a known value: Lake County records 0 where nothing was recorded,
// and a house with 0 square feet or built in year 0 is an absence, not a fact.

const CHARACTERISTICS = [
  ['living_sqft', 'building size'],
  ['bedrooms', 'bedrooms'],
  ['year_built', 'year built'],
  ['assessed_value', 'assessed value'],
];

function isKnown(fact) {
  if (!fact) return false;
  if (fact.value_numeric != null && fact.value_numeric !== '') return Number(fact.value_numeric) > 0;
  return fact.value_text != null && String(fact.value_text).trim() !== '';
}

/** @param {Array<{field:string,value_numeric?:any,value_text?:any}>} facts */
function missingCharacteristics(facts) {
  const list = Array.isArray(facts) ? facts : [];
  return CHARACTERISTICS
    .filter(([field]) => !list.some((f) => f.field === field && isKnown(f)))
    .map(([, label]) => ({ item: label, why: 'not available from the collected sources' }));
}

module.exports = { CHARACTERISTICS, missingCharacteristics };
