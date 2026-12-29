'use strict';
/**
 * A KYB-request draft that cannot say anything else.
 *
 * WHY THIS EXISTS. The supervised route first injected the real agent in dryRun
 * mode, and that cannot produce a KYB-request-only draft:
 *
 *   - The model picks its own intent. Nothing constrains the output.
 *   - For intent 'needs_kyb' the prompt tells it NOT to write a reply_body
 *     ("for still_qualifying/ready_for_quote only", inquiry-agent.js:1089), so
 *     on a kyb_status-NULL record the likely result is the hardcoded fallback at
 *     inquiry-agent.js:1092 — "let me pull the details together" — which
 *     requests nothing, passes the draft_empty guard, and persists as a
 *     successful pilot containing nothing.
 *   - If it picks 'ready_for_quote' and findPricing returns a row, the prompt
 *     carries price and lead time into context and the body may quote.
 *
 * So: no model call at all. A fixed template, four named fields, deterministic
 * for the same input. It cannot quote because it has no access to pricing, and
 * nothing here interpolates a number, a product grade, a date or a commitment.
 *
 * ⚠️ THE WORDING IS LOAD-BEARING. capability-phrasing.test.js rejected an earlier
 * line, "Once we have these on file we can continue" — a "we can" construction
 * states a company capability as settled fact, which is the phrasing this
 * codebase polices. The body therefore makes no first-person capability claim at
 * all: it asks, and it says nothing is confirmed. Re-run that test after any
 * edit to the template text.
 *
 * It is NOT a send. The caller persists the result as 'outbound_pending' with a
 * null sender address; delivery remains a separate, separately authorized act.
 */

// Every variable part. There is no other interpolation in the body.
const FIELDS = Object.freeze([
  'Registered company name and website',
  'Country of registration and the delivery destination',
  'Intended use of the material',
  'Any licences or permits that apply to this material in your country',
]);

// Phrases this draft must never contain. Asserted by the test, because the
// whole value of a template is that it cannot drift into commercial language.
const FORBIDDEN = Object.freeze([
  'price', 'pricing', 'quote', 'quotation', 'usd', '$', 'per kg', 'lead time',
  'gmp', 'dmf', 'cep', 'discount', 'invoice', 'payment', 'purchase order',
  'we can supply', 'in stock', 'available now', 'purity',
]);

/** The molecule name is the buyer's own words, echoed back; never a claim about it. */
function kybRequestBody({ moleculeName } = {}) {
  const subject = String(moleculeName || '').trim();
  const opening = subject
    ? `Thank you for your enquiry regarding ${subject}.`
    : 'Thank you for your enquiry.';
  return [
    opening,
    '',
    'Our compliance process requires a few details about your organisation',
    'before this enquiry proceeds. Could you please confirm:',
    '',
    ...FIELDS.map((f, i) => `  ${i + 1}. ${f}`),
    '',
    'Nothing is confirmed at this stage, and this message is not an offer.',
    '',
    'Kind regards',
  ].join('\n');
}

/**
 * A drop-in generator for the supervised route. Same shape the route expects —
 * { intent, reply_body } — so the route is unchanged apart from which function
 * it injects. Takes no model, no pricing lookup and no network.
 */
async function generateKybRequestDraft({ moleculeName } = {}) {
  return {
    intent: 'needs_kyb',
    reason: 'fixed KYB-request template; no model call, no pricing, no commitment',
    reply_body: kybRequestBody({ moleculeName }),
  };
}

module.exports = { generateKybRequestDraft, kybRequestBody, FIELDS, FORBIDDEN };
