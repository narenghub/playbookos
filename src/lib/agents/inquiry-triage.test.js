// ── WHAT TRIAGE MUST NOT DO ──────────────────────────────────────────────────
//
//   node --test src/lib/agents/inquiry-triage.test.js
//
// The whole value of this module is a promise: it reads, labels and drafts, and it does not send.
// A promise in a comment is not a control, so the first test reads this module's own source and
// asserts the absence of every way Gmail can send. It is deliberately crude — a string search —
// because the thing it is defending against is somebody adding a convenience later and nobody
// noticing. The rest covers the classifier and the draft rules, where a confident wrong answer is
// the failure that matters.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const T = require('./inquiry-triage');

const RAW = fs.readFileSync(path.join(__dirname, 'inquiry-triage.js'), 'utf8');

// COMMENTS ARE STRIPPED BEFORE SCANNING. The header of the module under test explains that it
// never calls /messages/send — and the first version of this test matched that sentence and failed
// on the prose describing the rule it was enforcing. Four source-reading tests in this repository
// have now been broken the same way. Blanked rather than deleted, so line numbers in any failure
// message still line up with the file.
const SOURCE = RAW
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  .replace(/(^|[^:])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));

test('the module contains no way to send mail — asserted against its own source', () => {
  // Gmail sends through /messages/send or /drafts/send. Neither may appear.
  assert.ok(!/messages\/send/.test(SOURCE), 'a messages/send endpoint is present');
  assert.ok(!/drafts\/[^'"`]*\/send|drafts\/send/.test(SOURCE), 'a drafts send endpoint is present');
  // The mailer is the other route out. It must not be imported.
  assert.ok(!/require\(['"][^'"]*mailer['"]\)/.test(SOURCE), 'the mailer is imported');
  assert.ok(!/sendEmail|sendWhatsApp/.test(SOURCE), 'a send helper is referenced');
  // And the token must not request the send scope. A token that cannot send is a stronger
  // guarantee than code that chooses not to.
  assert.ok(!/gmailSend/.test(SOURCE), 'the gmail send scope is requested');
});

test('every category the owner asked for exists, plus spam', () => {
  assert.deepStrictEqual([...T.CATEGORIES].sort(),
    ['buyer', 'inquiry', 'rfq', 'spam', 'supplier']);
});

test('labels are namespaced so they cannot collide with an existing label', () => {
  assert.strictEqual(T.labelFor('rfq'), 'PlayNexa/rfq');
});

test('a manufacturer selling TO Abiozen is a supplier, not a buyer inquiry', () => {
  // The category most often got wrong: these messages are full of product nouns and read like
  // demand. The Dideu message that prompted this feature was the opposite case — a manufacturer
  // ASKING to buy — which is why the rule keys on the selling phrase, not on the word "supplier".
  const c = T.heuristicCategory({
    from: 'sales@example.cn',
    subject: 'Cooperation proposal',
    body: 'We are a leading manufacturer of pharmaceutical intermediates and we can supply you '
      + 'with competitive prices.',
  });
  assert.strictEqual(c, 'supplier');
});

test('an explicit quotation request is an rfq', () => {
  assert.strictEqual(T.heuristicCategory({
    from: 'purchase17@example.com',
    subject: 'Inquiry for 1KG of CAS 119838-38-9',
    body: 'Kindly quote us your best CIF price and advise the shortest lead time.',
  }), 'rfq');
});

test('a purchase order is a buyer', () => {
  assert.strictEqual(T.heuristicCategory({
    from: 'ap@customer.com', subject: 'PO 44821', body: 'Please find our purchase order attached.',
  }), 'buyer');
});

test('marketing is spam', () => {
  assert.strictEqual(T.heuristicCategory({
    from: 'growth@seoagency.com', subject: 'Guest post opportunity',
    body: 'We offer high quality backlink and guest post services. Unsubscribe here.',
  }), 'spam');
});

test('the heuristics ABSTAIN rather than guess', () => {
  // Abstaining is the correct answer most of the time. A rule set that always produces a category
  // is a rule set that mislabels, and a mislabelled message gets a confidently wrong draft.
  assert.strictEqual(T.heuristicCategory({
    from: 'dr.smith@university.edu',
    subject: 'Question',
    body: 'Do you have any experience with peptide coupling reagents?',
  }), null);
});

test('internal mail is left alone', () => {
  assert.strictEqual(T.heuristicCategory({
    from: 'manohar@adificetechnologies.com', subject: 'deploy', body: 'pushed',
  }), null);
});

test('a classifier failure leaves the message UNLABELLED, it does not default to inquiry', () => {
  // The failure mode worth preventing: an outage that silently files everything as one category
  // and drafts replies to all of it.
  return T.classify(
    { from: 'a@b.com', subject: 'hello', body: 'what do you do' },
    { claude: async () => ({ error: 'ANTHROPIC_API_KEY not configured' }) },
  ).then((r) => {
    assert.strictEqual(r.category, null);
    assert.strictEqual(r.confidence, 'failed');
  });
});

test('a category the model invents is rejected', async () => {
  const r = await T.classify(
    { from: 'a@b.com', subject: 'hello', body: 'hi' },
    { claude: async () => ({ json: { category: 'partnership', why: 'made this up' } }) },
  );
  assert.strictEqual(r.category, null, 'an unknown category was accepted');
});

test('spam is never drafted a reply', async () => {
  let called = false;
  const r = await T.draftReply({ from: 'x@y.com', subject: 'buy links', body: 'seo' }, 'spam',
    { claude: async () => { called = true; return { text: 'Dear sir' }; } });
  assert.ok(r.skip, 'a draft was produced for spam');
  assert.strictEqual(called, false, 'the model was called for spam');
});

test('a failed draft is skipped, not replaced with something invented', async () => {
  const r = await T.draftReply({ from: 'a@b.com', subject: 'q', body: 'hi' }, 'rfq',
    { claude: async () => ({ error: 'timeout' }) });
  assert.ok(r.skip);
  assert.match(r.reason, /draft failed/);
});

test('the drafting rules forbid quoting a price or a lead time', () => {
  // These are the two things a plausible-sounding draft would get wrong in a way that costs money,
  // and the two the owner has no price list to support.
  assert.match(T.DRAFTING_RULES, /NEVER state a price/);
  assert.match(T.DRAFTING_RULES, /lead time/);
  assert.match(T.DRAFTING_RULES, /100% advance payment by T\/T/);
});

test('the drafting rules forbid claiming accreditations Abiozen does not hold', () => {
  assert.match(T.DRAFTING_RULES, /Does NOT hold ISO\/IEC 17025, GLP or GCP/);
  assert.match(T.DRAFTING_RULES, /Does NOT hold FDA establishment registration/);
  assert.match(T.DRAFTING_RULES, /partner's, never Abiozen's/);
});

test('the drafting rules refuse an invented signatory', () => {
  // inquiry-agent.js signs as "Sarah Chen, Business Development Manager", who does not exist.
  // Drafts are signed by the person who will send them.
  assert.match(T.DRAFTING_RULES, /Do not invent a signatory/);
  assert.ok(!/Sarah Chen/.test(T.DRAFTING_RULES));
});

test('a reply keeps the thread: In-Reply-To and References are set', () => {
  const raw = T.buildRawReply({
    to: 'buyer@example.com', subject: 'Inquiry for 1KG', inReplyTo: '<abc@mail>',
    references: '<root@mail>', bodyTextOut: 'Hello',
  });
  const decoded = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  assert.match(decoded, /^To: buyer@example\.com$/m);
  assert.match(decoded, /^Subject: Re: Inquiry for 1KG$/m);
  assert.match(decoded, /^In-Reply-To: <abc@mail>$/m);
  assert.match(decoded, /^References: <root@mail>$/m);
});

test('a subject already starting Re: is not double-prefixed', () => {
  const raw = T.buildRawReply({ to: 'a@b.com', subject: 'Re: Quote', bodyTextOut: 'x' });
  const decoded = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  assert.match(decoded, /^Subject: Re: Quote$/m);
  assert.ok(!/Re: Re:/.test(decoded));
});

test('the body reader prefers text/plain and falls back to stripped html', () => {
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_');
  assert.strictEqual(T.bodyText({
    mimeType: 'multipart/alternative',
    parts: [
      { mimeType: 'text/html', body: { data: b64('<p>html version</p>') } },
      { mimeType: 'text/plain', body: { data: b64('plain version') } },
    ],
  }), 'plain version');

  assert.strictEqual(T.bodyText({
    mimeType: 'text/html', body: { data: b64('<p>only <b>html</b></p>') },
  }), 'only html');
});

// ── THE SELF-LOOP (4 Dec 2026) ────────────────────────────────────────────────
// Production logged checked=25 labelled=24 drafted=24 on every 15-minute run: the query did not
// exclude drafts, so each run triaged the drafts the previous run had written.
test('the mailbox query excludes drafts and sent mail', () => {
  assert.match(T.DEFAULT_QUERY, /-in:drafts/);
  assert.match(T.DEFAULT_QUERY, /-in:sent/);
});

test('a draft or a sent message is never triaged, even if the query lets one through', () => {
  assert.equal(T.isOwnMessage({ labelIds: ['DRAFT'] }), true);
  assert.equal(T.isOwnMessage({ labelIds: ['SENT', 'INBOX'] }), true);
  assert.equal(T.isOwnMessage({ labelIds: ['INBOX', 'UNREAD'] }), false);
  assert.equal(T.isOwnMessage({}), false);
});

test('every model call in this module goes through the meter', () => {
  assert.ok(/^const callClaude = \(spec\) => meteredCall\(\{ agent: 'inquiry-triage'/m.test(RAW), 'triage calls are not metered');
  assert.ok(!/require\(['"]\.\.\/llm['"]\)/.test(SOURCE), 'llm.js is still called directly');
});

// ── DRAFTS SENT UNREVIEWED (19 and 21 Dec 2026) ───────────────────────────────
// A draft claiming ISO certification and a partner's GMP and DMF went to a buyer unedited; one asking
// our own supply team to "confirm with the customer" went to them; one saying "No reply is needed"
// went to a no-reply address.
const decode = (raw) => Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
const draftWith = (text, from = 'Buyer <buyer@example.com>') => T.draftReply(
  { from, subject: 'RFQ', body: 'please quote' }, 'rfq', { claude: async () => ({ text }) });

test('the wording that reached the buyer on 19 Dec is discarded', async () => {
  const sent = 'Regarding documentation: Abiozen holds ISO 9001:2015 and ISO/IEC\n27001:2022. We do not hold GMP, GCP, GLP, or FDA/DEA registration; our\npartner manufacturer holds GMP and DMF.';
  const r = await draftWith(sent);
  assert.ok(r.skip);
  assert.match(r.reason, /unverified claim/);
});

test('claims are caught in other wordings, for Abiozen and for partners', () => {
  for (const c of ['We are ISO 9001 certified.', 'Our GMP-certified facility ships weekly.',
    'The manufacturer has a DMF on file.', 'Our partner manufacturer holds GMP and DMF.',
    'Abiozen LLC is FDA registered.', 'Our suppliers are cGMP compliant.']) {
    assert.ok(T.unverifiedClaim(c), `not caught: ${c}`);
  }
});

test('asking which documents a buyer needs is not a claim', async () => {
  for (const q of ['Which documents do you need, for example a CoA, GMP certificate or DMF?',
    'Please tell us whether DRAP requires a GMP certificate from the manufacturer.',
    'Please confirm the pharmacopoeia standard and purity.']) {
    assert.strictEqual(T.unverifiedClaim(q), null, `wrongly blocked: ${q}`);
    assert.strictEqual((await draftWith(q)).text, q);
  }
});

test('a "no reply is needed" note is never saved as a draft', async () => {
  assert.ok((await draftWith('No reply is needed.')).skip);
});

test('our own staff and no-reply senders get no draft, and no model call', async () => {
  for (const from of ['Raj U <raj@abiozen.com>', 'noreply <noreply@abiozen.com>', 'no-reply@shop.example']) {
    let called = false;
    const r = await T.draftReply({ from, subject: 'x', body: 'y' }, 'rfq',
      { claude: async () => { called = true; return { text: 'Hi' }; } });
    assert.ok(r.skip, from);
    assert.strictEqual(called, false, from);
  }
});

test('a draft carries no recipient, so Gmail cannot send it until a person addresses it', () => {
  const src = fs.readFileSync(path.join(__dirname, 'inquiry-triage.js'), 'utf8');
  const call = src.slice(src.indexOf("await gapi('/drafts'"));
  assert.ok(!/\bto:/.test(call.slice(0, call.indexOf('draftId ='))), 'the drafts call sets a recipient');
  assert.ok(!/^To:/m.test(decode(T.buildRawReply({ subject: 'RFQ', bodyTextOut: 'x' }))));
});

test('a non-ASCII subject is encoded, not sent raw', () => {
  const subject = 'Your RFQ for Cinitapride Hydrogen Tartrate (1 kg) — Abiozen LLC';
  const head = decode(T.buildRawReply({ subject, bodyTextOut: 'x' })).split('\r\n\r\n')[0];
  assert.ok(/^[\x00-\x7f]*$/.test(head), 'raw non-ASCII in the header');
  const back = [...head.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)]
    .map((m) => Buffer.from(m[1], 'base64').toString('utf8')).join('');
  assert.strictEqual(back, `Re: ${subject}`);
});

test('the drafting rules no longer tell the model to state certifications', () => {
  assert.ok(!/Holds ISO/.test(T.DRAFTING_RULES));
  assert.ok(!/300626010114/.test(T.DRAFTING_RULES));
});
