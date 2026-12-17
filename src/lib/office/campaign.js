// ── A CAMPAIGN IS AN AUTHORIZATION, NOT A CONTACT LIST ───────────────────────
//
//   const e = await evaluateSendEligibility(ctx, { campaignId, address, contentDigest });
//   if (!e.eligible) { /* do not send */ }
//   const slot = await recordSend(ctx, { campaignId, address, approvalId, ... });
//   if (!slot.recorded) { /* do not send — the slot was not claimed */ }
//
// ── WHY THIS FILE EXISTS ─────────────────────────────────────────────────────
//
// The founder's instruction is exact: "Do not treat access to a contact database or an existing
// Apollo sequence as authorization to send", and "these controls must be enforced at execution
// time, not merely documented."
//
// What exists today is real and is not replaced:
//
//   email_campaigns              a WEEKLY CONTENT record — segment, molecule, variant A/B subject
//                                and html, an apollo_sequence_id, and an approved/sent status.
//                                It is what to say. It carries no volume limit, no frequency cap,
//                                no suppression list, no unsubscribe state and no termination rule.
//   apollo_sequences             the external sequence. 2,946 contacts sit behind it.
//   src/lib/campaigns/*          send windows, reply sync, a queue, CPHI follow-up content.
//   src/lib/outreach/*           per-entity outreach STATUS ("where is the conversation?").
//   src/lib/gmail/bounces.js     bounce detection and classification from the mailbox.
//
// None of them answers "may this address be mailed, right now, for this campaign?" — and that is
// the only question a send has to pass. This module answers it and nothing else.
//
// ── THE DISTINCTION THE WHOLE THING TURNS ON ─────────────────────────────────
//
// SUPPRESSION IS CONSULTED AT SEND TIME, NOT AT LIST-BUILD TIME.
//
// A list built on Monday and sent on Thursday mails everyone who unsubscribed on Tuesday. That is
// not a theoretical ordering problem: it is the normal shape of every batch sender, including a
// queue table and an external sequence, and it is why `buildAudience` and `evaluateSendEligibility`
// are separate functions here with the suppression read in the SECOND one. There is a control that
// suppresses an address AFTER the audience is built and asserts the send is still refused.
//
// ── EVERY CHECK FAILS CLOSED ─────────────────────────────────────────────────
//
// If the suppression state cannot be read, the send is REFUSED. That is the opposite of the
// convenient default and it is the CEO's fail-closed rule applied to the one read that protects a
// person who asked not to be contacted. An unreadable suppression list is an unestablished
// consent, and an unestablished consent is not a consent.
//
// ── IT DECIDES. IT NEVER TRANSMITS ───────────────────────────────────────────
//
// No transport is imported — asserted by a control in the test file, not merely stated. There is
// exactly one mailer (src/lib/mailer.js) and one approval system (src/lib/office/approval.js) and
// this module is neither. It does not create a second one.
//
// ── THIS MODULE IS THE SINGLE ACCESSOR OF ITS OWN FOUR TABLES ────────────────
//
// None of them is a kernel table, so none is under K1 scope discipline — which is exactly why
// this file has to be their only accessor. Every statement below carries `company_id = $1` from a
// resolved context, and callers never write that predicate because callers never see the table
// names. Same reasoning as scope.js, applied to tables scope.js does not own.
//
// Four tables, and the reason for each, because "one table would have done" is the first thing a
// reviewer should be able to rule out:
//
//   office_campaigns              the authorization itself: purpose, audience, sender, content,
//                                 limits, follow-up rules, termination conditions.
//   office_campaign_suppressions  standing state, read on the hot path of every send. Separate
//                                 from the event log so the read that protects a person is an
//                                 index lookup and not a scan of every bounce ever recorded.
//   office_campaign_sends         the counters, ARBITRATED (see below). Mixing these into a
//                                 polymorphic log would make the unique constraints that do the
//                                 arbitration impossible to express.
//   office_campaign_events        append-only audit: bounces, complaints, unsubscribes,
//                                 activations, pauses and terminations.
//
// ── THE CAPS ARE ARBITRATED BY THE DATABASE, NOT BY A PRIOR SELECT ───────────
//
// A read-then-insert cap is not a cap: two concurrent senders both read "49 sent today" and both
// send. So each send row carries three computed sequence numbers — the recipient's touch number,
// the campaign's position in the day, and its position overall — and each is UNIQUE. Two
// concurrent inserts compute the same number and the database refuses one of them. The cap is then
// enforced in the same statement that takes the slot.
//
// RESIDUAL, STATED RATHER THAN HIDDEN: this makes the counters exact, so the caps cannot be
// exceeded by a race. It does NOT make the rate-threshold check atomic — see
// enforceRateThresholds. And a slot claimed by a sender that then crashes is a slot spent with no
// message sent, which is the right direction to fail but means the counters are an upper bound on
// messages delivered, not a count of them.

'use strict';

const crypto = require('crypto');

const { assertContext } = require('./context');
// Address handling is REUSED rather than reimplemented. Two implementations of "the same"
// normalization is how a suppression list comes to hold an address that never matches: a
// suppressed `Buyer@X.test` and a send to `buyer@x.test` would be different people to a system
// that lowercased in one place and not the other.
const { normalizeAddress, isWellFormed } = require('./recipient-verification');

const q = (deps) => (deps && deps.query) || require('../db').query;
const clock = (deps) => (deps && deps.now ? deps.now() : Date.now());

const STATUSES = Object.freeze(['draft', 'active', 'paused', 'terminated', 'completed']);

// Why an address may never be contacted again. A closed set: a suppression with an unexplained
// reason is a row nobody can later defend or reverse.
const SUPPRESSION_REASONS = Object.freeze([
  'unsubscribed',      // the person asked. The only one that is a standing instruction from them.
  'bounced_hard',      // the mailbox does not exist; continuing to mail it damages the sender.
  'complained',        // reported as spam.
  'role_address',      // info@, legal@ — not a person who opted into anything.
  'manual',            // a human decided. Requires a note.
  'never_contact',     // a standing company-level instruction.
]);

const EVENT_TYPES = Object.freeze([
  'activation', 'pause', 'resume', 'termination', 'bounce', 'complaint', 'unsubscribe',
]);

// How a campaign stops on its own. A threshold with no minimum sample would terminate a campaign
// on its first bounce — one send, one bounce, a 100% rate. The repository's own note on this is
// "n=1 is not a verdict"; it cost two months of inherited belief the last time it was ignored.
const DEFAULT_BOUNCE_RATE = 0.05;
const DEFAULT_COMPLAINT_RATE = 0.001;
const DEFAULT_MIN_SAMPLE = 25;

const DDL = [
  `CREATE TABLE IF NOT EXISTS office_campaigns (
     id                  TEXT NOT NULL,
     company_id          TEXT NOT NULL REFERENCES companies(id),
     -- What this campaign is FOR, in the author's words. Required: a campaign with no stated
     -- purpose is a list of people to email, which is the thing this table exists to refuse.
     objective           TEXT NOT NULL,
     -- An optional link to the CEO objective this serves. Deliberately NOT a foreign key: the
     -- objectives table is a kernel table and src/lib/office/schema.js owns every reference to it.
     -- A composite FK written here would put a kernel table name in product DDL.
     objective_id        TEXT,
     audience_definition JSONB NOT NULL,
     -- The ONE address this campaign may send from, and the human answerable for it. Two fields
     -- because they are different things: the persona a recipient sees, and the person the company
     -- is answerable through. Conflating them is how a letter goes out over a name nobody can be
     -- held to — the incident office/approval.js revalidates signatories because of.
     sender_identity     TEXT NOT NULL,
     sender_user_id      TEXT NOT NULL,
     permitted_content   JSONB NOT NULL,
     content_digest      TEXT NOT NULL,
     followup_rules      JSONB NOT NULL DEFAULT '{}'::jsonb,
     max_total           INT NOT NULL,
     max_per_day         INT NOT NULL,
     max_touches_per_recipient INT NOT NULL,
     min_hours_between_touches NUMERIC NOT NULL,
     bounce_rate_threshold     NUMERIC NOT NULL,
     complaint_rate_threshold  NUMERIC NOT NULL,
     min_sends_before_rate_check INT NOT NULL,
     -- A campaign that never ends is a standing licence to mail strangers. NOT NULL on purpose.
     ends_at             TIMESTAMPTZ NOT NULL,
     terms_digest        TEXT NOT NULL,
     status              TEXT NOT NULL DEFAULT 'draft',
     created_by          TEXT NOT NULL,
     created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     -- An ACTIVE campaign must name the human who activated it and the approval that authorised
     -- it. The CHECK is in the database so it holds for a psql session too, which no JavaScript
     -- guard reaches.
     activated_by        TEXT,
     activated_at        TIMESTAMPTZ,
     approval_id         TEXT,
     terminated_by       TEXT,
     terminated_at       TIMESTAMPTZ,
     terminate_reason    TEXT,
     PRIMARY KEY (company_id, id),
     CONSTRAINT office_campaigns_status_check CHECK (status IN ('draft','active','paused','terminated','completed')),
     CONSTRAINT office_campaigns_activation_evidence CHECK (
       status NOT IN ('active','paused')
       OR (activated_by IS NOT NULL AND activated_at IS NOT NULL AND approval_id IS NOT NULL)
     ),
     CONSTRAINT office_campaigns_terminated_evidence CHECK (
       status <> 'terminated'
       OR (terminated_at IS NOT NULL AND terminate_reason IS NOT NULL)
     ),
     -- A limit of zero is a campaign that cannot send, which is honest. A NEGATIVE limit, or an
     -- absent one, is a campaign with no limit wearing the word "limit".
     CONSTRAINT office_campaigns_limits_sane CHECK (
       max_total >= 0 AND max_per_day >= 0 AND max_touches_per_recipient >= 0
       AND min_hours_between_touches >= 0
       AND bounce_rate_threshold > 0 AND bounce_rate_threshold <= 1
       AND complaint_rate_threshold > 0 AND complaint_rate_threshold <= 1
       AND min_sends_before_rate_check >= 1
     )
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_campaigns_live ON office_campaigns (company_id, status)`,

  // ── SUPPRESSION: APPEND-ONLY, AND GLOBAL TO THE COMPANY BY DEFAULT ────────
  //
  // campaign_id is PROVENANCE — which campaign the request arrived through — and NOT a scope. A
  // person who unsubscribes has not consented to the next campaign, so unsubscribe() always writes
  // a suppression that applies to every campaign. A per-campaign suppression would let an
  // unsubscribe be honoured once and then lapse, which is worse than no unsubscribe at all because
  // it looks like compliance.
  `CREATE TABLE IF NOT EXISTS office_campaign_suppressions (
     id             BIGSERIAL PRIMARY KEY,
     company_id     TEXT NOT NULL REFERENCES companies(id),
     address        TEXT NOT NULL,
     reason         TEXT NOT NULL,
     note           TEXT,
     origin_campaign_id TEXT,
     recorded_by    TEXT NOT NULL,
     recorded_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT office_campaign_suppressions_reason_check
       CHECK (reason IN ('unsubscribed','bounced_hard','complained','role_address','manual','never_contact')),
     -- A manual suppression with no note is a row nobody can defend or reverse later.
     CONSTRAINT office_campaign_suppressions_manual_note
       CHECK (reason <> 'manual' OR (note IS NOT NULL AND length(btrim(note)) >= 8)),
     CONSTRAINT office_campaign_suppressions_address_lower
       CHECK (address = lower(btrim(address)) AND position('@' in address) > 1)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_campaign_suppressions_addr
     ON office_campaign_suppressions (company_id, address)`,

  // ── THE COUNTERS. The unique constraints ARE the arbitration. ─────────────
  `CREATE TABLE IF NOT EXISTS office_campaign_sends (
     id             BIGSERIAL PRIMARY KEY,
     company_id     TEXT NOT NULL REFERENCES companies(id),
     campaign_id    TEXT NOT NULL,
     address        TEXT NOT NULL,
     -- Which touch this is for THIS recipient on THIS campaign; which send it is for the campaign
     -- within the UTC day; and which send it is for the campaign overall. Computed inside the
     -- insert, so two concurrent senders compute the same number and one of them is refused.
     touch_no       INT NOT NULL,
     day_key        DATE NOT NULL,
     day_seq        INT NOT NULL,
     total_seq      INT NOT NULL,
     approval_id    TEXT,
     content_digest TEXT,
     claimed_by     TEXT NOT NULL,
     at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT office_campaign_sends_touch_unique UNIQUE (company_id, campaign_id, address, touch_no),
     CONSTRAINT office_campaign_sends_day_unique   UNIQUE (company_id, campaign_id, day_key, day_seq),
     CONSTRAINT office_campaign_sends_total_unique UNIQUE (company_id, campaign_id, total_seq),
     CONSTRAINT office_campaign_sends_seq_positive CHECK (touch_no >= 1 AND day_seq >= 1 AND total_seq >= 1)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_campaign_sends_addr ON office_campaign_sends (company_id, address, at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_office_campaign_sends_campaign ON office_campaign_sends (company_id, campaign_id, at DESC)`,

  `CREATE TABLE IF NOT EXISTS office_campaign_events (
     id             BIGSERIAL PRIMARY KEY,
     company_id     TEXT NOT NULL REFERENCES companies(id),
     campaign_id    TEXT,
     address        TEXT,
     event_type     TEXT NOT NULL,
     detail         JSONB NOT NULL DEFAULT '{}'::jsonb,
     recorded_by    TEXT NOT NULL,
     at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     CONSTRAINT office_campaign_events_type_check
       CHECK (event_type IN ('activation','pause','resume','termination','bounce','complaint','unsubscribe'))
   )`,
  `CREATE INDEX IF NOT EXISTS idx_office_campaign_events_campaign
     ON office_campaign_events (company_id, campaign_id, event_type, at DESC)`,

  // ── APPEND-ONLY, ENFORCED BY THE DATABASE ────────────────────────────────
  //
  // An editable suppression list is not a suppression list: the one operation nobody should be
  // able to perform is "remove the record that this person asked not to be contacted". Same for
  // the send counters, whose whole value is that they cannot be walked back to free up a slot.
  `CREATE OR REPLACE FUNCTION office_campaign_append_only() RETURNS trigger AS $fn$
   BEGIN
     RAISE EXCEPTION '% is append-only: a suppression, a claimed send slot and a recorded bounce are facts, and a system that can delete them cannot be relied on to honour them', TG_TABLE_NAME;
   END $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_office_campaign_suppressions_append ON office_campaign_suppressions`,
  `CREATE TRIGGER trg_office_campaign_suppressions_append
     BEFORE UPDATE OR DELETE ON office_campaign_suppressions
     FOR EACH ROW EXECUTE FUNCTION office_campaign_append_only()`,
  `DROP TRIGGER IF EXISTS trg_office_campaign_sends_append ON office_campaign_sends`,
  `CREATE TRIGGER trg_office_campaign_sends_append
     BEFORE UPDATE OR DELETE ON office_campaign_sends
     FOR EACH ROW EXECUTE FUNCTION office_campaign_append_only()`,
  `DROP TRIGGER IF EXISTS trg_office_campaign_events_append ON office_campaign_events`,
  `CREATE TRIGGER trg_office_campaign_events_append
     BEFORE UPDATE OR DELETE ON office_campaign_events
     FOR EACH ROW EXECUTE FUNCTION office_campaign_append_only()`,
];

async function migrateCampaigns(deps = {}) {
  const query = q(deps);
  for (const stmt of DDL) await query(stmt);
  return { statements: DDL.length };
}

// Canonical, key-sorted JSON so the same terms always digest the same regardless of the order a
// caller happened to build the object in. An unstable digest means a campaign drifting out of its
// own authorization without anybody editing anything.
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}
function digestOf(obj) {
  return crypto.createHash('sha256').update(canonical(obj)).digest('hex').slice(0, 32);
}

const TERMS_FIELDS = Object.freeze([
  'objective', 'audience_definition', 'sender_identity', 'sender_user_id', 'permitted_content',
  'followup_rules', 'max_total', 'max_per_day', 'max_touches_per_recipient',
  'min_hours_between_touches', 'bounce_rate_threshold', 'complaint_rate_threshold',
  'min_sends_before_rate_check', 'ends_at',
]);

function termsOf(spec) {
  const out = {};
  for (const k of TERMS_FIELDS) out[k] = spec[k] === undefined ? null : spec[k];
  return out;
}

function no(reason, detail, extra = {}) {
  return { eligible: false, reason, detail, ...extra };
}

// ── CREATE ───────────────────────────────────────────────────────────────────
//
// Creates a DRAFT. Nothing a draft can do: activate() is a separate act requiring an approval id
// and a named human, mirroring createObjective/ceoSetObjectiveStatus — creating the thing is never
// itself the authorization to run it.
async function createCampaign(ctx, spec = {}, deps = {}) {
  assertContext(ctx);
  const required = ['id', 'objective', 'audienceDefinition', 'senderIdentity', 'senderUserId',
    'permittedContent', 'maxTotal', 'maxPerDay', 'maxTouchesPerRecipient', 'endsAt', 'createdBy'];
  const missing = required.filter((k) => spec[k] === undefined || spec[k] === null || spec[k] === '');
  if (missing.length) {
    throw new Error(`createCampaign requires ${missing.join(', ')}: a campaign missing any of these `
      + 'is a contact list with a name, which is the thing this table exists to refuse');
  }
  const sender = normalizeAddress(spec.senderIdentity);
  if (!isWellFormed(sender)) {
    throw new Error(`createCampaign requires a single well-formed sender address, got '${spec.senderIdentity}'`);
  }

  const row = {
    objective: String(spec.objective),
    audience_definition: spec.audienceDefinition,
    sender_identity: sender,
    sender_user_id: String(spec.senderUserId),
    permitted_content: spec.permittedContent,
    followup_rules: spec.followupRules || {},
    max_total: Number(spec.maxTotal),
    max_per_day: Number(spec.maxPerDay),
    max_touches_per_recipient: Number(spec.maxTouchesPerRecipient),
    min_hours_between_touches: Number(spec.minHoursBetweenTouches ?? 72),
    bounce_rate_threshold: Number(spec.bounceRateThreshold ?? DEFAULT_BOUNCE_RATE),
    complaint_rate_threshold: Number(spec.complaintRateThreshold ?? DEFAULT_COMPLAINT_RATE),
    min_sends_before_rate_check: Number(spec.minSendsBeforeRateCheck ?? DEFAULT_MIN_SAMPLE),
    ends_at: spec.endsAt,
  };

  const res = await q(deps)(
    `INSERT INTO office_campaigns
       (id, company_id, objective, objective_id, audience_definition, sender_identity,
        sender_user_id, permitted_content, content_digest, followup_rules,
        max_total, max_per_day, max_touches_per_recipient, min_hours_between_touches,
        bounce_rate_threshold, complaint_rate_threshold, min_sends_before_rate_check,
        ends_at, terms_digest, status, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'draft',$20)
     RETURNING id, status, content_digest, terms_digest, created_at`,
    [spec.id, ctx.companyId, row.objective, spec.objectiveId || null,
      JSON.stringify(row.audience_definition), row.sender_identity, row.sender_user_id,
      JSON.stringify(row.permitted_content), digestOf(row.permitted_content),
      JSON.stringify(row.followup_rules),
      row.max_total, row.max_per_day, row.max_touches_per_recipient, row.min_hours_between_touches,
      row.bounce_rate_threshold, row.complaint_rate_threshold, row.min_sends_before_rate_check,
      row.ends_at, digestOf(termsOf(row)), String(spec.createdBy)]
  );
  return res.rows[0];
}

/**
 * Turn a draft into a live authorization. Requires an approval id and a named human.
 *
 * Arbitrated by the WHERE clause on `status = 'draft'`, so a second activation of the same
 * campaign matches nothing rather than re-stamping it.
 */
// ── THE AUTHORIZATION THAT ACTIVATES A CAMPAIGN IS BOUND TO THAT CAMPAIGN ──
//
// Founder directive 2026-12-12 §3: "Campaign activation must require an approved authorization
// bound to the exact: Company. Campaign identity and version. Sender identity. Permitted content.
// Recipient scope. Daily and total limits. Contact frequency. Expiration. Applicable operating
// policy. An unrelated approval must never authorize campaign activation."
//
// WHAT WAS WRONG. activateCampaign took an approvalId string and WROTE IT, checking nothing. The
// route in front of it resolved the approval and checked that it existed, was in this company and
// had status 'approved' — and stopped there. So any approved approval of any kind activated any
// campaign: an approved supplier RFQ letter was sufficient authority to start mailing strangers.
// The schema's CHECK requires an approval_id for an active campaign, which made the field look
// load-bearing while nothing tied it to the thing it authorised.
//
// And the check lived in ONE CALLER. A second caller — scripts/check-demand-pipeline-sql.js is
// already one — got no verification at all. A guard that exists in one of two callers is the
// defect class this codebase keeps finding in itself, so it moved here, to the function whose own
// error sentence claims the approval authorises the activation.
//
// WHAT BINDS IT. terms_digest already digests TERMS_FIELDS — objective, audience definition,
// sender identity and user, permitted content, follow-up rules, total and daily limits, touches
// per recipient, hours between touches, the rate thresholds and ends_at — and content_digest
// digests the permitted content on its own. Those two digests ARE the campaign's version, so the
// payload carries them and this function compares them against the row as it stands now.
//
// Campaign terms are immutable today: the only two UPDATEs in this file set status, on activation
// and termination. So "a material change invalidates the previous authorization" is already true
// structurally — a change means a new campaign id with new digests, which cannot match a payload
// bound to the old one. The digests are compared anyway, for the same reason the schema's CHECK
// constraints exist rather than relying on JavaScript: a future UPDATE path, or a psql session,
// would otherwise walk straight past the binding.
const CAMPAIGN_AUTHORIZATION_KIND = 'authorize_campaign';

/**
 * The immutable payload a campaign authorization is approved against.
 *
 * Pure, and exported, so the surface that PREPARES the approval and the function that VERIFIES it
 * build the same object from the same row rather than two hand-written lists that can drift.
 * approval.prepare freezes whatever it is given, so this is the artefact the founder reads and the
 * artefact checked at activation.
 */
function campaignAuthorizationPayload(row, { operatingPolicy = null } = {}) {
  if (!row || !row.id || !row.company_id) {
    throw new Error('campaignAuthorizationPayload requires a campaign row carrying id and company_id');
  }
  return {
    // Company and campaign identity.
    company_id: String(row.company_id),
    campaign_id: String(row.id),
    // Version. Both digests, because permitted content is the half a reader cares most about and
    // terms_digest alone would not say which content was approved.
    terms_digest: String(row.terms_digest),
    content_digest: String(row.content_digest),
    // Named explicitly as well as digested, so the approval is readable by the human approving it.
    // A digest is a binding, not a disclosure.
    sender_identity: row.sender_identity,
    sender_user_id: row.sender_user_id,
    permitted_content: row.permitted_content,
    recipient_scope: row.audience_definition,
    max_total: Number(row.max_total),
    max_per_day: Number(row.max_per_day),
    max_touches_per_recipient: Number(row.max_touches_per_recipient),
    min_hours_between_touches: Number(row.min_hours_between_touches),
    expires_at: row.ends_at instanceof Date ? row.ends_at.toISOString() : String(row.ends_at),
    objective_id: row.objective_id || null,
    // The operating policy under which this campaign may run. Passed in rather than read here:
    // it belongs to the objective, and this module owns campaigns.
    operating_policy: operatingPolicy,
  };
}

function bindingError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * Is `approval` an approved authorization for exactly this campaign as it stands?
 *
 * Returns null when it binds, or a coded Error when it does not. Separated and pure so each
 * refusal can be exercised without a database, and so the reasons are distinguishable: "there is
 * no such approval" and "that approval is about something else" are different failures and a
 * single boolean would have hidden the second one.
 */
function campaignAuthorizationRefusal(campaignRow, approval) {
  if (!approval) {
    return bindingError('no_such_approval',
      'no such approval in this company — an approval id that resolves to nothing is not authorization');
  }
  if (approval.status !== 'approved') {
    return bindingError('approval_not_granted',
      `the authorization is '${approval.status}', not 'approved'`);
  }
  if (approval.action_kind !== CAMPAIGN_AUTHORIZATION_KIND) {
    return bindingError('unrelated_approval',
      `that approval authorises '${approval.action_kind}', not campaign activation. An approved `
      + 'supplier letter is not permission to start a campaign');
  }
  const p = approval.action_payload;
  if (!p || typeof p !== 'object') {
    return bindingError('authorization_payload_unreadable',
      'the authorization carries no readable payload, so what it authorised cannot be established');
  }
  if (String(p.campaign_id) !== String(campaignRow.id)) {
    return bindingError('authorization_for_another_campaign',
      `that authorization is bound to campaign ${p.campaign_id}, not ${campaignRow.id}`);
  }
  if (String(p.company_id) !== String(campaignRow.company_id)) {
    return bindingError('authorization_for_another_company',
      `that authorization is bound to company ${p.company_id}, not ${campaignRow.company_id}`);
  }
  if (String(p.terms_digest) !== String(campaignRow.terms_digest)
      || String(p.content_digest) !== String(campaignRow.content_digest)) {
    return bindingError('campaign_changed_since_authorization',
      'the campaign no longer matches the version that was authorised. A newly approved '
      + 'authorization for the current version is required');
  }
  return null;
}

async function activateCampaign(ctx, { campaignId, activatedBy, approvalId }, deps = {}) {
  assertContext(ctx);
  if (!campaignId) throw new Error('activateCampaign requires a campaignId');
  if (!activatedBy) throw new Error('activateCampaign requires an activator: a campaign nobody activated has no authority behind it');
  if (!approvalId) throw new Error('activateCampaign requires the approvalId that authorises it: access to a contact list is not authorization to send');

  // ── VERIFIED BEFORE ANYTHING IS WRITTEN ──────────────────────────────────
  //
  // office_approvals is a kernel table, so it is read through scope.js like every other kernel
  // read in this repository — never with SQL written here. Injectable through deps for the same
  // reason the query is.
  const row = await getCampaign(ctx, campaignId, deps);
  if (!row) return null;                    // no such campaign: the caller's existing 409 path
  if (row.status !== 'draft') return null;  // already active or terminated: likewise

  const scopeMod = (deps && deps.scope) || require('./scope');
  let approval;
  try {
    approval = await scopeMod.approvalReleaseState(ctx, approvalId, deps);
  } catch (e) {
    // An unverifiable authorization is not an authorization. Fail closed and SAY it was
    // unreadable, rather than reporting it as absent — those send a reader to different places.
    throw bindingError('authorization_unreadable',
      `the authorization could not be read, so it could not be verified: ${e && e.message ? e.message : e}`);
  }
  const refusal = campaignAuthorizationRefusal(row, approval);
  if (refusal) throw refusal;

  const res = await q(deps)(
    `UPDATE office_campaigns
        SET status = 'active', activated_by = $3, activated_at = NOW(), approval_id = $4
      WHERE company_id = $1 AND id = $2 AND status = 'draft'
      RETURNING id, status, activated_at`,
    [ctx.companyId, campaignId, activatedBy, approvalId]
  );
  if (!res.rows[0]) return null;
  await recordEvent(ctx, { campaignId, eventType: 'activation', recordedBy: activatedBy,
    detail: { approval_id: approvalId } }, deps);
  return res.rows[0];
}

// List this company's campaigns. Here rather than in a route because THIS MODULE IS THE SINGLE
// ACCESSOR OF ITS OWN FOUR TABLES — its own test asserts that, and it caught a mandate route
// reading office_campaigns directly. The predicate `company_id = $1` is written here precisely so
// callers never write it and never see the table name.
async function listCampaigns(ctx, { limit = 50 } = {}, deps = {}) {
  assertContext(ctx);
  const n = Math.max(1, Math.min(200, Math.floor(Number(limit)) || 50));
  const res = await q(deps)(
    `SELECT id, objective, objective_id, status, sender_identity, sender_user_id,
            permitted_content, content_digest, max_total, max_per_day, max_touches_per_recipient,
            min_hours_between_touches, bounce_rate_threshold, complaint_rate_threshold,
            ends_at, created_by, created_at, activated_by, activated_at, approval_id,
            terminated_by, terminated_at, terminate_reason
       FROM office_campaigns WHERE company_id = $1 ORDER BY created_at DESC LIMIT ${n}`,
    [ctx.companyId]
  );
  return res.rows;
}

/**
 * The one ACTIVE campaign for this company, or an explicit refusal naming why there isn't one.
 *
 * ── WHY THIS REFUSES RATHER THAN PICKING ────────────────────────────────────
 *
 * An unattended agent needs an unambiguous answer to "under whose authority am I preparing this
 * send". Zero active campaigns means nobody has authorized any sending at all, and the honest
 * response is to stop. TWO means a machine would be choosing which of the founder's
 * authorizations to act under — different sender identity, different permitted content, different
 * volume caps — and that choice is the founder's, not the pipeline's. Picking the newest would be
 * a default masquerading as a decision, which is the same shape as the slug default that
 * context.js refuses for company resolution.
 *
 * Mirrors commercial-manager.resolveSoleCompanyForAgent deliberately, so the two reasons an
 * autonomous run can decline to proceed read the same way in a log.
 */
async function resolveSoleActiveCampaign(ctx, deps = {}) {
  assertContext(ctx);
  const rows = await listCampaigns(ctx, { limit: 200 }, deps);
  const active = rows.filter((c) => c.status === 'active');

  if (!active.length) {
    const other = rows.length
      ? ` ${rows.length} campaign(s) exist, none active: ${rows.map((c) => `${c.id}=${c.status}`).join(', ')}.`
      : ' No campaign has been created for this company.';
    return { campaign: null, refusal: 'no_active_campaign',
      detail: 'a campaign is the authorization to send, and no active one exists.' + other };
  }
  if (active.length > 1) {
    return { campaign: null, refusal: 'ambiguous_active_campaigns',
      candidates: active.map((c) => c.id),
      detail: `${active.length} campaigns are active. Which authorization a send happens under is `
        + 'the founder\'s choice, not this run\'s — terminate or let the others lapse first.' };
  }
  return { campaign: active[0], refusal: null };
}

async function getCampaign(ctx, campaignId, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT id, company_id, objective, objective_id, audience_definition, sender_identity,
            sender_user_id, permitted_content, content_digest, followup_rules,
            max_total, max_per_day, max_touches_per_recipient, min_hours_between_touches,
            bounce_rate_threshold, complaint_rate_threshold, min_sends_before_rate_check,
            ends_at, terms_digest, status, created_by, created_at, activated_by, activated_at,
            approval_id, terminated_by, terminated_at, terminate_reason
       FROM office_campaigns WHERE company_id = $1 AND id = $2`,
    [ctx.companyId, campaignId]
  );
  return res.rows[0] || null;
}

async function recordEvent(ctx, { campaignId = null, address = null, eventType, detail = {}, recordedBy }, deps = {}) {
  assertContext(ctx);
  if (!EVENT_TYPES.includes(eventType)) throw new Error(`unknown campaign event type: ${eventType}`);
  if (!recordedBy) throw new Error('recordEvent requires recordedBy: an event with no author is not evidence');
  const res = await q(deps)(
    `INSERT INTO office_campaign_events (company_id, campaign_id, address, event_type, detail, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, event_type, at`,
    [ctx.companyId, campaignId, address ? normalizeAddress(address) : null, eventType,
      JSON.stringify(detail || {}), String(recordedBy)]
  );
  return res.rows[0];
}

// ── SUPPRESSION AND UNSUBSCRIBE ──────────────────────────────────────────────

async function suppress(ctx, { address, reason, note = null, originCampaignId = null, recordedBy }, deps = {}) {
  assertContext(ctx);
  if (!SUPPRESSION_REASONS.includes(reason)) {
    throw new Error(`unknown suppression reason '${reason}': the set is closed so that a suppression `
      + `is always defensible — one of ${SUPPRESSION_REASONS.join(', ')}`);
  }
  if (!recordedBy) throw new Error('suppress requires recordedBy');
  const addr = normalizeAddress(address);
  if (!isWellFormed(addr)) throw new Error(`suppress requires a single well-formed address, got '${address}'`);
  if (reason === 'manual' && (!note || String(note).trim().length < 8)) {
    throw new Error('a manual suppression requires a note: a row nobody can account for later is '
      + 'worth little more than no row');
  }
  const res = await q(deps)(
    `INSERT INTO office_campaign_suppressions
       (company_id, address, reason, note, origin_campaign_id, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, address, reason, recorded_at`,
    [ctx.companyId, addr, reason, note, originCampaignId, String(recordedBy)]
  );
  return res.rows[0];
}

/**
 * A person has asked not to be contacted. DURABLE, and GLOBAL to the company.
 *
 * `campaignId` records which campaign the request arrived through. It does NOT scope the
 * suppression: somebody who unsubscribes from one campaign has not consented to the next, and an
 * unsubscribe honoured once and then lapsing is worse than none, because it looks like compliance.
 *
 * The suppression row is written BEFORE the event row, deliberately. A crash between them leaves
 * the address suppressed with no audit line, which is recoverable; the other order leaves an audit
 * line saying somebody unsubscribed and a system that will mail them again.
 */
async function unsubscribe(ctx, { address, campaignId = null, recordedBy = 'recipient' }, deps = {}) {
  assertContext(ctx);
  const row = await suppress(ctx, { address, reason: 'unsubscribed',
    originCampaignId: campaignId, recordedBy }, deps);
  try {
    await recordEvent(ctx, { campaignId, address, eventType: 'unsubscribe', recordedBy,
      detail: { suppression_id: row.id } }, deps);
  } catch (e) {
    // The audit line failing must not undo the suppression, and must not be reported as success.
    return { ...row, event_recorded: false, event_error: e && e.message };
  }
  return { ...row, event_recorded: true };
}

/**
 * Is this address suppressed? FAILS CLOSED.
 *
 * Returns { suppressed:boolean } or { readable:false } — and a caller that cannot tell the
 * difference is why this returns a shape rather than a boolean. An unreadable suppression list is
 * an unestablished consent.
 */
async function suppressionState(ctx, address, deps = {}) {
  assertContext(ctx);
  const addr = normalizeAddress(address);
  if (!isWellFormed(addr)) {
    // Phrased without "we cannot". src/lib/office/capability-phrasing.test.js bans that shape in
    // text a person reads — it exists because a module once told the board "Abiozen holds NO
    // verified certification of any kind", and the control is keyed on the phrase rather than on
    // the subject. It fired on this line, which is about parsing an address rather than about the
    // company. Reworded rather than exempted: a refusal that says what the RECORD shows is the
    // owner's instruction, and "unreadable against the suppression list" says it more precisely
    // anyway.
    return { readable: true, suppressed: true, reason: 'address_unparseable',
      detail: `'${address}' is not a single well-formed address, so it cannot be matched against `
        + 'the suppression list and is treated as suppressed' };
  }
  try {
    const res = await q(deps)(
      `SELECT reason, recorded_at FROM office_campaign_suppressions
        WHERE company_id = $1 AND address = $2 ORDER BY recorded_at LIMIT 1`,
      [ctx.companyId, addr]
    );
    const hit = res.rows[0];
    return hit
      ? { readable: true, suppressed: true, reason: hit.reason, since: hit.recorded_at }
      : { readable: true, suppressed: false };
  } catch (e) {
    return { readable: false, suppressed: true, reason: 'suppression_unreadable',
      detail: `the suppression list could not be read (${e && e.message}); refusing, because an `
        + 'unreadable record of who asked not to be contacted is not permission to contact them' };
  }
}

// ── BOUNCES, COMPLAINTS AND AUTOMATIC TERMINATION ────────────────────────────

/**
 * Record a bounce. A HARD bounce also suppresses the address.
 *
 * The suppression is written first for the same reason unsubscribe writes it first: the direction
 * to fail in is "suppressed with no audit line", not "audit line and still mailing them".
 */
async function recordBounce(ctx, { address, campaignId = null, hard = true, detail = {}, recordedBy = 'bounce-scan' }, deps = {}) {
  assertContext(ctx);
  let suppression = null;
  if (hard) {
    suppression = await suppress(ctx, { address, reason: 'bounced_hard',
      originCampaignId: campaignId, recordedBy }, deps);
  }
  await recordEvent(ctx, { campaignId, address, eventType: 'bounce', recordedBy,
    detail: { ...detail, hard: !!hard } }, deps);
  const enforced = campaignId ? await enforceRateThresholds(ctx, { campaignId, recordedBy }, deps) : null;
  return { suppressed: !!suppression, enforcement: enforced };
}

async function recordComplaint(ctx, { address, campaignId = null, detail = {}, recordedBy = 'complaint-feed' }, deps = {}) {
  assertContext(ctx);
  const suppression = await suppress(ctx, { address, reason: 'complained',
    originCampaignId: campaignId, recordedBy }, deps);
  await recordEvent(ctx, { campaignId, address, eventType: 'complaint', recordedBy, detail }, deps);
  const enforced = campaignId ? await enforceRateThresholds(ctx, { campaignId, recordedBy }, deps) : null;
  return { suppressed: !!suppression, enforcement: enforced };
}

/** Sends, bounces and complaints for one campaign. One statement, company-scoped. */
async function campaignStats(ctx, campaignId, deps = {}) {
  assertContext(ctx);
  const res = await q(deps)(
    `SELECT
       (SELECT COUNT(*)::int FROM office_campaign_sends s
          WHERE s.company_id = $1 AND s.campaign_id = $2) AS sends,
       (SELECT COUNT(*)::int FROM office_campaign_events e
          WHERE e.company_id = $1 AND e.campaign_id = $2 AND e.event_type = 'bounce') AS bounces,
       (SELECT COUNT(*)::int FROM office_campaign_events e
          WHERE e.company_id = $1 AND e.campaign_id = $2 AND e.event_type = 'complaint') AS complaints,
       (SELECT COUNT(*)::int FROM office_campaign_events e
          WHERE e.company_id = $1 AND e.campaign_id = $2 AND e.event_type = 'unsubscribe') AS unsubscribes`,
    [ctx.companyId, campaignId]
  );
  return res.rows[0];
}

/**
 * Terminate the campaign if its bounce or complaint rate is over its declared threshold.
 *
 * Called from recordBounce and recordComplaint — a new bounce is what moves the rate, so that is
 * where the decision belongs. evaluateSendEligibility checks the same rates and REFUSES without
 * writing, so a breach that happened while nothing was being recorded still stops the next send.
 *
 * The minimum sample is enforced before the rate is even computed. Without it the first bounce of
 * a campaign is a 100% bounce rate, and the campaign terminates on n=1.
 *
 * NOT ATOMIC, and stated as such: between the stats read and the UPDATE another send may be
 * claimed. The consequence is bounded — one further message — and the alternative is holding a
 * lock across an external feed's write path.
 */
async function enforceRateThresholds(ctx, { campaignId, recordedBy = 'rate-guard' }, deps = {}) {
  assertContext(ctx);
  const campaign = await getCampaign(ctx, campaignId, deps);
  if (!campaign) return { terminated: false, reason: 'no_such_campaign' };
  if (campaign.status !== 'active' && campaign.status !== 'paused') {
    return { terminated: false, reason: `campaign_is_${campaign.status}` };
  }
  const s = await campaignStats(ctx, campaignId, deps);
  if (s.sends < Number(campaign.min_sends_before_rate_check)) {
    return { terminated: false, reason: 'below_minimum_sample', sends: s.sends,
      min_sample: Number(campaign.min_sends_before_rate_check) };
  }
  const bounceRate = s.bounces / s.sends;
  const complaintRate = s.complaints / s.sends;
  const breaches = [];
  if (bounceRate > Number(campaign.bounce_rate_threshold)) {
    breaches.push(`bounce rate ${(bounceRate * 100).toFixed(2)}% over ${(Number(campaign.bounce_rate_threshold) * 100).toFixed(2)}%`);
  }
  if (complaintRate > Number(campaign.complaint_rate_threshold)) {
    breaches.push(`complaint rate ${(complaintRate * 100).toFixed(3)}% over ${(Number(campaign.complaint_rate_threshold) * 100).toFixed(3)}%`);
  }
  if (!breaches.length) return { terminated: false, reason: 'within_thresholds', bounceRate, complaintRate };

  const reason = `automatic termination: ${breaches.join('; ')} after ${s.sends} sends`;
  const out = await terminateCampaign(ctx, { campaignId, terminatedBy: recordedBy, reason }, deps);
  return { terminated: !!out, reason, bounceRate, complaintRate, sends: s.sends };
}

/**
 * Stop a campaign. The termination is RECORDED — status, actor, reason and an event row.
 *
 * Arbitrated on the current status, so a second termination matches nothing rather than
 * overwriting the first reason with a later one.
 */
async function terminateCampaign(ctx, { campaignId, terminatedBy, reason }, deps = {}) {
  assertContext(ctx);
  if (!terminatedBy) throw new Error('terminateCampaign requires an actor');
  if (!reason || String(reason).trim().length < 12) {
    throw new Error('terminateCampaign requires a durable reason: a stopped campaign nobody can '
      + 'account for later is worth little more than no record');
  }
  const res = await q(deps)(
    `UPDATE office_campaigns
        SET status = 'terminated', terminated_by = $3, terminated_at = NOW(), terminate_reason = $4
      WHERE company_id = $1 AND id = $2 AND status IN ('draft','active','paused')
      RETURNING id, status, terminated_at, terminate_reason`,
    [ctx.companyId, campaignId, terminatedBy, String(reason).trim()]
  );
  if (!res.rows[0]) return null;
  await recordEvent(ctx, { campaignId, eventType: 'termination', recordedBy: terminatedBy,
    detail: { reason: String(reason).trim() } }, deps);
  return res.rows[0];
}

// ── THE AUDIENCE IS BUILT HERE. IT IS NOT AUTHORIZATION TO SEND. ─────────────
//
// Returned explicitly as `{ authorizes_sending: false }`, because the whole defect class this
// module exists for is a list being treated as a licence. Every address still has to pass
// evaluateSendEligibility at the moment of sending.
//
// Suppression is applied here too — as a COURTESY, to keep an obviously dead list short. It is
// not the control. The control is the send-time read, and there is a test proving a send is
// refused for an address suppressed after this ran.
async function buildAudience(ctx, { campaignId, addresses }, deps = {}) {
  assertContext(ctx);
  const list = (Array.isArray(addresses) ? addresses : [addresses])
    .map(normalizeAddress).filter((a) => isWellFormed(a));
  const unique = [...new Set(list)];
  const kept = [];
  const dropped = [];
  for (const a of unique) {
    const st = await suppressionState(ctx, a, deps);
    if (st.suppressed) dropped.push({ address: a, reason: st.reason });
    else kept.push(a);
  }
  return {
    campaignId,
    authorizes_sending: false,
    built_at: new Date(clock(deps)).toISOString(),
    addresses: kept,
    dropped,
    note: 'A built audience is not an authorization. Suppression, frequency and volume are '
      + 'decided at send time by evaluateSendEligibility, because a list built today and sent on '
      + 'Thursday mails everyone who unsubscribed on Tuesday.',
  };
}

// ── THE SEND-TIME DECISION ───────────────────────────────────────────────────

/**
 * May this address be mailed for this campaign, right now?
 *
 * Returns { eligible:true, ... } or { eligible:false, reason, detail }. NEVER THROWS for a
 * refusal — a caller in the middle of a batch that treated an exception as the only failure mode
 * would read a refusal as a send. An unresolved context still throws, because that is a
 * programming error and not an ineligible recipient.
 */
async function evaluateSendEligibility(ctx, { campaignId, address, contentDigest = null, now = null } = {}, deps = {}) {
  assertContext(ctx);
  if (!campaignId) return no('no_campaign', 'a send must name the campaign that authorises it');
  const addr = normalizeAddress(address);
  if (!isWellFormed(addr)) return no('address_unparseable', `'${address}' is not a single well-formed address`);
  const at = now ? new Date(now) : new Date(clock(deps));

  let campaign;
  try {
    campaign = await getCampaign(ctx, campaignId, deps);
  } catch (e) {
    return no('campaign_unreadable', `campaign ${campaignId} could not be read (${e && e.message})`);
  }
  if (!campaign) return no('no_such_campaign', `no campaign ${campaignId} exists for this company`);
  if (campaign.status !== 'active') {
    return no(`campaign_${campaign.status}`,
      `campaign ${campaignId} is '${campaign.status}'; only an active campaign authorises a send`
      + (campaign.terminate_reason ? ` — ${campaign.terminate_reason}` : ''));
  }
  const endsAt = new Date(campaign.ends_at);
  if (!Number.isFinite(endsAt.getTime())) {
    return no('campaign_end_unreadable', `campaign ${campaignId} records an unreadable ends_at`);
  }
  if (at.getTime() >= endsAt.getTime()) {
    return no('campaign_expired',
      `campaign ${campaignId} ended ${campaign.ends_at}; an expired campaign is a historical record`);
  }

  // The content a caller proposes must be the content that was authorised. A campaign whose
  // permitted content is approved and whose sends are arbitrary is a campaign in name only.
  if (!contentDigest) {
    return no('content_digest_required',
      `campaign ${campaignId} authorises specific content (digest ${campaign.content_digest}); a send `
      + 'presented without a digest of what it is about to say cannot be checked against it');
  }
  if (contentDigest !== campaign.content_digest) {
    return no('content_not_permitted',
      `campaign ${campaignId} authorises content ${campaign.content_digest}; this send carries `
      + `${contentDigest}`);
  }

  // ── SUPPRESSION, READ NOW. This is the point of the module. ──────────────
  const sup = await suppressionState(ctx, addr, deps);
  if (!sup.readable) return no(sup.reason, sup.detail);
  if (sup.suppressed) {
    return no('suppressed', `${addr} is suppressed (${sup.reason}${sup.since ? ` since ${sup.since}` : ''})`,
      { suppression_reason: sup.reason });
  }

  // ── FREQUENCY. Per recipient on this campaign, and across every campaign. ─
  let freq;
  try {
    freq = (await q(deps)(
      `SELECT
         (SELECT COUNT(*)::int FROM office_campaign_sends s
            WHERE s.company_id = $1 AND s.campaign_id = $2 AND s.address = $3) AS touches,
         (SELECT MAX(s.at) FROM office_campaign_sends s
            WHERE s.company_id = $1 AND s.address = $3) AS last_touch_any_campaign,
         (SELECT COUNT(*)::int FROM office_campaign_sends s
            WHERE s.company_id = $1 AND s.campaign_id = $2
              AND s.day_key = ($4::timestamptz AT TIME ZONE 'UTC')::date) AS sent_today,
         (SELECT COUNT(*)::int FROM office_campaign_sends s
            WHERE s.company_id = $1 AND s.campaign_id = $2) AS sent_total`,
      [ctx.companyId, campaignId, addr, at.toISOString()]
    )).rows[0];
  } catch (e) {
    return no('send_history_unreadable',
      `the send history could not be read (${e && e.message}); a frequency cap that cannot be `
      + 'evaluated is not a cap');
  }

  if (freq.touches >= Number(campaign.max_touches_per_recipient)) {
    return no('recipient_touch_cap',
      `${addr} has had ${freq.touches} touch(es) on campaign ${campaignId}, at the limit of `
      + `${campaign.max_touches_per_recipient}`);
  }
  // Cross-campaign on purpose. A per-campaign interval lets five campaigns each mail the same
  // person once a day and call it a frequency cap.
  if (freq.last_touch_any_campaign && Number(campaign.min_hours_between_touches) > 0) {
    const hours = (at.getTime() - new Date(freq.last_touch_any_campaign).getTime()) / 3600000;
    if (hours < Number(campaign.min_hours_between_touches)) {
      return no('too_soon_since_last_touch',
        `${addr} was last contacted ${hours.toFixed(1)}h ago, inside the `
        + `${campaign.min_hours_between_touches}h minimum — counted across EVERY campaign for this `
        + 'company, not just this one');
    }
  }
  if (freq.sent_today >= Number(campaign.max_per_day)) {
    return no('daily_volume_cap',
      `campaign ${campaignId} has sent ${freq.sent_today} today, at its limit of ${campaign.max_per_day}`);
  }
  if (freq.sent_total >= Number(campaign.max_total)) {
    return no('total_volume_cap',
      `campaign ${campaignId} has sent ${freq.sent_total}, at its limit of ${campaign.max_total}`);
  }

  // ── THE RATE THRESHOLDS, CHECKED WITHOUT WRITING ──────────────────────────
  let stats;
  try {
    stats = await campaignStats(ctx, campaignId, deps);
  } catch (e) {
    return no('campaign_stats_unreadable',
      `the campaign's bounce and complaint counts could not be read (${e && e.message}); a `
      + 'termination condition that cannot be evaluated is not a condition');
  }
  if (stats.sends >= Number(campaign.min_sends_before_rate_check)) {
    const bounceRate = stats.bounces / stats.sends;
    const complaintRate = stats.complaints / stats.sends;
    if (bounceRate > Number(campaign.bounce_rate_threshold)) {
      return no('bounce_rate_breached',
        `bounce rate ${(bounceRate * 100).toFixed(2)}% is over the declared `
        + `${(Number(campaign.bounce_rate_threshold) * 100).toFixed(2)}%; the campaign should be `
        + 'terminated and this send is refused meanwhile');
    }
    if (complaintRate > Number(campaign.complaint_rate_threshold)) {
      return no('complaint_rate_breached',
        `complaint rate ${(complaintRate * 100).toFixed(3)}% is over the declared `
        + `${(Number(campaign.complaint_rate_threshold) * 100).toFixed(3)}%`);
    }
  }

  return {
    eligible: true,
    reason: 'within_campaign_authorization',
    campaignId,
    address: addr,
    senderIdentity: campaign.sender_identity,
    nextTouchNo: freq.touches + 1,
    sentToday: freq.sent_today,
    sentTotal: freq.sent_total,
  };
}

/**
 * Claim the send slot. THE ONLY WAY A CAMPAIGN SEND IS COUNTED.
 *
 * One statement. The three sequence numbers are computed inside it and each is UNIQUE, so two
 * concurrent senders compute the same number and the database refuses one — which is what makes
 * the caps caps rather than suggestions. The caps are re-checked in the same statement's WHERE, so
 * a slot cannot be taken past a limit even if eligibility was evaluated a minute ago.
 *
 * Returns { recorded:true, ... } or { recorded:false, reason }. A caller that transmits without a
 * recorded slot is sending an uncounted message; the slot is deliberately claimed BEFORE the
 * transport, so a crash between them is a spent slot rather than an unrecorded send.
 */
async function recordSend(ctx, { campaignId, address, claimedBy, approvalId = null,
  contentDigest = null, now = null } = {}, deps = {}) {
  assertContext(ctx);
  if (!campaignId) return { recorded: false, reason: 'no_campaign' };
  if (!claimedBy) return { recorded: false, reason: 'no_claiming_actor' };
  const addr = normalizeAddress(address);
  if (!isWellFormed(addr)) return { recorded: false, reason: 'address_unparseable' };
  const at = now ? new Date(now) : new Date(clock(deps));

  // ── WHY THIS RETRIES, AND WHY A LOCK WOULD NOT HAVE WORKED ────────────────
  //
  // The allocation below counts committed rows and adds one. Under READ COMMITTED, concurrent
  // callers all take their snapshot at statement start, so three claims for the same recipient all
  // read zero sends, all compute "touch_no = 1", and the unique index admits exactly ONE. The other
  // two come back as a duplicate key.
  //
  // The cap was therefore enforced BY COLLISION. That is safe in the over-send direction — it can
  // never exceed the cap — but it also discards claims that were entirely legitimate: with a
  // two-touch cap, two concurrent senders are both permitted, and only one was recorded. The
  // operational acceptance states the property as "the sequence numbers are allocated without
  // collision and the cap is never exceeded, however many callers race", and allocation by
  // collision does not meet the first half.
  //
  // This went unnoticed because the outcome depends on commit timing rather than on logic: the same
  // acceptance passed three runs in a row on one build and failed consistently on another, with
  // this function byte-identical in both. A test whose verdict is decided by scheduling is not
  // evidence that the allocation serialises.
  //
  // SELECT ... FOR UPDATE on the campaign row was the obvious fix and it is the wrong one. In
  // READ COMMITTED, a statement that blocks on a row lock re-reads THE LOCKED ROW against a newer
  // snapshot when the lock clears, but every other subquery in that statement keeps the snapshot
  // taken at statement start. The three COUNT(*) reads would still see the pre-lock view, so the
  // claims would serialise and then allocate the same number anyway — a lock that looks like a fix
  // and changes nothing.
  //
  // A fresh STATEMENT is what gets a fresh snapshot, so a collision is retried instead. The retry
  // is safe because a unique violation means nothing was written: there is no partial row to undo
  // and no send to double-count. The cap is untouched — it is still the three "<=" tests in the
  // WHERE clause below that bound every attempt, so a retry that would exceed the cap inserts no
  // row and is refused as slot_refused, by the cap, exactly as a first attempt would be.
  //
  // Bounded on purpose. An unbounded loop under heavy contention would be a different fault, and
  // exhausting the attempts returns the same slot_taken_concurrently this function has always
  // returned, so the caller's contract does not change.
  const MAX_CLAIM_ATTEMPTS = 4;
  let collisions = 0;

  for (let attempt = 1; attempt <= MAX_CLAIM_ATTEMPTS; attempt += 1) {
  try {
    const res = await q(deps)(
      `WITH c AS (
         SELECT max_total, max_per_day, max_touches_per_recipient, content_digest
           FROM office_campaigns
          WHERE company_id = $1 AND id = $2 AND status = 'active' AND ends_at > $6::timestamptz
       ),
       n AS (
         SELECT
           (SELECT COUNT(*)::int FROM office_campaign_sends s
              WHERE s.company_id = $1 AND s.campaign_id = $2 AND s.address = $3) + 1 AS touch_no,
           (SELECT COUNT(*)::int FROM office_campaign_sends s
              WHERE s.company_id = $1 AND s.campaign_id = $2
                AND s.day_key = ($6::timestamptz AT TIME ZONE 'UTC')::date) + 1 AS day_seq,
           (SELECT COUNT(*)::int FROM office_campaign_sends s
              WHERE s.company_id = $1 AND s.campaign_id = $2) + 1 AS total_seq
       )
       INSERT INTO office_campaign_sends
         (company_id, campaign_id, address, touch_no, day_key, day_seq, total_seq,
          approval_id, content_digest, claimed_by, at)
       -- ── EVERY TEXT PARAMETER IS CAST, AND WHY ──────────────────────────
       -- This statement could NEVER run. Postgres answered
       -- "could not determine data type of parameter $5" for every call — with an approval id,
       -- without one, and with both null — so recordSend has never recorded a send against a real
       -- database. The "$5 IS NOT NULL" test is where it comes from: it tells the planner nothing
       -- about the parameter's type, and in a data-modifying CTE the INSERT target list does not
       -- resolve it either.
       --
       -- It survived because every test of this function stubs the query — they assert the SQL this
       -- module SENDS, and Postgres is what ACCEPTS it — and no DB-backed checker called it. The
       -- Cloud Office operational acceptance was its first real caller, on 2026-12-12.
       --
       -- The casts are semantically identical: approval_id, content_digest and claimed_by are all
       -- TEXT. What they remove is the dependence on inference.
       SELECT $1, $2, $3, n.touch_no, ($6::timestamptz AT TIME ZONE 'UTC')::date,
              n.day_seq, n.total_seq, $4::text, $5::text, $7::text, $6::timestamptz
         FROM c, n
        WHERE n.touch_no  <= c.max_touches_per_recipient
          AND n.day_seq   <= c.max_per_day
          AND n.total_seq <= c.max_total
          AND $5::text IS NOT NULL AND $5::text = c.content_digest
          AND NOT EXISTS (
            SELECT 1 FROM office_campaign_suppressions sup
             WHERE sup.company_id = $1 AND sup.address = $3)
       RETURNING id, touch_no, day_seq, total_seq, at`,
      [ctx.companyId, campaignId, addr, approvalId, contentDigest, at.toISOString(), String(claimedBy)]
    );
    if (!res.rows[0]) {
      // Zero rows has several causes and they are not alike, so the caller is told to ask rather
      // than being handed a guess. evaluateSendEligibility is the function that names the cause.
      return { recorded: false, reason: 'slot_refused',
        detail: 'the campaign is not active, has expired, is at a cap, carries different permitted '
          + 'content, or the address is suppressed. evaluateSendEligibility names which.' };
    }
    return { recorded: true, ...res.rows[0], attempts: attempt };
  } catch (e) {
    if (/duplicate key|unique constraint/i.test(e.message || '')) {
      // Another caller took this sequence number. Nothing was written, so the next attempt reads a
      // committed view and allocates the NEXT number — or is refused by the cap, which is the same
      // refusal a first attempt would have received. Falling through to the next iteration.
      collisions += 1;
      continue;
    }
    return { recorded: false, reason: 'slot_unrecordable', detail: e && e.message };
  }
  }

  // Every attempt collided. Same reason and the same caller contract as before the retry existed:
  // under this much contention the honest answer is that the slot was taken, not that the send was
  // refused on its merits.
  return { recorded: false, reason: 'slot_taken_concurrently',
    detail: `another sender claimed this sequence number first; the cap held `
      + `(${collisions} collision(s) over ${MAX_CLAIM_ATTEMPTS} attempts)` };
}

// ── COUNTS, FOR THE FOUNDER'S BRIEFING ──────────────────────────────────────
//
// This module is the SINGLE accessor of its four tables, and campaign.test.js enforces that by
// sweeping src, scripts and public for any other file naming them in SQL. office/briefing.js needed
// campaign totals and queried `office_campaigns` and `office_campaign_sends` directly, which that
// sweep caught immediately.
//
// The accessor is the fix rather than dropping the metrics: a briefing with no campaign numbers
// would be answering §7 with a gap, and a second module reading these tables is how the ownership
// this test protects decays. Read-only, company-scoped by equality, and it throws rather than
// returning zeros — the caller classifies an unreadable count as unknown, which is not the same
// thing as none.
async function campaignCounts(ctx, deps = {}) {
  assertContext(ctx);
  const query = q(deps);
  const prepared = await query(
    `SELECT COUNT(*)::int AS n FROM office_campaigns WHERE company_id = $1`, [ctx.companyId]);
  const active = await query(
    `SELECT COUNT(*)::int AS n FROM office_campaigns WHERE company_id = $1 AND status = 'active'`,
    [ctx.companyId]);
  const sends = await query(
    `SELECT COUNT(*)::int AS n FROM office_campaign_sends WHERE company_id = $1`, [ctx.companyId]);
  const suppressed = await query(
    `SELECT COUNT(*)::int AS n FROM office_campaign_suppressions WHERE company_id = $1`,
    [ctx.companyId]);
  return {
    prepared: prepared.rows[0].n,
    active: active.rows[0].n,
    // A send row is a TRANSMISSION, which is the number the founder asked for by name.
    sends: sends.rows[0].n,
    suppressed: suppressed.rows[0].n,
  };
}

module.exports = {
  STATUSES, SUPPRESSION_REASONS, EVENT_TYPES, TERMS_FIELDS, DDL,
  DEFAULT_BOUNCE_RATE, DEFAULT_COMPLAINT_RATE, DEFAULT_MIN_SAMPLE,
  campaignCounts,
  migrateCampaigns, digestOf, termsOf, canonical,
  createCampaign, activateCampaign, getCampaign, listCampaigns, resolveSoleActiveCampaign, terminateCampaign,
  CAMPAIGN_AUTHORIZATION_KIND, campaignAuthorizationPayload, campaignAuthorizationRefusal,
  suppress, unsubscribe, suppressionState,
  recordBounce, recordComplaint, campaignStats, enforceRateThresholds, recordEvent,
  buildAudience, evaluateSendEligibility, recordSend,
};
