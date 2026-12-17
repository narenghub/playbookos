'use strict';
// ── COMPARABLE-SALES REVIEW AND VALUATION SCENARIOS (Founder Directive 006 §7) ─
//
// Deterministic. A NAMED REVIEWER decides, per comparable: arm's-length status (with its basis),
// condition class, inclusion (or the reason for exclusion). The reviewer also sets the adjustment
// rates; the engine only applies them, line by line, and shows its arithmetic.
//
//   • Size:      (subject sq ft − comp sq ft) × size rate ($/sq ft)
//   • Age:       (subject year built − comp year built) × age rate ($/year)
//   • Condition: the reviewer's dollar step between condition classes, toward the TARGET condition
//                (the subject as it is, for as-is; 'renovated', for after-repair)
//
// Scenarios from the adjusted prices of INCLUDED comparables: conservative = lower quartile, base =
// median, optimistic = upper quartile (linear interpolation). Status:
//   'reviewed'    ≥ 3 included comps, every one arm's-length VERIFIED, a named reviewer, all rates set.
//   'preliminary' anything less. An unadjusted median price per square foot is ALWAYS preliminary.
// 'reviewed' is still not an appraisal; a verified ARV in the database needs it AND a person's sign-off.

const ENGINE_VERSION = 'valuation.2026-12-07';
const ARMS = ['verified_arms_length', 'not_arms_length', 'unknown'];
const CONDITIONS = ['unrenovated', 'average', 'renovated'];
const MAX_AGE_MONTHS = 12;
const FORBIDDEN = /days_to_sale|auction|foreclosure|hardship|motivation|deadline/i;

class ValuationInputError extends TypeError {}
const monthsBetween = (a, b) => { const x = new Date(`${a}T00:00:00Z`); const y = new Date(`${b}T00:00:00Z`); return (y.getUTCFullYear() - x.getUTCFullYear()) * 12 + (y.getUTCMonth() - x.getUTCMonth()); };
function quantile(sorted, p) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * p; const lo = Math.floor(i); const hi = Math.ceil(i);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo));
}

/**
 * @param {object} x
 *   today, subject {living_sqft, year_built, condition}, target ('as_is'|'after_repair'),
 *   reviewer (name), rates {size_per_sqft, age_per_year, condition_step},
 *   comps [{id, address, price, sale_date, living_sqft, year_built, distance_miles, property_class,
 *           arms_length, arms_length_basis, condition, included, exclusion_reason}]
 */
function reviewValuation(x) {
  for (const k of Object.keys(x || {})) if (FORBIDDEN.test(k)) throw new ValuationInputError(`"${k}" is not a valuation input`);
  const { today, subject = {}, target, reviewer, rates = {}, comps = [] } = x || {};
  if (!today) throw new ValuationInputError('today is required');
  if (!['as_is', 'after_repair'].includes(target)) throw new ValuationInputError('target must be as_is or after_repair');
  const notes = []; const why = [];
  const targetCondition = target === 'after_repair' ? 'renovated' : subject.condition;
  if (!CONDITIONS.includes(targetCondition)) why.push(target === 'as_is' ? 'the subject\'s condition is unknown — an inspection sets it' : 'target condition invalid');
  for (const r of ['size_per_sqft', 'age_per_year', 'condition_step']) {
    if (!Number.isFinite(rates[r]) || rates[r] < 0) why.push(`adjustment rate ${r} not set by the reviewer`);
  }
  if (!reviewer || !String(reviewer).trim()) why.push('no named reviewer');

  const lines = comps.map((c) => {
    const row = { id: c.id, address: c.address, price: c.price, sale_date: c.sale_date, included: !!c.included, arms_length: c.arms_length,
      arms_length_basis: c.arms_length_basis || null, condition: c.condition, exclusion_reason: c.exclusion_reason || null, adjustments: {}, flags: [] };
    if (!ARMS.includes(c.arms_length)) throw new ValuationInputError(`comp ${c.id}: arms_length must be one of ${ARMS.join(', ')}`);
    if (c.arms_length === 'verified_arms_length' && !c.arms_length_basis) throw new ValuationInputError(`comp ${c.id}: an arm's-length verification needs its basis`);
    if (!c.included && !c.exclusion_reason) throw new ValuationInputError(`comp ${c.id}: an excluded comparable needs a reason`);
    if (c.included && c.arms_length === 'not_arms_length') throw new ValuationInputError(`comp ${c.id}: a non-arm's-length sale cannot be included`);
    const age = monthsBetween(c.sale_date, today);
    if (age > MAX_AGE_MONTHS) row.flags.push(`closed ${age} months ago (over ${MAX_AGE_MONTHS})`);
    if (c.distance_miles > 1) row.flags.push(`${c.distance_miles} miles away`);
    if (subject.property_class && c.property_class && subject.property_class !== c.property_class) row.flags.push('different property class');
    let adjusted = c.price;
    if (Number.isFinite(rates.size_per_sqft) && subject.living_sqft && c.living_sqft) {
      row.adjustments.size = Math.round((subject.living_sqft - c.living_sqft) * rates.size_per_sqft); adjusted += row.adjustments.size;
    } else row.flags.push('no size adjustment (size unknown)');
    if (Number.isFinite(rates.age_per_year) && subject.year_built && c.year_built) {
      row.adjustments.age = Math.round((subject.year_built - c.year_built) * rates.age_per_year); adjusted += row.adjustments.age;
    } else row.flags.push('no age adjustment (year built unknown)');
    if (Number.isFinite(rates.condition_step) && CONDITIONS.includes(targetCondition) && CONDITIONS.includes(c.condition)) {
      row.adjustments.condition = (CONDITIONS.indexOf(targetCondition) - CONDITIONS.indexOf(c.condition)) * rates.condition_step; adjusted += row.adjustments.condition;
    } else row.flags.push('no condition adjustment (condition unknown)');
    row.adjusted_price = adjusted;
    return row;
  });

  const used = lines.filter((l) => l.included);
  const prices = used.map((l) => l.adjusted_price).sort((a, b) => a - b);
  if (used.length < 3) why.push(`${used.length} included comparable${used.length === 1 ? '' : 's'} — three or more are required`);
  const unverified = used.filter((l) => l.arms_length !== 'verified_arms_length').length;
  if (unverified) why.push(`${unverified} included comparable${unverified === 1 ? ' is' : 's are'} not verified as arm's length`);
  if (used.some((l) => l.flags.length)) notes.push('some included comparables carry flags; the reviewer accepted them');
  const scenarios = prices.length ? { conservative: quantile(prices, 0.25), base: quantile(prices, 0.5), optimistic: quantile(prices, 0.75) } : null;
  const spread = scenarios && scenarios.base ? Math.round(((scenarios.optimistic - scenarios.conservative) / scenarios.base) * 10000) : null;
  if (spread !== null && spread > 2000) notes.push(`the conservative-to-optimistic spread is ${(spread / 100).toFixed(1)}% of base — weak evidence`);
  return { engine_version: ENGINE_VERSION, target, target_condition: targetCondition || null, reviewer: reviewer || null,
    status: why.length ? 'preliminary' : 'reviewed', not_reviewed_because: why, notes, rates, comps: lines,
    included: used.length, scenarios, spread_bps: spread,
    disclaimer: 'A reviewed comparable-sales valuation is not an appraisal. Scenarios are quartiles of adjusted prices of included sales.' };
}

/** The unadjusted median $/sq ft indication — kept for contrast, always preliminary. */
function unadjustedIndication(subjectSqft, comps) {
  const ppsf = comps.filter((c) => c.living_sqft > 0).map((c) => c.price / c.living_sqft).sort((a, b) => a - b);
  if (!subjectSqft || ppsf.length < 3) return null;
  return { status: 'preliminary', median_price_per_sqft: Math.round(quantile(ppsf.map((v) => v * 100), 0.5)) / 100,
    indication: Math.round((quantile(ppsf.map((v) => v * 100), 0.5) / 100) * subjectSqft / 1000) * 1000 };
}

module.exports = { reviewValuation, unadjustedIndication, quantile, ValuationInputError, ENGINE_VERSION, ARMS, CONDITIONS };
