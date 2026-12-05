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
const { excludeExternalSql } = require('../roles');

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
// ── THE SIGNATORY: THE ACTIVE HOLDER OF THE ROLE, OR NOBODY ─────────────────
//
// Preference order, and each step is deliberate:
//   1. the active procurement_director — whoever actually holds the job today
//   2. the active procurement team lead — procurement work still has an owner if the directorship
//      is vacant
//   3. the active admin/super_admin (the CEO) — a letter from the company's principal is honest
//   4. NOBODY → the render refuses
//
// `is_active = 1` is the whole point: a row left behind for a departed employee is not a
// signatory. It never falls back to a literal name, because that is the defect this replaces.
// ⚠️ "Director", NOT "Chief Executive Officer", for admin/super_admin.
//
// The one-pager's signature was changed from "Chief Executive Officer" to "Director" on 12 Oct 2026
// to match Naren's business card — `scripts/build-one-pager.js` records that change in writing — and
// THIS renderer was never updated with it. So a governed RFQ has been signing him with a title his
// card does not carry, and one that contradicts the one-pager attached to the same email.
//
// Restated by the owner 2026-12-05: "Narenb, Director, ABIOZEN LLC". An outreach signature matches
// the card, not the corporate title.
const SIGNATORY_TITLES = Object.freeze({
  procurement_director: 'Procurement Director',
  procurement_team: 'Procurement',
  admin: 'Director',
  super_admin: 'Director',
});

// Returns null, or { id, name, email, title, role, why, skipped[], fallback }.
//
// `why` and `skipped` exist because of ruling §6: "the human identity must be understandable
// before money is spent on generation." A resolver that returns only a name leaves the operator
// unable to tell a correct selection from a lucky one — and the case that matters is precisely
// when a HIGHER-priority candidate was passed over because they are no longer active.
const PROCUREMENT_ROLES = Object.freeze(['procurement_director', 'procurement_team']);

async function resolveSignatory(deps = {}) {
  const query = (deps && deps.query) || require('../db').query;
  if (deps && deps.signatory) return deps.signatory;   // injectable for fixtures only

  const skipped = [];
  const consider = (rows, role) => {
    for (const r of rows) {
      if (Number(r.is_active) === 1 && r.name && r.email) return r;
      skipped.push({ name: r.name, email: r.email, role,
        reason: Number(r.is_active) === 1 ? 'no name or email on the user row' : 'not active' });
    }
    return null;
  };

  for (const role of PROCUREMENT_ROLES) {
    const rows = (await query(
      `SELECT id, name, email, role, is_active FROM users WHERE role = $1
        ORDER BY is_active DESC, created_at`, [role])).rows;
    const hit = consider(rows, role);
    if (hit) {
      return { id: hit.id, name: hit.name, email: hit.email,
        title: SIGNATORY_TITLES[hit.role] || 'Procurement', role: hit.role,
        why: `active ${hit.role}`, skipped, fallback: false };
    }
  }

  const rows = (await query(
    `SELECT id, name, email, role, is_active FROM users WHERE role IN ('admin','super_admin')
      ORDER BY is_active DESC, CASE WHEN LOWER(email) LIKE 'naren%' THEN 0 ELSE 1 END, created_at`)).rows;
  const ceo = consider(rows, 'admin/super_admin');
  if (ceo) {
    return { id: ceo.id, name: ceo.name, email: ceo.email,
      title: SIGNATORY_TITLES[ceo.role] || 'Director', role: ceo.role,
      why: `no active procurement_director or procurement_team, so the resolution fell back to an `
        + `active ${ceo.role}`,
      skipped, fallback: true };
  }
  return null;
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
// The signatory is excluded, so nobody is both signer and copy.
async function resolveCopyContacts(deps = {}, signatory = null) {
  const query = (deps && deps.query) || require('../db').query;
  if (deps && deps.copyContacts) return deps.copyContacts;   // fixtures only

  // ── PLATFORM ADMINISTRATIVE AUTHORITY ≠ COMMUNICATION-RECIPIENT AUTHORITY ──
  //
  // `super_admin` ONLY, and no fallback to `admin`. Holding an administrative role on the platform
  // is not authority to appear on a supplier letter: the first real preparation copied an
  // `adificetechnologies.com` address onto an Abiozen procurement communication purely because
  // that user is a platform admin. Multiple active administrators are not permission to copy
  // multiple people.
  //
  // If no active super_admin exists there is NO copy contact. That is correct rather than
  // unfortunate — a letter with one contact is valid, and inferring a recipient is the defect.
  // excludeExternalSql() is REDUNDANT against the role filter and included anyway. A partner is
  // never super_admin, so this changes no row today — but the roster sweep in
  // external-roles.test.js flagged this query, and the honest response to "you are reading the
  // whole roster to pick a recipient" is to state the exclusion rather than to add an exemption.
  // An external collaborator on a supplier letter is the SAME defect this gate exists for, one
  // role away.
  const rows = (await query(
    `SELECT id, name, email, role FROM users
      WHERE is_active = 1 AND role = 'super_admin' AND email IS NOT NULL
      ${excludeExternalSql()}
      ORDER BY CASE WHEN LOWER(email) LIKE 'naren%' THEN 0 ELSE 1 END, created_at`)).rows;

  // EXACTLY ONE. The first version took `.slice(0, 2)` — "the principal, and at most one more" —
  // and on the first real preparation that copied a second admin at a DIFFERENT COMPANY'S DOMAIN
  // onto an Abiozen letter to a supplier. The instruction was "both of us handle it": the
  // signatory signs, the principal is copied. Two people, not a distribution list that grows
  // whenever somebody is given an admin role.
  const eligible = rows.filter((r) => !signatory || (r.id !== signatory.id
    && String(r.email).toLowerCase() !== String(signatory.email).toLowerCase()));
  const principal = eligible[0] || null;
  return principal
    ? [{ id: principal.id, name: principal.name, email: principal.email, role: principal.role,
        why: 'the company principal (active super_admin), copied so supplier replies reach both '
          + 'the signatory and the CEO' }]
    : [];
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
  const signatory = preResolved || await resolveSignatory(deps);
  if (!signatory) {
    return { ok: false, refusal: 'no_active_signatory', body: null, subject: null,
      detail: 'no active procurement_director (or admin fallback) exists in users, so there is '
        + 'nobody this RFQ can honestly be from — refusing rather than signing a name' };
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
  const signatory = await resolveSignatory(deps);
  if (!signatory) {
    return { ok: false, refusal: 'no_active_signatory', rfqId,
      detail: 'no active procurement signatory exists in users, so there is nobody this RFQ can '
        + 'honestly be from — refusing rather than signing a name' };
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
  resolveSignatory, resolveCopyContacts,
  identityContainment, casTokens, fileException,
  AGENT, WORKFLOW };
