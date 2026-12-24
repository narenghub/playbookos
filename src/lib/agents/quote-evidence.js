// ── WHAT MUST BE ON RECORD BEFORE A PRICE MAY BE QUOTED ──────────────────────
//
// `molecule_pricing` is filled by seedMoleculePricing(): 40 round-number prices written in July 2026
// with gmp_certified, COA and SDS set to 1 by default. No supplier quoted them and no person checked
// them. generateQuote multiplied one by a quantity and called it "staff-entered". Found 2026-12-23,
// before enquiry handling was allowed to resume.
//
// So a quotation needs a named person's verification of a DOCUMENTED cost for THIS quantity, and at
// least 15% contribution margin on it (founder, 22 and 23 Dec 2026: minimum 15% after all costs; no
// invented freight, duty or handling). Missing evidence is a refusal, never a default.
'use strict';

const MIN_MARGIN = 0.15;
const QTY_TOLERANCE = 0.001;

const no = (reason, detail) => ({ ok: false, reason, detail });

/** Contribution margin as a fraction of the total, or null when it cannot be computed. */
function margin(total, cost) {
  const t = Number(total); const c = Number(cost);
  return t > 0 && c > 0 ? (t - c) / t : null;
}

/** May this price be offered? { ok, margin, cost, basis, verifiedBy } or { ok:false, reason, detail }. */
function assessQuoteEvidence({ pricing, qtyKg, total } = {}) {
  if (!pricing) return no('no_pricing', 'there is no price on file for this product');
  const name = pricing.molecule_name || 'this product';
  if (!pricing.verified_by || !pricing.verified_at) {
    return no('price_not_verified',
      `the price on file for ${name} has not been verified by a person. Record the documented cost first`);
  }
  if (!(Number(pricing.documented_cost_usd) > 0) || !(Number(pricing.documented_cost_qty_kg) > 0)
      || String(pricing.cost_basis || '').trim().length < 10) {
    return no('cost_not_documented',
      `no documented total cost for ${name}: goods, freight, duty, handling and fees, with its source`);
  }
  // Freight and handling do not scale with weight, so a cost for 1 kg says nothing about 25 kg.
  const covered = Number(pricing.documented_cost_qty_kg);
  if (!(Number(qtyKg) > 0) || Math.abs(covered - Number(qtyKg)) > covered * QTY_TOLERANCE) {
    return no('cost_is_for_another_quantity',
      `the documented cost covers ${covered} kg and the buyer asked for ${qtyKg} kg`);
  }
  const m = margin(total, pricing.documented_cost_usd);
  if (m === null || m < MIN_MARGIN) {
    return no('margin_below_minimum',
      `$${Number(total)} against a documented cost of $${Number(pricing.documented_cost_usd)} leaves `
      + `${m === null ? 'no computable margin' : `${(m * 100).toFixed(1)}%`}; the minimum is ${MIN_MARGIN * 100}%`);
  }
  return { ok: true, margin: m, cost: Number(pricing.documented_cost_usd),
    basis: String(pricing.cost_basis).trim(), verifiedBy: pricing.verified_by };
}

module.exports = { MIN_MARGIN, margin, assessQuoteEvidence };
