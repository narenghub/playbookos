'use strict';
// ── ACQUISITION STRATEGY COMPARISON (Founder Directive 006 §10) ────────────────
//
// For one researched property, side by side, each at the CONSERVATIVE valuation and with a downside:
//   A  local fix-and-flip              — offer engine at conservative ARV; COMBINED downside (Directive 012 §1):
//                                        resale −10%, renovation +25%, 3 more months, which must still clear $10,000.
//   B  regional investor transaction   — wholesale engine; HELD unless assignment is legally available.
//   C  long-term rental                — rental engine; HELD without a rent figure.
//   D  reject or defer                 — the reasons, from the gates and the economics.
// Nothing here recommends contacting anyone. Owner circumstances are not inputs (the engines refuse them).

const { analyzeOffer } = require('./offer');
const { analyzeRental } = require('./rental');
const { INVESTMENT_POLICY, downsideInputs } = require('./policy');

function compareStrategies(x) {
  const { valuation, as_is_value_cents: asIs, renovation, costs, seller = null, assignment_permitted: assignOk = false,
    rental = null, min_profit_cents: minProfit, available_capital_cents: capital } = x;
  const out = { A: null, B: null, C: null, D: { reasons: [] } };
  const cons = valuation && valuation.scenarios ? valuation.scenarios.conservative * 100 : null;
  if (!cons) out.D.reasons.push('no conservative valuation — comparable sales not sufficient');
  const renoCents = renovation ? renovation.total_cents : null;
  if (!renoCents) out.D.reasons.push('no renovation estimate');
  if (renovation && renovation.status !== 'complete') out.D.reasons.push(`renovation scope ${renovation.status}: ${renovation.pending_inspection.length} categories still to inspect — the figure is a floor`);
  const base = (arv, reno, months) => ({
    strategy: 'fix_and_flip', arv: { cents: arv, basis: valuation.status === 'reviewed' ? 'verified' : 'preliminary', source: `${valuation.status} comparable-sales valuation (conservative)` },
    as_is_value: { cents: asIs || arv, basis: 'preliminary', source: asIs ? 'assessor-implied' : 'none — ARV used as placeholder' },
    renovation: { cents: reno, basis: renovation && renovation.basis === 'inspected' && renovation.status === 'complete' ? 'contractor_quote' : 'estimate', source: renovation ? renovation.total_meaning : 'none' },
    contingency_bps: 0, holding_months: months, holding_cost_monthly_cents: costs.holding_cost_monthly_cents,
    financing_cost_cents: costs.financing_cost_cents, acquisition_closing_cents: costs.acquisition_closing_cents, resale_cost_bps: costs.resale_cost_bps,
    min_profit_cents: minProfit, seller });
  if (cons && renoCents) {
    const a = analyzeOffer(base(cons, renoCents, costs.holding_months));
    const dn = downsideInputs({ arv_cents: cons, renovation_cents: renoCents, holding_months: costs.holding_months });
    const down = analyzeOffer({ ...base(dn.arv_cents, dn.renovation_cents, dn.holding_months), min_profit_cents: INVESTMENT_POLICY.min_downside_profit_cents });
    const baseMao = a.result ? a.result.maximum_allowable_offer_cents : null;
    const downMao = down.result ? down.result.maximum_allowable_offer_cents : null;
    const cash = a.result ? a.result.maximum_allowable_offer_cents + a.result.total_costs_excluding_purchase_cents - Math.round((cons * costs.resale_cost_bps) / 10000) : null;
    out.A = { status: a.status, max_offer_cents: a.result && a.result.maximum_allowable_offer_cents, viable: a.result && a.result.viable,
      cash_required_cents: cash, capital_fits: capital ? cash !== null && cash <= capital : null,
      downside: { case: INVESTMENT_POLICY.downside.label, min_profit_cents: INVESTMENT_POLICY.min_downside_profit_cents,
        max_offer_cents: downMao, viable: down.result && down.result.viable },
      // The cash ceiling meets BOTH the projected-profit and the downside rule: the lower of the two.
      policy_max_offer_cents: baseMao !== null && downMao !== null ? Math.min(baseMao, downMao) : null,
      binding: baseMao !== null && downMao !== null ? (downMao < baseMao ? 'combined downside' : 'projected profit') : null,
      not_approvable: a.not_approvable };
    if (a.result && !a.result.viable) out.D.reasons.push('A: no positive purchase price at the required profit on the conservative valuation');
    if (capital && cash !== null && cash > capital) out.D.reasons.push(`A: cash required exceeds available capital`);
  }
  if (cons && renoCents) {
    if (!assignOk) out.B = { status: 'held', reason: 'Illinois contract assignment is disabled pending counsel and licensing (225 ILCS 454/1-10)' };
    else {
      const b = analyzeOffer({ ...base(cons, renoCents, costs.holding_months), strategy: 'wholesale', wholesale: { end_buyer_min_profit_cents: minProfit } });
      out.B = { status: b.status, end_buyer_max_cents: b.result && b.result.wholesale.end_buyer_maximum_price_cents, max_fee_cents: b.result && b.result.wholesale.maximum_supportable_assignment_fee_cents };
    }
  }
  if (!rental) out.C = { status: 'held', reason: 'no rent figure — a HUD benchmark, signed lease or approved contract is needed' };
  else {
    const c = analyzeRental(rental);
    out.C = { status: c.status, noi_annual_cents: c.result && c.result.noi_annual_cents, dscr_bps: c.result && c.result.dscr_bps,
      cash_flow_annual_cents: c.result && c.result.cash_flow_annual_cents, worst_stress_dscr_bps: c.stress ? Math.min(...Object.values(c.stress).map((s) => s.dscr_bps ?? Infinity)) : null, not_approvable: c.not_approvable };
  }
  out.D.verdict = out.D.reasons.length ? 'defer' : 'continue research';
  return out;
}

module.exports = { compareStrategies };
