'use strict';

// The medicinal-chemistry First-20 (founder directive 2026-12-13 §1, §4). Same draft discipline as
// first20-dataset.test.js, plus the rules this directive added: one touch, business days only, no
// automatic follow-up, twenty individually written drafts, program and purchasing contacts kept apart,
// and nothing sendable whose address was not re-read on the institution's own page.

const test = require('node:test');
const assert = require('node:assert');
const D = require('./first20-medchem-dataset');
const M = require('./first20-dataset');

const words = (s) => s.trim().split(/\s+/).length;
const allDrafts = () => D.ORGS.map((o) => [o, o.draft || o.pendingDraft]).filter(([, d]) => d);

const FORBIDDEN = [
  /\bavailable\b/i, /\bin stock\b/i, /\binventory\b/i, /\bmanufactur/i, /\bGMP\b/i,
  /\baccredited\b/i, /\bISO\b/, /\bturnaround\b/i, /\bguarantee/i, /\bper kg\b/i,
  /\b99%/, /\bpurity\b/i, /\bwe carry\b/i, /\bwe hold\b/i, /\bwe stock\b/i,
  /\bdiscount\b/i, /\bbelow market\b/i, /\bminimum order\b/i,
];

test('twenty organisations, twenty drafts, and no two drafts share a body', () => {
  assert.strictEqual(D.ORGS.length, 20);
  const drafts = allDrafts();
  assert.strictEqual(drafts.length, 20, 'every organisation, held or not, has a written draft');
  assert.strictEqual(new Set(drafts.map(([, d]) => d.body)).size, 20, 'drafts must be individual, not one template');
});

test('every draft is 70–100 words and asks exactly one question', () => {
  for (const [o, d] of allDrafts()) {
    const n = words(d.body);
    assert.ok(n >= 70 && n <= 100, `${o.key}: ${n} words`);
    assert.strictEqual((d.body.match(/\?/g) || []).length, 1, `${o.key}: expected exactly one question`);
  }
});

test('no draft makes a claim the capability registry cannot support', () => {
  for (const [o, d] of allDrafts()) {
    for (const re of FORBIDDEN) assert.ok(!re.test(d.body), `${o.key}: matches ${re}`);
  }
});

test('every draft carries the approved positioning and the preferred signatory', () => {
  for (const [o, d] of allDrafts()) {
    assert.match(d.body, /US-based scientific sourcing/, `${o.key}: positioning missing`);
    // Director, not CEO: the founder's card says Director and his standing instruction is that
    // outreach signatures match the card. Confirmed for this campaign 2026-12-15.
    assert.ok(d.body.includes('Naren Boda, Director, Abiozen LLC'), `${o.key}: signatory missing`);
    assert.ok(!d.body.includes('CEO'), `${o.key}: the CEO title must not appear in outreach`);
  }
});

test('the footer is the shared one: Chicago address and a permanent opt-out, no Buffalo Grove', () => {
  assert.strictEqual(D.FOOTER, M.FOOTER);
  assert.match(D.FOOTER, /Reply STOP/);
  assert.ok(!/Buffalo Grove/.test(D.FOOTER));
});

test('the campaign is two touches, five a day on business days, fourteen days, and its total covers every recipient', () => {
  assert.strictEqual(D.CAMPAIGN.maxTouchesPerRecipient, 2);
  assert.strictEqual(D.CAMPAIGN.maxPerDay, 5);
  assert.strictEqual(D.CAMPAIGN.maxTotal, 24);
  assert.strictEqual(D.CAMPAIGN.durationDays, 14);
  assert.strictEqual(D.CAMPAIGN.businessDaysOnly, true);
  assert.strictEqual(D.CAMPAIGN.automaticFollowup, false);
  assert.ok(D.sendable().length * D.CAMPAIGN.maxTouchesPerRecipient <= D.CAMPAIGN.maxTotal);
});

test('the preserved metabolomics campaign is corrected to one touch as well', () => {
  assert.strictEqual(M.CAMPAIGN.maxTouchesPerRecipient, 1);
});

test('only an address re-read on the institution page on READ_ON is sendable', () => {
  for (const o of D.ORGS) {
    for (const c of o.contacts) {
      if (c.sendable) {
        assert.strictEqual(c.how, 'published_plaintext', `${o.key}: ${c.email} sendable without a published source`);
        assert.ok(c.email, `${o.key}: sendable contact with no address`);
      }
    }
  }
});

test('a held organisation is never imported as a draft, and says why it is held', () => {
  for (const o of D.heldOrgs()) {
    assert.strictEqual(o.draft, undefined, `${o.key}: held but carries an importable draft`);
    assert.ok(o.pendingDraft, `${o.key}: held with no written draft`);
    assert.ok(o.held_reason, `${o.key}: held with no reason`);
    assert.ok(o.contacts.every((c) => !c.sendable), `${o.key}: held but has a sendable contact`);
  }
});

test('every sendable organisation has exactly one sendable contact, and the draft goes to it', () => {
  for (const o of D.sendable()) {
    const s = o.contacts.filter((c) => c.sendable);
    assert.strictEqual(s.length, 1, `${o.key}: ${s.length} sendable contacts`);
    assert.strictEqual(o.draft.to, s[0].email);
  }
});

test('program and purchasing contacts are classified apart, with roles the schema accepts', () => {
  const allowed = new Set(['procurement', 'rd_cmc', 'other']);
  const purchasing = [];
  for (const o of D.ORGS) {
    for (const c of o.contacts) {
      assert.ok(allowed.has(c.role), `${o.key}: role ${c.role} not in research_contacts CHECK`);
      if (c.role === 'procurement') purchasing.push(o.key);
    }
  }
  assert.deepStrictEqual(purchasing, ['uiuc-scs-storeroom'], 'only the SCS Storeroom is a purchasing contact');
});

test('every organisation carries a source URL', () => {
  for (const o of D.ORGS) assert.match(o.source, /^https:\/\//, `${o.key}: no source`);
});

// ── A SENDABLE ADDRESS MUST BE SOURCED FROM THE INSTITUTION'S OWN PAGES ─────
//
// attestInstitutionPublished records the founder's statement that "each address was published by
// the institution itself on its own pages", and it attests the WHOLE sendable set of a dataset —
// there is no per-row exclusion. So a single sendable row sourced from somewhere else makes that
// attestation false for a real outbound campaign.
//
// On 2026-12-15, two of fourteen were exactly that: scheidt@northwestern.edu came from a 2017 CV
// PDF uploaded to boschem.eu (a conference site) and georg@umn.edu from the author-info tab of a
// molpharm.aspetjournals.org article. Both are genuinely public. Neither is the institution
// publishing on its own pages — a journal's correspondence block is the journal's page, and a
// conference's CV upload is the conference's. Both are now withheld (sendable: false), with `how`
// recording which third party it actually came from rather than the blanket 'published_plaintext'.
//
// This test is the thing that keeps the attestation true as the dataset grows: a new sendable row
// whose source sits on any other host fails here, loudly, before anybody attests to it.
test('every sendable medchem address is sourced from the institution\'s own domain', () => {
  const sendable = typeof D.sendable === 'function' ? D.sendable() : D.sendable;
  assert.ok(Array.isArray(sendable) && sendable.length > 0, 'there is a sendable set to check');

  const registrable = (host) => host.split('.').slice(-2).join('.');
  const offenders = [];

  for (const org of sendable) {
    const domain = String(org.domain || '').toLowerCase();
    assert.ok(domain, `${org.name} declares a domain`);
    let host;
    try {
      host = new URL(String(org.source)).hostname.toLowerCase();
    } catch (e) {
      offenders.push(`${domain}: source is not a URL (${org.source})`);
      continue;
    }
    const ownPage = host === domain || host.endsWith(`.${domain}`)
      || registrable(host) === registrable(domain);
    if (!ownPage) offenders.push(`${domain}: sourced from ${host}`);
  }

  assert.deepEqual(offenders, [],
    'a sendable address sourced off the institution\'s own domain cannot be covered by the '
    + '"published by the institution itself on its own pages" attestation — withhold it '
    + '(sendable: false) or re-source it from the institution\'s own page');
});

test('the withheld third-party addresses record which third party they came from', () => {
  const all = Array.isArray(D.ORGS) ? D.ORGS : [];
  const withheld = all.flatMap((o) => (o.contacts || []).filter((c) => c.sendable === false));
  assert.ok(withheld.length >= 2, 'the two third-party-sourced addresses are withheld');
  for (const c of withheld) {
    assert.notEqual(c.how, 'published_plaintext',
      `${c.email} is withheld, so 'published_plaintext' would misdescribe why`);
  }
});
