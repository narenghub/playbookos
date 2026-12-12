// Governed prospect-outreach release.
//
// The order is the safety property, so these tests assert WHEN each control runs and not merely
// that it exists. A refusal before the approval claim leaves a human's decision still usable; the
// same refusal after it spends that decision. Two tests therefore check `release` was NOT called,
// which is a stronger statement than checking the return value.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const HERE = __dirname;
const APPROVAL = require.resolve(path.join(HERE, '../../office/approval'));
const CAMPAIGN = require.resolve(path.join(HERE, '../../office/campaign'));
const SCOPE = require.resolve(path.join(HERE, '../../office/scope'));
const RECIPIENTS = require.resolve(path.join(HERE, '../../office/recipient-verification'));
const AUTONOMY = require.resolve(path.join(HERE, '../../autonomy'));

const LEDGER = require('../../outbound/ledger');

const NOW = new Date(Date.UTC(2026, 11, 11, 21, 0, 0));
const APPROVED_AT = new Date(Date.UTC(2026, 11, 11, 20, 30, 0)).toISOString();

const HTML = 'Dear Dana,<br>\nWe supply the API in NCT0001.';
const BASE = {
  to: 'dana.reyes@northwind.com',
  subject: 'Regulatory support for NCT0001',
  body: 'Dear Dana,\nWe supply the API in NCT0001.',
  html: HTML,
  from: 'naren@abiozen.com',
  signed_by_email: 'naren@abiozen.com',
  signed_by_user_id: 'u-naren',
  campaign_id: 'camp-1',
  campaign_content_digest: 'campdigest00000000000000000000aa',
  research_contact_id: 'rc-1',
  research_organization_id: 'rg-1',
  study_id: 'st-1',
  nct_id: 'NCT0001',
  transport_digest: LEDGER.digestOf({ to: 'dana.reyes@northwind.com', subject: 'Regulatory support for NCT0001', html: HTML }),
};

const state = {};
function reset(over = {}) {
  Object.assign(state, {
    stop: null, stopThrows: null,
    storedPayload: { ...BASE }, storedMissing: null,
    verify: { verified: true, address: 'dana.reyes@northwind.com' },
    verifyThrows: null,
    probe: { eligible: true }, eligAfter: null, eligThrows: null,
    release: null,            // null → built from storedPayload
    releaseRefusal: null,
    slot: { recorded: true, id: 'send-1', touch_no: 1 },
    slotThrows: null,
    calls: [],
  }, over);
}

function install(mod, exports) {
  require.cache[mod] = { id: mod, filename: mod, loaded: true, exports };
}

install(AUTONOMY, {
  registerScopes: () => {},
  checkStopped: async (scopes, opts) => {
    state.calls.push({ fn: 'checkStopped', consequential: opts && opts.consequential, scopes });
    if (state.stopThrows) throw state.stopThrows;
    return state.stop;
  },
  recordRefusal: () => { state.calls.push({ fn: 'recordRefusal' }); },
});

install(SCOPE, {
  approvalReleaseState: async () => {
    state.calls.push({ fn: 'approvalReleaseState' });
    if (state.storedMissing) return null;
    return { status: 'approved', action_payload: state.storedPayload };
  },
});

install(RECIPIENTS, {
  verifyRecipients: async (ctx, args) => {
    state.calls.push({ fn: 'verifyRecipients', payloadTo: args.payload && args.payload.to });
    if (state.verifyThrows) throw state.verifyThrows;
    return state.verify;
  },
});

install(CAMPAIGN, {
  evaluateSendEligibility: async (ctx, args) => {
    const n = state.calls.filter((c) => c.fn === 'evaluateSendEligibility').length;
    state.calls.push({ fn: 'evaluateSendEligibility', digest: args.contentDigest, address: args.address });
    if (state.eligThrows) throw state.eligThrows;
    // The second evaluation is the authoritative one, so it can be made to differ.
    if (n === 1 && state.eligAfter) return state.eligAfter;
    return state.probe;
  },
  recordSend: async (ctx, args) => {
    state.calls.push({ fn: 'recordSend', approvalId: args.approvalId, digest: args.contentDigest, claimedBy: args.claimedBy });
    if (state.slotThrows) throw state.slotThrows;
    return state.slot;
  },
});

install(APPROVAL, {
  release: async (ctx, args) => {
    state.calls.push({ fn: 'release', approvalId: args.approvalId, consequential: args.consequential });
    if (state.releaseRefusal) return { released: false, ...state.releaseRefusal };
    return state.release || { released: true, actionPayload: state.storedPayload, approvedAt: APPROVED_AT };
  },
  prepare: async () => ({ approvalId: 'x', status: 'pending' }),
});

const REL = require('./outreach-release');

const ctx = Object.freeze({ companyId: 'co-1', objectiveId: 'ob-1', runId: 'run-1' });
const run = (over = {}) => REL.releaseProspectOutreach(ctx,
  { approvalId: 'ap-outreach-ro-1', releasedBy: 'u-naren', now: NOW, ...over }, { query: async () => ({ rows: [] }) });
const called = (fn) => state.calls.filter((c) => c.fn === fn);
const names = () => state.calls.map((c) => c.fn);

// ── guards ───────────────────────────────────────────────────────────────────

test('a context without a runId releases nothing', async () => {
  reset();
  const r = await REL.releaseProspectOutreach({ companyId: 'co-1' }, { approvalId: 'a', releasedBy: 'u' });
  assert.equal(r.released, false);
  assert.equal(r.reason, 'no_governed_context');
  assert.equal(state.calls.length, 0);
});

test('a release with no actor cannot be accounted for', async () => {
  reset();
  const r = await run({ releasedBy: null });
  assert.equal(r.reason, 'no_releasing_actor');
  assert.equal(called('release').length, 0);
});

// ── the kill switch, first ───────────────────────────────────────────────────

test('a policy stop refuses before anything durable, and is consequential', async () => {
  reset({ stop: { scope_type: 'capability', scope_key: 'email.send', reason: 'founder halt' } });
  const r = await run();
  assert.equal(r.reason, 'stopped_by_policy');
  assert.match(r.detail, /founder halt/);
  assert.equal(called('release').length, 0, 'the approval is not claimed behind a stop');
  assert.equal(called('recordSend').length, 0, 'and the campaign slot is not consumed');
  assert.equal(state.calls[0].fn, 'checkStopped', 'the kill switch is the FIRST thing consulted');
  assert.equal(state.calls[0].consequential, true);
});

test('an unreadable kill state refuses — it is not permission to act', async () => {
  reset({ stopThrows: new Error('autonomy_stops unreadable') });
  const r = await run();
  assert.equal(r.reason, 'killswitch_unreadable');
  assert.equal(called('release').length, 0);
});

// ── payload shape, before the claim ──────────────────────────────────────────

test('a missing approval refuses', async () => {
  reset({ storedMissing: true });
  const r = await run();
  assert.equal(r.reason, 'no_such_approval');
  assert.equal(called('release').length, 0);
});

test('every field the release depends on is required, and names itself', async () => {
  for (const field of ['to', 'subject', 'html', 'from', 'signed_by_email', 'campaign_id',
    'campaign_content_digest', 'transport_digest', 'research_contact_id']) {
    const p = { ...BASE }; delete p[field];
    reset({ storedPayload: p });
    const r = await run();
    assert.equal(r.reason, 'frozen_payload_incomplete', `missing ${field} must refuse`);
    assert.equal(r.missing, field);
    assert.equal(r.needs_repreparation, true, 'nothing is reconstructed at release');
    assert.equal(called('release').length, 0, `the decision is not spent on a payload missing ${field}`);
  }
});

test('the sender must be the signatory — one human identity, and a reachable reply', async () => {
  reset({ storedPayload: { ...BASE, from: 'ops@abiozen.com' } });
  const r = await run();
  assert.equal(r.reason, 'sender_is_not_the_signatory');
  assert.equal(called('release').length, 0);
});

// ── recipient verification, before the claim ─────────────────────────────────

test('an unverified recipient refuses BEFORE the approval is claimed', async () => {
  reset({ verify: { verified: false, reason: 'record_address_unverified', detail: "email_status is 'likely_to_engage'" } });
  const r = await run();
  assert.equal(r.reason, 'recipient_record_address_unverified');
  assert.match(r.detail, /likely_to_engage/);
  assert.equal(called('release').length, 0,
    'a human decision must not be spent on a recipient our own records do not confirm');
  assert.equal(called('recordSend').length, 0);
});

test('verification is handed the stored payload, so it compares against our record', async () => {
  reset();
  await run();
  assert.equal(called('verifyRecipients')[0].payloadTo, 'dana.reyes@northwind.com');
  assert.ok(names().indexOf('verifyRecipients') < names().indexOf('release'),
    'verification runs before the claim');
});

test('an unavailable verifier refuses rather than proceeding unverified', async () => {
  reset({ verifyThrows: new Error('db down') });
  const r = await run();
  assert.equal(r.reason, 'recipient_verification_unavailable');
  assert.equal(called('release').length, 0);
});

// ── eligibility: probe before, authoritative after ───────────────────────────

test('a suppressed address refuses before the claim, leaving the decision usable', async () => {
  reset({ probe: { eligible: false, reason: 'suppressed', detail: 'unsubscribed 2026-12-01' } });
  const r = await run();
  assert.equal(r.reason, 'ineligible_suppressed');
  assert.match(r.note, /still usable/);
  assert.equal(called('release').length, 0);
});

test('eligibility is re-evaluated AFTER the claim, and that one is the control', async () => {
  // campaign.js: "a list built on Monday and sent on Thursday mails everyone who unsubscribed on
  // Tuesday." The probe passing is not a licence to skip the authoritative check.
  reset({ eligAfter: { eligible: false, reason: 'suppressed', detail: 'unsubscribed since the probe' } });
  const r = await run();
  assert.equal(r.reason, 'ineligible_suppressed');
  assert.equal(r.spent, true, 'the claim was taken, so the approval is spent');
  assert.equal(called('evaluateSendEligibility').length, 2, 'evaluated twice, before and after');
  assert.equal(called('recordSend').length, 0, 'and no slot is consumed');
});

test('both evaluations present the CAMPAIGN content digest, not the transport digest', async () => {
  reset();
  await run();
  for (const e of called('evaluateSendEligibility')) {
    assert.equal(e.digest, BASE.campaign_content_digest);
    assert.notEqual(e.digest, BASE.transport_digest, 'the two digests answer different questions');
  }
});

// ── the claim and what it returns ────────────────────────────────────────────

test('a refused release is propagated unchanged', async () => {
  reset({ releaseRefusal: { reason: 'signatory_inactive', detail: 'u-naren is no longer active' } });
  const r = await run();
  assert.equal(r.released, false);
  assert.equal(r.reason, 'signatory_inactive');
  assert.equal(called('recordSend').length, 0);
});

test('a stale approval is refused and SPENT — an expiry is not a suggestion', async () => {
  const old = new Date(Date.UTC(2026, 11, 9, 20, 0, 0)).toISOString();
  reset({ release: { released: true, actionPayload: { ...BASE }, approvedAt: old } });
  const r = await run();
  assert.equal(r.reason, 'approval_stale');
  assert.ok(r.age_minutes > REL.APPROVAL_TTL_MINUTES);
  assert.equal(called('recordSend').length, 0);
});

test('an approval with no decision time is not released', async () => {
  reset({ release: { released: true, actionPayload: { ...BASE }, approvedAt: null } });
  assert.equal((await run()).reason, 'approval_time_unknown');
});

test('a payload whose bytes do not hash to its recorded digest is refused', async () => {
  reset({ release: { released: true, approvedAt: APPROVED_AT,
    actionPayload: { ...BASE, html: HTML + ' TAMPERED' } } });
  const r = await run();
  assert.equal(r.reason, 'payload_digest_mismatch');
  assert.equal(called('recordSend').length, 0);
});

test('a released recipient differing from the verified one is refused', async () => {
  const other = 'someone.else@northwind.com';
  const p = { ...BASE, to: other,
    transport_digest: LEDGER.digestOf({ to: other, subject: BASE.subject, html: HTML }) };
  reset({ release: { released: true, actionPayload: p, approvedAt: APPROVED_AT } });
  const r = await run();
  assert.equal(r.reason, 'released_recipient_differs');
  assert.equal(called('recordSend').length, 0);
});

// ── the atomic slot ──────────────────────────────────────────────────────────

test('a refused slot refuses the release — the database arbitrates duplicates', async () => {
  reset({ slot: { recorded: false, reason: 'slot_refused' } });
  const r = await run();
  assert.equal(r.reason, 'slot_refused');
  assert.equal(r.spent, true);
  assert.equal(r.released, false);
  assert.ok(!r.message && !r.expectedDigest,
    'nothing is returned for the caller to send — a refusal must not hand back transmittable bytes');
});

test('the slot is claimed with the approval id and the campaign digest', async () => {
  reset();
  await run();
  const s = called('recordSend')[0];
  assert.equal(s.approvalId, 'ap-outreach-ro-1');
  assert.equal(s.digest, BASE.campaign_content_digest, 'recordSend re-checks it inside the INSERT');
  assert.equal(s.claimedBy, 'u-naren');
});

test('an unavailable slot claim does not fall through to a send', async () => {
  reset({ slotThrows: new Error('deadlock detected') });
  const r = await run();
  assert.equal(r.reason, 'slot_claim_unavailable');
  assert.equal(r.released, false);
  assert.ok(!r.message && !r.expectedDigest, 'no bytes are handed back when the slot is unknown');
});

// ── the happy path, and the bytes handed back ────────────────────────────────

test('a clean release returns the frozen bytes and the digest the transport will verify', async () => {
  reset();
  const r = await run();
  assert.equal(r.released, true);
  assert.equal(r.approvalId, 'ap-outreach-ro-1');
  assert.equal(r.campaignSendId, 'send-1');
  assert.equal(r.expectedDigest, BASE.transport_digest);
  assert.deepEqual(r.message, {
    from: 'naren@abiozen.com',
    to: 'dana.reyes@northwind.com',
    subject: BASE.subject,
    html: HTML,
    replyTo: 'naren@abiozen.com',
    capability: 'email.send',
    workflow: REL.WORKFLOW,
    agent: REL.AGENT,
  });
  assert.match(r.note, /VERBATIM/);
});

test('the full order is kill switch → read → verify → probe → claim → authoritative → slot', async () => {
  reset();
  await run();
  assert.deepEqual(names(), [
    'checkStopped', 'approvalReleaseState', 'verifyRecipients',
    'evaluateSendEligibility', 'release', 'evaluateSendEligibility', 'recordSend',
  ]);
});

test('the release carries the business context forward without re-deriving it', async () => {
  reset();
  const r = await run();
  assert.deepEqual(r.context, {
    research_contact_id: 'rc-1', research_organization_id: 'rg-1',
    study_id: 'st-1', nct_id: 'NCT0001', campaign_id: 'camp-1',
  });
});

// ── the structural property: no transport is reachable from here ─────────────

test('no transport is reachable from this module', () => {
  // Stated in the header, enforced here. If a future change imports the mailer to "just send it",
  // src/lib/office/execute.js stops being the only office-adjacent module from which a provider is
  // reachable, and the isolation check's statement about it quietly becomes false.
  const fs = require('fs');
  const src = fs.readFileSync(path.join(HERE, 'outreach-release.js'), 'utf8');
  const requires = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  for (const spec of requires) {
    assert.ok(!/mailer|nodemailer|resend|twilio|client-ses/i.test(spec),
      `${spec} is a transport; this module returns bytes and the caller sends them`);
  }
  assert.ok(!/sendEmailDetailed\s*\(|sendEmail\s*\(/.test(src),
    'no send call: the caller transmits, so the one mailer stays in one place');
});
