// ── THE RELEASE SURFACE: WHAT IT MAY PASS, AND WHAT IT MAY CLAIM ────────────
//
//   node --test src/api/approvals-release-route.test.js
//
// POST /api/approvals/:id/release exists so the founder can perform an approved action in the
// application instead of asking an engineer to run `scripts/office-release-approved.js` over SSH.
// It is the most consequential route on the platform: it is the one that can put a letter in front
// of a real supplier.
//
// Two properties are worth a test, and neither is "it returns 200".
//
// 1. IT PASSES AN ID AND NOTHING ELSE. The whole reason execute.js takes `executeApprovedAction
//    (approvalId)` rather than `send({to, subject, body})` is so no other code path can use it as a
//    governed-looking mailer. A recipient parameter added to this handler later — for a "resend to
//    a different address" convenience, say — would quietly undo that, and would review as a small
//    feature. So the executor is called through a spy that records its arguments, and the arguments
//    are asserted.
//
// 2. IT NEVER CALLS AN UNDETERMINED OUTCOME EITHER "SENT" OR "FAILED". The executor's third return
//    is sent:null with knownUnknown — the provider returned nothing readable and acceptance cannot
//    be ruled out. Collapsing that into success tells a person a supplier was emailed when nobody
//    knows; collapsing it into failure invites a second release of something that may already have
//    left. Both halves are asserted, including the words that warn against retrying.
//
// The handler is driven for real here rather than inspected as text. An earlier surface test in
// this repository asserted a regex over source and passed while the page it described was
// unreachable, so the refusal paths below are executed and their responses read.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('fs');
const path = require('path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-for-release-route';

// The company resolver is DESTRUCTURED at module load in approvals.routes.js, so the binding is
// captured and patching the module afterwards does nothing — the first version of this test
// patched it after the fact and watched every assertion come back 503. It has to be in the require
// cache before the routes are loaded. The ctx is frozen because assertContext requires that.
const CONTEXT_PATH = require.resolve('../lib/office/context');
const realContext = require(CONTEXT_PATH);
require.cache[CONTEXT_PATH].exports = {
  ...realContext,
  resolveCompanyForReadSession: async () => Object.freeze({ companyId: 'co-1' }),
};

const ROUTES = require('./approvals.routes');
const SRC = fs.readFileSync(path.join(__dirname, 'approvals.routes.js'), 'utf8');

const PATH = '/approvals/:id/release';

function layer() {
  const found = (ROUTES.stack || []).filter((l) => l.route && l.route.path === PATH);
  assert.equal(found.length, 1, `expected exactly one ${PATH} route, found ${found.length}`);
  return found[0];
}

function handlerOf() {
  const l = layer();
  const stack = l.route.stack;
  return stack[stack.length - 1].handle;
}

// A response double that records rather than writes.
function resDouble() {
  const out = { code: 200, body: null, ended: false };
  const res = {
    status(c) { out.code = c; return res; },
    json(b) { out.body = b; out.ended = true; return res; },
  };
  return { res, out };
}

// Runs the handler with the executor replaced by a spy. The spy is installed in the require cache,
// because the handler resolves the executor at call time — which is itself deliberate, so that the
// module graph of this route file does not reach the mailer at load.
async function run({ id = 'ap-1', body = {}, user = { email: 'naren@abiozen.com', role: 'admin' },
  // action_kind is part of the fixture now, not an omission: the handler DISPATCHES on it, and a
  // row without one is an approval nothing is authorized to perform. The supplier kind is the
  // default because that is what these tests are about.
  row = { id: 'ap-1', status: 'approved', resolved_at: new Date(), released_at: null,
    action_kind: 'send_rfq_email' },
  executorResult = { ok: true, sent: true }, executorThrows = null } = {}) {
  const calls = [];
  const prospectCalls = [];
  const supplierCalls = [];
  const execPath = require.resolve('../lib/office/execute');
  const realExec = require.cache[execPath];
  require.cache[execPath] = {
    id: execPath,
    filename: execPath,
    loaded: true,
    exports: {
      ACTION_KIND: 'send_rfq_email',
      PROSPECT_ACTION_KIND: 'send_prospect_outreach_email',
      SUPPLIER_EMAIL_KIND: 'supplier_email',
      executeApprovedSupplierEmail: async (...args) => {
        supplierCalls.push(args);
        if (executorThrows) throw new Error(executorThrows);
        return executorResult;
      },
      executeApprovedAction: async (...args) => {
        calls.push(args);
        if (executorThrows) throw new Error(executorThrows);
        return executorResult;
      },
      executeApprovedProspectOutreach: async (...args) => {
        prospectCalls.push(args);
        if (executorThrows) throw new Error(executorThrows);
        return executorResult;
      },
    },
  };

  const scope = require('../lib/office/scope');
  const realReview = scope.approvalForReview;
  scope.approvalForReview = async () => row;

  const { res, out } = resDouble();
  try {
    await handlerOf()({ params: { id }, body, user }, res);
  } finally {
    scope.approvalForReview = realReview;
    if (realExec) require.cache[execPath] = realExec; else delete require.cache[execPath];
  }
  return { ...out, calls, prospectCalls, supplierCalls };
}

// ── REGISTRATION AND GATING ─────────────────────────────────────────────────

test('the release route is registered once, for POST only', () => {
  const l = layer();
  assert.equal(l.route.methods.post, true, 'release must be POST');
  assert.ok(!l.route.methods.get, 'release must not be reachable by GET — a link must not send');
});

test('authMiddleware runs before adminOnly, and both run before the handler', () => {
  const names = layer().route.stack.map((s) => s.handle.name);
  assert.ok(names.length >= 3, `expected auth, adminOnly and a handler; got ${names.join(', ')}`);
  const auth = names.indexOf('authMiddleware');
  const admin = names.indexOf('adminOnly');
  assert.ok(auth >= 0, `authMiddleware is not on the release route: ${names.join(', ')}`);
  assert.ok(admin >= 0, `adminOnly is not on the release route: ${names.join(', ')}`);
  assert.ok(auth < admin, 'adminOnly before authMiddleware would read req.user before it is set');
  assert.ok(admin < names.length - 1, 'the handler must be last');
});

// ── 1. AN ID, AND NOTHING ELSE ──────────────────────────────────────────────

test('the executor is given the approval id and the releasing actor — no destination', async () => {
  const r = await run({ id: 'ap-77', body: { confirm: 'ap-77' }, row: { id: 'ap-77', status: 'approved', resolved_at: new Date(), released_at: null, action_kind: 'send_rfq_email' } });
  assert.equal(r.calls.length, 1, 'the executor should have been called exactly once');
  const [first, second] = r.calls[0];
  assert.equal(first, 'ap-77', 'the first argument must be the approval id');
  assert.deepEqual(Object.keys(second).sort(), ['releasedBy', 'requireExplicitRelease'],
    `the options carried more than the actor and the release mode: ${JSON.stringify(second)}`);
  assert.equal(second.requireExplicitRelease, true);
  assert.equal(second.releasedBy, 'naren@abiozen.com');
});

test('no recipient, subject or body can be smuggled through the request body', async () => {
  const r = await run({
    id: 'ap-9',
    body: { confirm: 'ap-9', to: 'attacker@example.invalid', subject: 'hi', body: 'x', recipients: ['a@b.c'] },
    row: { id: 'ap-9', status: 'approved', resolved_at: new Date(), released_at: null, action_kind: 'send_rfq_email' },
  });
  const passed = JSON.stringify(r.calls[0]);
  for (const leaked of ['attacker@example.invalid', 'subject', 'recipients']) {
    assert.ok(!passed.includes(leaked),
      `"${leaked}" reached the executor: ${passed} — this route must pass an id, not a message`);
  }
});

// The first version of this matched /mail/i, which flagged `buyer-email-approval` and
// `supplier-email-approval` — the PREPARATION modules, which hold no transport and are exactly what
// the approvals surface is supposed to require. A check that reports the correct architecture as a
// violation is the failure mode this repository keeps paying for, so the transports are named.
const TRANSPORTS = /(?:^|\/)(?:mailer|whatsapp|email-gate)$|nodemailer|client-ses|resend|smtp|twilio/i;

test('the route file does not require a transport at load', () => {
  const requires = [...SRC.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  const found = requires.filter((m) => TRANSPORTS.test(m));
  assert.deepEqual(found, [],
    `the approvals surface reaches a transport directly: ${found.join(', ')}. It must go through `
    + 'the executor, which is the only module permitted to hold one.');
});

test('that transport check can actually fail', () => {
  assert.ok(TRANSPORTS.test('../lib/mailer'), 'the real mailer is not detected');
  assert.ok(TRANSPORTS.test('../lib/whatsapp'), 'the whatsapp sender is not detected');
  assert.ok(TRANSPORTS.test('nodemailer'), 'nodemailer is not detected');
  assert.ok(TRANSPORTS.test('@aws-sdk/client-ses'), 'the SES client is not detected');
  assert.ok(!TRANSPORTS.test('../lib/agents/buyer-email-approval'),
    'a preparation module is still being reported as a transport');
  assert.ok(!TRANSPORTS.test('../lib/office/execute'),
    'the executor is the sanctioned path and must not be flagged');
});

// ── 2. THE THREE OUTCOMES ───────────────────────────────────────────────────

test('sent:true is reported as sent, and says the action is now spent', async () => {
  const r = await run({ body: { confirm: 'ap-1' }, executorResult: { ok: true, sent: true, provider: 'ses', providerMessageId: 'm-1' } });
  assert.equal(r.code, 200);
  assert.equal(r.body.sent, true);
  assert.equal(r.body.ok, true);
  assert.match(r.body.note, /one decision authorises one release/i);
});

test('sent:null is neither sent nor failed: 202, known_unknown, and do-not-retry', async () => {
  const r = await run({
    body: { confirm: 'ap-1' },
    executorResult: { ok: false, sent: null, knownUnknown: true, refusal: 'send_outcome_unknown', detail: 'timeout', claimWritten: true, exception_id: 'ex-3' },
  });
  assert.equal(r.code, 202, 'an undetermined outcome must not share a status with success or refusal');
  assert.equal(r.body.sent, null, 'sent must stay null — false would assert something unknown');
  assert.equal(r.body.known_unknown, true);
  assert.equal(r.body.exception_id, 'ex-3');
  assert.match(r.body.note, /DO NOT RELEASE AGAIN/);
  assert.match(r.body.note, /neither confirmed nor ruled out/i);
});

test('a policy stop is 423 and reports nothing sent', async () => {
  const r = await run({
    body: { confirm: 'ap-1' },
    executorResult: { ok: false, refusal: 'stopped_by_policy', detail: 'external email HOLD', sent: false, claimWritten: false },
  });
  assert.equal(r.code, 423);
  assert.equal(r.body.sent, false);
  assert.equal(r.body.refusal, 'stopped_by_policy');
  assert.match(r.body.note, /HELD/);
});

test('an unreadable kill switch is HELD, not permitted', async () => {
  const r = await run({
    body: { confirm: 'ap-1' },
    executorResult: { ok: false, refusal: 'killswitch_unreadable', detail: 'connection lost', sent: false },
  });
  assert.equal(r.code, 423, 'if the stop state cannot be read, the action is stopped');
  assert.match(r.body.note, /could not be read/i);
});

test('a throw in the surface does not claim nothing was sent', async () => {
  const r = await run({ body: { confirm: 'ap-1' }, executorThrows: 'pool exhausted' });
  assert.equal(r.code, 500);
  assert.equal(r.body.sent, null, 'a fault after the attempt cannot be reported as not sent');
  assert.equal(r.body.known_unknown, true);
  assert.match(r.body.note, /NOT established/i);
});

// ── REFUSALS THAT MUST NOT REACH THE EXECUTOR AT ALL ────────────────────────

test('a missing or wrong confirmation refuses before the executor is reached', async () => {
  // ' ap-1' is NOT here: surrounding whitespace is trimmed, because a founder pasting an id from
  // the list view should not be told it is wrong. A different id is wrong; a trailing space is not.
  for (const body of [{}, { confirm: '' }, { confirm: 'ap-2' }, { confirm: 'ap-1x' }]) {
    const r = await run({ id: 'ap-1', body });
    assert.equal(r.code, 400, `${JSON.stringify(body)} should be refused`);
    assert.equal(r.body.code, 'confirmation_required');
    assert.equal(r.calls.length, 0, `the executor was called despite ${JSON.stringify(body)}`);
  }
});

test('the typed confirmation accepts the exact id', async () => {
  const r = await run({ id: 'ap-1', body: { confirm: 'ap-1' } });
  assert.equal(r.calls.length, 1);
});

test('an unknown approval is 404, with no attempt', async () => {
  const r = await run({ body: { confirm: 'ap-1' }, row: null });
  assert.equal(r.code, 404);
  assert.equal(r.calls.length, 0);
});

test('a status that is not approved is refused, with no attempt', async () => {
  for (const status of ['pending', 'rejected', 'expired', 'superseded']) {
    const r = await run({ body: { confirm: 'ap-1' }, row: { id: 'ap-1', status, resolved_at: new Date(), released_at: null } });
    assert.equal(r.code, 409, `status ${status} should be refused`);
    assert.equal(r.body.sent, false);
    assert.equal(r.calls.length, 0, `status ${status} reached the executor`);
  }
});

test('an already-released approval is refused, with no second attempt', async () => {
  const r = await run({
    body: { confirm: 'ap-1' },
    row: { id: 'ap-1', status: 'approved', resolved_at: new Date(), released_at: new Date() },
  });
  assert.equal(r.code, 409);
  assert.equal(r.calls.length, 0, 'a released approval must not be handed to the executor again');
});

test('an unidentifiable actor is refused before the executor is reached', async () => {
  const r = await run({ body: { confirm: 'ap-1' }, user: {} });
  assert.equal(r.code, 403);
  assert.equal(r.body.code, 'no_releasing_actor');
  assert.equal(r.calls.length, 0);
});

// ── THE TESTS ABOVE MUST BE ABLE TO FAIL ────────────────────────────────────
//
// Six of them assert `calls.length === 0`. That passes trivially if the spy is never installed or
// the handler never reaches the executor for any reason, so this proves the spy records a real call
// on the one path that should reach it — without which every refusal test above is vacuous.
test('the spy observes a call on the path that is meant to reach the executor', async () => {
  const r = await run({ id: 'ap-5', body: { confirm: 'ap-5' }, row: { id: 'ap-5', status: 'approved', resolved_at: new Date(), released_at: null, action_kind: 'send_rfq_email' } });
  assert.equal(r.calls.length, 1, 'the spy records nothing at all — the refusal assertions prove nothing');
  assert.equal(r.calls[0][0], 'ap-5');
});

// ── DISPATCH BY ACTION KIND ─────────────────────────────────────────────────
//
// The review surface has recognised governed prospect outreach for some time, but this handler
// called the supplier executor unconditionally — so the one kind the founder most needs to release
// came back `unsupported_action_kind` from an executor that was never the right one to ask. These
// tests assert the dispatch, and that EXACTLY ONE executor is entered per release: a release that
// reached both would be two external attempts behind one typed confirmation.

test('a supplier RFQ approval reaches the supplier executor and only that one', async () => {
  const r = await run({ body: { confirm: 'ap-1' }, row: { id: 'ap-1', status: 'approved', resolved_at: new Date(),
    released_at: null, action_kind: 'send_rfq_email' } });
  assert.equal(r.calls.length, 1);
  assert.equal(r.prospectCalls.length, 0);
});

test('a prospect-outreach approval reaches the prospect executor and only that one', async () => {
  // The payload carries a digest and a signatory because validity() requires both of a
  // digest-bearing kind and prospect outreach IS one — a fixture without them is refused as
  // not_releasable before any dispatch, which is the gate working, not a dispatch failure.
  const r = await run({ body: { confirm: 'ap-1' }, row: { id: 'ap-1', status: 'approved', resolved_at: new Date(),
    released_at: null, action_kind: 'send_prospect_outreach_email',
    action_payload: { transport_digest: 'sha256:abc', signed_by_email: 'naren@abiozen.com' } } });
  assert.equal(r.prospectCalls.length, 1, 'this is the kind the founder needs to release');
  assert.equal(r.calls.length, 0, 'the supplier executor must not see another kind');
  // Still an id and an actor. No destination crosses this boundary for either kind.
  assert.equal(r.prospectCalls[0][0], 'ap-1');
  assert.deepEqual(Object.keys(r.prospectCalls[0][1]).sort(), ['releasedBy', 'requireExplicitRelease']);
  assert.equal(r.prospectCalls[0][1].requireExplicitRelease, true,
    'the hold must not be waived by the surface that releases');
});

test('an unrecognised action kind is refused here, not forwarded to an executor', async () => {
  const r = await run({ body: { confirm: 'ap-1' }, row: { id: 'ap-1', status: 'approved', resolved_at: new Date(),
    released_at: null, action_kind: 'send_invoice_email' } });
  assert.equal(r.code, 409);
  assert.equal(r.body.refusal, 'unsupported_action_kind');
  assert.equal(r.body.sent, false);
  assert.equal(r.calls.length, 0);
  assert.equal(r.prospectCalls.length, 0);
});

test('an approval with no action kind recorded releases nothing', async () => {
  const r = await run({ body: { confirm: 'ap-1' }, row: { id: 'ap-1', status: 'approved', resolved_at: new Date(),
    released_at: null } });
  assert.equal(r.code, 409);
  assert.equal(r.body.refusal, 'unsupported_action_kind');
  assert.equal(r.calls.length + r.prospectCalls.length + r.supplierCalls.length, 0);
});

test('a supplier-letter approval reaches the supplier-email executor and only that one', async () => {
  // Staging acceptance 2026-12-14: before this executor existed, this kind answered
  // unsupported_action_kind, so no supplier or laboratory letter could leave the application.
  const r = await run({ body: { confirm: 'ap-1' }, row: { id: 'ap-1', status: 'approved', resolved_at: new Date(),
    released_at: null, action_kind: 'supplier_email',
    action_payload: { transport_digest: 'sha256:abc', signed_by_email: 'naren@abiozen.com' } } });
  assert.equal(r.supplierCalls.length, 1);
  assert.equal(r.calls.length + r.prospectCalls.length, 0, 'no other executor may see this kind');
  assert.equal(r.supplierCalls[0][0], 'ap-1');
  assert.deepEqual(Object.keys(r.supplierCalls[0][1]).sort(), ['releasedBy', 'requireExplicitRelease']);
  assert.equal(r.supplierCalls[0][1].requireExplicitRelease, true);
});

test('a prospect approval with no digest or signatory is refused before any dispatch', async () => {
  const r = await run({ body: { confirm: 'ap-1' }, row: { id: 'ap-1', status: 'approved',
    resolved_at: new Date(), released_at: null, action_kind: 'send_prospect_outreach_email',
    action_payload: {} } });
  assert.equal(r.code, 409);
  assert.equal(r.body.code, 'not_releasable');
  assert.equal(r.prospectCalls.length + r.calls.length, 0,
    'an approval that cannot be tied to the bytes it authorises must not reach an executor');
});
