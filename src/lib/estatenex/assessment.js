'use strict';
// ── ASSESSOR-IMPLIED VALUE ──────────────────────────────────────────────────
//
// An assessed value divided by the legal level of assessment for the parcel's county and class. It is the
// assessor's mass-appraisal estimate for TAX purposes: never a verified market value, never an ARV, and the
// caller must label it that way.
//
// Why this is not one constant. Illinois assesses non-farm property at 33⅓% of fair cash value
// (35 ILCS 200/9-145), but Cook County classifies by ordinance:
//   • major classes 1 (vacant), 2 (residential) and 3 (multi-family): 10% of market value;
//   • major class 5 (5a commercial, 5b industrial): 25%;
//   • incentive classes (6, 7, 8, 9, …) carry their own, time-limited levels — not derived here;
//   • class 2-39 is farmland valued at farm pricing — no market value can be implied from it.
// Dividing a Cook residential assessed value by ⅓ understated it about 3.3×; dividing a Cook EQUALIZED value
// (assessed × the state equalizer, about 3) by 10% would overstate it about 3×. So the kind of value matters
// as much as the county:
//   'assessed'        the assessor's / board's assessed value — convertible;
//   'equalized'       EAV (after the state or township multiplier) — NOT convertible here, refused;
//   'market_estimate' the assessor's own published market value — returned as is, still an assessor estimate.
// Anything not covered returns value:null with the reason, never a guess.

const LABEL = 'assessor-implied value — an assessment estimate for tax purposes, not a market value and not an ARV';
const NON_COOK_IL_LEVEL = 1 / 3;
const COOK_LEVELS = Object.freeze({ 1: 0.10, 2: 0.10, 3: 0.10, 5: 0.25 });
const COOK_FARM_CLASSES = new Set(['239']);

/** Cook class code → three digits ('2-03', '203', 'Class 203 …' → '203'), or null. */
function cookClassCode(propertyClass) {
  const m = String(propertyClass || '').match(/(?:^|\D)(\d)-?(\d{2})(?!\d)/);
  return m ? `${m[1]}${m[2]}` : null;
}

/** True when a non-Cook class description says farm/agricultural. */
const isFarmText = (c) => /\b(farm|agri)/i.test(String(c || ''));

function refuse(reason, extra = {}) { return { value: null, level: null, basis: null, reason, label: LABEL, ...extra }; }

/**
 * @param {object} a
 * @param {string} a.state            two-letter state ('IL')
 * @param {string} a.county           county name ('Cook', 'Lake', …)
 * @param {string} a.propertyClass    the source's class code or description
 * @param {number} a.value            the value in dollars
 * @param {string} [a.valueKind]      'assessed' (default) | 'equalized' | 'market_estimate'
 * @param {number|string} [a.assessmentYear]
 * @returns {{value:number|null, level:number|null, basis:string|null, reason:string|null, label:string}}
 */
function assessorImpliedValue({ state = 'IL', county, propertyClass, value, valueKind = 'assessed', assessmentYear = null } = {}) {
  const v = Number(value);
  if (!Number.isFinite(v) || v <= 0) return refuse('no assessed value recorded');
  if (String(state).toUpperCase() !== 'IL') return refuse(`no assessment rule for state ${state}`);
  const yr = assessmentYear ? ` (assessment year ${assessmentYear})` : '';
  if (valueKind === 'market_estimate') {
    return { value: Math.round(v), level: null, basis: `the assessor's own market estimate${yr}`, reason: null, label: LABEL };
  }
  if (valueKind === 'equalized') {
    return refuse('an equalized value (EAV) includes the state or township multiplier; it is not converted to a market value here');
  }
  if (valueKind !== 'assessed') return refuse(`unknown value kind '${valueKind}'`);
  if (!propertyClass) return refuse('the property class is unknown, so the level of assessment cannot be chosen');

  const c = String(county || '').replace(/\s+county$/i, '').trim().toLowerCase();
  if (!c) return refuse('the county is unknown');
  if (c === 'cook') {
    const code = cookClassCode(propertyClass);
    if (!code) return refuse(`'${propertyClass}' is not a Cook class code`);
    if (COOK_FARM_CLASSES.has(code)) return refuse(`Cook class ${code[0]}-${code.slice(1)} is farmland at farm pricing; no market value can be implied`);
    const level = COOK_LEVELS[code[0]];
    if (!level) return refuse(`Cook class ${code[0]}-${code.slice(1)} has an incentive, exempt or special level; not derived`);
    return { value: Math.round(v / level), level, basis: `Cook class ${code[0]}-${code.slice(1)} at ${level * 100}% (Cook County classification ordinance)${yr}`, reason: null, label: LABEL };
  }
  if (isFarmText(propertyClass)) return refuse('farm property is assessed on farm use, not market value');
  return { value: Math.round(v * 3), level: NON_COOK_IL_LEVEL,
    basis: `${county} County at 33⅓% (35 ILCS 200/9-145); township multipliers make this approximate${yr}`, reason: null, label: LABEL };
}

module.exports = { assessorImpliedValue, cookClassCode, COOK_LEVELS, NON_COOK_IL_LEVEL, LABEL };
