// Demand pipeline orchestrator — what it does, and more importantly what it refuses.
//
// This module spends Apollo credits and model tokens and writes real people into the
// CRM. "It produced no output" is not evidence that nothing was attempted — that
// lesson was paid for on 31 Oct, when a stubbed LLM returned null and every
// assertion read `undefined` while appearing to pass. So these tests assert on the
// CALLS MADE, not on a quiet return value: which Apollo functions ran, what was
// settled and with which state, and what the fuses stopped.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const HERE = __dirname;
const AUTONOMY = require.resolve(path.join(HERE, '../../autonomy'));
const REGISTRY = require.resolve(path.join(HERE, '../../office/agent-registry'));
const RESOLVE = require.resolve(path.join(HERE, '../research-intelligence/resolve'));
const OUTREACH = require.resolve(path.join(HERE, '../research-intelligence/outreach'));
const CORE = require.resolve(path.join(HERE, '../../agent-core'));
const DB = require.resolve(path.join(HERE, '../../db'));

const NOW = Date.UTC(2026, 11, 11, 18, 0, 0);

// Mutable test state. Reset by reset() before each test.
const state = {
  stop: null,
  candidates: [],            // what findOrgCandidates returns
  candidatesError: null,
  findCredits: 1,
  enrichContacts: [],
  enrichCredits: 4,
  enrichErrors: [],
  persistError: null,
  draft: { subject: 'S', body: 'B', referenced_molecules: [], prompt_version: 'v1', model: 'm' },
  draftUsage: { input_tokens: 1000, output_tokens: 500 },
  claimRefusal: null,        // when set, every claim is refused with this reason
  stopChecks: [],
  throwInPersist: false,
  calls: [],                 // ordered log of side-effecting calls
  settled: [],
  claims: [],
  rows: [],                  // what the candidates query returns
  rowsError: null,
  inserts: [],
};

function reset(over = {}) {
  Object.assign(state, {
    stop: null, candidates: [], candidatesError: null, findCredits: 1,
    enrichContacts: [], enrichCredits: 4, enrichErrors: [], persistError: null,
    draft: { subject: 'S', body: 'B', referenced_molecules: [], prompt_version: 'v1', model: 'm' },
    draftUsage: { input_tokens: 1000, output_tokens: 500 },
    claimRefusal: null, throwInPersist: false,
    calls: [], settled: [], claims: [], rows: [], rowsError: null, inserts: [],
    stopChecks: [],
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

install(REGISTRY, {
  ONCE: 'once',
  registerSession: async () => ({ ok: true }),
  endSession: async () => ({ ok: true }),
  claimWork: async (ctx, args) => {
    state.claims.push(args);
    if (state.claimRefusal) return { claimed: false, reason: state.claimRefusal };
    return { claimed: true };
  },
  settleWork: async (ctx, args) => { state.settled.push(args); return { settled: true }; },
});

install(RESOLVE, {
  findOrgCandidates: async (sponsor) => {
    state.calls.push({ fn: 'findOrgCandidates', sponsor });
    if (state.candidatesError) return { candidates: [], resolution: {}, credits_used: state.findCredits, error: state.candidatesError };
    return { candidates: state.candidates, resolution: { original_sponsor_name: sponsor }, credits_used: state.findCredits };
  },
  persistResolvedOrg: async (args) => {
    state.calls.push({ fn: 'persistResolvedOrg', studyId: args.studyId, org: args.org.name, resolution: args.resolution });
    if (state.throwInPersist) throw new Error('boom');
    if (state.persistError) return { error: state.persistError };
    return { organization_id: 'org-' + args.org.apollo_org_id };
  },
  findAndEnrichContacts: async (args) => {
    state.calls.push({ fn: 'findAndEnrichContacts', organizationId: args.organizationId });
    return { contacts: state.enrichContacts, credits_used: state.enrichCredits, errors: state.enrichErrors };
  },
  MAX_PER_ROLE: 2,
});

install(OUTREACH, {
  generateOutreach: async (study, contact) => {
    state.calls.push({ fn: 'generateOutreach', nct: study.nct_id, contact: contact.apollo_contact_id });
    return { ...state.draft, usage: state.draftUsage };
  },
});

install(CORE, { logAgentActivity: async () => {} });
install(DB, { query: async () => ({ rows: [] }) });

const DP = require('./index');

// A query fake that routes on normalised SQL. Whitespace in a template literal is not
// meaningful to Postgres and must not be meaningful to the router either.
function makeQuery() {
  return async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/FROM clinical_studies cs JOIN study_molecules/.test(s)) {
      if (state.rowsError) throw state.rowsError;
      return { rows: state.rows };
    }
    if (/SELECT id FROM research_contacts WHERE apollo_contact_id/.test(s)) {
      return { rows: [{ id: 'rc-' + params[0] }] };
    }
    if (/INSERT INTO research_outreach/.test(s)) {
      state.inserts.push({ study_id: params[1], contact_id: params[2], subject: params[3] });
      return { rows: [] };
    }
    return { rows: [] };
  };
}

const study = (over = {}) => ({
  id: 'st-1', nct_id: 'NCT0001', brief_title: 'A trial', lead_sponsor_name: 'Pfizer',
  classification_confidence: 0.8, last_update_post_date: '2026-12-05',
  molecules: [{ molecule_name: 'X', catalog_match_status: 'catalog_match' }], ...over,
});
const cand = (name, extra = {}) => ({
  apollo_org_id: 'ap-' + name.toLowerCase(), name, primary_domain: name.toLowerCase() + '.com', ...extra,
});
const contact = (id) => ({ apollo_contact_id: id, full_name: 'Someone ' + id, role_category: 'procurement' });

const run = (over = {}) => DP.runDemandPipeline({
  companyId: 'co-1', now: NOW, deps: { query: makeQuery() }, ...over,
});

const called = (fn) => state.calls.filter((c) => c.fn === fn);

// ── refusals: nothing may be spent on an unclear mandate ─────────────────────

test('a stop in force refuses the run and spends nothing', async () => {
  reset({ stop: { scope_type: 'agent', scope_key: DP.AGENT, reason: 'founder halt' }, rows: [study()] });
  const r = await run();
  assert.equal(r.worked, false);
  assert.equal(r.refusal, 'stopped');
  assert.equal(called('findOrgCandidates').length, 0, 'no Apollo call behind a stop');
  assert.equal(called('generateOutreach').length, 0, 'no model call behind a stop');
  assert.equal(called('recordRefusal').length, 1, 'the refusal is recorded, not merely returned');
});

test('an unreadable kill state refuses — fail-closed, because the next step spends', async () => {
  reset({ stop: { unknown: true }, rows: [study()] });
  const r = await run();
  assert.equal(r.refusal, 'stopped');
  assert.equal(r.stop_unknown, true);
  assert.equal(called('findOrgCandidates').length, 0);
});

test('no company id refuses before touching anything', async () => {
  reset({ rows: [study()] });
  const r = await DP.runDemandPipeline({ companyId: null, now: NOW, deps: { query: makeQuery() } });
  assert.equal(r.worked, false);
  assert.equal(r.refusal, 'no_company_id');
  assert.equal(state.calls.length, 0);
});

// ── the auto path, end to end ────────────────────────────────────────────────

test('an unambiguous sponsor is resolved, enriched and drafted — and nothing is sent', async () => {
  reset({
    rows: [study()], candidates: [cand('Pfizer')],
    enrichContacts: [contact('c1'), contact('c2')],
  });
  const r = await run();
  assert.equal(r.worked, true);
  assert.equal(r.organizations_resolved, 1);
  assert.equal(r.contacts_found, 2);
  assert.equal(r.drafts_prepared, 2);
  assert.equal(state.inserts.length, 2, 'both drafts persisted to research_outreach');
  assert.equal(r.outbound_actions, 0, 'the HOLD is intact — this module cannot send');
  assert.equal(r.queued.length, 0);
  assert.equal(r.failed.length, 0);
});

test('the auto decision is written into the resolution audit, not left implicit', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  await run();
  const p = called('persistResolvedOrg')[0];
  assert.equal(p.resolution.auto_resolved, true);
  assert.equal(p.resolution.decided_by, DP.AGENT);
  assert.equal(p.resolution.auto_reason, 'unique_exact_name_match_with_domain',
    'a row nobody picked must say which rule picked it');
});

test('the claim is settled done with a finding that names what happened', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  await run();
  assert.equal(state.settled.length, 1);
  assert.equal(state.settled[0].state, 'done');
  assert.match(state.settled[0].finding, /HELD — nothing sent/);
  assert.equal(state.settled[0].purpose, 'enrich');
  assert.equal(state.settled[0].subjectType, 'opportunity');
});

test('a resolved organization with no Apollo contacts is a finished outcome, not a failure', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [] });
  const r = await run();
  assert.equal(r.organizations_resolved, 1);
  assert.equal(r.drafts_prepared, 0);
  assert.equal(r.failed.length, 0, 'Apollo having nobody is not our error');
  assert.equal(state.settled[0].state, 'done');
  assert.match(state.settled[0].finding, /no procurement or R&D\/CMC contacts/);
  assert.equal(called('generateOutreach').length, 0, 'nothing to draft, so no model spend');
});

test('a skipped draft persists no row', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  state.draft = { skipped: true };
  const r = await run();
  assert.equal(r.drafts_prepared, 0);
  assert.equal(state.inserts.length, 0);
  assert.equal(r.failed.length, 0, 'nothing actionable to pitch is a skip, not an error');
});

// ── the queue path: the half that protects the CRM ───────────────────────────

test('an ambiguous sponsor is queued, and NO enrichment credits are spent on a guess', async () => {
  reset({
    rows: [study()],
    candidates: [cand('Pfizer', { apollo_org_id: 'a' }), cand('Pfizer', { apollo_org_id: 'b' })],
  });
  const r = await run();
  assert.equal(r.queued.length, 1);
  assert.equal(r.queued[0].reason, 'ambiguous_exact_matches');
  assert.equal(r.queued[0].nct_id, 'NCT0001');
  assert.equal(r.organizations_resolved, 0);
  assert.equal(called('persistResolvedOrg').length, 0);
  assert.equal(called('findAndEnrichContacts').length, 0, 'four credits are not spent on a coin flip');
  assert.equal(called('generateOutreach').length, 0);
  assert.equal(state.inserts.length, 0);
});

test('a queued study RELEASES its claim so the founder pick can resolve it', async () => {
  reset({ rows: [study()], candidates: [cand('Novartis Institutes')] }); // no exact match
  const r = await run();
  assert.equal(r.queued[0].reason, 'no_exact_name_match');
  assert.equal(state.settled[0].state, 'released',
    'a held claim would block the existing resolve-org route and look like the pipeline ignoring it');
});

// ── duplicate prevention ─────────────────────────────────────────────────────

test('a refused claim is a skip, not a failure, and costs nothing', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], claimRefusal: 'already_done' });
  const r = await run();
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].reason, 'already_done');
  assert.equal(r.failed.length, 0);
  assert.equal(called('findOrgCandidates').length, 0, 'the claim gates the spend, not the other way round');
  assert.equal(state.settled.length, 0, 'nothing to settle — the claim was never held');
});

test('each study is claimed once, under a once window', async () => {
  reset({ rows: [study({ id: 'st-1', nct_id: 'N1' }), study({ id: 'st-2', nct_id: 'N2' })],
    candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  await run();
  assert.equal(state.claims.length, 2);
  for (const c of state.claims) {
    assert.equal(c.window, 'once', 'a study needs resolving once ever, not once per run');
    assert.equal(c.purpose, 'enrich');
  }
  assert.deepEqual(state.claims.map((c) => c.subjectId).sort(), ['st-1', 'st-2']);
});

// ── fuses ────────────────────────────────────────────────────────────────────

test('the Apollo credit fuse stops the run before the next study, and says so', async () => {
  reset({
    rows: [study({ id: 'a', nct_id: 'N1' }), study({ id: 'b', nct_id: 'N2' }), study({ id: 'c', nct_id: 'N3' })],
    candidates: [cand('Pfizer')], enrichContacts: [contact('c1')], findCredits: 1, enrichCredits: 4,
  });
  const r = await run({ maxCredits: 6, maxStudies: 3 });
  assert.equal(r.fuse, 'apollo_credits');
  assert.equal(r.organizations_resolved, 2, 'two studies at 5 credits each, then the fuse');
  assert.ok(r.credits_used >= 6);
});

test('the model-cost fuse stops the run', async () => {
  reset({
    rows: [study({ id: 'a', nct_id: 'N1' }), study({ id: 'b', nct_id: 'N2' })],
    candidates: [cand('Pfizer')], enrichContacts: [contact('c1')],
    draftUsage: { input_tokens: 100000, output_tokens: 100000 }, // ~$3 at standard rates
  });
  const r = await run({ maxUsd: 0.5, maxStudies: 2 });
  assert.equal(r.fuse, 'model_cost');
  assert.equal(r.drafts_prepared, 1, 'the first study drafted, then the fuse tripped before the second');
});

// The boundary, not just the obvious overshoot. With maxCredits 6 and 5 credits per
// study, `>=` and `>` behave identically and a mutant swapping them survives. At
// exactly the cap they diverge: `>=` stops (correct — the budget is spent), `>` works
// one more study and overspends. Same shape for the dollar fuse below.
test('the credit fuse trips AT the cap, not one study past it', async () => {
  reset({
    rows: [study({ id: 'a', nct_id: 'N1' }), study({ id: 'b', nct_id: 'N2' })],
    candidates: [cand('Pfizer')], enrichContacts: [contact('c1')], findCredits: 1, enrichCredits: 4,
  });
  const r = await run({ maxCredits: 5, maxStudies: 2 });
  assert.equal(r.organizations_resolved, 1, 'five credits spent is the five-credit budget spent');
  assert.equal(r.fuse, 'apollo_credits');
  assert.equal(r.credits_used, 5);
});

test('the dollar fuse trips AT the cap, not one study past it', async () => {
  reset({
    rows: [study({ id: 'a', nct_id: 'N1' }), study({ id: 'b', nct_id: 'N2' })],
    candidates: [cand('Pfizer')], enrichContacts: [contact('c1')],
    // 20000 in + 20000 out at $5/$25 per 1M = $0.10 + $0.50 = $0.60... use exact:
    // 10000 in ($0.05) + 18000 out ($0.45) = exactly $0.50.
    draftUsage: { input_tokens: 10000, output_tokens: 18000 },
  });
  const r = await run({ maxUsd: 0.5, maxStudies: 2 });
  assert.equal(r.est_cost_usd, 0.5, 'the first study spent exactly the cap');
  assert.equal(r.drafts_prepared, 1);
  assert.equal(r.fuse, 'model_cost');
});

test('credits spent by a study that failed part-way still count against the fuse', async () => {
  reset({
    rows: [study({ id: 'a', nct_id: 'N1' }), study({ id: 'b', nct_id: 'N2' })],
    candidates: [cand('Pfizer')], persistError: 'db down', findCredits: 5,
  });
  const r = await run({ maxCredits: 5, maxStudies: 2 });
  assert.equal(r.credits_used, 5, 'the search credit was spent even though the study failed');
  assert.equal(r.fuse, 'apollo_credits');
});

// ── mid-run stop ─────────────────────────────────────────────────────────────

test('a stop issued mid-run halts the next study rather than being noticed afterwards', async () => {
  reset({
    rows: [study({ id: 'a', nct_id: 'N1' }), study({ id: 'b', nct_id: 'N2' }), study({ id: 'c', nct_id: 'N3' })],
    candidates: [cand('Pfizer')], enrichContacts: [contact('c1')],
  });
  const AUT = require.cache[AUTONOMY].exports;
  let reads = 0;
  const real = AUT.checkStopped;
  AUT.checkStopped = async () => { reads += 1; return reads <= 2 ? null : { scope_type: 'agent', scope_key: DP.AGENT }; };
  try {
    const r = await run({ maxStudies: 3 });
    assert.equal(r.stopped_midrun, true);
    assert.equal(r.organizations_resolved, 1, 'one study worked, then the stop was honoured');
  } finally { AUT.checkStopped = real; }
});

// ── zero versus state ────────────────────────────────────────────────────────

test('an unreadable candidates table reports its state, never a confident zero', async () => {
  const err = new Error('connection reset'); err.code = '08006';
  reset({ rowsError: err });
  const r = await run();
  assert.equal(r.candidates_state, 'unreadable');
  assert.equal(r.candidates, 0);
  assert.equal(r.considered, 0);
  assert.equal(r.failed.length, 1);
  assert.equal(called('findOrgCandidates').length, 0, '"nothing to work" and "could not ask" are different answers');
});

test('a missing table is absent, not unreadable — Postgres decides which', async () => {
  const err = new Error('relation "clinical_studies" does not exist'); err.code = '42P01';
  reset({ rowsError: err });
  const r = await run();
  assert.equal(r.candidates_state, 'absent');
});

test('a misspelled column is absent too, which is why the SQL check exists', async () => {
  const err = new Error('column cs.sponsor does not exist'); err.code = '42703';
  reset({ rowsError: err });
  const r = await run();
  assert.equal(r.candidates_state, 'absent',
    'a typo surfaces as absent rather than crashing — only real Postgres catches that');
});

// ── fault isolation and settlement on every path ─────────────────────────────

test('a lookup failure settles unknown, not done — an Apollo outage must not retire a study', async () => {
  reset({ rows: [study()], candidatesError: 'Apollo org search 503' });
  const r = await run();
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].stage, 'find_candidates');
  assert.equal(state.settled[0].state, 'unknown',
    'done would permanently retire a workable study on the strength of a transient 503');
});

test('a thrown fault in one study is isolated and the claim is still settled', async () => {
  reset({
    rows: [study({ id: 'a', nct_id: 'N1' }), study({ id: 'b', nct_id: 'N2' })],
    candidates: [cand('Pfizer')], enrichContacts: [contact('c1')], throwInPersist: true,
  });
  const r = await run({ maxStudies: 2 });
  assert.equal(r.worked, true, 'the run survives a faulting study');
  assert.equal(r.failed.length, 2, 'both studies faulted and both were reported');
  assert.equal(state.settled.length, 2, 'an unsettled held claim would block the study until its lease expired');
  for (const s of state.settled) assert.equal(s.state, 'unknown');
});

test('enrichment errors are reported without failing the whole study', async () => {
  reset({
    rows: [study()], candidates: [cand('Pfizer')],
    enrichContacts: [contact('c1')], enrichErrors: ['procurement enrich x: 429'],
  });
  const r = await run();
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].stage, 'enrich');
  assert.equal(r.drafts_prepared, 1, 'the contact that did come back was still worked');
  assert.equal(state.settled[0].state, 'done');
});

// ── ranking actually drives the order of work ────────────────────────────────

test('the highest-weight study is worked first, not the first row the database returned', async () => {
  reset({
    rows: [
      study({ id: 'weak', nct_id: 'NWEAK', molecules: [{ catalog_match_status: 'sourcing_opportunity' }] }),
      study({ id: 'strong', nct_id: 'NSTRONG', molecules: [{ catalog_match_status: 'catalog_match' }] }),
    ],
    candidates: [cand('Pfizer')], enrichContacts: [contact('c1')],
  });
  await run({ maxStudies: 1 });
  assert.equal(state.claims.length, 1);
  assert.equal(state.claims[0].subjectId, 'strong');
});

test('unpitchable studies are never claimed, so they cost nothing', async () => {
  reset({ rows: [study({ molecules: [{ catalog_match_status: 'unknown' }] })], candidates: [cand('Pfizer')] });
  const r = await run();
  assert.equal(r.candidates, 1, 'the row was read');
  assert.equal(r.considered, 0, 'but it is not workable');
  assert.equal(state.claims.length, 0);
  assert.equal(called('findOrgCandidates').length, 0);
});

test('the stop check is made as CONSEQUENTIAL — this run spends money and writes people', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  await run();
  assert.ok(state.stopChecks.length >= 1, 'the kill switch was consulted');
  for (const c of state.stopChecks) {
    assert.equal(c.consequential, true,
      'a read-mostly check would let a soft stop through, and the next step buys Apollo credits');
  }
  // Judged by the REAL matcher. This asserted an array of rows, the shape matchStop cannot read, so it
  // passed while an operator's stop on this agent or workflow matched nothing (2026-12-23).
  const id = require.resolve('../../autonomy');
  const stubbed = require.cache[id];
  delete require.cache[id]; // this file stubs the module; the matcher under judgement must be the real one
  const { matchStop } = require(id);
  require.cache[id] = stubbed;
  const { scopes } = state.stopChecks[0];
  for (const [scope_type, scope_key] of [['agent', DP.AGENT], ['workflow', DP.WORKFLOW], ['global', '']]) {
    assert.ok(matchStop([{ scope_type, scope_key, reason: 'stop' }], scopes, true), `${scope_type} stop must match`);
  }
});

// ── §4: A COMPLETED TASK MUST INITIATE THE NEXT ONE ──────────────────────────
//
// Before this, prepareOutreachApprovals had ZERO callers. The cron wrote held drafts four times a
// day and nothing turned them into approval items — the "disconnected automations" §4 forbids,
// invisible because every piece worked on its own. These tests are about the SEAM, so they stub
// the campaign lookup, the run opener and the bridge rather than re-testing any of them.

const okCampaign = (over = {}) => ({
  id: 'camp-1', status: 'active', objective_id: 'obj-1',
  sender_identity: 'naren@abiozen.com', sender_user_id: 'u-1', content_digest: 'd1', ...over,
});

// A run opener that records what it was asked for and hands back a context carrying a runId —
// which the pipeline's own context does NOT have.
function runStub(result) {
  const seen = [];
  return {
    seen,
    run: {
      beginObjectiveRun: async (spec) => {
        seen.push(spec);
        if (result && result.duplicate) return { duplicate: true, intentKey: spec.intentKey, runId: null, context: null };
        return {
          duplicate: false, runId: 'run-9',
          context: Object.freeze({ companyId: 'co-1', objectiveId: spec.objectiveId, runId: 'run-9' }),
        };
      },
    },
  };
}

function bridgeStub(result = { prepared: 2 }) {
  const seen = [];
  return { seen, bridge: { prepareOutreachApprovals: async (args) => { seen.push(args); return result; } } };
}

test('with no active campaign the run prepares nothing and says why, by name', async () => {
  reset({ rows: [study()] });
  const b = bridgeStub();
  const r = await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: null, refusal: 'no_active_campaign', detail: 'nobody authorized sending' }) },
    ...b,
  } });
  assert.equal(r.approvals.prepared, 0);
  assert.equal(r.approvals.refusal, 'no_active_campaign');
  assert.match(r.approvals.detail, /authorized/);
  assert.equal(b.seen.length, 0, 'the bridge must not be reached without an authorization');
});

test('two active campaigns refuse rather than the run choosing an authorization', async () => {
  reset({ rows: [study()] });
  const b = bridgeStub();
  const r = await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: null, refusal: 'ambiguous_active_campaigns', candidates: ['a', 'b'] }) },
    ...b,
  } });
  assert.equal(r.approvals.refusal, 'ambiguous_active_campaigns');
  assert.equal(b.seen.length, 0);
});

test('a campaign naming no objective refuses — an approval needs a run, a run needs an objective', async () => {
  reset({ rows: [study()] });
  const b = bridgeStub();
  const rs = runStub();
  const r = await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: okCampaign({ objective_id: null }), refusal: null }) },
    ...rs, ...b,
  } });
  assert.equal(r.approvals.refusal, 'campaign_without_objective');
  assert.equal(r.approvals.campaign_id, 'camp-1');
  assert.equal(rs.seen.length, 0, 'no run is opened against a missing objective');
  assert.equal(b.seen.length, 0);
});

test('the run is opened on the CAMPAIGN’s objective, and the bridge gets that run’s id', async () => {
  // The first version of this wiring passed ctx.runId, which does not exist on the pipeline's
  // context — so every run refused `no_run_id` while looking wired. This is that bug.
  reset({ rows: [study()] });
  const rs = runStub();
  const b = bridgeStub({ prepared: 3 });
  const r = await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: okCampaign(), refusal: null }) },
    ...rs, ...b,
  } });

  assert.equal(rs.seen.length, 1);
  assert.equal(rs.seen[0].objectiveId, 'obj-1', 'the objective comes from the campaign, not from this run');
  assert.equal(rs.seen[0].agent, DP.AGENT);

  assert.equal(b.seen.length, 1);
  assert.equal(b.seen[0].runId, 'run-9', 'the bridge must receive the OPENED run, not an absent ctx.runId');
  assert.ok(b.seen[0].runId, 'a null runId would make the bridge refuse no_run_id');
  assert.equal(b.seen[0].objectiveId, 'obj-1');
  assert.equal(b.seen[0].campaignId, 'camp-1');
  assert.equal(b.seen[0].ownerUserId, 'u-1', 'the owner is the campaign’s authorizing human');
  assert.equal(r.approvals.prepared, 3);
  assert.equal(r.approvals.run_id, 'run-9');
});

test('the intent key carries the session, so four daily runs are four intents and not one', async () => {
  // beginObjectiveRun's default key is one run per workflow per objective per DAY. On that default
  // only the first of the four scheduled runs could ever prepare anything.
  const deps = (rs) => ({
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: okCampaign(), refusal: null }) },
    ...rs, ...bridgeStub(),
  });
  const rs = runStub();
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  const r1 = await run({ now: new Date('2026-12-11T09:37:00Z'), deps: deps(rs) });
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  await run({ now: new Date('2026-12-11T15:37:00Z'), deps: deps(rs) });
  assert.equal(rs.seen.length, 2);
  assert.notEqual(rs.seen[0].intentKey, rs.seen[1].intentKey, 'two runs must not collapse into one intent');
  assert.match(rs.seen[0].intentKey, /obj-1/);
  assert.ok(r1.approvals.prepared >= 0);
});

test('a duplicate intent is reported by name, not as a silent zero', async () => {
  reset({ rows: [study()] });
  const rs = runStub({ duplicate: true });
  const b = bridgeStub();
  const r = await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: okCampaign(), refusal: null }) },
    ...rs, ...b,
  } });
  assert.equal(r.approvals.refusal, 'duplicate_intent');
  assert.equal(b.seen.length, 0);
});

test('a preparation fault never costs the run its discovery work', async () => {
  // A run that resolved, enriched and drafted successfully must not report failure because the
  // step after it declined. The fault is recorded; the drafts still count.
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  const r = await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => { throw new Error('campaign table unreachable'); } },
    ...bridgeStub(),
  } });
  assert.equal(r.approvals.refusal, 'preparation_faulted');
  assert.match(r.approvals.detail, /unreachable/);
  assert.ok(r.failed.some((f) => f.stage === 'approvals'), 'the fault is recorded, not swallowed');
  assert.equal(r.organizations_resolved, 1, 'the discovery work still stands');
});

// ── AN OPENED RUN MUST BE CLOSED ─────────────────────────────────────────────
//
// beginObjectiveRun leaves the run non-terminal. Opening one and walking away leaks it:
// uq_agent_runs_one_active exists to refuse a second live run of the same workflow against the
// same objective, and the recovery sweep treats a non-terminal run past its runtime declaration as
// hung. So from the SECOND pipeline run onward, preparation could be refused or swept as stale —
// while the chain looked like it was working. This was nearly shipped.

function ledgerStub() {
  const finished = [];
  return { finished, ledger: { finish: async (runId, opts) => { finished.push({ runId, opts }); return {}; } } };
}

test('the opened run is finished after a successful preparation', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  const L = ledgerStub();
  const r = await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: okCampaign(), refusal: null }) },
    ...runStub(), ...bridgeStub({ prepared: 1 }), ...L,
  } });
  assert.equal(r.approvals.prepared, 1);
  assert.equal(L.finished.length, 1, 'the run was opened and never closed');
  assert.equal(L.finished[0].runId, 'run-9');
  assert.deepEqual(L.finished[0].opts, {}, 'a normal completion carries no error');
});

test('the opened run is finished WITH the error when preparation throws', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  const L = ledgerStub();
  const r = await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: okCampaign(), refusal: null }) },
    ...runStub(), ...L,
    bridge: { prepareOutreachApprovals: async () => { throw new Error('approval table unreachable'); } },
  } });
  assert.equal(L.finished.length, 1, 'a throw must not leak the run');
  assert.equal(L.finished[0].runId, 'run-9');
  assert.match(L.finished[0].opts.error, /unreachable/);
  // And the fault is still reported rather than swallowed by the finish.
  assert.equal(r.approvals.refusal, 'preparation_faulted');
  assert.ok(r.failed.some((f) => f.stage === 'approvals'));
});

test('a refused preparation closes the run normally — a governed refusal is not a failed run', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  const L = ledgerStub();
  const r = await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: okCampaign(), refusal: null }) },
    ...runStub(), ...L,
    bridge: { prepareOutreachApprovals: async () => ({ prepared: 0, refusal: 'no_sendable_contacts' }) },
  } });
  assert.equal(r.approvals.refusal, 'no_sendable_contacts');
  assert.equal(L.finished.length, 1);
  assert.deepEqual(L.finished[0].opts, {}, 'a refusal is the system working, not the run failing');
});

test('no run is opened and none is finished when nothing authorizes a send', async () => {
  reset({ rows: [study()], candidates: [cand('Pfizer')], enrichContacts: [contact('c1')] });
  const L = ledgerStub();
  const rs = runStub();
  await run({ deps: {
    query: makeQuery(),
    campaign: { resolveSoleActiveCampaign: async () => ({ campaign: null, refusal: 'no_active_campaign' }) },
    ...rs, ...bridgeStub(), ...L,
  } });
  assert.equal(rs.seen.length, 0, 'no run should be opened without an authorization');
  assert.equal(L.finished.length, 0, 'and nothing to finish');
});
