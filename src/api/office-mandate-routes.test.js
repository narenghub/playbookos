// ── THE MANDATE SURFACE ADDS A SURFACE AND NO AUTHORITY ─────────────────────
//
//   node --test src/api/office-mandate-routes.test.js
//
// Two kinds of assertion, and the split is deliberate. The gates are asserted STRUCTURALLY — that
// authMiddleware and adminOnly are actually attached to every route — because a handler that
// validates beautifully behind no gate is an open endpoint, and a test that only drives handlers
// would never notice. The authority rules are then driven as functions.
//
// The failure this guards against is not "a field was missing". It is a surface that lets a
// request NAME ITS OWN AUTHOR, which is the manufactured founder authority the directive
// prohibits, or that quietly accepts release_mode and so lifts the external-email HOLD through a
// creation request.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'preflight';

const SCOPE = require.resolve(path.join(__dirname, '../lib/office/scope'));
const CAMPAIGN = require.resolve(path.join(__dirname, '../lib/office/campaign'));
const CM = require.resolve(path.join(__dirname, '../lib/office/commercial-manager'));
const DB = require.resolve(path.join(__dirname, '../lib/db'));
const AUTONOMY = require.resolve(path.join(__dirname, '../lib/autonomy'));
// §3: campaign creation establishes a PENDING campaign-specific authorization request, which
// needs a run to attach to and the objective's policy to bind. Both are stubbed so the test can
// assert WHAT was prepared, not merely that the route returned 201.
const RUNS = require.resolve(path.join(__dirname, '../lib/office/run'));
const APPROVAL = require.resolve(path.join(__dirname, '../lib/office/approval'));
const FIRST20 = require.resolve(path.join(__dirname, '../lib/research/first20-import'));

const state = {};
function reset(over = {}) {
  Object.assign(state, {
    company: { companyId: 'co-1' },
    createdObjective: { id: 'ob-1', status: 'draft' },
    objectiveStatus: { id: 'ob-1', status: 'active' },
    createdCampaign: { id: 'camp-1', status: 'draft', content_digest: 'cd' },
    activatedCampaign: { id: 'camp-1', status: 'active' },
    approval: { status: 'approved' },
    approvalThrows: null,
    createObjectiveThrows: null,
    createCampaignThrows: null,
    rows: [],
    calls: [],
    campaignsAbsent: false,
    stops: [],
    stopsThrow: null,
    // Explicit defaults, because reset() only clears keys it names: a key set by one test and
    // absent here would persist into the next, which makes test ORDER significant. That exact leak
    // made the audit-failure test read 404 instead of 500, because a prior test's releaseModeRow
    // was still null.
    checkStopped: undefined,
    checkStoppedThrows: null,
    releaseModeRow: undefined,
    releaseModeThrows: null,
    decisionRecordThrows: null,
    members: [],
    attention: { overdue: [], unacknowledged: [] },
    exceptions: [],
    workforceThrows: null,
    objective: { id: 'ob-1', status: 'active', approval_policy: 'founder_approves_external' },
    // beginObjectiveRun returns the frozen company context under `context`, and a caller that
    // writes needs it. The default carried runId and rootRunId only, which predates the import
    // route — every success case failed with no_company_context against a route that was right.
    // The no-context shape is still exercised, by the one case that is about it.
    beginRun: { duplicate: false, runId: 'run-1', rootRunId: 'run-1',
      context: Object.freeze({ companyId: 'co-1' }) },
    beginRunThrows: null,
    prepared: { id: 'ap-camp-1' },
    prepareThrows: null,
    campaignRow: null,
    // The first-20 import. `activeObjectives` drives the objective resolution the route does when
    // the founder sends no body: zero refuses, two refuses, one proceeds.
    activeObjectives: [{ id: 'ob-1', objective: 'Acquire pharmaceutical API customers' }],
    activeObjectivesThrow: null,
    importCounts: { organizations: { created: 14, existing: 0 }, contacts: { created: 16, existing: 0 },
      drafts: { created: 10, existing: 0 }, prospects: { created: 16, existing: 0 }, sent: 0 },
    importThrows: null,
    importCalls: [],
  }, over);
}

function install(mod, exports) {
  require.cache[mod] = { id: mod, filename: mod, loaded: true, exports };
}

// The routes file destructures `query` at module load, so the stub must decide from the start
// rather than be swapped later — a later swap would leave the captured reference untouched, which
// is a real property of that file and not something to work around.
install(DB, { query: async (sql) => {
  const q = String(sql);
  state.calls.push({ fn: 'query', sql: q.slice(0, 40) });
  if (state.campaignsAbsent && /office_campaigns/.test(q)) {
    const e = new Error('relation "office_campaigns" does not exist'); e.code = '42P01'; throw e;
  }
  return { rows: state.rows };
} });
install(CM, {
  AGENT: 'abiozen-commercial-manager',
  DEFAULT_MAX_ITEMS: 25,
  resolveSoleCompanyForAgent: async () => state.company,
});
install(SCOPE, {
  listObjectives: async () => { state.calls.push({ fn: 'listObjectives' }); return state.rows; },
  createObjective: async (spec) => {
    state.calls.push({ fn: 'createObjective', spec });
    if (state.createObjectiveThrows) throw state.createObjectiveThrows;
    return state.createdObjective;
  },
  setObjectiveReleaseMode: async (args) => {
    state.calls.push({ fn: 'setObjectiveReleaseMode', args });
    if (state.releaseModeThrows) throw state.releaseModeThrows;
    return state.releaseModeRow === undefined
      ? { id: args.id, status: 'active', release_mode: args.releaseMode,
        company_id: args.companyId, previous_release_mode: 'explicit' }
      : state.releaseModeRow;
  },
  ceoSetObjectiveStatus: async (args) => {
    state.calls.push({ fn: 'ceoSetObjectiveStatus', args });
    return state.objectiveStatus;
  },
  listWorkforce: async () => { state.calls.push({ fn: 'listWorkforce' }); if (state.workforceThrows) throw state.workforceThrows; return state.members; },
  listAssignmentAttention: async () => { state.calls.push({ fn: 'listAssignmentAttention' }); return state.attention; },
  listOpenExceptions: async () => { state.calls.push({ fn: 'listOpenExceptions' }); return state.exceptions; },
  getObjective: async (ctx, id) => { state.calls.push({ fn: 'getObjective', id }); return state.objective; },
  activeObjectivesForApproval: async (ctx) => {
    state.calls.push({ fn: 'activeObjectivesForApproval', ctx });
    if (state.activeObjectivesThrow) throw state.activeObjectivesThrow;
    return state.activeObjectives;
  },
  approvalReleaseState: async (ctx, id) => {
    state.calls.push({ fn: 'approvalReleaseState', id });
    if (state.approvalThrows) throw state.approvalThrows;
    return state.approval;
  },
});
install(AUTONOMY, {
  // The kill switch, which is what actually stops a send. Read-only from this surface.
  listStops: async () => { state.calls.push({ fn: 'listStops' }); if (state.stopsThrow) throw state.stopsThrow; return state.stops; },
  // THE COMMISSIONING PAGE'S ACTUAL QUESTION. Absent from this mock until 2026-12-15, which is
  // why nothing caught that the route read a `.stopped` field that checkStopped never returns.
  // The real contract: THE MATCHING STOP ROW, or null when the action may proceed.
  recordAutonomyDecision: async (args) => {
    state.calls.push({ fn: 'recordAutonomyDecision', args });
    if (state.decisionRecordThrows) throw state.decisionRecordThrows;
  },
  checkStopped: async (scopes, opts) => {
    state.calls.push({ fn: 'checkStopped', scopes, consequential: opts && opts.consequential });
    if (state.checkStoppedThrows) throw state.checkStoppedThrows;
    return state.checkStopped === undefined ? null : state.checkStopped;
  },
  SCOPE_TYPES: ['global', 'company', 'agent', 'workflow', 'capability'],
  CAPABILITIES: ['email.send', 'whatsapp.send', 'llm.call'],
});
install(CAMPAIGN, {
  listCampaigns: async () => {
    state.calls.push({ fn: 'listCampaigns' });
    if (state.campaignsAbsent) {
      const e = new Error('relation "office_campaigns" does not exist'); e.code = '42P01'; throw e;
    }
    return state.rows;
  },
  createCampaign: async (ctx, spec) => {
    state.calls.push({ fn: 'createCampaign', spec });
    if (state.createCampaignThrows) throw state.createCampaignThrows;
    return state.createdCampaign;
  },
  activateCampaign: async (ctx, args) => {
    state.calls.push({ fn: 'activateCampaign', args });
    if (state.activateThrows) throw state.activateThrows;
    return state.activatedCampaign;
  },
  getCampaign: async (ctx, id) => {
    state.calls.push({ fn: 'getCampaign', id });
    return state.campaignRow || { id, company_id: ctx.companyId, terms_digest: 'td',
      content_digest: 'cd', sender_identity: 'sales@abiozen.com', sender_user_id: 'u-1',
      permitted_content: { kinds: ['prospect_outreach'] }, audience_definition: { fixture: true },
      max_total: 50, max_per_day: 10, max_touches_per_recipient: 1,
      min_hours_between_touches: 72, ends_at: '2026-12-31T00:00:00Z', objective_id: 'ob-1' };
  },
  // The REAL pure builder and the REAL constant, not a stub: the point of the assertions below is
  // that the payload the route prepares is the one the verifier will check, and a stubbed builder
  // would let those two drift while the test stayed green.
  CAMPAIGN_AUTHORIZATION_KIND: require('../lib/office/campaign').CAMPAIGN_AUTHORIZATION_KIND,
  campaignAuthorizationPayload: require('../lib/office/campaign').campaignAuthorizationPayload,
});

install(RUNS, {
  beginObjectiveRun: async (spec) => {
    state.calls.push({ fn: 'beginObjectiveRun', spec });
    if (state.beginRunThrows) throw state.beginRunThrows;
    return state.beginRun;
  },
});

// Stubbed because this file drives handlers against a stubbed `query`: the real importer would
// issue real SQL and read `{ rows: state.rows }` back as though it had written something. What is
// under test here is WHICH context the route hands it, not what it writes — check-first20-import-db.js
// runs the real importer against a real cluster for that.
install(FIRST20, {
  // Mirrors the real module's interface: the closed dataset list the route validates against.
  DATASET_NAMES: Object.freeze(['metabolomics', 'medchem']),
  importFirst20: async ({ ctx, dataset }) => {
    state.importCalls.push({ ctx, dataset });
    if (state.importThrows) throw state.importThrows;
    return state.importCounts;
  },
});

install(APPROVAL, {
  prepare: async (ctx, spec) => {
    state.calls.push({ fn: 'prepare', ctx, spec });
    if (state.prepareThrows) throw state.prepareThrows;
    return state.prepared;
  },
});

const ROUTER = require('./office-mandate.routes');

// ── driving a route ─────────────────────────────────────────────────────────

function layerFor(method, routePath) {
  const l = ROUTER.stack.find((x) => x.route && x.route.path === routePath && x.route.methods[method]);
  assert.ok(l, `no ${method.toUpperCase()} ${routePath} route`);
  return l;
}

// The handler is the LAST function in the chain; the ones before it are the gates.
async function call(method, routePath, { body = {}, params = {}, user } = {}) {
  const layer = layerFor(method, routePath);
  const chain = layer.route.stack.map((s) => s.handle);
  const handler = chain[chain.length - 1];
  const res = { statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; } };
  await handler({ body, params, user }, res);
  return res;
}

const FOUNDER = { id: 'u-naren', email: 'naren@abiozen.com', role: 'admin' };

const GOOD_OBJECTIVE = {
  objective: 'Acquire pharmaceutical API customers',
  autonomyTier: 'bounded', approvalPolicy: 'all_consequential', budgetUsd: 20,
};
const GOOD_CAMPAIGN = {
  senderIdentity: 'sales@abiozen.com',
  permittedContentKinds: ['prospect_outreach'],
  maxTotal: 50, maxPerDay: 10, maxTouchesPerRecipient: 1,
  endsAt: new Date(Date.now() + 7 * 864e5).toISOString(),
  // objectiveId is REQUIRED since the §3 correction: the campaign's authorization binds the
  // objective's operating policy, so a campaign with no objective has no policy to bind and no
  // run to account its authorization against. Every case below that is about something else —
  // sender domain, permitted content, limits, expiry — needs it present to reach what it tests.
  objectiveId: 'ob-1',
};

// ── the gates are ATTACHED, not merely intended ─────────────────────────────

test('every mandate route is behind authMiddleware and adminOnly', () => {
  const routes = ROUTER.stack.filter((l) => l.route).map((l) => l.route);
  // Eight: two creates, two activations, one objective STATUS change, one read, the first-20
  // prospect IMPORT, and the supplier-letter PREPARE. The status route was added because pausing an
  // objective was not reachable from the application at all — ceoSetObjectiveStatus accepts the
  // whole CEO vocabulary and only 'active' was exposed, so the founder could start autonomous work
  // and could not stop it.
  //
  // THE SEVENTH DOOR. The import persists the researched prospects, contacts and drafts under one
  // authenticated founder action. It writes kernel ownership rows, so it is adminOnly like the rest,
  // and it takes its company from a run on the stored objective rather than from its caller — it
  // cannot choose a company. It holds no transport and sends nothing.
  //
  // THE EIGHTH DOOR (2026-12-13 §6): the supplier-letter surface, which PREPARES a supplier_email
  // approval and holds no transport (asserted in supplier-letters-route.test.js).
  //
  // Counted rather than listed loosely, so a tenth door cannot appear without this line changing.
  //
  // THE NINTH DOOR is POST /office/commercial/discovery/run — the Run Now action. It is adminOnly,
  // it takes no body, and it is the one mandate route that does work on the outside world: it reads
  // public pages. It does NOT pass through withAlerts, which is why runDiscovery checks the kill
  // switch itself; that is asserted by execution in check-discovery-run-db.js, not here.
  //
  // THE TENTH DOOR is GET /office/commercial/finance — the money, read-only. Invoices, payments and
  // commercial fulfillments became real records on 2026-12-13, and without this route they were
  // reachable only by SQL, which is precisely what the founder's "I should not need Claude Code,
  // DevTools, SQL or SSH" rules out. It is a GET on purpose: issuing an invoice and recording a
  // payment are financial acts, and bundling a write path into the route that makes the records
  // VISIBLE would be taking an authorization that was not given.
  //
  // THE TWELFTH DOOR is GET /office/commercial/commissioning — what is blocking commercial
  // execution, answered by CALLING the guards rather than describing them. It exists because the
  // founder's "communication HOLD versus internal discovery conflict" was, at root, that an idle
  // worker and a held worker looked identical from outside: the only signal was a JSON advisory on
  // /health. Also a GET, for the same reason as the finance read — it reports, it does not hold.
  //
  // THE THIRTEENTH AND FOURTEENTH DOORS (founder directive 2026-12-14, "fix both, then deploy"):
  // POST /office/commercial/attest-first20 records the founder's attestation that an institution
  // published an address — it requires the exact attestation text and writes only the dataset's
  // published, sendable contacts, by id. POST /office/mandate/campaigns/:id/prepare-outreach turns
  // held drafts into PENDING approvals under an ACTIVE campaign. Neither holds a transport; each
  // approval is still decided and released individually.
  // THE FIFTEENTH DOOR is POST /office/mandate/objectives/:id/release-mode — Decision A. Until
  // 2026-12-15 release_mode had read sites only, so the founder could authorize unattended release
  // and have nowhere to record it. It grants and revokes the HUMAN-IN-THE-LOOP requirement only;
  // the kill switch still decides whether anything sends at all, and the response states which
  // stop is holding external email so a grant can never read as an activation.
  // THE SIXTEENTH, SEVENTEENTH AND EIGHTEENTH DOORS are the execution node, added 2026-12-16 with
  // the worker port: GET /office/worker/status, POST /office/worker/enrollment-token and
  // POST /office/worker/tasks. The third one exists because `enqueueTask` had no caller anywhere in
  // the application — every caller in the repository was a check script — so the worker would have
  // enrolled, authenticated, polled and found an empty queue for ever, with the chain broken at its
  // first hop while every component passed its own tests. The second exists because minting an
  // enrollment token was a library call and a CLI wrapper, and enrolling the office iMac is a
  // founder action that belongs in the application rather than in a console command.
  // THE NINETEENTH DOOR is POST /office/worker/synthetic-company, added 2026-12-18. A restricted
  // worker — every freshly enrolled machine, since synthetic_only defaults to true — may claim work
  // only for a company marked synthetic, and a company-less diagnostic is excluded by the same
  // predicate (NULL IN (SELECT …) is NULL, never true). With no synthetic company in existence and
  // no route to create one, a newly enrolled iMac could execute NOTHING, not even synthetic.echo,
  // so the controlled acceptance that must precede real-company activation could not be run. This
  // door opens that in the safe direction only: it is insert-only and refuses to hand back a
  // company it did not create unless that company is already synthetic. setCompanySynthetic stays
  // off every route, as its own comment requires — flipping an EXISTING company reaches all the
  // real work already under it, which is a different act from creating an empty one.
  // THE TWENTIETH AND TWENTY-FIRST DOORS, added 2026-12-19, both because the acceptance run proved
  // the surface was half-migrated. POST /office/worker/synthetic-company/retire is the companion to
  // the nineteenth: a fixture could be CREATED and not put away, so it stayed active, and a second
  // active company refuses every admin route still resolving by the sole-company rule — including
  // the objective STATUS route, which is how a runaway objective is paused. Create-without-retire
  // left the only options as leaving it or editing the database by hand. Its predicate carries
  // `AND is_synthetic = true`, so it cannot archive a real tenant however it is called.
  // POST /office/mandate/agent-assignment writes the agent->company mapping that
  // resolveCompanyForAgent consults first. With one company its sole-company fallback always
  // answered, so the table was never written and nothing needed to write it; with two it refuses
  // and NAMES that mapping as the remedy — while no route existed to create it, so the instruction
  // an operator was handed was not executable. It is not a tenant boundary: resolveCompanyContext
  // still takes no company parameter and agent_runs still welds (objective_id, company_id).
  // THE TWENTY-FOURTH DOOR, added 2026-12-20. POST /office/mandate/company registers a REAL tenant.
  // Until it existed the only company-creation door on any route was the nineteenth, which forces a
  // `synthetic-` slug — so admitting a real company (EstateNex, authorized that day) meant a
  // hand-written INSERT against production, carrying no reason, no actor and no audit row. It is the
  // mirror of the nineteenth and inherits both of its structural properties: insert-only, so it
  // cannot reach a row it did not create, and it refuses to return a company of the wrong kind — the
  // nineteenth will not hand back a real company, this will not hand back a synthetic fixture.
  // Neither can convert one into the other; that is still setCompanySynthetic, reachable from no
  // route at all.
  // THE TWENTY-FIFTH DOOR, added 2026-12-22. POST /office/worker/cloud-claimer/provision creates
  // the Railway-side execution identity. Cloud-eligible work — every report.*,
  // analysis.procurement, retrieve.business_data — needs nothing from the office iMac: the server
  // gathers the facts and the handler is a pure formatter, which is why those runs take 0-6 ms.
  // Until this existed, that work still queued for one machine in one office and waited whenever it
  // was restricted, asleep or mid-redeploy. The identity is enrolled with NO execution
  // capabilities, so the claim query itself keeps hardware and GUI types exclusive to the iMac.
  assert.equal(routes.length, 25,
    'twenty-five routes: three creates, one cloud-claimer provision, two activations, one status change, one release-mode decision, '
    + 'one founder-activation preview (read-only), '
    + 'four reads, one import, one supplier-letter prepare, one discovery run-now, one attestation, '
    + 'one campaign prepare, three for the execution node (status, enrollment token, assign), '
    + 'one real-company registration without which admitting a tenant means a hand-written INSERT, '
    + 'one synthetic-company create without which a restricted node has nothing it may execute, '
    + 'one synthetic-company retire without which the fixture cannot be put away, and one '
    + 'agent-company assignment without which the ambiguity refusal recommends an unreachable fix');
  for (const r of routes) {
    const names = r.stack.map((s) => s.handle.name);
    assert.ok(names.length >= 3,
      `${r.path} has ${names.length} handler(s); a mandate route needs two gates and a handler`);
    assert.ok(names.includes('authMiddleware'), `${r.path} is not behind authMiddleware`);
    assert.ok(names.includes('adminOnly'), `${r.path} is not behind adminOnly`);
  }
});

// ── authority comes from the session ────────────────────────────────────────

test('the objective author is the authenticated user, never the body', async () => {
  reset();
  const r = await call('post', '/office/mandate/objectives', { body: GOOD_OBJECTIVE, user: FOUNDER });
  assert.equal(r.statusCode, 201);
  assert.equal(state.calls.find((c) => c.fn === 'createObjective').spec.createdBy, 'naren@abiozen.com');
});

test('a body naming its own author is REFUSED, not ignored', async () => {
  // Ignoring it would leave a request that reads, to the next person, as though it worked.
  for (const key of ['createdBy', 'created_by']) {
    reset();
    const r = await call('post', '/office/mandate/objectives',
      { body: { ...GOOD_OBJECTIVE, [key]: 'someone.else@elsewhere.com' }, user: FOUNDER });
    assert.equal(r.statusCode, 400, `${key} must be refused`);
    assert.equal(r.body.code, 'field_not_settable');
    assert.ok(r.body.fields.includes(key));
    assert.equal(state.calls.filter((c) => c.fn === 'createObjective').length, 0);
  }
});

test('release_mode cannot be set through a creation request — that would lift the HOLD', async () => {
  for (const key of ['release_mode', 'releaseMode']) {
    reset();
    const r = await call('post', '/office/mandate/objectives',
      { body: { ...GOOD_OBJECTIVE, [key]: 'on_approval' }, user: FOUNDER });
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.code, 'field_not_settable');
    assert.match(r.body.detail.join(' '), /lifting the external communication HOLD|see release_mode/);
  }
});

test('a created objective is a DRAFT with release_mode explicit, and says so', async () => {
  reset();
  const r = await call('post', '/office/mandate/objectives', { body: GOOD_OBJECTIVE, user: FOUNDER });
  assert.equal(r.body.release_mode, 'explicit');
  assert.match(r.body.note, /DRAFT/);
  assert.match(r.body.note, /still needs a human release/);
});

test('no authenticated actor creates nothing', async () => {
  reset();
  const r = await call('post', '/office/mandate/objectives', { body: GOOD_OBJECTIVE, user: null });
  assert.equal(r.statusCode, 401);
  assert.equal(state.calls.filter((c) => c.fn === 'createObjective').length, 0);
});

// ── closed vocabularies ─────────────────────────────────────────────────────

test('the autonomy tier and approval policy are validated against the closed sets', async () => {
  reset();
  let r = await call('post', '/office/mandate/objectives',
    { body: { ...GOOD_OBJECTIVE, autonomyTier: 'unlimited' }, user: FOUNDER });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.code, 'bad_autonomy_tier');
  assert.deepEqual(r.body.permitted, ['none', 'supervised', 'bounded']);

  reset();
  r = await call('post', '/office/mandate/objectives',
    { body: { ...GOOD_OBJECTIVE, approvalPolicy: 'whatever' }, user: FOUNDER });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.code, 'bad_approval_policy');
});

test('an omitted tier or policy is refused rather than defaulted', async () => {
  for (const field of ['autonomyTier', 'approvalPolicy']) {
    reset();
    const body = { ...GOOD_OBJECTIVE }; delete body[field];
    const r = await call('post', '/office/mandate/objectives', { body, user: FOUNDER });
    assert.equal(r.statusCode, 400, `${field} must not be defaulted — it is a policy decision`);
  }
});

test('an absent expenditure limit is reported as unbounded rather than left as a null', async () => {
  reset();
  const body = { ...GOOD_OBJECTIVE }; delete body.budgetUsd;
  const r = await call('post', '/office/mandate/objectives', { body, user: FOUNDER });
  assert.equal(r.statusCode, 201);
  assert.match(r.body.note, /No objective-level expenditure limit was set/);
});

test('a negative or unreadable budget is refused', async () => {
  for (const v of [-1, 'lots', NaN]) {
    reset();
    const r = await call('post', '/office/mandate/objectives',
      { body: { ...GOOD_OBJECTIVE, budgetUsd: v }, user: FOUNDER });
    assert.equal(r.statusCode, 400, `budgetUsd ${JSON.stringify(v)} must be refused`);
  }
});

// ── activation records who did it ───────────────────────────────────────────

test('activating an objective records the authenticated activator', async () => {
  reset();
  const r = await call('post', '/office/mandate/objectives/:id/activate',
    { params: { id: 'ob-1' }, user: FOUNDER });
  assert.equal(r.statusCode, 200);
  const c = state.calls.find((x) => x.fn === 'ceoSetObjectiveStatus');
  assert.equal(c.args.actor, 'naren@abiozen.com');
  assert.equal(c.args.status, 'active');
  assert.equal(c.args.companyId, 'co-1', 'scoped by company, so one company cannot activate another’s');
});

test('activating an objective that does not exist is a 404, not a success', async () => {
  reset({ objectiveStatus: null });
  const r = await call('post', '/office/mandate/objectives/:id/activate',
    { params: { id: 'nope' }, user: FOUNDER });
  assert.equal(r.statusCode, 404);
});

// ── the campaign's communication identity ───────────────────────────────────

test('a sender outside the authenticated domain is refused', async () => {
  reset();
  const r = await call('post', '/office/mandate/campaigns',
    { body: { ...GOOD_CAMPAIGN, senderIdentity: 'sales@othercompany.com' }, user: FOUNDER });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.code, 'sender_outside_your_domain');
  assert.equal(state.calls.filter((c) => c.fn === 'createCampaign').length, 0,
    'authorizing a send as another company is not something this surface may do');
});

test('a different local part in the same domain is legitimate', async () => {
  reset();
  const r = await call('post', '/office/mandate/campaigns', { body: GOOD_CAMPAIGN, user: FOUNDER });
  assert.equal(r.statusCode, 201);
  assert.equal(state.calls.find((c) => c.fn === 'createCampaign').spec.senderIdentity, 'sales@abiozen.com');
});

test('the sender must be a single well-formed address', async () => {
  for (const bad of ['', 'not-an-address', 'a@b.com, c@d.com', null]) {
    reset();
    const r = await call('post', '/office/mandate/campaigns',
      { body: { ...GOOD_CAMPAIGN, senderIdentity: bad }, user: FOUNDER });
    assert.equal(r.statusCode, 400, `senderIdentity ${JSON.stringify(bad)} must be refused`);
  }
});

test('the accountable user is the authenticated id, never the body', async () => {
  reset();
  await call('post', '/office/mandate/campaigns', { body: GOOD_CAMPAIGN, user: FOUNDER });
  const spec = state.calls.find((c) => c.fn === 'createCampaign').spec;
  assert.equal(spec.senderUserId, 'u-naren');
  assert.equal(spec.createdBy, 'naren@abiozen.com');
});

test('a body naming its own sender user is refused', async () => {
  for (const key of ['senderUserId', 'sender_user_id']) {
    reset();
    const r = await call('post', '/office/mandate/campaigns',
      { body: { ...GOOD_CAMPAIGN, [key]: 'u-someone' }, user: FOUNDER });
    assert.equal(r.statusCode, 400);
    assert.equal(r.body.code, 'field_not_settable');
  }
});

// ── campaign policy: content, volume, duration ──────────────────────────────

test('permitted content is required, not defaulted', async () => {
  // An omitted value would make an active campaign that refuses every draft with no indication why.
  reset();
  const body = { ...GOOD_CAMPAIGN }; delete body.permittedContentKinds;
  const r = await call('post', '/office/mandate/campaigns', { body, user: FOUNDER });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.code, 'permitted_content_required');
  assert.match(r.body.detail, /prospect_outreach/);
});

test('the volume limits must be positive integers', async () => {
  for (const [field, v] of [['maxTotal', 0], ['maxPerDay', -2], ['maxTouchesPerRecipient', 1.5],
    ['maxTotal', 'many']]) {
    reset();
    const r = await call('post', '/office/mandate/campaigns',
      { body: { ...GOOD_CAMPAIGN, [field]: v }, user: FOUNDER });
    assert.equal(r.statusCode, 400, `${field}=${v} must be refused`);
    assert.equal(r.body.code, 'bad_volume_limit');
    assert.equal(r.body.field, field);
  }
});

test('a campaign with no end, or one already ended, is refused', async () => {
  reset();
  let body = { ...GOOD_CAMPAIGN }; delete body.endsAt;
  let r = await call('post', '/office/mandate/campaigns', { body, user: FOUNDER });
  assert.equal(r.body.code, 'bad_ends_at');
  assert.match(r.body.detail, /standing authorization to mail/);

  reset();
  body = { ...GOOD_CAMPAIGN, endsAt: new Date(Date.now() - 864e5).toISOString() };
  r = await call('post', '/office/mandate/campaigns', { body, user: FOUNDER });
  assert.equal(r.body.code, 'ends_at_in_past');
});

test("createCampaign's own refusal is relayed as a 400 with its sentence intact", async () => {
  reset({ createCampaignThrows: new Error('createCampaign requires maxTotal: a campaign missing any of these is a contact list with a name') });
  const r = await call('post', '/office/mandate/campaigns', { body: GOOD_CAMPAIGN, user: FOUNDER });
  assert.equal(r.statusCode, 400);
  assert.match(r.body.error, /contact list with a name/);
});

// ── campaign activation verifies the approval rather than storing a string ──

test('activation without an approval id is refused', async () => {
  reset();
  const r = await call('post', '/office/mandate/campaigns/:id/activate',
    { params: { id: 'camp-1' }, body: {}, user: FOUNDER });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.code, 'approval_required');
  assert.match(r.body.detail, /not authorization to send/);
});

test('an approval that does not exist does not activate anything', async () => {
  reset({ approval: null });
  const r = await call('post', '/office/mandate/campaigns/:id/activate',
    { params: { id: 'camp-1' }, body: { approvalId: 'made-up' }, user: FOUNDER });
  assert.equal(r.statusCode, 404);
  assert.equal(state.calls.filter((c) => c.fn === 'activateCampaign').length, 0,
    'activateCampaign only STORES the id, so an unverified string would make the control decorative');
});

test('an approval that is not granted does not activate anything', async () => {
  for (const status of ['pending', 'rejected', 'superseded']) {
    reset({ approval: { status } });
    const r = await call('post', '/office/mandate/campaigns/:id/activate',
      { params: { id: 'camp-1' }, body: { approvalId: 'ap-1' }, user: FOUNDER });
    assert.equal(r.statusCode, 409, `${status} must not activate`);
    assert.equal(r.body.code, 'approval_not_granted');
    assert.equal(state.calls.filter((c) => c.fn === 'activateCampaign').length, 0);
  }
});

test('an unreadable approval refuses — an unverifiable authorization is not one', async () => {
  reset({ approvalThrows: new Error('db down') });
  const r = await call('post', '/office/mandate/campaigns/:id/activate',
    { params: { id: 'camp-1' }, body: { approvalId: 'ap-1' }, user: FOUNDER });
  assert.equal(r.statusCode, 503);
  assert.equal(r.body.code, 'approval_unreadable');
  assert.equal(state.calls.filter((c) => c.fn === 'activateCampaign').length, 0);
});

test('an approved approval activates, and the activator is recorded', async () => {
  reset();
  const r = await call('post', '/office/mandate/campaigns/:id/activate',
    { params: { id: 'camp-1' }, body: { approvalId: 'ap-1' }, user: FOUNDER });
  assert.equal(r.statusCode, 200);
  const c = state.calls.find((x) => x.fn === 'activateCampaign');
  assert.equal(c.args.activatedBy, 'naren@abiozen.com');
  assert.equal(c.args.approvalId, 'ap-1');
  assert.ok(state.calls.findIndex((x) => x.fn === 'approvalReleaseState')
    < state.calls.findIndex((x) => x.fn === 'activateCampaign'),
    'the approval is verified BEFORE the campaign is activated');
});

test('a campaign that is not a draft is not re-activated', async () => {
  reset({ activatedCampaign: null });
  const r = await call('post', '/office/mandate/campaigns/:id/activate',
    { params: { id: 'camp-1' }, body: { approvalId: 'ap-1' }, user: FOUNDER });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.code, 'not_activatable');
});

// ── reading the mandate back ────────────────────────────────────────────────

// ── THE HOLD, AND THE TWO SENTENCES THAT WENT STALE ────────────────────────
//
// This block has been wrong twice. First it asserted the detail matched /No caller releases/, which
// was true until the prospect executor was wired. Then I replaced it with "release_mode holds it"
// and these tests asserted THAT — but the release route passes requireExplicitRelease: true, so
// 'explicit' refuses an AUTONOMOUS caller and the authenticated human route goes straight through.
// Both versions of this test would have kept passing while the surface told the founder the
// opposite of the truth.
//
// So they are now pinned to the two MECHANISMS, separately: the kill switch for whether anything
// may send, and release_mode for whether it may send with no human in the loop.
test('external email is OPEN when no stop covers it, and says so plainly', async () => {
  reset({ rows: [{ id: 'ob-1', objective: 'Q1', status: 'active', release_mode: 'explicit' }] });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.holds.external_email, 'OPEN',
    'with no stop in force an authenticated release WOULD reach the provider');
  assert.match(r.body.holds.external_email_detail, /WOULD reach the provider/);
  assert.match(r.body.holds.external_email_detail, /circumstance, not policy/);
  // And the autonomous half is held, which is a different fact about a different caller.
  assert.equal(r.body.holds.autonomous_release, 'HELD');
});

test('a capability stop on email.send reports external email STOPPED, with its reason', async () => {
  reset({
    rows: [{ id: 'ob-1', objective: 'Q1', status: 'active', release_mode: 'on_approval' }],
    stops: [{ scope_type: 'capability', scope_key: 'email.send', reason: 'held pending acceptance' }],
  });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.holds.external_email, 'STOPPED');
  assert.equal(r.body.holds.external_email_stop.scope_key, 'email.send');
  assert.equal(r.body.holds.external_email_stop.reason, 'held pending acceptance');
  // Promoted objectives do not matter once sending is stopped outright, and the surface must not
  // report the lifted autonomous policy as though anything could leave.
  assert.equal(r.body.holds.autonomous_release, 'PERMITTED');
  assert.match(r.body.holds.external_email_detail, /neither an autonomous caller nor an/);
});

test('a global stop also stops external email', async () => {
  reset({ stops: [{ scope_type: 'global', scope_key: null, reason: 'everything halted' }] });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.holds.external_email, 'STOPPED');
});

test('a stop on some OTHER capability does not stop email', async () => {
  reset({ stops: [{ scope_type: 'capability', scope_key: 'whatsapp.send', reason: 'unrelated' }] });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.holds.external_email, 'OPEN',
    'a stop on another capability must not be read as covering email');
});

test('an unreadable kill switch is UNKNOWN, which is not stopped', async () => {
  reset({ stopsThrow: new Error('autonomy_stops unreadable') });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.holds.external_email, 'UNKNOWN');
  assert.match(r.body.holds.external_email_detail, /not a confirmed safe state/);
});

test('autonomous release is HELD while every active objective says explicit', async () => {
  reset({ rows: [
    { id: 'ob-1', objective: 'Q1 supply', status: 'active', release_mode: 'explicit' },
    { id: 'ob-2', objective: 'old one', status: 'met', release_mode: 'on_approval' },
  ] });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.holds.autonomous_release, 'HELD');
  assert.equal(r.body.holds.autonomous_release_basis, 'objectives.release_mode');
  assert.equal(r.body.holds.active_objectives, 1, 'a closed objective is not an active one');
  assert.deepEqual(r.body.holds.promoted_objectives, []);
  // The surface must say that this does NOT hold the human route, or HELD is read as "nothing
  // can leave" — which is the error this test exists because of.
  assert.match(r.body.holds.autonomous_release_detail, /does NOT hold the authenticated release route/);
});

test('one promoted ACTIVE objective reports autonomous release as permitted, and names it', async () => {
  reset({ rows: [
    { id: 'ob-1', objective: 'Q1 supply', status: 'active', release_mode: 'explicit' },
    { id: 'ob-2', objective: 'Outreach', status: 'active', release_mode: 'on_approval' },
  ] });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.holds.autonomous_release, 'PERMITTED');
  assert.deepEqual(r.body.holds.promoted_objectives, [{ id: 'ob-2', objective: 'Outreach' }]);
});

test('a promoted objective that is NOT active does not permit autonomous release', async () => {
  reset({ rows: [{ id: 'ob-9', objective: 'draft', status: 'draft', release_mode: 'on_approval' }] });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.holds.autonomous_release, 'HELD');
});

test('unreadable objectives make autonomous release UNKNOWN, which is not held', async () => {
  reset({ rows: [] });
  const SCOPE2 = require.resolve('../lib/office/scope');
  const real = require.cache[SCOPE2].exports.listObjectives;
  require.cache[SCOPE2].exports.listObjectives = async () => { throw new Error('pool gone'); };
  try {
    const r = await call('get', '/office/mandate', { user: FOUNDER });
    assert.equal(r.body.holds.autonomous_release, 'UNKNOWN');
    assert.match(r.body.holds.autonomous_release_detail, /Unknown is not held/);
  } finally { require.cache[SCOPE2].exports.listObjectives = real; }
});

test('the surface records that a non-active objective is refused at execution', async () => {
  // The executor gate and this surface must not drift: a paused objective is refused by both, and
  // the founder reading the mandate should see that pausing is load-bearing.
  reset();
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.match(r.body.holds.non_active_objective, /objective_not_active/);
});

test('the mandate reports the roster, because authorization without capacity is not operating', async () => {
  reset();
  const empty = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(empty.body.workforce.active_members, 0);
  assert.match(empty.body.workforce.detail, /authorization without capacity/);

  reset({ members: [
    { user_id: 'u-a', eligible_categories: 'qualified_lead' },
    { user_id: 'u-b', eligible_categories: '' },
  ] });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.workforce.active_members, 2);
  assert.equal(r.body.workforce.eligible_for_something, 1);
  assert.equal(r.body.workforce.eligible_for_nothing, 1,
    'a member eligible for nothing reads as staffed and is not');
});

test('an absent workforce table is absent, not an empty roster', async () => {
  const e = new Error('relation "office_workforce" does not exist'); e.code = '42P01';
  reset({ workforceThrows: e });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.workforce.state, 'absent');
  assert.ok(!('active_members' in r.body.workforce), 'an absent table must not report a count');
});

test('overdue and unacknowledged assignments are reported separately', async () => {
  reset({ attention: { overdue: [{ id: 'a1' }, { id: 'a2' }], unacknowledged: [{ id: 'a3' }] } });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.assignments.overdue, 2);
  assert.equal(r.body.assignments.unacknowledged, 1);
  assert.match(r.body.assignments.detail, /different/);
});

test('unassigned-work exceptions are counted as their own number', async () => {
  reset({ exceptions: [
    { id: 'ex-unassigned-co-1-qualified_lead-2026-12-12', reason: 'no eligible employee', sla_breached: true },
    { id: 'ex-send-abc', reason: 'a send failed', sla_breached: false },
  ] });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.exceptions.open, 2);
  assert.equal(r.body.exceptions.unassigned_work, 1);
  assert.equal(r.body.exceptions.breached, 1);
});

test('the mandate names where each expenditure limit lives', async () => {
  reset();
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.ok('aggregate_daily_usd' in r.body.expenditure);
  assert.ok('on_error' in r.body.expenditure);
  assert.ok('pilot_total_usd' in r.body.expenditure, 'the pilot total is named beside the effective figure');
  // Apollo is its own currency and nothing stores it, so the surface says so in its own field
  // rather than in a sentence at the end of a note.
  assert.equal(r.body.expenditure.apollo_credits.state, 'unaccounted');
  assert.match(r.body.expenditure.apollo_credits.detail, /separate currency/);
  assert.match(r.body.expenditure.note, /\$18 production \/ \$2 staging/);
});

test('an absent campaign table is reported as absent, not as zero campaigns', async () => {
  reset({ campaignsAbsent: true });
  const r = await call('get', '/office/mandate', { user: FOUNDER });
  assert.equal(r.body.campaigns.state, 'absent',
    'no mandate surface has ever been used is a reportable state, not zero campaigns');
  assert.ok(Array.isArray(r.body.objectives), 'the readable half is still reported');
});

// ── no company, no mandate ──────────────────────────────────────────────────

test('an ambiguous or missing company is a 409 on every write route', async () => {
  for (const [method, routePath, body, params] of [
    ['post', '/office/mandate/objectives', GOOD_OBJECTIVE, {}],
    ['post', '/office/mandate/objectives/:id/activate', {}, { id: 'ob-1' }],
    ['post', '/office/mandate/campaigns', GOOD_CAMPAIGN, {}],
    ['post', '/office/mandate/campaigns/:id/activate', { approvalId: 'ap-1' }, { id: 'camp-1' }],
  ]) {
    reset({ company: { refusal: 'ambiguous_company', detail: '2 active companies' } });
    const r = await call(method, routePath, { body, params, user: FOUNDER });
    assert.equal(r.statusCode, 409, `${routePath} must refuse without one active company`);
    assert.equal(r.body.refusal, 'ambiguous_company');
  }
});

// ── THE CEILING THAT ACTUALLY BINDS ────────────────────────────────────────
//
// `aggregate_daily_usd` used to be the raw env var, so an UNSET variable reported `null` — which
// reads as "no limit" and is the exact opposite of the truth: poolCapUsd falls back to the $20
// pilot figure. These tests pin the effective figure and its source, because the $18/$2
// production/staging partition exists only while that variable is set in each environment.
// Saves and restores both the figure and the deployment signal, because these cases differ only
// in whether the process looks deployed — and a leaked RAILWAY_PROJECT_ID would silently change
// every later test in this file.
async function withEnv(vars, fn) {
  const prev = {};
  for (const k of Object.keys(vars)) prev[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { return await fn(); } finally {
    for (const k of Object.keys(vars)) {
      if (prev[k] === undefined) delete process.env[k]; else process.env[k] = prev[k];
    }
  }
}

test('an unset aggregate cap OUTSIDE a deployment reports the pilot figure, not null', async () => {
  reset();
  await withEnv({ LLM_AGGREGATE_DAILY_CAP_USD: undefined, RAILWAY_PROJECT_ID: undefined,
    RAILWAY_ENVIRONMENT_NAME: undefined, RAILWAY_ENVIRONMENT: undefined,
    RAILWAY_SERVICE_ID: undefined, NODE_ENV: 'test' }, async () => {
    const r = await call('get', '/office/mandate', { user: FOUNDER });
    assert.equal(r.body.expenditure.aggregate_daily_usd, 20,
      'an unset variable must report the figure that binds, never null');
    assert.equal(r.body.expenditure.aggregate_source, 'pilot_default');
    assert.equal(r.body.expenditure.ceiling_configured, false);
    assert.equal(r.body.expenditure.deployed_environment, false);
  });
});

// ── THE CASE THE DIRECTIVE IS ABOUT ────────────────────────────────────────
//
// Production was in exactly this state on 2026-12-12: deployed, no figure, enforcing the whole
// $20 pilot total from one of two deployments. The surface must now report a refusal rather than
// a comfortable-looking $20.
test('an unset aggregate cap IN a deployment reports a refusal, not the pilot total', async () => {
  reset();
  await withEnv({ LLM_AGGREGATE_DAILY_CAP_USD: undefined, RAILWAY_PROJECT_ID: 'proj_test' }, async () => {
    const r = await call('get', '/office/mandate', { user: FOUNDER });
    assert.equal(r.body.expenditure.aggregate_daily_usd, 0);
    assert.equal(r.body.expenditure.aggregate_source, 'unconfigured_in_deployment');
    assert.equal(r.body.expenditure.ceiling_configured, false);
    assert.equal(r.body.expenditure.deployed_environment, true);
    assert.match(r.body.expenditure.ceiling_note, /LLM_AGGREGATE_DAILY_CAP_USD/);
  });
});

test('the authorized production share is reported as the set figure in a deployment', async () => {
  reset();
  await withEnv({ LLM_AGGREGATE_DAILY_CAP_USD: '18', RAILWAY_PROJECT_ID: 'proj_test' }, async () => {
    const r = await call('get', '/office/mandate', { user: FOUNDER });
    assert.equal(r.body.expenditure.aggregate_daily_usd, 18);
    assert.equal(r.body.expenditure.aggregate_source, 'environment');
    assert.equal(r.body.expenditure.ceiling_configured, true);
    assert.equal(r.body.expenditure.pilot_total_usd, 20,
      'the pilot total is still visible, so an $18 share is not mistaken for the whole budget');
  });
});

test('a set aggregate cap is reported as the set figure, and named as set', async () => {
  reset();
  await withEnv({ LLM_AGGREGATE_DAILY_CAP_USD: '18' }, async () => {
    const r = await call('get', '/office/mandate', { user: FOUNDER });
    assert.equal(r.body.expenditure.aggregate_daily_usd, 18);
    assert.equal(r.body.expenditure.aggregate_source, 'environment');
    assert.equal(r.body.expenditure.ceiling_configured, true);
  });
});

test('a junk aggregate cap does not report itself as an enforced figure', async () => {
  // poolCapUsd falls back to the pilot figure on a non-finite or negative value, and the surface
  // must report what binds rather than echoing the junk back as a ceiling.
  reset();
  const prev = process.env.LLM_AGGREGATE_DAILY_CAP_USD;
  process.env.LLM_AGGREGATE_DAILY_CAP_USD = 'eighteen';
  try {
    const r = await call('get', '/office/mandate', { user: FOUNDER });
    assert.equal(r.body.expenditure.aggregate_daily_usd, 20);
  } finally {
    if (prev === undefined) delete process.env.LLM_AGGREGATE_DAILY_CAP_USD;
    else process.env.LLM_AGGREGATE_DAILY_CAP_USD = prev;
  }
});

// ══ §3 — CREATION ESTABLISHES A PENDING CAMPAIGN-SPECIFIC AUTHORIZATION ════
//
// Founder directive 2026-12-12 §3: "Campaign creation must establish a pending campaign-specific
// authorization request."
//
// Before this, nothing in the system created an approval ABOUT a campaign. That absence is why
// activation had to accept an approval of some other kind — there was nothing else to point it at.

test('creating a campaign prepares a pending authorization bound to it', async () => {
  reset();
  const r = await call('post', '/office/mandate/campaigns', { user: FOUNDER, body: GOOD_CAMPAIGN });
  assert.equal(r.statusCode, 201);
  assert.equal(r.body.authorization.status, 'pending');
  assert.equal(r.body.authorization.approval_id, 'ap-camp-1');
  assert.equal(r.body.authorization_refusal, null);

  const prep = state.calls.find((c) => c.fn === 'prepare');
  assert.ok(prep, 'an authorization was actually prepared, not merely reported');
  assert.equal(prep.spec.actionKind, 'authorize_campaign');
  assert.equal(prep.ctx.runId, 'run-1', 'the approval attaches to the run that will act');
  // Bound to the exact terms the directive lists.
  const p = prep.spec.actionPayload;
  assert.equal(p.campaign_id, 'camp-1');
  assert.equal(p.company_id, 'co-1');
  assert.equal(p.terms_digest, 'td');
  assert.equal(p.content_digest, 'cd');
  assert.equal(p.sender_identity, 'sales@abiozen.com');
  assert.deepEqual(p.recipient_scope, { fixture: true });
  assert.equal(p.max_total, 50);
  assert.equal(p.max_per_day, 10);
  assert.equal(p.max_touches_per_recipient, 1);
  assert.equal(p.expires_at, '2026-12-31T00:00:00Z');
  assert.equal(p.operating_policy, 'founder_approves_external',
    'the applicable operating policy comes from the objective and is bound into the approval');
});

test('the authorization is owned by the authenticated founder, so a self-approval is recorded as one', async () => {
  reset();
  await call('post', '/office/mandate/campaigns', { user: FOUNDER, body: GOOD_CAMPAIGN });
  const prep = state.calls.find((c) => c.fn === 'prepare');
  assert.equal(prep.spec.ownerUserId, FOUNDER.id,
    'ownerUserId is the requester, so approving it is visibly a self-approval rather than an '
    + 'anonymous one — §4 permits it for routine commercial campaigns WITH audit history');
  assert.match(prep.spec.reason, /Authorize campaign camp-1/);
  assert.match(prep.spec.reason, /50 total/);
});

test('a campaign with no objective is refused, because there is no policy to bind', async () => {
  reset();
  const { objectiveId, ...noObjective } = GOOD_CAMPAIGN;
  const r = await call('post', '/office/mandate/campaigns', { user: FOUNDER, body: noObjective });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.code, 'objective_required');
  assert.equal(state.calls.some((c) => c.fn === 'createCampaign'), false,
    'and nothing was created');
});

test('an objective outside this company cannot supply the policy', async () => {
  reset({ objective: null });
  const r = await call('post', '/office/mandate/campaigns', { user: FOUNDER, body: GOOD_CAMPAIGN });
  assert.equal(r.statusCode, 201, 'the draft still exists — it is harmless and cannot send');
  assert.equal(r.body.authorization, null);
  assert.equal(r.body.authorization_refusal.code, 'no_such_objective');
  assert.match(r.body.note, /could NOT be created/);
});

test('a failure preparing the authorization is reported, never reported as success', async () => {
  for (const [field, thrown, code] of [
    ['beginRunThrows', Object.assign(new Error('objective is not active'), { code: 'objective_not_active' }), 'objective_not_active'],
    ['prepareThrows', new Error('prepare requires a reason'), 'authorization_request_failed'],
  ]) {
    reset({ [field]: thrown });
    const r = await call('post', '/office/mandate/campaigns', { user: FOUNDER, body: GOOD_CAMPAIGN });
    assert.equal(r.statusCode, 201);
    assert.equal(r.body.authorization, null);
    assert.equal(r.body.authorization_refusal.code, code);
    assert.match(r.body.note, /refuses any approval not bound to this campaign/,
      'and the note says plainly that the draft cannot be activated');
  }
});

// ══ ACTIVATION RELAYS A BINDING REFUSAL AS A REFUSAL, NOT A SERVER FAULT ═══

test('an unbound approval is a 409 naming the binding that failed, not a 500', async () => {
  for (const code of ['unrelated_approval', 'authorization_for_another_campaign',
    'authorization_for_another_company', 'campaign_changed_since_authorization',
    'no_such_approval', 'approval_not_granted', 'authorization_payload_unreadable']) {
    reset({ activateThrows: Object.assign(new Error(`refused: ${code}`), { code }) });
    const r = await call('post', '/office/mandate/campaigns/:id/activate',
      { user: FOUNDER, params: { id: 'camp-1' }, body: { approvalId: 'ap-whatever' } });
    assert.equal(r.statusCode, 409, code);
    assert.equal(r.body.code, code);
    assert.equal(r.body.ok, false);
  }
});

test('an unreadable approval store is a 503, because it is not a statement about the request', async () => {
  reset({ activateThrows: Object.assign(new Error('db down'), { code: 'authorization_unreadable' }) });
  const r = await call('post', '/office/mandate/campaigns/:id/activate',
    { user: FOUNDER, params: { id: 'camp-1' }, body: { approvalId: 'ap-1' } });
  assert.equal(r.statusCode, 503);
  assert.equal(r.body.code, 'authorization_unreadable');
});

test('an unexpected failure is still a 500 — the relay did not swallow everything', async () => {
  reset({ activateThrows: new Error('something else entirely') });
  const r = await call('post', '/office/mandate/campaigns/:id/activate',
    { user: FOUNDER, params: { id: 'camp-1' }, body: { approvalId: 'ap-1' } });
  assert.equal(r.statusCode, 500);
  assert.equal(r.body.code, 'activate_failed');
});

// ══ THE PRIORITY THE SCHEMA WILL ACTUALLY ACCEPT ═══════════════════════════
//
// The route sent `Number(b.priority) : 1` — a NUMBER — while objectives carries
// `CHECK (priority IN ('P0','P1','P2','P3'))`. Every objective creation therefore failed with a
// 500 from Postgres, and this file did not notice because scope.createObjective is STUBBED here:
// these tests assert what the route PASSES, and the schema is what ACCEPTS. The acceptance run
// against a real migrated database found it on its first execution.
//
// Pinned against the schema's own vocabulary, read out of the DDL rather than restated, so a
// change to either side fails here.

const SCHEMA_DDL = require('../lib/office/schema').DDL.join('\n');

test('the objective priority the route sends is one the schema accepts', async () => {
  reset();
  const r = await call('post', '/office/mandate/objectives', { user: FOUNDER, body: GOOD_OBJECTIVE });
  assert.equal(r.statusCode, 201);
  const sent = state.calls.find((c) => c.fn === 'createObjective').spec.priority;
  const m = SCHEMA_DDL.match(/CONSTRAINT objectives_priority_check CHECK \(priority IN \(([^)]*)\)\)/);
  assert.ok(m, 'the priority constraint is still in the DDL — if it moved, this test is pinned to nothing');
  const allowed = m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
  assert.ok(allowed.includes(String(sent)),
    `the route sent priority ${JSON.stringify(sent)}, which the schema does not accept (${allowed.join(', ')})`);
  assert.equal(sent, 'P1', 'and the default is P1');
});

test('each priority the schema accepts is passed through unchanged', async () => {
  for (const p of ['P0', 'P1', 'P2', 'P3', 'p2']) {
    reset();
    const r = await call('post', '/office/mandate/objectives',
      { user: FOUNDER, body: { ...GOOD_OBJECTIVE, priority: p } });
    assert.equal(r.statusCode, 201, p);
    assert.equal(state.calls.find((c) => c.fn === 'createObjective').spec.priority, p.toUpperCase());
  }
});

test('a priority the schema cannot store is a 400, not a 500 from Postgres', async () => {
  for (const p of [1, 0, 'P9', 'urgent', 'high', -1, 'P', {}]) {
    reset();
    const r = await call('post', '/office/mandate/objectives',
      { user: FOUNDER, body: { ...GOOD_OBJECTIVE, priority: p } });
    assert.equal(r.statusCode, 400, `priority ${JSON.stringify(p)}`);
    assert.equal(r.body.code, 'bad_priority');
    assert.equal(state.calls.some((c) => c.fn === 'createObjective'), false,
      'and nothing was attempted against the database');
  }
});

// ══ PAUSING AN OBJECTIVE, WHICH HAD NO SURFACE AT ALL ══════════════════════
//
// The activate route hardcodes status 'active'. Nothing exposed 'paused', so the founder could
// start autonomous work through the application and could not stop it — while a paused objective
// IS refused at the execution boundary (execute.js, objective_not_active). A control nobody can
// reach is the shape this codebase keeps finding in itself.

test('the founder can pause an objective through the application', async () => {
  reset({ objectiveStatus: { id: 'ob-1', status: 'paused' } });
  const r = await call('post', '/office/mandate/objectives/:id/status',
    { user: FOUNDER, params: { id: 'ob-1' }, body: { status: 'paused' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.objective.status, 'paused');
  assert.equal(r.body.changed_by, FOUNDER.email);
  const call0 = state.calls.find((c) => c.fn === 'ceoSetObjectiveStatus');
  assert.equal(call0.args.status, 'paused');
  assert.equal(call0.args.id, 'ob-1');
  assert.equal(call0.args.actor, FOUNDER.email, 'and the change names the human who made it');
  assert.match(r.body.note, /refused at the execution boundary/,
    'the note says what pausing actually stops, so it is not read as merely descheduling');
});

test('the whole CEO vocabulary is reachable except activation', async () => {
  for (const status of ['paused', 'draft', 'met', 'missed', 'cancelled']) {
    reset({ objectiveStatus: { id: 'ob-1', status } });
    const r = await call('post', '/office/mandate/objectives/:id/status',
      { user: FOUNDER, params: { id: 'ob-1' }, body: { status } });
    assert.equal(r.statusCode, 200, status);
    assert.equal(state.calls.find((c) => c.fn === 'ceoSetObjectiveStatus').args.status, status);
  }
});

test('the status route is not a second activation door', async () => {
  reset();
  const r = await call('post', '/office/mandate/objectives/:id/status',
    { user: FOUNDER, params: { id: 'ob-1' }, body: { status: 'active' } });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.code, 'use_the_activate_route');
  assert.equal(state.calls.some((c) => c.fn === 'ceoSetObjectiveStatus'), false,
    'turning work ON stays the one route that names what it does');
});

test('a status the CEO vocabulary does not hold is refused before the database', async () => {
  for (const status of ['suspended', 'stopped', '', undefined, 'DELETED', 42]) {
    reset();
    const r = await call('post', '/office/mandate/objectives/:id/status',
      { user: FOUNDER, params: { id: 'ob-1' }, body: { status } });
    assert.equal(r.statusCode, 400, JSON.stringify(status));
    assert.equal(r.body.code, 'bad_status');
    assert.equal(state.calls.some((c) => c.fn === 'ceoSetObjectiveStatus'), false);
  }
});

test('status is case-insensitive, because a founder typing PAUSED means paused', async () => {
  reset({ objectiveStatus: { id: 'ob-1', status: 'paused' } });
  const r = await call('post', '/office/mandate/objectives/:id/status',
    { user: FOUNDER, params: { id: 'ob-1' }, body: { status: '  PAUSED  ' } });
  assert.equal(r.statusCode, 200);
  assert.equal(state.calls.find((c) => c.fn === 'ceoSetObjectiveStatus').args.status, 'paused');
});

test('an objective in another company is a 404, not a silent no-op', async () => {
  reset({ objectiveStatus: null });
  const r = await call('post', '/office/mandate/objectives/:id/status',
    { user: FOUNDER, params: { id: 'ob-elsewhere' }, body: { status: 'paused' } });
  assert.equal(r.statusCode, 404);
  assert.equal(r.body.code, 'no_such_objective');
});

// ── THE ONE FOUNDER ACTION THAT PERSISTS THE FIRST-20 PROSPECTS ─────────────
//
// Owner directive 2026-12-13: "Provide one simple authenticated founder action to initiate the
// import. Verify persistence and idempotency." Persistence and idempotency are verified against a
// real cluster by check-first20-import-db.js. What is verified HERE is the thing that file cannot
// see: which objective the route acts under, and whose company the write is authorized by.
//
// The first version of this route required { objectiveId } in the body, which made the founder
// action two actions — one of them "go and find a UUID". These cases pin the resolution that
// replaced it, including both of its refusals, because a resolution that quietly picks the
// earliest active objective would attach a Director's import to whichever row sorted first.

test('no body at all: the route resolves the sole active objective and imports', async () => {
  reset();
  const r = await call('post', '/office/commercial/import-first20', { user: FOUNDER });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.ok, true);
  // The run was begun against the objective the route found, not one the caller named.
  const run = state.calls.find((c) => c.fn === 'beginObjectiveRun');
  assert.ok(run, 'no run was begun');
  assert.equal(run.spec.objectiveId, 'ob-1');
  assert.equal(run.spec.trigger, 'founder_action');
  assert.equal(run.spec.workflow, 'first20-import');
  assert.equal(state.importCalls.length, 1);
});

test('the import defaults to the metabolomics dataset and passes a chosen dataset through', async () => {
  reset();
  await call('post', '/office/commercial/import-first20', { user: FOUNDER });
  assert.equal(state.importCalls[0].dataset, 'metabolomics');
  reset();
  await call('post', '/office/commercial/import-first20', { user: FOUNDER, body: { dataset: 'medchem' } });
  assert.equal(state.importCalls.length, 1);
  assert.equal(state.importCalls[0].dataset, 'medchem');
  const run = state.calls.find((c) => c.fn === 'beginObjectiveRun');
  assert.match(run.spec.triggerDetail, /medchem/);
});

test('an unknown dataset is refused with the permitted list, and nothing is imported', async () => {
  reset();
  const r = await call('post', '/office/commercial/import-first20', { user: FOUNDER, body: { dataset: 'everyone' } });
  assert.equal(r.statusCode, 400);
  assert.equal(r.body.error, 'unknown_dataset');
  assert.deepEqual([...r.body.permitted].sort(), ['medchem', 'metabolomics']);
  assert.equal(state.importCalls.length, 0);
  assert.ok(!state.calls.some((c) => c.fn === 'beginObjectiveRun'), 'a run was begun for a refused dataset');
});

test('counts come back per table, so running it twice is checkable from the answer', async () => {
  reset();
  const first = await call('post', '/office/commercial/import-first20', { user: FOUNDER });
  assert.equal(first.body.organizations.created, 14);
  // A second run reports zero created and the same totals. A route answering {ok:true} both times
  // would be indistinguishable from one duplicating everything.
  reset({ importCounts: { organizations: { created: 0, existing: 14 }, contacts: { created: 0, existing: 16 },
    drafts: { created: 0, existing: 10 }, prospects: { created: 0, existing: 16 }, sent: 0 } });
  const second = await call('post', '/office/commercial/import-first20', { user: FOUNDER });
  assert.equal(second.body.organizations.created, 0);
  assert.equal(second.body.organizations.existing, 14);
});

test('this path reports that it sent nothing, because it holds no transport', async () => {
  reset();
  const r = await call('post', '/office/commercial/import-first20', { user: FOUNDER });
  assert.equal(r.body.sent, 0);
});

test('no active objective is a refusal that names the remedy, and imports nothing', async () => {
  reset({ activeObjectives: [] });
  const r = await call('post', '/office/commercial/import-first20', { user: FOUNDER });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.error, 'no_active_objective');
  assert.match(r.body.detail, /objectives/);
  assert.equal(state.importCalls.length, 0, 'refused and imported anyway');
  assert.ok(!state.calls.some((c) => c.fn === 'beginObjectiveRun'), 'began a run after refusing');
});

test('two active objectives REFUSE and name them rather than picking the earliest', async () => {
  reset({ activeObjectives: [
    { id: 'ob-1', objective: 'Acquire pharmaceutical API customers' },
    { id: 'ob-2', objective: 'Federal contracting' },
  ] });
  const r = await call('post', '/office/commercial/import-first20', { user: FOUNDER });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.error, 'ambiguous_objective');
  assert.equal(r.body.objectives.length, 2);
  assert.equal(state.importCalls.length, 0);
});

test('an explicit objectiveId is the way through the ambiguous case', async () => {
  reset({ activeObjectives: [
    { id: 'ob-1', objective: 'Acquire pharmaceutical API customers' },
    { id: 'ob-2', objective: 'Federal contracting' },
  ] });
  const r = await call('post', '/office/commercial/import-first20', { user: FOUNDER, body: { objectiveId: 'ob-2' } });
  assert.equal(r.statusCode, 200);
  const run = state.calls.find((c) => c.fn === 'beginObjectiveRun');
  assert.equal(run.spec.objectiveId, 'ob-2');
  // Given one, the route does not go looking — the lookup is for the case with no answer supplied.
  assert.ok(!state.calls.some((c) => c.fn === 'activeObjectivesForApproval'),
    'resolved an objective it was already given');
});

test('the import is authorized by the RUN context, never by a company in the body', async () => {
  reset({ beginRun: { duplicate: false, runId: 'run-1', rootRunId: 'run-1',
    context: Object.freeze({ companyId: 'co-from-run' }) } });
  const r = await call('post', '/office/commercial/import-first20', {
    user: FOUNDER, body: { companyId: 'co-attacker', organizationId: 'co-attacker' } });
  assert.equal(r.statusCode, 200);
  assert.equal(state.importCalls.length, 1);
  assert.equal(state.importCalls[0].ctx.companyId, 'co-from-run');
});

test('a run that yields no company context refuses instead of importing', async () => {
  // beginObjectiveRun answers { duplicate, runId, rootRunId, context }; reading `ctx` instead of
  // `context` yielded undefined here until a real run was run, which is why this is pinned.
  reset({ beginRun: { duplicate: false, runId: 'run-1', rootRunId: 'run-1' } });
  const r = await call('post', '/office/commercial/import-first20', { user: FOUNDER });
  assert.equal(r.statusCode, 409);
  assert.equal(r.body.error, 'no_company_context');
  assert.equal(state.importCalls.length, 0);
});

// ── THE COMMISSIONING PAGE MUST BE ABLE TO REPORT A HOLD ────────────────────
//
// On 2026-12-15 production had fifteen stops in force, capability:email.send among them, and this
// page reported all three capabilities as not-stopped. The route read `r.stopped`; checkStopped
// returns THE MATCHING STOP ROW, which has no such field, so the expression was always false and
// the matched stop's own reason sat beside it in `because` looking like a footnote.
//
// Nothing caught it because checkStopped was absent from this file's autonomy mock entirely, so
// every existing assertion exercised the catch branch instead of the contract. These three pin
// all three states against the real return shape.

test('a matching stop is reported as STOPPED, and names which stop holds it', async () => {
  reset({ checkStopped: { scope_type: 'capability', scope_key: 'email.send', reason: 'HELD until founder activation' } });
  const r = await call('get', '/office/commercial/commissioning', { user: FOUNDER });
  assert.equal(r.statusCode, 200);
  const caps = r.body.capabilities;
  assert.ok(caps.length >= 1, 'the page reports capabilities');
  for (const c of caps) {
    assert.equal(c.stopped, true, `${c.capability} must report stopped when a stop matches`);
    assert.equal(c.stopped_by, 'capability:email.send');
    assert.match(c.because, /HELD until founder activation/);
  }
});

test('no matching stop is reported as not stopped, and names no holder', async () => {
  reset({ checkStopped: null });
  const r = await call('get', '/office/commercial/commissioning', { user: FOUNDER });
  assert.equal(r.statusCode, 200);
  for (const c of r.body.capabilities) {
    assert.equal(c.stopped, false);
    assert.equal(c.stopped_by, null);
  }
});

// checkStopped RETURNS this rather than throwing, so the route's catch never sees it. Before the
// fix an unknowable kill-state rendered as stopped:false — reported as permitted, which is the
// one thing this surface promises never to do.
test('an unknowable kill state is reported as unknown, never as permitted', async () => {
  reset({ checkStopped: { scope_type: 'global', scope_key: '', reason: 'kill-state could not be determined', unknown: true } });
  const r = await call('get', '/office/commercial/commissioning', { user: FOUNDER });
  assert.equal(r.statusCode, 200);
  for (const c of r.body.capabilities) {
    assert.equal(c.stopped, null, 'unknown is null, not false');
    assert.notEqual(c.stopped, false);
    assert.match(c.because, /could not be determined/);
  }
});

// ── DECISION A HAD NO DOOR ──────────────────────────────────────────────────
//
// release_mode had read sites only. The founder authorized unattended release on 2026-12-11 and
// there was nowhere to record it: creation REFUSES a release_mode field (asserted above, and
// rightly — accepting one there lifts the hold through the back door) and the only write in the
// repository was a direct UPDATE in an acceptance fixture.

test('Decision A: an active objective can be granted unattended release, and it is audited', async () => {
  reset({ checkStopped: { scope_type: 'capability', scope_key: 'email.send', reason: 'HELD until founder activation' } });
  const r = await call('post', '/office/mandate/objectives/:id/release-mode', {
    params: { id: 'obj-abiozen-commercial-pipeline' },
    body: { release_mode: 'on_approval', reason: 'Founder Decision A, authorized 2026-12-11' },
    user: FOUNDER,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.objective.release_mode, 'on_approval');
  assert.equal(r.body.decided_by, FOUNDER.email);

  // companyId, never a ctx — an agent holds a context and would otherwise be able to promote its
  // own objective to unattended release.
  const c = state.calls.find((x) => x.fn === 'setObjectiveReleaseMode');
  assert.ok(c, 'the scoped writer was called');
  assert.equal(c.args.companyId, 'co-1');
  assert.equal(c.args.actor, FOUNDER.email);
  assert.equal(c.args.ctx, undefined, 'no context is passed to this writer');

  const a = state.calls.find((x) => x.fn === 'recordAutonomyDecision');
  assert.ok(a, 'the decision was recorded');
  assert.equal(a.args.action, 'RELEASE_MODE_GRANTED');
  assert.equal(a.args.scopeKey, 'obj-abiozen-commercial-pipeline');
  assert.equal(a.args.detail.from, 'explicit');
  assert.equal(a.args.detail.to, 'on_approval');

  // THE POINT OF THE WHOLE FEATURE: granting unattended release does not release the hold.
  assert.equal(r.body.external_communication_hold.held, true);
  assert.equal(r.body.external_communication_hold.by, 'capability:email.send');
});

test('Decision A is reversible', async () => {
  reset({});
  const r = await call('post', '/office/mandate/objectives/:id/release-mode', {
    params: { id: 'ob-1' },
    body: { release_mode: 'explicit', reason: 'Revoking unattended release for review' },
    user: FOUNDER,
  });
  assert.equal(r.statusCode, 200);
  assert.equal(state.calls.find((x) => x.fn === 'recordAutonomyDecision').args.action, 'RELEASE_MODE_REVOKED');
});

test('Decision A refuses a non-active objective — a draft is not a licence to execute', async () => {
  reset({ releaseModeRow: null });
  const r = await call('post', '/office/mandate/objectives/:id/release-mode', {
    params: { id: 'ob-draft' },
    body: { release_mode: 'on_approval', reason: 'attempting to promote a draft objective' },
    user: FOUNDER,
  });
  assert.equal(r.statusCode, 404);
  assert.equal(r.body.code, 'no_active_objective');
  assert.equal(state.calls.filter((x) => x.fn === 'recordAutonomyDecision').length, 0);
});

test('Decision A refuses a bad mode and a missing reason, and writes nothing', async () => {
  for (const body of [
    { release_mode: 'unattended', reason: 'a perfectly good reason here' },
    { release_mode: 'on_approval', reason: 'short' },
    { release_mode: 'on_approval' },
  ]) {
    reset({});
    const r = await call('post', '/office/mandate/objectives/:id/release-mode', {
      params: { id: 'ob-1' }, body, user: FOUNDER,
    });
    assert.equal(r.statusCode, 400, JSON.stringify(body));
    assert.equal(state.calls.filter((x) => x.fn === 'setObjectiveReleaseMode').length, 0);
  }
});

// An authorization whose audit row did not land is an authorization with no author anywhere. The
// stop table gets its audit from a trigger; this column does not, so the request must fail.
test('Decision A fails the request when the audit row cannot be written', async () => {
  reset({ decisionRecordThrows: new Error('autonomy_events is unreachable') });
  const r = await call('post', '/office/mandate/objectives/:id/release-mode', {
    params: { id: 'ob-1' },
    body: { release_mode: 'on_approval', reason: 'Founder Decision A, authorized 2026-12-11' },
    user: FOUNDER,
  });
  assert.equal(r.statusCode, 500);
  assert.equal(r.body.code, 'decision_not_recorded');
  assert.match(r.body.detail, /unrecorded authorization/);
});

// ── THE FOUNDER MUST BE ABLE TO SEE WHAT HE IS ATTESTING TO ─────────────────
//
// The four activation actions were reachable only by pasting JavaScript into a browser console,
// which made the recipient evidence something the founder took on trust from a chat message rather
// than read on the screen where he acts. This route is the evidence; these tests are its contract.

test('the activation preview is admin-gated and writes nothing', async () => {
  reset({});
  const r = await call('get', '/office/commercial/first20-preview', { user: FOUNDER, query: { dataset: 'medchem' } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body.ok, true);
  // No write of any kind reached the scoped layer.
  const writes = state.calls.filter((c) => /^(createObjective|setObjective|ceoSet|recordAutonomyDecision|setObjectiveReleaseMode)/.test(c.fn));
  assert.deepEqual(writes, [], 'a preview must not write');
});

test('the preview carries the attestation sentence it will submit, verbatim', async () => {
  reset({});
  const r = await call('get', '/office/commercial/first20-preview', { user: FOUNDER, query: { dataset: 'medchem' } });
  const ATT = require('../lib/research/first20-attest');
  // If these ever diverge the button submits a sentence the founder never read.
  assert.equal(r.body.attestation_sentence, ATT.ATTESTATION);
});

test('every presented recipient is on its institution\'s own domain, and withheld ones say why', async () => {
  reset({});
  const r = await call('get', '/office/commercial/first20-preview', { user: FOUNDER, query: { dataset: 'medchem' } });
  assert.ok(r.body.recipient_count > 0);
  assert.equal(r.body.every_recipient_on_own_domain, true);
  for (const x of r.body.recipients) {
    assert.equal(x.published_on_own_domain, true, `${x.email} is presented but not on its own domain`);
    assert.ok(x.source, `${x.email} is presented with no source evidence`);
  }
  for (const w of r.body.withheld) {
    assert.ok(w.withheld_because, `${w.email} is withheld with no stated reason`);
  }
});

// The panel's whole purpose is that attesting does not send. If the preview ever reported external
// email as unheld while a stop is in force, the founder would be reading the opposite of the truth.
test('the preview reports the external-email hold from the same helper the send path uses', async () => {
  reset({ checkStopped: { scope_type: 'capability', scope_key: 'email.send', reason: 'HELD until founder activation' } });
  const r = await call('get', '/office/commercial/first20-preview', { user: FOUNDER, query: { dataset: 'medchem' } });
  assert.equal(r.body.holds.external_email.held, true);
  assert.equal(r.body.holds.external_email.by, 'capability:email.send');
});

test('an unknowable hold is reported as unknown, never as unheld', async () => {
  reset({ checkStopped: { scope_type: 'global', scope_key: '', reason: 'kill-state unknown', unknown: true } });
  const r = await call('get', '/office/commercial/first20-preview', { user: FOUNDER, query: { dataset: 'medchem' } });
  assert.equal(r.body.holds.external_email.held, null);
  assert.notEqual(r.body.holds.external_email.held, false);
});
