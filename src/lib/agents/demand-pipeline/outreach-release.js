// ── THE APPROVAL BOUNDARY FOR GOVERNED PROSPECT OUTREACH ─────────────────────
//
//   rel = await releaseProspectOutreach(ctx, { approvalId, releasedBy })
//   if (rel.released) → send rel.message VERBATIM with rel.expectedDigest
//
// Founder directive §1: "Proceed immediately with the narrowly scoped
// send_prospect_outreach_email executor. Reuse the existing campaign, approval, recipient
// verification, email gate and transport infrastructure. Do not introduce another mailer or
// authorization system."
//
// ── IT HOLDS NO MAILER, AND THAT IS THE WHOLE DESIGN ────────────────────────
//
// This is the shape supplier-email-approval.js established: the release module decides and returns
// the message plus the digest; the CALLER transmits through src/lib/mailer.js. So
// src/lib/office/execute.js remains the only office module from which a transport is reachable,
// and scripts/check-commercial-manager-isolation.js's statement about it stays true.
//
// A second module holding the mailer would have forced that check's forbidden list to grow, and
// every such growth is a widening of the surface from which the autonomous employee could one day
// reach a provider. Returning the bytes instead costs nothing and keeps the invariant exact.
//
// ── WHAT IS NOT RE-EXPRESSED HERE ───────────────────────────────────────────
//
// The single-use release claim, the immutability trigger and the frozen-signatory revalidation all
// live in office/approval.release(). The suppression, frequency, volume and touch limits live in
// office/campaign.js. The kill switch lives in autonomy.js and again in the mailer. The
// approval-to-bytes binding lives in email-gate.js. None of it is reimplemented; this file is the
// ORDER in which they are consulted, and the order is the safety property.
//
// ── THE ORDER, AND WHY EACH STEP IS WHERE IT IS ─────────────────────────────
//
//   1. kill switch                 a policy stop must not consume the approval or the campaign
//                                  slot, so it happens before anything durable is written
//   2. payload shape               knowable from the stored payload alone, nothing consumed
//   3. recipient verification      against research_contacts — our record, not the payload's copy
//   4. eligibility PROBE           consumes nothing; avoids spending a human decision on an
//                                  address we may not mail. NOT the control — see step 6
//   5. approval.release            signatory still active · cost · budget · the arbitrated
//                                  single-use claim · the authoritative payload
//   6. eligibility, AUTHORITATIVE  re-evaluated after the claim. campaign.js's own header gives
//                                  the reason: "a list built on Monday and sent on Thursday mails
//                                  everyone who unsubscribed on Tuesday"
//   7. recordSend                  ONE atomic statement: touch/day/total caps, suppression and the
//                                  campaign content digest, all re-checked inside the INSERT.
//                                  This is the duplicate prevention, and it is the database's
//                                  decision rather than a read followed by a write
//   8. return the bytes            the caller sends them verbatim with expectedDigest
'use strict';

const approvalMod = require('../../office/approval');
const campaign = require('../../office/campaign');
const scope = require('../../office/scope');
const recipients = require('../../office/recipient-verification');
const autonomy = require('../../autonomy');
const LEDGER = require('../../outbound/ledger');
const { ACTION_KIND } = require('./campaign-bridge');

const AGENT = 'abiozen-demand-pipeline';
const WORKFLOW = 'demand-pipeline';

// ── THE SCOPE THIS PATH DECLARES MUST BE A SCOPE A STOP CAN BE STORED ON ──
//
// Both the kill-switch preflight below and the message handed to the mailer declare
// `workflow: 'demand-pipeline'`. autonomy.validate() refuses a stop whose scope_key is not in the
// registered vocabulary — and nothing registered this one, so `POST /api/autonomy/stops` answered
// `workflow "demand-pipeline" matches nothing, so this stop would protect nothing`.
//
// That is the worst shape a safety control can take: an operator trying to halt this pipeline by
// its workflow was told there was nothing there to halt, while the sender went on declaring that
// exact scope on every send. The declaration and the vocabulary have to be the same list, and
// registerScopes() runs as a side effect of requiring the module that owns the name — which is
// this one. Same pattern as office/commercial-manager.js.
autonomy.registerScopes({ workflows: [WORKFLOW], agents: [AGENT] });

// A human decision ages. The supplier path uses the same discipline: past the limit, re-preparation
// and a new decision are required rather than a stale approval being honoured.
const APPROVAL_TTL_MINUTES = 60 * 24;

function no(reason, detail, extra = {}) {
  return { released: false, reason, detail, ...extra };
}

/**
 * Release one approved prospect-outreach email.
 *
 * Returns { released: true, message, expectedDigest, approvalId, campaignSendId } or
 * { released: false, reason, detail }. NEVER THROWS for a refusal — a caller in the middle of a
 * batch that treated an exception as the only failure mode would read a refusal as a send.
 */
async function releaseProspectOutreach(ctx, {
  approvalId, releasedBy, now = new Date(), ttlMinutes = APPROVAL_TTL_MINUTES,
}, deps = {}) {
  if (!ctx || !ctx.companyId || !ctx.runId) return no('no_governed_context', 'a release requires a company context carrying a runId');
  if (!approvalId) return no('no_approval_id');
  if (!releasedBy) return no('no_releasing_actor', 'a release with no actor cannot be accounted for');

  // ══ 1. KILL SWITCH, BEFORE ANYTHING DURABLE ══════════════════════════════
  try {
    const blocked = await autonomy.checkStopped(
      { capability: 'email.send', workflow: WORKFLOW, agent: AGENT, company: ctx.companyId },
      { consequential: true, deps });
    if (blocked) {
      try {
        autonomy.recordRefusal({ stop: blocked, what: 'demand-pipeline/outreach-release',
          detail: { approvalId } , deps });
      } catch (_) { /* recording a refusal must not mask it */ }
      return no('stopped_by_policy',
        `STOPPED_BY_POLICY: ${blocked.scope_type}${blocked.scope_key ? `:${blocked.scope_key}` : ''}`
        + ` — ${blocked.reason || 'no reason recorded'}`);
    }
  } catch (e) {
    // An unreadable kill state is not permission to act on the outside world.
    return no('killswitch_unreadable', e.message);
  }

  // ══ 2. THE STORED PAYLOAD'S SHAPE — NOTHING CONSUMED YET ═════════════════
  //
  // Read before the claim on purpose. A payload defect is knowable without spending the human's
  // decision, and a decision spent on an unreleasable artefact is a decision that has to be made
  // again for no reason. The database trigger makes action_payload immutable, so this read and the
  // one the claim returns are the same bytes — and step 5 compares them anyway.
  let state;
  try {
    state = await scope.approvalReleaseState(ctx, approvalId, deps);
  } catch (e) {
    return no('approval_unreadable', `the approval could not be read (${e.message})`);
  }
  if (!state) return no('no_such_approval', `no approval ${approvalId} in company ${ctx.companyId}`);

  const stored = state.action_payload || {};
  for (const [field, why] of [
    ['to', 'a destination'], ['subject', 'a subject'], ['html', 'the rendered bytes'],
    ['from', 'a sender'], ['signed_by_email', 'an accountable signatory'],
    ['campaign_id', 'the campaign that authorises it'],
    ['campaign_content_digest', 'the campaign content digest recordSend re-checks'],
    ['transport_digest', 'the digest that ties the approval to these bytes'],
    ['research_contact_id', 'the record its recipient is verified against'],
  ]) {
    if (!stored[field]) {
      return no('frozen_payload_incomplete',
        `the approved payload records no ${field} (${why}); nothing is reconstructed or derived `
        + 'at release — re-preparation is required', { missing: field, needs_repreparation: true });
    }
  }

  // The sender must be the signatory, and inside the same domain. Same two checks execute.js makes,
  // for the same reason: the prospect must see one human identity, and a reply must reach the
  // person who stood behind the message.
  if (String(stored.from).toLowerCase() !== String(stored.signed_by_email).toLowerCase()) {
    return no('sender_is_not_the_signatory',
      `the frozen sender ${stored.from} is not the frozen signatory ${stored.signed_by_email}`);
  }
  const senderDomain = String(stored.from).toLowerCase().split('@')[1] || null;
  if (!senderDomain) return no('sender_has_no_domain', String(stored.from));

  // ══ 3. RECIPIENT VERIFICATION — OUR RECORD, NOT THE PAYLOAD'S WORD ═══════
  //
  // verifyRecipients resolves research_contact_id against research_contacts and refuses unless
  // every destination equals the recorded address AND that record's email_status is 'verified'.
  // Run here, before the claim, because it reads records and consumes nothing.
  let v;
  try {
    v = await recipients.verifyRecipients(ctx, { actionKind: ACTION_KIND, payload: stored }, deps);
  } catch (e) {
    return no('recipient_verification_unavailable', e.message);
  }
  if (!v.verified) return no(`recipient_${v.reason}`, v.detail);

  // ══ 4. ELIGIBILITY PROBE — CONSUMES NOTHING, AND IS NOT THE CONTROL ══════
  let probe;
  try {
    probe = await campaign.evaluateSendEligibility(ctx, {
      campaignId: stored.campaign_id, address: stored.to,
      contentDigest: stored.campaign_content_digest, now: now.getTime(),
    }, deps);
  } catch (e) {
    return no('eligibility_unavailable', e.message);
  }
  if (!probe.eligible) {
    return no(`ineligible_${probe.reason}`, probe.detail,
      { note: 'refused before the approval was claimed, so the decision is still usable' });
  }

  // ══ 5. THE ARBITRATED SINGLE-USE CLAIM + THE AUTHORITATIVE PAYLOAD ═══════
  const rel = await approvalMod.release(ctx, { approvalId, releasedBy, consequential: true }, deps);
  if (!rel.released) return { released: false, ...rel };

  const p = rel.actionPayload || {};

  // Staleness AFTER the claim, deliberately: approvedAt is only known from the released row, and a
  // stale approval that gets claimed and then refused is SPENT — which is the right outcome.
  // Leaving it releasable so a later caller could try again is how an expiry becomes a suggestion.
  const approvedAt = rel.approvedAt ? new Date(rel.approvedAt) : null;
  if (!approvedAt || Number.isNaN(approvedAt.getTime())) {
    return no('approval_time_unknown', 'the released approval carries no usable decision time, so '
      + 'its age cannot be established; an unbounded approval is not released', { approvalId });
  }
  const ageMinutes = (now.getTime() - approvedAt.getTime()) / 60000;
  if (ageMinutes > ttlMinutes) {
    return no('approval_stale',
      `approved ${Math.round(ageMinutes)} minutes ago, past the ${ttlMinutes}-minute limit; `
      + 're-preparation and a new decision are required',
      { approvalId, age_minutes: Math.round(ageMinutes), ttl_minutes: ttlMinutes });
  }

  // The trigger makes the payload immutable, so this should be impossible. Checked anyway, because
  // "should be impossible" is the category every defect in this repository has come from, and the
  // cost of checking is one hash.
  const recomputed = LEDGER.digestOf({ to: p.to, subject: p.subject, html: p.html });
  if (!p.transport_digest || recomputed !== p.transport_digest) {
    return no('payload_digest_mismatch',
      `the released payload hashes to ${recomputed} but records ${p.transport_digest || 'nothing'} `
      + '— the approved artefact and the stored artefact are not the same bytes', { approvalId });
  }
  // And the claim must have returned the same recipient the record verified. A disagreement here
  // means the pre-claim read and the claim disagree, which the trigger says cannot happen.
  if (String(p.to).toLowerCase() !== String(v.address).toLowerCase()) {
    return no('released_recipient_differs',
      `the released payload is addressed to ${p.to} but ${v.address} was verified`, { approvalId });
  }

  // ══ 6. ELIGIBILITY, AUTHORITATIVE — AFTER THE CLAIM, BEFORE THE SLOT ═════
  let elig;
  try {
    elig = await campaign.evaluateSendEligibility(ctx, {
      campaignId: p.campaign_id, address: p.to,
      contentDigest: p.campaign_content_digest, now: now.getTime(),
    }, deps);
  } catch (e) {
    return no('eligibility_unavailable_after_claim', e.message, { approvalId, spent: true });
  }
  if (!elig.eligible) {
    return no(`ineligible_${elig.reason}`, elig.detail, { approvalId, spent: true,
      note: 'refused after the claim; the approval is spent and re-preparation is required' });
  }

  // ══ 7. THE ATOMIC SLOT CLAIM — DURABLE, BEFORE ANY EXTERNAL EFFECT ═══════
  //
  // recordSend is ONE statement whose INSERT ... SELECT re-checks the touch, per-day and total
  // caps against the table's own counts, the suppression list, and the campaign content digest.
  // There is no read-then-write window for two concurrent releases to both pass through.
  let slot;
  try {
    slot = await campaign.recordSend(ctx, {
      campaignId: p.campaign_id, address: p.to, claimedBy: releasedBy,
      approvalId, contentDigest: p.campaign_content_digest, now: now.getTime(),
    }, deps);
  } catch (e) {
    return no('slot_claim_unavailable', e.message, { approvalId, spent: true });
  }
  if (!slot.recorded) {
    // The database refused the slot. Whatever that address's history under this campaign is, it is
    // what needs resolving — not a second attempt, and never by deleting the previous send row.
    return no('slot_refused', slot.reason
      ? `the campaign refused the slot (${slot.reason})`
      : 'the campaign refused the slot', { approvalId, spent: true, slot_reason: slot.reason || null });
  }

  // ══ 8. THE BYTES, FOR THE CALLER TO TRANSMIT VERBATIM ════════════════════
  return {
    released: true,
    approvalId,
    campaignSendId: slot.id || null,
    touchNo: slot.touch_no ?? null,
    // expectedDigest goes to mailer.sendEmailDetailed, which hands it to email-gate's
    // verifyReleasedApproval — so the transport itself refuses bytes the approval does not
    // authorise, rather than trusting this function to have checked.
    expectedDigest: p.transport_digest,
    message: {
      from: p.from,
      to: p.to,
      subject: p.subject,
      html: p.html,
      replyTo: p.signed_by_email,
      capability: 'email.send',
      workflow: WORKFLOW,
      agent: AGENT,
    },
    context: {
      research_contact_id: p.research_contact_id,
      research_organization_id: p.research_organization_id || null,
      study_id: p.study_id || null,
      nct_id: p.nct_id || null,
      campaign_id: p.campaign_id,
    },
    note: 'The caller must send message VERBATIM with expectedDigest and approvalId. The slot is '
      + 'already claimed, so a failure after this point is an unresolved external attempt and not '
      + 'a free retry.',
  };
}

module.exports = { releaseProspectOutreach, ACTION_KIND, APPROVAL_TTL_MINUTES, AGENT, WORKFLOW };
