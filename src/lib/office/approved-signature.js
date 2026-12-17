// ── THE ONE AUTHORITATIVE APPROVED SIGNATURE ─────────────────────────────────
//
// Owner policy, 2026-12-05: "Maintain one authoritative source for the approved signature and
// title across RFQs, company one-pagers and outreach attachments."
//
// ── WHERE THE AUTHORITY ACTUALLY LIVES, AND WHY THIS FILE IS NOT IT ─────────
//
// The authority at RENDER TIME is the `company_signatories` row. The renderer reads nothing else:
// no name from this file, no title, no address. That is what "do not hardcode a personal identity
// in the renderer" requires, and it is why this module is not imported by procurement-rfq.js —
// deliberately, and asserted by a test.
//
// What this file is: the SEED INPUT. The approved signature has to be typed once by somebody, and
// a value typed into a seed that the owner runs is configuration; the same value typed into a
// renderer is a hardcoded identity. The difference is not cosmetic — it is whether changing who
// signs requires a deploy.
//
// ── SO WHY DOES IT EXIST AT ALL, RATHER THAN ONLY A DB ROW ──────────────────
//
// Because the one-pager is STATIC HTML built to a PDF and attached to step 1 of all three outreach
// sequences. It cannot read a database. Before today, its signature and the renderer's were two
// independently typed strings, and they disagreed for nearly two months: the one-pager was changed
// to "Director" on 12 Oct 2026 to match the business card and the renderer went on signing
// "Chief Executive Officer", so a governed RFQ went out signed one way with an attachment signed
// the other.
//
// The chain is now single-source and checkable end to end:
//
//     this module  ──(scripts/seed-company-signatory.js --apply)──>  company_signatories row
//          │                                                                   │
//          │                                                      read by the RENDERER
//          └──────────────> compared against assets/abiozen-model.src.html <───┘
//                           by scripts/check-signature-consistency.js
//
// The check compares the DATABASE ROW — the thing that actually signs letters — against the
// one-pager, and this module against both. Three artifacts, one value, and a gate step that fails
// when any pair disagrees. A test asserting `=== 'Director'` in each place would have passed
// through the entire two-month divergence.
//
// ── CHANGING THE SIGNATURE ──────────────────────────────────────────────────
//
// Edit here, re-run the seed with --apply, rebuild the one-pager
// (`node scripts/build-one-pager.js`), and run the consistency check. The gate refuses the push if
// any of the three disagree, which is the point: there is no path that updates one and leaves the
// others stale.
//
// ⚠️ THIS IS NOT AN EMPLOYEE RECORD. It names the principal's user id so the resolver can confirm
// they are an ACTIVE user, but the seed writes only to `company_signatories`. It does not create,
// modify or re-role any row in `users` — the owner's instruction on that is explicit, and the seed
// refuses rather than inserting a user it cannot find.

'use strict';

// Resolved at seed time from `users` by EMAIL, not written here: a user id typed into a source file
// is a guess that looks like a fact, and the one in this repository's notes is a truncated prefix.
// The seed looks the principal up and refuses if the lookup is not unique and active.
const ABIOZEN_PRINCIPAL = Object.freeze({
  company_slug: 'abiozen',

  // The approved signature, exactly as the owner stated it on 2026-12-05:
  //   "Naren B, Director, ABIOZEN LLC, naren@abiozen.com, Chicago, Illinois, United States"
  signature_name: 'Naren B',
  signature_title: 'Director',
  signature_email: 'naren@abiozen.com',
  signature_locality: 'Chicago, Illinois, United States',

  // The company's own email domain. The resolver refuses a principal whose identity sits outside
  // it — see the cross-company note in signatory-schema.js for what that does and does not catch.
  authorized_email_domain: 'abiozen.com',

  // How the authorization is attributed in the row. The act, not the actor's convenience.
  authorized_by: 'owner directive 2026-12-05 (Option B)',
  note: 'The company principal personally leads federal contracting, supplier relationships, '
    + 'commercial negotiations and official procurement communications. Procurement employees are '
    + 'not authorized signatories on governed supplier RFQs.',
});

/** The signature block as it appears on a letter — the shape the one-pager is compared against. */
function signatureLines(a = ABIOZEN_PRINCIPAL) {
  return [a.signature_name, a.signature_title, a.signature_email, a.signature_locality]
    .filter(Boolean);
}

module.exports = { ABIOZEN_PRINCIPAL, signatureLines };
