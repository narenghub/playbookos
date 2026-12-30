'use strict';
//
// Supplier evidence: provenance of a supplier record, and the difference
// between a supplier saying it CAN make something and a supplier QUOTING it.
//
// Why this module exists. Two real supplier replies (Alivus 15 Oct,
// Biophore 13 Oct) name a molecule, cite regulatory references and give a
// pack size. Neither carries a price, a currency, an incoterm or a validity
// date, so neither is a quotation. Before this module nothing in the system
// drew that line, and nothing could hold the fields a quotation needs.
//
// Pure. No database handle, no network, no provider. Every refusal names the
// field that is missing, because "incomplete" without a field name sends a
// recruiter back to the mailbox to guess.
//
const { randomUUID } = require('crypto');

// How a supplier record came to exist. The order matters only for reading.
const PROVENANCE = Object.freeze([
  'unverified',               // default: nobody has vouched for this row
  'seed',                     // written by seedSupplierDatabase, plausible but invented
  'verified_correspondence',  // a named person read a real email from this supplier
  'verified_contract',        // a signed contract exists
]);

// Provenance levels that may be treated as a real counterparty.
const VERIFIED = Object.freeze(['verified_correspondence', 'verified_contract']);

// A price means nothing without the unit it is per.
const BASES = Object.freeze(['per_g', 'per_kg', 'per_pack', 'per_unit']);

// What a quotation must carry. Anything short of all five is a capability
// statement, however confident its prose.
const QUOTE_REQUIRED = Object.freeze([
  ['priceAmountMinor', 'price'],
  ['priceCurrency', 'currency'],
  ['priceBasis', 'price basis (per g / per kg / per pack)'],
  ['incoterm', 'incoterm'],
  ['quoteValidUntil', 'quote validity date'],
]);

const isMinor = (v) => Number.isInteger(v);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

//
// Classify a supplier response. Returns { classification, missing, invalid }.
//   classification: 'quotation' when every required field is present and sound,
//                   'capability' otherwise.
// A price of zero is a real price (free sample, waived charge) and is kept.
// Only null/undefined counts as absent.
//
function quoteCompleteness(priced = {}) {
  const missing = [];
  const invalid = [];

  for (const [field, label] of QUOTE_REQUIRED) {
    const v = priced[field];
    if (v === null || v === undefined || v === '') missing.push(label);
  }

  // Money is integer minor units. A float here means somebody passed dollars.
  if (priced.priceAmountMinor !== null && priced.priceAmountMinor !== undefined
      && !isMinor(priced.priceAmountMinor)) {
    invalid.push('priceAmountMinor');
  }
  // An unrecognised basis is echoed back rather than silently coerced: the
  // caller wrote something specific and deserves to see it rejected.
  if (priced.priceBasis && !BASES.includes(priced.priceBasis)) {
    invalid.push(`priceBasis:${priced.priceBasis}`);
  }

  const complete = missing.length === 0 && invalid.length === 0;
  return {
    classification: complete ? 'quotation' : 'capability',
    missing,
    invalid,
    complete,
  };
}

//
// Is a quote still live on `asOf`? A quote with no validity date is UNKNOWN,
// never "valid" — an absent expiry is not an infinite one.
// Validity is inclusive of its last day.
//
function quoteValidity(validUntil, asOf) {
  if (validUntil === null || validUntil === undefined || validUntil === '') {
    return { state: 'unknown', reason: 'no validity date recorded' };
  }
  if (!DATE_RE.test(String(validUntil))) {
    return { state: 'unknown', reason: `validity not a date: ${validUntil}` };
  }
  if (!DATE_RE.test(String(asOf))) {
    return { state: 'unknown', reason: `comparison date not a date: ${asOf}` };
  }
  // ISO dates compare correctly as strings.
  return String(asOf) <= String(validUntil)
    ? { state: 'valid', validUntil: String(validUntil) }
    : { state: 'expired', validUntil: String(validUntil) };
}

//
// Landed cost. Every component shares one currency; NO foreign exchange is
// applied, because an invented rate is worse than an unknown total.
// A missing component is UNKNOWN, not zero: treating absent freight as free
// produces a confident floor that reads like a real number.
//
const LANDED_COMPONENTS = Object.freeze([
  'unitPriceMinor', 'freightMinor', 'dutyMinor', 'handlingMinor',
]);

function landedCostMinor(parts = {}) {
  const missing = [];
  const invalid = [];

  for (const k of LANDED_COMPONENTS) {
    const v = parts[k];
    if (v === null || v === undefined) { missing.push(k); continue; }
    if (!isMinor(v)) invalid.push(k);
  }
  if (!parts.currency) missing.push('currency');

  if (missing.length || invalid.length) {
    return {
      known: false,
      missing,
      invalid,
      detail: 'a landed cost cannot be computed from partial inputs; '
            + 'an absent component is unknown, not zero',
    };
  }

  const total = LANDED_COMPONENTS.reduce((sum, k) => sum + parts[k], 0);
  return { known: true, currency: parts.currency, landedMinor: total };
}

//
// Sell price from a landed cost and a gross margin. Refuses a margin of 1 or
// more: at 100% the divisor is zero and the "price" is infinite.
//
function sellPriceMinor(landedMinor, margin) {
  if (!isMinor(landedMinor)) {
    return { known: false, reason: 'landed cost is not an integer minor amount' };
  }
  if (typeof margin !== 'number' || !Number.isFinite(margin)) {
    return { known: false, reason: 'margin is not a number' };
  }
  if (margin < 0 || margin >= 1) {
    return { known: false, reason: `margin must be >= 0 and < 1, got ${margin}` };
  }
  return { known: true, sellMinor: Math.round(landedMinor / (1 - margin)) };
}

//
// Record who vouched for a supplier record, and on what evidence.
// `query` is injected so this module never opens a connection itself.
//
async function recordSupplierProvenance(query, {
  supplierId, provenance, evidence, actor,
} = {}) {
  if (!supplierId) return { ok: false, reason: 'no_supplier_id' };
  if (!actor) return { ok: false, reason: 'no_actor' };
  if (!PROVENANCE.includes(provenance)) {
    return { ok: false, reason: 'unknown_provenance', permitted: PROVENANCE };
  }
  // A claim that a supplier is real must say what it rests on.
  if (VERIFIED.includes(provenance) && !evidence) {
    return { ok: false, reason: 'no_evidence' };
  }

  const found = await query('SELECT id FROM suppliers WHERE id = $1', [supplierId]);
  if (!found.rows.length) return { ok: false, reason: 'no_such_supplier' };

  await query(
    `UPDATE suppliers
        SET provenance = $2,
            provenance_evidence = $3,
            provenance_set_by = $4,
            provenance_set_at = NOW(),
            updated_at = NOW()
      WHERE id = $1`,
    [supplierId, provenance, evidence || null, actor],
  );
  return { ok: true, supplierId, provenance, actor };
}

//
// Store a supplier response against an RFQ, classified. Idempotent on id:
// a replayed capture updates nothing and reports replay, so a retried
// webhook cannot duplicate a quote.
//
async function recordSupplierQuote(query, {
  id, rfqId, supplierId, supplierName,
  priceAmountMinor = null, priceCurrency = null, priceBasis = null,
  pricePackSize = null, incoterm = null, quoteValidUntil = null,
  quoteEvidence = null, leadTimeDays = null, purityOffered = null,
} = {}) {
  if (!rfqId) return { ok: false, reason: 'no_rfq_id' };

  const priced = { priceAmountMinor, priceCurrency, priceBasis, incoterm, quoteValidUntil };
  const completeness = quoteCompleteness(priced);
  if (completeness.invalid.length) {
    return { ok: false, reason: 'invalid_quote_fields', invalid: completeness.invalid };
  }

  const rowId = id || `rsp-${randomUUID()}`;
  const res = await query(
    `INSERT INTO rfq_responses
       (id, rfq_id, supplier_id, supplier_name,
        price_amount_minor, price_currency, price_basis, price_pack_size,
        incoterm, quote_valid_until, quote_evidence,
        lead_time_days, purity_offered, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    [rowId, rfqId, supplierId || null, supplierName || null,
     priceAmountMinor, priceCurrency, priceBasis, pricePackSize,
     incoterm, quoteValidUntil, quoteEvidence, leadTimeDays, purityOffered],
  );

  return {
    ok: true,
    id: rowId,
    inserted: res.rows.length === 1,
    replay: res.rows.length === 0,
    classification: completeness.classification,
    missing: completeness.missing,
  };
}

module.exports = {
  PROVENANCE, VERIFIED, BASES, QUOTE_REQUIRED, LANDED_COMPONENTS,
  quoteCompleteness, quoteValidity, landedCostMinor, sellPriceMinor,
  recordSupplierProvenance, recordSupplierQuote,
};
