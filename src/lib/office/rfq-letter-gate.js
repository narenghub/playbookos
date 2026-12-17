'use strict';

//
// WHAT A FEDERAL RFQ LETTER MAY DO NEXT — PURE
//
// The database constraints in rfq-letter-schema.js make the wrong states unrepresentable. This
// module answers the question the constraints cannot: WHY, in a sentence a person can act on.
//
// Kept pure and separate for the reason the rest of this repository is: a rule that can only be
// exercised by booting Postgres does not get exercised. Every refusal here is also enforced at the
// database — the two are deliberately redundant, and the database is the one that is load-bearing.
// If these ever disagree, the database wins and this module is the bug.
//
// THE DISTINCTION THIS MODULE EXISTS FOR
//
// A letter that is "not sent" can be in four materially different situations, and a naive queue
// renders all four identically:
//
//   • nobody has finished writing it                 → the author's problem
//   • it is finished and waiting on the Director      → the owner's problem, and the only one
//                                                        that belongs in an approval queue
//   • approved, but we have no verified address       → a sourcing problem; approving again
//                                                        achieves nothing
//   • approved and verified, waiting for a human send → ready
//
// They need opposite actions. Collapsing them is how an approved-but-unsendable letter sits for a
// week looking like it is waiting on somebody who has already done their part.
//

const { isoDay } = require('./iso-day');

const REFUSED_SOURCES = Object.freeze(['aggregator', 'inferred', 'guessed', 'pattern_match']);
const VERIFYING_SOURCES = Object.freeze([
  'government_notice', 'supplier_website', 'supplier_reply', 'direct_confirmation',
]);

const blank = (v) => v === null || v === undefined || String(v).trim() === '';

function no(code, because, remedy) {
  return { ok: false, code, because, remedy: remedy || null };
}
const yes = (because) => ({ ok: true, code: null, because: because || null, remedy: null });

// ── CONTACT VERIFICATION ────────────────────────────────────────────────────────────────────────
//
// Four states, not two. `present_unverified` is the one that matters: it is the state the INTEK
// letter is in, and it is invisible to any check that only asks whether recipient_email is set.
function classifyContact(row) {
  const r = row || {};
  const hasAddr = !blank(r.recipient_email);
  const hasVerification = !blank(r.contact_verified_at) && !blank(r.contact_verified_by);
  const src = blank(r.contact_source) ? null : String(r.contact_source);

  if (!hasAddr && !hasVerification) {
    return {
      state: 'absent',
      because: 'no recipient address is on record. The Government notice is authoritative for the '
        + 'supplier\'s identity and commonly gives no address at all.',
    };
  }
  if (hasAddr && !hasVerification) {
    return {
      state: 'present_unverified',
      because: 'an address is on record but nothing says where it came from. A typed address is '
        + 'not a verified one, and this system does not infer a contact.',
    };
  }
  if (!hasAddr && hasVerification) {
    // The database constraint makes this unreachable. Classified anyway rather than falling
    // through to a verified verdict, because a check whose impossible branch returns "fine" is one
    // schema change away from being wrong.
    return {
      state: 'inconsistent',
      because: 'a verification is recorded against no address. The database constraint '
        + 'frl_contact_verification_paired should have prevented this row from existing.',
    };
  }
  if (src && REFUSED_SOURCES.includes(src)) {
    return {
      state: 'refused_source',
      because: `the address is attributed to "${src}", which is not verification. A lead-broker `
        + 'aggregator record, an inferred pattern or a guess cannot establish a contact.',
    };
  }
  if (!src || !VERIFYING_SOURCES.includes(src)) {
    return {
      state: 'unknown_source',
      because: `the address is attributed to "${src || '(nothing)'}", which is not a source this `
        + 'workflow recognises as verification.',
    };
  }
  return {
    state: 'verified',
    because: `verified from ${src} by ${r.contact_verified_by}.`,
  };
}

// ── CAN THIS BE SUBMITTED FOR APPROVAL ──────────────────────────────────────────────────────────
//
// Note what is NOT required here: a verified contact. A letter can and should be approved before
// the address is found, because the owner approving the TEXT and somebody sourcing the ADDRESS are
// independent pieces of work. Requiring both to submit would serialise them for no reason.
function canSubmitForApproval(row) {
  const r = row || {};
  if (blank(r.id)) return no('NO_LETTER', 'there is no letter to submit.');
  if (r.state !== 'draft') {
    return no('WRONG_STATE',
      `this letter is "${r.state}", and only a draft can be submitted for approval.`,
      r.state === 'ready_for_approval' ? 'it is already in the approval queue' : null);
  }
  if (blank(r.body) || String(r.body).trim().length < 40) {
    return no('NO_BODY', 'the letter has no body. A letter with nothing in it is a status row.');
  }
  if (blank(r.signatory_id)) {
    return no('NO_SIGNATORY',
      'no authorized signatory is recorded on this letter. A governed supplier letter goes out '
      + 'under an authorization or not at all.',
      'resolve the company principal before submitting');
  }
  return yes('ready for the Director to read.');
}

// ── CAN THE DIRECTOR APPROVE IT ─────────────────────────────────────────────────────────────────
//
// `expectedBodySha` is passed separately and deliberately: the caller must have read the body it
// is approving in the same breath. An approval that trusts a hash stored on the row approves
// whatever the row says it approved.
function canApprove(row, actor, { expectedBodySha } = {}) {
  const r = row || {};
  if (blank(r.id)) return no('NO_LETTER', 'there is no letter to approve.');
  if (blank(actor)) {
    return no('NO_ACTOR', 'an approval is an act by a named person. Nobody is named.');
  }
  if (r.state !== 'ready_for_approval') {
    return no('WRONG_STATE',
      `this letter is "${r.state}". Only a letter submitted for approval can be approved`
      + (r.state === 'draft' ? ' — a draft is the author\'s work, not a decision anyone owes.' : '.'));
  }
  if (blank(r.signatory_id)) {
    return no('NO_SIGNATORY', 'no authorized signatory is recorded on this letter.');
  }
  if (!blank(expectedBodySha) && String(expectedBodySha) !== String(r.body_sha256)) {
    return no('TEXT_CHANGED',
      'the letter text changed since it was read. An approval is bound to the words it approved, '
      + 'so this one would attach to text nobody reviewed.',
      're-read the letter and approve again');
  }
  return yes('the Director may approve this text.');
}

// ── CAN IT BE SENT ──────────────────────────────────────────────────────────────────────────────
//
// The central guard, and the reason it is spelled out rather than folded into a boolean: the two
// failures need opposite actions and the owner should never have to guess which he is looking at.
function canSend(row) {
  const r = row || {};
  if (blank(r.id)) return no('NO_LETTER', 'there is no letter to send.');
  if (r.is_test === true) {
    return no('TEST_EVIDENCE',
      'this letter is labelled isolated test evidence. It may carry the workflow end to end and '
      + 'can never be sent — synthetic evidence must not authorize a real transaction.');
  }
  if (r.state === 'sent') {
    return no('ALREADY_SENT', `this letter was already sent${blank(r.sent_at) ? '' : ` at ${r.sent_at}`}.`);
  }
  if (r.state !== 'approved') {
    return no('NOT_APPROVED',
      `this letter is "${r.state}" and has no recorded approval. No supplier communication goes `
      + 'out without the Director\'s explicit approval.',
      r.state === 'ready_for_approval' ? 'it is waiting in the approval queue' : 'submit it for approval');
  }
  if (String(r.approved_body_sha256 || '') !== String(r.body_sha256 || '')) {
    return no('TEXT_CHANGED_SINCE_APPROVAL',
      'the letter text changed after it was approved, so the approval on record is for different '
      + 'words.',
      're-submit and have it approved again');
  }
  const contact = classifyContact(r);
  if (contact.state !== 'verified') {
    return no('CONTACT_NOT_VERIFIED',
      `the Director approved this letter, and ${contact.because}`,
      'verify a recipient address from an authoritative source — approving again changes nothing');
  }
  return yes(`approved and addressed to a verified contact (${contact.because}) — a person may send it.`);
}

// ── WHAT IS THIS LETTER WAITING ON ──────────────────────────────────────────────────────────────
//
// One word for the queue to group by, derived from the rules above rather than stored. Stored, it
// would be a status column that drifts from the constraints the moment anyone writes to the row
// without going through a route.
function waitingOn(row) {
  const r = row || {};
  if (r.state === 'draft') return 'author';
  if (r.state === 'ready_for_approval') return 'director_approval';
  if (r.state === 'approved') {
    const s = canSend(r);
    if (s.ok) return 'send';
    return s.code === 'CONTACT_NOT_VERIFIED' ? 'verified_contact'
      : s.code === 'TEST_EVIDENCE' ? 'nothing_test_evidence'
        : 'blocked';
  }
  if (r.state === 'sent') return 'supplier_response';
  return 'nobody';
}

// ── THE PANEL ───────────────────────────────────────────────────────────────────────────────────
//
// Replaces the stub that reported `available: false`. Membership is every letter not yet closed,
// grouped by what it is waiting on, because that is the only grouping that tells the owner which
// rows are his.
function approvalQueue(rows, { today } = {}) {
  const t = isoDay(today) || isoDay(new Date());

  const open = (rows || []).filter((r) => !['withdrawn', 'superseded'].includes(String(r.state)));

  const items = open.map((r) => {
    const contact = classifyContact(r);
    const send = canSend(r);
    return {
      id: r.id,
      opportunity_id: r.opportunity_id,
      supplier_name: r.supplier_name,
      supplier_cage: blank(r.supplier_cage) ? null : String(r.supplier_cage),
      subject: r.subject,
      state: r.state,
      version: r.version,
      is_test: r.is_test === true,
      waiting_on: waitingOn(r),
      contact_state: contact.state,
      contact_because: contact.because,
      sendable: send.ok,
      send_because: send.because,
      requirement_summary: blank(r.requirement_summary) ? null : String(r.requirement_summary),
      asks_for: Array.isArray(r.asks_for) ? r.asks_for : [],
      // isoDay(), not String(x).slice(0,10). Postgres returns a TIMESTAMPTZ as a Date, and
      // String(new Date(...)).slice(0,10) yields "Sat Nov 21" — which displays wrongly and sorts
      // by weekday name, because 'S' > '2'. Five defects in this repository came from exactly
      // that, I wrote a test against it this morning, and then wrote it again here. The gate
      // caught it.
      prepared_on: isoDay(r.prepared_at),
      approved_on: isoDay(r.approved_at),
    };
  });

  // The owner's own queue first. Then ready-to-send, then the sourcing problem, then everything
  // nobody owes an answer on.
  const rank = (w) => ({
    director_approval: 0, send: 1, verified_contact: 2, author: 3,
    supplier_response: 4, nothing_test_evidence: 5, blocked: 6, nobody: 7,
  }[w] ?? 8);
  items.sort((a, b) => rank(a.waiting_on) - rank(b.waiting_on)
    || (a.prepared_on < b.prepared_on ? -1 : a.prepared_on > b.prepared_on ? 1 : 0)
    || (a.id < b.id ? -1 : 1));

  const count = (w) => items.filter((i) => i.waiting_on === w).length;

  return {
    as_of: t,
    available: true,
    items,
    awaiting_director: count('director_approval'),
    ready_to_send: count('send'),
    blocked_no_verified_contact: count('verified_contact'),
    with_author: count('author'),
    awaiting_supplier: count('supplier_response'),
    test_letters: items.filter((i) => i.is_test).length,
    note: items.length ? null
      : 'No open supplier letter. Withdrawn and superseded letters are not shown.',
  };
}

module.exports = {
  REFUSED_SOURCES,
  VERIFYING_SOURCES,
  classifyContact,
  canSubmitForApproval,
  canApprove,
  canSend,
  waitingOn,
  approvalQueue,
};
