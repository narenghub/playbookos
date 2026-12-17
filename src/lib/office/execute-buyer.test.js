// ── THE BUYER-EMAIL EXECUTOR: WHAT MUST HOLD BEFORE A REPLY REACHES A BUYER ─────
//
//   node --test src/lib/office/execute-buyer.test.js
//
// Founder directive 2026-12-16: approved buyer_email replies had no executor, so a reply to a real
// buyer could be prepared and approved but never sent. These tests pin the same property as the
// supplier executor: nothing reaches a provider unless the approval is approved, unclaimed, not a
// quotation, under an active objective, not stopped, and attempt evidence was written first — and
// the bytes sent are the approved bytes. Each refusal asserts the MAILER WAS NOT CALLED.
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const execute = require('./execute');

const APPROVAL = 'ap-buyer-1';
const RUN = 'run-b1';
const RELEASED_BY = 'naren@abiozen.com';

function approvalRow(over = {}) {
  return {
    id: APPROVAL, company_id: 'co-A', objective_id: 'ob-buyer', run_id: RUN,
    action_kind: 'buyer_email',
    action_payload: {
      to: 'buyer@lab.example', subject: 'Your enquiry', html: '<p>reply</p>',
      transport_digest: 'sha256:abc', inquiry_id: 'inq-1',
      commercial: { total: null, quote_ref: null, unit_price: null, currency: null },
    },
    status: 'approved', release_claimed_at: null, released_at: null,
    resolved_by: RELEASED_BY, resolved_at: new Date('2026-12-16T22:00:00Z'),
    release_mode: 'explicit', objective_status: 'active', ...over,
  };
}
function releasedOk(over = {}) {
  return {
    released: true, approvalId: APPROVAL, expectedDigest: 'sha256:abc', inquiryId: 'inq-1',
    message: { to: 'buyer@lab.example', from: 'Abiozen Sales <sales@abiozen.com>',
      replyTo: 'sales@abiozen.com', subject: 'Your enquiry', html: '<p>reply</p>', body: 'reply' },
    ...over,
  };
}
function harness({ row = approvalRow(), release = releasedOk(), stop = null, stopThrows = false,
  mail = { ok: true, id: 'prov-9', provider: 'resend', phase: 'provider_accepted' },
  attemptThrows = false, recordThrows = false,
  recheck = { ok: true, commercial: { total: 1425, quote_ref: 'QT-1' } },
  quote = { ok: true, released: true, delivered: true, providerMessageId: 'prov-q', status: 'quote_sent' } } = {}) {
  const calls = { mail: [], release: [], attempted: [], succeeded: [], failed: [], exceptions: [],
    stops: [], recorded: [], recheck: [], releaseQuote: [] };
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
    releaseBuyerEmail: async (ctx, args) => { calls.release.push({ ctx, args }); return release; },
    inquiryAgent: {
      currentQuoteCommercial: async (frozen, inquiryId) => { calls.recheck.push({ frozen, inquiryId }); return recheck; },
      releaseQuote: async (args) => { calls.releaseQuote.push(args); return quote; },
    },
    recordDeliveredBuyerEmail: async (id, m) => {
      if (recordThrows) throw new Error('thread write failed');
      calls.recorded.push({ id, m });
    },
    ledger: {
      actionAttempted: async (runId, d) => { if (attemptThrows) throw new Error('ledger down'); calls.attempted.push({ runId, d }); },
      actionSucceeded: async (runId, d) => { calls.succeeded.push({ runId, d }); },
      actionFailed: async (runId, d) => { calls.failed.push({ runId, d }); },
    },
  };
  return { deps, calls };
}
const run = (deps) => execute.executeApprovedBuyerEmail(APPROVAL, { releasedBy: RELEASED_BY }, deps);

test('the executor is exported under the action kind the inquiry agent prepares', () => {
  assert.equal(execute.BUYER_EMAIL_KIND, require('../agents/buyer-email-approval').ACTION_KIND);
});

test('an approval id and a releasing actor are both required', async () => {
  assert.equal((await execute.executeApprovedBuyerEmail(null, { releasedBy: RELEASED_BY })).refusal, 'no_approval_id');
  assert.equal((await execute.executeApprovedBuyerEmail(APPROVAL, {})).refusal, 'no_releasing_actor');
});

test('another action kind is refused and nothing is released or sent', async () => {
  const { deps, calls } = harness({ row: approvalRow({ action_kind: 'supplier_email' }) });
  const r = await run(deps);
  assert.equal(r.refusal, 'unsupported_action_kind');
  assert.equal(calls.release.length, 0); assert.equal(calls.mail.length, 0);
});

for (const [name, over, refusal] of [
  ['a pending approval', { status: 'pending' }, 'not_approved'],
  ['a rejected approval', { status: 'rejected' }, 'not_approved'],
  ['an already-claimed approval', { release_claimed_at: new Date() }, 'already_claimed'],
  ['an already-released approval', { released_at: new Date() }, 'already_claimed'],
  ['a paused objective', { objective_status: 'paused' }, 'objective_not_active'],
  ['an unknown release mode', { release_mode: 'whenever' }, 'unknown_release_mode'],
]) {
  test(`${name} is refused before any claim and nothing is sent`, async () => {
    const { deps, calls } = harness({ row: approvalRow(over) });
    const r = await run(deps);
    assert.equal(r.refusal, refusal);
    assert.equal(r.sent, false);
    assert.equal(calls.release.length, 0, 'the approval was claimed');
    assert.equal(calls.mail.length, 0, 'the mailer was called');
  });
}

function quotationRow(commercial = { total: 1425, quote_ref: 'QT-1', valid_until: '2027-01-15' }) {
  const row = approvalRow();
  row.action_payload = { ...row.action_payload, commercial };
  return row;
}

for (const commercial of [{ total: 48150, currency: 'USD' }, { quote_ref: 'QT-1' }, { unit_price: 4000 }]) {
  test(`a quotation (${Object.keys(commercial)[0]}) is re-checked live, then sent by releaseQuote with those terms`, async () => {
    const { deps, calls } = harness({ row: quotationRow(commercial) });
    const r = await run(deps);
    assert.equal(calls.recheck.length, 1, 'the quotation was not re-checked');
    assert.equal(calls.recheck[0].inquiryId, 'inq-1');
    assert.equal(calls.releaseQuote.length, 1, 'the quotation did not go through releaseQuote');
    const a = calls.releaseQuote[0];
    assert.deepStrictEqual(a.currentCommercial, { total: 1425, quote_ref: 'QT-1' },
      'the live terms were not handed over, so the approved ones could not be compared');
    assert.equal(a.approvalId, APPROVAL); assert.equal(a.releasedBy, RELEASED_BY);
    assert.deepStrictEqual(a.ctx, { companyId: 'co-A', objectiveId: 'ob-buyer', runId: RUN });
    assert.equal(calls.release.length, 0, 'a quotation bypassed releaseQuote');
    assert.equal(calls.mail.length, 0, 'a quotation was sent outside releaseQuote');
    assert.equal(r.sent, true); assert.equal(r.inquiryStatus, 'quote_sent');
  });
}

test('a reply (no commercial terms) is not re-checked and never goes through releaseQuote', async () => {
  const { deps, calls } = harness();
  await run(deps);
  assert.equal(calls.recheck.length, 0);
  assert.equal(calls.releaseQuote.length, 0);
  assert.equal(calls.release.length, 1);
});

for (const reason of ['quotation_expired', 'pricing_row_missing', 'identity_cas_conflict']) {
  test(`a quotation whose live re-check fails (${reason}) is refused before any claim`, async () => {
    const { deps, calls } = harness({ row: quotationRow(), recheck: { ok: false, reason, detail: 'x' } });
    const r = await run(deps);
    assert.equal(r.refusal, reason);
    assert.equal(r.claimWritten, false);
    assert.equal(calls.releaseQuote.length, 0, 'a quotation that failed its re-check was released');
    assert.equal(calls.mail.length, 0);
  });
}

test('a quotation stopped by policy is refused before the re-check and before any claim', async () => {
  const { deps, calls } = harness({ row: quotationRow(), stop: { scope_type: 'capability', scope_key: 'email.send', reason: 'hold' } });
  const r = await run(deps);
  assert.equal(r.refusal, 'stopped_by_policy');
  assert.equal(calls.releaseQuote.length, 0);
});

test('a quotation whose terms moved is refused, nothing sent, the change reported', async () => {
  const changed = [{ field: 'unit_price', approved: 85, now: 90 }];
  const { deps } = harness({ row: quotationRow(),
    quote: { ok: false, released: false, reason: 'quotation_changed', changed } });
  const r = await run(deps);
  assert.equal(r.refusal, 'quotation_changed');
  assert.deepStrictEqual(r.changed, changed);
  assert.equal(r.sent, false);
});

test('a re-check that throws refuses rather than releasing an unchecked price', async () => {
  const { deps, calls } = harness({ row: quotationRow() });
  deps.inquiryAgent.currentQuoteCommercial = async () => { throw new Error('db down'); };
  const r = await run(deps);
  assert.equal(r.refusal, 'quotation_recheck_failed');
  assert.equal(calls.releaseQuote.length, 0);
});

test('a quotation the provider rejected is not sent and files an exception; unknown is unknown', async () => {
  const rej = harness({ row: quotationRow(),
    quote: { ok: false, released: true, delivered: false, phase: 'provider_rejected', error: 'bad' } });
  const r1 = await run(rej.deps);
  assert.equal(r1.refusal, 'send_failed_definitively'); assert.equal(r1.sent, false);
  assert.equal(rej.calls.exceptions.length, 1);
  const unk = harness({ row: quotationRow(),
    quote: { ok: false, released: true, delivered: false, phase: 'transport_unknown', error: 'timeout' } });
  const r2 = await run(unk.deps);
  assert.equal(r2.refusal, 'send_outcome_unknown'); assert.equal(r2.sent, null); assert.equal(r2.knownUnknown, true);
});

test('a policy stop refuses BEFORE the claim, so the approved reply is not spent', async () => {
  const { deps, calls } = harness({ stop: { scope_type: 'capability', scope_key: 'email.send', reason: 'hold' } });
  const r = await run(deps);
  assert.equal(r.refusal, 'stopped_by_policy');
  assert.equal(r.claimWritten, false);
  assert.equal(calls.release.length, 0); assert.equal(calls.mail.length, 0);
});

test('the stop is checked under the scopes the buyer-email transport uses, and the company', async () => {
  const { deps, calls } = harness({ stop: { scope_type: 'workflow', scope_key: 'legacy-inquiry-buyer-email', reason: 'x' } });
  await run(deps);
  assert.deepStrictEqual(calls.stops[0], { capability: 'email.send',
    workflow: 'legacy-inquiry-buyer-email', agent: 'inquiry-agent', company: 'co-A' });
});

test('an unreadable kill switch refuses rather than proceeding', async () => {
  const { deps, calls } = harness({ stopThrows: true });
  const r = await run(deps);
  assert.equal(r.refusal, 'killswitch_unreadable');
  assert.equal(calls.release.length, 0); assert.equal(calls.mail.length, 0);
});

test('a refused release (stale, digest mismatch, claimed by a concurrent caller) sends nothing', async () => {
  for (const reason of ['approval_stale', 'payload_digest_mismatch', 'already_released']) {
    const { deps, calls } = harness({ release: { released: false, reason } });
    const r = await run(deps);
    assert.equal(r.refusal, reason);
    assert.equal(calls.mail.length, 0, `${reason}: the mailer was called`);
  }
});

test('if attempt evidence cannot be written, nothing is sent and an exception is filed', async () => {
  const { deps, calls } = harness({ attemptThrows: true });
  const r = await run(deps);
  assert.equal(r.refusal, 'attempt_evidence_not_persisted');
  assert.equal(calls.mail.length, 0);
  assert.equal(calls.exceptions.length, 1);
});

test('a permitted send presents the approved bytes, the approval id, the digest and the buyer-email scopes', async () => {
  const { deps, calls } = harness();
  const r = await run(deps);
  assert.equal(r.ok, true); assert.equal(r.sent, true);
  assert.equal(r.providerMessageId, 'prov-9');
  assert.equal(calls.release.length, 1);
  assert.deepStrictEqual(calls.release[0].ctx, { companyId: 'co-A', objectiveId: 'ob-buyer', runId: RUN });
  assert.equal(calls.attempted.length, 1, 'attempt evidence must precede the send');
  assert.equal(calls.mail.length, 1);
  const m = calls.mail[0];
  assert.equal(m.approvalId, APPROVAL);
  assert.equal(m.expectedDigest, 'sha256:abc');
  assert.equal(m.to, 'buyer@lab.example');
  assert.equal(m.subject, 'Your enquiry');
  assert.equal(m.html, '<p>reply</p>');
  assert.equal(m.replyTo, 'sales@abiozen.com');
  assert.equal(m.workflow, 'legacy-inquiry-buyer-email');
  assert.equal(m.agent, 'inquiry-agent');
  assert.equal(m.capability, 'email.send');
  assert.equal(calls.succeeded.length, 1);
});

test('only provider acceptance writes the reply into the enquiry thread', async () => {
  const ok = harness();
  await run(ok.deps);
  assert.equal(ok.calls.recorded.length, 1);
  assert.equal(ok.calls.recorded[0].id, 'inq-1');
  const bad = harness({ mail: { ok: false, phase: 'provider_rejected', error: 'bad address' } });
  await run(bad.deps);
  assert.equal(bad.calls.recorded.length, 0, 'a rejected reply was recorded as sent');
});

test('a thread-write failure after acceptance is still reported as sent, never as a failure to retry', async () => {
  const { deps } = harness({ recordThrows: true });
  const r = await run(deps);
  assert.equal(r.sent, true);
  assert.match(r.threadNotRecorded, /thread write failed/);
});

test('a definite provider failure is reported as not sent, with no retry and an exception', async () => {
  const { deps, calls } = harness({ mail: { ok: false, phase: 'provider_rejected', error: 'bad address' } });
  const r = await run(deps);
  assert.equal(r.refusal, 'send_failed_definitively'); assert.equal(r.sent, false);
  assert.equal(calls.mail.length, 1); assert.equal(calls.exceptions.length, 1);
});

test('a stop raised between the pre-check and the transport is a definite non-send', async () => {
  const { deps } = harness({ mail: { ok: false, phase: 'stopped_by_policy', error: 'STOPPED' } });
  const r = await run(deps);
  assert.equal(r.refusal, 'send_failed_definitively'); assert.equal(r.sent, false);
});

test('an undetermined outcome is reported as unknown, never as sent or failed', async () => {
  const { deps, calls } = harness({ mail: { ok: false, phase: 'transport_unknown', error: 'socket hang up' } });
  const r = await run(deps);
  assert.equal(r.refusal, 'send_outcome_unknown'); assert.equal(r.sent, null); assert.equal(r.knownUnknown, true);
  assert.equal(calls.exceptions.length, 1);
});

test('the release route dispatches buyer_email to this executor and still transmits nothing itself', () => {
  const SRC = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', '..', 'api', 'approvals.routes.js'), 'utf8');
  assert.match(SRC, /row\.action_kind === EXEC\.BUYER_EMAIL_KIND/);
  assert.match(SRC, /EXEC\.executeApprovedBuyerEmail\(id, \{ releasedBy, requireExplicitRelease: true \}\)/);
});
