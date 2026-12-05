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

/**
 * Gross margin, or a refusal that names what is missing.
 *
 * Returns `status: 'unknown'` whenever the landed cost is incomplete OR the award value is absent.
 * It does NOT return a margin computed from a partial cost, at any confidence label — see the
 * header. The only numbers that come out of here are computed from a complete cost.
 *
 * @param {{award_value:number|null|undefined, landed:object}} p
 */
function grossMargin({ award_value: awardValue, landed }) {
  const haveValue = present(awardValue) && awardValue > 0;

  if (!landed || landed.complete !== true) {
    const why = !landed
      ? 'no landed cost was assembled'
      : `the landed cost is incomplete — ${landed.because}`;
    return {
      status: 'unknown', margin: null, landed_total: null,
      because: `${why}. A margin from a partial cost overstates profitability, because every `
        + 'omitted component is a cost that was not subtracted — so no number is returned',
      missing: landed ? [...(landed.missing || []), ...(landed.undeclared || [])] : ['landed_cost'],
    };
  }

  if (!haveValue) {
    return {
      status: 'unknown', margin: null, landed_total: landed.total,
      because: 'the landed cost is complete, but no award value is on record. '
        + 'Published distributor list pricing is NOT an award value and must not be substituted',
      missing: ['award_value'],
    };
  }

  const margin = (awardValue - landed.total) / awardValue;
  return {
    status: margin > 0 ? 'ok' : 'blocked',
    margin,
    landed_total: landed.total,
    because: `${(margin * 100).toFixed(1)}% on a complete landed cost of `
      + `${landed.currency} ${landed.total.toFixed(2)} against an award value of `
      + `${landed.currency} ${awardValue.toFixed(2)}`,
    missing: [],
  };
}

module.exports = {
  REQUIRED, CONDITIONAL, OPTIONAL, ALL_COMPONENTS,
  present, landedCost, grossMargin,
};
