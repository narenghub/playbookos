// PlayNexa AI Office — R1: THE RELEASE EXECUTOR. The only office module that can send anything.
//
// ── WHAT THIS IS, AND WHY IT IS ONE FILE ────────────────────────────────────
//
// Every other office module is deliberately unable to reach an outbound primitive, and an
// architectural check asserts that on the require graph. That assertion is what made the
// departed-signatory incident harmless: an incorrect letter was generated and could not leave.
//
// R1 necessarily breaks it, so it is NARROWED rather than deleted (ruling §14):
//
//   preparation (procurement-rfq.js, approval.js)  → NO outbound capability reachable
//   this file                                      → the mailer, reachable only via an approval
//
// A single module able to send, entered only through a human-approved action, is a materially
// different thing from a preparation path that could send. And module reachability is
// ARCHITECTURAL EVIDENCE, not the safety mechanism — the durable approval, the arbitrated release
// claim, the unique supplier claim, the kill switch and the budget are.
//
// ── THE API IS AN ACTION ID, NOT AN EMAIL (ruling §15) ──────────────────────
//
//   executeApprovedAction(approvalId)      ← what callers get
//   send({ to, subject, body })            ← what they must never get
//
// R1 loads the frozen payload itself from the authoritative store. There is no parameter for a
// destination, a subject or a body, so another office module cannot use this as a
// governed-looking mailer: the only way to make this send something is to get a human to approve
// it first.
//
// ── THE ORDER, AND WHY EACH STEP IS WHERE IT IS (rulings §5, §6, §10) ───────
//
//   1. kill switch on email.send          a policy stop must not consume the (rfq, supplier) slot,
//                                         so it happens BEFORE any claim is written
//   2. release eligibility + claim        approval valid · signatory still active · cost provable ·
//                                         objective budget · enterprise budget — then the
//                                         ARBITRATED release claim. All internal gates pass before
//                                         any external identity is consumed.
//   3. supplier claim                     UNIQUE (rfq_id, supplier_id), arbitrated by the database.
//                                         DURABLE CLAIM BEFORE EXTERNAL SIDE EFFECT — never the
//                                         reverse.
//   4. ACTION_ATTEMPTED                   throws if it cannot persist, and then NOTHING IS SENT.
//                                         No consequential external effect without prior durable
//                                         attempt evidence.
//   5. mailer                             the frozen payload, unmodified
//   6. confirm / markFailed / markUnknown by what the provider actually said
//   7. ACTION_SUCCEEDED                   only after provider acceptance
//
// ── WHAT IT NEVER DOES ──────────────────────────────────────────────────────
//
// No regeneration of the body. No second model call. No identity re-resolution. No CAS
// substitution. No change of quantity, destination, supplier, subject or signatory. No silent
// sanitisation. No automatic retry, ever — a retry is a decision about possibly contacting a
// supplier twice, and that belongs to a human. And it CANNOT touch the KPI: a send is an action
// fact, not a business outcome (ruling §17).
'use strict';

const scope = require('./scope');
const approvalMod = require('./approval');
const rfqClaim = require('../idempotency/supplier-rfq');
const { assertContext } = require('./context');

// ── THE OUTBOUND DEPENDENCY IS DECLARED AT THE TOP, DELIBERATELY ────────────
//
// Required here rather than lazily inside the function so that this module's ability to send is
// VISIBLE in the require graph. The architectural check asserts that preparation cannot reach the
// mailer and that this file can; a lazy require would make the second half unprovable and leave
// the office's only outbound capability invisible to the check that is supposed to locate it.
//
// Still overridable through `deps.mailer` for fixtures, which is how a test asserts the mailer was
// never called at all.
const defaultMailer = require('../mailer');

// The prospect-outreach release boundary. Required at the top for the same reason the mailer is:
// R1b's dependence on it should be VISIBLE in the require graph rather than hidden in a lazy
// require. It holds no transport of its own — that is the whole point of its design — so this
// creates no second outbound path. Overridable through `deps.releaseProspectOutreach` for
// fixtures, which is how a test asserts the approval claim was never consumed.
const { releaseProspectOutreach } = require('../agents/demand-pipeline/outreach-release');

const WORKFLOW = 'governed-rfq-release';
const AGENT = 'release-executor';
const ACTION_KIND = 'send_rfq_email';

// Stoppable by name, declared statically in autonomy.js alongside the other office scopes.

/**
 * Execute one human-approved action. The ONLY entry point.
 *
 * @param {string} approvalId   the durable approved action
 * @param {object} opts         { releasedBy, expectedMode }
 * Returns a report object; never throws for a refusal, because a caller that treats an exception
 * as the only failure mode would act on an undefined result.
 */
async function executeApprovedAction(approvalId, { releasedBy, requireExplicitRelease = true } = {}, deps = {}) {
  if (!approvalId) return { ok: false, refusal: 'no_approval_id' };
  if (!releasedBy) return { ok: false, refusal: 'no_releasing_actor' };

  const query = (deps && deps.query) || require('../db').query;
  const mailer = (deps && deps.mailer) || defaultMailer;
  const autonomy = (deps && deps.autonomy) || require('../autonomy');

  // ── load the approval and its company, from the authoritative store ──────
  // Through the accessor, which owns every kernel table name. A kernel predicate written here —
  // in the office's only outbound module — is the last predicate anyone should be able to forget.
  const row = await scope.bootstrapApprovalForExecution(approvalId, deps);
  if (!row) return { ok: false, refusal: 'no_such_approval', approvalId };
  if (row.action_kind !== ACTION_KIND) {
    return { ok: false, refusal: 'unsupported_action_kind', detail: row.action_kind,
      note: 'R1 executes supplier RFQ email only. Another action kind needs its own authorized executor.' };
  }

  const ctx = Object.freeze({
    companyId: row.company_id, objectiveId: row.objective_id, runId: row.run_id,
  });
  assertContext(ctx);

  const payload = row.action_payload || {};
  const report = {
    approvalId, objectiveId: row.objective_id, runId: row.run_id,
    actionKind: row.action_kind, releaseMode: row.release_mode,
    approvedBy: row.resolved_by, approvedAt: row.resolved_at,
    destination: payload.to || null, supplier: payload.supplier_name || null,
    signatory: payload.signed_by_name ? {
      name: payload.signed_by_name, title: payload.signed_by_title,
      email: payload.signed_by_email, userId: payload.signed_by_user_id || null,
    } : null,
  };

  if (row.status !== 'approved') {
    return { ...report, ok: false, refusal: 'not_approved', detail: `status is "${row.status}"` };
  }
  if (row.release_claimed_at || row.released_at) {
    return { ...report, ok: false, refusal: 'already_claimed',
      detail: 'an executor has already taken responsibility for this action; a second attempt is '
        + 'not permitted and the first attempt\'s outcome is what needs resolving' };
  }

  // ══ IS THE MANDATE STILL IN FORCE? ═════════════════════════════════════
  //
  // The same gap, in the executor that has been shipping longest: `objective_status` was selected
  // and never read, so a PAUSED objective did not stop a supplier RFQ either. The reasoning is in
  // full on the prospect executor below, including why 'met' and 'missed' refuse too.
  if (row.objective_status !== 'active') {
    return { ...report, ok: false, refusal: 'objective_not_active',
      detail: `objective ${row.objective_id} is "${row.objective_status}", not active. An approval `
        + 'authorizes an action under a mandate; a mandate that is paused, cancelled or closed does '
        + 'not authorize anything. Reactivate the objective, or re-prepare under a live one.',
      objective_status: row.objective_status, claimWritten: false };
  }

  // ── §16: THE POLICY IS DURABLE, NOT THE ABSENCE OF A CALLER ──────────────
  //
  // 'explicit' means a human must separately authorize the release, so an autonomous caller is
  // refused here by STORED POLICY — visible in the objectives row, not inferred from the fact that
  // nothing happens to call this yet.
  if (row.release_mode === 'explicit' && !requireExplicitRelease) {
    return { ...report, ok: false, refusal: 'explicit_release_required',
      detail: `objective ${row.objective_id} has release_mode='explicit': approval authorizes this `
        + 'action but a separate human release is required. Promotion to on_approval is a '
        + 'deliberate policy change.' };
  }
  if (row.release_mode !== 'explicit' && row.release_mode !== 'on_approval') {
    return { ...report, ok: false, refusal: 'unknown_release_mode', detail: row.release_mode };
  }

  // ══ 1. KILL SWITCH, BEFORE ANY CLAIM IS WRITTEN (ruling §5) ═════════════
  //
  // A policy stop must not consume the (rfq_id, supplier_id) opportunity. If this ran after the
  // supplier claim, a stop would permanently burn the ability to contact that supplier about that
  // RFQ — a safety control causing the harm it exists to prevent.
  try {
    const blocked = await autonomy.checkStopped(
      { capability: 'email.send', workflow: WORKFLOW, agent: AGENT, company: row.company_id },
      { consequential: true });
    if (blocked) {
      const reason = `STOPPED_BY_POLICY: ${blocked.scope_type}`
        + `${blocked.scope_key ? `:${blocked.scope_key}` : ''} — ${blocked.reason}`;
      try { autonomy.recordRefusal({ stop: blocked, what: 'office/execute', detail: { approvalId } }); } catch (_) {}
      return { ...report, ok: false, refusal: 'stopped_by_policy', detail: reason, claimWritten: false };
    }
  } catch (e) {
    // An unreadable kill state is not permission to act on the outside world. This is the inverse
    // of llm.js, deliberately: thinking continues under an unreadable switch, acting does not.
    return { ...report, ok: false, refusal: 'killswitch_unreadable', detail: e.message, claimWritten: false };
  }

  // ── the external idempotency invariant must actually be enforced ─────────
  //
  // Claim-before-act is worthless without the UNIQUE index: the INSERT simply succeeds twice. No
  // invariant, no consequential action — the same rule the kill switch applies to an unreadable
  // kill state.
  if (!(await rfqClaim.isEnforced(query))) {
    return { ...report, ok: false, refusal: 'idempotency_not_enforced',
      detail: `UNIQUE (rfq_id, supplier_id) is absent, so a duplicate supplier email could not be `
        + 'refused by the database. Refusing to send.', claimWritten: false };
  }

  // ══ 2. RELEASE ELIGIBILITY + THE ARBITRATED CLAIM (rulings §4, §6) ══════
  //
  // approval.release performs, in order: signatory still active → cost provable → objective budget
  // → enterprise budget → arbitrated release claim. Every internal gate passes before any external
  // identity is consumed.
  const released = await approvalMod.release(ctx, {
    approvalId, releasedBy, consequential: true,
    objectiveId: row.objective_id,
    objectiveBudgetUsd: row.budget_usd === null ? null : Number(row.budget_usd),
  }, deps);

  if (!released.released) {
    return { ...report, ok: false, refusal: released.reason, detail: released.detail || null,
      exception_id: released.exception_id || null,
      needs_repreparation: released.needs_repreparation === true,
      claimWritten: false };
  }
  report.releaseClaimedBy = releasedBy;

  // The payload the human approved, taken from the release claim's own RETURNING — not re-read,
  // not re-rendered.
  const approved = released.actionPayload || payload;
  const to = approved.to;
  const subject = approved.subject;
  const body = approved.body;
  if (!to || !subject || !body) {
    return { ...report, ok: false, refusal: 'frozen_payload_incomplete',
      detail: 'the approved payload lacks a destination, subject or body; nothing is reconstructed',
      claimWritten: false };
  }

  // ══ 2b. THE FROZEN SENDER — BEFORE THE CLAIM, DELIBERATELY ══════════════
  //
  //   "Do not derive it from MAIL_FROM at release. Do not use RESEND_FROM as an alternative
  //    fallback. Do not let deployment configuration silently determine the external identity of
  //    an approved communication."
  //
  // THIS BLOCK EXISTS BECAUSE THIS FUNCTION CALLED THE MAILER WITH NO `from`. The sender then fell
  // through to mailer.defaultFrom() — `MAIL_FROM || 'PlayNexa <no-reply@adificetechnologies.com>'`
  // — and MAIL_FROM is unset in production. The first governed supplier RFQ would have reached
  // Hetero Drugs from another company's domain over a signature reading Abiozen LLC. No human
  // approved that sender, and no human could have: it was not in the payload they read.
  //
  // ── WHY IT IS CHECKED BEFORE THE CLAIM AND NOT AFTER ──────────────────────
  //
  // rfqClaim.claim writes a durable row, and markFailed LEAVES THAT ROW with status 'failed' while
  // the unique index on (rfq_id, supplier_id) has no exclusion for it. So a refusal after the claim
  // CONSUMES THE SUPPLIER PERMANENTLY — which is how a copy-list defect cost Aurobindo and a
  // departed signatory cost MSN. A sender defect is knowable from the payload alone, with no
  // external call and nothing durable written, so it is knowable before anything is spent.
  const frozenSender = approved.from || null;
  const frozenSenderEmail = approved.from_email || null;
  if (!frozenSender || !frozenSenderEmail) {
    // Fail closed. The two approvals prepared before the sender became part of the payload reach
    // exactly this branch, which is correct: they are not eligible for release under the corrected
    // invariant, and their payloads must NOT be edited to rescue them.
    const exceptionId = await fileSendException(ctx, {
      id: `ex-send-nosender-${approvalId}`, runId: row.run_id, severity: 'critical',
      reason: `release of ${approvalId} blocked: its frozen payload records NO sender, so the `
        + 'external identity of this letter would be supplied by deployment configuration rather '
        + 'than by the human who approved it. The payload is NOT rewritten — this action predates '
        + 'sender recording and needs re-preparation.',
    }, deps);
    return { ...report, ok: false, refusal: 'sender_not_recorded',
      detail: 'the approved payload records no sender; re-preparation is required',
      needs_repreparation: true, exception_id: exceptionId, claimWritten: false };
  }

  // The sender must still be the person this letter is signed by. approvalMod.release has already
  // revalidated that THAT PERSON IS STILL ACTIVE; this is the different question of whether the
  // envelope and the signature still agree.
  const sameAsSignatory = approved.signed_by_email
    && String(frozenSenderEmail).toLowerCase() === String(approved.signed_by_email).toLowerCase();
  if (!sameAsSignatory) {
    return { ...report, ok: false, refusal: 'sender_is_not_the_signatory',
      detail: `the frozen sender ${frozenSenderEmail} is not the frozen signatory `
        + `${approved.signed_by_email || '(none recorded)'}; the supplier must see one human `
        + 'identity and a reply must reach the person who signed',
      claimWritten: false };
  }

  const senderDomain = String(frozenSenderEmail).toLowerCase().split('@')[1] || null;
  const signatoryDomain = String(approved.signed_by_email).toLowerCase().split('@')[1] || null;
  if (!senderDomain || senderDomain !== signatoryDomain) {
    return { ...report, ok: false, refusal: 'sender_outside_company_boundary',
      detail: `the frozen sender is at ${senderDomain || '(no domain)'} but the letter is signed `
        + `from ${signatoryDomain || '(no domain)'}`,
      claimWritten: false };
  }
  report.from = frozenSender;

  // ══ 3. THE SUPPLIER CLAIM — DURABLE, BEFORE ANY EXTERNAL EFFECT ═════════
  const claimId = await rfqClaim.claim(query, {
    rfqId: approved.rfq_id,
    supplierId: approved.supplier_id,
    email: to,
    subject,
    approvalId,
    runId: row.run_id,
  });
  if (!claimId) {
    // The database refused a duplicate. This supplier/RFQ pair already has an external-attempt
    // identity, so whatever happened to that attempt is what needs resolving — NOT a second send,
    // and never by deleting the previous claim to make room.
    return { ...report, ok: false, refusal: 'already_claimed_externally',
      detail: `(${approved.rfq_id}, ${approved.supplier_id}) already holds an external-attempt `
        + 'identity. Resolve that attempt; do not send again.', claimWritten: false, sent: false };
  }
  report.claimId = claimId;

  // ══ 4. ACTION_ATTEMPTED — AND IF IT CANNOT PERSIST, DO NOT SEND ════════
  //
  // actionAttempted THROWS when it cannot be written, and the platform rule is that the caller
  // must not then perform the action. An external effect with no durable attempt evidence is
  // indistinguishable from one that never happened.
  const ledger = (deps && deps.ledger)
    || require('../run-ledger').ledger({ query: (deps && deps.query) || undefined });
  try {
    await ledger.actionAttempted(row.run_id, {
      actionKind: ACTION_KIND,
      subjectType: 'supplier_rfq',
      subjectRef: `${approved.rfq_id}:${approved.supplier_id}`,
      detail: { approval_id: approvalId, claim_id: claimId, to, released_by: releasedBy },
    });
    report.actionAttempted = true;
  } catch (e) {
    await rfqClaim.markUnknown(query, claimId,
      `ACTION_ATTEMPTED could not be persisted (${e.message}); no send was made`).catch(() => {});
    return { ...report, ok: false, refusal: 'attempt_evidence_not_persisted', detail: e.message,
      claimWritten: true, sent: false,
      note: 'the claim is kept as an unresolved external-attempt identity and will be reconciled' };
  }

  // ══ 5. THE SEND — THE FROZEN PAYLOAD, UNMODIFIED ═══════════════════════
  // The CC comes from the FROZEN payload, exactly like the destination and the body. It is not
  // re-resolved here: who the supplier's reply reaches is part of what the human approved, and
  // re-resolving it at release would answer "who holds the role now" rather than "who was this
  // letter approved to copy".
  const ccList = Array.isArray(approved.cc) ? approved.cc.filter(Boolean) : [];
  const mailResult = await mailer.sendEmailDetailed({
    // THE APPROVED SENDER, PASSED EXPLICITLY. mailer.defaultFrom() is unreachable from this path:
    // frozenSender is non-null by the gate above, so `from` is never undefined here and the
    // legacy MAIL_FROM default can never supply the identity of a governed external action.
    from: frozenSender,
    to,
    subject,
    html: String(body).split('\n').map((l) => escapeHtml(l)).join('<br>\n'),
    replyTo: approved.signed_by_email || undefined,
    ...(ccList.length ? { cc: ccList } : {}),
    capability: 'email.send',
    // DECLARED TO THE TRANSPORT, NOT ONLY TO THE PREFLIGHT ABOVE. The checkStopped call at the top
    // of this function passes workflow/agent; this send did not, so email-gate saw `workflow: null`
    // and a `workflow:governed-rfq-release` stop was honoured in one place only — the preflight
    // inside this very function. Any future caller of the mailer on this path, or a stop written
    // between the preflight and the send, would have transmitted. The prospect path next door has
    // declared both since it was written (outreach-release.js builds them into `message`); this is
    // the same two layers, and it is what makes a workflow-scoped HOLD hold at the boundary.
    workflow: WORKFLOW,
    agent: AGENT,
  });
  report.cc = ccList;
  report.provider = mailResult.provider || 'resend';
  report.providerPhase = mailResult.phase || (mailResult.ok ? 'provider_accepted' : 'unknown');
  report.providerMessageId = mailResult.id || null;

  // ══ 6. RECORD WHAT THE PROVIDER ACTUALLY SAID (rulings §8, §9, §11) ════
  if (mailResult.ok) {
    await rfqClaim.confirm(query, claimId, {
      subject, body, provider: report.provider, providerMessageId: mailResult.id || null,
    });
    await ledger.actionSucceeded(row.run_id, {
      actionKind: ACTION_KIND,
      subjectType: 'supplier_rfq',
      subjectRef: `${approved.rfq_id}:${approved.supplier_id}`,
      detail: { approval_id: approvalId, claim_id: claimId,
        provider: report.provider, provider_message_id: mailResult.id || null },
    });
    return { ...report, ok: true, sent: true, claimWritten: true, providerAccepted: true,
      // Stated so nobody reads a send as a business result. The KPI is R2's, and it stays 0.
      kpiTouched: false,
      note: 'the provider ACCEPTED the message. That is not delivery, not a read, and not a quotation.' };
  }

  // A definite pre-acceptance failure: the provider responded and rejected it, or the request was
  // never made. Acceptance IS ruled out, so the claim can honestly be marked failed.
  const definite = mailResult.phase === 'provider_rejected'
    || mailResult.phase === 'refused_before_request'
    || mailResult.phase === 'stopped_by_policy';

  if (definite) {
    await rfqClaim.markFailed(query, claimId, mailResult.error || mailResult.phase);
    await ledger.actionFailed(row.run_id, {
      actionKind: ACTION_KIND, subjectType: 'supplier_rfq',
      subjectRef: `${approved.rfq_id}:${approved.supplier_id}`,
      error: mailResult.error || mailResult.phase,
    }).catch(() => {});
    const exId = await fileSendException(ctx, {
      approvalId, claimId, runId: row.run_id,
      reason: `supplier RFQ send DEFINITIVELY FAILED before provider acceptance `
        + `(${mailResult.phase}): ${mailResult.error}. The claim is kept so the (rfq, supplier) `
        + 'identity is not silently reopened. NO AUTOMATIC RETRY — retrying is a decision about '
        + 'possibly contacting this supplier twice.',
      severity: 'critical',
    }, deps);
    return { ...report, ok: false, refusal: 'send_failed_definitively', detail: mailResult.error,
      claimWritten: true, sent: false, providerAccepted: false, exception_id: exId, kpiTouched: false };
  }

  // ── THE KNOWN UNKNOWN (ruling §8 window B, §11) ─────────────────────────
  //
  // The transport failed in a way where provider acceptance cannot be ruled out. The claim STAYS
  // unresolved — not 'failed', which would assert nothing was sent, and not 'sent', which would
  // assert the opposite. The reconciler will report it as unresolved until a human resolves it.
  await rfqClaim.markUnknown(query, claimId, mailResult.error);
  const exId = await fileSendException(ctx, {
    approvalId, claimId, runId: row.run_id,
    reason: `supplier RFQ send outcome is UNKNOWN (${mailResult.phase}): ${mailResult.error}. The `
      + 'request may have reached the provider and been accepted before this failed, so it is '
      + 'neither a failure nor a success. NO AUTOMATIC RETRY. A human must establish what the '
      + 'supplier actually received.',
    severity: 'critical',
  }, deps);
  return { ...report, ok: false, refusal: 'send_outcome_unknown', detail: mailResult.error,
    claimWritten: true, sent: null, providerAccepted: null, knownUnknown: true,
    exception_id: exId, kpiTouched: false };
}

// ── R1b: THE PROSPECT-OUTREACH EXECUTOR ─────────────────────────────────────
//
// Directive §24: "Complete the governed production invocation path for prospect outreach... Use
// the existing authorization, campaign, approval, recipient verification and transport
// infrastructure. Maintain the external communication HOLD until operational acceptance and
// authenticated founder activation."
//
// executeApprovedAction above refuses action_kind 'send_prospect_outreach_email' by name and says
// "another action kind needs its own authorized executor". This is that executor, and it lives in
// THIS FILE rather than a new module for one reason: this is the only office module permitted to
// hold a transport, and scripts/check-commercial-manager-isolation.js asserts that. A second
// mailer-holding module would have required that check's forbidden list to grow, and every such
// growth widens the surface from which the autonomous employee could one day reach a provider.
//
// ── WHAT THIS ADDS, AND WHAT IT DELIBERATELY DOES NOT ───────────────────────
//
// releaseProspectOutreach already performs all eight gates — kill switch, payload shape, recipient
// verification against our own record, eligibility probe, the arbitrated single-use approval
// claim, authoritative eligibility, and the atomic campaign slot claim — and returns the bytes.
// None of that is re-expressed here. This function contributes exactly three things that cannot
// live there:
//
//   1. THE HOLD, as stored policy. See below; this is the point of the whole function.
//   2. ACTION_ATTEMPTED before the transport, and no send if it cannot be written.
//   3. The transport call, and an honest classification of what the provider said.
//
// ── THE HOLD WAS NOT STORED POLICY ON THIS PATH, AND NOW IT IS ──────────────
//
// `objectives.release_mode` is where the supplier path keeps its hold: executeApprovedAction
// refuses with 'explicit_release_required' when the objective says 'explicit' (§16 — "the policy
// is durable, not the absence of a caller"). releaseProspectOutreach never reads release_mode, and
// neither does office/approval.release. So until this function existed, the only thing preventing
// an approved prospect email from leaving was that nothing called the release — which is precisely
// the arrangement §16 rejects, because it evaporates the moment anyone writes the caller.
//
// The check is HERE, before releaseProspectOutreach, because that call consumes the approval claim
// and the campaign slot. A hold that fired after them would burn a human decision and a touch
// slot to enforce a policy stop — a control causing the harm it exists to prevent, which is the
// same reason the kill switch is step 1 there.
//
// Promotion of an objective to release_mode='on_approval' is the authenticated founder activation
// the directive requires. It is a deliberate policy change, made through the application, not a
// parameter a caller can pass: `requireExplicitRelease` defaults to true and a caller passing
// false is refused by the stored policy, exactly as in the supplier path.
//
// ── THE SLOT IS SPENT BEFORE THE SEND, AND THAT IS THE SAFE DIRECTION ───────
//
// campaign.recordSend's own header: "the slot is deliberately claimed BEFORE the transport, so a
// crash between them is a spent slot rather than an unrecorded send." office_campaign_sends has no
// result column and no reconciler, so a failure after the claim cannot be marked — it is reported
// as an exception naming the campaignSendId, and the slot stays spent. That is stated plainly here
// rather than dressed up: the conservative outcome of a mid-flight failure is one fewer permitted
// touch, never a second message to a prospect.
//
// NO AUTOMATIC RETRY, ever. A retry is a decision about possibly emailing a prospect twice.
const PROSPECT_ACTION_KIND = 'send_prospect_outreach_email';
const PROSPECT_WORKFLOW = 'demand-pipeline';
const PROSPECT_AGENT = 'prospect-outreach-executor';

/**
 * Execute one human-approved prospect-outreach email. The only entry point for that action kind.
 *
 * @param {string} approvalId
 * @param {object} opts  { releasedBy, requireExplicitRelease = true, now }
 * Returns a report; never throws for a refusal, because a caller that treats an exception as the
 * only failure mode would act on an undefined result.
 */
async function executeApprovedProspectOutreach(approvalId, {
  releasedBy, requireExplicitRelease = true, now = new Date(),
} = {}, deps = {}) {
  if (!approvalId) return { ok: false, refusal: 'no_approval_id' };
  if (!releasedBy) return { ok: false, refusal: 'no_releasing_actor' };

  const query = (deps && deps.query) || require('../db').query;
  const mailer = (deps && deps.mailer) || defaultMailer;
  const release = (deps && deps.releaseProspectOutreach) || releaseProspectOutreach;

  // Through the accessor, which owns every kernel table name — including the join to objectives
  // that carries release_mode. A kernel predicate written here, in the office's only outbound
  // module, is the last predicate anyone should be able to forget.
  const row = await scope.bootstrapApprovalForExecution(approvalId, deps);
  if (!row) return { ok: false, refusal: 'no_such_approval', approvalId };
  if (row.action_kind !== PROSPECT_ACTION_KIND) {
    return { ok: false, refusal: 'unsupported_action_kind', detail: row.action_kind,
      note: `R1b executes ${PROSPECT_ACTION_KIND} only. Supplier RFQ goes through `
        + 'executeApprovedAction; another action kind needs its own authorized executor.' };
  }

  const ctx = Object.freeze({
    companyId: row.company_id, objectiveId: row.objective_id, runId: row.run_id,
  });
  assertContext(ctx);

  const payload = row.action_payload || {};
  const report = {
    approvalId, objectiveId: row.objective_id, runId: row.run_id,
    actionKind: row.action_kind, releaseMode: row.release_mode,
    approvedBy: row.resolved_by, approvedAt: row.resolved_at,
    destination: payload.to || null,
    campaignId: payload.campaign_id || null,
    researchContactId: payload.research_contact_id || null,
    signatory: payload.signed_by_name ? {
      name: payload.signed_by_name, title: payload.signed_by_title,
      email: payload.signed_by_email, userId: payload.signed_by_user_id || null,
    } : null,
  };

  if (row.status !== 'approved') {
    return { ...report, ok: false, refusal: 'not_approved', detail: `status is "${row.status}"` };
  }
  if (row.release_claimed_at || row.released_at) {
    return { ...report, ok: false, refusal: 'already_claimed',
      detail: 'an executor has already taken responsibility for this action; a second attempt is '
        + 'not permitted and the first attempt\'s outcome is what needs resolving' };
  }

  // ══ IS THE MANDATE STILL IN FORCE? ═════════════════════════════════════
  //
  // THIS GAP WAS FOUND BY TRACING THE AUTHORITY HIERARCHY, NOT BY A FAILING TEST.
  // `bootstrapApprovalForExecution` has always selected `o.status AS objective_status`, and until
  // now NOTHING READ IT — not this executor, not approval.release, not the prospect release
  // boundary. Only scripts/office-release-approved.js even displayed it, as a field for a human to
  // glance at.
  //
  // So release PERMISSION was checked (release_mode) and execution ELIGIBILITY was not. An
  // objective that a founder had PAUSED — the first control anyone reaches for — still released
  // approved external email, as did one that was cancelled, met or missed. Pausing the objective
  // looked like stopping the work and stopped nothing.
  //
  // It also put the mandate surface at odds with this executor: GET /api/office/mandate computes
  // the hold from ACTIVE objectives only, so a promoted-but-completed objective made the surface
  // report HELD while a release would have gone through. A surface and an executor disagreeing
  // about what is permitted is worse than either being wrong alone.
  //
  // Checked here, before anything is consumed, for the same reason the hold is: the release
  // consumes a single-use approval claim and a campaign touch slot.
  //
  // REFUSING ON 'met' AND 'missed' IS A POLICY CHOICE AND IT IS THE CONSERVATIVE ONE. An approval
  // prepared under an objective that has since closed is a decision taken under a mandate that no
  // longer runs; reactivating the objective is a deliberate act, and inventing an exception for
  // "closed but recently" would be the kind of almost-authorized path this file exists to refuse.
  if (row.objective_status !== 'active') {
    return { ...report, ok: false, refusal: 'objective_not_active',
      detail: `objective ${row.objective_id} is "${row.objective_status}", not active. An approval `
        + 'authorizes an action under a mandate; a mandate that is paused, cancelled or closed does '
        + 'not authorize anything. Reactivate the objective, or re-prepare under a live one.',
      objective_status: row.objective_status };
  }

  // ══ THE HOLD — STORED POLICY, BEFORE ANYTHING IS CONSUMED ════════════════
  if (row.release_mode === 'explicit' && !requireExplicitRelease) {
    return { ...report, ok: false, refusal: 'explicit_release_required',
      detail: `objective ${row.objective_id} has release_mode='explicit': approval authorizes this `
        + 'outreach but a separate human release is required. Promotion to on_approval is a '
        + 'deliberate policy change made through the application.',
      slotClaimed: false, sent: false };
  }
  if (row.release_mode !== 'explicit' && row.release_mode !== 'on_approval') {
    return { ...report, ok: false, refusal: 'unknown_release_mode', detail: row.release_mode,
      slotClaimed: false, sent: false };
  }

  // ══ THE EIGHT GATES, AND THE BYTES ═══════════════════════════════════════
  //
  // Not reimplemented. releaseProspectOutreach is the order in which the kill switch, the payload
  // shape, recipient verification, eligibility, the approval claim and the campaign slot are
  // consulted, and that order is the safety property.
  let rel;
  try {
    rel = await release(ctx, { approvalId, releasedBy, now }, deps);
  } catch (e) {
    // The release itself is documented never to throw for a refusal, so an exception here is a
    // defect or an outage rather than a decision. Nothing is sent, and whether anything durable
    // was written is unknown — which is reported as unknown rather than guessed at.
    return { ...report, ok: false, refusal: 'release_threw', detail: e && e.message,
      slotClaimed: null, sent: false,
      note: 'the release raised instead of refusing; whether a claim or slot was written is '
        + 'unknown and must be established before any further attempt for this approval' };
  }
  if (!rel.released) {
    return { ...report, ok: false, refusal: rel.reason, detail: rel.detail || null,
      // `spent` is the release's own word for "the approval claim was consumed before this
      // refusal", and it is passed through rather than flattened: a refusal that spent the
      // decision needs re-preparation, and one that did not does not.
      spent: rel.spent === true,
      slotReason: rel.slot_reason || null,
      slotClaimed: false, sent: false };
  }
  report.releaseClaimedBy = releasedBy;
  report.campaignSendId = rel.campaignSendId || null;
  report.touchNo = rel.touchNo ?? null;
  report.from = rel.message.from;
  report.slotClaimed = true;

  // ══ ACTION_ATTEMPTED — AND IF IT CANNOT PERSIST, DO NOT SEND ═════════════
  //
  // actionAttempted THROWS when it cannot be written, and the platform rule is that the caller
  // must not then perform the action: an external effect with no durable attempt evidence is
  // indistinguishable from one that never happened.
  const ledger = (deps && deps.ledger)
    || require('../run-ledger').ledger({ query: (deps && deps.query) || undefined });
  const subjectRef = `${rel.context.campaign_id}:${rel.context.research_contact_id}`;
  try {
    await ledger.actionAttempted(row.run_id, {
      actionKind: PROSPECT_ACTION_KIND,
      subjectType: 'prospect_outreach',
      subjectRef,
      detail: { approval_id: approvalId, campaign_send_id: rel.campaignSendId,
        to: rel.message.to, touch_no: rel.touchNo, released_by: releasedBy },
    });
    report.actionAttempted = true;
  } catch (e) {
    const exId = await fileSendException(ctx, {
      id: `ex-prospect-send-${approvalId}`, runId: row.run_id, severity: 'critical',
      reason: `prospect outreach ${approvalId}: ACTION_ATTEMPTED could not be persisted `
        + `(${e.message}), so NOTHING WAS SENT. Campaign send ${rel.campaignSendId} is already `
        + 'claimed and office_campaign_sends records no outcome, so the slot stays spent — one '
        + 'fewer permitted touch, which is the safe direction. NO AUTOMATIC RETRY.',
    }, deps);
    return { ...report, ok: false, refusal: 'attempt_evidence_not_persisted', detail: e.message,
      sent: false, exception_id: exId,
      note: 'the campaign slot is spent and carries no outcome; a human decides whether this '
        + 'prospect is contacted at all' };
  }

  // ══ THE SEND — THE RELEASED BYTES, VERBATIM ══════════════════════════════
  //
  // expectedDigest and approvalId go with them, so email-gate's verifyReleasedApproval refuses
  // bytes the approval does not authorise inside the transport itself — the mailer does not take
  // this function's word for it. Nothing is re-rendered, re-resolved or sanitised here.
  const mailResult = await mailer.sendEmailDetailed({
    ...rel.message,
    approvalId,
    expectedDigest: rel.expectedDigest,
  });
  report.provider = mailResult.provider || 'resend';
  report.providerPhase = mailResult.phase || (mailResult.ok ? 'provider_accepted' : 'unknown');
  report.providerMessageId = mailResult.id || null;

  if (mailResult.ok) {
    await ledger.actionSucceeded(row.run_id, {
      actionKind: PROSPECT_ACTION_KIND,
      subjectType: 'prospect_outreach',
      subjectRef,
      detail: { approval_id: approvalId, campaign_send_id: rel.campaignSendId,
        provider: report.provider, provider_message_id: mailResult.id || null },
    });
    return { ...report, ok: true, sent: true, providerAccepted: true,
      // A send is an action fact, not a business outcome. The KPI is not touched by anyone here.
      kpiTouched: false,
      note: 'the provider ACCEPTED the message. That is not delivery, not a read, and not a reply.' };
  }

  // A definite pre-acceptance failure: the provider responded and rejected it, the request was
  // never made, or a policy stop caught it inside the transport. Acceptance IS ruled out.
  const definite = mailResult.phase === 'provider_rejected'
    || mailResult.phase === 'refused_before_request'
    || mailResult.phase === 'stopped_by_policy';

  if (definite) {
    await ledger.actionFailed(row.run_id, {
      actionKind: PROSPECT_ACTION_KIND, subjectType: 'prospect_outreach', subjectRef,
      error: mailResult.error || mailResult.phase,
    }).catch(() => {});
    const exId = await fileSendException(ctx, {
      id: `ex-prospect-send-${approvalId}`, runId: row.run_id, severity: 'critical',
      reason: `prospect outreach ${approvalId} DEFINITIVELY FAILED before provider acceptance `
        + `(${mailResult.phase}): ${mailResult.error}. Campaign send ${rel.campaignSendId} stays `
        + 'spent; the slot carries no outcome column. NO AUTOMATIC RETRY — retrying is a decision '
        + 'about possibly emailing this prospect twice.',
    }, deps);
    return { ...report, ok: false, refusal: 'send_failed_definitively', detail: mailResult.error,
      sent: false, providerAccepted: false, exception_id: exId, kpiTouched: false };
  }

  // ── THE KNOWN UNKNOWN ────────────────────────────────────────────────────
  //
  // The transport failed in a way where provider acceptance cannot be ruled out. Reported as
  // neither sent nor failed, because asserting either would be a guess about what a prospect
  // received.
  const exId = await fileSendException(ctx, {
    id: `ex-prospect-send-${approvalId}`, runId: row.run_id, severity: 'critical',
    reason: `prospect outreach ${approvalId} outcome is UNKNOWN (${mailResult.phase}): `
      + `${mailResult.error}. The request may have reached the provider and been accepted before `
      + `this failed, so it is neither a failure nor a success. Campaign send ${rel.campaignSendId} `
      + 'stays spent. NO AUTOMATIC RETRY. A human must establish what the prospect received.',
  }, deps);
  return { ...report, ok: false, refusal: 'send_outcome_unknown', detail: mailResult.error,
    sent: null, providerAccepted: null, knownUnknown: true,
    exception_id: exId, kpiTouched: false };
}

// ── SUPPLIER-DIRECTED EMAIL (supplier_email) ────────────────────────────────
//
// Founder directive 2026-12-14 (final release scope): staging acceptance found that a supplier
// letter could be prepared (POST /office/mandate/supplier-letters) and approved, and then had NO
// executor — the release route answered `unsupported_action_kind`, so no manufacturer RFQ or
// laboratory request could leave PlayNexa at all. This is that executor, and only that.
//
// It adds no authority. Everything consequential is already owned elsewhere and is called, not
// re-expressed:
//   - releaseSupplierEmail() takes the single-use claim, enforces the staleness limit and
//     re-hashes the frozen payload against its recorded transport digest;
//   - the mailer re-hashes the bytes it is about to send against that same digest;
//   - email-gate verifies the approval is approved, released and bound to those bytes.
//
// It runs under the governed-release scopes (workflow:governed-rfq-release, the company), checked
// BEFORE the claim, so a stop refuses without spending the approval — the same order the supplier
// RFQ executor uses, for the same reason.
const SUPPLIER_EMAIL_KIND = 'supplier_email';

async function executeApprovedSupplierEmail(approvalId, {
  releasedBy, requireExplicitRelease = true, now = new Date(),
} = {}, deps = {}) {
  if (!approvalId) return { ok: false, refusal: 'no_approval_id' };
  if (!releasedBy) return { ok: false, refusal: 'no_releasing_actor' };
  const mailer = (deps && deps.mailer) || defaultMailer;
  const autonomy = (deps && deps.autonomy) || require('../autonomy');
  const release = (deps && deps.releaseSupplierEmail)
    || require('../agents/supplier-email-approval').releaseSupplierEmail;

  const row = await scope.bootstrapApprovalForExecution(approvalId, deps);
  if (!row) return { ok: false, refusal: 'no_such_approval', approvalId };
  if (row.action_kind !== SUPPLIER_EMAIL_KIND) {
    return { ok: false, refusal: 'unsupported_action_kind', detail: row.action_kind,
      note: `this executor performs ${SUPPLIER_EMAIL_KIND} only` };
  }
  const ctx = Object.freeze({
    companyId: row.company_id, objectiveId: row.objective_id, runId: row.run_id,
  });
  assertContext(ctx);
  const payload = row.action_payload || {};
  const report = {
    approvalId, objectiveId: row.objective_id, runId: row.run_id,
    actionKind: row.action_kind, releaseMode: row.release_mode,
    approvedBy: row.resolved_by, approvedAt: row.resolved_at,
    destination: payload.to || null,
    supplier: payload.supplier_company || null,
  };
  if (row.status !== 'approved') {
    return { ...report, ok: false, refusal: 'not_approved', detail: `status is "${row.status}"` };
  }
  if (row.release_claimed_at || row.released_at) {
    return { ...report, ok: false, refusal: 'already_claimed',
      detail: 'one decision authorises one release; the first attempt\'s outcome is what needs resolving' };
  }
  if (row.objective_status !== 'active') {
    return { ...report, ok: false, refusal: 'objective_not_active',
      detail: `objective ${row.objective_id} is "${row.objective_status}", not active`,
      objective_status: row.objective_status };
  }
  if (row.release_mode === 'explicit' && !requireExplicitRelease) {
    return { ...report, ok: false, refusal: 'explicit_release_required', sent: false };
  }
  if (row.release_mode !== 'explicit' && row.release_mode !== 'on_approval') {
    return { ...report, ok: false, refusal: 'unknown_release_mode', detail: row.release_mode, sent: false };
  }

  // Policy stops BEFORE the claim, so a stop does not spend the decision.
  try {
    const blocked = await autonomy.checkStopped(
      { capability: 'email.send', workflow: WORKFLOW, agent: AGENT, company: row.company_id },
      { consequential: true });
    if (blocked) {
      const reason = `STOPPED_BY_POLICY: ${blocked.scope_type}`
        + `${blocked.scope_key ? `:${blocked.scope_key}` : ''} — ${blocked.reason}`;
      try { autonomy.recordRefusal({ stop: blocked, what: 'office/execute supplier_email', detail: { approvalId } }); } catch (_) {}
      return { ...report, ok: false, refusal: 'stopped_by_policy', detail: reason, claimWritten: false, sent: false };
    }
  } catch (e) {
    return { ...report, ok: false, refusal: 'killswitch_unreadable', detail: e.message, claimWritten: false, sent: false };
  }

  let rel;
  try {
    rel = await release(ctx, { approvalId, releasedBy, now }, deps);
  } catch (e) {
    return { ...report, ok: false, refusal: 'release_threw', detail: e && e.message, sent: false,
      note: 'whether the claim was written is unknown and must be established before any further attempt' };
  }
  if (!rel.released) {
    return { ...report, ok: false, refusal: rel.reason, detail: rel.detail || null, sent: false };
  }
  report.releaseClaimedBy = releasedBy;

  const ledger = (deps && deps.ledger)
    || require('../run-ledger').ledger({ query: (deps && deps.query) || undefined });
  const subjectRef = `${rel.supplierId || rel.supplierCompany || 'supplier'}:${approvalId}`;
  try {
    await ledger.actionAttempted(row.run_id, {
      actionKind: SUPPLIER_EMAIL_KIND, subjectType: 'supplier_email', subjectRef,
      detail: { approval_id: approvalId, to: rel.message.to, released_by: releasedBy },
    });
  } catch (e) {
    const exId = await fileSendException(ctx, {
      id: `ex-supplier-send-${approvalId}`, runId: row.run_id, severity: 'critical',
      reason: `supplier email ${approvalId}: ACTION_ATTEMPTED could not be persisted (${e.message}), `
        + 'so NOTHING WAS SENT. The approval is claimed and stays spent. NO AUTOMATIC RETRY.',
    }, deps);
    return { ...report, ok: false, refusal: 'attempt_evidence_not_persisted', detail: e.message,
      sent: false, exception_id: exId };
  }

  const mailResult = await mailer.sendEmailDetailed({
    ...rel.message,
    capability: 'email.send', workflow: WORKFLOW, agent: AGENT,
    approvalId,
    expectedDigest: rel.expectedDigest,
  });
  report.provider = mailResult.provider || 'resend';
  report.providerPhase = mailResult.phase || (mailResult.ok ? 'provider_accepted' : 'unknown');
  report.providerMessageId = mailResult.id || null;
  if (mailResult.ok) {
    await ledger.actionSucceeded(row.run_id, {
      actionKind: SUPPLIER_EMAIL_KIND, subjectType: 'supplier_email', subjectRef,
      detail: { approval_id: approvalId, provider: report.provider, provider_message_id: mailResult.id || null },
    });
    return { ...report, ok: true, sent: true, providerAccepted: true,
      note: 'the provider ACCEPTED the message. That is not delivery, not a read, and not a quotation.' };
  }
  const definite = mailResult.phase === 'provider_rejected'
    || mailResult.phase === 'refused_before_request'
    || mailResult.phase === 'stopped_by_policy';
  if (definite) {
    await ledger.actionFailed(row.run_id, {
      actionKind: SUPPLIER_EMAIL_KIND, subjectType: 'supplier_email', subjectRef,
      error: mailResult.error || mailResult.phase,
    }).catch(() => {});
    const exId = await fileSendException(ctx, {
      id: `ex-supplier-send-${approvalId}`, runId: row.run_id, severity: 'critical',
      reason: `supplier email ${approvalId} DEFINITIVELY FAILED before provider acceptance `
        + `(${mailResult.phase}): ${mailResult.error}. The approval stays spent. NO AUTOMATIC RETRY.`,
    }, deps);
    return { ...report, ok: false, refusal: 'send_failed_definitively', detail: mailResult.error,
      sent: false, exception_id: exId };
  }
  const exId = await fileSendException(ctx, {
    id: `ex-supplier-send-${approvalId}`, runId: row.run_id, severity: 'critical',
    reason: `supplier email ${approvalId} outcome is UNKNOWN (${mailResult.phase}): ${mailResult.error}. `
      + 'It may have been accepted. NO AUTOMATIC RETRY. A human must establish what the supplier received.',
  }, deps);
  return { ...report, ok: false, refusal: 'send_outcome_unknown', detail: mailResult.error,
    sent: null, providerAccepted: null, knownUnknown: true, exception_id: exId };
}

// Deterministic id, so a repeated attempt for the same claim does not multiply incidents (§13).
// ── THE BUYER-EMAIL EXECUTOR (founder directive 2026-12-16) ────────────────────
//
// buyer_email approvals — replies to enquiries prepared through prepareReviewedReply / sendAndLog —
// could be prepared and approved but had no executor: POST /approvals/:id/release answered
// unsupported_action_kind, so an approved reply to a real buyer could never leave. This is the same
// executor as the supplier one, reusing the existing pieces only:
//
//   releaseBuyerEmail (agents/buyer-email-approval)  atomic claim, TTL, payload digest re-check
//   mailer.sendEmailDetailed                          every STOP again + approval-bound ledger claim
//   recordDeliveredBuyerEmail (agents/inquiry-agent)  thread + counters, on provider acceptance only
//
// It checks the stops under the SAME scopes the buyer-email transport uses
// (workflow legacy-inquiry-buyer-email, agent inquiry-agent), and does so BEFORE the claim: release
// spends the approval, so a release attempted while stopped must refuse without spending it.
//
// QUOTATIONS (a payload carrying commercial terms) are recomputed from live data with the same
// arithmetic generateQuote used, refused here if that cannot be done (expired, pricing gone), and
// then handed to the existing releaseQuote, which compares every approved term with the live ones
// before its claim, sends, and is the one place the inquiry becomes quote_sent.
const BUYER_EMAIL_KIND = 'buyer_email';
const BUYER_EMAIL_WORKFLOW = 'legacy-inquiry-buyer-email';
const BUYER_EMAIL_AGENT = 'inquiry-agent';

function carriesCommercialTerms(payload) {
  const c = (payload && payload.commercial) || {};
  return ['quote_ref', 'total', 'unit_price'].some((k) => c[k] !== undefined && c[k] !== null && c[k] !== '');
}

async function executeApprovedBuyerEmail(approvalId, {
  releasedBy, requireExplicitRelease = true, now = new Date(),
} = {}, deps = {}) {
  if (!approvalId) return { ok: false, refusal: 'no_approval_id' };
  if (!releasedBy) return { ok: false, refusal: 'no_releasing_actor' };
  const mailer = (deps && deps.mailer) || defaultMailer;
  const autonomy = (deps && deps.autonomy) || require('../autonomy');
  const release = (deps && deps.releaseBuyerEmail)
    || require('../agents/buyer-email-approval').releaseBuyerEmail;

  const row = await scope.bootstrapApprovalForExecution(approvalId, deps);
  if (!row) return { ok: false, refusal: 'no_such_approval', approvalId };
  if (row.action_kind !== BUYER_EMAIL_KIND) {
    return { ok: false, refusal: 'unsupported_action_kind', detail: row.action_kind,
      note: `this executor performs ${BUYER_EMAIL_KIND} only` };
  }
  const ctx = Object.freeze({
    companyId: row.company_id, objectiveId: row.objective_id, runId: row.run_id,
  });
  assertContext(ctx);
  const payload = row.action_payload || {};
  const report = {
    approvalId, objectiveId: row.objective_id, runId: row.run_id,
    actionKind: row.action_kind, releaseMode: row.release_mode,
    approvedBy: row.resolved_by, approvedAt: row.resolved_at,
    destination: payload.to || null, inquiryId: payload.inquiry_id || null,
  };
  if (row.status !== 'approved') {
    return { ...report, ok: false, refusal: 'not_approved', detail: `status is "${row.status}"`, sent: false };
  }
  if (row.release_claimed_at || row.released_at) {
    return { ...report, ok: false, refusal: 'already_claimed', sent: false,
      detail: 'one decision authorises one release; the first attempt\'s outcome is what needs resolving' };
  }
  const isQuotation = carriesCommercialTerms(payload);
  report.quotation = isQuotation;
  if (row.objective_status !== 'active') {
    return { ...report, ok: false, refusal: 'objective_not_active', sent: false,
      detail: `objective ${row.objective_id} is "${row.objective_status}", not active`,
      objective_status: row.objective_status };
  }
  if (row.release_mode === 'explicit' && !requireExplicitRelease) {
    return { ...report, ok: false, refusal: 'explicit_release_required', sent: false };
  }
  if (row.release_mode !== 'explicit' && row.release_mode !== 'on_approval') {
    return { ...report, ok: false, refusal: 'unknown_release_mode', detail: row.release_mode, sent: false };
  }

  try {
    const blocked = await autonomy.checkStopped(
      { capability: 'email.send', workflow: BUYER_EMAIL_WORKFLOW, agent: BUYER_EMAIL_AGENT, company: row.company_id },
      { consequential: true });
    if (blocked) {
      const reason = `STOPPED_BY_POLICY: ${blocked.scope_type}`
        + `${blocked.scope_key ? `:${blocked.scope_key}` : ''} — ${blocked.reason}`;
      try { autonomy.recordRefusal({ stop: blocked, what: 'office/execute buyer_email', detail: { approvalId } }); } catch (_) {}
      return { ...report, ok: false, refusal: 'stopped_by_policy', detail: reason, claimWritten: false, sent: false };
    }
  } catch (e) {
    return { ...report, ok: false, refusal: 'killswitch_unreadable', detail: e.message, claimWritten: false, sent: false };
  }

  // ── WHO IS HANDLING THIS CONVERSATION RIGHT NOW? ─────────────────────────
  //
  // Read last, immediately before the claim: an employee who took over or stopped the conversation a
  // second ago must win over a letter approved an hour ago. A stopped conversation refuses every
  // letter; one a person is handling refuses only letters a standing policy approved.
  const CONVERSATION = (deps && deps.conversation) || require('./conversation-control');
  const ask = () => CONVERSATION.sendDecision({ inquiryId: payload.inquiry_id || null, resolvedBy: row.resolved_by,
    preparedAt: payload.frozen_at || null }, deps);
  let say = await ask();
  if (!say.ok) {
    return { ...report, ok: false, refusal: say.reason, detail: say.detail || null, claimWritten: false, sent: false };
  }
  // ── NOBODY TOLD, NOTHING SENT ────────────────────────────────────────────
  //
  // Only for letters a standing policy approved; a person's own release is that person knowing. Before the
  // claim, so a failed alert spends nothing and the same letter can be tried again. The state is read once
  // more afterwards, because an employee may have taken over while the alert was on its way.
  if (say.automatic) {
    const told = await CONVERSATION.alertBeforeSending({ inquiryId: payload.inquiry_id, approvalId, to: payload.to,
      subject: payload.subject, body: payload.body_text, actor: row.resolved_by }, deps);
    if (!told.ok) return { ...report, ok: false, refusal: told.reason, detail: told.detail || null, claimWritten: false, sent: false };
    report.staffTold = told.told;
    say = await ask();
    if (!say.ok) return { ...report, ok: false, refusal: say.reason, detail: say.detail || null, claimWritten: false, sent: false };
  }

  // A QUOTATION IS RE-CHECKED AGAINST LIVE DATA BEFORE THE CLAIM. Price row, quantity, CAS
  // identity, product type, lead time and validity are recomputed exactly as generateQuote computes
  // them; releaseBuyerEmail compares every field with the approved terms and refuses on any
  // difference — before claiming, so a moved price does not spend the decision.
  const agent = (deps && deps.inquiryAgent) || null;
  let currentCommercial = null;
  if (isQuotation) {
    let cur;
    try {
      const IA = agent || require('../agents/inquiry-agent');
      cur = await IA.currentQuoteCommercial(payload.commercial, payload.inquiry_id, { now });
    } catch (e) {
      return { ...report, ok: false, refusal: 'quotation_recheck_failed', detail: e && e.message,
        claimWritten: false, sent: false };
    }
    if (!cur || !cur.ok) {
      return { ...report, ok: false, refusal: (cur && cur.reason) || 'quotation_recheck_failed',
        detail: (cur && cur.detail) || null, claimWritten: false, sent: false };
    }
    currentCommercial = cur.commercial;
  }

  // A QUOTATION IS SENT BY THE EXISTING releaseQuote, the one place `quote_sent` is written,
  // after a delivered send and never before. The executor has already refused everything that
  // must be refused before a claim (status, claim, stops, live re-check); releaseQuote claims,
  // compares the live terms with the approved ones, sends and advances the inquiry.
  if (isQuotation) {
    let q;
    try {
      const IA = agent || require('../agents/inquiry-agent');
      q = await IA.releaseQuote({ approvalId, releasedBy, currentCommercial, ctx }, deps);
    } catch (e) {
      return { ...report, ok: false, refusal: 'release_threw', detail: e && e.message, sent: null,
        knownUnknown: true,
        note: 'whether the quotation was claimed or sent is unknown and must be established before any further attempt' };
    }
    report.providerMessageId = q.providerMessageId || null;
    if (q.ok === true && q.delivered === true) {
      return { ...report, ok: true, sent: true, providerAccepted: true, inquiryStatus: q.status || 'quote_sent',
        note: 'the provider ACCEPTED the quotation. That is not delivery and not acceptance by the buyer.' };
    }
    if (!q.released) {
      return { ...report, ok: false, refusal: q.reason || 'release_refused', detail: q.detail || null,
        ...(q.changed ? { changed: q.changed } : {}), sent: false };
    }
    report.providerPhase = q.phase || null;
    if (q.phase === 'transport_unknown') {
      const exId = await fileSendException(ctx, {
        id: `ex-buyer-send-${approvalId}`, runId: row.run_id, severity: 'critical',
        reason: `quotation ${approvalId} outcome is UNKNOWN: ${q.error}. It may have been accepted. `
          + 'NO AUTOMATIC RETRY. A human must establish what the buyer received.',
      }, deps);
      return { ...report, ok: false, refusal: 'send_outcome_unknown', detail: q.error,
        sent: null, providerAccepted: null, knownUnknown: true, exception_id: exId };
    }
    const exId = await fileSendException(ctx, {
      id: `ex-buyer-send-${approvalId}`, runId: row.run_id, severity: 'critical',
      reason: `quotation ${approvalId} DEFINITIVELY FAILED (${q.phase}): ${q.error}. The approval stays `
        + 'spent. NO AUTOMATIC RETRY.',
    }, deps);
    return { ...report, ok: false, refusal: 'send_failed_definitively', detail: q.error,
      sent: false, exception_id: exId };
  }

  let rel;
  try {
    rel = await release(ctx, { approvalId, releasedBy, now }, deps);
  } catch (e) {
    return { ...report, ok: false, refusal: 'release_threw', detail: e && e.message, sent: false,
      note: 'whether the claim was written is unknown and must be established before any further attempt' };
  }
  if (!rel.released) {
    return { ...report, ok: false, refusal: rel.reason, detail: rel.detail || null,
      ...(rel.changed ? { changed: rel.changed } : {}), sent: false };
  }
  report.releaseClaimedBy = releasedBy;

  const ledger = (deps && deps.ledger)
    || require('../run-ledger').ledger({ query: (deps && deps.query) || undefined });
  const subjectRef = `${rel.inquiryId || 'inquiry'}:${approvalId}`;
  try {
    await ledger.actionAttempted(row.run_id, {
      actionKind: BUYER_EMAIL_KIND, subjectType: 'buyer_email', subjectRef,
      detail: { approval_id: approvalId, to: rel.message.to, released_by: releasedBy },
    });
  } catch (e) {
    const exId = await fileSendException(ctx, {
      id: `ex-buyer-send-${approvalId}`, runId: row.run_id, severity: 'critical',
      reason: `buyer email ${approvalId}: ACTION_ATTEMPTED could not be persisted (${e.message}), `
        + 'so NOTHING WAS SENT. The approval is claimed and stays spent. NO AUTOMATIC RETRY.',
    }, deps);
    return { ...report, ok: false, refusal: 'attempt_evidence_not_persisted', detail: e.message,
      sent: false, exception_id: exId };
  }

  const m = rel.message;
  const mailResult = await mailer.sendEmailDetailed({
    to: m.to, subject: m.subject, html: m.html, from: m.from,
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.cc ? { cc: m.cc } : {}),
    capability: 'email.send', workflow: BUYER_EMAIL_WORKFLOW, agent: BUYER_EMAIL_AGENT,
    approvalId,
    expectedDigest: rel.expectedDigest,
  });
  report.provider = mailResult.provider || 'resend';
  report.providerPhase = mailResult.phase || (mailResult.ok ? 'provider_accepted' : 'unknown');
  report.providerMessageId = mailResult.id || null;
  if (mailResult.ok) {
    await ledger.actionSucceeded(row.run_id, {
      actionKind: BUYER_EMAIL_KIND, subjectType: 'buyer_email', subjectRef,
      detail: { approval_id: approvalId, provider: report.provider, provider_message_id: mailResult.id || null },
    });
    try {
      const record = (deps && deps.recordDeliveredBuyerEmail)
        || require('../agents/inquiry-agent').recordDeliveredBuyerEmail;
      await record(rel.inquiryId, { subject: m.subject, body: m.body, html: m.html, templateId: payload.template && payload.template.id });
    } catch (e) {
      // The provider accepted it; failing to write the thread must not turn a send into a "failure"
      // that someone would retry. It is reported so the thread can be corrected by hand.
      report.threadNotRecorded = e.message;
    }
    return { ...report, ok: true, sent: true, providerAccepted: true,
      note: 'the provider ACCEPTED the message. That is not delivery and not a read.' };
  }
  const definite = mailResult.phase === 'provider_rejected'
    || mailResult.phase === 'refused_before_request'
    || mailResult.phase === 'stopped_by_policy'
    || mailResult.phase === 'digest_mismatch';
  if (definite) {
    await ledger.actionFailed(row.run_id, {
      actionKind: BUYER_EMAIL_KIND, subjectType: 'buyer_email', subjectRef,
      error: mailResult.error || mailResult.phase,
    }).catch(() => {});
    const exId = await fileSendException(ctx, {
      id: `ex-buyer-send-${approvalId}`, runId: row.run_id, severity: 'critical',
      reason: `buyer email ${approvalId} DEFINITIVELY FAILED before provider acceptance `
        + `(${mailResult.phase}): ${mailResult.error}. The approval stays spent. NO AUTOMATIC RETRY.`,
    }, deps);
    return { ...report, ok: false, refusal: 'send_failed_definitively', detail: mailResult.error,
      sent: false, exception_id: exId };
  }
  const exId = await fileSendException(ctx, {
    id: `ex-buyer-send-${approvalId}`, runId: row.run_id, severity: 'critical',
    reason: `buyer email ${approvalId} outcome is UNKNOWN (${mailResult.phase}): ${mailResult.error}. `
      + 'It may have been accepted. NO AUTOMATIC RETRY. A human must establish what the buyer received.',
  }, deps);
  return { ...report, ok: false, refusal: 'send_outcome_unknown', detail: mailResult.error,
    sent: null, providerAccepted: null, knownUnknown: true, exception_id: exId };
}

async function fileSendException(ctx, { id: explicitId, approvalId, claimId, runId, reason, severity }, deps = {}) {
  // `ex-send-${claimId}` is the deterministic id for a failure AFTER a claim exists. A refusal
  // BEFORE the claim has no claimId, so it must supply its own id — the first version ignored the
  // caller's and would have filed `ex-send-undefined`, collapsing every pre-claim exception onto
  // one row.
  const id = explicitId || `ex-send-${claimId}`;
  try {
    await scope.openException(ctx, { id, runId, source: 'office/execute', reason, severity,
      slaHours: 4 }, deps);
    return id;
  } catch (e) {
    if (e && e.code === '23505') return id;   // already filed for this claim — the same incident
    console.error(`[office/execute] could not file exception for ${claimId}: ${e.message}`);
    return null;
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ── EVERY LETTER THAT LEAVES IS RECORDED AND ANNOUNCED, WHICHEVER EXECUTOR SENT IT ──
//
// Founder, 23 Dec 2026. Wrapped here because these four are the only functions that transmit an
// approved letter. A refusal before the claim sent nothing and is not a communication.
const recorded = (perform) => async (approvalId, opts = {}, deps = {}) => {
  const r = await perform(approvalId, opts, deps);
  const kind = r && (r.sent === true ? 'sent' : r.sent === null ? 'send_unknown'
    : r.refusal === 'send_failed_definitively' ? 'send_failed' : null);
  if (!kind) return r;
  try {
    const C = (deps && deps.conversation) || require('./conversation-control');
    const row = await scope.bootstrapApprovalForExecution(approvalId, deps);
    const p = (row && row.action_payload) || {};
    await C.record({ inquiryId: p.inquiry_id || null, direction: 'out', kind, counterparty: p.to || r.destination || null,
      subject: p.subject || null, excerpt: kind === 'sent' ? (p.body_text || p.body || null) : r.detail, approvalId,
      automatic: C.byPolicy(row && row.resolved_by), actor: (opts && opts.releasedBy) || 'unknown',
      sourceRef: `${kind}:${approvalId}`, alreadyTold: kind === 'sent' ? r.staffTold || null : null }, deps);
  } catch (e) { console.error(`[communication] ${approvalId} (${kind}) was NOT recorded: ${e.message}`); }
  return r;
};

module.exports = {
  executeApprovedAction: recorded(executeApprovedAction), WORKFLOW, AGENT, ACTION_KIND,
  executeApprovedProspectOutreach: recorded(executeApprovedProspectOutreach), PROSPECT_WORKFLOW, PROSPECT_AGENT, PROSPECT_ACTION_KIND,
  executeApprovedSupplierEmail: recorded(executeApprovedSupplierEmail), SUPPLIER_EMAIL_KIND,
  executeApprovedBuyerEmail: recorded(executeApprovedBuyerEmail), BUYER_EMAIL_KIND,
};
