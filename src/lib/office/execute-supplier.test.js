// ── THE SUPPLIER-EMAIL EXECUTOR: WHAT MUST HOLD BEFORE ANYTHING LEAVES ──────────
//
// Staging acceptance 2026-12-14 found supplier and laboratory letters could be prepared and approved
// but had no executor. These tests pin the executor's one property: no supplier email reaches a
// provider unless the approval is approved, unclaimed, under an active objective, not stopped, and
// durable attempt evidence was written first — and the bytes sent are the approved bytes.
//
// Each refusal test asserts the MAILER WAS NOT CALLED, not merely what the report says.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const execute = require('./execute');

const APPROVAL = 'ap-supplier-1';
const RUN = 'run-s1';
const RELEASED_BY = 'naren@abiozen.com';

function approvalRow(over = {}) {
  return {
    id: APPROVAL, company_id: 'co-A', objective_id: 'ob-abz-003', run_id: RUN,
    action_kind: 'supplier_email',
    action_payload: {
      to: 'rfq@manufacturer.example', subject: 'Request for quotation', html: '<p>rfq</p>',
      supplier_company: 'Manufacturer Ltd', transport_digest: 'sha256:abc',
    },
    status: 'approved', release_claimed_at: null, released_at: null,
    resolved_by: RELEASED_BY, resolved_at: new Date('2026-12-14T15:00:00Z'),
    release_mode: 'explicit', objective_status: 'active', ...over,
  };
}
function releasedOk(over = {}) {
  return {
    released: true, approvalId: APPROVAL, expectedDigest: 'sha256:abc',
    supplierId: null, supplierCompany: 'Manufacturer Ltd',
    message: { to: 'rfq@manufacturer.example', from: 'Naren Boda <sales@abiozen.com>',
      subject: 'Request for quotation', html: '<p>rfq</p>' },
    ...over,
  };
}
function harness({ row = approvalRow(), release = releasedOk(), stop = null, stopThrows = false,
  mail = { ok: true, id: 'prov-9', provider: 'resend', phase: 'provider_accepted' }, attemptThrows = false } = {}) {
  const calls = { mail: [], release: [], attempted: [], succeeded: [], failed: [], exceptions: [], stops: [] };
  const deps = {
    query: async (sql) => {
      if (/office_approvals/.test(sql)) return { rows: row ? [row] : [] };
      if (/office_exceptions/.test(sql)) { calls.exceptions.push(sql); return { rows: [{}] }; }
      return { rows: [] };
    },
    autonomy: {
      checkStopped: async (scopes) => { calls.stops.push(scopes); if (stopThrows) throw new Error('db down'); return stop; },
      recordRefusal: () => {},
    },
    mailer: { sendEmailDetailed: async (m) => { calls.mail.push(m); return mail; } },
    releaseSupplierEmail: async (ctx, args) => { calls.release.push({ ctx, args }); return release; },
    ledger: {
      actionAttempted: async (runId, d) => { if (attemptThrows) throw new Error('ledger down'); calls.attempted.push({ runId, d }); },
      actionSucceeded: async (runId, d) => { calls.succeeded.push({ runId, d }); },
      actionFailed: async (runId, d) => { calls.failed.push({ runId, d }); },
    },
  };
  return { deps, calls };
}
const run = (deps) => execute.executeApprovedSupplierEmail(APPROVAL, { releasedBy: RELEASED_BY }, deps);

test('an approval id and a releasing actor are both required', async () => {
  assert.equal((await execute.executeApprovedSupplierEmail(null, { releasedBy: RELEASED_BY })).refusal, 'no_approval_id');
  assert.equal((await execute.executeApprovedSupplierEmail(APPROVAL, {})).refusal, 'no_releasing_actor');
});

test('another action kind is refused and nothing is released or sent', async () => {
  const { deps, calls } = harness({ row: approvalRow({ action_kind: 'send_rfq_email' }) });
  const r = await run(deps);
  assert.equal(r.refusal, 'unsupported_action_kind');
  assert.equal(calls.release.length, 0); assert.equal(calls.mail.length, 0);
});

for (const [name, over, refusal] of [
  ['a pending approval', { status: 'pending' }, 'not_approved'],
  ['an already-claimed approval', { release_claimed_at: new Date() }, 'already_claimed'],
  ['a paused objective', { objective_status: 'paused' }, 'objective_not_active'],
  ['an unknown release mode', { release_mode: 'whenever' }, 'unknown_release_mode'],
]) {
  test(`${name} is refused before any claim and nothing is sent`, async () => {
    const { deps, calls } = harness({ row: approvalRow(over) });
    const r = await run(deps);
    assert.equal(r.refusal, refusal);
    assert.equal(calls.release.length, 0, 'the approval was claimed');
    assert.equal(calls.mail.length, 0, 'the mailer was called');
  });
}

test('a policy stop refuses BEFORE the claim, so the decision is not spent', async () => {
  const { deps, calls } = harness({ stop: { scope_type: 'workflow', scope_key: 'governed-rfq-release', reason: 'release window' } });
  const r = await run(deps);
  assert.equal(r.refusal, 'stopped_by_policy');
  assert.equal(r.claimWritten, false);
  assert.equal(calls.release.length, 0); assert.equal(calls.mail.length, 0);
});

test('the stop is checked under the governed-release scopes and the company', async () => {
  const { deps, calls } = harness({ stop: { scope_type: 'capability', scope_key: 'email.send', reason: 'x' } });
  await run(deps);
  assert.deepStrictEqual(calls.stops[0], { capability: 'email.send', workflow: 'governed-rfq-release', agent: 'release-executor', company: 'co-A' });
});

test('an unreadable kill switch refuses rather than proceeding', async () => {
  const { deps, calls } = harness({ stopThrows: true });
  const r = await run(deps);
  assert.equal(r.refusal, 'killswitch_unreadable');
  assert.equal(calls.release.length, 0); assert.equal(calls.mail.length, 0);
});

test('a refused release (stale, digest mismatch, claimed) sends nothing', async () => {
  const { deps, calls } = harness({ release: { released: false, reason: 'approval_stale' } });
  const r = await run(deps);
  assert.equal(r.refusal, 'approval_stale');
  assert.equal(calls.mail.length, 0);
});

test('if attempt evidence cannot be written, nothing is sent and an exception is filed', async () => {
  const { deps, calls } = harness({ attemptThrows: true });
  const r = await run(deps);
  assert.equal(r.refusal, 'attempt_evidence_not_persisted');
  assert.equal(calls.mail.length, 0);
  assert.equal(calls.exceptions.length, 1);
});

test('a permitted send presents the approval id, the approved digest and the governed scopes', async () => {
  const { deps, calls } = harness();
  const r = await run(deps);
  assert.equal(r.ok, true); assert.equal(r.sent, true);
  assert.equal(calls.attempted.length, 1, 'attempt evidence must precede the send');
  assert.equal(calls.mail.length, 1);
  const m = calls.mail[0];
  assert.equal(m.approvalId, APPROVAL);
  assert.equal(m.expectedDigest, 'sha256:abc');
  assert.equal(m.to, 'rfq@manufacturer.example');
  assert.equal(m.workflow, 'governed-rfq-release');
  assert.equal(m.capability, 'email.send');
  assert.equal(calls.succeeded.length, 1);
});

test('a definite provider failure is reported as not sent, with no retry and an exception', async () => {
  const { deps, calls } = harness({ mail: { ok: false, phase: 'provider_rejected', error: 'bad address' } });
  const r = await run(deps);
  assert.equal(r.refusal, 'send_failed_definitively'); assert.equal(r.sent, false);
  assert.equal(calls.mail.length, 1); assert.equal(calls.exceptions.length, 1);
});

test('an undetermined outcome is reported as unknown, never as sent or failed', async () => {
  const { deps, calls } = harness({ mail: { ok: false, phase: 'network_error_after_request', error: 'socket hang up' } });
  const r = await run(deps);
  assert.equal(r.refusal, 'send_outcome_unknown'); assert.equal(r.sent, null); assert.equal(r.knownUnknown, true);
  assert.equal(calls.exceptions.length, 1);
});
