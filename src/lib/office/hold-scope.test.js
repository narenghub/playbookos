'use strict';

// ══ WHAT A CLOUD OFFICE EXTERNAL-COMMUNICATION HOLD ACTUALLY CATCHES ═══════
//
// The founder authorised "the persistent `email.send` capability stop", and required that its
// impact on transactional and customer-critical mail be identified BEFORE it is applied, and that
// a narrower control be established if the capability scope cannot isolate Cloud Office.
//
// It cannot. `src/lib/mailer.js` defaults `capability = 'email.send'` for every caller in the
// repository (its own comment at line 124 calls that scope "every email"), and routes every send
// through email-gate's assertSendAllowed. So a capability-scoped stop is a stop on all outbound
// mail: user invitations, customer inquiry replies, legacy supplier RFQs, daily guides, the
// Abiozen offer mail and every internal briefing, none of which are Cloud Office.
//
// This file pins that as a measured fact rather than a claim, and pins the narrower control that
// does isolate Cloud Office: a stop per WORKFLOW. Two stops, because there are two transmitting
// paths — the governed supplier RFQ release and the prospect outreach release — and no third.
//
// It uses the REAL matcher (autonomy.matchStop) over the REAL exported scope constants, so a
// rename on either side fails here instead of silently widening or narrowing a live HOLD.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const autonomy = require('../autonomy');
const EXEC = require('./execute');
const RELEASE = require('../agents/demand-pipeline/outreach-release');

const EXEC_SRC = fs.readFileSync(path.join(__dirname, 'execute.js'), 'utf8');

// ── the scopes each send declares to the transport ────────────────────────
// Built from the exported constants, not from string literals copied into this file.
const CLOUD_OFFICE = [
  { name: 'governed supplier RFQ release',
    scopes: { capability: 'email.send', workflow: EXEC.WORKFLOW, agent: EXEC.AGENT } },
  { name: 'prospect outreach release',
    scopes: { capability: 'email.send', workflow: RELEASE.WORKFLOW, agent: RELEASE.AGENT } },
];

// Real declarations read out of the senders that are NOT Cloud Office. A HOLD that catches any of
// these is the conflict the directive asked to avoid.
const NOT_CLOUD_OFFICE = [
  { name: 'user invitation (routes.js:606)', scopes: { capability: 'email.send' } },
  { name: 'daily guide to users', scopes: { capability: 'email.send' } },
  { name: 'Abiozen discount offer (routes.js:3356)', scopes: { capability: 'email.send' } },
  { name: 'legacy customer inquiry reply',
    scopes: { capability: 'email.send', workflow: 'legacy-inquiry-buyer-email', agent: 'inquiry-agent' } },
  { name: 'legacy supplier RFQ',
    scopes: { capability: 'email.send', workflow: 'legacy-supplier-rfq-email', agent: 'procurement-agent' } },
  { name: 'CPHI follow-up campaign',
    scopes: { capability: 'email.send', workflow: 'cphi-followup', agent: 'cphi-runner' } },
  { name: 'legacy outreach agent',
    scopes: { capability: 'email.send', workflow: 'outreach', agent: 'outreach-agent' } },
];

const WORKFLOW_HOLD = [
  { scope_type: 'workflow', scope_key: EXEC.WORKFLOW, reason: 'Cloud Office external communication HOLD' },
  { scope_type: 'workflow', scope_key: RELEASE.WORKFLOW, reason: 'Cloud Office external communication HOLD' },
];

const CAPABILITY_HOLD = [
  { scope_type: 'capability', scope_key: 'email.send', reason: 'production-wide email stop' },
];

// ══ 1. THE CONFLICT, MEASURED ══════════════════════════════════════════════

test('a capability:email.send stop refuses every Cloud Office send', () => {
  for (const c of CLOUD_OFFICE) {
    const hit = autonomy.matchStop(CAPABILITY_HOLD, c.scopes, true);
    assert.ok(hit, `${c.name} should be stopped`);
    assert.equal(hit.scope_type, 'capability');
  }
});

test('a capability:email.send stop ALSO refuses every unrelated sender — this is the conflict', () => {
  const caught = [];
  for (const c of NOT_CLOUD_OFFICE) {
    if (autonomy.matchStop(CAPABILITY_HOLD, c.scopes, true)) caught.push(c.name);
  }
  // Asserted as the full list, not as a count: if a sender is added or removed the message says
  // which, and nobody can read a passing test as "the capability stop is narrow".
  assert.deepEqual(caught, NOT_CLOUD_OFFICE.map((c) => c.name),
    'a capability-scoped stop halts all outbound mail, not Cloud Office alone');
});

// ══ 2. THE NARROWER CONTROL THAT DOES ISOLATE ══════════════════════════════

test('the two workflow stops refuse both Cloud Office sends', () => {
  for (const c of CLOUD_OFFICE) {
    const hit = autonomy.matchStop(WORKFLOW_HOLD, c.scopes, true);
    assert.ok(hit, `${c.name} should be stopped by its workflow stop`);
    assert.equal(hit.scope_type, 'workflow');
    assert.equal(hit.scope_key, c.scopes.workflow);
  }
});

test('the two workflow stops touch no unrelated sender', () => {
  for (const c of NOT_CLOUD_OFFICE) {
    assert.equal(autonomy.matchStop(WORKFLOW_HOLD, c.scopes, true), null,
      `${c.name} must keep sending under a Cloud Office HOLD`);
  }
});

test('one workflow stop is not enough — each path needs its own', () => {
  const onlyProspect = [WORKFLOW_HOLD[1]];
  assert.ok(autonomy.matchStop(onlyProspect, CLOUD_OFFICE[1].scopes, true),
    'prospect outreach is covered');
  assert.equal(autonomy.matchStop(onlyProspect, CLOUD_OFFICE[0].scopes, true), null,
    'the supplier RFQ release would still transmit — so the HOLD is two stops, not one');
});

test('the two Cloud Office workflows are distinct from each other and from every other sender', () => {
  assert.notEqual(EXEC.WORKFLOW, RELEASE.WORKFLOW);
  const others = new Set(NOT_CLOUD_OFFICE.map((c) => c.scopes.workflow).filter(Boolean));
  assert.equal(others.has(EXEC.WORKFLOW), false);
  assert.equal(others.has(RELEASE.WORKFLOW), false);
});

// ══ 3. THE HOLD MUST HOLD AT THE TRANSPORT, NOT ONLY AT A PREFLIGHT ════════
//
// email-gate only matches a workflow stop when the SEND declares `workflow`. Each executor also
// calls checkStopped itself before doing anything durable, but that is one layer inside one
// function. These assertions are sliced per executor, because both share guard text verbatim and
// a whole-file search would pass on the wrong one — the same first-match hazard that made a
// mutation run report eight false survivors.

function sliceOf(startMarker) {
  const i = EXEC_SRC.indexOf(startMarker);
  assert.notEqual(i, -1, `${startMarker} not found — this test is pinned to the wrong source`);
  const next = EXEC_SRC.indexOf('\nasync function ', i + startMarker.length);
  return EXEC_SRC.slice(i, next === -1 ? EXEC_SRC.length : next);
}

test('the supplier RFQ send declares workflow and agent to the mailer', () => {
  const body = sliceOf('async function executeApprovedAction(');
  const iSend = body.indexOf('mailer.sendEmailDetailed(');
  assert.notEqual(iSend, -1);
  const call = body.slice(iSend, body.indexOf('});', iSend));
  assert.match(call, /workflow: WORKFLOW/);
  assert.match(call, /agent: AGENT/);
});

test('the prospect send carries the scopes the release built, verbatim', () => {
  const body = sliceOf('async function executeApprovedProspectOutreach(');
  const iSend = body.indexOf('mailer.sendEmailDetailed(');
  assert.notEqual(iSend, -1);
  const call = body.slice(iSend, body.indexOf('});', iSend));
  // Spread, not re-stated: re-stating the scopes here would let this executor send under a
  // workflow the approval was not released for.
  assert.match(call, /\.\.\.rel\.message/);
  assert.equal(/workflow:/.test(call), false,
    'the executor must not name its own workflow — it sends what the release authorised');
  // And the release is what puts them there.
  const relSrc = fs.readFileSync(
    path.join(__dirname, '..', 'agents', 'demand-pipeline', 'outreach-release.js'), 'utf8');
  const iMsg = relSrc.indexOf('message: {');
  assert.notEqual(iMsg, -1);
  const msg = relSrc.slice(iMsg, relSrc.indexOf('},', iMsg));
  assert.match(msg, /workflow: WORKFLOW/);
  assert.match(msg, /agent: AGENT/);
});

// ══ 4. OVERSIGHT SURVIVES THE HOLD ═════════════════════════════════════════

test('operator alerts are not reachable by either hold', () => {
  const alert = { capability: 'email.alert' };
  assert.equal(autonomy.matchStop(WORKFLOW_HOLD, alert, true), null);
  assert.equal(autonomy.matchStop(CAPABILITY_HOLD, alert, true), null,
    'transmitAlert passes email.alert and is unreachable by a caller-supplied capability, so a '
    + 'production-wide email.send stop does not silence the channel that would report it');
});

// ══ 5. A GLOBAL STOP STILL OVERRIDES EVERYTHING ════════════════════════════

test('a global stop is broader than either and refuses Cloud Office too', () => {
  const global = [{ scope_type: 'global', scope_key: '', reason: 'emergency suspension' }];
  for (const c of [...CLOUD_OFFICE, ...NOT_CLOUD_OFFICE]) {
    const hit = autonomy.matchStop(global, c.scopes, true);
    assert.ok(hit, `${c.name} should be stopped`);
    assert.equal(hit.scope_type, 'global');
  }
});

test('with both a global and a workflow stop in force, the broader one is reported', () => {
  const both = [...WORKFLOW_HOLD,
    { scope_type: 'global', scope_key: '', reason: 'emergency suspension' }];
  const hit = autonomy.matchStop(both, CLOUD_OFFICE[0].scopes, true);
  assert.equal(hit.scope_type, 'global',
    'an operator reading the refusal needs the emergency suspension, not a workflow HOLD');
});

// ══ 6. THE WORKFLOW SCOPE IS A REGISTERED SCOPE TYPE ═══════════════════════

test('workflow is a scope type the application accepts, so the HOLD can be stored', () => {
  assert.ok(autonomy.SCOPE_TYPES.includes('workflow'));
  assert.ok(autonomy.CAPABILITIES.includes('email.send'));
});

// ── DECLARED IS NOT THE SAME AS STORABLE ──────────────────────────────────
//
// autonomy.validate() refuses a stop whose scope_key is outside the registered vocabulary, with
// "matches nothing, so this stop would protect nothing". That check is right — and it meant the
// prospect path could not be stopped by the very workflow it declares on every send, because no
// module had registered the name. An operator would have been told there was nothing to halt.
//
// So: for each Cloud Office send, the scope it declares must be a scope a stop can be WRITTEN on.
// Not asserted by calling registerScopes here — that would test this file. The registration is a
// side effect of requiring the owning module, which the requires at the top of this file perform,
// exactly as the server does.

const REASON = 'Cloud Office external communication HOLD pending founder activation';

test('every scope a Cloud Office send declares can be stored as a stop', () => {
  const refused = [];
  for (const c of CLOUD_OFFICE) {
    for (const scope_type of ['workflow', 'agent']) {
      const err = autonomy.validate({ scope_type, scope_key: c.scopes[scope_type], reason: REASON });
      if (err) refused.push(`${c.name} / ${scope_type}:${c.scopes[scope_type]} — ${err}`);
    }
  }
  assert.deepEqual(refused, [],
    'a declared scope the validator refuses is a scope nobody can stop');
});

test('the capability stop is storable too — so the choice between them is real', () => {
  assert.equal(autonomy.validate({ scope_type: 'capability', scope_key: 'email.send', reason: REASON }), null);
});

test('a global emergency suspension is storable and takes no key', () => {
  assert.equal(autonomy.validate({ scope_type: 'global', scope_key: '', reason: REASON }), null);
  assert.match(String(autonomy.validate({ scope_type: 'global', scope_key: 'x', reason: REASON })),
    /takes no scope_key/);
});

test('the validator still refuses a scope that would protect nothing', () => {
  // The guard this correction must not have disabled: a typo must not become a stop that silently
  // covers nothing. Pinned with a name adjacent to a real one.
  const err = autonomy.validate({ scope_type: 'workflow', scope_key: 'demand-pipelines', reason: REASON });
  assert.match(String(err), /matches nothing/);
});

test('a stop needs a reason long enough for an incident review to read', () => {
  assert.match(String(autonomy.validate({ scope_type: 'workflow', scope_key: RELEASE.WORKFLOW, reason: 'hold' })),
    /at least \d+ characters/);
});
