'use strict';

//
// IS THIS SUPPLIER QUOTATION EVIDENCE, OR IS IT A NUMBER SOMEBODY TYPED?
//
// PURE. No database, no I/O, no clock of its own — every input is passed in, so the rules are
// testable without a server and cannot drift from a row while being read.
//
// Owner directive 2026-12-06 item 4: "Distinguish historical award pricing from current supplier
// quotations." That distinction is the whole point of this module, and today made it concrete.
// Fifteen years of USAspending data gives a VERIFIED price for CHTC-CA-6 — $327.01 per BX from
// August 2017, $356.53 from September 2022, each fitting its awards by exact integer division. It
// is excellent evidence of what the government has PAID. It is not a quotation: nobody has offered
// to sell ABIOZEN anything at any price. A bid priced off an award history is a bid priced off
// what a competitor charged.
//
// So `published_price` is a real evidence kind and it is NOT sufficient to approve a bid. Only a
// quotation addressed to us can be.
//
// ── THE THREE STATES OF A REFERENCE ────────────────────────────────────────
//
//   resolved       the ref names a row and the row was found. Evidence.
//   names_nothing  the ref LOOKS like a record id and no such row exists. REFUSED — this is the
//                  case that used to pass silently, and it is the dangerous one, because a
//                  plausible id reads like evidence to every human who sees it afterwards.
//   free_text      the ref describes a document rather than naming a record ("INTEK email of
//                  8 Dec"). Allowed for DRAFTING, barred from approval. Not refused outright,
//                  because a genuine emailed quotation often arrives before anyone records it and
//                  refusing it would block real work at the moment work is happening.
//
// The distinction is made by the `fsq_` prefix rather than by guessing. A guess about whether a
// string is an id would be one more measurement standing in for a property.
//

const { REF_PREFIX } = require('./quotation-schema');
const { isoDay } = require('./iso-day');

// Evidence kinds that can carry a proposal to APPROVAL. A published schedule price and an award
// history tell you the market; they do not tell you what you can buy at.
const APPROVAL_GRADE_KINDS = Object.freeze([
  'written_quotation', 'supplier_email', 'supplier_portal',
]);

const REFUSALS = Object.freeze({
  NO_OPPORTUNITY: 'no_opportunity',
  NO_SUPPLIER: 'no_supplier',
  NO_UNIT: 'no_unit',
  NO_PRICE: 'no_price',
  BAD_EVIDENCE_KIND: 'bad_evidence_kind',
  TEST_NOT_LABELLED: 'test_not_labelled',
  REAL_NEEDS_REF: 'real_needs_evidence_ref',
  FUTURE_QUOTE: 'future_quote',
  REF_NAMES_NOTHING: 'ref_names_nothing',
  REF_FREE_TEXT: 'ref_free_text',
  TEST_EVIDENCE: 'test_evidence',
  NOT_APPROVAL_GRADE: 'not_approval_grade',
  NOT_VERIFIED: 'not_verified',
});

const no = (refused, because) => ({ ok: false, refused, because });
const yes = (because) => ({ ok: true, refused: null, because });

const blank = (v) => v === undefined || v === null || String(v).trim() === '';

/**
 * May this quotation be RECORDED?
 *
 * Deliberately permissive about completeness and strict about honesty. A supplier who quotes a
 * price and no lead time has still quoted; a row that mislabels test evidence as real has not.
 *
 * @param {object} q            the quotation as submitted
 * @param {string} q.today      ISO date, passed in — this module owns no clock
 */
function canRecord(q = {}, { today } = {}) {
  const { EVIDENCE_KINDS } = require('./quotation-schema');

  if (blank(q.opportunity_id)) {
    return no(REFUSALS.NO_OPPORTUNITY,
      'a quotation is for a specific requirement. A price with no opportunity behind it cannot be '
      + 'compared to anything, and cannot be found again when the bid is assembled');
  }
  if (blank(q.supplier_name)) {
    return no(REFUSALS.NO_SUPPLIER,
      'no supplier named. "The market price is X" is not a quotation — a quotation is somebody '
      + 'offering to sell');
  }
  if (blank(q.unit_of_issue)) {
    return no(REFUSALS.NO_UNIT,
      'no unit of issue. A price of 356.53 is not a price until it says per WHAT: one BX of '
      + 'CHTC-CA-6 is six eight-pound containers, so BX and EA differ by a factor of six, and a '
      + 'defaulted unit makes that error silently');
  }
  const price = Number(q.unit_price);
  if (!Number.isFinite(price) || price <= 0) {
    return no(REFUSALS.NO_PRICE, 'the unit price must be a positive number');
  }
  if (!EVIDENCE_KINDS.includes(q.evidence_kind)) {
    return no(REFUSALS.BAD_EVIDENCE_KIND,
      `evidence_kind must be one of: ${EVIDENCE_KINDS.join(', ')}. How the number reached us is `
      + 'part of the number');
  }

  // Both directions, matching the CHECK constraint. The application says why; the constraint makes
  // it unrepresentable even for a caller that forgets to ask.
  const isTest = q.is_test === true;
  if ((q.evidence_kind === 'isolated_test') !== isTest) {
    return no(REFUSALS.TEST_NOT_LABELLED,
      'isolated test evidence must be labelled in both places: evidence_kind "isolated_test" and '
      + 'is_test true travel together. Otherwise one column can launder the other, and labelled '
      + 'test evidence is the only kind this system is permitted to invent');
  }
  if (!isTest && blank(q.evidence_ref)) {
    return no(REFUSALS.REAL_NEEDS_REF,
      'a real quotation must say where the document is — a message id, a file, a portal URL. A '
      + 'real quotation nobody can produce is the thing this record exists to stop being acceptable');
  }

  // A quotation cannot have been given in the future. Falsifiable, therefore checked.
  //
  // THROUGH isoDay(), NOT String(...).slice(0, 10). Postgres hands back a DATE column as a
  // JavaScript Date, and `String(new Date('2026-12-05')).slice(0, 10)` is "Thu Dec 05" — which
  // compares ABOVE any ISO day, because 'T' > '2'. Written naively, this guard would have rejected
  // every quotation read back out of the database as dated in the future. The project's tripwire
  // caught it; it has caught the same coercion twice before.
  if (!blank(q.quoted_at) && !blank(today)) {
    const d = isoDay(q.quoted_at);
    const t = isoDay(today);
    if (d && t && d > t) {
      return no(REFUSALS.FUTURE_QUOTE,
        `the quotation is dated ${d}, which is after today (${t}). Nobody can have been quoted a `
        + 'price that has not been offered yet');
    }
  }

  return yes(`${q.supplier_name}: ${price} ${q.currency || 'USD'} per ${q.unit_of_issue}`
    + ` (${q.evidence_kind}${isTest ? ', LABELLED TEST EVIDENCE' : ''})`);
}

/**
 * What KIND of thing is this `supplier_quote_ref`?
 *
 * @param {string} ref  the reference as supplied
 * @param {object|null} row  the quotation row if one was found for that id, else null
 */
function classifyRef(ref, row) {
  if (blank(ref)) {
    return { state: 'absent', because: 'no supplier quotation reference was supplied' };
  }
  const r = String(ref).trim();
  if (!r.startsWith(REF_PREFIX)) {
    return {
      state: 'free_text',
      because: `"${r}" describes a document rather than naming a recorded quotation. It is kept, `
        + 'and it is enough to draft against, but it cannot carry an approval: nobody downstream '
        + 'can check it, and a reference nobody can check reads like evidence to everyone who sees '
        + `it afterwards. Record the quotation and reference it by its ${REF_PREFIX}… id`,
    };
  }
  if (!row) {
    return {
      state: 'names_nothing',
      because: `"${r}" is shaped like a recorded quotation id and no such quotation exists for `
        + 'this company. This is refused rather than warned about: a plausible id is worse than no '
        + 'reference at all, because it stops anyone asking the question',
    };
  }
  return { state: 'resolved', because: `resolved to ${row.supplier_name}`, row };
}

/**
 * May a proposal be APPROVED on this quotation?
 *
 * Mirrors the existing FIXTURE bar on proposals, for the same reason: a demonstration may run the
 * whole workflow and may not produce an authorization.
 */
function canApproveOn(row) {
  if (!row) {
    return no(REFUSALS.REF_NAMES_NOTHING,
      'there is no recorded quotation behind these commercial terms. The bid price and the landed '
      + 'cost are numbers somebody typed');
  }
  if (row.is_test === true) {
    return no(REFUSALS.TEST_EVIDENCE,
      'these commercial terms rest on LABELLED ISOLATED TEST EVIDENCE and can never be approved. '
      + 'The workflow may be validated end to end on it; an authorization may not come out of it');
  }
  if (!APPROVAL_GRADE_KINDS.includes(row.evidence_kind)) {
    return no(REFUSALS.NOT_APPROVAL_GRADE,
      `evidence_kind "${row.evidence_kind}" tells us what the market pays, not what we can buy at. `
      + 'A published schedule price and an award history are evidence about a competitor; only a '
      + 'quotation addressed to us can price our own bid');
  }
  if (!row.verified_by || !row.verified_at) {
    return no(REFUSALS.NOT_VERIFIED,
      'nobody has vouched for this quotation. Recording is transcription; verification is a person '
      + 'saying they have read the document and it says what this row says');
  }
  return yes(`${row.supplier_name}, ${row.evidence_kind}, verified by ${row.verified_by}`);
}

module.exports = {
  canRecord, classifyRef, canApproveOn, REFUSALS, APPROVAL_GRADE_KINDS, REF_PREFIX,
};
