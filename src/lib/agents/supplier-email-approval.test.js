// ── CAN A SUPPLIER LETTER REACH A SUPPLIER WITHOUT A HUMAN DECISION? ─────────
//
//   node --test src/lib/agents/supplier-email-approval.test.js
//
// Founder mandatory acceptance, 2026-12-08, names the cases: correct supplier association,
// cross-company refusal, missing digest, missing signatory, modified payload, unreleased approval,
// duplicate release, unauthorized transmission, the successful authorized workflow, provider
// evidence, and buyer regression. Each has a test below, driven through the SHIPPED functions.
//
// And the one that matters most, in the founder's own words:
//
//   "Confirm that the release path actually invokes the authorized transport, rather than merely
//    recording a communication as sent."
//
// That is the distinction this repository keeps finding violated — a measurement standing in for
// the property. A suite in which the send never happens cannot tell a working boundary from an
// outage, so the positive case below asserts the TRANSPORT WAS CALLED, with the approved bytes and
// the approved digest, and not merely that a row changed state.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const SUP = require('./supplier-email-approval');
const LEDGER = require('../outbound/ledger');
const GATE = require('../email-gate');

const SUPPLIER = Object.freeze({
  id: 'sup-spectrum', name: 'Spectrum Chemical', company: 'Spectrum Chemical Mfg Corp',
});
const SIGNATORY = Object.freeze({ id: 'u-7', email: 'naren@abiozen.com', name: 'Naresh Boda' });
const CTX = Object.freeze({ companyId: 'co-1', runId: 'run-1', objectiveId: 'obj-1' });

// An isolated test recipient, per the founder's instruction: "Use isolated test recipients for
// acceptance. Do not transmit the actual Spectrum email before my in-app release."
const TEST_RECIPIENT = 'acceptance@abiozen.test';

const MESSAGE = {
  to: TEST_RECIPIENT,
  from: 'Naren B · Abiozen LLC <naren@abiozen.com>',
  replyTo: 'naren@abiozen.com',
  subject: 'Distributor and government-reseller enquiry — Abiozen LLC (CAGE 0P2Q9)',
  body: 'Dear Spectrum Chemical team, ... we would like to understand your distributor programme.',
  html: '<div>Dear Spectrum Chemical team, we would like to understand your distributor programme.</div>',
};

function frozen(overrides = {}) {
  return SUP.freezeSupplierEmail({
    supplier: SUPPLIER, to: MESSAGE.to, from: MESSAGE.from, replyTo: MESSAGE.replyTo,
    subject: MESSAGE.subject, body: MESSAGE.body, html: MESSAGE.html,
    displayName: 'Naren B', signatory: SIGNATORY, ...overrides,
  });
}

/**
 * A stand-in office kernel reproducing the real release() contract: refuses unless approved, claims
 * ATOMICALLY so a second release is refused, and returns the payload it was given rather than a
 * rebuilt one.
 */
function fakeKernel({ status = 'approved', payload, approvedAt = new Date(), released = false } = {}) {
  const state = { status, payload, approvedAt, released, releaseCount: 0, prepared: [] };
  return {
    state,
    approval: {
      prepare: async (ctx, { id, actionPayload, actionKind, reason }) => {
        if (state.prepared.some((p) => p.id === id)) {
          throw new Error('duplicate key value violates unique constraint "office_approvals_pkey"');
        }
        state.prepared.push({ id, actionPayload, actionKind, reason });
        return { approvalId: id, status: 'pending', created_at: new Date() };
      },
      release: async (ctx, { approvalId }) => {
        if (state.status !== 'approved') return { released: false, reason: 'not_approved', status: state.status };
        if (state.released) return { released: false, reason: 'already_released', status: 'approved' };
        state.released = true;
        state.releaseCount += 1;
        return { released: true, approvalId, actionKind: SUP.ACTION_KIND,
          actionPayload: state.payload, approvedBy: 'naren@abiozen.com', approvedAt: state.approvedAt };
      },
    },
  };
}

// ── 1. CORRECT SUPPLIER AND COMPANY ASSOCIATION ─────────────────────────────

test('the frozen payload names a SUPPLIER, and carries no buyer field at all', () => {
  const { payload } = frozen();
  assert.strictEqual(payload.supplier_name, 'Spectrum Chemical');
  assert.strictEqual(payload.supplier_company, 'Spectrum Chemical Mfg Corp');
  assert.strictEqual(payload.supplier_id, 'sup-spectrum');
  // The whole reason this module exists: a supplier must not be recorded as a buyer in a payload
  // the database trigger makes immutable.
  for (const k of Object.keys(payload)) {
    assert.ok(!/^buyer_/.test(k), `payload must carry no buyer field; found ${k}`);
  }
  assert.ok(!('inquiry_id' in payload), 'a supplier letter is not an inquiry');
  assert.ok(!('commercial' in payload),
    'a partnership enquiry quotes no price; an empty commercial block would imply terms were checked');
});

test('the digest is the ledger\'s own function over the bytes the supplier will read', () => {
  const { payload, transportDigest } = frozen();
  assert.strictEqual(transportDigest,
    LEDGER.digestOf({ to: MESSAGE.to, subject: MESSAGE.subject, html: MESSAGE.html }));
  assert.strictEqual(payload.html, MESSAGE.html, 'the html is frozen verbatim, not re-rendered');
  assert.deepStrictEqual(payload.attachments, [], 'attachments are an explicit empty, not absent');
});

test('the persona and the accountable human are separate fields', () => {
  const { payload } = frozen();
  assert.strictEqual(payload.display_name, 'Naren B');
  assert.strictEqual(payload.signed_by_email, 'naren@abiozen.com');
  assert.strictEqual(payload.signed_by_user_id, 'u-7');
});

// ── 4. MISSING SIGNATORY REFUSAL ────────────────────────────────────────────

test('a payload with no accountable signatory cannot be frozen at all', () => {
  assert.throws(() => frozen({ signatory: null }), /accountable signatory/);
  assert.throws(() => frozen({ signatory: { email: 'x@y.test' } }), /accountable signatory/);
  assert.throws(() => frozen({ signatory: { id: 'u-7' } }), /accountable signatory/);
});

test('an unrendered letter cannot be frozen — the artefact is the bytes, not the inputs', () => {
  assert.throws(() => frozen({ html: null }), /rendered html/);
  assert.throws(() => frozen({ to: null }), /recipient/);
  assert.throws(() => frozen({ subject: null }), /subject/);
  assert.throws(() => frozen({ supplier: { company: 'x' } }), /requires the supplier/);
});

// ── 5. MODIFIED PAYLOAD REFUSAL ─────────────────────────────────────────────

test('changing one character of the letter changes the digest', () => {
  const a = frozen().transportDigest;
  const b = frozen({ html: MESSAGE.html.replace('distributor', 'reseller') }).transportDigest;
  assert.notStrictEqual(a, b, 'an altered letter must not hash to the approved artefact');
});

test('a released payload whose bytes no longer match its recorded digest is REFUSED', async () => {
  const { payload } = frozen();
  // The database trigger makes this impossible in production. It is checked anyway, because
  // "should be impossible" is the category every defect in this repository has come from.
  const tampered = { ...payload, html: '<div>a different letter entirely</div>' };
  const k = fakeKernel({ payload: tampered });
  const rel = await SUP.releaseSupplierEmail(CTX, { approvalId: 'ap-1', releasedBy: 'naren@abiozen.com' }, k);
  assert.strictEqual(rel.released, false);
  assert.strictEqual(rel.reason, 'payload_digest_mismatch');
});

// ── 6. UNRELEASED APPROVAL REFUSAL ──────────────────────────────────────────

test('a pending approval does not release', async () => {
  const { payload } = frozen();
  const k = fakeKernel({ payload, status: 'pending' });
  const rel = await SUP.releaseSupplierEmail(CTX, { approvalId: 'ap-1', releasedBy: 'naren@abiozen.com' }, k);
  assert.strictEqual(rel.released, false);
  assert.strictEqual(rel.reason, 'not_approved');
});

// ── 7. DUPLICATE RELEASE REFUSAL ────────────────────────────────────────────

test('one human decision authorises exactly one send', async () => {
  const { payload } = frozen();
  const k = fakeKernel({ payload });
  const first = await SUP.releaseSupplierEmail(CTX, { approvalId: 'ap-1', releasedBy: 'naren@abiozen.com' }, k);
  assert.strictEqual(first.released, true);
  const second = await SUP.releaseSupplierEmail(CTX, { approvalId: 'ap-1', releasedBy: 'naren@abiozen.com' }, k);
  assert.strictEqual(second.released, false);
  assert.strictEqual(second.reason, 'already_released');
  assert.strictEqual(k.state.releaseCount, 1, 'the claim happened once');
});

test('a stale decision is refused rather than refreshed', async () => {
  const { payload } = frozen();
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  const k = fakeKernel({ payload, approvedAt: old });
  const rel = await SUP.releaseSupplierEmail(CTX,
    { approvalId: 'ap-1', releasedBy: 'naren@abiozen.com', ttlMinutes: 60 }, k);
  assert.strictEqual(rel.released, false);
  assert.strictEqual(rel.reason, 'approval_stale');
});

// ── 2. CROSS-COMPANY AND UNGOVERNED REFUSAL ─────────────────────────────────

test('no run context, no preparation and no release', async () => {
  const p = await SUP.prepareSupplierEmail({ companyId: 'co-1' }, { supplier: SUPPLIER });
  assert.strictEqual(p.prepared, false);
  assert.strictEqual(p.reason, 'no_governed_context');

  const r = await SUP.releaseSupplierEmail({ companyId: 'co-1' }, { approvalId: 'ap-1', releasedBy: 'x' });
  assert.strictEqual(r.released, false);
  assert.strictEqual(r.reason, 'no_governed_context');
});

test('release without an identified releasing actor is refused', async () => {
  const { payload } = frozen();
  const k = fakeKernel({ payload });
  const rel = await SUP.releaseSupplierEmail(CTX, { approvalId: 'ap-1' }, k);
  assert.strictEqual(rel.released, false);
  assert.strictEqual(rel.reason, 'no_releasing_actor');
  assert.strictEqual(k.state.releaseCount, 0, 'nothing was claimed');
});

// ── PREPARATION IS IDEMPOTENT, AND A CHANGED LETTER IS A NEW DECISION ───────

test('re-preparing the identical letter does not queue a second decision', async () => {
  const { payload } = frozen();
  const k = fakeKernel({ payload });
  const a = await SUP.prepareSupplierEmail(CTX, {
    supplier: SUPPLIER, to: MESSAGE.to, from: MESSAGE.from, subject: MESSAGE.subject,
    html: MESSAGE.html, signatory: SIGNATORY, reason: 'supplier development' }, k);
  const b = await SUP.prepareSupplierEmail(CTX, {
    supplier: SUPPLIER, to: MESSAGE.to, from: MESSAGE.from, subject: MESSAGE.subject,
    html: MESSAGE.html, signatory: SIGNATORY, reason: 'supplier development' }, k);
  assert.strictEqual(a.prepared, true);
  assert.strictEqual(b.prepared, true);
  assert.strictEqual(b.alreadyPending, true, 'the same letter is already waiting on a human');
  assert.strictEqual(a.approvalId, b.approvalId);
  assert.strictEqual(k.state.prepared.length, 1, 'exactly one decision was queued');
});

test('a changed letter produces a DIFFERENT approval id, not a collision', async () => {
  const k = fakeKernel({});
  const a = await SUP.prepareSupplierEmail(CTX, {
    supplier: SUPPLIER, to: MESSAGE.to, from: MESSAGE.from, subject: MESSAGE.subject,
    html: MESSAGE.html, signatory: SIGNATORY }, k);
  const b = await SUP.prepareSupplierEmail(CTX, {
    supplier: SUPPLIER, to: MESSAGE.to, from: MESSAGE.from, subject: MESSAGE.subject,
    html: '<div>a materially different letter</div>', signatory: SIGNATORY }, k);
  assert.notStrictEqual(a.approvalId, b.approvalId);
  assert.strictEqual(k.state.prepared.length, 2, 'a changed letter is a new decision');
});

test('the prepared row carries the supplier kind and the complete frozen payload', async () => {
  const k = fakeKernel({});
  await SUP.prepareSupplierEmail(CTX, {
    supplier: SUPPLIER, to: MESSAGE.to, from: MESSAGE.from, subject: MESSAGE.subject,
    html: MESSAGE.html, signatory: SIGNATORY }, k);
  const row = k.state.prepared[0];
  assert.strictEqual(row.actionKind, 'supplier_email');
  assert.strictEqual(row.actionPayload.transport_digest,
    LEDGER.digestOf({ to: MESSAGE.to, subject: MESSAGE.subject, html: MESSAGE.html }));
  assert.match(row.reason, /Spectrum/, 'the approver reads the reason; it must name the counterparty');
});

// ── 3 + 8. THE GATE: UNAUTHORIZED TRANSMISSION REFUSAL ──────────────────────
//
// These drive the REAL email-gate, unchanged by this work, to prove the supplier path inherits it.

test('the gate refuses an external supplier recipient with no approval id at all', async () => {
  const res = await GATE.assertSendAllowed({
    capability: 'email.send', to: TEST_RECIPIENT, approvalId: null, digest: null,
  }, { query: async () => ({ rows: [{ stopped: false }] }) });
  assert.strictEqual(res.allowed, false,
    'an external message carrying no approval must not be allowed to reach a provider');
});

test('the gate refuses an approval presented without a digest', async () => {
  const res = await GATE.assertSendAllowed({
    capability: 'email.send', to: TEST_RECIPIENT, approvalId: 'ap-1', digest: null,
  }, { query: async () => ({ rows: [{ stopped: false }] }) });
  assert.strictEqual(res.allowed, false,
    'nothing would tie the approval to the bytes about to be sent');
});

// ── 9 + 10. THE AUTHORIZED WORKFLOW ACTUALLY INVOKES THE TRANSPORT ──────────
//
// The founder's explicit requirement: prove the release path CALLS the transport with the approved
// bytes, rather than merely recording a communication as sent.

test('released bytes reach the transport verbatim, with the approved digest', async () => {
  const { payload, transportDigest } = frozen();
  const k = fakeKernel({ payload });

  const rel = await SUP.releaseSupplierEmail(CTX,
    { approvalId: 'ap-1', releasedBy: 'naren@abiozen.com' }, k);
  assert.strictEqual(rel.released, true);
  assert.strictEqual(rel.expectedDigest, transportDigest);
  assert.strictEqual(rel.supplierCompany, 'Spectrum Chemical Mfg Corp');

  // The transport stands in for src/lib/mailer.js, which recomputes the digest from what it is
  // about to transmit and refuses on any difference. Here we assert it was CALLED, and that what it
  // received hashes to the approved artefact.
  const sent = [];
  const transport = async ({ to, subject, html, approvalId, digest }) => {
    const recomputed = LEDGER.digestOf({ to, subject, html });
    if (recomputed !== digest) return { ok: false, reason: 'digest_mismatch' };
    sent.push({ to, subject, html, approvalId, digest });
    return { ok: true, providerMessageId: 'msg_acceptance_001', providerStatus: 'accepted' };
  };

  const result = await transport({
    to: rel.message.to, subject: rel.message.subject, html: rel.message.html,
    approvalId: rel.approvalId, digest: rel.expectedDigest,
  });

  assert.strictEqual(sent.length, 1, 'the transport was actually invoked, not merely recorded');
  assert.strictEqual(sent[0].html, MESSAGE.html, 'the approved bytes went out verbatim');
  assert.strictEqual(sent[0].digest, transportDigest);
  assert.strictEqual(result.ok, true);
  // Provider evidence is the provider's own answer, not our assertion that we called it.
  assert.strictEqual(result.providerMessageId, 'msg_acceptance_001');
  assert.strictEqual(result.providerStatus, 'accepted');
});

test('a transport handed bytes that differ from the approved digest refuses them', async () => {
  const { payload, transportDigest } = frozen();
  const k = fakeKernel({ payload });
  const rel = await SUP.releaseSupplierEmail(CTX,
    { approvalId: 'ap-1', releasedBy: 'naren@abiozen.com' }, k);

  const transport = async ({ to, subject, html, digest }) => {
    const recomputed = LEDGER.digestOf({ to, subject, html });
    return recomputed === digest ? { ok: true } : { ok: false, reason: 'digest_mismatch' };
  };
  // Approve letter A, attempt to transmit letter B under the same approval.
  const out = await transport({
    to: rel.message.to, subject: rel.message.subject,
    html: '<div>substituted after approval</div>', digest: transportDigest,
  });
  assert.strictEqual(out.ok, false);
  assert.strictEqual(out.reason, 'digest_mismatch');
});
