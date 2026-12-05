// ── A PARTIAL COST IS NOT A LOW COST ────────────────────────────────────────
//
//   const L = require('./landed-cost');
//   L.landedCost({ unit_cost, quantity, freight, duties, packaging, other_direct })
//   L.grossMargin({ award_value, landed })
//
// Pure. No network, no database, no clock.
//
// ── THE DIRECTION OF THE ERROR IS THE WHOLE DESIGN ──────────────────────────
//
// fulfillment-feasibility already computes margin: `(value - cost) / value`, where cost is the
// supplier quote. That is a GOODS cost, not a landed cost, and every component it omits —
// freight, duties, packaging, direct compliance work — makes the margin look BIGGER than it is.
//
// So an incomplete cost set must never produce a profitability verdict. Not a cautious one, not a
// conservative one: none. `grossMargin` returns `unknown` and names the components that are
// missing, because a number computed from three of five components is indistinguishable, on the
// page, from a number computed from five — and the one that bids is the one that looks good.
//
// The 2026-12-04 worked example: SPMYM227Q0262 is 282 cartridges at a published distributor list of
// $31,200. A supplier quote alone could show a healthy margin while hazmat air freight from the UK
// to Bremerton, Washington, MIL-STD-129 marking and a shelf-life-compliant fresh fill are all
// unpriced. Each of those is a real cost and none is in the quote.
//
// ── WHY ZERO IS A VALUE AND ABSENT IS NOT ───────────────────────────────────
//
// `freight: 0` is an assertion — FOB destination with freight prepaid by the supplier, say. It is
// evidence and it is accepted. `freight: null`, `undefined`, or the key missing altogether is the
// absence of evidence, and the two cannot share a representation. A module that defaults absent
// components to zero is a module that silently prices freight at nothing, which is precisely the
// overstatement above, implemented as a default.
//
// ── COMPONENTS ──────────────────────────────────────────────────────────────
//
// REQUIRED — the cost does not exist without them:
//   unit_cost    per-unit supplier price, from a quotation
//   quantity     units required, from the solicitation
//   freight      inbound and outbound transport to the delivery point
//
// CONDITIONAL — required only when the facts make them apply, and the caller says so:
//   duties       import duty and customs, when the supplier is outside the customs territory
//   packaging    when the contract specifies marking or packaging beyond the supplier's standard
//
// OPTIONAL — included when known, never required:
//   other_direct anything else directly attributable: inspection, certification, courier, storage

'use strict';

const REQUIRED = Object.freeze(['unit_cost', 'quantity', 'freight']);
const CONDITIONAL = Object.freeze(['duties', 'packaging']);
const OPTIONAL = Object.freeze(['other_direct']);
const ALL_COMPONENTS = Object.freeze([...REQUIRED, ...CONDITIONAL, ...OPTIONAL]);

/** Present means a finite number was supplied. Zero is present; null, undefined and NaN are not. */
function present(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

/**
 * Assemble a landed cost and say exactly what is missing.
 *
 * @param {object} c                       component values, in one currency
 * @param {object} [opts]
 * @param {string[]} [opts.applicable]     which CONDITIONAL components apply to this requirement.
 *                                         Unstated means unknown, not inapplicable.
 * @returns {{total:number|null, complete:boolean, missing:string[], applied:object,
 *            currency:string, breakdown:object, because:string}}
 */
function landedCost(c = {}, opts = {}) {
  const currency = c.currency || 'USD';
  const applicable = Array.isArray(opts.applicable) ? opts.applicable : null;

  const missing = [];
  for (const k of REQUIRED) if (!present(c[k])) missing.push(k);

  // A conditional component is missing only if it was declared applicable. If the caller has not
  // said whether it applies, that is itself unresolved and is reported as such rather than being
  // quietly treated as zero or as not applying.
  const undeclared = [];
  for (const k of CONDITIONAL) {
    if (applicable === null) {
      if (!present(c[k])) undeclared.push(k);
    } else if (applicable.includes(k) && !present(c[k])) {
      missing.push(k);
    }
  }

  const breakdown = {};
  for (const k of ALL_COMPONENTS) if (present(c[k])) breakdown[k] = c[k];

  const complete = missing.length === 0 && undeclared.length === 0;

  let total = null;
  if (present(c.unit_cost) && present(c.quantity)) {
    total = c.unit_cost * c.quantity;
    for (const k of ['freight', 'duties', 'packaging', 'other_direct']) {
      if (present(c[k])) total += c[k];
    }
  }

  const because = complete
    ? `all required components present${applicable && applicable.length ? ` plus ${applicable.join(', ')}` : ''}`
    : [
      missing.length ? `missing: ${missing.join(', ')}` : '',
      undeclared.length
        ? `not stated whether these apply, and no value given: ${undeclared.join(', ')}`
        : '',
    ].filter(Boolean).join(' · ');

  return {
    total, complete, missing, undeclared,
    applied: applicable, currency, breakdown,
    // PARTIAL, and labelled. A caller printing this must not present it as the landed cost.
    partial: total !== null && !complete,
    because,
  };
}

// ── THREE KINDS OF PROFITABILITY, AND THEY MUST NEVER SHARE A FIELD NAME ────
//
// A CORRECTION TO THIS FILE'S OWN COMMENTS, which said `grossMargin` "answers what did we make" and
// called it "correct for realized profitability". IT IS NOT REALIZED, and the distinction is the
// whole point:
//
//   proposed_bid      OUR OFFER, before submission. A projection. `projected_*`
//   awarded_contract  THE GOVERNMENT'S OBLIGATION, after award. Still not money, and still not net
//                     of what delivery actually cost. `expected_*`
//   realized          MONEY RECEIVED, net of costs ACTUALLY INCURRED. The only one that is fact.
//                     `realized_*`
//
// An award value is a commitment to pay, not a payment, and the costs it is measured against are
// still the ESTIMATED landed cost. Calling that realized is how a forecast ends up in a report as
// revenue — which is the same failure as published list pricing arriving as "contract value", a
// thing that has already happened here.
//
// So each kind carries `basis` and `is_realized`, and the numeric fields are prefixed per kind. A
// reader who sees `expected_margin` cannot mistake it for cash, and a spreadsheet that drops the
// prefix drops the only word that made the number true.
//
// `grossMargin` previously returned a bare `margin`. That name is gone rather than kept as an
// alias: a bare `margin` is precisely the field that lets a forecast be read as fact, and keeping it
// "for compatibility" would preserve the ambiguity this correction exists to remove.

const AWARDED_BASE = Object.freeze({
  basis: 'awarded_contract', is_realized: false, expected_gross_profit: null, expected_margin: null,
});
const REALIZED_BASE = Object.freeze({
  basis: 'realized', is_realized: true, realized_gross_profit: null, realized_margin: null,
});

/**
 * EXPECTED profitability of an AWARDED contract: the award value against the estimated landed cost.
 *
 * Returns `status: 'unknown'` whenever the landed cost is incomplete OR the award value is absent.
 * It does NOT return a number computed from a partial cost, at any confidence label — see the
 * header. The only numbers that come out of here are computed from a complete cost.
 *
 * NOT REALIZED. The award has been made; the money has not arrived and the costs have not been
 * incurred. For money actually received net of costs actually incurred, use `realizedProfit`.
 *
 * @param {{award_value:number|null|undefined, landed:object}} p
 */
function grossMargin({ award_value: awardValue, landed }, opts = {}) {
  const haveValue = present(awardValue) && awardValue > 0;
  // `basis` is overridable because not every caller has an AWARD. fulfillment-feasibility.js passes
  // `opp.estimated_value_usd` — a pre-award GOVERNMENT ESTIMATE — and labelling that
  // `awarded_contract` would invent an award that does not exist. The arithmetic is identical; the
  // provenance of the top line is not, and the label has to say which it was.
  const AWARDED = opts.basis ? Object.freeze({ ...AWARDED_BASE, basis: opts.basis }) : AWARDED_BASE;

  if (!landed || landed.complete !== true) {
    const why = !landed
      ? 'no landed cost was assembled'
      : `the landed cost is incomplete — ${landed.because}`;
    return {
      ...AWARDED,
      status: 'unknown', landed_total: null,
      because: `${why}. A margin from a partial cost overstates profitability, because every `
        + 'omitted component is a cost that was not subtracted — so no number is returned',
      missing: landed ? [...(landed.missing || []), ...(landed.undeclared || [])] : ['landed_cost'],
    };
  }

  if (!haveValue) {
    return {
      ...AWARDED,
      status: 'unknown', landed_total: landed.total,
      because: 'the landed cost is complete, but no award value is on record. '
        + 'Published distributor list pricing is NOT an award value and must not be substituted',
      missing: ['award_value'],
    };
  }

  const margin = (awardValue - landed.total) / awardValue;
  return {
    ...AWARDED,
    status: margin > 0 ? 'ok' : 'blocked',
    expected_gross_profit: awardValue - landed.total,
    expected_margin: margin,
    award_value: awardValue,
    landed_total: landed.total,
    because: `${(margin * 100).toFixed(1)}% EXPECTED on a complete landed cost of `
      + `${landed.currency} ${landed.total.toFixed(2)} against an award value of `
      + `${landed.currency} ${awardValue.toFixed(2)}. Expected, not realized: the award is an `
      + 'obligation to pay, and the landed cost is still an estimate',
    missing: [],
  };
}

/**
 * REALIZED profitability: money RECEIVED, net of costs ACTUALLY INCURRED.
 *
 * The only one of the three that is fact, and the only one that may be reported as profit without a
 * qualifier. Both inputs are actuals and neither has a default — an absent actual cost is not zero,
 * it is unknown, and treating it as zero reports the whole receipt as profit.
 *
 * @param {{amount_received:number|null|undefined, actual_costs:number|null|undefined}} p
 */
function realizedProfit({ amount_received: received, actual_costs: costs }) {
  const haveReceived = present(received) && received > 0;
  // Zero is a legitimate actual cost; absent is not. `present` distinguishes them, which is why
  // this reads `present(costs)` rather than a truthiness check.
  const haveCosts = present(costs) && costs >= 0;

  if (!haveReceived || !haveCosts) {
    const missing = [];
    if (!haveReceived) missing.push('amount_received');
    if (!haveCosts) missing.push('actual_costs');
    return {
      ...REALIZED_BASE,
      status: 'unknown',
      amount_received: haveReceived ? received : null,
      actual_costs: haveCosts ? costs : null,
      because: `realized profitability needs ${missing.join(' and ')}. An absent actual cost is `
        + 'NOT zero — treating it as zero reports the entire receipt as profit. An award value is '
        + 'not an amount received, and an estimated landed cost is not an actual cost',
      missing,
    };
  }

  const profit = received - costs;
  return {
    ...REALIZED_BASE,
    status: profit > 0 ? 'ok' : 'blocked',
    realized_gross_profit: profit,
    realized_margin: profit / received,
    amount_received: received,
    actual_costs: costs,
    because: `${((profit / received) * 100).toFixed(1)}% REALIZED on ${costs.toFixed(2)} of actual `
      + `costs against ${received.toFixed(2)} received`,
    missing: [],
  };
}

// ── PROJECTED PROFITABILITY, THE EARLIEST OF THE THREE ──────────────────────
//
// `grossMargin` above requires an AWARD VALUE, which by definition does not exist until after an
// award. (This paragraph used to add that it therefore "answers what did we make" and was "correct
// for realized profitability" — BOTH WRONG, and corrected in the three-kinds block above: an award
// is an obligation to pay, measured against an ESTIMATED cost, so it is EXPECTED, not realized.)
//
// Requiring an award left the only question that matters at decision time unanswerable: before
// submitting, is this bid profitable AT THE PRICE WE ARE ABOUT TO PROPOSE?
//
// The lifecycle demonstration printed the consequence as a pass: "a COMPLETE landed cost still
// yields no margin without an award value". True, and it meant a bid could be assembled, approved
// and submitted with nobody having computed whether it made money.
//
// ── WHY THIS IS A SEPARATE FUNCTION AND NOT A PARAMETER ─────────────────────
//
// A proposed bid price and an award value are not interchangeable numbers wearing different labels.
// One is our offer, the other is the Government's obligation; one is a projection, the other is
// fact. Putting them in one function with an either/or argument is how a projection ends up in a
// report as revenue — the same way published list pricing kept arriving as "contract value".
//
// So the two never share a field name. This returns `projected_gross_profit` and `projected_margin`
// with `basis: 'proposed_bid'` and `is_realized: false`; `grossMargin` returns `expected_margin`
// and `realizedProfit` returns `realized_margin`, and none of the three returns a bare `margin`. A reader
// who sees `projected_` cannot mistake it for money received, and a spreadsheet that drops the
// prefix drops the only word that made it true.
//
/**
 * Projected gross profit and margin from a COMPLETE landed cost and a PROPOSED bid price.
 *
 * Never returns a number from a partial cost, for the reason in this file's header: every omitted
 * component is a cost that was not subtracted, so a partial cost overstates profit.
 *
 * @param {{bid_price:number|null|undefined, landed:object}} p
 */
function projectedProfit({ bid_price: bidPrice, landed }) {
  const base = { basis: 'proposed_bid', is_realized: false, projected_gross_profit: null, projected_margin: null };

  if (!landed || landed.complete !== true) {
    const why = !landed ? 'no landed cost was assembled'
      : `the landed cost is incomplete — ${landed.because}`;
    return {
      ...base,
      status: 'unknown',
      landed_total: null,
      because: `${why}. No projected profit is returned from a partial cost, because every omitted `
        + 'component is a cost that was not subtracted',
      missing: landed ? [...(landed.missing || []), ...(landed.undeclared || [])] : ['landed_cost'],
    };
  }

  if (!present(bidPrice) || !(Number(bidPrice) > 0)) {
    return {
      ...base,
      status: 'unknown',
      landed_total: landed.total,
      because: 'the landed cost is complete, but no proposed bid price has been set. A projection '
        + 'needs the price WE intend to offer — not a list price, not an estimate of the award',
      missing: ['bid_price'],
    };
  }

  const price = Number(bidPrice);
  const profit = price - landed.total;
  const margin = profit / price;
  // A bid at or below landed cost is BLOCKED, not merely a small number. Submitting it is agreeing
  // to lose money on delivery, which is a decision somebody must take deliberately rather than
  // inherit from a rounding.
  return {
    ...base,
    status: profit > 0 ? 'ok' : 'blocked',
    projected_gross_profit: profit,
    projected_margin: margin,
    landed_total: landed.total,
    bid_price: price,
    because: profit > 0
      ? `projected ${(margin * 100).toFixed(1)}% on a proposed bid of ${landed.currency} `
        + `${price.toFixed(2)} against a complete landed cost of ${landed.currency} `
        + `${landed.total.toFixed(2)} — a PROJECTION, not an award`
      : `a proposed bid of ${landed.currency} ${price.toFixed(2)} is at or below the complete `
        + `landed cost of ${landed.currency} ${landed.total.toFixed(2)}: projected loss of `
        + `${landed.currency} ${Math.abs(profit).toFixed(2)}`,
    missing: [],
  };
}

module.exports = {
  REQUIRED, CONDITIONAL, OPTIONAL, ALL_COMPONENTS,
  present, landedCost, grossMargin, projectedProfit, realizedProfit,
  AWARDED_BASE, REALIZED_BASE,
};
