'use strict';
// ── ACQUISITION READINESS DOSSIER AND DAILY CYCLE (Founder Directive 006 §6–§10, §12, §13) ─────────
//
// Reads what the database holds about one property and puts the deterministic engines over it:
// valuation (reviewed if a person reviewed it, preliminary otherwise), renovation (the latest scope,
// or the Master Plan screening ALLOWANCE clearly labelled when no scope exists), scoring with separate
// gates, the A/B/C/D strategy comparison, and an explicit readiness decision listing every blocker.
// Nothing is written here except by the explicit run functions; nothing is inferred about the owner.

const { reviewValuation, unadjustedIndication } = require('./valuation');
const { blankScope } = require('./renovation');
const { scoreOpportunity, DEFAULT_WEIGHTS } = require('./scoring');
const { compareStrategies } = require('./strategies');
const { SCREENING_ASSUMPTIONS } = require('./pilot');
const { assessorImpliedValue } = require('./assessment');
const POLICY = require('./policy');
const { miles } = require('./connectors/lake-tax-parcels');

const BASE = { lat: 41.8853, lon: -87.6247, label: 'Chicago Loop (operating base)' };
// Founder Directive 007 §8 — screening parameters, not guarantees. Capital is unconfirmed; the screen uses
// the top of the stated range and says so.
const CAPITAL_SCREEN = Object.freeze({ capital_cents: { min: 10000000, max: 20000000, confirmed: false },
  purchase_band_cents: [6000000, 12000000], min_profit_cents: 3000000 });

/**
 * Portfolio feasibility — can these projects be carried AT THE SAME TIME (Directive 013 §5)?
 * capital: { capital_cents, reserve_cents, confirmed_by, confirmed_on } from the FOUNDER. Without a named confirmation
 *   nothing is computed: the screening band (CAPITAL_SCREEN) is an assumption, never a balance.
 * deployed_cents: cash already committed to holdings (operations.portfolio totals.capital_deployed_cents).
 * plans: [{ property_id, judicial, plan }] in rank order, plan = capitalPlan(...). A judicial sale is cash only: its
 *   financed scenario is ignored. Each project is charged its PEAK cash (financed: cash required + one draw float +
 *   the lender's liquidity reserve; cash: everything up front), counted once, and no resale proceeds are assumed
 *   before every project is funded. The split is reported: deposit/closing, rehab funding, carrying, exit risk.
 */
function portfolioFeasibility({ capital, deployed_cents: deployed = 0, plans }) {
  if (!capital || !Number.isInteger(capital.capital_cents) || !Number.isInteger(capital.reserve_cents) || !capital.confirmed_by || !capital.confirmed_on) {
    return { computed: false, reason: 'capital and reserve are not founder-confirmed; the screening band is an assumption, not available cash' };
  }
  if (!Number.isInteger(deployed) || deployed < 0) throw new Error('deployed_cents must be a non-negative integer');
  const free = capital.capital_cents - capital.reserve_cents - deployed;
  let remaining = free; const seen = new Set(); const rows = [];
  for (const { property_id: id, judicial, plan } of plans) {
    if (seen.has(id)) throw new Error(`property ${id} appears twice; each project is counted once`);
    seen.add(id);
    const fin = !judicial && plan.base.financed ? plan.base.financed : null;
    const peak = fin ? fin.capital_needed_cents : plan.base.cash.cash_required_cents;
    const downside = fin ? plan.downside.financed.profit_cents : plan.downside.cash.profit_cents;
    const split = fin
      ? { deposit_and_closing_cents: fin.cash_at_closing_cents, rehab_funding_cents: fin.cash_required_cents - fin.cash_at_closing_cents + fin.draw_float_cents, carrying_reserve_cents: fin.liquidity_reserve_cents }
      : { deposit_and_closing_cents: plan.price_cents, rehab_funding_cents: peak - plan.price_cents, carrying_reserve_cents: 0 };
    const fits = peak <= remaining;
    if (fits) remaining -= peak;
    rows.push({ property_id: id, basis: fin ? 'financed (stated terms)' : judicial ? 'cash only — judicial sale' : 'cash', peak_cash_cents: peak, ...split,
      exit_risk_downside_profit_cents: downside, fits, remaining_after_cents: remaining });
  }
  return { computed: true, confirmed_by: capital.confirmed_by, confirmed_on: capital.confirmed_on, free_cash_cents: free,
    funded: rows.filter((r) => r.fits).length, projects: rows, unallocated_cents: remaining };
}

/**
 * Per-property capital plan (Founder Directive 008 §6). Everything in integer cents.
 *   price_cents      the PRICE BASIS: an asking price for a listed property; for a sheriff-sale property
 *                    with no price, the maximum allowable offer — labelled as a ceiling, never a price.
 *   financing        optional PUBLISHED lender terms {ltc_bps, ltv_arv_bps, rate_bps, points_bps, fees_cents,
 *                    source}. Interest is charged on the whole loan for the whole hold (conservative).
 * Returns the cash scenario, the financed scenario if terms are given, and the COMBINED downside of each
 * (Directive 012 §1: resale −10%, renovation +25% and three more months, all at once). Profit is at the
 * conservative ARV. Contingency defaults to the policy's 15%.
 */
function capitalPlan({ price_cents: price, price_basis: basis, arv_cents: arvIn, renovation_cents: reno, contingency_bps: cbps = POLICY.INVESTMENT_POLICY.contingency_bps,
  holding_months: months, holding_monthly_cents: hold, closing_cents: close, resale_bps: rbps, financing = null }) {
  const one = (arv, renoC, m) => {
    const cont = Math.round((renoC * cbps) / 10000);
    const holding = hold * m;
    const resale = Math.round((arv * rbps) / 10000);
    const base = price + renoC + cont + close + holding;
    const cash = { cash_required_cents: base, total_cost_cents: base + resale, profit_cents: arv - resale - base };
    if (!financing) return { cash };
    const loan = Math.min(Math.round(((price + renoC) * financing.ltc_bps) / 10000), Math.round((arv * financing.ltv_arv_bps) / 10000));
    const points = Math.round((loan * financing.points_bps) / 10000);
    const interest = Math.round((loan * financing.rate_bps * m) / 120000);
    // Directive 010 §5 — draw timing and reserves. Renovation money is lent in arrears: the lender advances
    // the purchase share at closing and holds the rest back, reimbursing each completed tranche after its
    // inspection. So the investor fronts every tranche, and the cash high-water mark is everything the
    // investor ever puts in PLUS one tranche awaiting reimbursement. The reserve is held, not spent: months
    // of interest the investor must be able to carry (lenders commonly ask for this as liquidity).
    const draws = financing.draws || 4;
    const drawFees = (financing.draw_fee_cents || 0) * draws;
    const purchaseAdvance = Math.min(Math.round((price * financing.ltc_bps) / 10000), loan);
    const holdback = loan - purchaseAdvance;
    const cost = base + points + (financing.fees_cents || 0) + drawFees + interest;
    const cashRequired = cost - loan;
    const drawFloat = Math.ceil(holdback / draws);
    const reserve = Math.round((loan * financing.rate_bps) / 120000) * (financing.reserve_months ?? 6);
    return { cash, financed: { loan_cents: loan, points_cents: points, interest_cents: interest, fees_cents: financing.fees_cents || 0,
      draw_fees_cents: drawFees, purchase_advance_cents: purchaseAdvance, renovation_holdback_cents: holdback,
      cash_at_closing_cents: price + close + points + (financing.fees_cents || 0) - purchaseAdvance,
      cash_required_cents: cashRequired, draw_float_cents: drawFloat, peak_cash_cents: cashRequired + drawFloat,
      liquidity_reserve_cents: reserve, capital_needed_cents: cashRequired + drawFloat + reserve,
      total_cost_cents: cost + resale, profit_cents: arv - resale - cost } };
  };
  const base = one(arvIn, reno, months);
  const d = POLICY.downsideInputs({ arv_cents: arvIn, renovation_cents: reno, holding_months: months });
  return { price_basis: basis, price_cents: price, arv_cents: arvIn, base, downside: one(d.arv_cents, d.renovation_cents, d.holding_months),
    downside_case: POLICY.INVESTMENT_POLICY.downside.label,
    financing_source: financing ? financing.source : null, meets_min_profit: base.cash.profit_cents >= CAPITAL_SCREEN.min_profit_cents };
}

/**
 * Financed maximum allowable offer (Founder Directive 009 §5), solved independently of the cash ceiling.
 * The highest price P at which profit at the conservative ARV still meets the minimum, when the purchase
 * and renovation are financed on the given terms. Loan = min(ltc × (P + R), ltv_arv × ARV): two regimes,
 * each linear in P. Interest is charged on the full loan for the whole hold (conservative). Returns null
 * if no non-negative price works. Terms must name their source; a quote is not implied.
 */
function financedMaxOffer({ arv_cents: arv, renovation_cents: R, contingency_bps: cbps = POLICY.INVESTMENT_POLICY.contingency_bps, holding_months: m, holding_monthly_cents: hold,
  closing_cents: close, resale_bps: rbps, min_profit_cents: minP, financing: f }) {
  const fixed = R + Math.round((R * cbps) / 10000) + close + hold * m + (f.fees_cents || 0) + (f.draw_fee_cents || 0) * (f.draws || 4)
    + Math.round((arv * rbps) / 10000);
  const k = f.points_bps / 10000 + (f.rate_bps / 10000) * (m / 12);            // finance cost per dollar borrowed
  const ltc = f.ltc_bps / 10000; const cap = Math.round((arv * f.ltv_arv_bps) / 10000);
  // Regime 1 (loan-to-cost binds): arv − fixed − P − k·ltc·(P + R) = minP
  const p1 = Math.floor((arv - fixed - minP - k * ltc * R) / (1 + k * ltc));
  // Regime 2 (value cap binds): arv − fixed − P − k·cap = minP
  const p2 = Math.floor(arv - fixed - minP - k * cap);
  const r1ok = ltc * (p1 + R) <= cap; const r2ok = ltc * (p2 + R) >= cap;
  const P = r1ok ? p1 : r2ok ? p2 : Math.min(p1, p2);
  if (!(P >= 0)) return null;
  const loan = Math.min(Math.round(ltc * (P + R)), cap);
  return { max_offer_cents: P, loan_cents: loan, binding: loan === cap ? 'value cap' : 'loan-to-cost', financing_source: f.source };
}

/** Sheriff-sale screen: without a price, the plan is computed AT THE CEILING and says so (Directive 007 §7). */
function capitalScreen(d) {
  const A = d.strategies && d.strategies.A;
  if (!A || A.max_offer_cents == null) return { status: 'insufficient_evidence', why: 'no conservative valuation or renovation basis' };
  const [lo] = CAPITAL_SCREEN.purchase_band_cents;
  // Directive 012 §1: the cash ceiling meets the projected-profit AND the combined-downside rule.
  const mao = A.policy_max_offer_cents != null ? A.policy_max_offer_cents : A.max_offer_cents;
  // The financed ceiling meets every rule (profit, combined downside, 25% return, $65,000 exposure) on assumed
  // conservative terms until a lender quotes; the 20% contingency case is shown beside it.
  const financed = d.policy_inputs ? POLICY.maxOffer({ ...d.policy_inputs, financing: POLICY.ASSUMED_FINANCING }) : null;
  const sensitivity = d.policy_inputs ? POLICY.maxOffer({ ...d.policy_inputs, financing: POLICY.ASSUMED_FINANCING }, { contingency_bps: POLICY.INVESTMENT_POLICY.sensitivity_contingency_bps }) : null;
  const policy = { cash_max_offer_cents: mao, cash_binding: A.binding || null,
    financed_max_offer_cents: financed ? financed.max_offer_cents : null, financed_binding: financed ? financed.binding : null,
    financed_max_offer_at_20pct_contingency_cents: sensitivity ? sensitivity.max_offer_cents : null,
    financing_basis: POLICY.ASSUMED_FINANCING.source, rules: POLICY.INVESTMENT_POLICY.source };
  const cash = A.cash_required_cents;
  const cap = CAPITAL_SCREEN.capital_cents;
  return { status: mao < lo ? 'below_band' : cash <= cap.max ? 'compatible' : 'above_capital', price_basis: 'ceiling — not a price',
    max_offer_cents: mao, cash_required_at_ceiling_cents: cash, concurrent_at_min: Math.floor(cap.min / cash), concurrent_at_max: Math.floor(cap.max / cash),
    downside_max_offer_cents: A.downside.max_offer_cents, capital_confirmed: cap.confirmed, policy };
}

const OPERATING_RADIUS_MILES = 60;

async function load(q, propertyId) {
  const one = async (sql, p) => (await q(sql, p)).rows[0];
  const all = async (sql, p) => (await q(sql, p)).rows;
  const p = await one(`SELECT id, state, county, normalized_address, parcel_id, identity_status, latitude, longitude FROM estatenex_properties WHERE id=$1`, [propertyId]);
  if (!p) return null;
  const facts = Object.fromEntries((await all(`SELECT field, value_numeric, value_text FROM estatenex_property_current_facts WHERE property_id=$1`, [propertyId]))
    .map((f) => [f.field, f.value_numeric !== null ? Number(f.value_numeric) : f.value_text]));
  const comps = await all(`SELECT s.id, s.comp_address AS address, s.sale_date::text, s.transaction_price, s.distance_miles, s.living_sqft, s.included AS rule_included,
        s.adjustments->>'year_built' AS year_built, s.adjustments->>'property_class' AS property_class,
        r.arms_length, r.arms_length_basis, r.condition, r.included, r.exclusion_reason, r.reviewer
      FROM estatenex_comparable_sales s LEFT JOIN estatenex_comp_reviews_current r ON r.comp_id = s.id
      WHERE s.subject_property_id=$1 ORDER BY s.distance_miles NULLS LAST, s.id`, [propertyId]);
  const verifications = await all(`SELECT id, result, owner_name, ownership_type, document_ref, recording_date::text, reviewer, reviewed_at, conflict_note
      FROM estatenex_ownership_verifications WHERE property_id=$1 ORDER BY id`, [propertyId]);
  const documents = await all(`SELECT id, kind, document_ref, recording_date::text, filename, size_bytes, sha256, uploaded_by, uploaded_at
      FROM estatenex_evidence_documents WHERE property_id=$1 ORDER BY id`, [propertyId]);
  const valuationReviews = await all(`SELECT DISTINCT ON (target) id, target, status, result, reviewer, created_at FROM estatenex_valuation_reviews
      WHERE property_id=$1 ORDER BY target, id DESC`, [propertyId]);
  const scope = await one(`SELECT id, basis, status, result, prepared_by, created_at FROM estatenex_renovation_scopes WHERE property_id=$1 ORDER BY id DESC LIMIT 1`, [propertyId]);
  const weights = (await one(`SELECT weights FROM estatenex_scoring_configs ORDER BY id DESC LIMIT 1`)) || { weights: DEFAULT_WEIGHTS };
  const gates = Object.fromEntries((await all(`SELECT activity, status, basis FROM estatenex_jurisdiction_gates WHERE jurisdiction=$1`, [p.state])).map((g) => [g.activity, g]));
  const compliance = await one(`SELECT r.result, r.counsel_ref FROM estatenex_compliance_reviews r JOIN estatenex_deals d ON d.id = r.deal_id
      WHERE d.property_id=$1 ORDER BY r.id DESC LIMIT 1`, [propertyId]);
  const owner = await one(`SELECT owner_name, instrument_ref, interest_from::text, verification_id FROM estatenex_ownership_records
      WHERE property_id=$1 AND role='recorded_owner' AND verification_status='verified' AND interest_to IS NULL ORDER BY interest_from DESC NULLS LAST LIMIT 1`, [propertyId]);
  const liens = await all(`SELECT lien_type, holder_name, recorded_amount, recorded_on::text, document_number, lien_status, verified_payoff_amount FROM estatenex_liens WHERE property_id=$1`, [propertyId]);
  const auction = await one(`SELECT plaintiff, scheduled_for, auction_status, opening_bid, opening_bid_observed_at, judgment_amount, case_number FROM estatenex_auctions WHERE property_id=$1 ORDER BY updated_at DESC LIMIT 1`, [propertyId]);
  // The latest case on the parcel (a re-filing supersedes a dismissed case) and when anything about it was last observed.
  const fcase = await one(`SELECT c.case_number, c.status, c.lis_pendens_recorded_on::text,
         GREATEST(c.observed_at, (SELECT MAX(s.observed_at) FROM estatenex_distress_signals s WHERE s.property_id = c.property_id
            AND s.signal IN ('lis_pendens','court_disposition') AND (s.details->>'case_number') = c.case_number)) AS observed_at
       FROM estatenex_foreclosure_cases c WHERE c.property_id=$1 ORDER BY COALESCE(c.lis_pendens_recorded_on, c.filed_on) DESC NULLS LAST, c.id DESC LIMIT 1`, [propertyId]);
  // Directive 012 §4–§5: the latest listing (asking price, type, status, listed date) and the verified access facts.
  const listing = await one(`SELECT l.listing_type, l.listing_status, l.asking_price, l.listed_on::text, l.delisted_on::text, l.updated_at, s.key AS source_key
      FROM estatenex_listings l JOIN estatenex_sources s ON s.id = l.source_id WHERE l.property_id=$1 ORDER BY l.updated_at DESC LIMIT 1`, [propertyId]);
  const priceHistory = await all(`SELECT event_type, occurred_at::text, detail FROM estatenex_property_events WHERE property_id=$1 AND event_type IN ('listed','price_changed','delisted') ORDER BY occurred_at NULLS LAST, id`, [propertyId]);
  const access = Object.fromEntries((await all(`SELECT field, value_text, verification_status FROM estatenex_property_current_facts
      WHERE property_id=$1 AND field IN ('occupancy','inspection_access','seller_type') ORDER BY observed_at`, [propertyId])).map((f) => [f.field, f]));
  const offerApproval = await one(`SELECT a.id, a.decided_by, a.decided_at FROM estatenex_approval_refs a JOIN estatenex_deals d ON d.id = a.deal_id
      WHERE d.property_id=$1 AND a.action='enter:offer_approved' AND a.status='approved' ORDER BY a.id DESC LIMIT 1`, [propertyId]);
  const salesNearby = await one(`SELECT COUNT(*)::int n FROM estatenex_comparable_sales WHERE subject_property_id=$1 AND distance_miles <= 0.5 AND sale_date > CURRENT_DATE - 365`, [propertyId]);
  return { p, facts, comps, verifications, documents, valuationReviews, scope, weights: weights.weights, gates, compliance, owner, liens, auction, fcase, salesNearby: salesNearby.n,
    listing, priceHistory, access, offerApproval };
}

function subjectOf(d) {
  return { living_sqft: d.facts.living_sqft || null, year_built: d.facts.year_built || null, condition: undefined /* the assessor's condition code is not an inspection; a reviewer supplies it */, property_class: d.facts.property_class || null };
}
function compInputs(d) {
  return d.comps.map((c) => ({ id: Number(c.id), address: c.address, price: Number(c.transaction_price), sale_date: c.sale_date, living_sqft: c.living_sqft,
    year_built: c.year_built ? Number(c.year_built) : null, property_class: c.property_class, distance_miles: c.distance_miles === null ? null : Number(c.distance_miles),
    arms_length: c.arms_length || 'unknown', arms_length_basis: c.arms_length_basis || null, condition: c.condition || null,
    included: c.reviewer ? c.included : c.rule_included, exclusion_reason: c.reviewer ? c.exclusion_reason : (c.rule_included ? null : 'excluded by the selection rule') }));
}

/** Valuation: the latest stored review for the target, else an unreviewed preview over current comps. */
function valuationFor(d, target, today) {
  const stored = d.valuationReviews.find((v) => v.target === target);
  if (stored) return { ...stored.result, review_id: stored.id, stored: true };
  return { ...reviewValuation({ today, subject: subjectOf(d), target, reviewer: null, rates: {}, comps: compInputs(d) }), stored: false,
    note: 'Preview over unreviewed comparables. No adjustments are applied until a reviewer sets rates; quartiles are of recorded prices.' };
}

function renovationFor(d) {
  if (d.scope) return { ...d.scope.result, scope_id: d.scope.id };
  const S = SCREENING_ASSUMPTIONS;
  const sub = S.renovation_cents; const cont = Math.round((sub * S.contingency_bps) / 10000);
  return { basis: 'screening', status: 'incomplete', pending_inspection: blankScope().map((s) => s.category), lines: blankScope(),
    subtotal_cents: sub, contingency_bps: S.contingency_bps, contingency_cents: cont, total_cents: sub + cont,
    total_meaning: `Master Plan screening allowance (${S.renovation_note}) — a company assumption, NOT an estimate for this property`, allowance: true };
}

function gatesFor(d) {
  const latest = d.verifications[d.verifications.length - 1];
  const title = latest && latest.result === 'conflict' ? 'fail'
    : d.owner && d.documents.some((x) => x.kind === 'title_commitment') ? 'pass' : 'unknown';
  const purchase = d.gates.purchase_contract;
  const legal = purchase && purchase.status === 'allowed' ? 'pass' : 'unknown';
  const compliance = d.compliance ? (d.compliance.result === 'pass' ? 'pass' : 'fail') : 'unknown';
  return { legal, title, compliance, capital: 'unknown',
    why: { legal: purchase ? `${d.p.state} purchase-contract gate: ${purchase.status} — ${purchase.basis}` : 'no purchase gate recorded',
      title: title === 'pass' ? 'verified owner and a title commitment on file' : title === 'fail' ? 'the latest ownership verification is a conflict' : 'no title commitment; owner not verified from a deed',
      compliance: d.compliance ? `latest compliance review: ${d.compliance.result}` : 'no compliance review (requires a deal record and counsel where foreclosure is involved)',
      capital: 'available capital and the protected reserve are not confirmed by the founder (set them in underwriting)' } };
}

// The daily capital-compatible list. A property with a scheduled or postponed sheriff sale is screened ONLY on the
// cash-only judicial policy (no financing at a judicial sale), capped by capital; a financed or standard ceiling is
// never shown for it. Every other property keeps the standard cash ceiling.
function dailyScreen(x) {
  const J = x.judicial_sale_screen;
  if (J) {
    if (J.max_bid_cents == null || !x.policy_inputs) return null;
    const a = J.assumptions;
    const costs = Math.round(a.renovation_cents * (1 + a.contingency_bps / 10000)) + (x.policy_inputs.closing_cents || 0) + a.possession_allowance_cents
      + (x.policy_inputs.holding_monthly_cents || 0) * a.holding_months;
    const capitalBid = CAPITAL_SCREEN.capital_cents.max - costs;
    const ceiling = Math.min(J.max_bid_cents, capitalBid);
    if (!(ceiling > 0)) return null;
    return { property_id: x.property_id, address: x.address, basis: 'cash only — judicial sale', max_offer_cents: ceiling,
      judicial_max_bid_cents: J.max_bid_cents, capital_limited_bid_cents: capitalBid, binding: ceiling === capitalBid ? 'capital' : (J.binding || 'policy'),
      cash_required_at_ceiling_cents: ceiling + costs, financed_ceiling_cents: null, bidding_enabled: false, decision: x.decision };
  }
  if (x.capital_screen.status !== 'compatible') return null;
  return { property_id: x.property_id, address: x.address, basis: 'cash ceiling — listed or negotiated', max_offer_cents: x.capital_screen.max_offer_cents,
    cash_required_at_ceiling_cents: x.capital_screen.cash_required_at_ceiling_cents, downside_max_offer_cents: x.capital_screen.downside_max_offer_cents, decision: x.decision };
}

/**
 * The property ids a stage can be derived for: those with comparable sales researched, which is
 * what makes a valuation — and therefore a classification — possible at all. The same population
 * `dailySummary` screens.
 *
 * Exported so callers outside EstateNex can enumerate without naming an estatenex_ table.
 * `isolation.test.js` enforces that boundary, and it caught `operational-facts.js` reaching for
 * `estatenex_comparable_sales` directly on its first run. The rule is what keeps this schema's
 * shape changeable: one module owns the table names, everybody else asks it.
 */
async function researchedPropertyIds(q, { limit = 100 } = {}) {
  const n = Math.min(Math.max(Number(limit) || 100, 1), 250);
  const r = await q(`SELECT DISTINCT subject_property_id AS id FROM estatenex_comparable_sales ORDER BY 1 LIMIT ${n}`);
  return (r.rows || []).map((x) => Number(x.id));
}

/**
 * Exit decision (Directive 017). Pure and deterministic. Routes an opportunity that is ALREADY current and
 * undeferred; stale, pending or deferred records never reach it (inquiryCandidates excludes them first).
 *   own_flip     — economics pass AND capital/reserve founder-confirmed AND cash fits AND condition and title verified.
 *   investor_disposition_review — economics pass but the project does not fit our capital. ALWAYS blocked here:
 *                  counsel-approved structure, licensing (compliance.evaluate), disclosure, assignability, seller
 *                  consent, verified buyer demand and an approved fee must all exist first. No marketing, no contact.
 *   rental_review — rental.analyzeRental on verified inputs only; with none, every missing input is listed.
 *   rejected     — economics fail: never offered to another investor.
 */
function exitDecision({ plan, judicial = false, capital = null, free_cash_cents: freeIn = null, evidence = {}, jurisdiction = null, rental = null } = {}) {
  const P = require('./policy').INVESTMENT_POLICY;
  const { analyzeRental } = require('./rental');
  const { evaluate } = require('./compliance');
  const rentalOut = (() => { try { return analyzeRental(rental || {}); } catch (e) { return { status: 'blocked', missing: [], not_approvable: [e.message] }; } })();
  const rentalView = { status: rentalOut.status === 'approvable' ? 'approvable — needs a person' : rentalOut.missing && rentalOut.missing.length ? 'unknown' : 'preliminary',
    missing: rentalOut.missing || [], not_approvable: rentalOut.not_approvable || [] };
  if (!plan) return { route: 'insufficient_evidence', reason: 'no after-repair value or costs: economics cannot be computed', own_flip: null, disposition: null, rental: rentalView };
  const sc = judicial || !plan.base.financed ? plan.base.cash : plan.base.financed;
  const ds = judicial || !plan.downside.financed ? plan.downside.cash : plan.downside.financed;
  const fails = [];
  if (!(sc.profit_cents >= P.min_profit_cents)) fails.push(`projected profit ${sc.profit_cents} below ${P.min_profit_cents}`);
  if (!(ds.profit_cents >= P.min_downside_profit_cents)) fails.push(`downside profit ${ds.profit_cents} below ${P.min_downside_profit_cents}`);
  const cashReturnBps = sc.cash_required_cents > 0 ? Math.floor((sc.profit_cents * 10000) / sc.cash_required_cents) : null;
  if (!(cashReturnBps >= P.min_cash_return_bps)) fails.push(`cash return ${cashReturnBps} bps below ${P.min_cash_return_bps}`);
  if (fails.length) return { route: 'rejected', reason: `economics fail the policy: ${fails.join('; ')}`, own_flip: null,
    disposition: { status: 'not_offered', reason: 'bad economics are never passed to another investor' }, rental: rentalView };
  const confirmed = !!(capital && capital.confirmed_by && capital.confirmed_on && Number.isInteger(capital.capital_cents) && Number.isInteger(capital.reserve_cents));
  const free = confirmed ? (freeIn != null ? freeIn : capital.capital_cents - capital.reserve_cents) : null;
  const fits = confirmed ? sc.cash_required_cents <= free : null;
  const flipBlockers = [];
  if (!confirmed) flipBlockers.push('capital and reserve not founder-confirmed');
  else if (!fits) flipBlockers.push(`cash required ${sc.cash_required_cents} exceeds free capital ${free}`);
  if (!evidence.condition_verified) flipBlockers.push('condition not verified (inspection or contractor quote)');
  if (!evidence.title_verified) flipBlockers.push('title not verified (owner from deed and a title commitment)');
  const own = { status: flipBlockers.length ? 'blocked' : 'eligible — founder approval required', blockers: flipBlockers, cash_required_cents: sc.cash_required_cents, profit_cents: sc.profit_cents, downside_profit_cents: ds.profit_cents };
  let disposition = { status: 'not_needed', reason: 'fits our own capital' };
  if (fits === false) {
    const c = evaluate({ jurisdiction, strategy: 'wholesale', activity: 'assignment', units: evidence.units ?? null });
    disposition = { status: 'blocked', compliance: c.result,
      blockers: ['counsel-approved lawful structure', ...c.findings.map((f) => f.message), 'written disclosure and assignability confirmed', 'seller consent where required',
        'verified buyer demand (named, proof of funds)', 'founder-approved fee'],
      reason: 'profitable but outside our capital: investor review only after every blocker is cleared; no marketing, contact or contract' };
  } else if (fits === null) disposition = { status: 'undetermined', reason: 'capital not confirmed, so fit cannot be judged' };
  return { route: own.status.startsWith('eligible') ? 'own_flip' : fits === false ? 'investor_disposition_review' : 'own_flip_blocked',
    reason: own.status.startsWith('eligible') ? 'all own-flip gates pass' : own.blockers[0], own_flip: own, disposition, rental: rentalView };
}

/**
 * Today's inquiry candidates (Directive 015): live listed homes a person can ask the listing broker about today.
 * A candidate is the LATEST listing for a property that is 'active', was observed within freshDays, names a
 * listing broker, and is not deferred or rejected by classification. Everything else goes to the watchlist with
 * its reason. Ranked: advertised terms first, then asking at or under the policy ceiling, then most recently observed.
 * Availability is not purchase readiness: no lender approval, assumption eligibility or title is implied.
 */
const INQUIRY_FRESH_DAYS = 7;
// Cash already committed across ALL open deals and holdings, whatever the shortlist filter (Directive P0):
//   deployed   — net cash out of every active holding (operations.portfolio, the ledger);
//   renovation — approved renovation budget not yet spent on active holdings (budget lines minus renovation outflows);
//   offers     — the approved offer amount on every deal past offer approval and not yet closed (conservatively the
//                full amount: a loan is not counted until its terms are recorded and the deal closes).
// Spending within budget moves cash from `renovation` to `deployed` and never changes the total.
const COMMITTED_DEAL_STAGES = ['offer_approved', 'negotiation', 'under_contract', 'title_payoff_verification', 'financing_or_buyer', 'closing_approved'];
async function committedCapital(q) {
  const ops = require('./operations');
  const pf = await ops.portfolio(q);
  const deployed = pf.totals.capital_deployed_cents;
  const reno = (await q(`SELECT rp.id, rp.holding_id,
         COALESCE((SELECT SUM(l.budget_cents) FROM estatenex_renovation_lines l WHERE l.project_id = rp.id), 0)::bigint AS budget,
         COALESCE((SELECT SUM(e.amount_cents) FROM estatenex_ledger_entries e WHERE e.holding_id = rp.holding_id AND e.category = 'renovation' AND e.direction = 'outflow'), 0)::bigint AS spent
       FROM estatenex_renovation_projects rp JOIN estatenex_property_holdings h ON h.id = rp.holding_id
      WHERE rp.status IN ('budget_approved', 'active') AND h.disposed_on IS NULL`)).rows;
  const renovation = reno.reduce((t, r) => t + Math.max(0, Number(r.budget) - Number(r.spent)), 0);
  const deals = (await q(`SELECT id, (terms->'offer'->>'amount_cents')::bigint AS amount FROM estatenex_deals
      WHERE stage = ANY($1) AND terms ? 'offer'`, [COMMITTED_DEAL_STAGES])).rows;
  const offers = deals.reduce((t, d) => t + Math.max(0, Number(d.amount) || 0), 0);
  return { deployed_cents: deployed, renovation_remaining_cents: renovation, open_offer_cents: offers,
    total_cents: deployed + renovation + offers, active_holdings: pf.totals.active, open_deals: deals.length };
}

// Simultaneous deals: each candidate's own-flip cash counted once, in rank order, against capital minus reserve
// minus everything already committed (committedCapital), never against the shortlist alone.
function portfolioSummary(shown, capital, committed = null) {
  if (!capital || !capital.confirmed_by || !capital.confirmed_on || !Number.isInteger(capital.capital_cents) || !Number.isInteger(capital.reserve_cents)) {
    return { computed: false, reason: 'capital and reserve are not founder-confirmed' };
  }
  if (!committed || !Number.isInteger(committed.total_cents)) return { computed: false, reason: 'committed capital across open deals and holdings is not known' };
  const free = capital.capital_cents - capital.reserve_cents - committed.total_cents;
  const seen = new Set(); let remaining = free; const projects = [];
  for (const t of shown) {
    const own = t.exit_decision && t.exit_decision.own_flip; if (!own || seen.has(t.property_id)) continue; seen.add(t.property_id);
    const fits = own.cash_required_cents <= remaining; if (fits) remaining -= own.cash_required_cents;
    projects.push({ property_id: t.property_id, cash_required_cents: own.cash_required_cents, fits, remaining_after_cents: remaining });
  }
  return { computed: true, capital_cents: capital.capital_cents, reserve_cents: capital.reserve_cents, committed, free_cash_cents: free, projects, funded: projects.filter((r) => r.fits).length, unallocated_cents: remaining };
}
const CHANNELS = ['listing', 'judicial_sale', 'pre_foreclosure'];
async function inquiryCandidates(q, { today, limit = 5, freshDays = INQUIRY_FRESH_DAYS, state = null, county = null, city = null, channel = null, source = null, capital = null } = {}) {
  if (channel && !CHANNELS.includes(channel)) throw new Error(`channel must be one of ${CHANNELS.join(', ')}`);
  freshDays = Math.min(Math.max(Number(freshDays) || INQUIRY_FRESH_DAYS, 1), 30);
  const norm = (v) => (v == null || v === '' ? null : String(v).trim().toUpperCase());
  const F = { state: norm(state), county: norm(county), city: norm(city) };
  const src = source ? String(source).trim() : null;
  const inScope = (p) => (!F.state || norm(p.state) === F.state) && (!F.county || norm(p.county) === F.county) && (!F.city || norm(p.municipality) === F.city) && (!src || p.source_key === src);
  const day = today || new Date().toISOString().slice(0, 10);
  const n = Math.min(Math.max(Number(limit) || 5, 1), 5);
  const rows = (await q(`SELECT l.property_id, l.listing_type, l.listing_status, l.asking_price, l.listed_on::text, l.listing_url, l.contact_name, l.contact_phone,
         COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date)::text AS last_seen_at, ($1::date - COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date))::int AS age_days, p.normalized_address, p.county, p.state, p.municipality,
         (SELECT s0.key FROM estatenex_sources s0 WHERE s0.id = r.source_id) AS source_key,
         (SELECT f.value_text FROM estatenex_property_facts f WHERE f.property_id = l.property_id AND f.field = 'advertised_terms'
            AND f.verification_status <> 'superseded' ORDER BY f.observed_at DESC, f.id DESC LIMIT 1) AS advertised_terms,
         (SELECT f.value_date::text FROM estatenex_property_facts f WHERE f.property_id = l.property_id AND f.field = 'source_updated_on'
            AND f.verification_status <> 'superseded' ORDER BY f.observed_at DESC, f.id DESC LIMIT 1) AS source_updated_on
       FROM estatenex_listings l JOIN estatenex_source_records r ON r.id = l.source_record_id JOIN estatenex_properties p ON p.id = l.property_id
      WHERE l.id IN (SELECT DISTINCT ON (property_id) id FROM estatenex_listings ORDER BY property_id, updated_at DESC, id DESC)`, [day])).rows;
  const committedEarly = capital && capital.confirmed_by ? await committedCapital(q) : null;
  const freeCash = committedEarly ? capital.capital_cents - capital.reserve_cents - committedEarly.total_cents : null;
  const top = []; const watch = [];
  for (const x of rows) {
    if (channel && channel !== 'listing') break;
    if (!inScope(x)) continue;
    const base = { property_id: Number(x.property_id), address: x.normalized_address, county: x.county, listing_type: x.listing_type, status: x.listing_status,
      asking_price_cents: x.asking_price != null ? Math.round(Number(x.asking_price) * 100) : null, listed_on: x.listed_on, source_updated_on: x.source_updated_on,
      last_observed_at: x.last_seen_at, listing_url: x.listing_url, broker: x.contact_name ? { name: x.contact_name, phone: x.contact_phone || null } : null,
      advertised_terms: x.advertised_terms ? x.advertised_terms.split(';') : [], source_key: x.source_key || null };
    const why = [];
    if (x.listing_status !== 'active') why.push(`listing is ${x.listing_status}`);
    if (x.age_days > freshDays) why.push(`last observed ${x.age_days} days ago (over ${freshDays})`);
    if (!x.contact_name) why.push('no listing broker recorded');
    if (base.asking_price_cents == null) why.push('no published asking price');
    if (why.length) { watch.push({ ...base, excluded_because: why }); continue; }
    let d = null; try { d = await dossier(q, base.property_id, { today: day }); } catch (e) { watch.push({ ...base, excluded_because: [`dossier failed: ${e.message}`] }); continue; }
    const c = d.classification || {};
    if (c.stage === 'rejected_or_deferred') { watch.push({ ...base, excluded_because: [c.reason] }); continue; }
    const pi = d.policy_inputs;
    const plan = pi ? capitalPlan({ ...pi, price_cents: base.asking_price_cents, price_basis: 'asking price' }) : null;
    const assumable = base.advertised_terms.filter((t) => t.startsWith('assumable_'));
    const ask = ['confirm the listing is still active and not under contract', 'interior condition, known defects and inspection access'];
    if (assumable.length) ask.push('the servicer, unpaid balance, rate, arrears and whether the servicer will approve an investor or LLC (VA needs servicer approval; FHA assumptions are generally limited to owner-occupants); the cash needed to cover the seller\'s equity');
    if (base.advertised_terms.includes('seller_financing')) ask.push('the seller-financing terms offered, for attorney review');
    const evid = { condition_verified: !!(d.renovation && ['inspection', 'contractor_quote'].includes(d.renovation.basis)), title_verified: !!(d.gates && d.gates.title === 'pass') };
    const exit = exitDecision({ plan, capital, free_cash_cents: freeCash, evidence: evid, jurisdiction: x.state || null });
    if (exit.route === 'rejected') { watch.push({ ...base, excluded_because: [exit.reason] }); continue; }
    top.push({ ...base, stage: c.stage, exit_decision: exit,
      conservative_arv_cents: pi ? pi.arv_cents : null, arv_status: d.valuation && d.valuation.after_repair ? d.valuation.after_repair.status || 'estimated' : 'unknown',
      price_ceiling_cents: c.ceiling_cents ?? null,
      cash_required_at_asking_cents: plan ? plan.base.cash.cash_required_cents : null,
      profit_at_asking_cents: plan ? plan.base.cash.profit_cents : null, downside_profit_at_asking_cents: plan ? plan.downside.cash.profit_cents : null,
      unknown: [...(pi ? [] : ['after-repair value (comparable sales needed)']), ...(assumable.length ? ['loan balance, rate, servicer, investor eligibility'] : []), 'interior condition'],
      readiness: 'inquiry candidate — availability only; not purchase-ready, no lender, assumption or title approval implied',
      next_action: `Ask ${base.broker.name}${base.broker.phone ? ` (${base.broker.phone})` : ''}: ${ask.join('; ')}. No offer without founder approval.`,
      reasons: [...(base.advertised_terms.length ? [`advertises ${base.advertised_terms.join(', ').replace(/_/g, ' ')}`] : []),
        ...(c.ceiling_cents != null && base.asking_price_cents <= c.ceiling_cents ? ['asking at or under the policy ceiling'] : []),
        `observed ${x.age_days === 0 ? 'today' : `${x.age_days} day(s) ago`}`] });
  }
  // Foreclosure sales (judicial / sheriff): an authorized public auction, contact through the sale officer only.
  const seenIds = new Set([...top, ...watch].map((t) => t.property_id));
  const sales = (await q(`SELECT a.property_id, a.auction_status, a.scheduled_for, a.opening_bid, a.sale_authority, a.sale_location, a.case_number, src.name AS source_name, src.key AS source_key,
         COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date)::text AS last_seen_at,
         ($1::date - COALESCE((r.current_payload->>'observed_on')::date, r.last_seen_at::date))::int AS age_days, p.normalized_address, p.county, p.state, p.municipality
       FROM estatenex_auctions a JOIN estatenex_source_records r ON r.id = a.source_record_id JOIN estatenex_properties p ON p.id = a.property_id JOIN estatenex_sources src ON src.id = a.source_id
      WHERE a.id IN (SELECT DISTINCT ON (property_id) id FROM estatenex_auctions ORDER BY property_id, updated_at DESC, id DESC)`, [day])).rows;
  for (const x of sales) {
    if (channel && channel !== 'judicial_sale') break;
    if (!inScope(x)) continue;
    const pid = Number(x.property_id); if (seenIds.has(pid)) continue;
    const base = { property_id: pid, address: x.normalized_address, county: x.county, listing_type: 'judicial_sale', status: x.auction_status,
      asking_price_cents: x.opening_bid != null ? Math.round(Number(x.opening_bid) * 100) : null, listed_on: null, source_updated_on: null,
      sale_date: x.scheduled_for ? new Date(x.scheduled_for).toISOString().slice(0, 10) : null, last_observed_at: x.last_seen_at, listing_url: null,
      broker: x.sale_authority ? { name: x.source_name || x.sale_authority, phone: null, role: 'sale officer (public auction)' } : null, advertised_terms: [], source_key: x.source_key || null };
    const why = [];
    if (!['scheduled', 'postponed'].includes(x.auction_status)) why.push(`sale is ${x.auction_status}`);
    if (base.sale_date && base.sale_date < day) why.push('sale date has passed');
    if (x.age_days > freshDays) why.push(`sale status last observed ${x.age_days} days ago (over ${freshDays})`);
    if (!x.sale_authority) why.push('no sale officer recorded');
    if (why.length) { watch.push({ ...base, excluded_because: why }); continue; }
    let d = null; try { d = await dossier(q, pid, { today: day }); } catch (e) { watch.push({ ...base, excluded_because: [`dossier failed: ${e.message}`] }); continue; }
    const c = d.classification || {};
    if (c.stage === 'rejected_or_deferred') { watch.push({ ...base, excluded_because: [c.reason] }); continue; }
    const J = d.judicial_sale_screen;
    const jPlan = d.policy_inputs && J && J.max_bid_cents != null ? capitalPlan({ ...d.policy_inputs, price_cents: J.max_bid_cents, price_basis: 'judicial ceiling' }) : null;
    const exit = exitDecision({ plan: jPlan, judicial: true, capital, free_cash_cents: freeCash, evidence: { condition_verified: false, title_verified: !!(d.gates && d.gates.title === 'pass') }, jurisdiction: x.state || null });
    if (exit.route === 'rejected') { watch.push({ ...base, excluded_because: [exit.reason] }); continue; }
    top.push({ ...base, stage: c.stage, exit_decision: exit, conservative_arv_cents: d.policy_inputs ? d.policy_inputs.arv_cents : null,
      arv_status: d.valuation && d.valuation.after_repair ? d.valuation.after_repair.status || 'estimated' : 'unknown',
      price_ceiling_cents: J ? J.max_bid_cents : null, cash_required_at_asking_cents: null, profit_at_asking_cents: null, downside_profit_at_asking_cents: null,
      unknown: ['opening bid' + (base.asking_price_cents == null ? '' : ' (posted)'), 'interior condition (no inspection at a judicial sale)', 'occupancy', 'title (judicial sale makes no title guarantee)'].filter((u) => !(u.startsWith('opening bid') && base.asking_price_cents != null)),
      readiness: 'auction prospect — cash only; not purchase-ready; no bid without title review, occupancy assessment, confirmed terms and founder approval',
      next_action: `Re-check the sale on the ${x.source_name || x.sale_authority} list before ${base.sale_date}; confirm opening bid and terms with the sale officer. No bid without founder approval.`,
      reasons: [`scheduled sale ${base.sale_date}`, ...(J && J.max_bid_cents != null ? ['cash-only judicial ceiling computed'] : []), `observed ${x.age_days === 0 ? 'today' : `${x.age_days} day(s) ago`}`] });
    seenIds.add(pid);
  }
  // Pre-foreclosure filings: a prospect, but a private homeowner has no permitted contact route here.
  const filings = (await q(`SELECT c.property_id, c.case_number, c.status, c.lis_pendens_recorded_on::text AS recorded, p.normalized_address, p.county, p.state, p.municipality,
         (SELECT s1.key FROM estatenex_sources s1 WHERE s1.id = c.source_id) AS source_key
       FROM estatenex_foreclosure_cases c JOIN estatenex_properties p ON p.id = c.property_id WHERE c.status IN ('filed', 'judgment_entered')`)).rows;
  for (const x of filings) {
    if (channel && channel !== 'pre_foreclosure') break;
    if (!inScope(x)) continue;
    const pid = Number(x.property_id); if (seenIds.has(pid)) continue; seenIds.add(pid);
    watch.push({ property_id: pid, address: x.normalized_address, county: x.county, listing_type: 'pre_foreclosure', status: x.status, case_number: x.case_number,
      lis_pendens_recorded_on: x.recorded, broker: null, advertised_terms: [],
      excluded_because: ['pre-foreclosure filing: no permitted contact route (homeowner contact only through a counsel-cleared channel; no skip-tracing)'] });
  }
  const atCeiling = (t) => (t.price_ceiling_cents != null && t.asking_price_cents != null && t.asking_price_cents <= t.price_ceiling_cents ? 0 : 1);
  top.sort((a, b) => (b.advertised_terms.length > 0) - (a.advertised_terms.length > 0) || atCeiling(a) - atCeiling(b)
    || String(b.last_observed_at).localeCompare(String(a.last_observed_at)) || a.property_id - b.property_id);
  // Coverage: what EstateNex can actually say about the requested scope. No source or no legal review = not verified.
  const covState = F.state || 'IL';
  const srcRows = (await q(`SELECT key, kind, access_status, last_success_at FROM estatenex_sources WHERE UPPER(COALESCE(state,'')) = $1 OR (state IS NULL AND $1 = 'US')`, [covState])).rows;
  const jur = (await q(`SELECT status, legal_approval_ref FROM estatenex_jurisdictions WHERE UPPER(state) = $1`, [covState]).catch(() => ({ rows: [] }))).rows[0] || null;
  const by = (st) => srcRows.filter((r) => r.access_status === st).length;
  const source_options = srcRows.filter((r) => r.access_status !== 'prohibited').map((r) => ({ key: r.key, kind: r.kind, access_status: r.access_status,
    last_success_on: r.last_success_at ? new Date(r.last_success_at).toISOString().slice(0, 10) : null })).sort((a, b) => a.key.localeCompare(b.key));
  const coverage = { state: covState, jurisdiction_review: jur ? jur.status : 'not reviewed',
    sources: { total: srcRows.length, authorized: by('authorized'), manual_only: by('manual_only'), pending_review: by('pending_review'), prohibited: by('prohibited') },
    source_options, verdict: !srcRows.length ? 'no verified sources for this state — no availability claim' : !jur || !jur.legal_approval_ref ? 'sources registered; no legal approval recorded — research only' : 'sources and legal review recorded' };
  const shown = top.slice(0, n);
  const committed = await committedCapital(q);
  const portfolio = portfolioSummary(shown, capital, committed);
  return { as_of: day, fresh_days: freshDays, filters: { ...F, channel, source: src }, coverage, committed, portfolio, top: shown, more_candidates: Math.max(0, top.length - n), watchlist: watch.slice(0, 25), watchlist_total: watch.length,
    basis: 'latest listing or scheduled sale per property; active, observed within the window, with a broker or sale officer to ask; classification not deferred; pre-foreclosure filings only on the watchlist' };
}

async function dossier(q, propertyId, opts = {}) {
  const d = await dossierCore(q, propertyId, opts);
  if (d) {
    d.capital_screen = capitalScreen(d);
    // Sheriff-sale properties get their own preliminary screen (cash basis, harsher assumptions). Never a bid.
    const a = d.ownership && d.ownership.auction;
    d.judicial_sale_screen = a && ['scheduled', 'postponed'].includes(a.status) ? POLICY.judicialSaleScreen(d.policy_inputs) : null;
    d.classification = require('./classification').classify(d);
  }
  return d;
}
async function dossierCore(q, propertyId, { today, availableCapitalCents = null } = {}) {
  const d = await load(q, propertyId);
  if (!d) return null;
  const arv = valuationFor(d, 'after_repair', today);
  // As-is needs the subject's condition (set by an inspection). Without it, comparable prices are not an
  // as-is value, so the preview is withheld rather than shown as a second copy of the ARV quartiles.
  const asIsStored = d.valuationReviews.some((v) => v.target === 'as_is');
  const asIs = asIsStored ? valuationFor(d, 'as_is', today)
    : { status: 'unavailable', why: 'the subject\'s condition is unknown — an inspection sets it; until then no as-is value is derived from comparables', scenarios: null };
  const reno = renovationFor(d);
  const gates = gatesFor(d);
  const S = SCREENING_ASSUMPTIONS;
  // County- and class-specific (Cook classifies at 10%/25%, the rest of Illinois at ⅓); null when it cannot be derived.
  const assessed = assessorImpliedValue({ state: d.p.state, county: d.p.county, propertyClass: d.facts.property_class,
    value: d.facts.assessed_value, valueKind: 'assessed' }).value;
  const strategies = compareStrategies({ valuation: arv, as_is_value_cents: asIs.scenarios ? asIs.scenarios.conservative * 100 : (assessed ? assessed * 100 : null),
    renovation: reno, min_profit_cents: S.min_profit_cents, available_capital_cents: availableCapitalCents, assignment_permitted: false, rental: null,
    costs: { holding_months: S.holding_months, holding_cost_monthly_cents: S.holding_cost_monthly_cents, financing_cost_cents: S.financing_cost_cents,
      acquisition_closing_cents: S.acquisition_closing_cents, resale_cost_bps: S.resale_cost_bps } });
  const lat = d.p.latitude !== null ? Number(d.p.latitude) : null; const lon = d.p.longitude !== null ? Number(d.p.longitude) : null;
  const dist = lat !== null && lon !== null ? Math.round(miles(BASE.lat, BASE.lon, lat, lon) * 10) / 10 : null;
  const score = scoreOpportunity({ weights: d.weights, gates,
    components: {
      // Profitability needs a purchase price to measure against; there is none before a negotiation, so it
      // stays missing (and lowers confidence) rather than being scored from the offer ceiling itself.
      ...(availableCapitalCents && strategies.A && strategies.A.cash_required_cents !== null ? { capital_affordability: { cash_required_cents: strategies.A.cash_required_cents, available_capital_cents: availableCapitalCents } } : {}),
      ...(arv.included ? { valuation_evidence: { status: arv.status, included: arv.included, spread_bps: arv.spread_bps } } : {}),
      ...(reno.allowance ? {} : { renovation_feasibility: { status: reno.status, basis: reno.basis, total_cents: reno.total_cents, max_cents: 5000000 } }),
      ownership_title_readiness: { owner_verified: !!d.owner, title_commitment: d.documents.some((x) => x.kind === 'title_commitment') },
      local_resale_demand: { recorded_sales_12m_half_mile: d.salesNearby },
      ...(dist !== null ? { operational_proximity: { miles_from_base: dist, max_miles: OPERATING_RADIUS_MILES } } : {}),
    } });

  const blockers = [];
  if (d.p.identity_status !== 'verified') blockers.push({ item: 'Parcel identity', need: 'a person confirms the PIN against the county record (identity_status is ' + d.p.identity_status + ')' });
  if (!d.owner) blockers.push({ item: 'Recorded legal ownership', need: 'upload the recorded deed (or a title commitment) and have a second person verify it' });
  if (gates.title !== 'pass') blockers.push({ item: 'Title and payoff', need: 'title commitment; payoff statement for each mortgage; tax status' });
  if (arv.status !== 'reviewed') blockers.push({ item: 'Comparable review', need: arv.not_reviewed_because.join('; ') });
  if (reno.status !== 'complete' || reno.basis !== 'inspected') blockers.push({ item: 'Renovation scope', need: reno.allowance ? 'an inspection; every category is still "to inspect"' : `${reno.status} ${reno.basis} scope; inspected contractor quotes needed` });
  if (gates.compliance !== 'pass') blockers.push({ item: 'Compliance review', need: gates.why.compliance });
  if (gates.legal !== 'pass') blockers.push({ item: 'Legal approval', need: gates.why.legal });
  if (gates.capital !== 'pass') blockers.push({ item: 'Capital', need: gates.why.capital });
  const decision = blockers.length ? (strategies.A && strategies.A.viable === false ? 'defer' : 'research_required') : score.recommendation;
  return {
    property_id: d.p.id, as_of: today, address: d.p.normalized_address, parcel_id: d.p.parcel_id, identity_status: d.p.identity_status,
    ownership: { verified_owner: d.owner || null, verifications: d.verifications, documents: d.documents.map(({ sha256, ...x }) => ({ ...x, sha256: sha256.slice(0, 12) })),
      recorded_liens: d.liens, foreclosure_plaintiff_as_published: d.auction ? d.auction.plaintiff : null, auction: d.auction ? { scheduled_for: d.auction.scheduled_for, status: d.auction.auction_status, case_number: d.auction.case_number || null,
        // Both as published by the sale source. An opening bid is where bidding starts; a judgment is what the court found owed
        // on the judgment date. Neither is a current payoff.
        opening_bid_cents: d.auction.opening_bid != null ? Math.round(Number(d.auction.opening_bid) * 100) : null,
        opening_bid_observed_at: d.auction.opening_bid_observed_at || null,
        judgment_amount_cents: d.auction.judgment_amount != null ? Math.round(Number(d.auction.judgment_amount) * 100) : null } : null },
    comparables: compInputs(d), unadjusted_indication: unadjustedIndication(d.facts.living_sqft, compInputs(d).filter((c) => c.included).map((c) => ({ price: c.price, living_sqft: c.living_sqft }))),
    valuation: { after_repair: arv, as_is: asIs, assessor_implied_value: assessed ? { dollars: assessed, basis: 'assessed value ÷ ⅓ (35 ILCS 200/9-145) — an assessment, not a market value' } : null },
    renovation: reno, gates, score, strategies, decision, blockers,
    capital_screen: null,
    listing: d.listing ? { ...d.listing, asking_price_cents: d.listing.asking_price !== null ? Math.round(Number(d.listing.asking_price) * 100) : null } : null,
    price_history: d.priceHistory, access: d.access, offer_approval: d.offerApproval || null,
    foreclosure_case: d.fcase ? { case_number: d.fcase.case_number, status: d.fcase.status, lis_pendens_recorded_on: d.fcase.lis_pendens_recorded_on, observed_at: d.fcase.observed_at } : null,
    policy_inputs: arv.scenarios && arv.scenarios.conservative ? { arv_cents: arv.scenarios.conservative * 100,
      renovation_cents: reno.subtotal_cents != null ? reno.subtotal_cents : reno.total_cents, holding_months: S.holding_months,
      holding_monthly_cents: S.holding_cost_monthly_cents, closing_cents: S.acquisition_closing_cents, resale_bps: S.resale_cost_bps } : null,
    financing_research: require('./financing-research').financingResearch(d.liens),
    contact_eligibility: 'Not evaluated here. No owner outreach is authorised (Directive 006 §8); contact eligibility needs a verified owner, a contact from an approved source, a suppression check and a passing compliance review.',
  };
}

// ── DAILY INTELLIGENCE CYCLE (Directive 006 §12) ── prepared, not activated ───────────────────────
// ESTATENEX_DAILY_CYCLE_ENABLED must be '1' to record a run. The preview computes the same summary
// and writes nothing. Neither one collects from any source: collection runs are separate, per source,
// and only for sources whose access review authorises it.
function cycleEnabled(env = process.env) { return env.ESTATENEX_DAILY_CYCLE_ENABLED === '1'; }

async function dailySummary(q, { today }) {
  const all = async (sql, p = []) => (await q(sql, p)).rows;
  const one = async (sql, p = []) => (await q(sql, p)).rows[0];
  const since = `(($1::date - 1)::timestamp AT TIME ZONE 'America/Chicago')`;
  const records = await one(`SELECT COUNT(*) FILTER (WHERE first_seen_at >= ${since})::int new_records,
        COUNT(*) FILTER (WHERE last_changed_at >= ${since} AND first_seen_at < ${since})::int changed,
        COUNT(*) FILTER (WHERE removed_at_source_at >= ${since})::int removed FROM estatenex_source_records`, [today]);
  const cancellations = await all(`SELECT a.property_id, a.auction_status FROM estatenex_auctions a WHERE a.auction_status IN ('cancelled','postponed') AND a.updated_at >= ${since}`, [today]);
  const early = await one(`SELECT COUNT(*)::int n FROM estatenex_foreclosure_cases WHERE observed_at >= ${since}`, [today]);
  const ownership = await one(`SELECT COUNT(*) FILTER (WHERE result='verified')::int verified, COUNT(*) FILTER (WHERE result='conflict')::int conflicts,
        COUNT(*) FILTER (WHERE reviewed_at >= ${since})::int today FROM estatenex_ownership_verifications`, [today]);
  const tasks = await all(`SELECT task_type, status, COUNT(*)::int n FROM estatenex_research_tasks WHERE status IN ('open','in_progress','blocked') GROUP BY 1,2 ORDER BY 1,2`);
  const runs = await all(`SELECT s.key, r.status, r.error_count, r.started_at FROM estatenex_collection_runs r JOIN estatenex_sources s ON s.id=r.source_id
      WHERE r.started_at >= ${since} ORDER BY r.started_at DESC`, [today]);
  const sources = await all(`SELECT key, access_status, collection_enabled, operational_status, last_success_at FROM estatenex_sources ORDER BY key`);
  // Directive 007 §10: valuation readiness, capital-compatible opportunities, compliance blockers,
  // correspondence follow-ups and partner readiness.
  const researched = (await all(`SELECT DISTINCT subject_property_id AS id FROM estatenex_comparable_sales ORDER BY 1`)).map((r) => Number(r.id));
  const dossiers = [];
  for (const id of researched) { const x = await dossier(q, id, { today }); if (x) dossiers.push(x); }
  const valuation = { researched: dossiers.length, reviewed_arv: dossiers.filter((x) => x.valuation.after_repair.status === 'reviewed').length,
    comps_awaiting_review: (await one(`SELECT COUNT(*)::int n FROM estatenex_comparable_sales s WHERE NOT EXISTS (SELECT 1 FROM estatenex_comp_reviews r WHERE r.comp_id = s.id)`)).n };
  const compatible = dossiers.map(dailyScreen).filter(Boolean);
  const gatesOff = (await all(`SELECT jurisdiction, activity FROM estatenex_jurisdiction_gates WHERE status='disabled' ORDER BY jurisdiction, activity`)).map((g) => `${g.jurisdiction} ${g.activity}`);
  const compliance = { disabled_gates: gatesOff, properties_without_compliance_review: dossiers.filter((x) => x.gates.compliance !== 'pass').length };
  const corr = { awaiting_approval: (await one(`SELECT COUNT(*)::int n FROM estatenex_correspondence WHERE status='draft'`)).n,
    approved_not_sent: (await one(`SELECT COUNT(*)::int n FROM estatenex_correspondence WHERE status='approved'`)).n,
    follow_ups_due: await all(`SELECT a.county, a.department, a.next_follow_up::text FROM estatenex_agency_relationships a WHERE a.next_follow_up <= $1::date ORDER BY a.next_follow_up`, [today]) };
  const partners = await all(`SELECT category, status, COUNT(*)::int n FROM estatenex_partners GROUP BY 1,2 ORDER BY 1,2`);
  // Directive 012 §4: every property in one stage, with the reason and the evidence needed to advance.
  const totalProps = (await one(`SELECT COUNT(*)::int n FROM estatenex_properties`)).n;
  const stageOf = (x) => x.classification.stage === 'rejected_or_deferred' ? x.classification.outcome : x.classification.stage;
  const counts = { discovered: 0, screened: 0, verified: 0, inspection_ready: 0, acquisition_approved: 0, rejected: 0, deferred: 0 };
  for (const x of dossiers) counts[stageOf(x)] += 1;
  counts.discovered += totalProps - dossiers.length;
  const pipeline = { counts, policy: POLICY.INVESTMENT_POLICY.source,
    properties: dossiers.filter((x) => stageOf(x) !== 'discovered').map((x) => ({ property_id: x.property_id, address: x.address, stage: stageOf(x),
      reason: x.classification.reason || null, evidence_to_advance: x.classification.evidence_to_advance,
      asking_price_cents: x.classification.asking_price_cents, ceiling_cents: x.classification.ceiling_cents,
      cash_ceiling_cents: x.capital_screen.policy ? x.capital_screen.policy.cash_max_offer_cents : null,
      financed_ceiling_cents: x.capital_screen.policy ? x.capital_screen.policy.financed_max_offer_cents : null,
      listed_on: x.listing ? x.listing.listed_on : null, listing_type: x.listing ? x.listing.listing_type : null })) };
  // Directive 010 §8: the founder action center, summarised. The full queue is GET /estatenex/founder-decisions.
  const center = await require('./founder-decisions').actionCenter(q);
  const decisions = [];
  if (center.count) decisions.push(`${center.count} item(s) in the founder action center.`);
  if (corr.awaiting_approval) decisions.push(`${corr.awaiting_approval} county letter(s) await approval with a confirmed sender and investment entity.`);
  if (!CAPITAL_SCREEN.capital_cents.confirmed) decisions.push('Available capital is unconfirmed; the capital screen uses $200,000.');
  if (!sources.some((s) => /deed|record|recorder/.test(s.key) && s.access_status === 'authorized')) decisions.push('No deed source is authorised — ownership can be verified only from manually obtained deeds.');
  const disabledForErrors = runs.filter((r) => r.status === 'failed');
  if (disabledForErrors.length) decisions.push(`${disabledForErrors.length} collection run(s) failed in the last day — review before the next scheduled run.`);
  return {
    run_date: today,
    new_records: records.new_records, changed_records: records.changed, removed_at_source: records.removed,
    auction_cancellations_or_postponements: cancellations,
    early_foreclosure_records: early.n,
    ownership: ownership,
    open_research: tasks,
    collection_runs: runs.map((r) => ({ source: r.key, status: r.status, errors: r.error_count })),
    source_readiness: sources.map((s) => ({ key: s.key, access: s.access_status, enabled: s.collection_enabled, status: s.operational_status, last_success_at: s.last_success_at })),
    valuation_readiness: valuation,
    capital_compatible: compatible,
    compliance_blockers: compliance,
    correspondence: corr,
    partners,
    founder_decisions: decisions,
    pipeline,
    founder_queue: { pending: center.count, by_category: center.by_category, top: center.pending.slice(0, 5).map((p) => ({ rank: p.rank, category: p.category, title: p.title })) },
    transitional_source: 'County Property Watch reports remain a transitional source, imported manually as external reports; never authoritative.',
  };
}

// ONE SCHEDULED RUN PER CHICAGO DAY, ENFORCED BY THE DATABASE (founder acceptance, 8 Dec 2026).
// The cron fires once per process, so with N replicas it fires N times. The guard is a transaction-
// scoped advisory lock keyed on the run date, then a look for that date's scheduled row: a second
// replica waits on the lock, sees the first replica's committed row, and records nothing.
// REQUIREMENT: `q` must be ONE connection inside an open transaction — server.js runs the cron in
// withTransaction. A pool-level q would take the lock on one connection and insert on another, and
// pg_advisory_xact_lock outside a transaction releases at the end of its own statement.
// Manual runs (the founder's button) are deliberately not limited.
const SCHEDULED_LOCK_CLASS = 610617001; // fixed namespace for this lock, distinct from any other advisory lock
async function runDailyCycle(q, { today, by, trigger = 'manual', env = process.env, collection = null }) {
  if (!cycleEnabled(env)) { const e = new Error('the daily intelligence cycle is not activated (ESTATENEX_DAILY_CYCLE_ENABLED)'); e.status = 409; throw e; }
  if (trigger === 'scheduled') {
    await q(`SELECT pg_advisory_xact_lock($1::int, hashtext($2::text))`, [SCHEDULED_LOCK_CLASS, String(today)]);
    const prior = (await q(`SELECT id, created_at, status FROM estatenex_daily_runs WHERE run_date = $1 AND trigger = 'scheduled' ORDER BY id LIMIT 1`, [today])).rows[0];
    if (prior) return { id: prior.id, created_at: prior.created_at, status: prior.status, skipped: 'already_ran_today', summary: null };
  }
  // `collection` is what the scheduled cycle collected this morning (collect.js), reported per source:
  // attempted or not and why, run id, counts, errors. A manual run has none and says so.
  const summary = { ...(await dailySummary(q, { today })), collection: collection || { attempted: false, reason: `${trigger} run: no collection step` } };
  const collectionFailed = collection && collection.sources.some((s) => s.attempted && s.status === 'failed');
  const status = (collectionFailed || summary.collection_runs.some((r) => r.status === 'failed')) ? 'partial' : 'succeeded';
  const row = (await q(`INSERT INTO estatenex_daily_runs (run_date, trigger, status, summary, started_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, created_at`,
    [today, trigger, status, JSON.stringify(summary), by])).rows[0];
  return { id: row.id, created_at: row.created_at, status, summary };
}

module.exports = { committedCapital, COMMITTED_DEAL_STAGES, exitDecision, portfolioSummary, inquiryCandidates, INQUIRY_FRESH_DAYS, portfolioFeasibility, dailyScreen, researchedPropertyIds, financedMaxOffer, capitalPlan, capitalScreen, CAPITAL_SCREEN, dossier, valuationFor, compInputs, subjectOf, renovationFor, gatesFor, load, dailySummary, runDailyCycle, cycleEnabled, BASE, OPERATING_RADIUS_MILES };
