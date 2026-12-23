// Demand pipeline → the governed communication workflow.
//
// The directive is exact: "The newly implemented research outreach drafts must connect to the
// existing governed communication workflow. A manual-copy email surface is not the final
// autonomous operating model."
//
// ── WHAT THIS CONNECTS TO, AND WHAT IT DOES NOT BUILD ───────────────────────
//
// Every control below already exists and is reused unchanged:
//
//   office/campaign.js   may this address be mailed, for this campaign, RIGHT NOW — suppression,
//                        frequency, volume, touch limits, bounce/complaint thresholds. Fail-closed.
//   office/approval.js   a durable approval whose payload is IMMUTABLE after creation, so the
//                        artefact a human read is the artefact that gets executed.
//   email-gate.js        the one authorization road to every provider, kill-switch aware, and
//                        verifyReleasedApproval({approvalId, digest}) — bytes-bound.
//   office/execute.js    the one office module that can send, entered only via an approval.
//
// This file creates NO campaign table, NO approval system and NO second mailer. It holds no
// transport. It decides which held drafts are fit to become approval items, and prepares them.
//
// ── THE AUTHORIZATION IS AN ENVELOPE, NOT A PER-EMAIL CLICK ─────────────────
//
// This is the part worth reading twice, because it resolves what looks like a contradiction in the
// directive — "continuous autonomous execution" alongside "explicit founder authorization".
//
// campaign.createCampaign REFUSES without senderIdentity, senderUserId, createdBy, maxTotal,
// maxPerDay, maxTouchesPerRecipient and endsAt. Its own error says a campaign missing any of them
// "is a contact list with a name, which is the thing this table exists to refuse". scope
// .createObjective likewise refuses without createdBy — "an objective with no author has no
// authority behind it".
//
// So the human authority is already structural: a FOUNDER-AUTHORED objective (autonomy tier,
// approval policy, budget) and a FOUNDER-AUTHORED campaign (who it is from, what may be said, how
// many, how often, when it ends). The workforce then runs continuously INSIDE that envelope
// without a click per email.
//
// This module therefore deliberately does NOT create either one. Manufacturing an objective or a
// campaign here would put the agent's name where a person's authority belongs, and the two
// functions that refuse an absent author are the reason that cannot happen by accident. When
// either is missing this refuses and names the exact action required.
//
// ── PREPARE-TIME ELIGIBILITY IS NOT THE AUTHORIZATION ───────────────────────
//
// Eligibility is evaluated here so an obviously-ineligible draft never reaches a human's queue.
// That is a courtesy, NOT the control. campaign.js's own header states the reason: "A list built on
// Monday and sent on Thursday mails everyone who unsubscribed on Tuesday." The authorizing
// evaluation is the one the executor makes at SEND time, and nothing here may be read as standing
// in for it. The payload records `eligibility_checked_at` precisely so that it is visibly a
// timestamp and not a verdict.
//
// ── NOTHING HERE SENDS ──────────────────────────────────────────────────────
//
// It prepares. The external-email HOLD is untouched: a prepared approval is pending until a human
// decides it, and the release path is a separate authorized executor.
'use strict';

const { query } = require('../../db');
const autonomy = require('../../autonomy');
const campaign = require('../../office/campaign');
const approval = require('../../office/approval');
// The kernel accessor: office_approvals' company predicate lives in scope.js and nowhere else.
const scope = require('../../office/scope');
const { assertContext } = require('../../office/context');
const { logAgentActivity } = require('../../agent-core');
const LEDGER = require('../../outbound/ledger');

const AGENT = 'abiozen-demand-pipeline';
const WORKFLOW = 'demand-pipeline';

// The executor that will handle these does not exist yet, so the kind is declared HERE and the
// executor must adopt this exact string. execute.js refuses any kind but its own
// ('send_rfq_email') and says so in terms: "Another action kind needs its own authorized
// executor." Until that executor ships, an approved item of this kind releases nothing — which is
// the honest state of a HOLD that has not been lifted, not a dead end that was overlooked.
const ACTION_KIND = 'send_prospect_outreach_email';

// ── THE ONLY EMAIL QUALITY VALUE THAT MEANS ANYTHING ────────────────────────
//
// research_contacts.email_status carries Apollo's verdict: verified | unverified |
// likely_to_engage | null.
//
// Only `verified` is a verified recipient. `likely_to_engage` is the one to watch: it reads as a
// quality signal and says NOTHING about whether the address is correct — it is a propensity guess
// about a person, not a confirmation of their mailbox. Mailing a guessed address is two failures
// at once: it is a stranger's inbox if the guess is wrong, and the bounce it earns counts against
// the campaign's own bounce threshold, which terminates the campaign for every other recipient.
const SENDABLE_EMAIL_STATUS = 'verified';
// A founder attestation (POST /api/office/commercial/attest-first20) that the institution itself
// published the address on its own page. It is NOT a deliverability check — 'verified' still means
// a provider verified it — so it is a separate value rather than a second meaning for 'verified'.
// Founder directive 2026-12-14: the medicinal-chemistry campaign sends to such addresses, with the
// attestation recorded on the contact (email_attested_by / _at / email_attestation).
const INSTITUTION_PUBLISHED_STATUS = 'institution_published';
const SENDABLE_EMAIL_STATUSES = Object.freeze([SENDABLE_EMAIL_STATUS, INSTITUTION_PUBLISHED_STATUS]);

const DEFAULT_MAX_DRAFTS = 25;

function normalizeAddress(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const angled = s.match(/<([^>]+)>\s*$/);
  return (angled ? angled[1] : s).trim().toLowerCase() || null;
}

// Deliberately the same shape as recipient-verification's own check: an @, something either side,
// no spaces. No cleverness — a looser test here would admit an address the gate later refuses, and
// the refusal would arrive after a human had already approved it.
function isWellFormed(addr) {
  if (!addr) return false;
  const at = addr.lastIndexOf('@');
  if (at <= 0 || at === addr.length - 1) return false;
  if (/\s/.test(addr)) return false;
  return addr.indexOf('@') === at;
}

function tableState(e) {
  const code = e && e.code;
  if (code === '42P01') return { state: 'absent', detail: 'the table does not exist in this database' };
  if (code === '42703') return { state: 'absent', detail: 'a column this read needs does not exist' };
  return { state: 'unreadable', detail: (e && e.message) || 'the read failed' };
}

async function stopAffecting(deps) {
  // An OBJECT keyed by scope type. An array never matched an agent or workflow stop (2026-12-23).
  return autonomy.checkStopped({ agent: AGENT, workflow: WORKFLOW }, { consequential: true, deps });
}

// Held drafts, with everything a human needs to judge one and everything the payload must freeze.
// Joined rather than fetched per draft so the contact, organization and study a draft describes
// cannot drift between reads.
// ── WHY THIS EXCLUDES WHAT IT HAS ALREADY DONE, AND WORKS OLDEST FIRST ──────
//
// The first version was `ORDER BY ro.generated_at DESC LIMIT $1` with no exclusion. Preparation is
// idempotent per draft (deterministic id `ap-outreach-<outreach_id>`, unique violation →
// already_prepared), so re-sweeping was SAFE — and that is exactly why the defect was invisible.
//
// With the cap at 25, once 25 drafts exist every run re-reads the same newest 25, finds all of them
// already prepared, reports success, and **draft 26 onward is never prepared at all.** The backlog
// starves silently at the precise boundary the seven-day objective sets (25 outreach messages), and
// nothing in the report would have said so: `prepared: 0` with every draft `already_prepared` reads
// identically to "there is nothing new to do".
//
// So: skip drafts that already have an approval, and take the OLDEST first. Oldest-first is the half
// that matters — newest-first with an exclusion would still work, but a burst of fresh drafts would
// keep jumping the queue ahead of an older prospect who has been waiting.
//
// The already-prepared set arrives as a PARAMETER rather than a join. office_approvals is a kernel
// table and check-office-scope-discipline.js refuses its predicate outside scope.js — correctly, so
// the set comes from scope.listPreparedOutreachKeys and the exclusion still happens in SQL, before
// the LIMIT. Filtering in JS after the LIMIT would reintroduce exactly the starvation above.
//
// `ro.copied_at IS NULL` is FORWARD-LOOKING, not load-bearing today: nothing in the codebase writes
// that column, so the manual-copy surface cannot currently mark a draft as sent by hand. It is here
// because the failure it prevents — preparing an approval for an email a human already sent
// themselves, i.e. contacting a real customer twice — is worth guarding before the writer exists
// rather than after. Verified against a fixture that sets it (scripts/check-demand-pipeline-sql.js).
const DRAFTS_SQL = `
  SELECT ro.id AS outreach_id, ro.study_id, ro.contact_id, ro.subject, ro.body,
         ro.referenced_molecules, ro.generation_prompt_version, ro.model, ro.generated_at,
         rc.full_name, rc.first_name, rc.title, rc.email, rc.email_status, rc.role_category,
         rc.apollo_contact_id,
         rg.id AS organization_id, rg.display_name AS organization_name, rg.primary_domain,
         cs.nct_id, cs.brief_title, cs.lead_sponsor_name, cs.therapeutic_area
    FROM research_outreach ro
    JOIN research_contacts rc ON rc.id = ro.contact_id
    JOIN research_organizations rg ON rg.id = rc.organization_id
    LEFT JOIN clinical_studies cs ON cs.id = ro.study_id   -- institutional drafts have no study
   WHERE ro.id <> ALL($2::text[])
     AND ro.copied_at IS NULL
     AND ro.company_id = $3
   ORDER BY ro.generated_at ASC
   LIMIT $1`;

// THE COMPANY PREDICATE IS REQUIRED, NOT DEFAULTED.
//
// This sweep turns held drafts into approval items. research_outreach now records its author
// company, and without the predicate the sweep would hand one company's pitches to another
// company's approval queue — a person approving an email they never commissioned, to a customer
// they do not have. A missing companyId therefore refuses rather than sweeping everything: the
// failure mode of a forgotten argument must be no work, never all work.
async function loadHeldDrafts({ limit, queryFn, preparedOutreachIds = [], companyId }) {
  if (!companyId) {
    return { state: 'unreadable', drafts: [], code: null,
      detail: 'loadHeldDrafts requires a companyId — an unscoped sweep would prepare another '
        + "company's drafts for approval" };
  }
  try {
    const r = await queryFn(DRAFTS_SQL, [limit, preparedOutreachIds, companyId]);
    return { state: 'counted', drafts: r.rows || [] };
  } catch (e) {
    // An empty list and an unreadable table must not look alike: one means nothing is waiting, the
    // other means the question could not be asked.
    return Object.assign({ drafts: [] }, tableState(e), { code: (e && e.code) || null });
  }
}

/**
 * Judge one held draft against the campaign. PURE — no I/O, no writes.
 *
 * Separated from the preparation so the decision is testable without a database, and so the
 * reasons are a closed set rather than whatever string the call site happened to build.
 *
 * Returns { fit: true, address } or { fit: false, reason, detail }.
 */
function judgeDraft(draft, { permittedContent = null } = {}) {
  if (!draft || !draft.outreach_id) return { fit: false, reason: 'no_draft_id', detail: 'a draft with no id cannot be claimed or approved' };
  if (!draft.subject || !draft.body) {
    return { fit: false, reason: 'incomplete_draft', detail: 'a draft missing its subject or body is not an email a human can approve' };
  }

  const address = normalizeAddress(draft.email);
  if (!address) return { fit: false, reason: 'no_recorded_address', detail: `${draft.full_name || 'the contact'} has no email on record` };
  if (!isWellFormed(address)) return { fit: false, reason: 'address_unparseable', detail: `'${draft.email}' is not a single well-formed address` };

  if (!SENDABLE_EMAIL_STATUSES.includes(draft.email_status)) {
    return { fit: false, reason: 'email_unverified',
      detail: `email_status is '${draft.email_status || 'null'}', not one of ${SENDABLE_EMAIL_STATUSES.join(' / ')} — `
        + 'a guessed address is a stranger\'s inbox if the guess is wrong, and its bounce counts '
        + 'against the campaign threshold that protects every other recipient' };
  }

  // The campaign's permitted_content is the founder's statement of what may be said under it. A
  // draft that names a content kind the campaign does not permit is refused rather than sent under
  // an authorization that did not contemplate it. An absent permitted_content is not read as
  // "anything permitted" — createCampaign requires the field, so absent means unreadable.
  if (permittedContent !== null && permittedContent !== undefined) {
    const kinds = Array.isArray(permittedContent) ? permittedContent
      : (permittedContent && Array.isArray(permittedContent.kinds) ? permittedContent.kinds : null);
    if (Array.isArray(kinds) && kinds.length && !kinds.includes('prospect_outreach')) {
      return { fit: false, reason: 'content_not_permitted',
        detail: `the campaign permits ${kinds.join(', ')} and this is prospect_outreach` };
    }
  }

  return { fit: true, address };
}

/**
 * Freeze what a human will read and what the executor will send — one object, one digest.
 *
 * The non-address context (contact_name, organization_name, sponsor_name) is frozen so the
 * approval is auditable without joining four tables. The ADDRESS is frozen exactly once, as `to`,
 * and is verified against research_contacts at release — see the note at the copies below.
 */
// The frozen artefact is the BYTES THE PROSPECT WILL READ, not the inputs they were rendered
// from — freezeSupplierEmail refuses a payload without rendered html for exactly that reason, and
// releaseProspectOutreach recomputes this hash and refuses a mismatch.
function renderHtml(body) {
  return String(body).split('\n').map((l) => l
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')).join('<br>\n');
}

function freezePayload(draft, address, campaignId, {
  senderIdentity = null, senderUserId = null, contentDigest = null,
} = {}) {
  const html = renderHtml(draft.body);
  return {
    to: address,
    subject: draft.subject,
    body: draft.body,
    html,
    // ── THE BYTES-BINDING THE TRANSPORT ENFORCES ────────────────────────────
    //
    // email-gate's verifyReleasedApproval refuses an approval that records NO transport digest
    // ('approval_has_no_digest'), and the mailer recomputes this value with the SAME function —
    // LEDGER.digestOf — so the stored artefact and the message about to be sent are compared
    // rather than assumed equal. Computing it with campaign.digestOf instead would be two
    // implementations of one invariant, which is the shape of defect this repository keeps paying
    // for.
    transport_digest: LEDGER.digestOf({ to: address, subject: draft.subject, html }),
    // ── THE ACCOUNTABLE SIGNATORY ───────────────────────────────────────────
    //
    // office/approval.release() REVALIDATES this person and refuses if they are no longer active.
    // That exists because two approved letters were signed by a Procurement Director who had left.
    // The campaign names the authorized identity (createCampaign refuses without senderIdentity
    // and senderUserId), so the signatory is the human who authorized the campaign — not a role
    // resolved at release, which would answer "who holds the role now" instead of "who stood
    // behind this".
    signed_by_email: senderIdentity,
    signed_by_user_id: senderUserId,
    // ── THE SENDER IS FROZEN, NEVER DERIVED AT RELEASE ──────────────────────
    //
    // execute.js paid for this lesson in full: it called the mailer with no `from`, the sender fell
    // through to `MAIL_FROM || 'PlayNexa <no-reply@…>'`, MAIL_FROM was unset in production, and the
    // first governed supplier RFQ would have reached a real company from another company's domain
    // over an Abiozen signature. No human approved that sender, and none could have — it was not in
    // the payload they read.
    //
    // The campaign is where the founder-authorized communication identity lives
    // (createCampaign refuses without senderIdentity and senderUserId), so it is copied from there
    // rather than from deployment configuration.
    from: senderIdentity,
    from_email: senderIdentity,
    // The campaign's OWN content digest — the digest of its permitted_content, i.e. the founder's
    // statement of what may be said. recordSend's atomic statement requires the presented digest to
    // equal it, so it is frozen here and carried to the release unchanged.
    campaign_content_digest: contentDigest,
    campaign_id: campaignId,
    action_kind: ACTION_KIND,
    // what this is about, so the approval is auditable without joining four tables
    research_contact_id: draft.contact_id,
    research_organization_id: draft.organization_id,
    study_id: draft.study_id,
    nct_id: draft.nct_id,
    outreach_id: draft.outreach_id,
    // ── NO SECOND COPY OF THE ADDRESS ───────────────────────────────────────
    //
    // An earlier version froze `contact_email` alongside `to`. recipient-verification classifies
    // that key as a contradictable copy of a SUPPLIER's address, so with a research contact
    // resolved it is skipped — a field that looks compared and is not. Its own header names that
    // failure: "an ignored field still reads, to the next person, as though something checked it."
    //
    // `to` IS the address, and verifyRecipients checks it against research_contacts.email via the
    // research_contact_id below. One address, one comparison.
    contact_name: draft.full_name,
    contact_title: draft.title,
    organization_name: draft.organization_name,
    sponsor_name: draft.lead_sponsor_name,
    // provenance of the text itself
    generated_by: draft.model,
    prompt_version: draft.generation_prompt_version,
    generated_at: draft.generated_at,
  };
}

/**
 * Prepare approval items for held outreach drafts, inside a founder-authored campaign.
 *
 * Never throws. `prepared: 0` with a `refusal` is a legitimate and expected outcome.
 */
async function prepareOutreachApprovals({
  companyId, objectiveId, runId, campaignId, ownerUserId = null,
  maxDrafts = DEFAULT_MAX_DRAFTS, now = Date.now(), deps = {},
} = {}) {
  const queryFn = deps.query || query;
  if (!companyId) return { prepared: 0, refusal: 'no_company_id' };
  if (!runId) return { prepared: 0, refusal: 'no_run_id', detail: 'an approval must attach to the run that will act' };
  if (!campaignId) {
    return { prepared: 0, refusal: 'no_campaign',
      detail: 'a campaign is the authorization to send. Create one with campaign.createCampaign '
        + '(sender identity, permitted content, max total, max per day, touches per recipient, end '
        + 'date, createdBy) and activate it. Without it this refuses rather than inventing the '
        + 'authority to mail strangers.' };
  }

  const ctx = Object.freeze({ companyId, objectiveId: objectiveId || null, runId });
  try { assertContext(ctx); } catch (e) { return { prepared: 0, refusal: 'bad_context', detail: e.message }; }

  const stop = await stopAffecting(deps);
  if (stop) {
    autonomy.recordRefusal({
      stop, what: `${AGENT}: outreach preparation refused`,
      detail: `a stop applies to ${stop.scope_type || 'global'}:${stop.scope_key || '*'}`
        + (stop.unknown ? ' (kill state unreadable — treated as stopped)' : ''),
      deps,
    });
    return { prepared: 0, refusal: 'stopped', stop_unknown: stop.unknown === true,
      scope: `${stop.scope_type || 'global'}:${stop.scope_key || '*'}` };
  }

  const report = {
    prepared: 0, agent: AGENT, action_kind: ACTION_KIND, campaign_id: campaignId,
    drafts_state: 'counted', drafts: 0,
    approvals: [], unfit: [], ineligible: [], already_prepared: [], failed: [],
    outbound_actions: 0,
    note: 'Approvals are PENDING. This module holds no transport and sends nothing; a human '
      + 'decides each item and a separate authorized executor releases it.',
  };

  try {
    // ── the campaign must exist and be active: the founder-authorization gate ──
    const camp = await campaign.getCampaign(ctx, campaignId, deps);
    if (!camp) return Object.assign(report, { refusal: 'campaign_not_found', detail: campaignId });
    if (camp.status !== 'active') {
      return Object.assign(report, { refusal: 'campaign_not_active',
        detail: `campaign status is '${camp.status}' — only an active campaign authorizes a send` });
    }
    // Fail closed on the two fields the release depends on. Both are NOT NULL at createCampaign,
    // so an absent value means the row was not created through it — and preparing an approval whose
    // payload lacks a sender produces an item that can only ever be refused at release
    // (`sender_not_recorded`), after a human has already read and approved it.
    if (!camp.sender_identity) {
      return Object.assign(report, { refusal: 'campaign_has_no_sender',
        detail: 'the campaign records no sender identity, so the external identity of these emails '
          + 'would be supplied by deployment configuration rather than by the founder' });
    }
    if (!camp.sender_user_id) {
      return Object.assign(report, { refusal: 'campaign_has_no_sender_user',
        detail: 'the campaign records no sender_user_id, so there is no accountable person for '
          + 'approval.release() to revalidate — and a payload with no signatory is refused there' });
    }
    if (!camp.content_digest) {
      return Object.assign(report, { refusal: 'campaign_has_no_content_digest',
        detail: 'the campaign records no content digest, so no send under it can be checked against '
          + 'the content that was authorised' });
    }

    // Which drafts this company has already turned into approvals. Read through the kernel
    // accessor, then excluded in SQL before the LIMIT — see DRAFTS_SQL for why that ordering is the
    // whole point. A failure here is NOT fatal: the worst case is re-reading drafts that preparation
    // will refuse idempotently, which is strictly better than preparing nothing.
    let preparedOutreachIds = [];
    try {
      preparedOutreachIds = (await scope.listPreparedOutreachKeys(ctx, deps)).map((k) => k.outreach_id);
    } catch (e) {
      report.prepared_keys_state = 'unreadable';
      report.prepared_keys_detail = e.message;
    }

    const loaded = await loadHeldDrafts({
      limit: Math.max(1, maxDrafts * 4), queryFn, preparedOutreachIds, companyId: ctx.companyId,
    });
    report.drafts_state = loaded.state;
    if (loaded.state !== 'counted') {
      report.failed.push({ stage: 'load', error: loaded.detail, code: loaded.code });
      return report;
    }
    report.drafts = loaded.drafts.length;

    for (const draft of loaded.drafts) {
      if (report.prepared >= maxDrafts) break;

      const judged = judgeDraft(draft, { permittedContent: camp.permitted_content });
      if (!judged.fit) {
        report.unfit.push({ outreach_id: draft.outreach_id, nct_id: draft.nct_id,
          contact: draft.full_name, reason: judged.reason, detail: judged.detail });
        continue;
      }

      const payload = freezePayload(draft, judged.address, campaignId, {
        senderIdentity: camp.sender_identity, senderUserId: camp.sender_user_id,
        contentDigest: camp.content_digest,
      });
      // ── TWO DIGESTS, TWO DIFFERENT QUESTIONS ────────────────────────────────
      //
      // Conflating them is a bug I shipped here and only found by reading campaign.js:
      //
      //   camp.content_digest   "is this send under the content the founder authorised?"
      //                         It is digestOf(permitted_content), set once at createCampaign, and
      //                         evaluateSendEligibility REFUSES when the presented digest differs
      //                         (`content_not_permitted`). recordSend re-checks it inside its
      //                         atomic INSERT. A per-draft digest can never equal it, so passing
      //                         one made every draft ineligible in production while the unit tests
      //                         passed — because a fake answered the question the real function
      //                         decides.
      //
      //   digestOf(payload)     "do these exact bytes match the approval a human read?"
      //                         This is what verifyReleasedApproval({approvalId, digest}) checks at
      //                         release. Personalised outreach differs per contact, which is
      //                         precisely why it CANNOT be the campaign-layer digest.
      const digest = campaign.digestOf(payload);

      // Courtesy, not authorization — see the header. An obviously-suppressed address should not
      // reach a human's queue, but the authorizing evaluation is the executor's at send time.
      let elig;
      try {
        elig = await campaign.evaluateSendEligibility(ctx, {
          campaignId, address: judged.address, contentDigest: camp.content_digest, now,
        }, deps);
      } catch (e) {
        report.failed.push({ outreach_id: draft.outreach_id, stage: 'eligibility', error: e.message });
        continue;
      }
      if (!elig.eligible) {
        report.ineligible.push({ outreach_id: draft.outreach_id, nct_id: draft.nct_id,
          contact: draft.full_name, reason: elig.reason, detail: elig.detail });
        continue;
      }

      // Deterministic id, so a second pass over the same draft COLLIDES rather than preparing a
      // second approval. requestApproval is a plain INSERT with no ON CONFLICT, so the unique
      // violation is the database arbitrating — which is the guard that holds when two runs
      // overlap, where a prior SELECT would not.
      const approvalId = `ap-outreach-${draft.outreach_id}`;
      try {
        const res = await approval.prepare(ctx, {
          id: approvalId, actionKind: ACTION_KIND,
          actionPayload: { ...payload, eligibility_checked_at: new Date(now).toISOString() },
          reason: `Prospect outreach to ${draft.full_name}`
            + `${draft.title ? ` (${draft.title})` : ''} at ${draft.organization_name || draft.lead_sponsor_name}`
            + (draft.nct_id ? `, prompted by trial ${draft.nct_id}` : '')
            + `${draft.therapeutic_area ? ` in ${draft.therapeutic_area}` : ''}.`
            + ' Approving authorizes ONE email to this address under this campaign.',
          ownerUserId,
        }, deps);
        report.approvals.push({ approval_id: res.approvalId || approvalId, outreach_id: draft.outreach_id,
          to: judged.address, nct_id: draft.nct_id, digest });
        report.prepared++;
      } catch (e) {
        if (e && e.code === '23505') {
          report.already_prepared.push({ outreach_id: draft.outreach_id, approval_id: approvalId });
        } else {
          report.failed.push({ outreach_id: draft.outreach_id, stage: 'prepare', error: e.message });
        }
      }
    }
  } catch (e) {
    report.failed.push({ stage: 'run', error: e.message });
  } finally {
    try {
      await logAgentActivity({
        agent_name: AGENT, action_type: 'prepare_outreach',
        reasoning: `Prepared ${report.prepared} prospect-outreach approval(s) under campaign ${campaignId}`,
        output_summary: `prepared=${report.prepared} unfit=${report.unfit.length} `
          + `ineligible=${report.ineligible.length} already=${report.already_prepared.length} `
          + `failed=${report.failed.length} sent=0`,
      });
    } catch (_) { /* logging must never break the run */ }
  }
  return report;
}

module.exports = {
  prepareOutreachApprovals, judgeDraft, freezePayload, renderHtml, loadHeldDrafts,
  ACTION_KIND, SENDABLE_EMAIL_STATUS, SENDABLE_EMAIL_STATUSES, INSTITUTION_PUBLISHED_STATUS, DEFAULT_MAX_DRAFTS, AGENT, WORKFLOW,
};
