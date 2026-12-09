// ── IS THE SHIPPED POLICY CONFIGURATION COHERENT? ────────────────────────────
//
//   node --test scripts/autonomy-policies-config.test.js
//
// data/autonomy-policies-initial.json is the conservative initial configuration the founder is
// asked to enact. A policy in it that cannot be proposed, or whose bounds refuse the very action
// it describes, would look like authorization and provide none — the failure mode this whole
// module is written against, arriving through the configuration rather than the code.
//
// These tests run entirely offline against the pure functions. They do not need a database and do
// not propose or enact anything.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('fs');
const path = require('path');

const policy = require('../src/lib/office/autonomy-policy');

const DOC = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'autonomy-policies-initial.json'), 'utf8'));
const POLICIES = DOC.policies;
const NOW = Date.parse('2026-12-10T00:00:00Z');

const asStored = (p, over = {}) => ({
  id: p.id, status: 'active', version: 1,
  action_kinds: p.terms.actionKinds,
  agents: p.terms.agents || null,
  bounds: p.terms.bounds || {},
  expires_at: p.terms.expiresAt || null,
  reason: p.reason, enacted_by: 'naren@abiozen.com', approval_id: 'ap-x',
  terms_digest: policy.termsDigest(policy.termsOf(p.terms)),
  ...over,
});

test('the configuration is not empty and every policy is uniquely identified', () => {
  assert.ok(POLICIES.length >= 7, `expected the §5 set, got ${POLICIES.length}`);
  const ids = POLICIES.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, 'duplicate policy ids would collide on (company_id, id)');
});

test('every policy names only capabilities the kill switch can stop by name', () => {
  for (const p of POLICIES) {
    for (const k of p.terms.actionKinds) {
      assert.ok(policy.AUTHORIZABLE_CAPABILITIES.includes(k),
        `${p.id} names ${k}, which cannot be stopped by name — proposePolicy would refuse it`);
    }
  }
});

test('no policy declares a bound this module does not enforce', () => {
  // A limit nobody enforces reads as protection. This is the configuration-side of the same check
  // withinBounds makes at runtime.
  for (const p of POLICIES) {
    for (const b of Object.keys(p.terms.bounds || {})) {
      assert.ok(policy.KNOWN_BOUNDS.includes(b), `${p.id} declares unenforced bound "${b}"`);
    }
  }
});

test('no policy would be refused for malformed bounds', () => {
  for (const p of POLICIES) {
    const probe = policy.withinBounds({
      actionKind: p.terms.actionKinds[0], payload: {}, now: NOW,
      agent: (p.terms.agents || [null])[0],
      policy: asStored(p),
    });
    assert.doesNotMatch(probe.reason, /malformed|unknown_bound|must_be_literal|expiry_unreadable/,
      `${p.id} would be refused at proposal: ${probe.reason}`);
  }
});

test('every policy carries the §5 governance fields', () => {
  // §5 requires each policy to specify these. They are documentation, not enforced — which is
  // precisely why their absence would go unnoticed without a check.
  const required = ['permitted_action_types', 'recipient_restrictions', 'compliance_controls', 'prohibited', 'escalation'];
  for (const p of POLICIES) {
    assert.ok(p.governance, `${p.id} has no governance block`);
    for (const f of required) {
      const v = p.governance[f];
      assert.ok(v && (Array.isArray(v) ? v.length : String(v).trim()), `${p.id} is missing governance.${f}`);
    }
  }
});

test('every policy is time-bounded and carries both a daily and a cumulative limit', () => {
  for (const p of POLICIES) {
    assert.ok(p.terms.expiresAt, `${p.id} has no expiry — §2 asks for time-bounded where appropriate, and a first policy is exactly that case`);
    assert.ok(Number.isFinite(Date.parse(p.terms.expiresAt)), `${p.id} has an unreadable expiry`);
    assert.ok(Number.isFinite(Number(p.terms.bounds.max_per_day)), `${p.id} has no daily limit`);
    assert.ok(Number.isFinite(Number(p.terms.bounds.max_total)), `${p.id} has no cumulative limit`);
    assert.ok(Number(p.terms.bounds.max_per_day) > 0, `${p.id} daily limit must be positive or it authorizes nothing`);
  }
});

test('EVERY POLICY RESTRICTS ITS AGENTS — an unrestricted first policy is not conservative', () => {
  for (const p of POLICIES) {
    assert.ok(Array.isArray(p.terms.agents) && p.terms.agents.length,
      `${p.id} names no agents, so ANY agent could act under it`);
  }
});

test('A SENDING POLICY EITHER NAMES ITS RECIPIENT DOMAINS OR IS HELD', () => {
  // The honest state of B and D today: they authorize email, and the qualified-supplier domains
  // have not been supplied, so the proposal script holds them. This test records that as the
  // intended state rather than letting an empty allowlist ship as if it were configured.
  for (const p of POLICIES) {
    const sends = p.terms.actionKinds.some((k) => k === 'email.send' || k === 'whatsapp.send');
    if (!sends) continue;
    const dom = (p.terms.bounds || {}).recipient_domains;
    const configured = Array.isArray(dom) && dom.length > 0;
    assert.equal(p.enactable_now, configured ? true : 'requires verified supplier domains',
      `${p.id} sends email; its enactable_now must state the truth about its recipient allowlist`);
    if (configured) {
      for (const d of dom) {
        assert.doesNotMatch(String(d), /\*/, `${p.id} allowlist entry "${d}" is a wildcard, which is not an allowlist`);
        assert.match(String(d), /^[a-z0-9.-]+\.[a-z]{2,}$/i, `${p.id} allowlist entry "${d}" is not a literal domain`);
      }
    }
  }
});

test('a sending policy requires a signatory field, so release() can revalidate authority', () => {
  for (const p of POLICIES) {
    if (!p.terms.actionKinds.includes('email.send')) continue;
    const req = (p.terms.bounds || {}).require_fields || [];
    assert.ok(req.includes('signed_by_email'),
      `${p.id} sends email but does not require signed_by_email; release() refuses a payload with no `
      + 'recorded signatory, so the policy would authorize actions that can never be released');
  }
});

test('no reasoning-only policy carries a recipient restriction it cannot use', () => {
  for (const p of POLICIES) {
    const sends = p.terms.actionKinds.some((k) => k === 'email.send' || k === 'whatsapp.send');
    if (sends) continue;
    assert.equal((p.terms.bounds || {}).recipient_domains, undefined,
      `${p.id} authorizes no sending, so a recipient allowlist on it would refuse every action`);
  }
});

test('each policy authorizes the action it describes, and refuses one outside its terms', () => {
  // The positive half matters as much as the negative: "a boundary that refuses everything,
  // including valid work, is not a boundary, it is an outage."
  for (const p of POLICIES) {
    const agent = p.terms.agents[0];
    const kind = p.terms.actionKinds[0];
    const bounds = p.terms.bounds || {};

    const payload = {};
    for (const f of bounds.require_fields || []) payload[f] = 'present';
    if (bounds.recipient_domains && bounds.recipient_domains.length) payload.to = `x@${bounds.recipient_domains[0]}`;
    if (bounds.max_amount_usd !== undefined) payload.amount_usd = Number(bounds.max_amount_usd);

    const good = policy.withinBounds({ actionKind: kind, payload, policy: asStored(p), agent, now: NOW });

    if (p.enactable_now !== true) {
      // A HELD policy must actually be held. B and D authorize email and their qualified-supplier
      // domains have not been supplied, so an empty allowlist refuses everything — which is the
      // intended state, and asserting it here is what stops a half-configured sending policy from
      // being enacted by accident and then quietly doing nothing.
      assert.equal(good.within, false,
        `${p.id} is marked "${p.enactable_now}" but its terms already authorize work — either `
        + 'configure it and mark it enactable, or correct the marking');
      continue;
    }

    assert.equal(good.within, true, `${p.id} refuses the action it exists to authorize: ${good.reason}`);

    const wrongAgent = policy.withinBounds({ actionKind: kind, payload, policy: asStored(p), agent: 'not-an-authorized-agent', now: NOW });
    assert.equal(wrongAgent.within, false, `${p.id} authorizes an agent it does not name`);

    const expired = policy.withinBounds({
      actionKind: kind, payload, policy: asStored(p), agent,
      now: Date.parse(p.terms.expiresAt) + 1000,
    });
    assert.equal(expired.within, false, `${p.id} still authorizes after its expiry`);
  }
});

test('the blocked set states a missing capability rather than being silently absent', () => {
  // §5 names eight policies. Three halves of them cannot be honestly bounded by the mechanism as
  // built, and saying so is the deliverable — an unproposed policy with no recorded reason is
  // indistinguishable from an oversight.
  const blocked = DOC.blocked_pending_capability || [];
  assert.ok(blocked.length >= 2, 'the configuration must record what it does NOT propose, and why');
  for (const b of blocked) {
    assert.ok(b.why_not_proposed && b.why_not_proposed.length > 40, `${b.letter} gives no real reason`);
    assert.ok(b.missing_capability || b.also_missing_in_the_mechanism, `${b.letter} does not name what is missing`);
  }
});

test('the digest of every configured policy is stable across reserialization', () => {
  for (const p of POLICIES) {
    const a = policy.termsDigest(policy.termsOf(p.terms));
    const b = policy.termsDigest(policy.termsOf(JSON.parse(JSON.stringify(p.terms))));
    assert.equal(a, b, `${p.id} digest is not stable, so an enacting approval could not bind to it`);
  }
});
