// node --test src/lib/office/campaign.test.js
//
// ── WHAT IS VERIFIED HERE, AND WHAT IS NOT ───────────────────────────────────
//
// VERIFIED: every refusal decision in evaluateSendEligibility, the suppression and unsubscribe
// write ordering, automatic termination on a breached threshold, the minimum sample that stops a
// campaign dying on n=1, the fail-closed behaviour of each read, and the static claims this module
// makes about itself (single accessor, company predicate on every statement, no transport).
//
// NOT VERIFIED WITHOUT POSTGRES, and said plainly rather than faked: the ARBITRATION inside
// recordSend. Its cap enforcement and its three unique constraints are SQL, and a JavaScript fake
// that reimplemented them would be testing the fake. What is checked offline is a static control
// on the statement — that the predicates and the suppression NOT EXISTS are present and that it is
// one statement — plus every JavaScript branch around it, driven by explicit fixture outcomes
// rather than by a reimplementation of the caps.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const C = require('./campaign');

const CO = 'co-fixture-abiozen';
const ctx = Object.freeze({ companyId: CO, objectiveId: 'obj-fixture', runId: 'run-fixture' });
const TARGET = 'contact@fixture-lab.test';
const CONTENT = { subject: 'Fixture subject', body: 'Fixture body' };
const DIGEST = C.digestOf(CONTENT);

const T0 = Date.parse('2026-12-09T12:00:00Z');

function baseCampaign(over = {}) {
  return {
    id: 'camp-fixture-1',
    company_id: CO,
    objective: 'Fixture objective — not a real campaign',
    objective_id: null,
    audience_definition: { fixture: true },
    sender_identity: 'sales@abiozen.com',
    sender_user_id: 'u-fixture',
    permitted_content: CONTENT,
    content_digest: DIGEST,
    followup_rules: {},
    max_total: 100,
    max_per_day: 10,
    max_touches_per_recipient: 2,
    min_hours_between_touches: 72,
    bounce_rate_threshold: 0.05,
    complaint_rate_threshold: 0.001,
    min_sends_before_rate_check: 25,
    ends_at: '2026-12-31T00:00:00Z',
    terms_digest: 'fixture',
    status: 'active',
    created_by: 'u-fixture',
    activated_by: 'u-fixture',
    activated_at: '2026-12-01T00:00:00Z',
    approval_id: 'ap-fixture',
    terminated_by: null,
    terminated_at: null,
    terminate_reason: null,
    ...over,
  };
}

/**
 * A stateful fake over the four tables. Unrecognised SQL THROWS rather than returning no rows, so a
 * statement added later cannot pass these controls as an empty result.
 *
 * `recordSendOutcome` drives recordSend explicitly ('row' | 'none' | 'unique' | 'error') — the fake
 * does NOT reimplement the caps, because then the test would be checking the fake.
 */
function world(init = {}) {
  const w = {
    campaigns: init.campaigns || [baseCampaign()],
    suppressions: init.suppressions ? [...init.suppressions] : [],
    sends: init.sends ? [...init.sends] : [],
    events: init.events ? [...init.events] : [],
    throwOn: init.throwOn || null,
    recordSendOutcome: init.recordSendOutcome || 'row',
    // ── THE CAMPAIGN AUTHORIZATION, WHICH ACTIVATION NOW VERIFIES ──────────
    //
    // activateCampaign reads office_approvals through scope.js — a kernel table this module does
    // not own — to establish that the approval authorises THIS campaign at THIS version. The
    // fixture answers that read rather than a scope stub being injected, so the runtime scoping
    // test below observes the statement and can assert it carried company_id = $1. `approvals` is
    // keyed by approval id; the default binds to the default campaign.
    // Several ids, all BOUND to the default campaign, so a test about activation mechanics is not
    // silently testing the binding instead. The binding has its own tests, which pass explicit
    // `approvals` overrides.
    approvals: init.approvals || Object.fromEntries(['ap', 'ap-1', 'ap-2', 'ap-3'].map((id) => [id, {
      status: 'approved', action_kind: 'authorize_campaign',
      action_payload: { company_id: CO, campaign_id: 'camp-fixture-1',
        terms_digest: baseCampaign().terms_digest, content_digest: baseCampaign().content_digest },
    }])),
  };
  w.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (w.throwOn && new RegExp(w.throwOn, 'i').test(s)) throw new Error('fixture: database unavailable');

    // recordSend's CTE is matched FIRST: it also contains `FROM office_campaigns WHERE company_id`,
    // so a later branch would otherwise claim it and the test would exercise the wrong statement.
    if (s.includes('WITH c AS (')) {
      if (w.recordSendOutcome === 'none') return { rows: [] };
      if (w.recordSendOutcome === 'unique') throw new Error('duplicate key value violates unique constraint');
      if (w.recordSendOutcome === 'error') throw new Error('fixture: connection reset');
      const row = { id: w.sends.length + 1, company_id: params[0], campaign_id: params[1],
        address: params[2], touch_no: 1, day_seq: 1, total_seq: w.sends.length + 1,
        at: params[5], claimed_by: params[6] };
      w.sends.push(row);
      return { rows: [{ id: row.id, touch_no: row.touch_no, day_seq: row.day_seq,
        total_seq: row.total_seq, at: row.at }] };
    }
    // The kernel read activateCampaign performs through scope.approvalReleaseState. Predicated on
    // company_id = $1 there, like every kernel read, and answered here from this company only so a
    // cross-company approval cannot bind by accident in a fixture either.
    // Matched on the BARE table name, with no SQL keyword before it. scripts/check-office-scope-
    // discipline.js scans for kernel-table SQL outside scope.js, and a fixture matcher that spells
    // the clause is indistinguishable from product code writing it — the gate flagged exactly that
    // here, and then flagged the comment that explained it, which is the control working twice.
    if (s.includes('office_approvals') && s.includes('action_kind')) {
      const a = params[0] === CO ? w.approvals[params[1]] : null;
      return { rows: a ? [a] : [] };
    }
    if (s.includes('INSERT INTO office_campaigns')) {
      const row = baseCampaign({ id: params[0], status: 'draft', activated_by: null,
        activated_at: null, approval_id: null, content_digest: params[8], terms_digest: params[18] });
      w.campaigns.push(row);
      return { rows: [{ id: row.id, status: 'draft', content_digest: params[8],
        terms_digest: params[18], created_at: new Date(T0).toISOString() }] };
    }
    if (s.includes("SET status = 'active'")) {
      const c = w.campaigns.find((x) => x.company_id === params[0] && x.id === params[1] && x.status === 'draft');
      if (!c) return { rows: [] };
      Object.assign(c, { status: 'active', activated_by: params[2], approval_id: params[3],
        activated_at: new Date(T0).toISOString() });
      return { rows: [{ id: c.id, status: c.status, activated_at: c.activated_at }] };
    }
    if (s.includes("SET status = 'terminated'")) {
      const c = w.campaigns.find((x) => x.company_id === params[0] && x.id === params[1]
        && ['draft', 'active', 'paused'].includes(x.status));
      if (!c) return { rows: [] };
      Object.assign(c, { status: 'terminated', terminated_by: params[2],
        terminated_at: new Date(T0).toISOString(), terminate_reason: params[3] });
      return { rows: [{ id: c.id, status: c.status, terminated_at: c.terminated_at,
        terminate_reason: c.terminate_reason }] };
    }
    if (s.includes('FROM office_campaigns WHERE company_id')) {
      return { rows: w.campaigns.filter((x) => x.company_id === params[0] && x.id === params[1]) };
    }
    if (s.includes('INSERT INTO office_campaign_events')) {
      const row = { id: w.events.length + 1, company_id: params[0], campaign_id: params[1],
        address: params[2], event_type: params[3], detail: params[4], recorded_by: params[5],
        at: new Date(T0).toISOString() };
      w.events.push(row);
      return { rows: [{ id: row.id, event_type: row.event_type, at: row.at }] };
    }
    if (s.includes('INSERT INTO office_campaign_suppressions')) {
      const row = { id: w.suppressions.length + 1, company_id: params[0], address: params[1],
        reason: params[2], note: params[3], origin_campaign_id: params[4], recorded_by: params[5],
        recorded_at: new Date(T0).toISOString() };
      w.suppressions.push(row);
      return { rows: [{ id: row.id, address: row.address, reason: row.reason, recorded_at: row.recorded_at }] };
    }
    if (s.includes('reason, recorded_at FROM office_campaign_suppressions')) {
      const hits = w.suppressions.filter((x) => x.company_id === params[0] && x.address === params[1]);
      return { rows: hits.slice(0, 1).map((h) => ({ reason: h.reason, recorded_at: h.recorded_at })) };
    }
    if (s.includes('AS sends,')) {
      const mine = (t) => t.filter((x) => x.company_id === params[0] && x.campaign_id === params[1]);
      return { rows: [{
        sends: mine(w.sends).length,
        bounces: mine(w.events).filter((e) => e.event_type === 'bounce').length,
        complaints: mine(w.events).filter((e) => e.event_type === 'complaint').length,
        unsubscribes: mine(w.events).filter((e) => e.event_type === 'unsubscribe').length,
      }] };
    }
    if (s.includes('AS touches,')) {
      const inCampaign = w.sends.filter((x) => x.company_id === params[0] && x.campaign_id === params[1]);
      const toAddr = w.sends.filter((x) => x.company_id === params[0] && x.address === params[2]);
      const day = String(params[3]).slice(0, 10);
      return { rows: [{
        touches: inCampaign.filter((x) => x.address === params[2]).length,
        last_touch_any_campaign: toAddr.length
          ? toAddr.map((x) => x.at).sort().slice(-1)[0] : null,
        sent_today: inCampaign.filter((x) => String(x.at).slice(0, 10) === day).length,
        sent_total: inCampaign.length,
      }] };
    }
    throw new Error(`fixture query has no case for: ${s.slice(0, 140)}`);
  };
  return w;
}

const D = (w) => ({ query: w.query, now: () => T0 });

const eligible = (w, over = {}) => C.evaluateSendEligibility(ctx,
  { campaignId: 'camp-fixture-1', address: TARGET, contentDigest: DIGEST, now: T0, ...over }, D(w));

// ── THE HAPPY PATH, so a refusal elsewhere means something ───────────────────

test('an active campaign, permitted content and an unsuppressed address is eligible', async () => {
  const e = await eligible(world());
  assert.equal(e.eligible, true, e.detail);
  assert.equal(e.nextTouchNo, 1);
  assert.equal(e.senderIdentity, 'sales@abiozen.com');
});

// ── SUPPRESSION IS CONSULTED AT SEND TIME, NOT AT LIST-BUILD TIME ────────────

test('an address suppressed AFTER the audience was built is still refused at send time', async () => {
  const w = world();
  const audience = await C.buildAudience(ctx, { campaignId: 'camp-fixture-1', addresses: [TARGET] }, D(w));
  assert.deepEqual(audience.addresses, [TARGET], 'the list was built while the address was contactable');
  assert.equal(audience.authorizes_sending, false, 'a built list must never report itself as authorization');

  // Tuesday: the person unsubscribes. Thursday: the batch runs.
  await C.unsubscribe(ctx, { address: TARGET, campaignId: 'camp-fixture-1' }, D(w));

  const e = await eligible(w);
  assert.equal(e.eligible, false, 'this is the whole point of the module — a list-time check passes here');
  assert.equal(e.reason, 'suppressed');
  assert.equal(e.suppression_reason, 'unsubscribed');
});

test('a built audience declares that it is not authorization', async () => {
  const a = await C.buildAudience(ctx, { campaignId: 'camp-fixture-1', addresses: [TARGET] }, D(world()));
  assert.equal(a.authorizes_sending, false);
  assert.match(a.note, /not an authorization/i);
});

test('buildAudience normalizes and deduplicates, and drops what is already suppressed', async () => {
  const w = world({ suppressions: [{ id: 1, company_id: CO, address: 'dead@fixture-lab.test',
    reason: 'bounced_hard', recorded_at: '2026-12-01T00:00:00Z' }] });
  const a = await C.buildAudience(ctx, { campaignId: 'camp-fixture-1',
    addresses: [TARGET, TARGET.toUpperCase(), 'dead@fixture-lab.test', 'not-an-address'] }, D(w));
  assert.deepEqual(a.addresses, [TARGET]);
  assert.deepEqual(a.dropped, [{ address: 'dead@fixture-lab.test', reason: 'bounced_hard' }]);
});

// ── UNSUBSCRIBE IS DURABLE AND HONOURED THEREAFTER ───────────────────────────

test('an unsubscribe is global to the company — a second campaign does not get a fresh start', async () => {
  const w = world({ campaigns: [baseCampaign(), baseCampaign({ id: 'camp-fixture-2' })] });
  await C.unsubscribe(ctx, { address: TARGET, campaignId: 'camp-fixture-1' }, D(w));
  const e = await eligible(w, { campaignId: 'camp-fixture-2' });
  assert.equal(e.eligible, false, 'a per-campaign unsubscribe that lapses looks like compliance and is not');
  assert.equal(e.reason, 'suppressed');
});

test('the unsubscribe records WHICH campaign it arrived through, as provenance not as scope', async () => {
  const w = world();
  await C.unsubscribe(ctx, { address: TARGET, campaignId: 'camp-fixture-1' }, D(w));
  assert.equal(w.suppressions[0].origin_campaign_id, 'camp-fixture-1');
  assert.equal(w.suppressions[0].reason, 'unsubscribed');
  assert.equal(w.events[0].event_type, 'unsubscribe');
});

test('the suppression is written BEFORE the audit event, so a crash between them fails safe', async () => {
  const w = world();
  const order = [];
  const inner = w.query;
  w.query = async (sql, p) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (s.includes('INSERT INTO office_campaign_suppressions')) order.push('suppression');
    if (s.includes('INSERT INTO office_campaign_events')) order.push('event');
    return inner(sql, p);
  };
  await C.unsubscribe(ctx, { address: TARGET }, D(w));
  assert.deepEqual(order, ['suppression', 'event'],
    'the other order leaves an audit line saying somebody unsubscribed and a system that will mail them');
});

test('an unsubscribe whose audit line fails still suppresses, and does NOT report success', async () => {
  const w = world();
  const inner = w.query;
  w.query = async (sql, p) => {
    if (String(sql).includes('INSERT INTO office_campaign_events')) throw new Error('fixture: audit unavailable');
    return inner(sql, p);
  };
  const r = await C.unsubscribe(ctx, { address: TARGET }, D(w));
  assert.equal(r.event_recorded, false);
  assert.match(r.event_error, /audit unavailable/);
  assert.equal(w.suppressions.length, 1, 'the suppression must survive a failed audit write');
});

// ── EVERY CHECK FAILS CLOSED ─────────────────────────────────────────────────

test('an unreadable suppression list REFUSES the send', async () => {
  const w = world({ throwOn: 'FROM office_campaign_suppressions' });
  const e = await eligible(w);
  assert.equal(e.eligible, false, 'an unreadable record of who asked not to be contacted is not permission');
  assert.equal(e.reason, 'suppression_unreadable');
});

test('an unreadable send history REFUSES — a cap that cannot be evaluated is not a cap', async () => {
  const w = world({ throwOn: 'AS touches' });
  const e = await eligible(w);
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'send_history_unreadable');
});

test('unreadable bounce and complaint counts REFUSE', async () => {
  const w = world({ throwOn: 'AS sends' });
  const e = await eligible(w);
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'campaign_stats_unreadable');
});

test('an unreadable campaign REFUSES', async () => {
  const w = world({ throwOn: 'FROM office_campaigns' });
  const e = await eligible(w);
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'campaign_unreadable');
});

test('suppressionState reports unreadable separately from not-suppressed', async () => {
  const bad = await C.suppressionState(ctx, TARGET, D(world({ throwOn: 'office_campaign_suppressions' })));
  assert.equal(bad.readable, false);
  assert.equal(bad.suppressed, true, 'fail closed');
  const good = await C.suppressionState(ctx, TARGET, D(world()));
  assert.equal(good.readable, true);
  assert.equal(good.suppressed, false);
});

test('an address we cannot parse is treated as suppressed, not as clear', async () => {
  const st = await C.suppressionState(ctx, 'not-an-address', D(world()));
  assert.equal(st.suppressed, true);
  assert.equal(st.reason, 'address_unparseable');
});

// ── ACCESS TO A LIST IS NOT AUTHORIZATION ────────────────────────────────────

test('a DRAFT campaign authorises nothing', async () => {
  const e = await eligible(world({ campaigns: [baseCampaign({ status: 'draft' })] }));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'campaign_draft');
});

test('a PAUSED campaign authorises nothing', async () => {
  const e = await eligible(world({ campaigns: [baseCampaign({ status: 'paused' })] }));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'campaign_paused');
});

test('a TERMINATED campaign authorises nothing, and says why it stopped', async () => {
  const e = await eligible(world({ campaigns: [baseCampaign({ status: 'terminated',
    terminate_reason: 'automatic termination: bounce rate 20.00% over 5.00%' })] }));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'campaign_terminated');
  assert.match(e.detail, /bounce rate/);
});

test('a campaign past its end date authorises nothing', async () => {
  const e = await eligible(world({ campaigns: [baseCampaign({ ends_at: '2026-12-01T00:00:00Z' })] }));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'campaign_expired');
});

test('a campaign with an unreadable end date authorises nothing', async () => {
  const e = await eligible(world({ campaigns: [baseCampaign({ ends_at: 'whenever' })] }));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'campaign_end_unreadable');
});

test('a send naming no campaign is refused', async () => {
  const e = await C.evaluateSendEligibility(ctx, { address: TARGET, contentDigest: DIGEST }, D(world()));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'no_campaign');
});

test('a campaign that does not exist for this company is refused', async () => {
  const e = await eligible(world(), { campaignId: 'camp-other-company' });
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'no_such_campaign');
});

test('activation requires an approval id and a named human', async () => {
  const w = world({ campaigns: [baseCampaign({ status: 'draft' })] });
  await assert.rejects(() => C.activateCampaign(ctx, { campaignId: 'camp-fixture-1', activatedBy: 'u1' }, D(w)),
    /approvalId/, 'access to a contact list is not authorization to send');
  await assert.rejects(() => C.activateCampaign(ctx, { campaignId: 'camp-fixture-1', approvalId: 'ap-1' }, D(w)),
    /activator/);
  const ok = await C.activateCampaign(ctx, { campaignId: 'camp-fixture-1', activatedBy: 'u1', approvalId: 'ap-1' }, D(w));
  assert.equal(ok.status, 'active');
  assert.equal(w.events.at(-1).event_type, 'activation');
});

test('a second activation of the same campaign matches nothing', async () => {
  const w = world({ campaigns: [baseCampaign({ status: 'draft' })] });
  await C.activateCampaign(ctx, { campaignId: 'camp-fixture-1', activatedBy: 'u1', approvalId: 'ap-1' }, D(w));
  const again = await C.activateCampaign(ctx, { campaignId: 'camp-fixture-1', activatedBy: 'u2', approvalId: 'ap-2' }, D(w));
  assert.equal(again, null);
});

// ── PERMITTED CONTENT ────────────────────────────────────────────────────────

test('a send with no content digest is refused — permitted content would otherwise be decorative', async () => {
  const e = await eligible(world(), { contentDigest: null });
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'content_digest_required');
});

test('a send carrying content the campaign did not authorise is refused', async () => {
  const e = await eligible(world(), { contentDigest: C.digestOf({ subject: 'Something else' }) });
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'content_not_permitted');
});

test('the content digest is stable under key order', () => {
  assert.equal(C.digestOf({ a: 1, b: 2 }), C.digestOf({ b: 2, a: 1 }),
    'an unstable digest means a campaign drifting out of its own authorization without an edit');
});

// ── FREQUENCY CAPS ───────────────────────────────────────────────────────────

test('a recipient at the touch cap is refused', async () => {
  const sends = [
    { company_id: CO, campaign_id: 'camp-fixture-1', address: TARGET, at: '2026-09-01T00:00:00Z' },
    { company_id: CO, campaign_id: 'camp-fixture-1', address: TARGET, at: '2026-09-10T00:00:00Z' },
  ];
  const e = await eligible(world({ sends }));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'recipient_touch_cap');
});

test('the minimum interval is counted ACROSS campaigns, not per campaign', async () => {
  // Contacted yesterday by a DIFFERENT campaign. A per-campaign interval would let five campaigns
  // each mail this person once a day and call it a frequency cap.
  const sends = [{ company_id: CO, campaign_id: 'camp-other', address: TARGET,
    at: '2026-12-08T12:00:00Z' }];
  const e = await eligible(world({ sends }));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'too_soon_since_last_touch');
  assert.match(e.detail, /EVERY campaign/);
});

test('a touch older than the interval is allowed through', async () => {
  const sends = [{ company_id: CO, campaign_id: 'camp-other', address: TARGET,
    at: '2026-11-01T12:00:00Z' }];
  const e = await eligible(world({ sends }));
  assert.equal(e.eligible, true, e.detail);
});

test('the daily volume cap is enforced', async () => {
  const sends = Array.from({ length: 10 }, (_, i) => ({ company_id: CO, campaign_id: 'camp-fixture-1',
    address: `other${i}@fixture-lab.test`, at: '2026-12-09T08:00:00Z' }));
  const e = await eligible(world({ sends }));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'daily_volume_cap');
});

test('the total volume cap is enforced', async () => {
  const sends = Array.from({ length: 100 }, (_, i) => ({ company_id: CO, campaign_id: 'camp-fixture-1',
    address: `other${i}@fixture-lab.test`, at: '2026-10-01T08:00:00Z' }));
  const e = await eligible(world({ sends, campaigns: [baseCampaign({ min_hours_between_touches: 0 })] }));
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'total_volume_cap');
});

// ── AUTOMATIC TERMINATION ON A BREACHED THRESHOLD ────────────────────────────

function sendsAndBounces(nSends, nBounces) {
  return {
    sends: Array.from({ length: nSends }, (_, i) => ({ company_id: CO, campaign_id: 'camp-fixture-1',
      address: `s${i}@fixture-lab.test`, at: '2026-12-01T00:00:00Z' })),
    events: Array.from({ length: nBounces }, (_, i) => ({ company_id: CO, campaign_id: 'camp-fixture-1',
      address: `s${i}@fixture-lab.test`, event_type: 'bounce', at: '2026-12-02T00:00:00Z' })),
  };
}

test('a breached bounce rate TERMINATES the campaign automatically, and records the termination', async () => {
  const w = world(sendsAndBounces(39, 5)); // 5/40 = 12.5% once this bounce lands, over 5%
  const r = await C.recordBounce(ctx, { address: 'dead@fixture-lab.test',
    campaignId: 'camp-fixture-1', hard: true }, D(w));
  assert.equal(r.enforcement.terminated, true, r.enforcement.reason);
  const c = await C.getCampaign(ctx, 'camp-fixture-1', D(w));
  assert.equal(c.status, 'terminated');
  assert.match(c.terminate_reason, /automatic termination: bounce rate/);
  assert.equal(c.terminated_by, 'bounce-scan');
  assert.ok(w.events.some((e) => e.event_type === 'termination'),
    'a termination nobody can find afterwards is not a recorded termination');
});

test('a breached complaint rate terminates the campaign too', async () => {
  const w = world({ sends: Array.from({ length: 999 }, (_, i) => ({ company_id: CO,
    campaign_id: 'camp-fixture-1', address: `s${i}@fixture-lab.test`, at: '2026-12-01T00:00:00Z' })) });
  const r = await C.recordComplaint(ctx, { address: 'angry@fixture-lab.test',
    campaignId: 'camp-fixture-1' }, D(w));
  assert.equal(r.enforcement.terminated, true, r.enforcement.reason);
  assert.match((await C.getCampaign(ctx, 'camp-fixture-1', D(w))).terminate_reason, /complaint rate/);
});

test('a campaign is NOT terminated below its minimum sample — n=1 is not a verdict', async () => {
  const w = world(sendsAndBounces(0, 0));
  const r = await C.recordBounce(ctx, { address: 'dead@fixture-lab.test',
    campaignId: 'camp-fixture-1', hard: true }, D(w));
  assert.equal(r.enforcement.terminated, false);
  assert.equal(r.enforcement.reason, 'below_minimum_sample');
  assert.equal((await C.getCampaign(ctx, 'camp-fixture-1', D(w))).status, 'active');
});

test('a send is refused while a threshold is breached, even if nothing has terminated it yet', async () => {
  // The defence-in-depth half: enforceRateThresholds writes at the event, this refuses at the send.
  const w = world(sendsAndBounces(40, 5));
  const e = await eligible(w);
  assert.equal(e.eligible, false);
  assert.equal(e.reason, 'bounce_rate_breached');
});

test('a hard bounce suppresses the address; a soft one does not', async () => {
  const w = world();
  await C.recordBounce(ctx, { address: 'hard@fixture-lab.test', hard: true }, D(w));
  await C.recordBounce(ctx, { address: 'soft@fixture-lab.test', hard: false }, D(w));
  assert.deepEqual(w.suppressions.map((s) => s.address), ['hard@fixture-lab.test']);
  assert.equal(w.events.filter((e) => e.event_type === 'bounce').length, 2, 'both are still recorded');
});

test('termination requires a durable reason and an actor', async () => {
  const w = world();
  await assert.rejects(() => C.terminateCampaign(ctx, { campaignId: 'camp-fixture-1', reason: 'x'.repeat(20) }, D(w)), /actor/);
  await assert.rejects(() => C.terminateCampaign(ctx, { campaignId: 'camp-fixture-1', terminatedBy: 'u1', reason: 'bad' }, D(w)), /durable reason/);
});

test('a second termination does not overwrite the first reason', async () => {
  const w = world();
  await C.terminateCampaign(ctx, { campaignId: 'camp-fixture-1', terminatedBy: 'u1',
    reason: 'the first and real reason' }, D(w));
  const again = await C.terminateCampaign(ctx, { campaignId: 'camp-fixture-1', terminatedBy: 'u2',
    reason: 'a later and different reason' }, D(w));
  assert.equal(again, null);
  assert.equal((await C.getCampaign(ctx, 'camp-fixture-1', D(w))).terminate_reason, 'the first and real reason');
});

// ── THE CAMPAIGN OBJECT ITSELF ───────────────────────────────────────────────

test('a campaign cannot be created without a purpose, sender, content, limits or an end date', async () => {
  const w = world();
  const full = { id: 'c1', objective: 'o', audienceDefinition: {}, senderIdentity: 'a@b.test',
    senderUserId: 'u', permittedContent: {}, maxTotal: 1, maxPerDay: 1, maxTouchesPerRecipient: 1,
    endsAt: '2026-12-31T00:00:00Z', createdBy: 'u' };
  for (const k of Object.keys(full)) {
    const spec = { ...full }; delete spec[k];
    await assert.rejects(() => C.createCampaign(ctx, spec, D(w)), new RegExp(k),
      `a campaign missing ${k} must not be creatable`);
  }
  const made = await C.createCampaign(ctx, full, D(w));
  assert.equal(made.status, 'draft', 'creating a campaign is never itself the authorization to run it');
});

test('a malformed sender address is refused at creation', async () => {
  await assert.rejects(() => C.createCampaign(ctx, { id: 'c1', objective: 'o', audienceDefinition: {},
    senderIdentity: 'not-an-address', senderUserId: 'u', permittedContent: {}, maxTotal: 1,
    maxPerDay: 1, maxTouchesPerRecipient: 1, endsAt: '2026-12-31T00:00:00Z', createdBy: 'u' },
  D(world())), /well-formed sender/);
});

test('a suppression reason outside the closed set is refused, and manual needs a note', async () => {
  const w = world();
  await assert.rejects(() => C.suppress(ctx, { address: TARGET, reason: 'because', recordedBy: 'u' }, D(w)),
    /unknown suppression reason/);
  await assert.rejects(() => C.suppress(ctx, { address: TARGET, reason: 'manual', recordedBy: 'u' }, D(w)),
    /requires a note/);
  const ok = await C.suppress(ctx, { address: TARGET, reason: 'manual', note: 'asked us by phone', recordedBy: 'u' }, D(w));
  assert.equal(ok.reason, 'manual');
});

// ── COMPANY SCOPING, STRUCTURALLY ────────────────────────────────────────────

test('every public function derives the company from a resolved context and takes no company argument', () => {
  const exported = ['createCampaign', 'activateCampaign', 'getCampaign', 'terminateCampaign',
    'suppress', 'unsubscribe', 'suppressionState', 'recordBounce', 'recordComplaint',
    'campaignStats', 'enforceRateThresholds', 'recordEvent', 'buildAudience',
    'evaluateSendEligibility', 'recordSend'];
  for (const name of exported) {
    const src = String(C[name]);
    const params = src.slice(src.indexOf('(') + 1, src.indexOf(')'));
    assert.match(params, /^\s*ctx\b/, `${name} must take a resolved context first`);
    assert.ok(!/\bcompany/i.test(params), `${name} accepts a company argument: '${params.trim()}'`);
    assert.ok(/assertContext\(ctx\)/.test(src), `${name} does not assert its context is a resolved one`);
  }
});

test('an unfrozen or absent context THROWS rather than returning a tidy refusal', async () => {
  await assert.rejects(() => C.evaluateSendEligibility({ companyId: CO },
    { campaignId: 'camp-fixture-1', address: TARGET, contentDigest: DIGEST }, D(world())), /frozen/);
  await assert.rejects(() => C.suppressionState(null, TARGET, D(world())), /company context/);
});

test('EVERY statement names company_id, and every one that touches an existing row predicates on it', () => {
  const src = fs.readFileSync(path.join(__dirname, 'campaign.js'), 'utf8');
  // Statements the module issues at runtime, as opposed to the DDL block.
  const body = src.slice(src.indexOf('async function migrateCampaigns'));
  // ── COMMENTS ARE STRIPPED BEFORE THE SCAN, AND WHY IT MATTERS ───────────
  //
  // This matched backtick-delimited regions across the whole module body, comments included. A
  // backtick in a comment — `approval`, or a quoted SQL fragment in an explanation — pairs with
  // the next one and shifts EVERY subsequent pairing, so the scan then reports prose as a
  // statement and, worse, can stop seeing a real statement as one. It failed loudly here when a
  // comment was added above activateCampaign, which is the lucky version of the failure; the
  // unlucky version is a genuine unscoped SELECT that this test no longer recognises.
  //
  // Identical to the defect found the same day in scripts/check-budget-pool-concurrency.js, whose
  // first run reported eight "statements", six of them the comments explaining the fix.
  const code = body
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');
  const statements = code.match(/`[^`]*\b(SELECT|INSERT|UPDATE|DELETE|WITH)\b[^`]*`/g) || [];
  assert.ok(statements.length >= 8, `expected the module's statements to be found, got ${statements.length}`);
  for (const s of statements) {
    assert.match(s, /company_id/, `a statement that never names company_id cannot be scoped:\n${s.slice(0, 160)}`);
    // An INSERT writes the company it is given and is constrained by the FK to companies(id); it
    // has no existing row to over-reach. Anything that READS or CHANGES one must carry the
    // predicate, because that is where a forgotten company_id returns another tenant's rows.
    const insertOnly = /^\s*`\s*INSERT\s+INTO/i.test(s);
    if (!insertOnly) {
      assert.match(s, /company_id = \$1/,
        `a read or update without company_id = $1 is a predicate somebody can forget:\n${s.slice(0, 160)}`);
    }
  }
});

test("at runtime, every statement any function issues carries THIS context's company", async () => {
  // The static control above reads the source. This one watches the real calls: if any statement
  // reached the database without the context's company among its parameters, the scoping would be
  // decorative however the SQL reads.
  const w = world({ campaigns: [baseCampaign({ status: 'draft' })] });
  const seen = [];
  const inner = w.query;
  w.query = async (sql, params = []) => { seen.push({ sql: String(sql).replace(/\s+/g, ' '), params }); return inner(sql, params); };
  const d = { query: w.query, now: () => T0 };

  await C.activateCampaign(ctx, { campaignId: 'camp-fixture-1', activatedBy: 'u', approvalId: 'ap' }, d);
  await C.buildAudience(ctx, { campaignId: 'camp-fixture-1', addresses: [TARGET] }, d);
  await C.evaluateSendEligibility(ctx, { campaignId: 'camp-fixture-1', address: TARGET, contentDigest: DIGEST, now: T0 }, d);
  await C.recordSend(ctx, { campaignId: 'camp-fixture-1', address: TARGET, claimedBy: 'u', contentDigest: DIGEST }, d);
  await C.recordBounce(ctx, { address: 'x@fixture-lab.test', campaignId: 'camp-fixture-1' }, d);
  await C.unsubscribe(ctx, { address: 'y@fixture-lab.test', campaignId: 'camp-fixture-1' }, d);
  await C.campaignStats(ctx, 'camp-fixture-1', d);
  await C.getCampaign(ctx, 'camp-fixture-1', d);

  assert.ok(seen.length >= 12, `expected a real spread of statements, saw ${seen.length}`);
  for (const call of seen) {
    assert.ok(call.params.includes(CO),
      `a statement reached the database without this context's company among its parameters:\n${call.sql.slice(0, 160)}`);
  }
});

test('this module is the SINGLE accessor of its own four tables', () => {
  const root = path.join(__dirname, '..', '..', '..');
  const mine = new Set([
    path.join('src', 'lib', 'office', 'campaign.js'),
    path.join('src', 'lib', 'office', 'campaign.test.js'),
    path.join('src', 'lib', 'office', 'commercial-lifecycle.js'),
    path.join('src', 'lib', 'office', 'commercial-lifecycle.test.js'),
  ]);
  const tables = ['office_campaigns', 'office_campaign_suppressions', 'office_campaign_sends',
    'office_campaign_events'];
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.(js|html)$/.test(e.name)) continue;
      const rel = path.relative(root, p);
      if (mine.has(rel)) continue;
      const text = fs.readFileSync(p, 'utf8');
      for (const t of tables) {
        if (new RegExp(`\\b(FROM|JOIN|INTO|UPDATE|TABLE)\\s+${t}\\b`, 'i').test(text)) offenders.push(`${rel} → ${t}`);
      }
    }
  };
  for (const d of ['src', 'scripts', 'public']) walk(path.join(root, d));
  assert.deepEqual(offenders, [],
    'a campaign table reached outside this module is a company predicate somebody can forget');
});

// ── IT DECIDES. IT NEVER TRANSMITS. ──────────────────────────────────────────

test('the module imports no transport and creates no second approval system', () => {
  const src = fs.readFileSync(path.join(__dirname, 'campaign.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1')).join('\n');
  for (const mod of ['mailer', 'resend', 'nodemailer', 'googleapis', 'whatsapp', 'email-gate', 'notify']) {
    assert.ok(!new RegExp(`require\\(['"\`][^'"\`]*${mod}`).test(code),
      `campaign eligibility must not be able to transmit; it requires ${mod}`);
  }
  assert.ok(!/office_approvals/.test(code), 'there is one approval system and this is not it');
});

test('the module reaches no kernel table', () => {
  const { KERNEL_TABLES } = require('./schema');
  const src = fs.readFileSync(path.join(__dirname, 'campaign.js'), 'utf8');
  for (const t of KERNEL_TABLES) {
    assert.ok(!new RegExp(`\\b(FROM|JOIN|INTO|UPDATE|TABLE|REFERENCES)\\s+${t}\\b`, 'i').test(src),
      `${t} is a kernel table; src/lib/office/schema.js owns every reference to it`);
  }
});

// ── recordSend: WHAT CAN BE CHECKED WITHOUT POSTGRES ─────────────────────────

test('recordSend is ONE statement whose WHERE carries every cap and the suppression check', () => {
  const src = fs.readFileSync(path.join(__dirname, 'campaign.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function recordSend'));
  const sql = fn.slice(fn.indexOf('`') + 1, fn.indexOf('`', fn.indexOf('`') + 1));
  assert.equal((sql.match(/\bINSERT\s+INTO\b/gi) || []).length, 1, 'one insert, not a sequence');
  assert.ok(!/;/.test(sql), 'a second statement reopens the window this design exists to close');
  for (const pred of [
    'n.touch_no  <= c.max_touches_per_recipient',
    'n.day_seq   <= c.max_per_day',
    'n.total_seq <= c.max_total',
    'office_campaign_suppressions',
    "status = 'active'",
    'ends_at >',
    'c.content_digest',
  ]) {
    assert.ok(sql.includes(pred), `recordSend's statement no longer carries: ${pred}`);
  }
});

test('the three arbitration constraints exist in the DDL', () => {
  const ddl = C.DDL.join('\n');
  for (const c of ['office_campaign_sends_touch_unique', 'office_campaign_sends_day_unique',
    'office_campaign_sends_total_unique']) {
    assert.ok(ddl.includes(c), `${c} is what makes the cap a cap rather than a suggestion`);
  }
  assert.match(ddl, /office_campaign_append_only/, 'an editable suppression list is not a suppression list');
  for (const t of ['office_campaign_suppressions', 'office_campaign_sends', 'office_campaign_events']) {
    assert.ok(new RegExp(`CREATE TRIGGER trg_${t}_append`).test(ddl), `${t} has no append-only trigger`);
  }
});

test('an ACTIVE campaign with no approval id is unreachable in the database, not just in code', () => {
  const ddl = C.DDL.join('\n');
  assert.match(ddl, /CONSTRAINT office_campaigns_activation_evidence CHECK/,
    'the named constraint is what makes this unreachable from a psql session');
  assert.match(ddl, /status NOT IN \('active','paused'\)\s*\n?\s*OR \(activated_by IS NOT NULL AND activated_at IS NOT NULL AND approval_id IS NOT NULL\)/);
  assert.match(ddl, /CONSTRAINT office_campaigns_terminated_evidence CHECK/);
  assert.match(ddl, /CONSTRAINT office_campaigns_limits_sane CHECK/);
});

// ── THE PROPERTIES THAT LIVE IN SQL ──────────────────────────────────────────
//
// WHY THESE ARE STATIC CONTROLS AND NOT BEHAVIOURAL ONES, SAID PLAINLY.
//
// Mutation testing found six properties that no behavioural test here could catch, and the reason
// was the same every time: the predicate is in the SQL, and the in-memory fake does not execute
// SQL — it matches a statement and answers from arrays, so a WHERE clause removed from the
// statement changes nothing the fake does. A fake made faithful enough to catch it would be a
// reimplementation of Postgres, and then the test would be checking the reimplementation.
//
// So the predicate TEXT is asserted instead. That is weaker than executing it and is not presented
// otherwise: it proves the clause is present, not that the database honours it. The clauses
// themselves are ordinary SQL whose behaviour is not in doubt; what is in doubt is whether a later
// edit silently drops one, and that is exactly what these catch.

function statementIn(fnName) {
  const src = fs.readFileSync(path.join(__dirname, 'campaign.js'), 'utf8');
  const fn = src.slice(src.indexOf(`async function ${fnName}`));
  const body = fn.slice(0, fn.indexOf('\n}\n') + 1);
  // The FIRST template literal in these functions is usually an error message, not the statement.
  // Picking it was the first version of this helper and it made four of these controls assert
  // against prose — which is the "a test that cannot fail proves nothing" trap arriving from the
  // other direction: a test that always fails is just as uninformative once somebody relaxes it.
  const sql = (body.match(/`[^`]*`/g) || [])
    .map((s) => s.slice(1, -1))
    .filter((s) => /\b(SELECT|INSERT\s+INTO|UPDATE|WITH)\b/.test(s));
  assert.ok(sql.length >= 1, `no SQL statement found in ${fnName}`);
  return sql.map((s) => s.replace(/\s+/g, ' ')).join(' ;; ');
}

test('the suppression lookup is NOT filtered by campaign — an unsubscribe must not lapse', () => {
  const sql = statementIn('suppressionState');
  assert.match(sql, /FROM office_campaign_suppressions WHERE company_id = \$1 AND address = \$2/);
  // `campaign_id`, not `campaign` — the table is called office_campaign_suppressions, so the
  // looser pattern matched its own name and this control failed on a correct statement.
  assert.ok(!/campaign_id/i.test(sql),
    'a campaign filter here would honour an unsubscribe once and then let it lapse, which is worse '
    + 'than no unsubscribe because it looks like compliance');
});

test('the minimum-interval subquery is NOT scoped to one campaign', () => {
  const sql = statementIn('evaluateSendEligibility');
  const sub = sql.slice(sql.indexOf('MAX(s.at)'), sql.indexOf('AS last_touch_any_campaign'));
  assert.match(sub, /s\.company_id = \$1 AND s\.address = \$3/);
  assert.ok(!/campaign_id/.test(sub),
    'a per-campaign interval lets five campaigns each mail the same person once a day and call it '
    + 'a frequency cap');
});

test('the touch, daily and total counters ARE scoped to the campaign', () => {
  const sql = statementIn('evaluateSendEligibility');
  for (const marker of ['AS touches', 'AS sent_today', 'AS sent_total']) {
    const before = sql.slice(0, sql.indexOf(marker));
    const sub = before.slice(before.lastIndexOf('(SELECT'));
    assert.match(sub, /s\.campaign_id = \$2/, `${marker} must count this campaign only`);
  }
});

test('activation and termination are ARBITRATED by the status predicate, not by a prior read', () => {
  assert.match(statementIn('activateCampaign'),
    /UPDATE office_campaigns SET status = 'active'.*WHERE company_id = \$1 AND id = \$2 AND status = 'draft'/,
    "without `AND status = 'draft'` a second activation re-stamps the campaign with a later actor");
  assert.match(statementIn('terminateCampaign'),
    /WHERE company_id = \$1 AND id = \$2 AND status IN \('draft','active','paused'\)/,
    'without the status predicate a second termination overwrites the first reason, which is the '
    + 'one that explains what happened');
});

test('a campaign is INSERTED as a draft — creation is never the authorization to run it', () => {
  const sql = statementIn('createCampaign');
  assert.match(sql, /status, created_by\) VALUES .*,'draft',/,
    'the status literal in the insert is what makes activation a separate, approved act');
  assert.ok(!/'active'/.test(sql), 'an insert that can create an active campaign skips activation entirely');
});

test('the arbitrated insert carries the suppression check against the right table', () => {
  const sql = statementIn('recordSend');
  assert.match(sql, /NOT EXISTS \( SELECT 1 FROM office_campaign_suppressions sup WHERE sup\.company_id = \$1 AND sup\.address = \$3\)/,
    'the slot claim re-checks suppression itself, so a stale eligibility verdict cannot spend a '
    + 'slot on somebody who has since unsubscribed');
});

test('recordSend refuses without a claiming actor, a campaign or a usable address', async () => {
  const w = world();
  assert.equal((await C.recordSend(ctx, { address: TARGET, claimedBy: 'u' }, D(w))).reason, 'no_campaign');
  assert.equal((await C.recordSend(ctx, { campaignId: 'camp-fixture-1', address: TARGET }, D(w))).reason, 'no_claiming_actor');
  assert.equal((await C.recordSend(ctx, { campaignId: 'camp-fixture-1', address: 'nope', claimedBy: 'u' }, D(w))).reason, 'address_unparseable');
});

test('a refused slot is reported as refused and never as a send', async () => {
  const w = world({ recordSendOutcome: 'none' });
  const r = await C.recordSend(ctx, { campaignId: 'camp-fixture-1', address: TARGET,
    claimedBy: 'u', contentDigest: DIGEST }, D(w));
  assert.equal(r.recorded, false);
  assert.equal(r.reason, 'slot_refused');
  assert.match(r.detail, /evaluateSendEligibility names which/);
});

test('losing the arbitration race is reported as the cap holding, not as an error', async () => {
  const w = world({ recordSendOutcome: 'unique' });
  const r = await C.recordSend(ctx, { campaignId: 'camp-fixture-1', address: TARGET,
    claimedBy: 'u', contentDigest: DIGEST }, D(w));
  assert.equal(r.recorded, false);
  assert.equal(r.reason, 'slot_taken_concurrently');
});

test('an unrecordable slot is a refusal, never an unrecorded send', async () => {
  const w = world({ recordSendOutcome: 'error' });
  const r = await C.recordSend(ctx, { campaignId: 'camp-fixture-1', address: TARGET,
    claimedBy: 'u', contentDigest: DIGEST }, D(w));
  assert.equal(r.recorded, false);
  assert.equal(r.reason, 'slot_unrecordable');
});

test('a claimed slot is returned with its sequence numbers', async () => {
  const w = world();
  const r = await C.recordSend(ctx, { campaignId: 'camp-fixture-1', address: TARGET,
    claimedBy: 'u', contentDigest: DIGEST }, D(w));
  assert.equal(r.recorded, true);
  assert.equal(typeof r.total_seq, 'number');
});

// ── resolveSoleActiveCampaign — the authorization an unattended run acts under ─
//
// The demand pipeline calls this to answer "under whose authority am I preparing this send". It
// must never answer by picking: zero active campaigns means nobody authorized any sending, and two
// means a machine would be choosing between the founder's own authorizations — different sender
// identity, different permitted content, different caps.

const soleDeps = (rows) => ({ query: async () => ({ rows }) });

test('the sole active campaign is returned, with no refusal', async () => {
  const r = await C.resolveSoleActiveCampaign(ctx, soleDeps([
    { id: 'c-1', status: 'active', objective_id: 'obj-1' },
    { id: 'c-0', status: 'terminated', objective_id: 'obj-1' },
  ]));
  assert.equal(r.refusal, null);
  assert.equal(r.campaign.id, 'c-1');
});

test('no campaigns at all refuses, and says none has been created', async () => {
  const r = await C.resolveSoleActiveCampaign(ctx, soleDeps([]));
  assert.equal(r.campaign, null);
  assert.equal(r.refusal, 'no_active_campaign');
  assert.match(r.detail, /No campaign has been created/);
});

test('campaigns that exist but none active refuses, naming each status', async () => {
  // The difference matters to whoever reads the log: "you never made one" and "you made one and
  // never activated it" are different next actions.
  const r = await C.resolveSoleActiveCampaign(ctx, soleDeps([
    { id: 'c-1', status: 'draft', objective_id: 'obj-1' },
    { id: 'c-2', status: 'terminated', objective_id: 'obj-1' },
  ]));
  assert.equal(r.refusal, 'no_active_campaign');
  assert.match(r.detail, /c-1=draft/);
  assert.match(r.detail, /c-2=terminated/);
  assert.ok(!/No campaign has been created/.test(r.detail));
});

test('two active campaigns refuse rather than picking one', async () => {
  const r = await C.resolveSoleActiveCampaign(ctx, soleDeps([
    { id: 'c-1', status: 'active', objective_id: 'obj-1' },
    { id: 'c-2', status: 'active', objective_id: 'obj-2' },
  ]));
  assert.equal(r.campaign, null);
  assert.equal(r.refusal, 'ambiguous_active_campaigns');
  assert.deepEqual(r.candidates.sort(), ['c-1', 'c-2']);
  assert.match(r.detail, /founder/);
});

test('it never answers by taking the newest active campaign', async () => {
  // listCampaigns orders created_at DESC, so a `rows.find(active)` would silently return the most
  // recent — a default masquerading as a decision.
  const r = await C.resolveSoleActiveCampaign(ctx, soleDeps([
    { id: 'newest', status: 'active', objective_id: 'obj-1' },
    { id: 'older', status: 'active', objective_id: 'obj-1' },
  ]));
  assert.equal(r.campaign, null, 'picking the newest is not resolving');
});

test('it requires a frozen company context', async () => {
  await assert.rejects(() => C.resolveSoleActiveCampaign({}, soleDeps([])));
});

// ══ §3 — THE AUTHORIZATION THAT ACTIVATES A CAMPAIGN IS BOUND TO IT ════════
//
// Founder directive 2026-12-12 §3: "An unrelated approval must never authorize campaign
// activation. Material campaign changes must invalidate the previous authorization or require a
// newly approved version."
//
// Before this, activateCampaign wrote whatever approvalId string it was handed. The route in front
// of it checked that the approval existed, was in this company and was 'approved' — and nothing
// checked WHAT it approved, so an approved supplier letter activated a prospect campaign. Every
// test below asserts the campaign is STILL A DRAFT afterwards: a refusal that happens to be
// reported while the row went active would be the same defect wearing a passing test.

const BOUND = (over = {}) => ({
  status: 'approved',
  action_kind: 'authorize_campaign',
  action_payload: {
    company_id: CO,
    campaign_id: 'camp-fixture-1',
    terms_digest: baseCampaign().terms_digest,
    content_digest: baseCampaign().content_digest,
    ...(over.payload || {}),
  },
  ...over,
});

async function refusedActivation(approvals, approvalId = 'ap-x') {
  const w = world({ campaigns: [baseCampaign({ status: 'draft' })], approvals });
  let err = null;
  try {
    await C.activateCampaign(ctx, { campaignId: 'camp-fixture-1', activatedBy: 'u1', approvalId }, D(w));
  } catch (e) { err = e; }
  const row = w.campaigns.find((c) => c.id === 'camp-fixture-1');
  return { err, status: row.status, approvalOnRow: row.approval_id, events: w.events };
}

test('a bound authorization activates the campaign', async () => {
  const r = await refusedActivation({ 'ap-x': BOUND() });
  assert.equal(r.err, null);
  assert.equal(r.status, 'active');
  assert.equal(r.approvalOnRow, 'ap-x');
});

test('an approval of another kind does not authorize activation', async () => {
  const r = await refusedActivation({ 'ap-x': BOUND({ action_kind: 'send_rfq_email' }) });
  assert.equal(r.err.code, 'unrelated_approval');
  assert.match(r.err.message, /supplier letter is not permission/);
  assert.equal(r.status, 'draft', 'the campaign must not have gone active');
  // The refused id must not have been written. Asserted as "not the refused one" rather than
  // "null", because baseCampaign() carries an approval_id of its own — asserting null passed only
  // by accident of the fixture and would have gone green even if activation had stamped it.
  assert.notEqual(r.approvalOnRow, 'ap-x');
});

test('a prospect-outreach approval does not authorize activation either', async () => {
  // The nearest neighbour: an approved email in the same pipeline. Still not an authorization to
  // run a campaign, and the test is here because "an approval about outreach" is the one a reader
  // is most likely to assume is good enough.
  const r = await refusedActivation({ 'ap-x': BOUND({ action_kind: 'send_prospect_outreach_email' }) });
  assert.equal(r.err.code, 'unrelated_approval');
  assert.equal(r.status, 'draft');
});

test('an authorization for another campaign does not activate this one', async () => {
  const r = await refusedActivation({ 'ap-x': BOUND({ payload: { campaign_id: 'camp-other' } }) });
  assert.equal(r.err.code, 'authorization_for_another_campaign');
  assert.match(r.err.message, /camp-other/);
  assert.equal(r.status, 'draft');
});

test('an authorization for another company does not activate this one', async () => {
  const r = await refusedActivation({ 'ap-x': BOUND({ payload: { company_id: 'co-someone-else' } }) });
  assert.equal(r.err.code, 'authorization_for_another_company');
  assert.equal(r.status, 'draft');
});

test('a pending authorization does not activate — approved means approved', async () => {
  for (const status of ['pending', 'rejected', 'released', 'expired']) {
    const r = await refusedActivation({ 'ap-x': BOUND({ status }) });
    assert.equal(r.err.code, 'approval_not_granted', `status ${status}`);
    assert.match(r.err.message, new RegExp(status));
    assert.equal(r.status, 'draft', `status ${status} must not activate`);
  }
});

test('an approval id that resolves to nothing is not authorization', async () => {
  const r = await refusedActivation({}, 'ap-does-not-exist');
  assert.equal(r.err.code, 'no_such_approval');
  assert.equal(r.status, 'draft');
});

test('an authorization with no readable payload is refused, not trusted', async () => {
  for (const payload of [null, undefined, 'a string', 42]) {
    const w = world({ campaigns: [baseCampaign({ status: 'draft' })],
      approvals: { 'ap-x': { status: 'approved', action_kind: 'authorize_campaign', action_payload: payload } } });
    await assert.rejects(
      () => C.activateCampaign(ctx, { campaignId: 'camp-fixture-1', activatedBy: 'u1', approvalId: 'ap-x' }, D(w)),
      (e) => e.code === 'authorization_payload_unreadable', `payload ${JSON.stringify(payload)}`);
    assert.equal(w.campaigns[0].status, 'draft');
  }
});

// ── THE VERSION BINDING ───────────────────────────────────────────────────
//
// Campaign terms are immutable today — the only two UPDATEs in campaign.js set status — so a
// material change means a new campaign id. The digests are compared anyway, because the schema's
// own CHECK constraints exist for the same reason: a future UPDATE path or a psql session would
// otherwise walk straight past the binding.

test('a changed terms digest invalidates the authorization', async () => {
  const r = await refusedActivation({ 'ap-x': BOUND({ payload: { terms_digest: 'an-older-version' } }) });
  assert.equal(r.err.code, 'campaign_changed_since_authorization');
  assert.match(r.err.message, /newly approved authorization/);
  assert.equal(r.status, 'draft');
});

test('a changed content digest invalidates it too — permitted content is half the authorization', async () => {
  const r = await refusedActivation({ 'ap-x': BOUND({ payload: { content_digest: 'different-content' } }) });
  assert.equal(r.err.code, 'campaign_changed_since_authorization');
  assert.equal(r.status, 'draft');
});

test('an unreadable approval store refuses and says so, rather than reporting the approval absent', async () => {
  const w = world({ campaigns: [baseCampaign({ status: 'draft' })], throwOn: 'office_approvals' });
  await assert.rejects(
    () => C.activateCampaign(ctx, { campaignId: 'camp-fixture-1', activatedBy: 'u1', approvalId: 'ap-x' }, D(w)),
    (e) => e.code === 'authorization_unreadable',
    'an unverifiable authorization is not an authorization, and "unreadable" sends a reader '
    + 'somewhere different from "absent"');
  assert.equal(w.campaigns[0].status, 'draft');
});

// ── THE PAYLOAD ITSELF ────────────────────────────────────────────────────

test('the authorization payload binds every term the directive names', () => {
  const row = baseCampaign({ status: 'draft', objective_id: 'obj-1' });
  const p = C.campaignAuthorizationPayload(row, { operatingPolicy: 'founder_approves_external' });
  // Company · campaign identity · version · sender · permitted content · recipient scope ·
  // daily and total limits · contact frequency · expiration · operating policy.
  assert.equal(p.company_id, CO);
  assert.equal(p.campaign_id, 'camp-fixture-1');
  assert.equal(p.terms_digest, row.terms_digest);
  assert.equal(p.content_digest, row.content_digest);
  assert.equal(p.sender_identity, 'sales@abiozen.com');
  assert.equal(p.sender_user_id, 'u-fixture');
  assert.deepEqual(p.permitted_content, CONTENT);
  assert.deepEqual(p.recipient_scope, { fixture: true });
  assert.equal(p.max_total, 100);
  assert.equal(p.max_per_day, 10);
  assert.equal(p.max_touches_per_recipient, 2);
  assert.equal(p.min_hours_between_touches, 72);
  assert.equal(p.expires_at, '2026-12-31T00:00:00Z');
  assert.equal(p.objective_id, 'obj-1');
  assert.equal(p.operating_policy, 'founder_approves_external');
});

test('the payload refuses to be built from a row with no identity', () => {
  for (const bad of [null, {}, { id: 'c' }, { company_id: CO }]) {
    assert.throws(() => C.campaignAuthorizationPayload(bad), /id and company_id/);
  }
});

test('the operating policy is null when the objective states none, never invented', () => {
  const p = C.campaignAuthorizationPayload(baseCampaign(), {});
  assert.equal(p.operating_policy, null);
});

test('the refusal function is pure and covers every binding in one place', () => {
  const row = baseCampaign({ status: 'draft' });
  assert.equal(C.campaignAuthorizationRefusal(row, BOUND()), null);
  // One function, so the route and the executor cannot drift into two different ideas of "bound".
  assert.equal(typeof C.campaignAuthorizationRefusal, 'function');
  assert.equal(C.CAMPAIGN_AUTHORIZATION_KIND, 'authorize_campaign');
});

// ── THE CLAIM ALLOCATION SERIALISES BY RETRYING, NOT BY COLLIDING ───────────
//
// recordSend counts committed rows and adds one. Under READ COMMITTED concurrent callers all take
// their snapshot at statement start, so they allocate the SAME sequence number and the unique index
// admits one — the cap held, but legitimate claims were discarded. The operational acceptance
// states the property as "allocated without collision and the cap is never exceeded", and
// allocation by collision fails the first half.
//
// These pin the retry so it cannot be removed silently. They are unit tests on purpose: the
// end-to-end proof is scripts/acceptance-cloud-office.js, which races three real claims against a
// real Postgres; what a stub can pin is the CONTRACT — retry on collision, never on a refusal.

test('a transient collision is retried and the claim is then recorded', async () => {
  let calls = 0;
  const deps = { query: async () => {
    calls += 1;
    if (calls === 1) throw new Error('duplicate key value violates unique constraint "uq_sends"');
    return { rows: [{ id: 's1', touch_no: 2, day_seq: 2, total_seq: 2, at: '2026-12-16T00:00:00Z' }] };
  } };
  const r = await C.recordSend(ctx,
    { campaignId: 'camp-x', address: TARGET, claimedBy: 'racer-a', contentDigest: DIGEST }, deps);
  assert.equal(r.recorded, true);
  // touch_no 2, not 1: the retry read a committed view and allocated the NEXT number. That is the
  // whole point — the first attempt's number was taken by somebody who was equally entitled to it.
  assert.equal(r.touch_no, 2);
  assert.equal(r.attempts, 2);
  assert.equal(calls, 2);
});

test('persistent collision exhausts bounded attempts and keeps the original refusal', async () => {
  let calls = 0;
  const deps = { query: async () => {
    calls += 1;
    throw new Error('duplicate key value violates unique constraint "uq_sends"');
  } };
  const r = await C.recordSend(ctx,
    { campaignId: 'camp-x', address: TARGET, claimedBy: 'racer-b', contentDigest: DIGEST }, deps);
  assert.equal(r.recorded, false);
  assert.equal(r.reason, 'slot_taken_concurrently');
  // Bounded. An unbounded loop under contention would be a different fault.
  assert.ok(calls > 1 && calls <= 8, `expected a bounded number of attempts, saw ${calls}`);
});

test('a cap refusal is NOT retried — zero rows means the cap decided, not a race', async () => {
  // This is the half that must not change. A retry on a refusal would hammer the database for a
  // send the campaign has already declined, and could only ever reach the same answer.
  let calls = 0;
  const deps = { query: async () => { calls += 1; return { rows: [] }; } };
  const r = await C.recordSend(ctx,
    { campaignId: 'camp-x', address: TARGET, claimedBy: 'racer-c', contentDigest: DIGEST }, deps);
  assert.equal(r.recorded, false);
  assert.equal(r.reason, 'slot_refused');
  assert.equal(calls, 1, 'a refusal on the merits was retried');
});

test('a non-collision error is not retried either', async () => {
  let calls = 0;
  const deps = { query: async () => { calls += 1; throw new Error('connection terminated'); } };
  const r = await C.recordSend(ctx,
    { campaignId: 'camp-x', address: TARGET, claimedBy: 'racer-d', contentDigest: DIGEST }, deps);
  assert.equal(r.recorded, false);
  assert.equal(r.reason, 'slot_unrecordable');
  assert.equal(calls, 1);
});
