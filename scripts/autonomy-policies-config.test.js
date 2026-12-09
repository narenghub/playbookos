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

// ═══ THE CONFIGURATION MAY NOT CLAIM A LIMIT NOBODY APPLIES ═════════════════
//
// Phase B: "Distinguish AI invocation counts, actual business action counts and monetary
// expenditure. Do not report an AI invocation limit as a prospect, email or commercial action
// limit." and "An unenforceable limit must never be presented as enforced."
//
// Every test below exists because the previous revision of this file did exactly that: it carried
// `release_cap_usd` on all seven policies and an `_about.budgets` note asserting the figure "is
// passed to release()'s EXISTING budget gate". Nothing passed it. The limit read as a budget and
// constrained nothing, and no test could see the difference — which is the whole failure mode.

test('NO POLICY DECLARES AN ADVISORY BOUND — the thing that was wrong before', () => {
  // KNOWN_BOUNDS is the set withinBounds ACCEPTS; it is not the set the mechanism enforces.
  // ADVISORY_BOUNDS is the difference, declared by the module itself, so this test cannot drift
  // from what is actually enforced the way a hand-maintained list would.
  const advisory = Object.keys(policy.ADVISORY_BOUNDS);
  assert.ok(advisory.length, 'ADVISORY_BOUNDS must be populated, or this test passes vacuously');
  for (const p of POLICIES) {
    for (const b of Object.keys(p.terms.bounds || {})) {
      assert.ok(!advisory.includes(b),
        `${p.id} declares "${b}", which this repository enforces NOWHERE: ${policy.ADVISORY_BOUNDS[b]}`);
      assert.ok(policy.ENFORCED_BOUNDS.includes(b), `${p.id} declares unenforced bound "${b}"`);
    }
  }
});

test("EVERY FOUNDER FIGURE IS RECORDED WITH ITS ENFORCEMENT STATE, AND 'ENFORCED' IS CHECKED", () => {
  // The audit-side of the rule. A figure the founder gave must appear here with a state, and a
  // state that SAYS enforced must be backed by a bound on a real policy — otherwise this block
  // becomes the new place an unenforced limit hides.
  const F = DOC._founder_phase_b_limits;
  assert.ok(F && typeof F === 'object', 'the configuration must record the founder\'s Phase B figures');

  const byId = new Map(POLICIES.map((p) => [p.id, p]));
  let enforcedSeen = 0;
  let documentedSeen = 0;

  for (const [name, e] of Object.entries(F)) {
    if (name === 'source') continue;
    assert.ok(e && e.figure !== undefined, `${name} records no figure`);
    assert.ok(e.state && String(e.state).trim(), `${name} records no enforcement state`);
    assert.ok(e.where && String(e.where).length > 20, `${name} does not say where it lives`);

    const claimsEnforced = /^ENFORCED/.test(String(e.state));
    assert.ok(claimsEnforced || /NOT ENFORCED|DOCUMENTED ONLY/.test(String(e.state)),
      `${name} state "${e.state}" is neither an enforcement claim nor an explicit disclaimer — `
      + 'ambiguity here is how a limit comes to read as protection');

    if (!claimsEnforced) {
      documentedSeen++;
      assert.equal(e.enforced_by_bound, undefined,
        `${name} is recorded as not enforced but names an enforcing bound — one of the two is wrong`);
      continue;
    }
    enforcedSeen++;

    // ── THE CLAIM MUST NAME THE BOUND THAT IMPLEMENTS IT ──────────────────
    //
    // FOUND BY MUTATION TESTING. The first version of this test accepted ANY spend or
    // business-action bound on the named policy as evidence for ANY enforcement claim — so
    // flipping the 30% gross-margin target from "DOCUMENTED ONLY" to "ENFORCED" passed, because
    // the policy it points at happens to carry the $20 spend ceiling. The test was measuring
    // "some bound exists nearby" and reading it as "this figure is enforced", which is the exact
    // substitution the directive forbids.
    //
    // So an enforcement claim must name its bound, the bound must be one the module actually
    // enforces, and the named policies must carry it. The margin target cannot satisfy this,
    // because there IS no bound that expresses a ratio — which is why it is documentation.
    const bound = e.enforced_by_bound;
    assert.ok(bound, `${name} claims ENFORCED but does not name the bound that enforces it`);
    assert.ok(policy.ENFORCED_BOUNDS.includes(bound),
      `${name} claims to be enforced by "${bound}", which is not a bound this module enforces `
      + `(enforced: ${policy.ENFORCED_BOUNDS.join(', ')})`);

    const named = [...byId.keys()].filter((id) => String(e.where).includes(id));
    assert.ok(named.length || /every policy/i.test(String(e.where)),
      `${name} claims ENFORCED but names no policy that implements it`);
    const targets = named.length ? named.map((id) => byId.get(id)) : POLICIES;
    for (const p of targets) {
      assert.notEqual((p.terms.bounds || {})[bound], undefined,
        `${name} claims ENFORCED by ${bound} via ${p.id}, but ${p.id} carries no ${bound}`);
    }

    // A counted figure must be counted in the unit the claim describes, or "100 prospects" could
    // be enforced as "100 supplier inquiries" and the test would not notice.
    if (bound === 'max_business_actions_per_day') {
      const unit = e.business_action_unit;
      assert.ok(unit, `${name} is enforced by a business-action count but names no unit`);
      for (const p of targets) {
        assert.equal((p.terms.bounds || {}).business_action_unit, unit,
          `${name} claims unit "${unit}" but ${p.id} counts "${(p.terms.bounds || {}).business_action_unit}"`);
        assert.equal(Number((p.terms.bounds || {}).max_business_actions_per_day), Number(e.figure),
          `${name} records the figure ${e.figure} but ${p.id} enforces `
          + `${(p.terms.bounds || {}).max_business_actions_per_day}`);
      }
    }
    if (bound === 'max_ai_spend_usd_per_day') {
      for (const p of targets) {
        assert.equal(Number((p.terms.bounds || {}).max_ai_spend_usd_per_day), Number(e.figure),
          `${name} records $${e.figure} but ${p.id} enforces $${(p.terms.bounds || {}).max_ai_spend_usd_per_day}`);
      }
    }
  }

  assert.ok(enforcedSeen >= 2, 'at least the spend and prospect figures must be enforced');
  assert.ok(documentedSeen >= 2,
    'the figures this mechanism cannot enforce — customer outreach and the margin target — must be '
    + 'recorded as such rather than omitted; an omitted limit is indistinguishable from an oversight');
});

test("THE FOUNDER'S $20/DAY AI CEILING IS ON EVERY POLICY, WITH THE SAME NUMBER", () => {
  // It is a COMPANY ceiling measured against the company's day, so a different figure per policy
  // would mean whichever policy ran first decided the company's budget.
  const want = Number(DOC._founder_phase_b_limits.daily_ai_and_tool_expenditure_usd.figure);
  assert.equal(want, 20, 'the recorded founder figure must be the one being asserted');
  for (const p of POLICIES) {
    assert.equal(Number((p.terms.bounds || {}).max_ai_spend_usd_per_day), want,
      `${p.id} does not carry the $${want}/day AI spend ceiling`);
  }
});

test('A BUSINESS-ACTION BOUND IS COMPLETE, AND ITS KEY IS ACTUALLY DERIVABLE', () => {
  // A cap with no unit counts something unnamed; a unit with no key field cannot tell a new
  // business action from another authorization for the same one, and in that state the cap
  // silently degrades into max_per_day under a commercial-sounding name.
  let seen = 0;
  for (const p of POLICIES) {
    const b = p.terms.bounds || {};
    const present = policy.BUSINESS_ACTION_BOUNDS.filter((k) => b[k] !== undefined);
    if (!present.length) continue;
    seen++;
    assert.equal(present.length, policy.BUSINESS_ACTION_BOUNDS.length,
      `${p.id} declares a partial business-action trio: ${present.join(', ')}`);
    assert.ok(policy.BUSINESS_ACTION_UNITS.includes(b.business_action_unit),
      `${p.id} counts an unknown unit "${b.business_action_unit}"`);
    assert.ok(Number(b.max_business_actions_per_day) > 0,
      `${p.id} business-action cap must be positive or it authorizes nothing`);

    // THE KEY FIELD MUST BE REQUIRED. Otherwise a payload omitting it is refused with
    // `business_action_key_missing`, which is correct but arrives as a mystery — and, worse, the
    // positive probe below would be passing only because some other bound happened to supply it.
    const req = b.require_fields || [];
    assert.ok(req.includes(b.business_action_key_field) || b.business_action_key_field === 'to',
      `${p.id} counts by "${b.business_action_key_field}" but does not require it; add it to `
      + 'require_fields so a payload that cannot be counted is refused for a legible reason '
      + "(the exception is 'to', which recipient_domains already proves is present)");

    // Drive the real deriver, on a payload shaped like the real one.
    const payload = {};
    for (const f of req) payload[f] = 'present';
    if ((b.recipient_domains || []).length) payload.to = `x@${b.recipient_domains[0]}`;
    else if (b.business_action_key_field === 'to') payload.to = 'x@example.test';
    const got = policy.businessActionFor({ payload, bounds: b });
    assert.equal(got.declared, true);
    assert.equal(got.ok, true, `${p.id} cannot derive its own business-action identity: ${got.reason}`);
    assert.ok(got.key, `${p.id} derived an empty business-action key`);
    assert.equal(got.unit, b.business_action_unit);

    // And it must REFUSE when the key is absent — the property that stops an uncountable action
    // being waved through uncounted.
    const without = { ...payload };
    delete without[b.business_action_key_field];
    const miss = policy.businessActionFor({ payload: without, bounds: b });
    assert.equal(miss.ok, false, `${p.id} would count an action whose identity it cannot read`);
    assert.match(miss.reason, /business_action_key_missing/);
  }
  assert.ok(seen >= 2, `expected the prospect and supplier-inquiry ceilings to be configured, found ${seen}`);
});

test('AN AUTHORIZATION CEILING NEVER BINDS BEFORE THE BUSINESS-ACTION CEILING IT SITS BESIDE', () => {
  // This is the misreporting guard, stated arithmetically. If max_per_day is at or below
  // max_business_actions_per_day then the INVOCATION limit is reached first, the commercial figure
  // never binds, and the configuration claims a commercial ceiling it does not deliver — which is
  // exactly what "do not report an AI invocation limit as a prospect limit" forbids.
  for (const p of POLICIES) {
    const b = p.terms.bounds || {};
    if (b.max_business_actions_per_day === undefined) continue;
    const auth = Number(b.max_per_day);
    const acts = Number(b.max_business_actions_per_day);
    assert.ok(auth > acts,
      `${p.id}: max_per_day ${auth} is not greater than max_business_actions_per_day ${acts}, so the `
      + `${b.business_action_unit} ceiling can never be the binding one and this file would claim `
      + `${acts} ${b.business_action_unit}(s)/day while delivering fewer`);
  }
});

test('EVERY POLICY SAYS WHICH LIMITS ARE THE FOUNDER\'S AND WHICH WERE CHOSEN HERE', () => {
  // Numbers nobody can attribute later are numbers nobody can review. Each policy's `_limits`
  // block must speak about all three dimensions, and must say so for the absent ones too — a
  // missing business-action bound is a decision, and an undocumented absence is an oversight.
  for (const p of POLICIES) {
    const L = p._limits;
    assert.ok(L, `${p.id} has no _limits block`);
    // `founder_figure` is legitimately the single word "none" where he set no figure, so it is
    // required to be PRESENT rather than long. The three dimension fields must say something.
    assert.ok(L.founder_figure && String(L.founder_figure).trim(),
      `${p.id} _limits.founder_figure is absent — "none" is an answer, silence is not`);
    for (const f of ['business_actions', 'authorizations', 'spend']) {
      assert.ok(L[f] && String(L[f]).trim().length > 10, `${p.id} _limits.${f} says nothing`);
    }
    const b = p.terms.bounds || {};
    if (b.max_business_actions_per_day === undefined) {
      assert.match(String(L.business_actions), /DELIBERATELY ABSENT/,
        `${p.id} carries no business-action ceiling and does not say that it is deliberate`);
    }
  }
});

test('A HELD SENDING POLICY IS HELD ONLY BY ITS EMPTY ALLOWLIST, NOT BY A LATENT DEFECT', () => {
  // B and D authorize email and are held because their qualified-supplier domains have not been
  // supplied. The test above asserts they refuse — which they must — but "refuses" is the same
  // answer whether the cause is the empty allowlist or something that would STILL refuse once the
  // founder supplied a domain.
  //
  // That distinction was not academic. `recipient_domains` classified `signed_by_email` as an
  // unreadable recipient field, and every sending policy here REQUIRES `signed_by_email` so that
  // release() can revalidate the signatory. Supplying the domains would therefore have produced a
  // policy that refused every payload — and the only test that could have noticed was this one, on
  // the day somebody added the domains, long after enactment was expected to be a formality.
  //
  // So: supply a placeholder domain and assert the policy then AUTHORIZES its own action.
  // A POLICY'S require_fields IS A SECOND SOURCE OF RECIPIENT-SHAPED KEYS, and the one that found
  // `in_reply_to`. No builder produces that field yet — policy D DEMANDS it — so it appears
  // nowhere in a frozen-payload fixture, and only this check could see it. Asserted first so the
  // failure names the key rather than arriving as a generic "still refuses".
  for (const p of POLICIES) {
    for (const f of (p.terms.bounds || {}).require_fields || []) {
      if (!policy.RECIPIENT_SHAPED.test(f)) continue;
      const dest = policy.RECIPIENT_DESTINATION_KEYS.includes(f);
      const non = Object.prototype.hasOwnProperty.call(policy.RECIPIENT_NON_DESTINATION_KEYS, f);
      assert.ok(dest || non,
        `${p.id} requires "${f}", which is recipient-shaped and classified as neither a destination `
        + 'nor a recorded non-destination — so once this policy had a recipient allowlist it would '
        + 'refuse every payload that satisfied its own require_fields');
    }
  }

  const PLACEHOLDER = 'qualified-supplier.test';
  let heldSendersSeen = 0;

  for (const p of POLICIES) {
    const sends = p.terms.actionKinds.some((k) => k === 'email.send' || k === 'whatsapp.send');
    if (!sends) continue;
    const dom = (p.terms.bounds || {}).recipient_domains;
    if (Array.isArray(dom) && dom.length) continue;        // already configured; covered above
    heldSendersSeen++;

    const bounds = { ...p.terms.bounds, recipient_domains: [PLACEHOLDER] };
    const payload = {};
    for (const f of bounds.require_fields || []) payload[f] = 'present';
    payload.to = `rfq@${PLACEHOLDER}`;
    // The signatory is a real-looking address on OUR domain, deliberately: if it were read as a
    // destination the allowlist would have to contain abiozen.com, and this would fail.
    if ((bounds.require_fields || []).includes('signed_by_email')) payload.signed_by_email = 'naren@abiozen.com';
    if (bounds.max_amount_usd !== undefined) payload.amount_usd = Number(bounds.max_amount_usd);
    if (bounds.business_action_key_field && payload[bounds.business_action_key_field] === undefined) {
      payload[bounds.business_action_key_field] = `rfq@${PLACEHOLDER}`;
    }

    const r = policy.withinBounds({
      actionKind: p.terms.actionKinds[0], payload, agent: p.terms.agents[0], now: NOW,
      policy: asStored(p, { bounds }),
    });
    assert.equal(r.within, true,
      `${p.id} is held pending supplier domains, but with a domain supplied it STILL refuses: `
      + `${r.reason}. Its hold would then be hiding a defect rather than awaiting configuration.`);

    assert.ok(!policy.RECIPIENT_DESTINATION_KEYS.includes('signed_by_email'),
      'the signatory field a sending policy requires must never be read as a destination');
  }

  assert.ok(heldSendersSeen >= 2, `expected the two held sending policies, found ${heldSendersSeen}`);
});

test('the digest of every configured policy is stable across reserialization', () => {
  for (const p of POLICIES) {
    const a = policy.termsDigest(policy.termsOf(p.terms));
    const b = policy.termsDigest(policy.termsOf(JSON.parse(JSON.stringify(p.terms))));
    assert.equal(a, b, `${p.id} digest is not stable, so an enacting approval could not bind to it`);
  }
});
