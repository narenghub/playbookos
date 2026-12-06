'use strict';

//
// TRACK B — A PURCHASE ORDER IS A FINANCIAL COMMITMENT, AND REFUSES TO BE GUESSED AT
//
// Owner directive 2026-12-06 item 1: *"Require verification of uncertain line-item associations
// before generating commercial commitments."*
//
// This is the 2026-12-05 incident closed at the boundary where it mattered. On that day a supplier
// RFQ carried quantities of 4 and 2 for a requirement whose notice stated 32 and 250. The root
// cause was that no structured quantity existed anywhere, so a demo fixture's numbers filled the
// vacuum and two reviews passed over them with nothing to compare against.
//
// Structured quantities now exist. That is necessary and not sufficient, because they are not all
// the same kind of fact:
//
//   stated      the document says it. `Line 0001 Qty 427 UI BX` — CLIN, quantity and unit on one
//               line. Nothing was reconstructed.
//   positional  read from a flattened PDF table where quantities and CLINs sit in separate column
//               runs and their pairing is inferred FROM ORDER. Order is exactly what PDF
//               extraction is least reliable about.
//   manual      a person typed it.
//
// A `positional` quantity is a reading, and a reading is not a commitment. So this module REFUSES
// to prepare a purchase order from one until a named person has confirmed it. The refusal is the
// product: a PO that cannot be generated is a supplier who cannot be sent the wrong number.
//
// ── WHY A REFUSAL AND NOT A WARNING ─────────────────────────────────────────
//
// A warning on a screen is a measurement of risk, not a bound on it — the same shape as a budget
// that is counted rather than capped, or a tripwire watching for a condition that was never false.
// The 4 and 2 went out past two human reviews. A third warning would have been read the same way.
//
// ── WHY THE DATABASE ALSO REFUSES ───────────────────────────────────────────
//
// `spo_issued_requires_authority` makes an issued PO without an approval and a signatory
// unrepresentable. This module is the reason a caller gets a sentence instead of a constraint
// violation; the constraint is the reason a caller that forgets to ask still cannot commit.
//

const REFUSALS = Object.freeze({
  NO_LINE_ITEM: 'no_line_item',
  UNCONFIRMED_QUANTITY: 'unconfirmed_quantity',
  NO_SUPPLIER: 'no_supplier',
  NO_UNIT: 'no_unit',
  QUANTITY_EXCEEDS_AWARD: 'quantity_exceeds_award',
  NO_APPROVAL: 'no_approval',
  NO_SIGNATORY: 'no_signatory',
});

/**
 * May a purchase order be prepared for this line item?
 *
 * Pure and synchronous: every input is passed in, so this is testable without a database and
 * cannot drift from a row while being read.
 *
 * @returns {{ok:boolean, refused:string|null, because:string, requiresConfirmation:boolean}}
 */
function canPrepare(lineItem, { supplierName, quantity, alreadyOrdered = 0 } = {}) {
  const no = (refused, because, requiresConfirmation = false) =>
    ({ ok: false, refused, because, requiresConfirmation });

  if (!lineItem || !lineItem.id) {
    return no(REFUSALS.NO_LINE_ITEM,
      'a purchase order must be against a contract line item. Ordering against a solicitation, or '
      + 'against nothing, is how a commitment is made for work that was never awarded');
  }
  if (!supplierName || !String(supplierName).trim()) {
    return no(REFUSALS.NO_SUPPLIER, 'no supplier named — a purchase order with no counterparty is not an order');
  }
  if (!lineItem.unit_of_issue) {
    return no(REFUSALS.NO_UNIT,
      'the line item has no unit of issue. 427 of an unstated unit is not a quantity: BX and EA '
      + 'differ by a whole packaging factor, and a defaulted unit is how that error is made silently');
  }

  // THE RULE THIS MODULE EXISTS FOR.
  const src = String(lineItem.quantity_source || 'stated');
  const confirmed = !!(lineItem.quantity_confirmed_by && lineItem.quantity_confirmed_at);
  if (src === 'positional' && !confirmed) {
    return no(REFUSALS.UNCONFIRMED_QUANTITY,
      `the quantity on CLIN ${lineItem.clin} was read from a flattened table, where the pairing of `
      + 'quantity to line is inferred from order rather than stated by the document. That is a '
      + 'reading, and a reading is not a commitment. A named person must confirm it against the '
      + 'notice before a supplier can be sent a number',
      true);
  }

  const want = Number(quantity == null ? lineItem.quantity : quantity);
  if (!Number.isFinite(want) || want <= 0) {
    return no(REFUSALS.NO_LINE_ITEM, 'the order quantity is not a positive number');
  }
  // Ordering more than the contract awarded is a commitment nobody is paying for.
  const awarded = Number(lineItem.quantity);
  if (Number.isFinite(awarded) && (Number(alreadyOrdered) + want) > awarded) {
    return no(REFUSALS.QUANTITY_EXCEEDS_AWARD,
      `${want} would take the total ordered against CLIN ${lineItem.clin} to `
      + `${Number(alreadyOrdered) + want}, and the award is for ${awarded}. The excess is a cost `
      + 'with no contract behind it');
  }

  return {
    ok: true,
    refused: null,
    because: `CLIN ${lineItem.clin}: ${want} ${lineItem.unit_of_issue} from ${supplierName}`
      + `, against an award of ${awarded} (quantity ${src}`
      + `${confirmed ? ', confirmed' : ''})`,
    requiresConfirmation: false,
  };
}

/**
 * May this prepared order be ISSUED to the supplier?
 *
 * Preparing is internal; issuing is the moment a commitment leaves the building. The approval and
 * the signatory are checked here and again by `spo_issued_requires_authority`, deliberately: one
 * gives the caller a sentence, the other makes the bad state unrepresentable.
 */
function canIssue(po, { approvalId, signatoryUserId } = {}) {
  const no = (refused, because) => ({ ok: false, refused, because });
  if (!po || !po.id) return no(REFUSALS.NO_LINE_ITEM, 'no purchase order to issue');
  if (!approvalId) {
    return no(REFUSALS.NO_APPROVAL,
      'a purchase order is a financial commitment and is issued only against an explicit approval. '
      + 'No approval, no issue');
  }
  if (!signatoryUserId) {
    return no(REFUSALS.NO_SIGNATORY,
      'no authorized signatory resolved. The company principal is resolved from company-scoped '
      + 'configuration, never defaulted to whoever happens to be acting');
  }
  return { ok: true, refused: null, because: `authorised by ${signatoryUserId} under approval ${approvalId}` };
}

module.exports = { canPrepare, canIssue, REFUSALS };
