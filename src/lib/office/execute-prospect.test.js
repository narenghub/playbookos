// ── R1b, THE PROSPECT-OUTREACH EXECUTOR: WHAT MUST HOLD BEFORE ANYTHING LEAVES ──
//
// The property every test here exists to protect is ONE: no prospect email reaches a provider
// unless stored policy permits it and durable attempt evidence was written first. Everything else
// is detail.
//
// Each test asserts the MAILER WAS NOT CALLED, not merely that the return value says refused. A
// refusal reported after a send is not a refusal, and a test that only reads the report cannot
// tell the two apart — which is the defect class this repository keeps finding.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const execute = require('./execute');

const APPROVAL = 'ap-prospect-1';
const RUN = 'run-1';

function approvalRow(over = {}) {
  return {
    id: APPROVAL,
    company_id: 'co-A',
    objective_id: 'obj-1',
    run_id: RUN,
    action_kind: 'send_prospect_outreach_email',
    action_payload: {
      to: 'dr.reyes@trialsite.example',
      subject: 'Reference standards for NCT0001',
      html: '<p>hello</p>',
      from: 'Naresh Boda <naren@abiozen.com>',
      signed_by_email: 'naren@abiozen.com',
      signed_by_name: 'Naresh Boda',
      signed_by_title: 'Director',
      campaign_id: 'camp-1',
      research_contact_id: 'rc-1',
    },
    status: 'approved',
    release_claimed_at: null,
    released_at: null,
    resolved_by: 'naren@abiozen.com',
    resolved_at: new Date('2026-12-12T09:00:00Z'),
    budget_usd: 50,
    release_mode: 'explicit',
    objective_status: 'active',
    ...over,
  };
}

// The released bytes, shaped exactly as releaseProspectOutreach returns them.
function releasedOk(over = {}) {
  return {
    released: true,
    approvalId: APPROVAL,
    campaignSendId: 'send-7',
    touchNo: 1,
    expectedDigest: 'sha256:deadbeef',
    message: {
      from: 'Naresh Boda <naren@abiozen.com>',
      to: 'dr.reyes@trialsite.example',
      subject: 'Reference standards for NCT0001',
      html: '<p>hello</p>',
      replyTo: 'naren@abiozen.com',
      capability: 'email.send',
      workflow: 'demand-pipeline',
      agent: 'abiozen-demand-pipeline',
    },
    context: { research_contact_id: 'rc-1', campaign_id: 'camp-1' },
    ...over,
  };
}

// A harness that records every outward effect, so "nothing left" is an assertion and not a hope.
function harness({ row = approvalRow(), release = releasedOk(), mail = { ok: true, id: 'prov-1', provider: 'resend', phase: 'provider_accepted' }, attemptThrows = false } = {}) {
  const calls = { mail: [], release: [], attempted: [], succeeded: [], failed: [], exceptions: [] };
  const deps = {
    query: async (sql) => {
      if (/office_approvals/.test(sql)) return { rows: row ? [row] : [] };
      if (/office_exceptions/.test(sql)) { calls.exceptions.push(sql); return { rows: [{}] }; }
      return { rows: [] };
    },
    mailer: {
      sendEmailDetailed: async (m) => { calls.mail.push(m); return mail; },
    },
    releaseProspectOutreach: async (ctx, args) => { calls.release.push({ ctx, args }); return release; },
    ledger: {
      actionAttempted: async (runId, d) => {
        if (attemptThrows) throw new Error('ledger unavailable');
        calls.attempted.push({ runId, d });
      },
      actionSucceeded: async (runId, d) => { calls.succeeded.push({ runId, d }); },
      actionFailed: async (runId, d) => { calls.failed.push({ runId, d }); },
    },
  };
  return { deps, calls };
}

const RELEASED_BY = 'naren@abiozen.com';

test('an approval id and a releasing actor are both required', async () => {
  const a = await execute.executeApprovedProspectOutreach(null, { releasedBy: RELEASED_BY });
  assert.equal(a.refusal, 'no_approval_id');
  const b = await execute.executeApprovedProspectOutreach(APPROVAL, {});
  assert.equal(b.refusal, 'no_releasing_actor');
});

test('a missing approval is refused and nothing is released or sent', async () => {
  const { deps, calls } = harness({ row: null });
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.refusal, 'no_such_approval');
  assert.equal(calls.release.length, 0);
  assert.equal(calls.mail.length, 0);
});

test('a supplier RFQ approval is refused by name rather than executed here', async () => {
  const { deps, calls } = harness({ row: approvalRow({ action_kind: 'send_rfq_email' }) });
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.refusal, 'unsupported_action_kind');
  assert.equal(r.detail, 'send_rfq_email');
  assert.equal(calls.release.length, 0, 'an unsupported kind must not consume the approval');
  assert.equal(calls.mail.length, 0);
});

// ── THE HOLD. This is the test the directive's "maintain the external communication HOLD" rests
// on, and it asserts the two things that make a hold a hold: nothing is sent, and nothing is
// consumed — because releaseProspectOutreach spends the approval claim and a campaign touch slot.
test("release_mode 'explicit' refuses an autonomous caller, consuming nothing", async () => {
  const { deps, calls } = harness();
  const r = await execute.executeApprovedProspectOutreach(
    APPROVAL, { releasedBy: RELEASED_BY, requireExplicitRelease: false }, deps);
  assert.equal(r.ok, false);
  assert.equal(r.refusal, 'explicit_release_required');
  assert.equal(r.slotClaimed, false);
  assert.equal(r.sent, false);
  assert.equal(calls.release.length, 0, 'the hold must fire BEFORE the approval claim is spent');
  assert.equal(calls.mail.length, 0);
  assert.equal(calls.attempted.length, 0);
});

test("an objective promoted to 'on_approval' lets the same approval through", async () => {
  const { deps, calls } = harness({ row: approvalRow({ release_mode: 'on_approval' }) });
  const r = await execute.executeApprovedProspectOutreach(
    APPROVAL, { releasedBy: RELEASED_BY, requireExplicitRelease: false }, deps);
  assert.equal(r.ok, true, 'promotion is the authenticated activation; it must actually work');
  assert.equal(calls.mail.length, 1);
});

test('an unrecognised release mode is refused rather than treated as permissive', async () => {
  const { deps, calls } = harness({ row: approvalRow({ release_mode: 'whenever' }) });
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.refusal, 'unknown_release_mode');
  assert.equal(calls.mail.length, 0);
});

test('an unapproved or already-claimed approval sends nothing', async () => {
  for (const over of [{ status: 'pending' }, { release_claimed_at: new Date() }, { released_at: new Date() }]) {
    const { deps, calls } = harness({ row: approvalRow(over) });
    const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
    assert.ok(r.refusal === 'not_approved' || r.refusal === 'already_claimed', `got ${r.refusal}`);
    assert.equal(calls.release.length, 0);
    assert.equal(calls.mail.length, 0);
  }
});

test("a release refusal is passed through with its own 'spent' verdict, and nothing is sent", async () => {
  const { deps, calls } = harness({
    release: { released: false, reason: 'ineligible_suppressed', detail: 'unsubscribed', spent: true },
  });
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.refusal, 'ineligible_suppressed');
  assert.equal(r.spent, true, 'a refusal that spent the human decision must say so');
  assert.equal(r.sent, false);
  assert.equal(calls.mail.length, 0);
});

test('a release refusal that spent nothing does not claim it did', async () => {
  const { deps } = harness({ release: { released: false, reason: 'stopped_by_policy' } });
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.spent, false);
});

test('a release that throws is reported as unknown, not as a refusal', async () => {
  const { deps, calls } = harness();
  deps.releaseProspectOutreach = async () => { throw new Error('pool gone'); };
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.refusal, 'release_threw');
  assert.equal(r.slotClaimed, null, 'whether anything durable was written is unknown');
  assert.equal(calls.mail.length, 0);
});

// ── ATTEMPT EVIDENCE FIRST. An external effect with no durable record of the attempt is
// indistinguishable from one that never happened.
test('if ACTION_ATTEMPTED cannot be written, nothing is sent and an exception is filed', async () => {
  const { deps, calls } = harness({ attemptThrows: true });
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.ok, false);
  assert.equal(r.refusal, 'attempt_evidence_not_persisted');
  assert.equal(r.sent, false);
  assert.equal(calls.mail.length, 0, 'THE SEND MUST NOT HAPPEN WITHOUT ATTEMPT EVIDENCE');
  assert.ok(calls.exceptions.length >= 1, 'the spent slot must be reported, not swallowed');
  assert.equal(r.slotClaimed, true, 'the slot was spent before the ledger failed; say so');
});

test('the attempt is recorded before the transport, against the approval run', async () => {
  const { deps, calls } = harness();
  await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY, requireExplicitRelease: true }, deps);
  assert.equal(calls.attempted.length, 1);
  assert.equal(calls.attempted[0].runId, RUN);
  assert.equal(calls.attempted[0].d.subjectType, 'prospect_outreach');
  assert.equal(calls.attempted[0].d.subjectRef, 'camp-1:rc-1');
  assert.equal(calls.attempted[0].d.detail.approval_id, APPROVAL);
});

// ── THE BYTES. The mailer must receive what the release returned, plus the two fields that let
// email-gate refuse bytes the approval does not authorise. Nothing re-rendered, nothing dropped.
test('the released bytes reach the mailer verbatim, with the digest and approval id', async () => {
  const { deps, calls } = harness();
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.ok, true);
  assert.equal(calls.mail.length, 1);
  const m = calls.mail[0];
  const rel = releasedOk();
  for (const k of Object.keys(rel.message)) {
    assert.deepEqual(m[k], rel.message[k], `${k} must be passed through unchanged`);
  }
  assert.equal(m.expectedDigest, 'sha256:deadbeef',
    'without the digest the transport cannot refuse bytes the approval does not cover');
  assert.equal(m.approvalId, APPROVAL);
});

test('a provider acceptance is recorded as an action fact and never as a business outcome', async () => {
  const { deps, calls } = harness();
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.sent, true);
  assert.equal(r.providerAccepted, true);
  assert.equal(r.kpiTouched, false);
  assert.equal(calls.succeeded.length, 1);
  assert.equal(calls.failed.length, 0);
  assert.match(r.note, /not delivery/);
});

test('a definite provider rejection is a failure, with an exception and no retry', async () => {
  for (const phase of ['provider_rejected', 'refused_before_request', 'stopped_by_policy']) {
    const { deps, calls } = harness({ mail: { ok: false, phase, error: 'rejected' } });
    const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
    assert.equal(r.refusal, 'send_failed_definitively', phase);
    assert.equal(r.sent, false);
    assert.equal(r.providerAccepted, false);
    assert.equal(calls.failed.length, 1);
    assert.ok(calls.exceptions.length >= 1);
    assert.equal(calls.mail.length, 1, 'exactly one transport attempt, ever');
  }
});

test('an indeterminate transport failure is neither sent nor failed', async () => {
  const { deps, calls } = harness({ mail: { ok: false, phase: 'network_timeout', error: 'ETIMEDOUT' } });
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.refusal, 'send_outcome_unknown');
  assert.equal(r.sent, null, 'asserting false here would claim the prospect received nothing');
  assert.equal(r.providerAccepted, null);
  assert.equal(r.knownUnknown, true);
  assert.ok(calls.exceptions.length >= 1);
  assert.equal(calls.succeeded.length, 0);
});

// ── STRUCTURAL. The prospect executor must not become a second mailer-holding module, and it must
// not quietly accept the supplier kind.
test('the two executors are separate entry points over one transport', () => {
  assert.equal(typeof execute.executeApprovedAction, 'function');
  assert.equal(typeof execute.executeApprovedProspectOutreach, 'function');
  assert.equal(execute.PROSPECT_ACTION_KIND, 'send_prospect_outreach_email');
  assert.notEqual(execute.PROSPECT_ACTION_KIND, execute.ACTION_KIND);
});

// ── IS THE MANDATE STILL IN FORCE? ─────────────────────────────────────────
//
// `objective_status` was selected by the accessor and read by no code path, so release PERMISSION
// was checked and execution ELIGIBILITY was not: a PAUSED objective — the first control a founder
// reaches for — still released approved external email. These tests pin the refusal for every
// non-active status rather than for 'paused' alone, because the gap was the absence of the check,
// not a missing case in it.
test('a non-active objective is refused, and nothing is consumed', async () => {
  for (const status of ['paused', 'draft', 'cancelled', 'met', 'missed']) {
    const { deps, calls } = harness({ row: approvalRow({ objective_status: status }) });
    const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
    assert.equal(r.ok, false, status);
    assert.equal(r.refusal, 'objective_not_active', status);
    assert.equal(r.objective_status, status);
    assert.equal(calls.release.length, 0,
      `a ${status} objective must be refused BEFORE the approval claim is spent`);
    assert.equal(calls.mail.length, 0, status);
  }
});

test('an active objective still releases, so the gate narrows and does not block', async () => {
  const { deps, calls } = harness({ row: approvalRow({ objective_status: 'active' }) });
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.ok, true);
  assert.equal(calls.mail.length, 1);
});

test('a missing objective status is refused rather than treated as active', async () => {
  // An approval whose objective row did not join, or an older row with no status, must not be
  // read as authorized. Unknown is not permission.
  const { deps, calls } = harness({ row: approvalRow({ objective_status: null }) });
  const r = await execute.executeApprovedProspectOutreach(APPROVAL, { releasedBy: RELEASED_BY }, deps);
  assert.equal(r.refusal, 'objective_not_active');
  assert.equal(calls.mail.length, 0);
});

test('the objective gate runs before the release-mode hold', async () => {
  // Both refuse, so the ORDER is what this asserts: a paused objective reports the paused
  // objective, not the hold. A founder who paused the work should be told the work is paused.
  const { deps } = harness({ row: approvalRow({ objective_status: 'paused', release_mode: 'explicit' }) });
  const r = await execute.executeApprovedProspectOutreach(
    APPROVAL, { releasedBy: RELEASED_BY, requireExplicitRelease: false }, deps);
  assert.equal(r.refusal, 'objective_not_active',
    'the more specific refusal must win, or pausing an objective reports as a release-mode problem');
});
