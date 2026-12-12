// ── FROM AN ASSESSED OPPORTUNITY TO A RECORDED OUTCOME ──────────────────────
//
//   const B = require('./bid-workflow');
//   B.stage(ctx)                      // where this opportunity is, and what comes next
//   B.canAssemble(ctx)                // open verification tasks block assembly
//   B.canApprove(proposal, actor)     // unmet requirements and fixtures block approval
//   B.canSubmit(proposal)             // only an approved, real-basis proposal
//   B.canRecordOutcome(submission)    // once, with an account
//
// Owner directive 2026-12-02: "proposal assembly, owner approval and submission/award/outcome
// tracking", and separately and permanently: no bid submission.
//
// ── THE ONE SENTENCE THIS MODULE EXISTS TO ENFORCE ──────────────────────────
//
// NOTHING HERE SUBMITS ANYTHING. `canSubmit` answers whether a human may submit and whether the
// record of having done so may be written. There is no function that transmits a package to a
// contracting officer, and the absence is structural rather than an omission — the owner's
// standing instruction has been "no bid submission" on every day of this project, and a system
// that could submit while being told not to is one configuration flag away from doing it.
//
// ── WHY THE GATES ARE HERE *AND* IN POSTGRES ────────────────────────────────
//
// Every rule below is also a CHECK or a trigger. The duplication is deliberate and the direction
// matters: the DATABASE is what makes the rule true, and this module is what gives a person a
// usable sentence instead of a constraint violation. A rule that lives only here is one a second
// writer skips; a rule that lives only in Postgres reaches the screen as
// "violates check constraint opportunity_proposals_no_approval_over_gaps".
//
// ── THE STAGES, AND WHY 'ASSESSED' IS NOT 'READY' ───────────────────────────
//
// discovered → assessed → verifying → assemblable → awaiting_approval → approved → submitted →
// decided. The interesting boundary is `verifying`: an opportunity with an open verification task
// is NOT ready to assemble, however good its score. That is the whole pipeline's thesis — a gap
// is a reason to do work, never a reason to proceed quietly.

'use strict';

// Pure, no I/O — this module stays testable without a database, and commercial-terms.js is the same.
const CT = require('./commercial-terms');
const QE = require('./quotation-evidence');

const PROPOSAL_STATES = Object.freeze(['draft', 'ready_for_approval', 'approved', 'rejected', 'withdrawn']);
const OUTCOMES = Object.freeze(['pending', 'won', 'lost', 'no_award', 'withdrawn']);
const SUBMISSION_METHODS = Object.freeze([
  'sam_gov_portal', 'piee', 'email', 'mail', 'agency_portal', 'other',
]);

const REAL = 'real_registry';
const FIXTURE = 'fixture';

/** A refusal carries a reason a person can act on, and a code a screen can branch on. */
function no(code, because, next) {
  return { ok: false, code, because, next_action: next || null };
}
const yes = (next) => ({ ok: true, next_action: next || null });

/**
 * Where an opportunity stands.
 *
 * Takes plain counts rather than rows so it can be computed from one aggregate query and asserted
 * without a database.
 */
function stage({
  assessed = false,
  openVerificationTasks = 0,
  proposals = [],
  submissions = [],
  review = null,
} = {}) {
  const live = proposals.filter((p) => ['draft', 'ready_for_approval', 'approved'].includes(p.state));
  const approved = live.find((p) => p.state === 'approved');
  const pendingApproval = live.find((p) => p.state === 'ready_for_approval');
  const decided = submissions.find((s) => s.outcome && s.outcome !== 'pending');

  if (decided) {
    return { stage: 'decided', because: `Outcome recorded: ${decided.outcome}.`, next_action: null };
  }
  if (submissions.length) {
    return {
      stage: 'submitted',
      because: `Submitted ${submissions.length} time(s); no outcome recorded yet.`,
      next_action: 'record_outcome',
    };
  }
  if (approved) {
    return {
      stage: 'approved',
      because: 'A proposal is approved. Submission is a human act, recorded here afterwards.',
      next_action: 'record_submission',
    };
  }
  if (pendingApproval) {
    return { stage: 'awaiting_approval', because: 'Assembled and waiting on the owner.', next_action: 'approve' };
  }
  // A RECORDED NO-BID IS A DECISION, NOT A GAP. Without this a dropped notice sat on the board as
  // "Discovered — assess" until it closed, and the next person re-assessed it. It applies only to
  // the version row it was recorded on: an amendment is a new row and comes back for assessment.
  // It does not outrank anything above it — a proposal somebody is actively carrying wins.
  if (review && review.decision === 'no_bid' && !live.length) {
    const on = review.assessed_on || review.decided_at;
    const day = on ? new Date(on).toISOString().slice(0, 10) : '';
    return {
      stage: 'no_bid',
      because: `No-bid recorded${day ? ` ${day}` : ''}`
        + (review.eligibility_restriction ? ` — ${review.eligibility_restriction}` : '')
        + `: ${review.rationale}`,
      next_action: null,
    };
  }
  if (!assessed) {
    return { stage: 'discovered', because: 'Not yet assessed.', next_action: 'assess' };
  }
  if (openVerificationTasks > 0) {
    return {
      stage: 'verifying',
      because: `${openVerificationTasks} verification task(s) still open. A gap is a reason to do `
        + 'work, not a reason to proceed quietly.',
      next_action: 'settle_verification_tasks',
    };
  }
  if (live.some((p) => p.state === 'draft')) {
    return { stage: 'assembling', because: 'A draft proposal exists.', next_action: 'submit_for_approval' };
  }
  return { stage: 'assemblable', because: 'Assessed, with nothing outstanding.', next_action: 'assemble_proposal' };
}

/**
 * Has a response deadline passed at `nowMs`?
 *
 * Extracted verbatim from the proposal route so the boundary can be tested without a calendar.
 * The deadline is OPEN at its own instant and closed one millisecond later. An unknown deadline is
 * not a passed one. A date-only deadline ('2026-12-11') parses as 00:00 UTC on that date — that is
 * the existing behaviour and is pinned by the tests, not endorsed by them.
 */
function deadlinePassed(deadline, nowMs) {
  return !!(deadline && deadline.getTime() < nowMs);
}

/**
 * May a proposal be assembled?
 *
 * An open verification task blocks it. This is the rule that makes the rest of the pipeline mean
 * something: without it, "we raised a task" and "we proceeded anyway" are the same state.
 */
function canAssemble({ assessed = false, openVerificationTasks = 0, deadlinePassed = false } = {}) {
  if (!assessed) return no('NOT_ASSESSED', 'This opportunity has not been assessed yet.', 'assess');
  if (deadlinePassed) {
    return no('CLOSED', 'The response deadline has passed. Assembling a package for a closed '
      + 'solicitation produces work nobody can use.', null);
  }
  if (openVerificationTasks > 0) {
    return no('OPEN_GAPS',
      `${openVerificationTasks} verification task(s) are still open. Settle or mark them `
      + 'not-satisfiable first — a package assembled over an unsettled gap carries that gap.',
      'settle_verification_tasks');
  }
  return yes('assemble_proposal');
}

/**
 * May this proposal be approved, by this person?
 *
 * Three independent bars, each mirroring a database constraint, each reported in its own words so
 * the screen can say which one.
 */
function canApprove(proposal, actor, { approvalId, quotation } = {}) {
  if (!proposal) return no('NO_PROPOSAL', 'There is no proposal to approve.');
  if (proposal.state === 'approved') return no('ALREADY', 'This proposal is already approved.');
  if (!['draft', 'ready_for_approval'].includes(proposal.state)) {
    return no('CLOSED', `This proposal is ${proposal.state} and cannot be approved.`);
  }
  if (!actor) return no('NO_ACTOR', 'Approval requires a named person.');
  if (!approvalId) {
    return no('NO_APPROVAL_RECORD',
      'Approval must name the office_approval it rests on. An approval with no record behind it '
      + 'is a checkbox.');
  }
  // THE FIXTURE BAR. Checked before the gap bar so a demonstration run is told what it actually
  // hit, rather than being told its fixture gaps are the problem.
  if (proposal.evidence_basis === FIXTURE) {
    return no('FIXTURE',
      'This proposal was assembled on FIXTURE evidence and can never be approved. A demonstration '
      + 'may run the whole workflow; it may not produce an authorization.');
  }
  const unmet = proposal.unmet_requirements || [];
  if (unmet.length) {
    return no('UNMET_REQUIREMENTS',
      `${unmet.length} requirement(s) were unmet when this package was assembled: `
      + `${unmet.slice(0, 3).join('; ')}${unmet.length > 3 ? '…' : ''}. Close them and re-assemble — `
      + 'the package a person approves must be the package that was checked.',
      'reassemble');
  }

  // ── THE SUPPLIER-QUOTATION BAR ─────────────────────────────────────────────
  //
  // Owner directive 2026-12-06 item 4: "Distinguish historical award pricing from current supplier
  // quotations." This is where that distinction has money behind it.
  //
  // ONLY FIRES WHEN THE PROPOSAL CLAIMS A QUOTATION. A proposal with no commercial terms yet is
  // unchanged — terms are enforced at SUBMISSION by canSubmit's projected-profitability
  // precondition, and moving that gate earlier would be a regression, not a fix. What changes is
  // that a proposal which NAMES a quotation must have one.
  //
  // THE OMISSION CASE IS A REFUSAL, NOT A PASS. If `supplier_quote_ref` is set and no resolved
  // `quotation` row is handed in, this refuses. A caller cannot skip the bar by not asking —
  // which is the shape every bypass in this project has taken.
  if (proposal.supplier_quote_ref) {
    const verdict = QE.canApproveOn(quotation || null);
    if (!verdict.ok) {
      return no('QUOTATION_NOT_EVIDENCE',
        `This proposal names supplier quotation "${proposal.supplier_quote_ref}" and ${verdict.because}.`,
        'record a verified supplier quotation and reference it by its id');
    }
  }

  return yes('approve');
}

/**
 * May a submission be RECORDED against this proposal?
 *
 * Note the wording throughout. Nothing here sends anything.
 */
function canSubmit(proposal, { submittedBy, method, projected } = {}) {
  if (!proposal) return no('NO_PROPOSAL', 'There is no proposal to record a submission against.');
  if (proposal.evidence_basis === FIXTURE) {
    return no('FIXTURE', 'This is a FIXTURE proposal. A fixture can never reach a submission record.');
  }
  if (proposal.state !== 'approved') {
    return no('NOT_APPROVED',
      `This proposal is ${proposal.state}. A submission records an AUTHORIZED package; recording `
      + 'one against an unapproved proposal would assert an approval that never happened.');
  }
  if (!submittedBy) {
    return no('NO_SUBMITTER',
      'A submission is made by a person. "The system submitted it" is the sentence this design '
      + 'exists to make impossible to write.');
  }
  if (!SUBMISSION_METHODS.includes(method)) {
    return no('BAD_METHOD', `method must be one of: ${SUBMISSION_METHODS.join(', ')}`);
  }
  // ── PROJECTED PROFITABILITY IS A PRECONDITION OF SUBMITTING, NOT A REPORT ──
  //
  // A proposal could previously be assembled, approved and submitted with nobody having computed
  // whether it made money at the price being offered. The reason was structural rather than
  // careless: the only margin function took an AWARD VALUE, which does not exist before an award,
  // so "no margin yet" was the correct and permanent answer right up to the moment of submission.
  //
  // `projected` is the result of landedCost + projectedProfit — a complete landed cost against the
  // price WE propose. Absent, it refuses; at or below cost, it refuses. Neither is a judgement
  // about whether a thin margin is worth bidding: that is the owner's call, and the refusal exists
  // so the call is MADE rather than defaulted into.
  //
  // Deliberately NOT a check on award value: a submission has no award, and asking for one here
  // would be the award/projection confusion this is built to keep apart.
  if (!projected || projected.status !== 'ok') {
    const why = !projected
      ? 'no projected profitability has been computed for this proposal'
      : `projected profitability is ${projected.status}: ${projected.because}`;
    return no('NO_PROJECTED_PROFIT',
      `${why}. A submission commits Abiozen to deliver at the proposed price, so the projected `
      + 'gross profit and margin must exist and be positive before the submission is recorded. '
      + 'Compute it with landedCost() + projectedProfit(); a partial cost does not count, and an '
      + 'award value is not a substitute.');
  }
  // ── AND THE PROJECTION MUST REST ON TERMS SOMEBODY APPROVED ────────────────
  //
  // The check above asks whether a projection EXISTS and is positive. It cannot ask whether anybody
  // AGREED to it, and for a while nothing could: the submission route computed the projection from
  // the REQUEST BODY, because this table held no price. So a proposal approved on one price could
  // be submitted on another — both records truthful, and about different commercial deals.
  //
  // The terms now live on the proposal and their hash is captured at approval. This refuses when
  // the two have parted company, which also covers an approval recorded without the binding at
  // all: an approval that did not capture the terms did not approve them.
  const bound = CT.approvalStillBound(proposal);
  if (!bound.ok) {
    return no('COMMERCIAL_TERMS_NOT_BOUND',
      `${bound.because}. Re-approve the proposal — that captures the commercial terms as they `
      + 'stand — and submit against the new approval.');
  }
  return yes('record_submission');
}

/** An outcome is recorded once, with an account, and an award amount belongs only to a win. */
function canRecordOutcome(submission, { outcome, actor, awardAmountUsd } = {}) {
  if (!submission) return no('NO_SUBMISSION', 'There is no submission to record an outcome against.');
  if (submission.outcome && submission.outcome !== 'pending') {
    return no('ALREADY', `An outcome is already recorded: ${submission.outcome}.`);
  }
  if (!OUTCOMES.includes(outcome) || outcome === 'pending') {
    return no('BAD_OUTCOME', `outcome must be one of: ${OUTCOMES.filter((o) => o !== 'pending').join(', ')}`);
  }
  if (!actor) return no('NO_ACTOR', 'Recording an outcome requires a named person.');
  if (awardAmountUsd != null) {
    if (outcome !== 'won') {
      return no('AWARD_WITHOUT_WIN',
        'An award amount belongs only to a win. A number on a loss is a typo somebody later reads '
        + 'as revenue.');
    }
    if (!(Number(awardAmountUsd) >= 0)) return no('BAD_AMOUNT', 'award amount must be a non-negative number');
  }
  return yes('record_outcome');
}

/**
 * The one-line answer for a board row: what is this, and who moves it next.
 *
 * Deliberately returns the SAME shape as assignment-workflow.attention, so one renderer can draw
 * a mixed board without knowing which kind of row it holds.
 */
function attention(ctx) {
  const s = stage(ctx);
  const severityByStage = {
    decided: 0, submitted: 1, approved: 2, awaiting_approval: 3,
    assembling: 2, assemblable: 2, verifying: 3, discovered: 2,
  };
  return {
    state: s.stage,
    severity: severityByStage[s.stage] ?? 2,
    because: s.because,
    next_action: s.next_action,
    next_actor: s.stage === 'awaiting_approval' ? 'owner' : null,
  };
}

module.exports = {
  PROPOSAL_STATES,
  OUTCOMES,
  SUBMISSION_METHODS,
  REAL,
  FIXTURE,
  stage,
  deadlinePassed,
  canAssemble,
  canApprove,
  canSubmit,
  canRecordOutcome,
  attention,
};
