// PlayNexa AI Office — K5/K6 + G: the first governed kernel AI workflow (Candidate B1).
//
// ── THE RULE THIS FILE EXISTS TO ENFORCE ────────────────────────────────────
//
//   "The AI model must not become chemical identity authority. The approved RFQ identity decision
//    remains authoritative. The AI may generate communication language from approved facts. It may
//    not change molecule identity, canonical CAS, substance/form, quantity, supplier, identity
//    eligibility or approval state. AI text generation sits AFTER scientific/commercial authority,
//    not above it."
//
// The pre-existing code already half-satisfied this by construction: the SUBJECT LINE is built
// from approved facts and never from model output, and generateRFQEmail throws unless it is handed
// facts carrying `__approvedByDecision` from the production-validated RFQ identity guard.
//
// WHAT WAS MISSING, AND IS THE POINT OF THIS FILE. Nothing checked the generated BODY. The prompt
// instructs the model not to invent figures, and an instruction is not a control. A model that
// writes "CAS 36282-47-0" into the prose of an RFQ whose approved identity is 27203-92-5 has
// changed the chemical identity of a message sent to three suppliers — the exact failure of
// 21 July 2026 — and every guard upstream would have passed.
//
// So the generated text is CONTAINED, not trusted:
//
//   • every registry-number-shaped token in the body must equal the APPROVED CAS;
//   • if no CAS was approved, the body may contain NO CAS at all — a model may not supply one the
//     identity decision declined to;
//   • the FILED (unapproved) CAS appearing in the body is refused by name, which preserves the
//     stale-filed-CAS negative control at the generation boundary as well as the decision boundary;
//   • quantity, purity and supplier in the envelope come from approved facts, never from the text.
//
// A violation REFUSES the send. It does not sanitize the text: silently editing a model's output
// to make it compliant would destroy the evidence that it was not.

const { governedCall } = require('./ai');
const { assertContext } = require('./context');
const scope = require('./scope');
// ⚠️ `excludeExternalSql` was imported here for the copy-contact roster read. That read is gone
// (owner policy 2026-12-05: no automatic CC), so the import is too — a roster helper left imported
// in a module that no longer reads the roster is an invitation to start reading it again.

const AGENT = 'procurement-agent';
const WORKFLOW = 'governed-rfq-generation';

// A CAS registry number is 2–7 digits, 2 digits, 1 check digit. Deliberately loose on boundaries
// so a number embedded in prose is still caught; the comparison that follows is exact.
const CAS_SHAPE = /\b(\d{2,7})-(\d{2})-(\d)\b/g;

function casTokens(text) {
  const found = [];
  if (!text) return found;
  let m;
  const re = new RegExp(CAS_SHAPE.source, 'g');
  while ((m = re.exec(String(text))) !== null) found.push(m[0]);
  return found;
}

const digits = (v) => String(v == null ? '' : v).replace(/[^0-9-]/g, '');

/**
 * Check generated prose against the approved identity. Returns null when contained, or a refusal
 * reason. Pure, so it is directly testable without a provider.
 *
 * approvedCas — the CAS the identity decision approved, or null/undefined if it approved none
 * filedCas    — the CAS as filed on the RFQ row, which may be stale or contradictory
 */
function identityContainment(text, { approvedCas, filedCas }) {
  const found = casTokens(text);
  const approved = approvedCas ? digits(approvedCas) : null;
  const filed = filedCas ? digits(filedCas) : null;

  if (!found.length) return null;   // prose with no registry number cannot misstate one

  for (const token of found) {
    const t = digits(token);
    if (approved && t === approved) continue;

    // Named explicitly, because this is the 21 July failure mode and a generic "unapproved CAS"
    // message would not tell an operator that the model echoed the stale filed value.
    if (filed && t === filed && t !== approved) {
      return `generated text contains the FILED CAS ${token}, which the identity decision did not `
        + `approve${approved ? ` (approved: ${approvedCas})` : ' (no CAS was approved)'} — refusing rather than editing the model's output`;
    }
    return approved
      ? `generated text contains CAS ${token}, which is not the approved CAS ${approvedCas}`
      : `generated text contains CAS ${token}, but the identity decision approved NO CAS — a model may not supply one`;
  }
  return null;
}

/**
 * Generate an RFQ email under governance. The caller must already hold identity facts approved by
 * the RFQ identity guard; this function refuses to run on anything else.
 *
 * Returns { ok, subject, body, refusal, ai } — on a refusal `body` is null and nothing may be sent.
 */
// ── THE SIGNATORY: THE AUTHORIZED COMPANY PRINCIPAL, OR NOBODY ───────────────
//
// Owner policy, 2026-12-05, Option B:
//
//   "Official governed supplier RFQs must resolve the explicitly authorized ABIOZEN company
//    principal as the signatory. Do not automatically select a procurement employee or generic
//    super_admin as the official signatory. Resolve the authorized principal dynamically from
//    company-scoped configuration and active identity records. Do not hardcode a personal identity
//    in the renderer. If the authorized principal is missing, inactive, ambiguous or belongs to
//    another company, refuse generation rather than selecting an unauthorized substitute."
//
// ── WHAT THE ROLE LADDER WAS, AND THE THREE THINGS WRONG WITH IT ────────────
//
// It read `users` by role: procurement_director → procurement_team → any active admin/super_admin
// → refuse. Only the first fault is obvious.
//
//   1. IT SELECTED AN EMPLOYEE. Uraj is procurement team, so a governed RFQ resolved to him and
//      copied the owner — the arrangement the owner has now reversed.
//
//   2. "ANY ACTIVE ADMIN OR SUPER_ADMIN" IS NOT AN AUTHORIZATION, it is a PLATFORM role. The
//      copy-contact note below this records what that already cost once: a preparation copied an
//      `adificetechnologies.com` address onto an Abiozen procurement letter purely because that
//      user is a platform admin. Administrative authority over software is not authority to sign
//      a commercial letter on a company's behalf.
//
//   3. IT CONTAINED A HARDCODED PERSONAL IDENTITY, TWICE — the thing this policy forbids:
//
//          ORDER BY is_active DESC, CASE WHEN LOWER(email) LIKE 'naren%' THEN 0 ELSE 1 END, …
//
//      A PREFIX match, so `naren.somebodyelse@another-company.com` would have sorted first too,
//      and the decision about who signs a supplier letter sat inside an ORDER BY where nobody
//      would think to look for it. Both occurrences are gone.
//
// ── TWO SOURCES, BECAUSE EITHER ALONE HAS ALREADY FAILED ────────────────────
//
// The CONFIG says who is authorized and under what signature. The `users` row says whether they
// are active right now. Both are required:
//
//   · config alone keeps signing for a principal who has left — the Palash Das defect, which is
//     exactly what the active-row check was introduced for
//   · an active users row alone is what produced an employee signing a letter the owner meant to
//     sign himself
//
// ── EVERY REFUSAL IS DISTINGUISHABLE ───────────────────────────────────────
//
// `no_authorized_signatory` carries a `reason` naming which of the five conditions fired. One
// opaque refusal would make "nobody is configured" and "the configured person has left" look
// identical, and those need different people to do different things.
const SIGNATORY_REFUSALS = Object.freeze({
  NOT_CONFIGURED: 'not_configured',          // no active authorization row for this company
  AMBIGUOUS: 'ambiguous',                    // more than one active row — never silently pick
  USER_MISSING: 'user_missing',              // the authorized user_id resolves to no users row
  USER_INACTIVE: 'user_inactive',            // the row exists and is deactivated
  DOMAIN_MISMATCH: 'domain_mismatch',        // the identity sits outside the company's own domain
  INCOMPLETE: 'incomplete_authorization',    // the row is missing a name, title or email
  // The authorization store itself cannot be read — the table is absent, or the database refused.
  // Distinct from NOT_CONFIGURED because the two need different people to do different things:
  // "run the migration" versus "authorize a principal".
  //
  // ⚠️ THIS EXISTS BECAUSE THE FIRST VERSION THREW. The query ran unguarded, so on a database
  // where the migration had not been applied the resolver raised `relation
  // "company_signatories" does not exist` out of the top of a scheduled job — an unhandled error
  // where a REFUSAL was the correct behaviour. A missing authorization store is the most extreme
  // form of "the authorized principal is missing", and the policy's answer to that is to refuse
  // generation. Found by the gate, in the legacy cron's own check.
  CONFIG_UNAVAILABLE: 'config_unavailable',
});

/**
 * Resolve the authorized principal for ONE company.
 *
 * Returns null on refusal, with the reason on `deps.__signatoryRefusal` — see resolveSignatoryWhy
 * below, which is what callers report. Null rather than a throw because every caller already
 * treats "no signatory" as a refusal to render, and a throw would turn a governed refusal into an
 * unhandled error at the top of a run.
 */
async function resolveAuthorizedPrincipal(companyId, deps = {}) {
  if (deps && deps.signatory) return deps.signatory;   // injectable for fixtures only
  const query = (deps && deps.query) || require('../db').query;
  const refuse = (reason, detail, extra = {}) => {
    lastRefusal = { reason, detail, ...extra };
    return null;
  };

  if (!companyId) {
    return refuse(SIGNATORY_REFUSALS.NOT_CONFIGURED,
      'no company was supplied, so there is no authorization to look up. A signatory is '
      + 'authorized BY a company; resolving one without a company is the cross-company hole this '
      + 'replaces.');
  }

  // ALL active rows for the company, not `LIMIT 1`. The limit is what makes an ambiguous
  // authorization look like a resolved one.
  //
  // FAILS CLOSED on an unreadable store. See CONFIG_UNAVAILABLE above: this was unguarded, and a
  // database without the migration threw out of the top of a scheduled job instead of refusing.
  let rows;
  try {
    rows = (await query(
      `SELECT id, user_id, signature_name, signature_title, signature_email, signature_locality,
              authorized_email_domain, authorized_by, authorized_at
         FROM company_signatories
        WHERE company_id = $1 AND active
        ORDER BY authorized_at DESC, id`, [companyId])).rows;
  } catch (e) {
    return refuse(SIGNATORY_REFUSALS.CONFIG_UNAVAILABLE,
      `the authorized-signatory store could not be read, so no signatory can be confirmed: `
      + `${e.message}. Refusing rather than falling back — a store that cannot be read is not `
      + 'permission to pick somebody.');
  }

  if (!rows.length) {
    return refuse(SIGNATORY_REFUSALS.NOT_CONFIGURED,
      `no active authorized signatory is configured for company ${companyId}. Nothing is signed `
      + 'on a guess: authorize a principal explicitly.');
  }
  if (rows.length > 1) {
    // The partial unique index normally prevents this. The refusal exists for the database that
    // has lost it, or never had it — a resolver that picks the first of two authorizations is
    // choosing who signs, which is not its decision to make.
    return refuse(SIGNATORY_REFUSALS.AMBIGUOUS,
      `${rows.length} active authorized signatories are configured for company ${companyId}. `
      + 'Which one signs is not a tie this code may break.',
      { candidates: rows.map((r) => ({ id: r.id, user_id: r.user_id })) });
  }

  const a = rows[0];
  if (!a.signature_name || !a.signature_title || !a.signature_email) {
    return refuse(SIGNATORY_REFUSALS.INCOMPLETE,
      `authorization ${a.id} is missing a signature name, title or email, so the letter would be `
      + 'signed with a blank. Complete the authorization.');
  }

  // The identity record. Read by id — never by name, email pattern or role. Also fails closed:
  // an unreadable users table is not permission to skip the active check.
  let u;
  try {
    u = (await query(
      'SELECT id, name, email, role, is_active FROM users WHERE id = $1', [a.user_id])).rows[0];
  } catch (e) {
    return refuse(SIGNATORY_REFUSALS.CONFIG_UNAVAILABLE,
      `the identity record for the authorized principal could not be read: ${e.message}. The `
      + 'authorization alone does not establish that they are still active.');
  }
  if (!u) {
    return refuse(SIGNATORY_REFUSALS.USER_MISSING,
      `authorization ${a.id} names user ${a.user_id}, which does not exist in users. An `
      + 'authorization pointing at nothing is not an authorization.');
  }
  if (Number(u.is_active) !== 1) {
    return refuse(SIGNATORY_REFUSALS.USER_INACTIVE,
      `the authorized principal for company ${companyId} is not an active user. This is the `
      + 'Palash Das case: a row left behind for someone who has gone must never sign a letter.');
  }

  // ── CROSS-COMPANY. What this checks, and what it honestly cannot. ─────────
  //
  // ⚠️ `users` HAS NO company_id — measured, not assumed. So a user's company cannot be read from
  // their row, and the check is made on the one piece of company evidence a user row carries: the
  // email domain, declared per company in the authorization. That is the signal that would have
  // caught the real incident above, where an `adificetechnologies.com` address reached an Abiozen
  // letter.
  //
  // It cannot detect someone at another company holding an address in this company's domain.
  // Establishing that needs company identity on the authentication table, which is out of scope
  // under the freeze. Stated here so nobody later reads this check as more than it is.
  const domain = String(a.authorized_email_domain || '').toLowerCase();
  const suffix = `@${domain}`;
  const userEmail = String(u.email || '').toLowerCase();
  const sigEmail = String(a.signature_email).toLowerCase();
  if (!domain || !userEmail.endsWith(suffix) || !sigEmail.endsWith(suffix)) {
    return refuse(SIGNATORY_REFUSALS.DOMAIN_MISMATCH,
      `the authorized principal's identity does not sit inside company ${companyId}'s own email `
      + `domain (${domain || 'none declared'}). A letter signed from outside the company's domain `
      + 'is the cross-company defect this check exists for.',
      { user_email_domain: userEmail.split('@')[1] || null,
        signature_email_domain: sigEmail.split('@')[1] || null });
  }

  lastRefusal = null;
  return {
    id: u.id,
    // THE SIGNATURE COMES FROM THE AUTHORIZATION, NOT THE PROFILE. Renaming a user must not
    // silently change how a supplier letter is signed; an authorization is an act, and its text is
    // part of what was authorized.
    name: a.signature_name,
    title: a.signature_title,
    email: a.signature_email,
    locality: a.signature_locality || null,
    role: u.role,
    authorization_id: a.id,
    authorized_by: a.authorized_by,
    authorized_at: a.authorized_at,
    company_id: companyId,
    why: `explicitly authorized principal for company ${companyId} (authorization ${a.id})`,
    // Retained for the existing callers that read them. There is no ladder any more, so nothing is
    // ever "skipped" in favour of something else and nothing is ever a "fallback" — which is the
    // point of this change, and saying so is more useful than dropping the fields.
    skipped: [],
    fallback: false,
  };
}

// The reason the last resolution refused, so a caller can report WHICH condition fired. Module
// scope rather than a thrown error or an out-parameter: every caller already treats null as a
// refusal, and this keeps that contract while making the refusal legible.
let lastRefusal = null;
const resolveSignatoryWhy = () => lastRefusal;

/**
 * Kept as the name the rest of the module calls, now company-scoped.
 *
 * ⚠️ companyId is REQUIRED and there is no default. An optional company would be a cross-company
 * hole with a convenient signature: the one caller that forgot it would resolve against whatever
 * row came first.
 */
async function resolveSignatory(companyId, deps = {}) {
  return resolveAuthorizedPrincipal(companyId, deps);
}

// ── WHO ELSE AT ABIOZEN IS ON THE LETTER ────────────────────────────────────
//
// "Both of us handle it": the signatory signs, and the company's principal is copied so supplier
// replies reach both. The copy contact is RESOLVED FROM A ROLE for the same reason the signatory
// is — hardcoding an address here would recreate, in a different field, precisely the defect that
// put a departed Procurement Director's name on two supplier letters.
//
// A copy contact is a RECIPIENT, not the represented authority. So:
//   · it is frozen into the payload, like everything else a human approves
//   · its absence is NOT a refusal — a letter with one contact is still a valid letter
//   · release revalidates the SIGNATORY only; a copied colleague who has left means an internal
//     bounce, not a letter sent over the name of someone who is gone
//
// ── NO AUTOMATIC COPY CONTACT. ALWAYS EMPTY. ────────────────────────────────
//
// Owner policy, 2026-12-05: "Do not automatically CC Uraj or another employee."
//
// The paragraphs above describe what this used to do and are kept because they are the reasoning
// that produced the rule now replacing them. It read the roster for an active `super_admin`,
// excluded the signatory, and copied exactly one person — a design that existed because the
// instruction at the time was "both of us handle it": the signatory signs, the principal is
// copied.
//
// That instruction has been reversed. The principal now SIGNS, so under the old logic the
// signatory-exclusion would have made the copy list empty in the ordinary case anyway — and
// non-empty in exactly the case that must not happen: some OTHER active super_admin, selected by
// an `ORDER BY ... LIKE 'naren%'` tie-break, copied onto a supplier letter nobody chose them for.
// Two prior incidents on this path were both of that shape, one of them an
// `adificetechnologies.com` address on an Abiozen letter.
//
// So the roster read is gone rather than filtered. There is no query here to get wrong, no
// tie-break to decide a recipient, and no role whose grant later adds somebody to outbound
// supplier mail. A copy contact is now something a human adds deliberately, not something the
// system infers.
//
// ⚠️ IT STILL TAKES AND IGNORES ITS ARGUMENTS, and the signature is unchanged on purpose: the
// recipient-policy verification downstream is written against this contract, and narrowing the
// signature here would silently skip that verification instead of running it against an empty
// list. An empty list that is CHECKED is the property; a call that disappeared would not be.
//
// `deps.copyContacts` remains honoured so a test can still exercise the recipient-policy gate
// with a deliberately bad list. It is the only way a copy contact can appear at all.
// eslint-disable-next-line no-unused-vars
async function resolveCopyContacts(deps = {}, signatory = null) {
  if (deps && deps.copyContacts) return deps.copyContacts;   // fixtures only
  return [];
}

// ── A STABLE BUSINESS INTENT, AND SEPARATE PREPARATION ATTEMPTS ─────────────
//
// THE DEFECT, SEEN TWICE IN ONE DAY. The approval id was `ap-rfq-<rfq>-<supplier>` — one approval
// per pair, for ever. So a preparation that was REJECTED for a defect in MY code permanently
// consumed a real supplier: Aurobindo was lost to a copy-list defect, MSN to the departed
// signatory, and Hetero was about to be lost because its payload records no sender. Each time the
// business intent — "ask this supplier to quote this molecule" — was unchanged and entirely
// legitimate, and each time the system behaved as though the opportunity itself had been spent.
//
// The two things were conflated:
//
//   BUSINESS INTENT     (rfq_id, supplier_id)   stable. One per supplier per RFQ.
//   PREPARATION ATTEMPT one approval            many per intent. Each immutable, each separately
//                                               decided, superseded ones inert.
//
// So the approval id carries an attempt number, and a rejected attempt no longer blocks a
// corrected one. What a new attempt must NOT do is create a second live authorization or a second
// external send:
//
//   pending            a human is already being asked          → refuse
//   approved, unreleased  already authorized                   → refuse
//   claimed or released   the outside world was already reached → refuse
//   rejected / expired    dead                                 → ALLOW a new attempt
//
// IDEMPOTENCY OF THE SEND IS UNTOUCHED, deliberately. `uq_supplier_outreach_rfq_supplier` is
// UNIQUE on (rfq_id, supplier_id) with no exclusion for failed rows, so there is still exactly ONE
// external send per pair, ever, enforced by the database rather than by this reasoning. Relaxing
// the approval identity does not relax that, and the fixture proves it: two approved attempts for
// one pair, and the second release is refused by the claim.
//
// Returns null when a new attempt may be prepared, or a refusal naming the blocking approval.
function intentBlockedBy(priorAttempts, supplierId) {
  const mine = (priorAttempts || []).filter((a) => a.supplier_id === supplierId);
  for (const a of mine) {
    if (a.released_at || a.release_claimed_at) {
      return { reason: 'intent_already_attempted', approval_id: a.id,
        detail: `approval ${a.id} has already been claimed for release`
          + `${a.released_at ? '' : ' (claim without a recorded release)'} — the outside world was `
          + 'reached for this supplier and there is exactly one send per pair' };
    }
    if (a.status === 'pending') {
      return { reason: 'preparation_already_pending', approval_id: a.id,
        detail: `approval ${a.id} is already awaiting a human decision; preparing a second one `
          + 'would ask the same person the same question twice about one supplier' };
    }
    if (a.status === 'approved') {
      return { reason: 'preparation_already_approved', approval_id: a.id,
        detail: `approval ${a.id} is already APPROVED and unreleased — a live authorization. `
          + 'Supersede it with a recorded decision before preparing a replacement' };
    }
  }
  return null;
}

/** The next attempt number for this intent: one more than every attempt already recorded. */
function nextAttempt(priorAttempts, supplierId) {
  return (priorAttempts || []).filter((a) => a.supplier_id === supplierId).length + 1;
}

// ── THE SENDER IS PART OF THE APPROVED COMMUNICATION ────────────────────────
//
//   "The external identity of an email consists of more than body, signatory, To and CC. It also
//    includes From. Therefore the sender must be determined BEFORE approval, displayed at the
//    approval boundary, frozen into action_payload, and executed exactly as approved."
//
// WHAT WENT WRONG. R1 called the mailer with no `from`, so the sender fell through to
// mailer.defaultFrom() — `MAIL_FROM || 'PlayNexa <no-reply@adificetechnologies.com>'`. MAIL_FROM is
// unset in production, so the first Abiozen supplier RFQ would have reached Hetero Drugs from
// another company's domain, over a signature block reading Abiozen LLC / raj@abiozen.com. The
// letter would have contradicted its own envelope.
//
// Nobody approved that, and nobody could have: the sender was not in the payload a human read. It
// was decided at send time by a deployment variable, which is the one thing the frozen-payload
// invariant exists to prevent.
//
// THE SENDER IS THE SIGNATORY. Not an alias, not a role address, not a no-reply — even once the
// domain is authorized and `procurement@abiozen.com` becomes possible. The supplier should see the
// same human identity the signature represents, and a reply should reach that person.
const senderOf = (signatory) => (!signatory || !signatory.email || !signatory.name ? null : {
  user_id: signatory.id || null,
  name: signatory.name,
  email: signatory.email,
  display: `${signatory.name} <${signatory.email}>`,
});

// Verified before the provider is invoked, beside the recipient check. Same shape, same reason: a
// sender that a human would have to reject is not an artefact worth paying to produce.
function verifySenderPolicy({ sender, signatory }) {
  const bad = (reason, detail) => ({ reason, detail });
  if (!sender || !sender.email) {
    return bad('sender_not_recorded',
      'no sender could be derived, so the external identity of this letter is undetermined — and a '
      + 'deployment default must never supply it for a governed external action');
  }
  if (!signatory || !signatory.email) {
    return bad('sender_not_recorded', 'there is no signatory to derive a sender from');
  }
  // sender user = frozen signatory user, and sender email = frozen signatory email.
  if (String(sender.email).toLowerCase() !== String(signatory.email).toLowerCase()) {
    return bad('sender_is_not_the_signatory',
      `the letter would be sent from ${sender.email} but is signed by ${signatory.email}; the `
      + 'supplier must see one human identity, and a reply must reach the person who signed');
  }
  if ((sender.user_id || null) !== (signatory.id || null)) {
    return bad('sender_is_not_the_signatory',
      'the sender and the signatory resolve to different users');
  }
  const d = emailDomain(sender.email);
  if (!d) return bad('sender_outside_company_boundary', `"${sender.email}" has no domain`);
  if (d !== emailDomain(signatory.email)) {
    return bad('sender_outside_company_boundary',
      `the letter would be sent from ${d} but is signed from ${emailDomain(signatory.email)}`);
  }
  return null;
}

// ── THE RECIPIENT SET IS VERIFIED BEFORE THE PROVIDER IS INVOKED ────────────
//
//   "If any unexpected recipient appears: STOP BEFORE PROVIDER INVOCATION."
//
// This is the recipient analogue of identityContainment, with one difference that matters: the
// containment check runs on model OUTPUT and therefore cannot run before the call, while the
// recipient set is deterministic policy and is fully known beforehand. So it is checked FIRST, and
// an unexpected recipient costs nothing — no tokens, no ledger row, no prepared artefact for a
// human to read and reject. The first bad preparation cost $0.0085 and a rejection record.
//
// WHAT "UNEXPECTED" MEANS, mechanically:
//
//   · exactly one `to`, and it is the selected supplier's own address
//   · at most one `cc`, and it holds `super_admin` — the platform-administrator fallback that put
//     a second company's address on an Abiozen letter is refused here even if a caller re-adds it
//   · no `bcc` at all in this workflow; a silent recipient on a first supplier contact is not
//     something to discover later
//   · every internal recipient shares the SIGNATORY'S email domain
//
// THE DOMAIN IS DERIVED, NOT CONFIGURED. Hardcoding "abiozen.com" here would be the same shape of
// defect as the hardcoded signature block: a fact about the organization frozen into code. The
// signatory is the authority the letter represents, resolved live from the active role, so the
// boundary the letter speaks for is the signatory's own domain. A legitimate second domain is then
// a deliberate decision somebody records, not an inference this code makes.
const emailDomain = (e) => String(e || '').toLowerCase().split('@')[1] || null;

function verifyRecipientPolicy({ to, cc = [], bcc = [], signatory, supplier }) {
  const bad = (reason, detail) => ({ reason, detail });

  if (!to) return bad('no_recipient', 'the supplier has no contact_email, so there is nobody to send to');
  if (Array.isArray(to) && to.length !== 1) {
    return bad('multiple_primary_recipients', `expected exactly one To, got ${to.length}`);
  }
  const toAddr = String(Array.isArray(to) ? to[0] : to).toLowerCase();
  if (supplier && supplier.contact_email
      && toAddr !== String(supplier.contact_email).toLowerCase()) {
    return bad('to_is_not_the_supplier',
      `To is ${toAddr} but the selected supplier's address is ${supplier.contact_email}`);
  }

  if (bcc && bcc.length) {
    return bad('bcc_not_permitted',
      `this workflow sends no blind copies; found ${bcc.length}: ${bcc.join(', ')}`);
  }

  if (cc.length > 1) {
    return bad('too_many_copied_recipients',
      `recipient policy permits at most one copied recipient (the company principal); found `
      + `${cc.length}: ${cc.map((c) => c.email).join(', ')}`);
  }

  const expectedDomain = emailDomain(signatory && signatory.email);
  for (const c of cc) {
    if (!c.email) return bad('copied_recipient_without_address', `${c.name || 'a copied recipient'} has no email`);
    if (c.role !== 'super_admin') {
      return bad('copied_recipient_is_not_the_principal',
        `${c.email} holds role "${c.role || '(none)'}" — platform administrative authority is not `
        + 'communication-recipient authority, and only the company principal is copied');
    }
    const d = emailDomain(c.email);
    if (expectedDomain && d !== expectedDomain) {
      return bad('copied_recipient_outside_company_boundary',
        `${c.email} is at ${d}, but this letter is signed from ${expectedDomain} — a recipient at `
        + 'another company\'s domain is outside the communication boundary this letter speaks for');
    }
    if (toAddr === String(c.email).toLowerCase()) {
      return bad('copied_recipient_is_the_supplier', `${c.email} is both the supplier and a copy`);
    }
    if (signatory && String(c.email).toLowerCase() === String(signatory.email).toLowerCase()) {
      return bad('copied_recipient_is_the_signatory',
        `${c.email} signs this letter; copying the signer is a duplicate, not a second recipient`);
    }
  }
  return null;
}

async function renderGovernedRFQ(ctx, { approvedMol, supplier, rfqId, filedCas = null,
  signatory: preResolved = null }, deps = {}) {
  assertContext(ctx);

  // The upstream authority check, restated here rather than assumed: this module must be unusable
  // with raw RFQ-row fields even if a future caller forgets what approved means.
  if (!approvedMol || approvedMol.__approvedByDecision === undefined || approvedMol.__approvedByDecision === null) {
    return { ok: false, refusal: 'identity_not_approved', body: null, subject: null,
      detail: 'renderGovernedRFQ requires identity facts approved by rfq-identity-guard; it must not re-derive identity from the RFQ row' };
  }

  // ── WHO THE COMMUNICATION CLAIMS TO BE FROM IS NOT A CONSTANT ─────────────
  //
  // This signature block was three hardcoded lines inside the prompt: a name, a title and an
  // email address. On 2 Nov 2026 two real supplier RFQs were prepared signed by a Procurement
  // Director who had LEFT THE ORGANIZATION, with his address as the reply-to. Nothing failed,
  // nothing warned, and every future RFQ would have carried his name indefinitely.
  //
  // A person's employment is live data, so it is READ, and read from the same authority the rest
  // of the codebase uses: the active holder of the role in `users`. And it FAILS CLOSED — if no
  // active signatory can be resolved, no communication is rendered at all. Defaulting to a name,
  // any name, is how a departed employee ends up signing a letter to a supplier.
  // Accepted pre-resolved so the caller can verify the recipient set BEFORE any provider call —
  // the ruled order is signatory → recipients → generation. Resolved here when absent, so this
  // function is still usable on its own and cannot be made to render without a signatory.
  // ⚠️ SCOPED TO ctx.companyId. assertContext above guarantees it is present, so there is no
  // branch here in which a signatory is resolved without a company — which is what made the role
  // ladder reachable across companies.
  const signatory = preResolved || await resolveSignatory(ctx.companyId, deps);
  if (!signatory) {
    const why = resolveSignatoryWhy();
    return { ok: false, refusal: 'no_authorized_signatory', body: null, subject: null,
      reason: (why && why.reason) || null,
      detail: (why && why.detail)
        || `no authorized signatory could be resolved for company ${ctx.companyId}, so there is `
           + 'nobody this RFQ can honestly be from — refusing rather than selecting a substitute',
      candidates: (why && why.candidates) || undefined };
  }
  if (!supplier || !supplier.name) {
    return { ok: false, refusal: 'no_supplier', body: null, subject: null };
  }

  const approvedName = approvedMol.molecule_name;
  const approvedCas = approvedMol.cas_number || null;
  const quantity = approvedMol.target_quantity || '25kg';
  const purity = approvedMol.target_purity || '99%';
  const gmpBlock = approvedMol.gmp_required
    ? '- GMP certificate and DMF availability (this is a GMP-grade requirement)\n' : '';

  // The ENVELOPE is built from approved facts. The model never contributes to it.
  const subject = `RFQ — ${approvedName}${approvedCas ? ` (${approvedCas})` : ''} — Abiozen LLC`;

  const prompt = `Write a professional pharmaceutical procurement RFQ email from a US API distributor to a supplier. Return ONLY the email body as plain text with line breaks (no subject line, no markdown, no preamble).

Supplier: ${supplier.name}${supplier.contact_name ? ' (attn: ' + supplier.contact_name + ')' : ''}
Molecule: ${approvedName}${approvedCas ? ' (CAS ' + approvedCas + ')' : ''}

Request, professionally worded, asking the supplier to quote:
- Price per kg for ${quantity}
- Purity specification (target ${purity})
${gmpBlock}- COA format / availability
- Lead time
- Minimum order quantity
- Sample availability (5-10 g for evaluation)

Tone: concise, courteous, industry-standard B2B pharma procurement. Open with a brief line about Abiozen sourcing this molecule for its US customers. Do NOT invent prices, volumes beyond those stated, or commitments.${approvedCas ? '' : ' Do NOT state any CAS number: none has been approved for this request.'} Close with the signature block exactly:

${signatory.name}
${signatory.title}
Abiozen LLC
${signatory.email}`;

  const ai = await governedCall(ctx, {
    capability: 'fast',
    prompt,
    maxTokens: 900,
    agent: AGENT,
    workflow: WORKFLOW,
    purpose: `rfq:${rfqId || 'unknown'}:${supplier.id || supplier.name}`,
  }, deps);

  // An unaccounted or failed AI call produces no sendable artefact. governedCall already withholds
  // text it could not account for; this is the caller honouring that rather than reaching past it.
  if (!ai.ok) {
    const refusal = ai.accounted === false ? 'ai_not_accounted' : 'ai_unavailable';
    // An unaccounted AI call is a governance failure, not a transient hiccup: it means spend
    // happened outside the budget's knowledge. A provider being unavailable is ordinary and does
    // not need a human, so only the accounting failure is queued.
    const exceptionId = refusal === 'ai_not_accounted'
      ? await fileException(ctx, { rfqId, severity: 'high', source: 'office/procurement-rfq',
        reason: `AI cost evidence could not be persisted for RFQ ${rfqId || '(unknown)'}, so the generated text was withheld. Spend may have occurred outside the budget: ${ai.error}`,
      }, deps)
      : null;
    return { ok: false, refusal, body: null, subject, ai, detail: ai.error, exception_id: exceptionId };
  }

  const violation = identityContainment(ai.text, { approvedCas, filedCas });
  if (violation) {
    // THIS MUST REACH A HUMAN. A model attempting to state a chemical identity the identity
    // decision refused is the 21 July failure mode caught one layer earlier — a refusal that
    // vanished into a return value would mean nobody ever learns the model tried.
    const exceptionId = await fileException(ctx, {
      rfqId, severity: 'critical', source: 'office/procurement-rfq',
      reason: `generated RFQ text contradicted the approved chemical identity and was refused: ${violation}`,
    }, deps);
    return { ok: false, refusal: 'ai_contradicted_approved_identity', body: null, subject, ai,
      detail: violation, exception_id: exceptionId };
  }

  return { ok: true, subject, body: ai.text, ai, signatory,
    approved_by_decision: approvedMol.__approvedByDecision };
}

// File a durable exception, adopting the K1 queue rather than inventing a second one. Never throws:
// the refusal must stand even if the queue is unavailable, and a queue failure is reported loudly
// rather than converted into a successful render.
async function fileException(ctx, { rfqId, severity, source, reason }, deps = {}) {
  const id = `ex-rfq-${ctx.runId}-${rfqId || 'unknown'}`;
  try {
    await scope.openException(ctx, {
      id, runId: ctx.runId, source, reason, severity,
      slaHours: severity === 'critical' ? 4 : 24,
    }, deps);
    return id;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error(`[office/procurement-rfq] refusal recorded in the result but NOT queued: ${e.message}`);
    return null;
  }
}

// ── THE GOVERNED PROCUREMENT PATH (ruling §6) ───────────────────────────────
//
//   approved canonical identity facts → governed AI renderer → identity containment →
//   prepared action → blocking approval → release
//
// THE LEGACY GENERATOR IS NOT A FALLBACK. "Governed refusal → exception/review, not → legacy
// generator." So this function has no reference to generateRFQEmail at all: a refusal cannot fall
// back to it even by a future edit, because the symbol is not in scope here.
//
// IT PREPARES AND STOPS. It never sends, never claims a supplier, and returns the prepared
// communication with its approval id. Releasing it is a separate call that requires a recorded
// human decision and passes the fail-closed cost gate.
//
// Identity authority is the SAME object the live send path uses — guardSend from
// rfq-identity-guard — so the governed path cannot drift to a softer notion of "approved".
async function prepareGovernedRFQ(ctx, { rfqId, supplier, attempt: knownAttempt = null }, deps = {}) {
  assertContext(ctx);
  const query = (deps && deps.query) || require('../db').query;
  // Injectable so the governed path is testable without the full molecule registry, but the
  // DEFAULT is the same object the live send path uses — the governed path must not be able to
  // drift to a softer notion of "approved".
  const guard = (deps && deps.guard) || require('../procurement/rfq-identity-guard');

  const rfq = (await query(
    `SELECT id, molecule_name, cas_number, target_quantity, target_purity, gmp_required, status
       FROM rfq_requests WHERE id = $1`, [rfqId]
  )).rows[0];
  if (!rfq) return { ok: false, refusal: 'no_such_rfq', rfqId };

  // The identity decision, persisted. A refusal here is the guard working: the RFQ's identity is
  // contested or unresolvable and no communication may be built from it.
  const decided = await guard.guardSend(query, rfq);
  if (!decided.allow) {
    const exceptionId = await fileException(ctx, {
      rfqId, severity: 'critical', source: 'office/procurement-rfq',
      reason: `RFQ ${rfqId} refused by the identity guard (${decided.reason}) — no supplier `
        + 'communication may be built from contested identity, and the legacy generator is NOT a fallback',
    }, deps);
    return { ok: false, refusal: 'identity_guard_refused', guard_reason: decided.reason,
      decision_id: decided.decisionId, exception_id: exceptionId, rfqId };
  }

  const approvedMol = {
    ...decided.approved,
    target_quantity: rfq.target_quantity,
    target_purity: rfq.target_purity,
    gmp_required: rfq.gmp_required,
  };

  // ── THE RULED ORDER: SIGNATORY → RECIPIENTS → GENERATION ─────────────────
  //
  // Both are resolved and the recipient set is VERIFIED before the provider is reached. The
  // earlier version resolved the copy list after the render — the reasoning was that the model
  // then could not be influenced by it, which is true but is enforced by never passing it to the
  // renderer, not by call order. Resolving after meant an unexpected recipient was only visible
  // once the tokens were spent and a human had an artefact to read; it is now visible for free.
  const signatory = await resolveSignatory(ctx.companyId, deps);
  if (!signatory) {
    const why = resolveSignatoryWhy();
    return { ok: false, refusal: 'no_authorized_signatory', rfqId,
      reason: (why && why.reason) || null,
      detail: (why && why.detail)
        || `no authorized signatory could be resolved for company ${ctx.companyId}, so there is `
           + 'nobody this RFQ can honestly be from — refusing rather than selecting a substitute',
      candidates: (why && why.candidates) || undefined };
  }

  // ── THE SENDER, DERIVED FROM THE SIGNATORY AND VERIFIED ─────────────────
  const sender = senderOf(signatory);
  const senderViolation = verifySenderPolicy({ sender, signatory });
  if (senderViolation) {
    const exceptionId = await fileException(ctx, {
      rfqId, severity: 'critical', source: 'office/procurement-rfq',
      reason: `RFQ ${rfqId} STOPPED BEFORE PROVIDER INVOCATION `
        + `(${senderViolation.reason}): ${senderViolation.detail}. No AI call was made and no `
        + 'approval was prepared. The external identity of a governed communication is part of '
        + 'what a human approves and must never come from deployment configuration.',
    }, deps);
    return { ok: false, refusal: 'sender_policy_violation',
      sender_reason: senderViolation.reason, detail: senderViolation.detail,
      exception_id: exceptionId, rfqId };
  }

  // ── ONE LIVE AUTHORIZATION PER BUSINESS INTENT ──────────────────────────
  //
  // Checked before the provider too, because a preparation that cannot legitimately exist should
  // not cost tokens. A REJECTED prior attempt does not block: that is the fix for suppliers being
  // permanently consumed by defects in this code.
  // runGovernedProcurement has already decided this and keyed its RUN on the answer, so the
  // number is ACCEPTED rather than recomputed — recomputing it here could disagree with the run's
  // own identity under a race, and two layers disagreeing about which attempt this is was the
  // defect one layer up. Still checked and computed when a caller comes in directly, so this
  // function cannot be used to bypass the guard.
  let attempt = knownAttempt;
  if (attempt === null) {
    const prior = await scope.rfqApprovalsForEligibility(rfqId, deps);
    const blocked = intentBlockedBy(prior, supplier.id || null);
    if (blocked) {
      return { ok: false, refusal: blocked.reason, detail: blocked.detail,
        blocking_approval_id: blocked.approval_id, rfqId };
    }
    attempt = nextAttempt(prior, supplier.id || null);
  }

  const copyTo = await resolveCopyContacts(deps, signatory);

  // STOP BEFORE PROVIDER INVOCATION. Not a warning, not a sanitization: no tokens are spent and
  // no approval is prepared, because a recipient set a human would have to reject is not an
  // artefact worth producing. Filed for a human, because an unexpected recipient is a defect in
  // the resolver or in the user records, and both need somebody to look.
  const recipientViolation = verifyRecipientPolicy({
    to: supplier.contact_email, cc: copyTo, bcc: [], signatory, supplier,
  });
  if (recipientViolation) {
    const exceptionId = await fileException(ctx, {
      rfqId, severity: 'critical', source: 'office/procurement-rfq',
      reason: `RFQ ${rfqId} STOPPED BEFORE PROVIDER INVOCATION `
        + `(${recipientViolation.reason}): ${recipientViolation.detail}. No AI call was made and no `
        + 'approval was prepared. Platform administrative authority is not communication-recipient '
        + 'authority — the recipient set must be corrected in the user records or the resolver.',
    }, deps);
    return { ok: false, refusal: 'recipient_policy_violation',
      recipient_reason: recipientViolation.reason, detail: recipientViolation.detail,
      exception_id: exceptionId, rfqId,
      attempted_recipients: { to: supplier.contact_email, cc: copyTo.map((c) => c.email), bcc: [] } };
  }

  const rendered = await renderGovernedRFQ(ctx, {
    approvedMol, supplier, rfqId, filedCas: rfq.cas_number, signatory,
  }, deps);
  if (!rendered.ok) {
    // Already queued by renderGovernedRFQ where it warrants a human. NO LEGACY FALLBACK.
    return { ok: false, refusal: rendered.refusal, detail: rendered.detail,
      exception_id: rendered.exception_id || null, ai: rendered.ai || null, rfqId };
  }

  // Prepared, not sent. The approval carries the EXACT communication, and the payload is immutable
  // from here, so what a human reads is what would go out.
  const approval = require('./approval');
  const prepared = await approval.prepare(ctx, {
    // THE ATTEMPT NUMBER IS PART OF THE ID. Attempt 1 keeps the historical form so the three
    // approvals already recorded keep their ids and stay exactly as they are.
    id: attempt === 1
      ? `ap-rfq-${rfqId}-${supplier.id || supplier.name}`
      : `ap-rfq-${rfqId}-${supplier.id || supplier.name}-a${attempt}`,
    actionKind: 'send_rfq_email',
    actionPayload: {
      rfq_id: rfqId,
      supplier_id: supplier.id || null,
      supplier_name: supplier.name,
      to: supplier.contact_email || null,
      subject: rendered.subject,
      body: rendered.body,
      approved_molecule_name: approvedMol.molecule_name,
      approved_cas: approvedMol.cas_number || null,
      identity_decision_id: decided.decisionId,
      // Frozen into the payload deliberately: the person the supplier would reply to is part of
      // what a human is approving, and it must not be re-derived at release time from a users
      // table that may have changed since.
      signed_by_name: rendered.signatory.name,
      signed_by_title: rendered.signatory.title,
      signed_by_email: rendered.signatory.email,
      // The authoritative identifier, not just the display fields: release revalidates the
      // authority by id first and email second, so a renamed or re-addressed person is still the
      // same person, and two people sharing a name are not confused for one.
      signed_by_user_id: rendered.signatory.id || null,
      signed_by_role: rendered.signatory.role || null,
      // ── THE SENDER IS FROZEN, LIKE THE SIGNATORY AND THE RECIPIENTS ───────
      //
      // R1 sends FROM this value and refuses if it is absent. There is no fallback: the mailer's
      // legacy MAIL_FROM default must never silently supply the external identity of a governed
      // action, which is exactly what it was about to do.
      from: sender.display,
      from_email: sender.email,
      from_name: sender.name,
      from_user_id: sender.user_id,
      sender_provenance: 'derived from the resolved active signatory, so the envelope carries the '
        + 'same human identity as the signature block and a reply reaches the person who signed',
      // The business intent this attempt belongs to, and which attempt it is. Recorded so a
      // superseded attempt is legible as one attempt at a live intent rather than a dead end.
      intent_key: `${rfqId}:${supplier.id || supplier.name}`,
      attempt,
      // ── RECIPIENT PROVENANCE IS CONSEQUENTIAL PROVENANCE ──────────────────
      //
      // The external recipient set is treated like the signatory: frozen, and explicit about WHY
      // each address is there. The AI never expands this — recipient selection is deterministic
      // policy, not model judgment, and the model is not even shown the list.
      cc: copyTo.map((c) => c.email),
      cc_names: copyTo.map((c) => c.name),
      cc_user_ids: copyTo.map((c) => c.id),
      bcc: [],                         // not used by this workflow, recorded so its absence is explicit
      recipients: [
        { kind: 'to', email: supplier.contact_email, name: supplier.name,
          relationship: 'external supplier',
          why: `the supplier selected for RFQ ${rfqId}; address read from the suppliers row, not supplied by a caller` },
        ...copyTo.map((c) => ({ kind: 'cc', email: c.email, name: c.name,
          user_id: c.id, role: c.role, relationship: 'Abiozen principal',
          why: c.why || 'company principal' })),
      ],
    },
    reason: `supervised autonomy: a supplier communication for RFQ ${rfqId} requires human `
      + `approval before release. Identity decision ${decided.decisionId} approved `
      + `"${approvedMol.molecule_name}"${approvedMol.cas_number ? ` (${approvedMol.cas_number})` : ' with no CAS'}.`
      + ` Signed by ${rendered.signatory.name} (${rendered.signatory.title}).`,
    // The OWNER is the resolved signatory, not a hardcoded login. An approval queued to a
    // departed employee is an approval nobody will ever make, and it was `ownerUserId: 'palash'`
    // until a Procurement Director left and two real RFQs were queued to him.
    ownerUserId: rendered.signatory.id || rendered.signatory.email,
  }, deps);

  return {
    ok: true, rfqId,
    approvalId: prepared.approvalId,
    status: prepared.status,
    subject: rendered.subject,
    body: rendered.body,
    supplier,
    signatory: rendered.signatory,
    sender,
    attempt,
    copyTo,
    identity: {
      decision_id: decided.decisionId,
      approved_name: approvedMol.molecule_name,
      approved_cas: approvedMol.cas_number || null,
      filed_cas: rfq.cas_number || null,
    },
    ai: rendered.ai,
  };
}

// ── §12: THE GOVERNED-OFFICE PROCUREMENT ENTRY POINT ────────────────────────
//
// This is the wiring, and it is deliberately a SEPARATE ENTRY POINT rather than a change to the
// existing weekly procurement cron. "Wire renderGovernedRFQ into governed-office procurement only.
// Do not globally replace unrelated procurement execution." The Tuesday cron
// (weekly-tue-9cst-procurement-rfqs) is untouched and still uses the path it always did.
//
// The required chain, and where each link is:
//
//   canonical identity decision  → guardSend, in prepareGovernedRFQ (the SAME authority the live
//                                  send path uses, so the governed path cannot drift to a softer
//                                  notion of "approved")
//   governed AI rendering        → renderGovernedRFQ → office/ai.js governedCall
//   output containment           → identityContainment, which REFUSES rather than sanitising
//   durable cost / provenance    → office_cost_ledger via governedCall; the run carries company
//                                  and objective by K1's composite key
//   prepared action              → office_approvals, payload immutable from insert
//   blocking approval            → status 'pending'; release is a separate recorded decision
//   release                      → NOT HERE. This function prepares and stops.
//
// WHAT IT CANNOT DO. It cannot send: no mailer, no outreach module and no supplier-claim call is
// reachable from this file, which an architectural assertion in the fixture suite checks on the
// require graph rather than trusting this comment. It cannot run against a draft objective —
// beginObjectiveRun resolves the context, which refuses anything but `active`. It cannot run twice
// in a day for one objective: the day-slot intent key makes the second attempt a duplicate, which
// is the wanted behaviour when the deliverable is "exactly one RFQ".
//
// THE SUPPLIER IS NAMED BY THE CALLER AND LOADED FROM THE DATABASE. The AI does not choose it.
// Supplier selection is a commercial decision; letting the renderer pick would put the model in
// authority over who Abiozen contacts, which is the same class of mistake as letting it decide
// chemical identity.
async function runGovernedProcurement({ objectiveId, rfqId, supplierId, trigger = 'manual',
  triggerDetail = null }, deps = {}) {
  if (!objectiveId) throw new Error('runGovernedProcurement requires an objectiveId');
  if (!rfqId) throw new Error('runGovernedProcurement requires an rfqId');
  if (!supplierId) throw new Error('runGovernedProcurement requires a supplierId — the AI does not choose the supplier');

  const query = (deps && deps.query) || require('../db').query;

  // Authoritative supplier facts, read from the row. A caller-supplied email address would be an
  // unverified destination for a real communication.
  const supplier = (await query(
    `SELECT id, name, contact_email, contact_name, country, region FROM suppliers WHERE id = $1`,
    [supplierId]
  )).rows[0];
  if (!supplier) return { ok: false, refusal: 'no_such_supplier', supplierId };
  if (!supplier.contact_email) {
    return { ok: false, refusal: 'supplier_has_no_contact_email', supplierId, supplier_name: supplier.name };
  }

  // ── THE INTENT IS THE (OBJECTIVE, RFQ, SUPPLIER) TRIPLE, NOT THE DAY ──────
  //
  // beginObjectiveRun's default key is `office:<workflow>:<objective>:<date>`, which makes every
  // governed procurement run for one objective the same intent for a whole day. That is wrong
  // here, and the way it is wrong matters: a run REFUSED BY THE IDENTITY GUARD still opened, so it
  // consumed the day's only slot. Picking a cas_disputed RFQ by mistake would then block preparing
  // the correct one until tomorrow — a guard refusal, which is the system working, would lock out
  // the work it was protecting.
  //
  // "Prepare an RFQ for this molecule to this supplier" is the actual unit of intent, and it is
  // the same granularity as the deterministic approval id below. The date stays in the key so a
  // deliberate follow-up to the same supplier on a later day remains possible; preparing the same
  // pair twice in a day is still one intent.
  // ── AND THE ATTEMPT, BECAUSE A DAY SLOT BLOCKED RE-PREPARATION TOO ────────
  //
  // Narrowing to the (objective, RFQ, supplier) triple fixed the first version of this defect but
  // not the second. A rejected preparation still held the day's slot for that triple, so a
  // supplier whose attempt was rejected for a defect in OUR code could not be re-prepared until
  // tomorrow. The approval-level fix alone was not enough: the fixture proved it by refusing
  // `duplicate_intent` where `preparation_already_pending` was expected, and then refusing a
  // legitimate attempt 2 for the same reason.
  //
  // An attempt IS a distinct intent — "prepare this letter again, correctly" is not the same act
  // as the attempt that was rejected. So the attempt number joins the key, and the two layers now
  // agree on what one attempt is instead of disagreeing by a day.
  //
  // THE INTENT GUARD RUNS FIRST, before the run is opened, for two reasons: a preparation that
  // cannot legitimately exist should not open a run at all, and it answers with the SPECIFIC reason
  // (already pending, already approved, already attempted) rather than the generic duplicate_intent
  // that a run-key collision would give.
  const priorAttempts = await scope.rfqApprovalsForEligibility(rfqId, deps);
  const intentBlock = intentBlockedBy(priorAttempts, supplier.id);
  if (intentBlock) {
    return { ok: false, refusal: intentBlock.reason, detail: intentBlock.detail,
      blocking_approval_id: intentBlock.approval_id, rfqId, supplierId };
  }
  const attempt = nextAttempt(priorAttempts, supplier.id);

  const { objectiveIntentKey } = require('../runs');
  const dayKey = objectiveIntentKey(WORKFLOW, objectiveId);
  const intentKey = `${dayKey}:${rfqId}:${supplier.id}:a${attempt}`;

  const { beginObjectiveRun } = require('./run');
  const begun = await beginObjectiveRun({
    objectiveId, trigger, triggerDetail, workflow: WORKFLOW, agent: AGENT,
    maxRuntimeMinutes: 15, intentKey,
  }, deps);

  if (begun.duplicate) {
    return { ok: false, refusal: 'duplicate_intent', intentKey: begun.intentKey,
      detail: `a governed procurement run for attempt ${attempt} at this (RFQ, supplier) already `
        + 'exists today — two concurrent runs of one attempt are not two intents' };
  }

  const L = (deps && deps.ledger)
    || require('../run-ledger').ledger({ query: (deps && deps.query) || undefined });
  await L.startRun(begun.runId);

  let out;
  try {
    out = await prepareGovernedRFQ(begun.context, { rfqId, supplier, attempt }, deps);
  } catch (e) {
    await L.finish(begun.runId, { error: e.message });
    throw e;
  }

  // A governed REFUSAL is the system working, not the run failing — the exception it filed is the
  // deliverable in that case. The terminal state is left to the ledger to DERIVE from the recorded
  // events rather than asserted here, because a caller that names its own terminal state can
  // report success over a run that did nothing (the K2 defect).
  const fin = await L.finish(begun.runId);

  return {
    ...out,
    runId: begun.runId,
    objectiveId,
    companyId: begun.context.companyId,
    workflow: WORKFLOW,
    agent: AGENT,
    runState: fin.state,
    sent: false,     // stated, never inferred: this path has no send capability at all
  };
}

module.exports = { renderGovernedRFQ, prepareGovernedRFQ, runGovernedProcurement,
  verifyRecipientPolicy, verifySenderPolicy, senderOf, intentBlockedBy, nextAttempt,
  resolveSignatory, resolveAuthorizedPrincipal, resolveSignatoryWhy, SIGNATORY_REFUSALS,
  resolveCopyContacts,
  identityContainment, casTokens, fileException,
  AGENT, WORKFLOW };
