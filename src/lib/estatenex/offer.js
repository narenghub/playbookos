'use strict';
// ── FAIR OFFER ENGINE (Founder Directive 004 §8) ──────────────────────────────
//
// Deterministic, integer cents, every line item shown. Three rules are structural, not advisory:
//
//   1. THE OWNER'S DISTRESS CANNOT MOVE THE NUMBER. The engine accepts only property economics and the
//      seller's verified obligations. An auction date, days to sale, foreclosure status or any notion of
//      "motivation" is not an input: passing one throws. So the offer for a property is the same
//      whether the sale is next week or there is no sale at all (Directive 004 §8, last line).
//   2. MISSING MATERIAL DATA BLOCKS APPROVAL. Status is 'blocked' (cannot compute), 'preliminary'
//      (computed, but resting on an estimate) or 'approvable'. Only verified ARV, a contractor quote
//      and verified payoffs reach 'approvable' (Master Plan §12; Directive 002 §10).
//   3. A RECORDED AMOUNT IS NOT A PAYOFF. Seller proceeds use only obligations marked verified (from a
//      payoff statement or title commitment); anything else makes the proceeds an estimate and names
//      what is missing (Master Plan §7; Directive 004 §6).
//
// It recommends nothing and commits to nothing: the result is an analysis a person reviews.

const ENGINE_VERSION = 'offer.2026-12-07';
const BPS = 10000;

const STRATEGIES = ['fix_and_flip', 'direct_resale', 'wholesale'];
const VALUE_BASES = ['verified', 'preliminary'];
const RENOVATION_BASES = ['contractor_quote', 'estimate'];
const OBLIGATION_KINDS = ['mortgage_payoff', 'second_mortgage_payoff', 'foreclosure_judgment', 'delinquent_taxes',
  'recorded_lien', 'municipal', 'hoa', 'other'];

const TOP_LEVEL = new Set(['strategy', 'arv', 'as_is_value', 'renovation', 'contingency_bps', 'holding_months',
  'holding_cost_monthly_cents', 'financing_cost_cents', 'acquisition_closing_cents', 'resale_cost_bps',
  'min_profit_cents', 'offer_cents', 'seller', 'wholesale']);
const SELLER_KEYS = new Set(['obligations', 'closing_cost_cents']);
const WHOLESALE_KEYS = new Set(['end_buyer_min_profit_cents', 'assignment_fee_cents']);

class OfferInputError extends TypeError {}

const isCents = (v) => Number.isSafeInteger(v) && v >= 0;
function cents(v, name, missing, { required = true } = {}) {
  if (v === undefined || v === null) { if (required) missing.push(name); return null; }
  if (!isCents(v)) throw new OfferInputError(`${name}: expected non-negative integer cents, got ${JSON.stringify(v)}`);
  return v;
}
function bps(v, name, missing) {
  if (v === undefined || v === null) { missing.push(name); return null; }
  if (!Number.isSafeInteger(v) || v < 0 || v > BPS) throw new OfferInputError(`${name}: expected basis points 0–10000, got ${JSON.stringify(v)}`);
  return v;
}
const ofBps = (amount, b) => Math.round((amount * b) / BPS);
function rejectUnknown(obj, allowed, where) {
  for (const k of Object.keys(obj || {})) {
    if (!allowed.has(k)) throw new OfferInputError(`${where}: "${k}" is not an input to the offer engine — the owner's circumstances (deadlines, distress, motivation) cannot affect the offer`);
  }
}
function valued(v, name, bases, missing, notes) {
  if (v === undefined || v === null) { missing.push(name); return { cents: null, basis: null }; }
  if (typeof v !== 'object') throw new OfferInputError(`${name}: expected { cents, basis }`);
  rejectUnknown(v, new Set(['cents', 'basis', 'source']), name);
  if (!bases.includes(v.basis)) throw new OfferInputError(`${name}.basis must be one of ${bases.join(', ')}`);
  const c = cents(v.cents, `${name}.cents`, missing);
  if (v.basis !== bases[0]) notes.push(`${name} is ${v.basis.replace('_', ' ')}, not ${bases[0].replace('_', ' ')}`);
  return { cents: c, basis: v.basis, source: v.source || null };
}

function analyzeOffer(input) {
  if (!input || typeof input !== 'object') throw new OfferInputError('offer: input object required');
  rejectUnknown(input, TOP_LEVEL, 'offer');
  if (!STRATEGIES.includes(input.strategy)) throw new OfferInputError(`offer.strategy must be one of ${STRATEGIES.join(', ')}`);
  const missing = []; const notApprovable = []; const assumptions = []; const lines = [];

  const arv = valued(input.arv, 'arv', VALUE_BASES, missing, notApprovable);
  const asIs = valued(input.as_is_value, 'as_is_value', VALUE_BASES, missing, notApprovable);
  const reno = valued(input.renovation, 'renovation', RENOVATION_BASES, missing, notApprovable);
  const contingencyBps = bps(input.contingency_bps, 'contingency_bps', missing);
  const months = input.holding_months === undefined ? null : input.holding_months;
  if (months === null) missing.push('holding_months');
  else if (!Number.isSafeInteger(months) || months < 0 || months > 60) throw new OfferInputError('holding_months: integer 0–60');
  const holdingMonthly = cents(input.holding_cost_monthly_cents, 'holding_cost_monthly_cents', missing);
  const financing = cents(input.financing_cost_cents, 'financing_cost_cents', missing);
  const acqClosing = cents(input.acquisition_closing_cents, 'acquisition_closing_cents', missing);
  const resaleBps = bps(input.resale_cost_bps, 'resale_cost_bps', missing);
  const minProfit = cents(input.min_profit_cents, 'min_profit_cents', missing);
  const offer = cents(input.offer_cents, 'offer_cents', missing, { required: false });

  // seller: null states the seller's obligations are UNKNOWN (not researched yet). The maximum offer
  // does not depend on them, so it is computed; the seller section is marked unavailable and the
  // analysis cannot be approvable. Leaving seller out entirely is still a missing input.
  const sellerUnknown = input.seller === null;
  const seller = input.seller || {};
  rejectUnknown(seller, SELLER_KEYS, 'offer.seller');
  const obligations = [];
  for (const [i, o] of (seller.obligations || []).entries()) {
    rejectUnknown(o, new Set(['kind', 'label', 'amount_cents', 'verified', 'evidence']), `offer.seller.obligations[${i}]`);
    if (!OBLIGATION_KINDS.includes(o.kind)) throw new OfferInputError(`obligation kind must be one of ${OBLIGATION_KINDS.join(', ')}`);
    const amt = cents(o.amount_cents, `seller.obligations[${i}].amount_cents`, missing);
    const verified = o.verified === true && !!o.evidence;
    if (!verified) notApprovable.push(`${o.label || o.kind}: not a verified payoff — a recorded or reported amount is not a current balance`);
    obligations.push({ kind: o.kind, label: o.label || o.kind, amount_cents: amt, verified, evidence: o.evidence || null });
  }
  if (sellerUnknown) notApprovable.push('the seller\'s obligations are unknown — payoff, liens and taxes not yet verified');
  else if (!seller.obligations) missing.push('seller.obligations (an empty list states there are none; null states unknown)');
  const sellerClosing = sellerUnknown ? 0 : cents(seller.closing_cost_cents, 'seller.closing_cost_cents', missing);

  let wholesale = null;
  if (input.strategy === 'wholesale') {
    const w = input.wholesale || {};
    rejectUnknown(w, WHOLESALE_KEYS, 'offer.wholesale');
    wholesale = { end_buyer_min_profit_cents: cents(w.end_buyer_min_profit_cents, 'wholesale.end_buyer_min_profit_cents', missing),
      assignment_fee_cents: cents(w.assignment_fee_cents, 'wholesale.assignment_fee_cents', missing, { required: false }) };
  }

  assumptions.push(
    'All figures are pre-tax and exclude corporate overhead.',
    'Contingency is charged on renovation cost; resale costs are charged on ARV.',
    'Holding cost is monthly carrying cost (taxes, insurance, utilities, interest-only debt) times months held.',
    'The engine does not use the sale date, foreclosure status or any measure of the owner\'s circumstances.',
  );

  const base = { engine_version: ENGINE_VERSION, strategy: input.strategy, assumptions, missing };
  if (missing.length) {
    return { ...base, status: 'blocked', not_approvable: notApprovable, lines: [], result: null,
      summary: `Cannot compute: ${missing.length} required input${missing.length === 1 ? '' : 's'} missing.` };
  }

  const contingency = ofBps(reno.cents, contingencyBps);
  const holding = holdingMonthly * months;
  const resale = ofBps(arv.cents, resaleBps);
  const line = (key, label, amount, note) => lines.push({ key, label, cents: amount, ...(note ? { note } : {}) });
  line('arv', `After-repair value (${arv.basis})`, arv.cents);
  line('renovation', `Renovation (${reno.basis.replace('_', ' ')})`, -reno.cents);
  line('contingency', `Contingency ${contingencyBps / 100}% of renovation`, -contingency);
  line('holding', `Holding ${months} mo × ${holdingMonthly}¢`, -holding);
  line('financing', 'Financing cost', -financing);
  line('acquisition_closing', 'Acquisition closing costs', -acqClosing);
  line('resale_costs', `Resale costs ${resaleBps / 100}% of ARV`, -resale);
  const costsExPurchase = reno.cents + contingency + holding + financing + acqClosing + resale;

  const r = {};
  r.total_costs_excluding_purchase_cents = costsExPurchase;
  const maoRaw = arv.cents - costsExPurchase - minProfit;
  line('min_profit', 'Required company profit', -minProfit);
  r.maximum_allowable_offer_cents = Math.max(0, maoRaw);
  r.viable = maoRaw > 0;
  if (!r.viable) notApprovable.push('the economics leave no positive purchase price at the required profit');

  const price = offer ?? r.maximum_allowable_offer_cents;
  r.evaluated_price_cents = price;
  r.evaluated_price_basis = offer === null ? 'maximum allowable offer' : 'proposed offer';
  r.projected_company_profit_cents = arv.cents - costsExPurchase - price;
  r.projected_roi_bps = (costsExPurchase + price) > 0 ? Math.round((r.projected_company_profit_cents * BPS) / (costsExPurchase + price)) : null;
  if (offer !== null && offer > r.maximum_allowable_offer_cents) notApprovable.push('the proposed offer exceeds the maximum allowable offer');

  const obligationTotal = obligations.reduce((s, o) => s + o.amount_cents, 0);
  const allVerified = obligations.every((o) => o.verified);
  r.seller = sellerUnknown ? { status: 'unavailable', note: 'Seller obligations not yet researched; net proceeds cannot be estimated.' } : {
    obligations,
    obligations_total_cents: obligationTotal,
    closing_cost_cents: sellerClosing,
    net_proceeds_cents: price - obligationTotal - sellerClosing,
    net_proceeds_basis: allVerified ? 'verified obligations' : 'estimate — includes unverified obligations',
    estimated_equity_cents: asIs.cents - obligationTotal,
    estimated_equity_basis: `${asIs.basis} as-is value less ${allVerified ? 'verified' : 'partly unverified'} obligations`,
  };
  if (!sellerUnknown && r.seller.net_proceeds_cents < 0) {
    r.seller.shortfall_note = 'Obligations exceed the price: a sale would need the lender\'s approval of a short sale, or the owner may have better alternatives. The engine does not raise or lower the offer for this.';
  }

  if (wholesale) {
    const endBuyerMao = Math.max(0, arv.cents - costsExPurchase - wholesale.end_buyer_min_profit_cents);
    const maxFee = Math.max(0, endBuyerMao - price);
    const fee = wholesale.assignment_fee_cents ?? maxFee;
    r.wholesale = {
      end_buyer_maximum_price_cents: endBuyerMao,
      contract_price_cents: price,
      maximum_supportable_assignment_fee_cents: maxFee,
      assignment_fee_cents: fee,
      end_buyer_projected_profit_cents: arv.cents - costsExPurchase - (price + fee),
    };
    if (fee > maxFee) notApprovable.push('the assignment fee leaves the end buyer below their minimum profit');
  }

  const status = notApprovable.length ? 'preliminary' : 'approvable';
  return { ...base, status, not_approvable: notApprovable, lines, result: r,
    summary: status === 'approvable'
      ? 'All material inputs verified. Approval still requires a person.'
      : `Preliminary: ${notApprovable.length} item${notApprovable.length === 1 ? '' : 's'} prevent approval.` };
}

module.exports = { analyzeOffer, OfferInputError, ENGINE_VERSION, STRATEGIES, OBLIGATION_KINDS };
