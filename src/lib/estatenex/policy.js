'use strict';
// ── ESTATENEX INVESTMENT POLICY (Founder Directive 012 §1) ────────────────────
//
// The conservative first-project policy, in one place, so the capital plan, the strategy comparison,
// the offer ceiling and the acquisition classification all apply the same rules. Not relaxed per property.
//
//   projected profit           ≥ $30,000
//   combined downside profit   ≥ $10,000   (resale −10%, renovation +25%, three more holding months — together)
//   return on invested cash    ≥ 25%       (profit ÷ the cash the project needs, reserve included when financed)
//   cash exposure              ≤ $65,000   per financed project
//   renovation contingency       15%, with a 20% sensitivity case

const INVESTMENT_POLICY = Object.freeze({
  min_profit_cents: 3000000,
  min_downside_profit_cents: 1000000,
  min_cash_return_bps: 2500,
  max_financed_exposure_cents: 6500000,
  contingency_bps: 1500,
  sensitivity_contingency_bps: 2000,
  downside: Object.freeze({ resale_factor_bps: 9000, renovation_factor_bps: 12500, extra_months: 3,
    label: 'resale −10%, renovation +25%, three more holding months' }),
  purchase_band_cents: Object.freeze([6000000, 12000000]),
  source: 'Founder Directive 012 §1',
});

// Used only until lender terms are received: the conservative end of published fix-and-flip terms.
const ASSUMED_FINANCING = Object.freeze({ rate_bps: 1350, points_bps: 250, ltc_bps: 8500, ltv_arv_bps: 8000, fees_cents: 150000,
  draws: 4, draw_fee_cents: 25000, reserve_months: 6, source: 'assumption — conservative published terms; no quote received' });

/** The combined downside inputs for a scenario. */
function downsideInputs({ arv_cents: arv, renovation_cents: reno, holding_months: m }) {
  const D = INVESTMENT_POLICY.downside;
  return { arv_cents: Math.round((arv * D.resale_factor_bps) / 10000), renovation_cents: Math.round((reno * D.renovation_factor_bps) / 10000),
    holding_months: m + D.extra_months };
}

/**
 * Evaluate a capital plan against every rule. Financed when the plan has a financed scenario (exposure and
 * return measured on capital needed, reserve included); otherwise cash (return on cash required; the
 * exposure rule is stated for financed projects and is reported, not applied).
 */
function evaluate(plan) {
  const P = INVESTMENT_POLICY;
  const financed = !!plan.base.financed;
  const b = financed ? plan.base.financed : plan.base.cash;
  const d = financed ? plan.downside.financed : plan.downside.cash;
  const invested = financed ? b.capital_needed_cents : b.cash_required_cents;
  const ret = invested > 0 ? Math.floor((b.profit_cents * 10000) / invested) : null;
  const rules = [
    { rule: 'projected profit', value_cents: b.profit_cents, threshold_cents: P.min_profit_cents, pass: b.profit_cents >= P.min_profit_cents },
    { rule: 'combined downside profit', value_cents: d.profit_cents, threshold_cents: P.min_downside_profit_cents, pass: d.profit_cents >= P.min_downside_profit_cents },
    { rule: 'return on invested cash', value_bps: ret, threshold_bps: P.min_cash_return_bps, pass: ret !== null && ret >= P.min_cash_return_bps },
    financed
      ? { rule: 'cash exposure', value_cents: invested, threshold_cents: P.max_financed_exposure_cents, pass: invested <= P.max_financed_exposure_cents }
      : { rule: 'cash exposure', value_cents: invested, threshold_cents: P.max_financed_exposure_cents, pass: null, note: 'the $65,000 limit applies to financed projects' },
  ];
  return { basis: financed ? 'financed' : 'cash', pass: rules.every((r) => r.pass !== false), failed: rules.filter((r) => r.pass === false).map((r) => r.rule), rules };
}

/**
 * The highest purchase price at which every rule holds, by bisection over whole dollars. Profit, downside and
 * return all fall as the price rises; exposure rises with it — so the passing set is a prefix of prices.
 * Returns null when no non-negative price passes. `binding` names the rule that stops a dollar more.
 */
function maxOffer(inputs, { contingency_bps = INVESTMENT_POLICY.contingency_bps } = {}) {
  const { capitalPlan } = require('./readiness');
  const at = (price) => evaluate(capitalPlan({ ...inputs, contingency_bps, price_cents: price, price_basis: 'policy ceiling' }));
  if (!at(0).pass) return null;
  let lo = 0; let hi = Math.max(100, inputs.arv_cents);
  while (at(hi).pass) hi *= 2;
  while (hi - lo > 100) { const mid = Math.floor((lo + hi) / 200) * 100; if (mid <= lo || mid >= hi) break; if (at(mid).pass) lo = mid; else hi = mid; }
  return { max_offer_cents: lo, binding: at(lo + 100).failed, contingency_bps, at_ceiling: at(lo) };
}

module.exports = { INVESTMENT_POLICY, ASSUMED_FINANCING, downsideInputs, evaluate, maxOffer };
