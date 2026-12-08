'use strict';
// ── INVESTMENT OPPORTUNITY SCORING (Founder Directive 006 §6) ──────────────────
//
// Configurable weights (Directive 006 defaults below). Each component scores 0–1 from evidence; a
// MISSING component scores 0 and lowers CONFIDENCE (the weight share that rested on evidence). The
// score never decides anything alone: legal, title, compliance and capital are separate GATES, each
// pass / fail / unknown, and any gate that is not 'pass' holds the recommendation at research or
// reject — however high the score (Master Plan §13).
//
// Foreclosure deadlines, hardship and inferred motivation are not inputs; passing one throws.

const ENGINE_VERSION = 'scoring.2026-12-07';
const DEFAULT_WEIGHTS = Object.freeze({ profitability: 25, capital_affordability: 20, valuation_evidence: 15, renovation_feasibility: 15,
  ownership_title_readiness: 10, local_resale_demand: 10, operational_proximity: 5 });
const GATES = ['legal', 'title', 'compliance', 'capital'];
const FORBIDDEN = /days_to_sale|deadline|auction|hardship|motivat|distress|urgency/i;

class ScoringInputError extends TypeError {}
const clamp = (v) => Math.max(0, Math.min(1, v));

function validateWeights(w) {
  const keys = Object.keys(DEFAULT_WEIGHTS);
  for (const k of Object.keys(w)) if (!keys.includes(k)) throw new ScoringInputError(`unknown weight ${k}`);
  for (const k of keys) if (!Number.isFinite(w[k]) || w[k] < 0) throw new ScoringInputError(`weight ${k} must be a non-negative number`);
  const total = keys.reduce((s, k) => s + w[k], 0);
  if (total !== 100) throw new ScoringInputError(`weights must total 100, not ${total}`);
  return w;
}

/**
 * Component inputs (all optional; absence = missing):
 *   profitability:        { conservative_profit_cents, min_profit_cents }
 *   capital_affordability:{ cash_required_cents, available_capital_cents }
 *   valuation_evidence:   { status ('reviewed'|'preliminary'), included, spread_bps }
 *   renovation_feasibility:{ status ('complete'|'incomplete'), basis, total_cents, max_cents }
 *   ownership_title_readiness:{ owner_verified, title_commitment }
 *   local_resale_demand:  { recorded_sales_12m_half_mile }
 *   operational_proximity:{ miles_from_base, max_miles }
 * gates: { legal, title, compliance, capital } each 'pass'|'fail'|'unknown'
 */
function scoreOpportunity({ weights = DEFAULT_WEIGHTS, components = {}, gates = {} } = {}) {
  for (const k of Object.keys(components)) if (FORBIDDEN.test(k)) throw new ScoringInputError(`"${k}" cannot be scored`);
  for (const v of Object.values(components)) for (const k of Object.keys(v || {})) if (FORBIDDEN.test(k)) throw new ScoringInputError(`"${k}" cannot be scored`);
  const w = validateWeights({ ...weights });
  const c = components; const out = {};
  const put = (k, score, basis) => { out[k] = { weight: w[k], score: score === null ? null : clamp(score), points: score === null ? 0 : Math.round(clamp(score) * w[k] * 10) / 10, basis }; };
  const p = c.profitability;
  put('profitability', p && Number.isFinite(p.conservative_profit_cents) && p.min_profit_cents > 0 ? p.conservative_profit_cents / (2 * p.min_profit_cents) : null,
    p ? 'conservative-scenario profit against twice the minimum profit' : 'missing');
  const a = c.capital_affordability;
  put('capital_affordability', a && a.available_capital_cents > 0 && Number.isFinite(a.cash_required_cents) ? 1 - a.cash_required_cents / a.available_capital_cents : null,
    a ? 'share of available capital left after the cash required' : 'missing');
  const v = c.valuation_evidence;
  put('valuation_evidence', v ? (v.status === 'reviewed' ? 1 : 0.4) * clamp((v.included || 0) / 5) * (v.spread_bps > 2000 ? 0.6 : 1) : null,
    v ? 'reviewed comparables, count and spread' : 'missing');
  const r = c.renovation_feasibility;
  put('renovation_feasibility', r && r.status === 'complete' && r.max_cents > 0 ? (r.basis === 'inspected' ? 1 : 0.6) * (r.total_cents <= r.max_cents ? 1 : r.max_cents / r.total_cents) : null,
    r ? (r.status === 'complete' ? 'scope priced against the budget' : 'scope incomplete — counted as missing') : 'missing');
  const o = c.ownership_title_readiness;
  put('ownership_title_readiness', o ? (o.owner_verified ? 0.5 : 0) + (o.title_commitment ? 0.5 : 0) : null, o ? 'verified owner and title commitment' : 'missing');
  const d = c.local_resale_demand;
  put('local_resale_demand', d && Number.isFinite(d.recorded_sales_12m_half_mile) ? d.recorded_sales_12m_half_mile / 20 : null,
    d ? 'recorded sales within 0.5 mile in 12 months (20 or more = full)' : 'missing');
  const x = c.operational_proximity;
  put('operational_proximity', x && Number.isFinite(x.miles_from_base) ? 1 - x.miles_from_base / (x.max_miles || 60) : null, x ? 'distance from the operating base' : 'missing');

  const score = Math.round(Object.values(out).reduce((s, v2) => s + v2.points, 0) * 10) / 10;
  const evidenced = Object.values(out).filter((v2) => v2.score !== null).reduce((s, v2) => s + v2.weight, 0);
  const gateState = Object.fromEntries(GATES.map((g) => [g, ['pass', 'fail'].includes(gates[g]) ? gates[g] : 'unknown']));
  const failed = GATES.filter((g) => gateState[g] === 'fail'); const open = GATES.filter((g) => gateState[g] === 'unknown');
  const recommendation = failed.length ? 'reject_or_defer' : open.length || evidenced < 70 ? 'research_further' : score >= 60 ? 'proceed_to_offer_review' : 'reject_or_defer';
  return { engine_version: ENGINE_VERSION, weights: w, components: out, score, confidence_pct: evidenced, gates: gateState, recommendation,
    held_by: [...failed.map((g) => `${g} gate failed`), ...open.map((g) => `${g} gate not yet passed`), ...(evidenced < 70 ? [`only ${evidenced}% of the weight rests on evidence`] : [])],
    note: 'A score never overrides a legal, title, compliance or capital gate.' };
}

module.exports = { scoreOpportunity, DEFAULT_WEIGHTS, GATES, validateWeights, ScoringInputError, ENGINE_VERSION };
