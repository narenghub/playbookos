// THE COMMERCIAL EVIDENCE A SUBMISSION RESTS ON, BOUND TO THE VERSION THAT WAS APPROVED.
//
// ── THE DEFECT THIS EXISTS FOR ───────────────────────────────────────────────────
//
// `POST /federal/opportunities/:id/submissions` used to compute projected profitability from the
// REQUEST BODY: `b.bid_price` and `b.landed_cost`, at submission time. The comment above it said so
// plainly — "opportunity_proposals carries no cost or price column, so the landed-cost components
// and the proposed bid price arrive in the request".
//
// It refused a client-supplied PROFIT, which was the right instinct and the wrong boundary. The
// inputs are the evidence. A caller could be approved on one price and submit on another, and
// nothing in the system would notice, because the approved proposal held no price to disagree with.
// The approval would truthfully say "approved", the submission would truthfully say "submitted",
// and the two would be about different commercial deals.
//
// So the terms live on the proposal, they are hashed, the hash is captured AT APPROVAL, and the
// submission recomputes the hash and refuses if it has moved. A number nobody approved cannot reach
// a bid.
//
// ── WHY A HASH AND NOT A FIELD-BY-FIELD COMPARISON AT SUBMISSION ─────────────────
//
// A field-by-field comparison has to be kept in step with the schema by hand, and the failure mode
// of forgetting a field is SILENT: the forgotten field becomes freely changeable after approval. A
// hash over a canonical form fails the other way — add a field and forget to include it, and
// nothing breaks but the field is unbound; add it to MATERIAL and every change to it invalidates.
// That is why MATERIAL is an explicit list with a comment rather than `Object.keys`: the set of
// facts that require re-approval is a commercial judgement, not a reflection of whatever columns
// happen to exist.

const crypto = require('crypto');

// THE FIELDS WHOSE CHANGE REQUIRES RE-APPROVAL. Each is here because an approver's decision would
// reasonably differ if it changed.
//
//   currency                   15% on USD is not 15% on EUR
//   bid_price                  the offer itself
//   landed_cost                every component; the cost the margin is measured against
//   supplier_quote_ref         WHICH quotation the cost came from. A different quote is different
//                              evidence even at the same number, because it is a different promise
//                              from a different supplier with a different validity
//   supplier_quote_verified_at WHEN it was verified. A quote verified before a price change is not
//                              evidence for the price after it
const MATERIAL = Object.freeze([
  'currency', 'bid_price', 'landed_cost', 'supplier_quote_ref', 'supplier_quote_verified_at',
]);

/** Numbers that arrive as strings from pg NUMERIC columns, normalized so a round-trip is stable. */
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** An ISO instant, normalized so `2026-12-05T00:00:00Z` and a Date for the same moment agree. */
function instant(v) {
  if (v === null || v === undefined || v === '') return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/**
 * Canonical form of the commercial terms: key order fixed, numbers normalized, absent and empty
 * collapsed to null.
 *
 * KEY ORDER IS FIXED BY `MATERIAL` AND THE COST COMPONENT LIST, NOT BY INSERTION ORDER. Two callers
 * that supply the same terms in a different order must produce the same hash, or the binding would
 * invalidate an approval over a reordered request body — a false alarm that teaches people to
 * re-approve without reading.
 */
function canonicalTerms(t = {}) {
  const lc = t.landed_cost && typeof t.landed_cost === 'object' ? t.landed_cost : {};
  // The component list is explicit and sorted for the same reason the field list is: so the hash
  // does not depend on which keys a particular caller happened to send.
  const components = {};
  for (const k of ['unit_cost', 'quantity', 'freight', 'duties', 'packaging', 'other_direct'].sort()) {
    components[k] = num(lc[k]);
  }
  return {
    currency: t.currency ? String(t.currency).trim().toUpperCase() : null,
    bid_price: num(t.bid_price),
    landed_cost: components,
    supplier_quote_ref: t.supplier_quote_ref ? String(t.supplier_quote_ref).trim() : null,
    supplier_quote_verified_at: instant(t.supplier_quote_verified_at),
  };
}

/** True when nothing material has been supplied at all — a proposal with no commercial evidence. */
function isEmpty(t = {}) {
  const c = canonicalTerms(t);
  return c.currency === null && c.bid_price === null
    && c.supplier_quote_ref === null && c.supplier_quote_verified_at === null
    && Object.values(c.landed_cost).every((v) => v === null);
}

/**
 * sha256 of the canonical form. Hex, so it is readable in an audit row and comparable with `=`.
 *
 * Returns `null` for empty terms rather than the hash of an all-null object. A hash present means
 * "commercial evidence exists"; a hash of nothing would make absence indistinguishable from a
 * specific set of terms that happen to be blank, and the DB constraint keys on IS NULL.
 */
function termsHash(t = {}) {
  if (isEmpty(t)) return null;
  return crypto.createHash('sha256').update(JSON.stringify(canonicalTerms(t))).digest('hex');
}

/**
 * Which material fields differ between two sets of terms. `[]` means nothing material changed, so
 * an existing approval still covers them.
 */
function materialChanges(before = {}, after = {}) {
  const a = canonicalTerms(before);
  const b = canonicalTerms(after);
  const out = [];
  for (const k of MATERIAL) {
    if (k === 'landed_cost') {
      for (const c of Object.keys(a.landed_cost)) {
        if (a.landed_cost[c] !== b.landed_cost[c]) out.push(`landed_cost.${c}`);
      }
    } else if (a[k] !== b[k]) {
      out.push(k);
    }
  }
  return out;
}

/**
 * Is a proposal's approval still bound to its current terms?
 *
 * Takes the stored row, so the caller cannot accidentally ask about terms it reconstructed.
 * `ok: true` with `reason: 'no_commercial_terms'` is the legacy case: a proposal carrying no
 * commercial evidence has nothing to bind, and that is governed separately — `canSubmit` refuses a
 * submission with no projected profitability, so an unbound proposal still cannot be submitted.
 */
function approvalStillBound(row = {}) {
  const current = row.commercial_terms_hash || null;
  const approved = row.commercial_approved_hash || null;

  if (current === null && approved === null) {
    return { ok: true, reason: 'no_commercial_terms' };
  }
  if (approved === null) {
    return {
      ok: false,
      reason: 'approved_without_terms',
      because: 'commercial terms exist on this proposal but no approved hash was recorded, so no '
        + 'approval covers them. Re-approve, which captures the terms as they stand',
    };
  }
  if (current === null) {
    return {
      ok: false,
      reason: 'terms_removed_after_approval',
      because: 'the approval recorded commercial terms and the proposal now has none. The approved '
        + 'evidence was removed rather than changed, which is not something a submission may rest on',
    };
  }
  if (current !== approved) {
    return {
      ok: false,
      reason: 'terms_changed_after_approval',
      because: 'the commercial terms have changed since this proposal was approved. The approval '
        + 'covers the terms as they were, and a submission must rest on terms somebody approved',
    };
  }
  return { ok: true, reason: 'bound' };
}

module.exports = {
  MATERIAL, canonicalTerms, isEmpty, termsHash, materialChanges, approvalStillBound,
};
