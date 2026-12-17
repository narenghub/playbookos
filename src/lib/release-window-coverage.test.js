'use strict';

// ── THE STOP SET AFTER THE RELEASE WINDOW ───────────────────────────────────
//
// Founder directive 2026-12-13 (Release Freeze) §2: "Prove that individually authorized commercial
// messages can be released without enabling unauthorized commercial senders", before the broad
// capability:email.send stop is lifted.
//
// This runs the REAL matcher (autonomy.matchStop) against the scopes each sender declares at its
// transport gate. Each sender's scopes are asserted against its own source first, so if a call site
// stops declaring its workflow this test fails here rather than silently proving a stale shape.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const A = require('./autonomy');

const src = (rel) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');

// The stops that STAY after capability:email.send, capability:whatsapp.send and company:abiozen are
// lifted. The CPHI cron stop also stays; it is a cron scope and is covered by its own tests.
const STEADY_STATE = [
  { scope_type: 'agent', scope_key: 'outreach-agent' },                    // legacy automatic outreach
  { scope_type: 'workflow', scope_key: 'cphi-followup' },                  // CPHI Gmail follow-ups
  { scope_type: 'workflow', scope_key: 'legacy-cphi-contact-email' },      // admin CPHI contact route
  { scope_type: 'workflow', scope_key: 'legacy-commercial-offer-email' },  // Apollo discount/offer route
  { scope_type: 'workflow', scope_key: 'legacy-supplier-rfq-email' },      // weekly supplier RFQs
  { scope_type: 'workflow', scope_key: 'apollo-sequence' },                // Apollo sequence publishing
].map((s) => ({ ...s, reason: 'release window: held until individually authorized' }));

// Each unauthorized sender: the scopes it passes, and the source line that proves it passes them.
const UNAUTHORIZED = [
  { name: 'legacy outreach (Gmail)', file: 'src/lib/agents/outreach-agent.js',
    proof: /workflow: 'outreach', agent: 'outreach-agent'/,
    scopes: { capability: 'email.send', workflow: 'outreach', agent: 'outreach-agent' } },
  { name: 'CPHI follow-ups (Gmail)', file: 'src/lib/campaigns/cphi-runner.js',
    proof: /workflow: 'cphi-followup', agent: 'cphi-runner'/,
    scopes: { capability: 'email.send', workflow: 'cphi-followup', agent: 'cphi-runner' } },
  { name: 'CPHI contact route', file: 'src/api/routes.js',
    proof: /workflow: 'legacy-cphi-contact-email'/,
    scopes: { capability: 'email.send', workflow: 'legacy-cphi-contact-email' } },
  { name: 'Apollo offer route', file: 'src/api/routes.js',
    proof: /const LEGACY_OFFER_WORKFLOW = 'legacy-commercial-offer-email'/,
    scopes: { capability: 'email.send', workflow: 'legacy-commercial-offer-email', agent: 'legacy-commercial-offer' } },
  { name: 'weekly supplier RFQs', file: 'src/lib/agents/procurement-agent.js',
    proof: /workflow: 'legacy-supplier-rfq-email'/,
    scopes: { capability: 'email.send', workflow: 'legacy-supplier-rfq-email' } },
  { name: 'Apollo sequence publishing', file: 'src/lib/agents/email-engine.js',
    proof: /const APOLLO_WORKFLOW = 'apollo-sequence'/,
    scopes: { capability: 'email.send', workflow: 'apollo-sequence', agent: 'email-engine' } },
];

// Each individually authorized kind: the scopes at its release.
const AUTHORIZED = [
  { name: 'governed release (supplier letters, federal RFQs)', file: 'src/lib/office/execute.js',
    proof: /const WORKFLOW = 'governed-rfq-release'/,
    scopes: { capability: 'email.send', workflow: 'governed-rfq-release', agent: 'release-executor', company: 'abiozen' } },
  { name: 'reviewed buyer reply', file: 'src/lib/agents/inquiry-agent.js',
    proof: /workflow: 'legacy-inquiry-buyer-email'/,
    scopes: { capability: 'email.send', workflow: 'legacy-inquiry-buyer-email', agent: 'inquiry-agent' } },
  { name: 'campaign prospect release', file: 'src/lib/agents/demand-pipeline/outreach-release.js',
    proof: /const WORKFLOW = 'demand-pipeline'/,
    scopes: { capability: 'email.send', workflow: 'demand-pipeline', agent: 'abiozen-demand-pipeline', company: 'abiozen' } },
];

test('each sender really declares the scopes this proof uses', () => {
  for (const s of [...UNAUTHORIZED, ...AUTHORIZED]) {
    assert.match(src(s.file), s.proof, `${s.name}: ${s.file} no longer declares the scopes this test assumes`);
  }
});

test('every steady-state stop names a key the stop endpoint accepts', () => {
  // Load the modules that register their names at startup, as the server does.
  require('../api/routes');
  require('./agents/email-engine');
  for (const s of STEADY_STATE) {
    const known = A.knownScopeKeys(s.scope_type);
    assert.ok(known.includes(s.scope_key), `${s.scope_type}:${s.scope_key} would be refused as an unknown key`);
  }
});

test('with the steady-state stops in place, every unauthorized commercial sender is refused', () => {
  for (const s of UNAUTHORIZED) {
    const hit = A.matchStop(STEADY_STATE, s.scopes, true);
    assert.ok(hit, `${s.name} would SEND with the steady-state stops in place`);
  }
});

test('with the same stops in place, each individually authorized kind can still be released', () => {
  for (const s of AUTHORIZED) {
    const hit = A.matchStop(STEADY_STATE, s.scopes, true);
    assert.strictEqual(hit, null, `${s.name} is blocked by ${hit && `${hit.scope_type}:${hit.scope_key}`}`);
  }
});

test('the broad window stop holds all of them, so the window itself is complete', () => {
  const WINDOW = [{ scope_type: 'capability', scope_key: 'email.send', reason: 'release window' }];
  for (const s of [...UNAUTHORIZED, ...AUTHORIZED]) {
    assert.ok(A.matchStop(WINDOW, s.scopes, true), `${s.name} escapes capability:email.send`);
  }
});

test('the CPHI senders were not stoppable by name before this change', () => {
  // The defect this closes: the CPHI gate passed names no stop could carry, so only the broad
  // capability stop held it. Both names are now static, like the other legacy senders.
  const keys = A.knownScopeKeys('workflow');
  assert.ok(keys.includes('cphi-followup'));
  assert.ok(keys.includes('legacy-cphi-contact-email'));
});
