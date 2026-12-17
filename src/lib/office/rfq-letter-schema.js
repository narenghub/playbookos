'use strict';

//
// PERSISTENT FEDERAL RFQ LETTERS — THE PANEL THAT HAD NO SOURCE
//
// Owner directive 2026-12-06 (15:59) item 1. The eleven dashboard panels of the earlier directive
// included "RFQs awaiting approval", and ten of the eleven were already served. That one was not,
// and the reason was structural rather than an oversight: a federal supplier letter was not a row
// anywhere. It was a rendered markdown document, prepared by hand and approved in conversation.
//
// The consequence was concrete and was live at the time this was written: the INTEK letter for
// SPE4A627T226M sat prepared, signed and unsent, and the dashboard could not show it. A panel
// reading zero there would have been WORSE than no panel, because zero reads as "nothing is
// waiting".
//
// ── WHY NOT `rfq_requests` ─────────────────────────────────────────────────
//
// `rfq_requests` in db.js is a real table with a real write path and it is NOT this. Its columns
// are `molecule_name`, `cas_number`, `gmp_required`, `week_start`, with status running
// pending → sent → responded → compared → approved → ordered. It is the MARKETPLACE weekly
// molecule-sourcing cycle. It has no opportunity, no recipient identity, no prepared/approved/sent
// timestamps, and no concept of a signature authorization. Aggregating it onto a federal dashboard
// would answer the e-commerce side's question inside this side's panel — and the answer would look
// plausible, which is what makes it dangerous.
//
// Same call, same reason, as `federal_supplier_quotations` vs `rfq_responses` earlier today.
//
// ── WHAT IS REUSED RATHER THAN REBUILT ─────────────────────────────────────
//
// The directive says "using the existing authorization, signature and audit mechanisms", and that
// is load-bearing. Nothing here re-implements:
//
//   • SIGNATURE   `procurement-rfq.js::resolveSignatory` reads `company_signatories` and refuses
//                 when the principal is missing, inactive, ambiguous or out-of-company. This table
//                 stores the resolved `signatory_id` so a letter records WHICH authorization it
//                 went out under — not a name typed at send time.
//   • RECIPIENT   `procurement-rfq.js::verifyRecipientPolicy` already enforces one To, no BCC, at
//                 most one CC, and To-is-the-supplier.
//   • APPROVAL    `office_approvals` via `SCOPE.requestApproval` / `SCOPE.decideApproval`, exactly
//                 as `opportunity_proposals` does. No second approval mechanism.
//   • AUDIT       `opportunity_audit_schema`'s AUDIT_ACTIONS. New actions are registered there, in
//                 the allowlist, because a route that logs an unlisted action has its write
//                 REFUSED by the CHECK and carries on silently — that happened today with
//                 `quotation.recorded` and cost an hour.
//
// ── THE FOUR CONTROLS ──────────────────────────────────────────────────────
//
// 1. A LETTER CANNOT BE SENT WITHOUT AN APPROVAL AND A VERIFIED CONTACT. Both, at the database.
//    This is the whole point. "No external communications without my explicit approval" has been a
//    standing instruction for weeks, and until now it was honoured by there being no send path at
//    all — which is not a control, it is an absence.
//
// 2. A VERIFIED CONTACT IS NOT A PRESENT CONTACT. `recipient_email IS NOT NULL` says somebody
//    typed an address. It says nothing about whether it came from an authoritative source. The two
//    look identical on a naive queue and need opposite actions, so verification is four columns
//    that stand or fall together, and an address with no source is explicitly NOT verified. The
//    INTEK letter is in exactly this state: the Government's notice is authoritative for INTEK's
//    identity via CAGE 1UHZ1 and gives no email, and lead-broker aggregators are not verification.
//
// 3. AN APPROVAL IS BOUND TO THE TEXT IT APPROVED. `approved_body_sha256` must equal
//    `body_sha256` while the letter is approved or sent. Editing an approved letter therefore
//    cannot leave it approved — the state is unrepresentable. This mirrors
//    `opportunity_proposals.commercial_approved_hash`, which exists because a terms change landing
//    between a SELECT and an UPDATE would otherwise be approved without anyone seeing it.
//
// 4. TEST EVIDENCE CAN CARRY THE WORKFLOW AND CAN NEVER CARRY A SEND. `is_test = true` letters may
//    be prepared and approved so the receiving workflow can be validated end to end, and can never
//    reach `sent`. The owner's instruction is explicit: "Never allow synthetic evidence to
//    authorize a real transaction."
//
// ── WHAT THIS DELIBERATELY DOES NOT DO ─────────────────────────────────────
//
// It does not send anything. There is no transport here, no SES call, no queue a scheduler drains.
// `state = 'sent'` is a RECORD that a human sent a letter, written by a route that requires the
// owner's approval first. The directive is "visible and actionable without being automatically
// sent", and the safest reading of that is that this layer never acquires the ability.
//

const VERSION = '2026-12-06.federal-rfq-letters.v1';

const REF_PREFIX = 'frl-';
const EVENT_PREFIX = 'frle-';

// The lifecycle. TEXT with a CHECK rather than a pgEnum: this repository runs 79 text unions to 31
// enums, and `ALTER TYPE ADD VALUE` is irreversible — a state added in error cannot be withdrawn.
const STATES = Object.freeze([
  'draft',               // being written; nothing is owed by anyone
  'ready_for_approval',  // the author is done; this is what the owner's queue shows
  'approved',            // the owner approved THIS TEXT; still not sent
  'sent',                // a human sent it, and recorded that they did
  'withdrawn',           // abandoned
  'superseded',          // replaced by a later version of the same letter
]);

// How a recipient address came to be believed. `government_notice` is the strongest available for
// company IDENTITY and usually gives no address at all, which is why the INTEK letter is blocked.
// `aggregator` is listed so it can be REFUSED explicitly rather than by omission: a lead-broker
// record is not verification, and naming it is how that stays true when somebody adds a column.
const CONTACT_SOURCES = Object.freeze([
  'government_notice',   // the solicitation or an attachment names the address
  'supplier_website',    // the supplier's own published contact
  'supplier_reply',      // they wrote to us first
  'direct_confirmation', // a person confirmed it with the supplier
]);

// Sources that exist in the world and are NOT verification. Kept as data so the refusal can name
// what it rejected.
const REFUSED_CONTACT_SOURCES = Object.freeze(['aggregator', 'inferred', 'guessed', 'pattern_match']);

// Communication history. One row per thing that happened, append-only.
const EVENT_KINDS = Object.freeze([
  'prepared', 'revised', 'submitted_for_approval', 'approved', 'rejected',
  'contact_verified', 'sent', 'response_received', 'withdrawn',
]);

// applyVersioned checks each of these before running a single statement, and each entry must
// declare either a `table` to look for or a `sql` to run. A bare string declares neither, and the
// migrator rejected it: "precondition undefined ... declares neither sql nor table". Same shape as
// quotation-schema.js, which is the module this one was modelled on.
const PRECONDITIONS = Object.freeze([
  { name: 'P1', what: 'companies exists (migrateOffice has run)', table: 'companies' },
  { name: 'P2', what: 'federal_opportunities exists (opportunity schema v4 has run)', table: 'federal_opportunities' },
]);

const CREATED_TABLES = Object.freeze(['federal_rfq_letters', 'federal_rfq_letter_events']);

// Dropped child-first.
const ROLLBACK_ORDER = Object.freeze(['federal_rfq_letter_events', 'federal_rfq_letters']);

const DDL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS federal_rfq_letters (
     id                    TEXT PRIMARY KEY,
     company_id            TEXT NOT NULL REFERENCES companies(id),
     opportunity_id        TEXT NOT NULL,

     -- ── SUPPLIER IDENTITY ────────────────────────────────────────────────
     -- The CAGE code is the Government's own identifier and is authoritative for WHO the company
     -- is, which is a different question from how to reach them. Nullable because not every
     -- supplier has one; where the notice states it, it is recorded as stated.
     supplier_name         TEXT NOT NULL,
     supplier_cage         TEXT,

     -- ── VERIFIED CONTACT (control 2) ─────────────────────────────────────
     -- recipient_email alone means "somebody typed an address". These four stand or fall together.
     recipient_email       TEXT,
     contact_source        TEXT,
     contact_verified_at   TIMESTAMPTZ,
     contact_verified_by   TEXT,

     -- ── THE QUOTATION REQUEST ────────────────────────────────────────────
     -- What is actually being asked. A letter with no body is a status row.
     subject               TEXT NOT NULL,
     body                  TEXT NOT NULL,
     -- What the letter asks for, so the panel can say it without parsing prose.
     asks_for              TEXT[] NOT NULL DEFAULT '{}',
     -- The line item this concerns, in the Government's own terms. Free text on purpose: "427 BX"
     -- is the requirement as published and must not be normalised into units we then bid on.
     requirement_summary   TEXT,

     -- ── DOCUMENT VERSION (control 3) ─────────────────────────────────────
     version               INT NOT NULL DEFAULT 1,
     body_sha256           TEXT NOT NULL,
     approved_body_sha256  TEXT,
     supersedes_id         TEXT REFERENCES federal_rfq_letters(id) ON DELETE SET NULL,

     -- ── SIGNATURE ────────────────────────────────────────────────────────
     -- WHICH authorization this went out under. Plain text, no FK, matching the sixteen other
     -- actor columns across nine federal tables; the resolver's job is to refuse an id that does
     -- not resolve to an active signatory, which is not something an FK can do.
     signatory_id          TEXT,

     -- ── APPROVAL (reusing office_approvals) ──────────────────────────────
     state                 TEXT NOT NULL DEFAULT 'draft',
     approval_id           TEXT,
     approved_by           TEXT,
     approved_at           TIMESTAMPTZ,

     -- ── SEND RECORD ──────────────────────────────────────────────────────
     -- A record that a human sent it. Nothing in this layer can set it by itself.
     sent_at               TIMESTAMPTZ,
     sent_by               TEXT,

     prepared_by           TEXT NOT NULL,
     prepared_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     closed_reason         TEXT,

     -- ── TEST LABELLING (control 4) ───────────────────────────────────────
     is_test               BOOLEAN NOT NULL DEFAULT FALSE,

     CONSTRAINT frl_opp_fk
       FOREIGN KEY (opportunity_id, company_id)
       REFERENCES federal_opportunities(id, company_id) MATCH FULL ON DELETE RESTRICT,

     CONSTRAINT frl_state CHECK (state IN
       ('draft','ready_for_approval','approved','sent','withdrawn','superseded')),

     CONSTRAINT frl_body_present CHECK (length(btrim(body)) >= 40),
     CONSTRAINT frl_subject_present CHECK (length(btrim(subject)) >= 8),
     CONSTRAINT frl_version_positive CHECK (version >= 1),
     CONSTRAINT frl_sha_shape CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),

     -- CONTROL 2. Verification is all four columns or none of them. An address with no recorded
     -- source is not verified, and a verification with no verifier is not an act.
     CONSTRAINT frl_contact_verification_paired CHECK (
       (contact_verified_at IS NULL AND contact_verified_by IS NULL AND contact_source IS NULL)
       OR (contact_verified_at IS NOT NULL
           AND contact_verified_by IS NOT NULL AND length(btrim(contact_verified_by)) > 0
           AND contact_source IS NOT NULL
           AND recipient_email IS NOT NULL AND length(btrim(recipient_email)) > 0)),

     -- Only sources that ARE verification may appear. An aggregator record cannot be recorded as
     -- a verified source at all, rather than being recorded and then hopefully ignored.
     CONSTRAINT frl_contact_source_allowed CHECK (
       contact_source IS NULL OR contact_source IN
         ('government_notice','supplier_website','supplier_reply','direct_confirmation')),

     -- Mirror of opportunity_proposals_approval_accounted. An approval is a person at a moment.
     CONSTRAINT frl_approval_accounted CHECK (
       (state IN ('approved','sent')
         AND approval_id IS NOT NULL AND approved_by IS NOT NULL AND approved_at IS NOT NULL)
       OR (state NOT IN ('approved','sent')
         AND approval_id IS NULL AND approved_by IS NULL AND approved_at IS NULL)),

     -- CONTROL 3. The approval is bound to the text. Edit the body and the row can no longer be
     -- approved or sent — not "should not": cannot.
     CONSTRAINT frl_approved_text_bound CHECK (
       state NOT IN ('approved','sent') OR approved_body_sha256 = body_sha256),

     -- CONTROL 1. THE CENTRAL GUARD. A send needs an approval AND a verified contact AND a record
     -- of who sent it when.
     CONSTRAINT frl_send_requires_approval_and_verified_contact CHECK (
       state <> 'sent' OR (
         approval_id IS NOT NULL
         AND contact_verified_at IS NOT NULL
         AND sent_at IS NOT NULL AND sent_by IS NOT NULL AND length(btrim(sent_by)) > 0)),

     -- And the converse, so a send record cannot exist outside the sent state.
     CONSTRAINT frl_sent_fields_only_when_sent CHECK (
       state = 'sent' OR (sent_at IS NULL AND sent_by IS NULL)),

     -- CONTROL 4. Test evidence carries the workflow and can never carry a send.
     CONSTRAINT frl_test_can_never_send CHECK (NOT (is_test AND state = 'sent')),

     -- A letter cannot supersede itself.
     CONSTRAINT frl_no_self_supersede CHECK (supersedes_id IS NULL OR supersedes_id <> id)
   )`,

  // One live letter per (opportunity, supplier). A second one is a revision, which supersedes the
  // first — not a parallel letter nobody reconciles. Partial so withdrawn and superseded rows do
  // not block a fresh attempt.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_frl_live_per_supplier
     ON federal_rfq_letters (company_id, opportunity_id, supplier_name)
     WHERE state IN ('draft','ready_for_approval','approved','sent')`,

  `CREATE INDEX IF NOT EXISTS idx_frl_queue
     ON federal_rfq_letters (company_id, state, prepared_at)`,
  `CREATE INDEX IF NOT EXISTS idx_frl_opportunity
     ON federal_rfq_letters (company_id, opportunity_id)`,

  // ── COMMUNICATION HISTORY ───────────────────────────────────────────────
  //
  // Append-only, and deliberately not derivable from the letter row: the letter holds its CURRENT
  // state, and "when was this submitted for approval, and how long did it wait" is a question
  // about the path, not the destination. A status column cannot answer it.
  `CREATE TABLE IF NOT EXISTS federal_rfq_letter_events (
     id            TEXT PRIMARY KEY,
     company_id    TEXT NOT NULL REFERENCES companies(id),
     letter_id     TEXT NOT NULL REFERENCES federal_rfq_letters(id) ON DELETE CASCADE,
     kind          TEXT NOT NULL,
     actor         TEXT NOT NULL,
     occurred_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- Direction matters for a response: a supplier reply is inbound and is not something we did.
     direction     TEXT NOT NULL DEFAULT 'internal',
     -- What was said or decided. An event with no account of itself is a timestamp.
     detail        TEXT NOT NULL,
     -- For a response_received: the quotation it produced, if any. Soft reference — a reply need
     -- not contain a quotation, and most do not.
     quotation_id  TEXT,
     CONSTRAINT frle_kind CHECK (kind IN
       ('prepared','revised','submitted_for_approval','approved','rejected',
        'contact_verified','sent','response_received','withdrawn')),
     CONSTRAINT frle_direction CHECK (direction IN ('internal','outbound','inbound')),
     CONSTRAINT frle_detail_present CHECK (length(btrim(detail)) > 0),
     -- An inbound event is a supplier response; nothing we do is inbound.
     CONSTRAINT frle_inbound_is_a_response CHECK (
       direction <> 'inbound' OR kind = 'response_received'),
     CONSTRAINT frle_outbound_is_a_send CHECK (
       direction <> 'outbound' OR kind = 'sent')
   )`,

  `CREATE INDEX IF NOT EXISTS idx_frle_letter
     ON federal_rfq_letter_events (company_id, letter_id, occurred_at)`,
]);

module.exports = {
  VERSION,
  REF_PREFIX,
  EVENT_PREFIX,
  STATES,
  CONTACT_SOURCES,
  REFUSED_CONTACT_SOURCES,
  EVENT_KINDS,
  PRECONDITIONS,
  CREATED_TABLES,
  ROLLBACK_ORDER,
  DDL,
};
