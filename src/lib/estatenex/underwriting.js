'use strict';
// ── ESTATENEX UNDERWRITING (Product Completion Directive, 14 Dec 2026 — module B4) ──
//
// One deterministic underwriting of a fix-and-flip, built ONLY from the engines that already carry the
// founder's policy (policy.js, readiness.capitalPlan). Nothing here relaxes a rule. Integer cents throughout.
//
// It answers, for one property:
//   • three resale cases — conservative, base, optimistic — at the price basis (when there is one)
//   • the renovation basis (a founder tier, or an amount), with the policy contingency
//   • cash and financed scenarios, acquisition, holding and selling costs
//   • the MAXIMUM PROFITABLE OFFER: the highest price at which every policy rule holds, on the CONSERVATIVE
//     resale case (cash, and financed on assumed terms until a lender quotes), plus the 20% contingency case
//   • the CAPITAL-AFFORDABLE OFFER: the highest price whose cash need fits the capital available after the
//     protected reserve
//   • the RECOMMENDED CEILING: the lower of the two — the number an offer may not exceed
//   • the combined downside at that ceiling, projected profit and return on invested cash
//
// Status, like the offer engine: 'blocked' (a material input is missing), 'preliminary' (computed on an
// estimate or on unconfirmed capital), 'approvable' (verified resale value, a contractor quote, confirmed
// capital and a stated reserve). It recommends nothing and commits to nothing.

const POLICY = require('./policy');
const { capitalPlan } = require('./readiness');

const ENGINE_VERSION = 'underwriting.2026-12-14';

// The founder's renovation tiers (14 Dec 2026). The screen uses the TOP of each band — conservative.
const RENOVATION_TIERS = Object.freeze({
  cosmetic: { min_cents: 1000000, max_cents: 2000000, label: 'cosmetic $10–20K' },
  light: { min_cents: 2000000, max_cents: 3500000, label: 'light $20–35K' },
  medium: { min_cents: 3500000, max_cents: 5000000, label: 'medium $35–50K' },
  heavy: { min_cents: 5000000, max_cents: null, label: 'heavy $50K+ (amount required)' },
});
const ACQUISITION = ['listed', 'judicial'];
const PRICE_BASES = ['asking', 'opening_bid', 'negotiated', 'proposed'];
const DEFAULTS = Object.freeze({ holding_months: 4, holding_monthly_cents: 150000, closing_cents: 300000, resale_bps: 700 });

class UnderwritingInputError extends TypeError {}
const isCents = (v) => Number.isSafeInteger(v) && v >= 0;
function needCents(v, name) {
  if (!isCents(v)) throw new UnderwritingInputError(`${name}: expected non-negative integer cents, got ${JSON.stringify(v)}`);
  return v;
}
const ALLOWED = new Set(['arv', 'renovation', 'holding_months', 'holding_monthly_cents', 'closing_cents', 'resale_bps', 'financing',
  'capital', 'price', 'acquisition', 'possession_allowance_cents']);

/** Highest whole-dollar price at which `ok(price)` holds; `ok` must be monotone (true for a prefix). null if none. */
function highestPassing(ok, start) {
  if (!ok(0)) return null;
  let lo = 0; let hi = Math.max(100, start);
  while (ok(hi)) { lo = hi; hi *= 2; if (hi > 1e12) return lo; }
  while (hi - lo > 100) { const mid = Math.floor((lo + hi) / 200) * 100; if (mid <= lo || mid >= hi) break; if (ok(mid)) lo = mid; else hi = mid; }
  return lo;
}

function underwrite(input) {
  if (!input || typeof input !== 'object') throw new UnderwritingInputError('inputs are required');
  for (const k of Object.keys(input)) if (!ALLOWED.has(k)) throw new UnderwritingInputError(`"${k}" is not an underwriting input — the owner's circumstances cannot affect the numbers`);
  const missing = []; const notes = [];

  // ── resale value: three cases, conservative required ──
  const a = input.arv || {};
  const arv = {};
  for (const c of ['conservative', 'base', 'optimistic']) {
    const v = a[`${c}_cents`];
    if (v === undefined || v === null) { arv[c] = null; continue; }
    arv[c] = needCents(v, `arv.${c}_cents`);
  }
  if (arv.conservative == null) missing.push('conservative resale value');
  if (arv.base == null) arv.base = arv.conservative;
  if (arv.optimistic == null) arv.optimistic = arv.base;
  if (arv.conservative != null && !(arv.conservative <= arv.base && arv.base <= arv.optimistic)) {
    throw new UnderwritingInputError('resale cases must be ordered: conservative ≤ base ≤ optimistic');
  }
  const arvBasis = a.basis === 'verified' ? 'verified' : 'preliminary';
  if (arvBasis !== 'verified') notes.push('resale value is preliminary (no reviewed comparable analysis)');

  // ── renovation ──
  const r = input.renovation || {};
  let reno = null;
  if (r.tier !== undefined && !RENOVATION_TIERS[r.tier]) throw new UnderwritingInputError(`renovation.tier must be one of ${Object.keys(RENOVATION_TIERS).join(', ')}`);
  if (r.cents !== undefined && r.cents !== null) reno = needCents(r.cents, 'renovation.cents');
  else if (r.tier && RENOVATION_TIERS[r.tier].max_cents != null) reno = RENOVATION_TIERS[r.tier].max_cents;
  if (r.tier === 'heavy' && reno != null && reno < RENOVATION_TIERS.heavy.min_cents) throw new UnderwritingInputError('a heavy renovation is at least $50,000');
  if (reno == null) missing.push(r.tier === 'heavy' ? 'renovation amount (heavy tier)' : 'renovation tier or amount');
  const renoBasis = r.basis === 'contractor_quote' ? 'contractor_quote' : 'estimate';
  if (renoBasis !== 'contractor_quote') notes.push('renovation is an estimate, not a contractor quote');

  // ── acquisition route ──
  const acquisition = input.acquisition || 'listed';
  if (!ACQUISITION.includes(acquisition)) throw new UnderwritingInputError(`acquisition must be one of ${ACQUISITION.join(', ')}`);

  // ── costs ──
  const months = input.holding_months == null ? DEFAULTS.holding_months : input.holding_months;
  if (!Number.isSafeInteger(months) || months < 1 || months > 36) throw new UnderwritingInputError('holding_months must be 1–36');
  const hold = input.holding_monthly_cents == null ? DEFAULTS.holding_monthly_cents : needCents(input.holding_monthly_cents, 'holding_monthly_cents');
  const closing = input.closing_cents == null ? DEFAULTS.closing_cents : needCents(input.closing_cents, 'closing_cents');
  const resaleBps = input.resale_bps == null ? DEFAULTS.resale_bps : input.resale_bps;
  if (!Number.isSafeInteger(resaleBps) || resaleBps < 0 || resaleBps > 2000) throw new UnderwritingInputError('resale_bps must be 0–2000');

  // ── financing: none, the policy's assumed terms, or stated terms with a source ──
  let financing = null;
  if (input.financing === 'assumed') { financing = POLICY.ASSUMED_FINANCING; notes.push('financing uses assumed conservative terms — no lender quote'); }
  else if (input.financing && typeof input.financing === 'object') {
    const f = input.financing;
    for (const k of ['rate_bps', 'points_bps', 'ltc_bps', 'ltv_arv_bps']) if (!Number.isSafeInteger(f[k]) || f[k] < 0 || f[k] > 10000) throw new UnderwritingInputError(`financing.${k} must be 0–10000 bps`);
    if (!f.source || String(f.source).trim().length < 5) throw new UnderwritingInputError('stated financing terms must name their source');
    financing = { draws: 4, draw_fee_cents: 0, reserve_months: 6, fees_cents: 0, ...f };
  }

  // ── capital ──
  const cap = input.capital || {};
  const available = cap.available_cents == null ? null : needCents(cap.available_cents, 'capital.available_cents');
  const reserve = cap.protected_reserve_cents == null ? null : needCents(cap.protected_reserve_cents, 'capital.protected_reserve_cents');
  if (available == null) missing.push('available capital');
  if (reserve == null) missing.push('protected reserve');
  if (available != null && reserve != null && reserve > available) throw new UnderwritingInputError('the protected reserve exceeds available capital');
  const capitalConfirmed = cap.confirmed === true;
  if (!capitalConfirmed) notes.push('capital is not confirmed by the founder');

  // ── price basis (optional) ──
  let price = null;
  if (input.price) {
    if (!PRICE_BASES.includes(input.price.basis)) throw new UnderwritingInputError(`price.basis must be one of ${PRICE_BASES.join(', ')}`);
    price = { cents: needCents(input.price.cents, 'price.cents'), basis: input.price.basis };
  }

  const inputsEcho = { arv: { ...arv, basis: arvBasis, source: a.source || null }, renovation: { cents: reno, tier: r.tier || null, basis: renoBasis },
    acquisition, holding_months: months, holding_monthly_cents: hold, closing_cents: closing, resale_bps: resaleBps,
    financing: financing ? { ...financing } : null, capital: { available_cents: available, protected_reserve_cents: reserve, confirmed: capitalConfirmed }, price };

  if (arv.conservative == null || reno == null) {
    return { engine_version: ENGINE_VERSION, status: 'blocked', missing, notes, inputs: inputsEcho };
  }

  // Judicial sale: the policy's harsher assumptions (unseen interior, possession, longer hold), cash basis.
  const J = POLICY.JUDICIAL_SALE_POLICY;
  const effReno = acquisition === 'judicial' ? Math.max(reno, J.assumed_renovation_cents) : reno;
  const possession = acquisition === 'judicial' ? Math.max(J.min_possession_allowance_cents, input.possession_allowance_cents || 0) : 0;
  const effClosing = closing + possession;
  const effMonths = acquisition === 'judicial' ? months + J.extra_holding_months : months;
  const effFinancing = acquisition === 'judicial' ? null : financing;   // a judicial sale is paid in cash
  if (acquisition === 'judicial' && financing) notes.push('a judicial sale is paid in cash: financing is ignored');
  const contingency = acquisition === 'judicial' ? J.contingency_bps : POLICY.INVESTMENT_POLICY.contingency_bps;

  const base = (arvCents) => ({ arv_cents: arvCents, renovation_cents: effReno, holding_months: effMonths, holding_monthly_cents: hold,
    closing_cents: effClosing, resale_bps: resaleBps, financing: effFinancing });
  const plan = (arvCents, p, cbps = contingency) => capitalPlan({ ...base(arvCents), contingency_bps: cbps, price_cents: p, price_basis: price ? price.basis : 'ceiling' });
  const invested = (pl) => (pl.base.financed ? pl.base.financed.capital_needed_cents : pl.base.cash.cash_required_cents);
  const summary = (pl) => {
    const ev = POLICY.evaluate(pl);
    const b = pl.base.financed || pl.base.cash; const d = pl.downside.financed || pl.downside.cash;
    const inv = invested(pl);
    return { basis: ev.basis, profit_cents: b.profit_cents, downside_profit_cents: d.profit_cents, invested_cents: inv,
      roic_bps: inv > 0 ? Math.floor((b.profit_cents * 10000) / inv) : null, cash_required_cents: pl.base.cash.cash_required_cents,
      capital_needed_cents: pl.base.financed ? pl.base.financed.capital_needed_cents : pl.base.cash.cash_required_cents,
      total_cost_cents: b.total_cost_cents, passes_policy: ev.pass, failed_rules: ev.failed };
  };

  // ── ceilings ──
  const policyCash = POLICY.maxOffer({ ...base(arv.conservative), financing: null }, { contingency_bps: contingency });
  const policyFinanced = effFinancing ? POLICY.maxOffer({ ...base(arv.conservative) }, { contingency_bps: contingency }) : null;
  const sensitivity = POLICY.maxOffer({ ...base(arv.conservative) }, { contingency_bps: Math.max(contingency, POLICY.INVESTMENT_POLICY.sensitivity_contingency_bps) });
  const policyMax = effFinancing ? (policyFinanced ? policyFinanced.max_offer_cents : null) : (policyCash ? policyCash.max_offer_cents : null);

  let affordable = null;
  if (available != null && reserve != null) {
    const budget = available - reserve;
    affordable = highestPassing((p) => invested(plan(arv.conservative, p)) <= budget, arv.conservative);
  }
  const candidates = [policyMax, affordable].filter((v) => v != null);
  const capitalKnown = available != null && reserve != null;
  // Unknown capital leaves the policy ceiling standing (status stays blocked); KNOWN capital that fits no
  // price means there is no ceiling at all.
  const ceiling = policyMax == null ? null : !capitalKnown ? policyMax : affordable == null ? null : Math.min(policyMax, affordable);
  const binding = policyMax == null ? 'no price meets the investment policy'
    : affordable == null && available != null && reserve != null ? 'capital: no price fits the capital after the reserve'
      : affordable != null && affordable < policyMax ? 'capital after the protected reserve' : 'investment policy';

  const cases = {};
  if (price) for (const c of ['conservative', 'base', 'optimistic']) cases[c] = summary(plan(arv[c], price.cents));

  const atCeiling = ceiling != null ? summary(plan(arv.conservative, ceiling)) : null;
  const priceCheck = price ? {
    price_cents: price.cents, basis: price.basis,
    within_policy: policyMax != null && price.cents <= policyMax,
    within_capital: affordable == null ? (available != null && reserve != null ? false : null) : price.cents <= affordable,
    within_ceiling: ceiling != null && price.cents <= ceiling,
  } : null;

  // An insufficient-capital result is a finding, not missing data.
  const findings = [];
  if (policyMax == null) findings.push('no purchase price meets every policy rule at the conservative resale value');
  if (available != null && reserve != null && (affordable == null || (policyMax != null && affordable < policyMax))) {
    findings.push(affordable == null ? 'insufficient capital: the project does not fit the capital after the protected reserve at any price'
      : 'capital, not the investment policy, limits the offer');
  }
  if (priceCheck && priceCheck.within_ceiling === false) findings.push('the price basis is above the recommended ceiling');

  const approvable = missing.length === 0 && arvBasis === 'verified' && renoBasis === 'contractor_quote' && capitalConfirmed;
  return {
    engine_version: ENGINE_VERSION,
    status: missing.length ? 'blocked' : approvable ? 'approvable' : 'preliminary',
    missing, notes, findings, inputs: inputsEcho,
    assumptions: { renovation_cents: effReno, contingency_bps: contingency, possession_allowance_cents: possession, holding_months: effMonths,
      financing_source: effFinancing ? effFinancing.source : null, policy: POLICY.INVESTMENT_POLICY.source,
      downside_case: POLICY.INVESTMENT_POLICY.downside.label },
    ceilings: {
      max_profitable_offer_cents: policyMax,
      max_profitable_offer_basis: effFinancing ? 'financed' : 'cash',
      cash_max_offer_cents: policyCash ? policyCash.max_offer_cents : null,
      financed_max_offer_cents: policyFinanced ? policyFinanced.max_offer_cents : null,
      max_offer_at_20pct_contingency_cents: sensitivity ? sensitivity.max_offer_cents : null,
      policy_binding_rule: effFinancing ? (policyFinanced && policyFinanced.binding) : (policyCash && policyCash.binding),
      capital_affordable_offer_cents: affordable,
      recommended_ceiling_cents: ceiling,
      ceiling_limited_by: binding,
      candidates_considered: candidates.length,
    },
    at_ceiling: atCeiling,
    cases,
    price_check: priceCheck,
  };
}

module.exports = { underwrite, UnderwritingInputError, ENGINE_VERSION, RENOVATION_TIERS, DEFAULTS, PRICE_BASES };
