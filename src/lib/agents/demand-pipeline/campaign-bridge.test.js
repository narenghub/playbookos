// The bridge from held drafts to the governed communication workflow.
//
// What matters here is almost entirely what it REFUSES. A fit draft becoming an approval is one
// assertion; the rest of this file is the set of drafts that must never reach a human's queue
// wearing the appearance of something checked.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const HERE = __dirname;
const AUTONOMY = require.resolve(path.join(HERE, '../../autonomy'));
const CAMPAIGN = require.resolve(path.join(HERE, '../../office/campaign'));
const APPROVAL = require.resolve(path.join(HERE, '../../office/approval'));
const CORE = require.resolve(path.join(HERE, '../../agent-core'));
const DB = require.resolve(path.join(HERE, '../../db'));

const NOW = Date.UTC(2026, 11, 11, 20, 0, 0);

const state = {
  stop: null,
  campaign: { id: 'camp-1', status: 'active', permitted_content: null,
    sender_identity: 'naren@abiozen.com', sender_user_id: 'u-naren', content_digest: 'campdigest00000000000000000000aa' },
  drafts: [],
  draftsError: null,
  eligible: { eligible: true },
  eligibilityThrows: null,
  prepareError: null,
  calls: [],
  prepared: [],
  stopChecks: [],
};

function reset(over = {}) {
  Object.assign(state, {
    stop: null,
    campaign: { id: 'camp-1', status: 'active', permitted_content: null,
    sender_identity: 'naren@abiozen.com', sender_user_id: 'u-naren', content_digest: 'campdigest00000000000000000000aa' },
    drafts: [], draftsError: null,
    eligible: { eligible: true }, eligibilityThrows: null, prepareError: null,
    calls: [], prepared: [], stopChecks: [],
  }, over);
}

function install(mod, exports) {
  require.cache[mod] = { id: mod, filename: mod, loaded: true, exports };
}

install(AUTONOMY, {
  registerScopes: () => {},
  checkStopped: async (scopes, opts) => {
    state.stopChecks.push({ scopes, consequential: opts && opts.consequential });
    return state.stop;
  },
  recordRefusal: (r) => state.calls.push({ fn: 'recordRefusal', what: r.what }),
});

// The real digestOf, deliberately: a fake would let a payload-shape change pass unnoticed, and
// the digest is what binds the approval to the bytes at release time.
const realCampaign = require(CAMPAIGN);
install(CAMPAIGN, {
  digestOf: realCampaign.digestOf,
  getCampaign: async () => { state.calls.push({ fn: 'getCampaign' }); return state.campaign; },
  evaluateSendEligibility: async (ctx, args) => {
    state.calls.push({ fn: 'evaluateSendEligibility', address: args.address, digest: args.contentDigest });
    if (state.eligibilityThrows) throw state.eligibilityThrows;
    return state.eligible;
  },
});

install(APPROVAL, {
  prepare: async (ctx, args) => {
    state.calls.push({ fn: 'prepare', id: args.id, actionKind: args.actionKind, reason: args.reason });
    if (state.prepareError) throw state.prepareError;
    state.prepared.push(args);
    return { approvalId: args.id, status: 'pending' };
  },
});

install(CORE, { logAgentActivity: async () => {} });
install(DB, { query: async () => ({ rows: [] }) });

const BR = require('./campaign-bridge');

function makeQuery() {
  return async (sql) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (/FROM research_outreach ro/.test(s)) {
      if (state.draftsError) throw state.draftsError;
      return { rows: state.drafts };
    }
    return { rows: [] };
  };
}

const draft = (over = {}) => ({
  outreach_id: 'ro-1', study_id: 'st-1', contact_id: 'rc-1',
  subject: 'Regulatory support for NCT0001', body: 'Dear Dana, ...',
  referenced_molecules: '[]', generation_prompt_version: 'outreach-v1', model: 'claude-opus-4-8',
  generated_at: '2026-12-11 19:00:00+00',
  full_name: 'Dana Reyes', first_name: 'Dana', title: 'Director, Procurement',
  email: 'dana.reyes@northwind.com', email_status: 'verified', role_category: 'procurement',
  apollo_contact_id: 'ap-c-1',
  organization_id: 'rg-1', organization_name: 'Northwind Biologics', primary_domain: 'northwind.com',
  nct_id: 'NCT0001', brief_title: 'A trial', lead_sponsor_name: 'Northwind Biologics',
  therapeutic_area: 'oncology', ...over,
});

const run = (over = {}) => BR.prepareOutreachApprovals({
  companyId: 'co-1', objectiveId: 'ob-1', runId: 'run-1', campaignId: 'camp-1',
  now: NOW, deps: { query: makeQuery() }, ...over,
});

const called = (fn) => state.calls.filter((c) => c.fn === fn);

// ── the authorization envelope ───────────────────────────────────────────────

test('no campaign refuses and names the exact action required', async () => {
  reset({ drafts: [draft()] });
  const r = await run({ campaignId: null });
  assert.equal(r.prepared, 0);
  assert.equal(r.refusal, 'no_campaign');
  assert.match(r.detail, /campaign\.createCampaign/);
  assert.match(r.detail, /inventing the authority to mail strangers/);
  assert.equal(called('prepare').length, 0);
});

test('a campaign that is not active authorizes nothing', async () => {
  reset({ drafts: [draft()], campaign: { id: 'camp-1', status: 'draft', permitted_content: null, sender_identity: 'naren@abiozen.com', sender_user_id: 'u-naren', content_digest: 'd' } });
  const r = await run();
  assert.equal(r.refusal, 'campaign_not_active');
  assert.match(r.detail, /only an active campaign authorizes a send/);
  assert.equal(called('prepare').length, 0);
});

test('a missing campaign row is refused, not treated as permission', async () => {
  reset({ drafts: [draft()], campaign: null });
  const r = await run();
  assert.equal(r.refusal, 'campaign_not_found');
  assert.equal(called('prepare').length, 0);
});

test('no run id refuses — an approval must attach to the run that will act', async () => {
  reset({ drafts: [draft()] });
  const r = await run({ runId: null });
  assert.equal(r.refusal, 'no_run_id');
});

test('a stop refuses and is recorded, and the campaign is never even read', async () => {
  reset({ drafts: [draft()], stop: { scope_type: 'agent', scope_key: BR.AGENT } });
  const r = await run();
  assert.equal(r.refusal, 'stopped');
  assert.equal(called('recordRefusal').length, 1);
  assert.equal(called('getCampaign').length, 0);
  assert.equal(called('prepare').length, 0);
});

test('an unreadable kill state refuses — fail-closed', async () => {
  reset({ drafts: [draft()], stop: { unknown: true } });
  const r = await run();
  assert.equal(r.refusal, 'stopped');
  assert.equal(r.stop_unknown, true);
});

// ── the happy path ───────────────────────────────────────────────────────────

test('a fit draft becomes a pending approval with the bytes frozen and digested', async () => {
  reset({ drafts: [draft()] });
  const r = await run();
  assert.equal(r.prepared, 1);
  assert.equal(r.approvals.length, 1);
  assert.equal(r.approvals[0].approval_id, 'ap-outreach-ro-1');
  assert.equal(r.approvals[0].to, 'dana.reyes@northwind.com');
  assert.ok(r.approvals[0].digest && r.approvals[0].digest.length === 32, 'a real sha256 digest, not a stub');
  assert.equal(r.outbound_actions, 0, 'nothing is sent');

  const p = state.prepared[0];
  assert.equal(p.actionKind, 'send_prospect_outreach_email');
  assert.equal(p.actionPayload.to, 'dana.reyes@northwind.com');
  assert.equal(p.actionPayload.campaign_id, 'camp-1');
  assert.equal(p.actionPayload.research_contact_id, 'rc-1');
  assert.equal(p.actionPayload.nct_id, 'NCT0001');
});

test('the reason a human reads names the person, the company and the trial', async () => {
  reset({ drafts: [draft()] });
  await run();
  const reason = state.prepared[0].reason;
  assert.match(reason, /Dana Reyes/);
  assert.match(reason, /Director, Procurement/);
  assert.match(reason, /Northwind Biologics/);
  assert.match(reason, /NCT0001/);
  assert.match(reason, /authorizes ONE email/);
});

test('the eligibility timestamp is recorded as a time, not as a verdict', async () => {
  reset({ drafts: [draft()] });
  await run();
  const p = state.prepared[0].actionPayload;
  assert.equal(p.eligibility_checked_at, new Date(NOW).toISOString());
  assert.ok(!('eligible' in p) && !('verified' in p) && !('recipient_verified' in p),
    'no self-attestation key: recipient-verification REFUSES a payload that carries one, so '
    + 'freezing a boolean here would make every release unverifiable');
});

test('the address is normalized before it is frozen or digested', async () => {
  reset({ drafts: [draft({ email: '  Dana Reyes <Dana.Reyes@Northwind.com>  ' })] });
  const r = await run();
  assert.equal(r.prepared, 1);
  assert.equal(state.prepared[0].actionPayload.to, 'dana.reyes@northwind.com');
  assert.ok(!('contact_email' in state.prepared[0].actionPayload),
    'no second copy of the address: recipient-verification binds contact_email to a SUPPLIER record, '
    + 'so a copy under that key would be skipped and look checked without being checked');
  assert.equal(state.prepared[0].actionPayload.research_contact_id, 'rc-1',
    'the reference is what lets verifyRecipients compare `to` against research_contacts.email');
});

// ── email quality: the gate that protects strangers and the campaign ────────

test("'likely_to_engage' is refused — it reads as quality and says nothing about the address", async () => {
  reset({ drafts: [draft({ email_status: 'likely_to_engage' })] });
  const r = await run();
  assert.equal(r.prepared, 0);
  assert.equal(r.unfit[0].reason, 'email_unverified');
  assert.match(r.unfit[0].detail, /likely_to_engage/);
  assert.equal(called('prepare').length, 0);
});

test('every non-verified email status is refused', async () => {
  for (const status of ['unverified', null, '', 'guessed', 'VERIFIED']) {
    reset({ drafts: [draft({ email_status: status })] });
    const r = await run();
    assert.equal(r.prepared, 0, `email_status ${JSON.stringify(status)} must not be prepared`);
    assert.equal(r.unfit[0].reason, 'email_unverified');
  }
});

test('a contact with no address, or an unparseable one, never reaches the queue', async () => {
  reset({ drafts: [draft({ email: null })] });
  assert.equal((await run()).unfit[0].reason, 'no_recorded_address');

  reset({ drafts: [draft({ email: 'two@addresses.com, other@x.com' })] });
  assert.equal((await run()).unfit[0].reason, 'address_unparseable');

  // No whitespace, so the whitespace test does not catch it — only the single-@ rule does.
  // A comma-joined pair reaching the mailer is two recipients under one approval.
  reset({ drafts: [draft({ email: 'a@b.com,c@d.com' })] });
  assert.equal((await run()).unfit[0].reason, 'address_unparseable');

  reset({ drafts: [draft({ email: 'no at sign' })] });
  assert.equal((await run()).unfit[0].reason, 'address_unparseable');
});

test('an incomplete draft is not an email a human can approve', async () => {
  reset({ drafts: [draft({ subject: '' })] });
  assert.equal((await run()).unfit[0].reason, 'incomplete_draft');
  reset({ drafts: [draft({ body: null })] });
  assert.equal((await run()).unfit[0].reason, 'incomplete_draft');
});

// ── campaign content rules ───────────────────────────────────────────────────

test('a campaign that does not permit prospect outreach refuses the draft', async () => {
  reset({ drafts: [draft()],
    campaign: { id: 'camp-1', status: 'active', permitted_content: { kinds: ['newsletter'] }, sender_identity: 'naren@abiozen.com', sender_user_id: 'u-naren', content_digest: 'd' } });
  const r = await run();
  assert.equal(r.prepared, 0);
  assert.equal(r.unfit[0].reason, 'content_not_permitted');
  assert.match(r.unfit[0].detail, /newsletter/);
});

test('a campaign that permits prospect outreach allows it', async () => {
  reset({ drafts: [draft()],
    campaign: { id: 'camp-1', status: 'active', permitted_content: { kinds: ['prospect_outreach'] }, sender_identity: 'naren@abiozen.com', sender_user_id: 'u-naren', content_digest: 'd' } });
  assert.equal((await run()).prepared, 1);
});

// ── suppression and eligibility ──────────────────────────────────────────────

test('an ineligible address is reported apart from an unfit draft', async () => {
  reset({ drafts: [draft()], eligible: { eligible: false, reason: 'suppressed', detail: 'unsubscribed' } });
  const r = await run();
  assert.equal(r.prepared, 0);
  assert.equal(r.ineligible.length, 1);
  assert.equal(r.ineligible[0].reason, 'suppressed');
  assert.equal(r.unfit.length, 0, '"we may not mail them" and "this draft is unusable" are different findings');
  assert.equal(called('prepare').length, 0);
});

test('eligibility is consulted with the CAMPAIGN digest, not the payload digest', async () => {
  // The bug this replaces: the bridge passed digestOf(payload) as contentDigest. A per-draft
  // digest can NEVER equal office_campaigns.content_digest (which is digestOf(permitted_content),
  // fixed at createCampaign), so evaluateSendEligibility would have refused every single draft
  // with content_not_permitted in production — while this test file passed, because the stub
  // returned {eligible:true} instead of deciding anything.
  reset({ drafts: [draft()] });
  await run();
  const e = called('evaluateSendEligibility')[0];
  assert.equal(e.address, 'dana.reyes@northwind.com');
  assert.equal(e.digest, 'campdigest00000000000000000000aa',
    'the campaign authorises content; the send must present THAT digest');
});

test('the approval is bound to the digest of its own bytes, which is a different question', async () => {
  // verifyReleasedApproval({approvalId, digest}) asks whether a released approval authorises
  // exactly these bytes. Personalised outreach differs per contact, which is why this cannot be
  // the campaign-layer digest. Recomputed independently here — comparing the reported digest to
  // itself would pass even when taken over the wrong object.
  reset({ drafts: [draft()] });
  const r = await run();
  const expected = realCampaign.digestOf(BR.freezePayload(draft(), 'dana.reyes@northwind.com', 'camp-1',
    { senderIdentity: 'naren@abiozen.com', senderUserId: 'u-naren',
      contentDigest: 'campdigest00000000000000000000aa' }));
  assert.equal(r.approvals[0].digest, expected);
  assert.notEqual(r.approvals[0].digest, 'campdigest00000000000000000000aa',
    'the two digests are not the same value and must not be conflated');
});

test('two different drafts do not share a digest', async () => {
  // The collapse a wrong digest source produces: every payload hashing to one value.
  reset({ drafts: [draft({ outreach_id: 'ro-1' }), draft({ outreach_id: 'ro-2', email: 'other@northwind.com' })] });
  const r = await run();
  assert.equal(r.prepared, 2);
  assert.notEqual(r.approvals[0].digest, r.approvals[1].digest);
});

test('the campaign is not consulted at all for a draft we would never send', async () => {
  reset({ drafts: [draft({ email_status: 'unverified' })] });
  await run();
  assert.equal(called('evaluateSendEligibility').length, 0);
});

test('an eligibility fault is isolated to its draft', async () => {
  reset({ drafts: [draft({ outreach_id: 'ro-1' }), draft({ outreach_id: 'ro-2' })] });
  let first = true;
  const C = require.cache[CAMPAIGN].exports;
  const real = C.evaluateSendEligibility;
  C.evaluateSendEligibility = async () => { if (first) { first = false; throw new Error('db down'); } return { eligible: true }; };
  try {
    const r = await run();
    assert.equal(r.failed.length, 1);
    assert.equal(r.failed[0].stage, 'eligibility');
    assert.equal(r.prepared, 1, 'the second draft was still prepared');
  } finally { C.evaluateSendEligibility = real; }
});

// ── duplicates ───────────────────────────────────────────────────────────────

test('a second pass over the same draft collides rather than preparing twice', async () => {
  const dup = new Error('duplicate key value violates unique constraint'); dup.code = '23505';
  reset({ drafts: [draft()], prepareError: dup });
  const r = await run();
  assert.equal(r.prepared, 0);
  assert.equal(r.already_prepared.length, 1);
  assert.equal(r.already_prepared[0].approval_id, 'ap-outreach-ro-1');
  assert.equal(r.failed.length, 0, 'the database arbitrating a duplicate is the guard working, not a fault');
});

test('the approval id is derived from the draft, so it is the same id on every pass', async () => {
  reset({ drafts: [draft({ outreach_id: 'ro-xyz' })] });
  await run();
  assert.equal(state.prepared[0].id, 'ap-outreach-ro-xyz');
});

test('a non-duplicate prepare error is a failure, not a silent skip', async () => {
  reset({ drafts: [draft()], prepareError: new Error('kernel unreachable') });
  const r = await run();
  assert.equal(r.prepared, 0);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].stage, 'prepare');
  assert.equal(r.already_prepared.length, 0);
});

// ── zero versus state ────────────────────────────────────────────────────────

test('an unreadable drafts table reports its state, never a confident zero', async () => {
  const err = new Error('connection reset'); err.code = '08006';
  reset({ draftsError: err });
  const r = await run();
  assert.equal(r.drafts_state, 'unreadable');
  assert.equal(r.drafts, 0);
  assert.equal(r.failed.length, 1);
  assert.equal(called('prepare').length, 0);
});

test('a missing research-intelligence schema is absent', async () => {
  const err = new Error('relation "research_outreach" does not exist'); err.code = '42P01';
  reset({ draftsError: err });
  assert.equal((await run()).drafts_state, 'absent');
});

// ── bounds ───────────────────────────────────────────────────────────────────

test('maxDrafts bounds how many approvals one pass creates', async () => {
  reset({ drafts: [1, 2, 3, 4, 5].map((n) => draft({ outreach_id: `ro-${n}` })) });
  const r = await run({ maxDrafts: 2 });
  assert.equal(r.prepared, 2);
  assert.equal(called('prepare').length, 2, 'it stops preparing, rather than preparing and discarding');
});

test('unfit drafts do not consume the maxDrafts budget', async () => {
  reset({ drafts: [
    draft({ outreach_id: 'bad-1', email_status: 'unverified' }),
    draft({ outreach_id: 'good-1' }),
  ] });
  const r = await run({ maxDrafts: 1 });
  assert.equal(r.prepared, 1);
  assert.equal(state.prepared[0].id, 'ap-outreach-good-1',
    'a budget consumed by refusals would starve the fit drafts behind them');
});

// ── judgeDraft directly: a closed set of reasons ─────────────────────────────

test('judgeDraft is pure and returns a closed set of reasons', () => {
  const reasons = new Set(['no_draft_id', 'incomplete_draft', 'no_recorded_address',
    'address_unparseable', 'email_unverified', 'content_not_permitted']);
  for (const d of [null, {}, draft({ subject: null }), draft({ email: 'x' }),
    draft({ email_status: 'unverified' }), draft()]) {
    const j = BR.judgeDraft(d, { permittedContent: { kinds: ['newsletter'] } });
    if (!j.fit) assert.ok(reasons.has(j.reason), `unexpected reason ${j.reason}`);
  }
});

test('an absent permitted_content is not read as "anything permitted"', () => {
  // createCampaign requires the field, so null means unreadable rather than unrestricted. The
  // draft still passes here — the campaign's existence and active status is the authorization —
  // but the content rule must not be silently inverted into a blanket allow when a LIST is present
  // and does not include this kind.
  assert.equal(BR.judgeDraft(draft(), { permittedContent: null }).fit, true);
  assert.equal(BR.judgeDraft(draft(), { permittedContent: { kinds: [] } }).fit, true);
  assert.equal(BR.judgeDraft(draft(), { permittedContent: { kinds: ['newsletter'] } }).fit, false);
  assert.equal(BR.judgeDraft(draft(), { permittedContent: ['prospect_outreach'] }).fit, true);
});

test('the kill-switch check is CONSEQUENTIAL — preparing commits a human to read an email', async () => {
  reset({ drafts: [draft()] });
  await run();
  assert.ok(state.stopChecks.length >= 1);
  for (const c of state.stopChecks) {
    assert.equal(c.consequential, true,
      'a soft-stop reading would keep filling a founder\'s approval queue during a halt');
  }
  // Judged by the REAL matcher. This asserted an array of rows, the shape matchStop cannot read, so it
  // passed while an operator's stop on this agent or workflow matched nothing (2026-12-23).
  const id = require.resolve('../../autonomy');
  const stubbed = require.cache[id];
  delete require.cache[id]; // this file stubs the module; the matcher under judgement must be the real one
  const { matchStop } = require(id);
  require.cache[id] = stubbed;
  const { scopes } = state.stopChecks[0];
  for (const [scope_type, scope_key] of [['agent', BR.AGENT], ['workflow', BR.WORKFLOW], ['global', '']]) {
    assert.ok(matchStop([{ scope_type, scope_key, reason: 'stop' }], scopes, true), `${scope_type} stop must match`);
  }
});

test('a campaign with no sender identity prepares nothing', async () => {
  // An approval whose payload lacks a sender can ONLY ever be refused at release
  // (execute.js: sender_not_recorded) — after a human has already read and approved it.
  reset({ drafts: [draft()],
    campaign: { id: 'camp-1', status: 'active', permitted_content: null, sender_identity: null, sender_user_id: 'u-naren', content_digest: 'd' } });
  const r = await run();
  assert.equal(r.refusal, 'campaign_has_no_sender');
  assert.equal(called('prepare').length, 0);
});

test('a campaign with no content digest prepares nothing', async () => {
  reset({ drafts: [draft()],
    campaign: { id: 'camp-1', status: 'active', permitted_content: null, sender_identity: 'naren@abiozen.com', sender_user_id: 'u-naren', content_digest: null } });
  const r = await run();
  assert.equal(r.refusal, 'campaign_has_no_content_digest');
  assert.equal(called('prepare').length, 0);
});

test("the founder's authorized sender is frozen into the payload, not left to deployment config", async () => {
  reset({ drafts: [draft()] });
  await run();
  const p = state.prepared[0].actionPayload;
  assert.equal(p.from, 'naren@abiozen.com');
  assert.equal(p.from_email, 'naren@abiozen.com');
  assert.equal(p.campaign_content_digest, 'campdigest00000000000000000000aa');
});

test('a campaign with no sender_user_id prepares nothing', async () => {
  // approval.release() revalidates the frozen signatory and refuses a payload recording none —
  // that guard exists because two approved letters were signed by a director who had left. An
  // approval prepared without one could only ever be refused at release.
  reset({ drafts: [draft()],
    campaign: { id: 'camp-1', status: 'active', permitted_content: null,
      sender_identity: 'naren@abiozen.com', sender_user_id: null, content_digest: 'd' } });
  const r = await run();
  assert.equal(r.refusal, 'campaign_has_no_sender_user');
  assert.equal(called('prepare').length, 0);
});

test('the signatory frozen into the payload is the campaign’s authorizing human', async () => {
  reset({ drafts: [draft()] });
  await run();
  const p = state.prepared[0].actionPayload;
  assert.equal(p.signed_by_email, 'naren@abiozen.com');
  assert.equal(p.signed_by_user_id, 'u-naren');
  assert.equal(p.signed_by_email, p.from, 'one human identity: sender and signatory agree');
});

test('the transport digest is computed with the ledger’s own function, not a second one', async () => {
  // The mailer recomputes this value with LEDGER.digestOf. Two implementations of one invariant is
  // the shape of defect this repository keeps paying for, so this asserts the exact function.
  const L = require('../../outbound/ledger');
  reset({ drafts: [draft()] });
  await run();
  const p = state.prepared[0].actionPayload;
  assert.equal(p.transport_digest, L.digestOf({ to: p.to, subject: p.subject, html: p.html }));
  assert.equal(p.html, BR.renderHtml(p.body), 'the frozen html is the rendered form of the body');
  // A multi-line body renders line breaks, and an angle bracket is escaped rather than emitted.
  assert.equal(BR.renderHtml('a\n<b>'), 'a<br>\n&lt;b&gt;');
});
