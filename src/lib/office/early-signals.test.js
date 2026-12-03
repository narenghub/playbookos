// node --test src/lib/office/early-signals.test.js
//
// Fixtures are taken from the four notices assessed on 2026-12-02, because those are the cases
// that produced the requirement. A test written from imagination proves the regex compiles.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const E = require('./early-signals');

const NOW = new Date('2026-12-02T12:00:00Z');

// ── DATES ───────────────────────────────────────────────────────────────────

test('dates are read in the spellings contracting officers actually use', () => {
  assert.strictEqual(E.parseDate('due by 2026-11-30'), '2026-11-30');
  assert.strictEqual(E.parseDate('due by November 30, 2026'), '2026-11-30');
  assert.strictEqual(E.parseDate('due by 30 November 2026'), '2026-11-30');
  assert.strictEqual(E.parseDate('due by Nov. 30, 2026'), '2026-11-30');
  assert.strictEqual(E.parseDate('due by 11/30/2026'), '2026-11-30');
});

test('an unparseable date is null, not today and not a guess', () => {
  // The failure that matters: a date this cannot read must not silently become "no deadline",
  // which reads identically to "the window is open".
  assert.strictEqual(E.parseDate('due by the end of the month'), null);
  assert.strictEqual(E.parseDate(''), null);
  assert.strictEqual(E.parseDate(null), null);
  assert.strictEqual(E.parseDate('30/11/2026 is day/month and this function will not guess'), null);
});

// ── QUESTIONS DEADLINE ──────────────────────────────────────────────────────

test('DOE BSA478026: the questions window closed two weeks before the closing date', () => {
  const text = 'Offers are due 2026-12-14 at 12:00 ET. All questions must be submitted no later '
    + 'than 2026-11-30. Late questions will not be answered.';
  const r = E.questionsDeadline(text, { now: NOW });
  assert.strictEqual(r.date, '2026-11-30');
  assert.strictEqual(r.passed, true, 'on 2026-12-02 that window is shut');
  assert.match(r.evidence, /questions must be submitted/i, 'the sentence that produced it travels with it');
});

test('a questions window still open reads as open', () => {
  const r = E.questionsDeadline('Questions are due by December 20, 2026.', { now: NOW });
  assert.strictEqual(r.date, '2026-12-20');
  assert.strictEqual(r.passed, false);
});

test('a sentence that merely contains the word "question" is not a deadline', () => {
  // The cheap version of this function matches any sentence with a date and the word questions,
  // and a notice that says "direct questions to the CO" then gives the CLOSING date would report
  // the closing date as the questions deadline — moving it two weeks later than it is.
  const r = E.questionsDeadline(
    'Direct any questions to the contracting officer. Offers are due 2026-12-14.', { now: NOW });
  assert.strictEqual(r.date, null, 'no DUE cue in the questions sentence, so nothing is claimed');
  assert.strictEqual(r.passed, null, 'and "unknown" is not "open"');
});

test('no questions deadline at all is null, which is not the same as not passed', () => {
  const r = E.questionsDeadline('A plain notice with no questions provision.', { now: NOW });
  assert.deepStrictEqual(r, { date: null, evidence: null, passed: null });
});

// ── DOCUMENT ACCESS ─────────────────────────────────────────────────────────

test('W911S227U0219: attachments behind PIEE are GATED, and the portal is named', () => {
  const r = E.accessPosture({
    sourceUrl: 'https://sam.gov/opp/abc/view',
    attachments: ['https://piee.eb.mil/xhtml/unauth/solicitation/W911S227U0219.xhtml'],
  });
  assert.strictEqual(r.posture, 'gated');
  assert.strictEqual(r.portal, 'PIEE');
  assert.match(r.evidence, /piee\.eb\.mil/);
});

test('FedConnect, GSA eBuy and HHS SBCX are recognised too', () => {
  for (const [url, portal] of [
    ['https://www.fedconnect.net/FedConnect/?doc=X', 'FedConnect'],
    ['https://ebuy.gsa.gov/ebuy/rfq?id=1', 'GSA eBuy'],
    ['https://sbcx.hhs.gov/opportunity/7', 'HHS SBCX'],
  ]) {
    assert.strictEqual(E.accessPosture({ attachments: [url] }).portal, portal);
  }
});

test('NO ATTACHMENT INDEX IS "unknown", NEVER "open"', () => {
  // This is the whole finding from W911S227U0219. A notice with no retrieved attachments looks
  // exactly like one whose documents are freely available, and reporting the absence of a signal
  // as a positive signal is how a notice reads as workable until somebody tries to open it.
  const r = E.accessPosture({ sourceUrl: 'https://sam.gov/opp/abc/view', attachments: [] });
  assert.strictEqual(r.posture, 'unknown');
  assert.match(r.why, /no attachment index/);
});

test('attachments on SAM.gov itself are open', () => {
  const r = E.accessPosture({ attachments: ['https://sam.gov/api/prod/opps/v3/opportunities/resources/files/x/download'] });
  assert.strictEqual(r.posture, 'open');
});

// ── APPROVED SOURCES ────────────────────────────────────────────────────────

test('SPE4A627T188G: the three CAGE codes are extracted with the sentence', () => {
  const text = 'This item is source controlled. Approved sources are 1UHZ1 CHTC-CA-6, 1UHZ1 INTEK '
    + 'CHTC, and 1WAH6 CHTC-CA-6. Offers from other sources will not be considered.';
  const r = E.approvedSources(text);
  assert.strictEqual(r.restricted, true);
  assert.deepStrictEqual(r.cages, ['1UHZ1', '1WAH6']);
  assert.match(r.evidence, /Approved sources/i);
});

test('an unrestricted notice is not restricted, and claims no CAGEs', () => {
  const r = E.approvedSources('Full and open competition. All responsible sources may submit an offer.');
  assert.strictEqual(r.restricted, false);
  assert.deepStrictEqual(r.cages, []);
});

test('five-letter words near the cue are not mistaken for CAGE codes', () => {
  // A CAGE code is five alphanumeric characters. "ABOUT", "THESE" and "PARTS" are five letters.
  // Requiring a digit is what stops an approved-source sentence yielding four phantom suppliers.
  const r = E.approvedSources('Approved sources: these parts about which cover items only.');
  assert.strictEqual(r.restricted, true, 'the restriction itself is still reported');
  assert.deepStrictEqual(r.cages, [], 'but no CAGE codes are invented from ordinary words');
});

// ── THE WATCH LIST ──────────────────────────────────────────────────────────

test('presolicitation and sources sought are watch list; solicitations are not', () => {
  assert.strictEqual(E.isWatchList({ notice_type: 'presolicitation' }), true);
  assert.strictEqual(E.isWatchList({ notice_type: 'sources_sought' }), true);
  assert.strictEqual(E.isWatchList({ notice_type: 'solicitation' }), false);
  assert.strictEqual(E.isWatchList({ notice_type: 'combined_synopsis' }), false);
  assert.strictEqual(E.isWatchList({}), false);
  assert.strictEqual(E.isWatchList(null), false);
});

test('the watch list is decided by notice_type alone, which is why it cannot reach the bid board', () => {
  // is_biddable is GENERATED from notice_type among other things. Reading the same column means a
  // watch-list view and the bid board cannot disagree — promoting a presolicitation would require
  // writing a column the database computes, which is not possible.
  const src = require('node:fs').readFileSync(require.resolve('./early-signals'), 'utf8');
  const fn = src.match(/function isWatchList\(opp\) \{([\s\S]*?)\n\}/);
  assert.ok(fn, 'isWatchList is gone');
  assert.ok(!/is_biddable/.test(fn[1]),
    'isWatchList must not read is_biddable — it is the other half of the same fact, and reading '
    + 'both creates two places for the answer to live');
});

// ── THE COMBINED VIEW ───────────────────────────────────────────────────────

test('blockers are listed, each with the evidence that produced it', () => {
  const opp = {
    notice_type: 'presolicitation',
    source_url: 'https://sam.gov/opp/x/view',
    description: 'Questions are due no later than 2026-11-30. Approved sources are 1UHZ1 only.',
  };
  const r = E.earlySignals(opp, { now: NOW, attachments: ['https://piee.eb.mil/x'] });
  assert.strictEqual(r.isWatchList, true);
  assert.strictEqual(r.blockers.length, 3, 'closed questions window, gated documents, named sources');
  assert.ok(r.blockers.some((b) => /questions window closed on 2026-11-30/.test(b)));
  assert.ok(r.blockers.some((b) => /PIEE/.test(b)));
  assert.ok(r.blockers.some((b) => /1UHZ1/.test(b)));
  assert.match(r.whyItMatters, /last\s+point at which a qualification gap/);
});

test('a clean biddable notice produces no blockers and no watch-list framing', () => {
  const r = E.earlySignals(
    { notice_type: 'solicitation', source_url: 'https://sam.gov/opp/y/view', description: 'Full and open.' },
    { now: NOW, attachments: ['https://sam.gov/api/prod/opps/v3/opportunities/resources/files/y/download'] });
  assert.deepStrictEqual(r.blockers, []);
  assert.strictEqual(r.isWatchList, false);
  assert.strictEqual(r.whyItMatters, null);
});
