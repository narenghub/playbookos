// ── THE APPROVAL BOUNDARY FOR SUPPLIER-DIRECTED EMAIL ────────────────────────
//
//   prep = await prepareSupplierEmail(ctx, { supplier, to, from, subject, html, signatory })
//   ... a human approves office_approvals row prep.approvalId ...
//   rel  = await releaseSupplierEmail(ctx, { approvalId, releasedBy })
//   if (rel.released) → send rel.message VERBATIM with rel.expectedDigest
//
// Founder authorization 2026-12-08: "I authorize the proposed minimum supplier communication
// integration change… Preserve email-gate.js and its security guarantees."
//
// ── WHY THIS EXISTS AND WAS NOT SOLVED BY REUSING buyer-email-approval ───────
//
// The only non-opportunity email-approval path was `buyer-email-approval.js`, whose
// `freezeBuyerEmail` requires an `inquiry`. `inquiries` is unambiguously a BUYER table —
// buyer_name, buyer_email, buyer_company, buyer_type CHECK IN ('compounding_pharmacy',
// 'research_lab','generic_manufacturer','university','other'), molecule_name, cas_number,
// quantity_requested, order_value_usd.
//
// A supplier we are APPROACHING is not a buyer enquiring from us. Recording Spectrum Chemical as a
// `buyer_company` would place a factual misrepresentation inside a payload the database trigger
// makes IMMUTABLE and which is the artefact the founder approves. The whole point of freezing the
// artefact is that what a human read is what gets executed; a frozen record that misnames the
// counterparty defeats that at the first step.
//
// ── THE SHORTCUT THAT WAS AVAILABLE, AND WHY IT WAS REFUSED ─────────────────
//
// `office/approval.prepare()` accepts an arbitrary actionKind, so a 'send_supplier_email' approval
// could have been created with NO code change at all, and `email-gate.js` would have accepted it:
// the gate is keyed on the RECIPIENT and the digest and does not inspect action kind.
//
// That shortcut silently weakens the REVIEW surface. In src/api/approvals.routes.js the two
// warnings that protect the approver were guarded on the buyer kind specifically:
//
//     if (row.action_kind === APPROVAL.ACTION_KIND && !payload.transport_digest)  → 'no_digest'
//     if (row.action_kind === APPROVAL.ACTION_KIND && !payload.signed_by_email …) → 'no_signatory'
//
// A new kind would have skipped BOTH. The founder would have seen an approval that looked
// reviewable while the checks saying "nothing ties this to the bytes that would be sent" and "no
// signatory is recorded" had quietly stopped applying. Passing the gate and being safe to approve
// are different properties, and conflating them is this repository's recurring defect class.
//
// So this module exists AND `approvals.routes.js` now keys those guards on a SET of digest-bearing
// kinds (DIGEST_BEARING_KINDS below), which this module is a member of.
//
// ── WHAT IS REUSED RATHER THAN REIMPLEMENTED ────────────────────────────────
//
// The security-sensitive primitives are shared by construction, not by copying:
//
//   • `LEDGER.digestOf` — the SAME function the mailer recomputes with. Two implementations of
//     "the same" hash is how a binding check quietly stops binding.
//   • `office/approval.prepare` / `.release` — the immutability trigger, the single-use release
//     claim, and the frozen-signatory revalidation all live there and are not re-expressed here.
//   • `email-gate.js` — UNCHANGED. It is keyed on the recipient, which no caller chooses, and on
//     the digest. That it needs no change is the proof the boundary is preserved.
//
// The buyer module is deliberately NOT refactored to share a common core. Extracting one would
// touch the live buyer path for no behavioural gain, and the founder's authorization says
// explicitly: "Do not initiate a broad refactoring exercise." What is duplicated here is payload
// SHAPE and refusal plumbing; what is not duplicated is any security decision.
//
// ── WHAT A SUPPLIER PAYLOAD DOES NOT CARRY ──────────────────────────────────
//
// No `commercial` block and no commercial-diff check at release. A partnership enquiry quotes no
// price and makes no offer — it ASKS. Carrying an empty commercial block would imply terms were
// checked when there are none, which is the same shape of false assurance this file exists to
// avoid. If a priced supplier offer is ever sent, it needs its own deliberate design, not this
// one with fields left null.

'use strict';

const LEDGER = require('../outbound/ledger');

// Reached through a seam for the same reason the buyer module does it: the controls must be able to
// drive release() through every refusal it can produce, and a module-scoped require cannot be stood
// up with a database.
function approvalOf(deps) { return (deps && deps.approval) || require('../office/approval'); }

const ACTION_KIND = 'supplier_email';

// How long a human decision stays actionable. Shorter than nothing and longer than a quotation
// needs: a partnership enquiry does not go stale the way a price does, but an approval granted
// weeks ago and released today is still not the decision that was made. Stale is REFUSED, never
// refreshed — there is no path here that revives an expired decision without a new human one.
const APPROVAL_TTL_MINUTES = Number(process.env.SUPPLIER_EMAIL_APPROVAL_TTL_MINUTES || 1440);

function recipientsString(to) {
  return Array.isArray(to) ? to.join(', ') : String(to == null ? '' : to);
}

/**
 * Build the immutable payload. Pure — no I/O, so the controls can exercise it without a database.
 *
 * `transport_digest` is computed with the LEDGER's own digestOf, so the value stored here and the
 * value recomputed inside the mailer come from one function.
 */
function freezeSupplierEmail({
  supplier, to, cc = null, from, replyTo, subject, body, html,
  displayName = null, signatory,
}) {
  if (!supplier || !supplier.name) {
    throw new Error('freezeSupplierEmail requires the supplier, carrying at least a name: the '
      + 'frozen record must say who this letter is actually to');
  }
  if (!to) throw new Error('freezeSupplierEmail requires a recipient');
  if (!from) throw new Error('freezeSupplierEmail requires a sender');
  if (!subject) throw new Error('freezeSupplierEmail requires a subject');
  if (!html) {
    throw new Error('freezeSupplierEmail requires the rendered html — the frozen artefact is the '
      + 'bytes the supplier will read, not the inputs they were rendered from');
  }
  // The same bar as buyer email, and for the same incident: office/approval.js release()
  // revalidates the frozen signatory and refuses if that person is no longer active, which exists
  // because two approved letters were signed by a Procurement Director who had left.
  if (!signatory || !signatory.email || !signatory.id) {
    throw new Error('freezeSupplierEmail requires an accountable signatory with an id and email: '
      + 'office/approval.js release() revalidates it and refuses a payload that records none');
  }

  const recipients = recipientsString(to);
  const ccList = cc == null ? null : (Array.isArray(cc) ? cc : [cc]);

  const payload = {
    kind: ACTION_KIND,

    // Who this is actually to. Named as a SUPPLIER, which is the correction this module exists for.
    supplier_id: supplier.id || null,
    supplier_name: supplier.name,
    supplier_company: supplier.company || supplier.name,
    supplier_cage: supplier.cage || null,

    // Exactly what leaves, and from whom.
    from,
    reply_to: replyTo || null,
    to: recipients,
    cc: ccList,
    subject,
    body_text: body || null,
    html,
    // Recorded as an explicit empty rather than omitted, so a future caller that adds attachments
    // changes a frozen field instead of filling a hole.
    attachments: [],

    // The name in the signature block, which is a persona, kept SEPARATE from the human the company
    // is answerable through. Conflating them is how a letter goes out over a name that cannot be
    // held to it.
    display_name: displayName || null,
    signed_by_user_id: signatory.id,
    signed_by_email: signatory.email,
    signed_by_name: signatory.name || null,

    transport_digest: LEDGER.digestOf({ to: recipients, subject, html }),
    frozen_at: new Date().toISOString(),
  };

  return { payload, transportDigest: payload.transport_digest };
}

/**
 * Record a supplier-directed email for approval. SENDS NOTHING.
 *
 * Returns { prepared:true, approvalId, transportDigest } or { prepared:false, reason }.
 * Never throws for a refusal: a caller that treated an exception as the only failure mode would
 * read a refusal as a send.
 */
async function prepareSupplierEmail(ctx, {
  supplier, to, cc, from, replyTo, subject, body, html, displayName, signatory,
  reason, ownerUserId = null, approvalId = null,
}, deps = {}) {
  if (!ctx || !ctx.runId) {
    return { prepared: false, reason: 'no_governed_context',
      detail: 'supplier email requires a run carrying a company identity' };
  }

  let frozen;
  try {
    frozen = freezeSupplierEmail({ supplier, to, cc, from, replyTo, subject, body, html,
      displayName, signatory });
  } catch (e) {
    return { prepared: false, reason: 'payload_incomplete', detail: e.message };
  }

  // One approval per (run, supplier, artefact). The digest is in the id so that re-preparing a
  // CHANGED message is a new approval rather than a collision with the old one — and so that
  // re-preparing an identical message is idempotent rather than queueing a second decision for the
  // same letter.
  const key = (supplier.id || supplier.name).toString().toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const id = approvalId
    || `ap-${ctx.runId}-${ACTION_KIND}-${key}-${frozen.transportDigest.slice(0, 12)}`;

  try {
    const row = await approvalOf(deps).prepare(ctx, {
      id,
      actionKind: ACTION_KIND,
      actionPayload: frozen.payload,
      reason: reason
        || `external email to ${frozen.payload.to} — supplier development, ${frozen.payload.supplier_company}`,
      ownerUserId,
    }, deps);
    return { prepared: true, approvalId: row.approvalId, status: row.status,
      transportDigest: frozen.transportDigest };
  } catch (e) {
    // A duplicate id means this exact letter is already waiting on a human. That is the desired
    // state, not an error, and reporting it as a failure would invite a caller to retry with a
    // fresh id and queue the same decision twice.
    if (/duplicate key|unique constraint/i.test(e.message || '')) {
      return { prepared: true, approvalId: id, status: 'pending', alreadyPending: true,
        transportDigest: frozen.transportDigest };
    }
    return { prepared: false, reason: 'prepare_failed', detail: e.message };
  }
}

/**
 * Obtain an approved supplier email for transmission. THE ONLY ROUTE TO A SUPPLIER.
 *
 * Returns { released:true, message, expectedDigest, approvalId } or { released:false, reason }.
 */
async function releaseSupplierEmail(ctx, {
  approvalId, releasedBy, now = new Date(), ttlMinutes = APPROVAL_TTL_MINUTES,
}, deps = {}) {
  if (!ctx || !ctx.runId) return { released: false, reason: 'no_governed_context' };
  if (!approvalId) return { released: false, reason: 'no_approval_id' };
  if (!releasedBy) return { released: false, reason: 'no_releasing_actor' };

  // The single-use claim, the immutability trigger and the frozen-signatory revalidation all live
  // in office/approval.release(). They are not re-expressed here.
  const rel = await approvalOf(deps).release(ctx, { approvalId, releasedBy, consequential: true }, deps);
  if (!rel.released) return { released: false, ...rel };

  const p = rel.actionPayload || {};

  // Staleness is checked AFTER the claim, and that is not a bug: approvedAt is only known from the
  // released row. A stale approval that gets claimed and then refused is spent, which is the right
  // outcome — leaving it releasable so a later caller could try again is how an expiry becomes a
  // suggestion. Nothing is transmitted on this path.
  const approvedAt = rel.approvedAt ? new Date(rel.approvedAt) : null;
  if (!approvedAt || Number.isNaN(approvedAt.getTime())) {
    return { released: false, reason: 'approval_time_unknown', approvalId,
      detail: 'the released approval carries no usable decision time, so its age cannot be '
        + 'established; an unbounded approval is not released' };
  }
  const ageMinutes = (now.getTime() - approvedAt.getTime()) / 60000;
  if (ageMinutes > ttlMinutes) {
    return { released: false, reason: 'approval_stale', approvalId,
      age_minutes: Math.round(ageMinutes), ttl_minutes: ttlMinutes,
      detail: `approved ${Math.round(ageMinutes)} minutes ago, past the ${ttlMinutes}-minute limit; `
        + 're-preparation and a new decision are required' };
  }

  // The database trigger makes action_payload immutable, so this should be impossible. It is
  // checked anyway, because "should be impossible" is the category every defect in this repository
  // has come from, and the cost of checking is one hash.
  const recomputed = LEDGER.digestOf({ to: p.to, subject: p.subject, html: p.html });
  if (!p.transport_digest || recomputed !== p.transport_digest) {
    return { released: false, reason: 'payload_digest_mismatch', approvalId,
      detail: `the released payload hashes to ${recomputed} but records ${p.transport_digest || 'nothing'} — `
        + 'the approved artefact and the stored artefact are not the same bytes' };
  }

  return {
    released: true,
    approvalId: rel.approvalId,
    approvedBy: rel.approvedBy,
    approvedAt: rel.approvedAt,
    expectedDigest: p.transport_digest,
    supplierId: p.supplier_id || null,
    supplierCompany: p.supplier_company || null,
    message: {
      to: p.to, cc: p.cc || undefined, from: p.from, replyTo: p.reply_to || undefined,
      subject: p.subject, html: p.html, body: p.body_text || null,
    },
  };
}

module.exports = {
  ACTION_KIND, APPROVAL_TTL_MINUTES,
  freezeSupplierEmail, prepareSupplierEmail, releaseSupplierEmail,
  recipientsString,
};
