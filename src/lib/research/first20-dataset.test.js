'use strict';

// The drafts are outbound commercial content under an explicit owner directive: 70–100 words, one
// commercial question, the approved sourcing positioning, and none of the claims the capability
// registry cannot support. Every one of those is asserted here rather than trusted, because the
// first version of these drafts claimed "we synthesise it to order", "we make it" and "we also run
// analytical testing" — and read perfectly well while doing it.

const test = require('node:test');
const assert = require('node:assert');
const D = require('./first20-dataset');

const words = (s) => s.trim().split(/\s+/).length;

// Substring matching would fire on "isotopically" for "iso" and "Dear" for "dea", which is how the
// first scan of these drafts produced three false positives. Word boundaries, and phrases where the
// single word is legitimate in the recipient's own context.
const FORBIDDEN = [
  /\bavailable\b/i, /\bin stock\b/i, /\binventory\b/i, /\bmanufactur/i, /\bGMP\b/i,
  /\baccredited\b/i, /\bISO\b/, /\bturnaround\b/i, /\bguarantee/i, /\bper kg\b/i,
  /\b99%/, /\bpurity\b/i, /\bwe carry\b/i, /\bwe hold\b/i, /\bwe stock\b/i,
  /\bdiscount\b/i, /\bbelow market\b/i, /\bminimum order\b/i,
];

test('every draft body is 70–100 words', () => {
  for (const o of D.sendable()) {
    const n = words(o.draft.body);
    assert.ok(n >= 70 && n <= 100, `${o.key}: ${n} words, outside 70–100`);
  }
});

test('every draft asks exactly one question', () => {
  for (const o of D.sendable()) {
    const n = (o.draft.body.match(/\?/g) || []).length;
    assert.strictEqual(n, 1, `${o.key}: ${n} question marks, expected exactly 1`);
  }
});

test('no draft makes a claim the capability registry cannot support', () => {
  for (const o of D.sendable()) {
    for (const re of FORBIDDEN) {
      assert.ok(!re.test(o.draft.body), `${o.key}: draft matches forbidden claim ${re}`);
    }
  }
});

test('every draft carries the approved sourcing positioning and the Director signature', () => {
  for (const o of D.sendable()) {
    assert.match(o.draft.body, /US-based scientific sourcing/, `${o.key}: missing the approved positioning`);
    assert.match(o.draft.body, /Naren B, Director, Abiozen LLC/, `${o.key}: missing the Director signature`);
  }
});

test('the footer carries the Chicago address, the website and a permanent opt-out', () => {
  // Chicago, not Buffalo Grove: Buffalo Grove is the laboratory in development, and putting it on
  // outbound mail implies an operational facility.
  assert.match(D.FOOTER, /155 N Michigan Ave, Suite 334, Chicago, IL 60601/);
  assert.match(D.FOOTER, /abiozen\.com/);
  assert.match(D.FOOTER, /Reply STOP/);
  assert.ok(!/Buffalo Grove/.test(D.FOOTER), 'the footer names Buffalo Grove, which reads as an operational laboratory');
});

test('the campaign cannot exceed the authorized attempt limit', () => {
  const attempts = D.sendable().length * D.CAMPAIGN.maxTouchesPerRecipient;
  assert.ok(attempts <= D.CAMPAIGN.maxTotal,
    `${D.sendable().length} recipients × ${D.CAMPAIGN.maxTouchesPerRecipient} touches = ${attempts}, over the cap of ${D.CAMPAIGN.maxTotal}`);
});

test('a held organisation has no address and no draft', () => {
  // The institution did not publish these addresses; they were only obtainable by decoding an
  // obfuscated link. Seeding one would make it indistinguishable from the fourteen that were
  // published in plain text, which is the small untruth that later reads as a verified contact.
  for (const o of D.heldOrgs()) {
    assert.ok(!o.draft, `${o.key}: a held organisation must not carry a draft`);
    for (const c of o.contacts) {
      assert.strictEqual(c.email, null, `${o.key}: a held organisation must not carry an address`);
      assert.strictEqual(c.sendable, false, `${o.key}: a held contact must not be sendable`);
    }
  }
});

test('every sendable organisation has exactly one sendable contact, and the draft goes to it', () => {
  // Two sendable contacts at one organisation would mean two of the twenty attempts spent on the
  // same institution without that being a decision anybody made.
  for (const o of D.sendable()) {
    const s = o.contacts.filter((c) => c.sendable);
    assert.strictEqual(s.length, 1, `${o.key}: ${s.length} sendable contacts, expected 1`);
    assert.strictEqual(o.draft.to, s[0].email, `${o.key}: the draft is addressed to someone other than the sendable contact`);
  }
});

test('every organisation carries its source URL and a requirement basis', () => {
  for (const o of D.ORGS) {
    assert.match(o.source, /^https:\/\//, `${o.key}: no source URL`);
    assert.ok(BASES.includes(o.basis), `${o.key}: unknown requirement basis ${o.basis}`);
    assert.ok(o.relevance && o.relevance.length > 40, `${o.key}: no commercial relevance recorded`);
  }
});

// `stated_on_source_page` used to cover both of the first two codes below, which let five rows
// whose pages merely state that standards are USED carry the same label as four whose pages state
// the customer supplies them. Re-checking the live pages found it. The codes are now distinct and
// this test stops them merging back.
const BASES = [
  'requirement_stated_on_page',        // the page states the CUSTOMER supplies or pays
  'standards_use_stated_on_page',      // the page states standards are USED; who buys is inferred
  'inferred_from_published_services',
  'segment_fit_only',
];

test('the strongest basis is claimed only where the recorded evidence is about SUPPLY', () => {
  // The guard against the exact drift that was just corrected: a row may claim a published
  // requirement only if its own relevance text says somebody provides, supplies or purchases.
  // A relevance that only says standards are "used" cannot carry this code.
  const SUPPLY = /\b(?:provide[ds]?|providing|suppl(?:y|ies|ied)|purchas(?:e|ed|ing)|must supply|bring)\b/i;
  for (const o of D.ORGS) {
    if (o.basis !== 'requirement_stated_on_page') continue;
    assert.match(o.relevance, SUPPLY,
      `${o.key}: claims a published requirement but its evidence does not mention supply`);
  }
});

test('the counts in the header are the counts in the data', () => {
  // A summary line drifting from the rows underneath it is how the original overclaim survived.
  const n = {};
  for (const o of D.ORGS) n[o.basis] = (n[o.basis] || 0) + 1;
  assert.deepEqual(n, {
    requirement_stated_on_page: 4,
    standards_use_stated_on_page: 5,
    inferred_from_published_services: 4,
    segment_fit_only: 1,
  });
});

test('a contact is sendable only if the institution published its address in plain text', () => {
  for (const o of D.ORGS) {
    for (const c of o.contacts) {
      if (!c.sendable) continue;
      assert.match(c.how, /^published_plaintext/, `${o.key}: ${c.email} is sendable but its address was ${c.how}`);
    }
  }
});

test('the contact disposition is exactly what the header claims', () => {
  // Owner directive 2026-12-13 item 3 asked for the disposition of the contacts that are not
  // imported. The header states it; this asserts it, so a later edit cannot move a contact between
  // categories and leave the explanation describing the old shape.
  const all = D.ORGS.reduce((n, o) => n + o.contacts.length, 0);
  const written = D.seedableContacts().length;
  const withheld = D.ORGS.flatMap((o) => o.contacts)
    .filter((c) => !/^published_plaintext/.test(c.how));
  const recipients = D.ORGS.reduce((n, o) => n + o.contacts.filter((c) => c.sendable).length, 0);

  assert.equal(all, 20, 'the dataset no longer holds 20 contacts');
  assert.equal(written, 16, 'the import no longer writes 16 contacts');
  assert.equal(withheld.length, 4, 'the withheld count changed');
  assert.equal(recipients, 10, 'the campaign recipient count changed');
  assert.equal(written + withheld.length, all, 'written + withheld must account for every contact');

  // Every withheld contact must say WHY, in its own row, rather than being absent for a reason that
  // lives only in a comment.
  for (const c of withheld) {
    assert.match(c.how, /NOT_SEEDED|not_published/,
      `a contact is withheld without recording why: ${c.email || c.name}`);
    assert.equal(c.sendable, false, `a withheld contact is marked sendable: ${c.name}`);
  }
});

test('a withheld contact is never addressed by a draft', () => {
  // The guard that matters: the four withheld addresses are withheld because the institution did not
  // publish them. A draft addressed to one would undo that decision silently.
  const withheldEmails = new Set(D.ORGS.flatMap((o) => o.contacts)
    .filter((c) => !/^published_plaintext/.test(c.how))
    .map((c) => c.email).filter(Boolean));
  for (const o of D.ORGS) {
    if (!o.draft) continue;
    assert.ok(!withheldEmails.has(o.draft.to),
      `${o.key}: the draft is addressed to a contact whose address was never published`);
  }
});
