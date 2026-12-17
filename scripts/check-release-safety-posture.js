#!/usr/bin/env node
// ── IS THE RELEASE STILL INERT WHERE IT IS SUPPOSED TO BE? ──────────────────
//
// Ruling 10 item 5: confirm SAM.gov remains inactive, no supplier communication is enabled, and no
// commercial bidding or submission functionality is activated.
//
// Those are three claims, and I have made all three in prose several times. Prose is not evidence,
// and the specific risk here is drift: a seed value edited for a test, an env default flipped, a
// route added next to the ones that already exist. Each is asserted against the code as it stands,
// so the claim is re-made every run rather than remembered from the last report.
//
// Pure static + seed inspection. No database, no network, no server.
//
// Exit: 0 inert · 1 something is live that should not be
'use strict';

const fs = require('fs');
const path = require('path');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail++; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 400)}`); };

const ROOT = process.cwd();
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

console.log('\nRELEASE SAFETY POSTURE (ruling 10 item 5)\n');

// ── 1. SAM.gov is inert ────────────────────────────────────────────────────
const { CONNECTOR_SEED } = require('../src/lib/connectors/schema');
const sam = CONNECTOR_SEED.find((c) => c.source_key === 'sam_gov');
if (!sam) bad('sam_gov is not in the connector seed at all');
else {
  if (sam.activated === false) ok('sam_gov seed: activated = false');
  else bad(`sam_gov seed: activated = ${sam.activated}`);
  // NULL, not a number. An invented ceiling reads as knowledge and silently caps or over-runs the
  // real limit, which the published documentation does not state for any role.
  if (sam.daily_call_ceiling === null) ok('sam_gov seed: daily_call_ceiling = null (the real limit is unpublished)');
  else bad(`sam_gov seed: daily_call_ceiling = ${sam.daily_call_ceiling}, expected null`);
}

// ── WHICH CONNECTORS ARE ACTIVE, AND WHAT THAT NOW MEANS ───────────────────
//
// This check previously rested on a property that was true by accident: the two active connectors
// could not produce a solicitation at all, so no amount of harvesting could reach a bid. On
// 2026-12-01 the owner authorized sam_sgs — "I approve sam_sgs activation at the next authorized
// deployment" — and that property is gone. A solicitation source is now active.
//
// So the check gets STRONGER rather than wider. The list is still asserted exactly, and the
// protection that used to come from "this source cannot produce a solicitation" now has to come
// from the thing that was always the real control: a harvested solicitation is not biddable until
// a NAMED PERSON confirms its deadline. Both halves are asserted, because the list alone would
// pass while the gate was removed, and the gate alone would pass while a fourth source switched
// itself on.
const active = CONNECTOR_SEED.filter((c) => c.activated === true).map((c) => c.source_key).sort();
// institutional_cores joins the list on 2026-12-13 and does NOT weaken the reasoning above, which
// is specifically about a source that can produce a SOLICITATION and therefore reach a bid. It is
// kind='research': it reads public institutional pages and writes discovery_candidates, a review
// queue. It cannot produce a solicitation, an opportunity or a biddable record of any kind, and the
// is_biddable gate asserted below is untouched by it. The list is still asserted EXACTLY, because
// that is what stops a fourth procurement source switching itself on behind this reasoning.
if (JSON.stringify(active)
    === JSON.stringify(['grants_gov', 'institutional_cores', 'sam_sgs', 'usaspending'])) {
  ok('exactly the four authorized connectors are seeded active (sam_sgs 2026-12-01, '
    + 'institutional_cores 2026-12-13, research-kind and solicitation-incapable)');
} else {
  bad(`connectors seeded active: ${active.join(', ')}`,
    'expected exactly grants_gov, institutional_cores, sam_sgs, usaspending');
}

// The control that now carries the weight: is_biddable is a GENERATED column and one of its
// conjuncts is a human confirmation. A harvest cannot produce a biddable record on its own, and
// no code path can set this column at all.
{
  const oppSchema = read('src/lib/office/opportunity-schema.js');
  const generated = /is_biddable\s+BOOLEAN GENERATED ALWAYS AS \(/.test(oppSchema);
  const needsHuman = /deadline_confirmed_at IS NOT NULL/.test(oppSchema);
  if (generated && needsHuman) {
    ok('is_biddable is GENERATED and requires deadline_confirmed_at — an active solicitation '
      + 'source still cannot produce a biddable record without a named person');
  } else {
    bad('the human deadline gate on is_biddable is not intact',
      `generated=${generated} requires_confirmation=${needsHuman}`);
  }
  // And the confirmation must still demand a person, not just a timestamp.
  if (/\(deadline_confirmed_by IS NULL\) = \(deadline_confirmed_at IS NULL\)/.test(oppSchema)) {
    ok('a deadline confirmation cannot be a timestamp with nobody attached to it');
  } else {
    bad('deadline_confirmed_by is no longer welded to deadline_confirmed_at', 'half a confirmation would pass');
  }
}

// ── 2. the connector adapter cannot fetch without an explicit authorization ─
const samSrc = read('src/lib/connectors/sam-gov.js');
if (/opts\.authorized !== true/.test(samSrc)) {
  ok('sam-gov.js refuses to fetch unless { authorized: true } is passed explicitly');
} else bad('the SAM activation gate is missing from sam-gov.js');
if (/never read from the environment/.test(samSrc) && !/process\.env\.SAM_API_KEY/.test(samSrc)) {
  ok('sam-gov.js never reads an API key from the environment — a key appearing cannot start it');
} else bad('sam-gov.js reads a key from the environment', 'presence of a key would become consent');

// ── 3. no supplier communication is enabled ────────────────────────────────
const serverSrc = read('server.js');
// The flag must default to OFF. A default-on flag is one deploy away from sending.
if (/String\(process\.env\.OUTREACH_ENABLED \|\| ''\)\.toLowerCase\(\) === 'true'/.test(serverSrc)) {
  ok('outreach requires OUTREACH_ENABLED === "true"; absent or any other value is OFF');
} else bad('the outreach enable flag is not a strict opt-in', 'it must default to off');
if (!/OUTREACH_ENABLED\s*=\s*['"]true['"]/.test(serverSrc)) {
  ok('OUTREACH_ENABLED is not hard-set to true anywhere in server.js');
} else bad('server.js sets OUTREACH_ENABLED=true in code');

// Nothing on this branch may introduce a send. The PRPA endpoints are all GET except task
// create/update, and none of them touches a mailer.
const routes = read('src/api/routes.js');
const prpaBlock = routes.slice(routes.indexOf("'/prpa/review-queue'"));
const prpaSegment = prpaBlock.slice(0, prpaBlock.indexOf('\n});', prpaBlock.lastIndexOf("'/prpa/")) + 4);
for (const forbidden of ['sendEmail', 'sendMail', 'mailer', 'resend', 'twilio', 'whatsapp']) {
  if (!new RegExp(forbidden, 'i').test(prpaSegment)) ok(`no ${forbidden} reference in the PRPA routes`);
  else bad(`a PRPA route references ${forbidden}`, 'read-only intelligence must not be able to send');
}

// ── 3b. the connector does not ASSEMBLE a contact list ─────────────────────
//
// Ruling 11 item 7 preserves the external-action HOLDs, and a HOLD on sending is weaker than it
// looks if the system has meanwhile built the list to send to. SAM.gov notices carry
// `pointOfContact` — names, emails and phone numbers of federal contracting officers. Collecting
// them while nothing is authorised to contact anyone creates an outreach capability nobody asked
// for, and the moment the email HOLD lifts for an unrelated reason, the list is already there.
//
// Asserted against the code rather than left to the unit test, because this is a posture claim
// about the release and it should be re-made on every preflight run alongside the other HOLDs.
if (/pointOfContact/.test(samSrc) && /DELIBERATELY NOT COLLECTED/.test(samSrc)) {
  ok('sam-gov.js names pointOfContact only to record that it is NOT collected');
} else if (!/pointOfContact/.test(samSrc)) {
  ok('sam-gov.js does not reference pointOfContact at all');
} else {
  bad('sam-gov.js references pointOfContact without the non-collection note',
    'federal officer contact details must not be assembled while the email HOLD stands');
}
// The normalised notice must not carry it as a field, whatever the comments say.
const normalizeBlock = samSrc.slice(samSrc.indexOf('function normalizeNotice'));
const normalizeBody = normalizeBlock.slice(0, normalizeBlock.indexOf('\n}\n'));
if (!/^\s*pointOfContact\s*:/m.test(normalizeBody) && !/^\s*email\s*:/m.test(normalizeBody)) {
  ok('the normalised notice carries no contact field — nothing to send to, by construction');
} else bad('normalizeNotice emits a contact field', 'this builds a federal-officer contact list');

// ── 4. no bidding or submission functionality ──────────────────────────────
const bidRoutes = (routes.match(/router\.(post|put|patch)\('\/[^']*/g) || [])
  .filter((r) => /\b(bid|submit|proposal|offer|tender|award-response)\b/i.test(r));
if (!bidRoutes.length) ok('no bid, submission, proposal or offer endpoint exists');
else bad(`${bidRoutes.length} bid/submission route(s) found`, bidRoutes.join(' | '));

// Only ONE record kind may ever be biddable, and the ladder must still say so.
const { RECORD_KINDS } = require('../src/lib/procurement/record-kind');
const biddable = Object.entries(RECORD_KINDS).filter(([, v]) => v.biddable).map(([k]) => k);
if (JSON.stringify(biddable) === JSON.stringify(['solicitation'])) {
  // The second half of this sentence used to read "and its only source is inactive". That stopped
  // being true on 2026-12-01 when sam_sgs was authorized, and a PASSING check that prints a false
  // statement is worse than a failing one — it is read, believed, and never questioned.
  ok('exactly one record kind is biddable (solicitation); its source is now active, so the human '
    + 'deadline gate above is what stands between a harvest and a bid');
} else bad(`biddable kinds: ${biddable.join(', ')}`, 'expected exactly [solicitation]');

// ── 5. the capability registry still refuses unevidenced claims ────────────
const schemaSrc = read('src/lib/connectors/schema.js');
if (/verified_capabilities_verified_requires_evidence/.test(schemaSrc)) {
  ok('the capability evidence constraint is still in the schema');
} else bad('verified_capabilities_verified_requires_evidence is missing');

// ── 6. the migration is not wired into startup ─────────────────────────────
// Ruling 10 item 3. A line added to the boot chain would undo the whole runner decision silently.
if (!/migrateConnectors/.test(serverSrc)) {
  ok('migrateConnectors is NOT in server.js — the migration stays an explicit, operator-run command');
} else bad('migrateConnectors has been wired into server.js startup', 'ruling 10 item 3 forbids this');

console.log('');
if (fail) {
  console.log(`FAIL  ${fail} safety-posture check(s) failed — something is live that should not be\n`);
  process.exit(1);
}
console.log('PASS  SAM.gov discovery authorized and bounded (no credential sent, nothing gated\n'
  + '      fetched), no supplier communication, no bid route, no automatic submission,\n'
  + '      the human deadline gate intact, and the migration not in startup\n');
process.exit(0);
