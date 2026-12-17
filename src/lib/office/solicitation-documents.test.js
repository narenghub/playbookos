// ── READING A SOLICITATION IS READING ITS ATTACHMENTS ───────────────────────
//
//   node --test src/lib/office/solicitation-documents.test.js
//
// Every fixture is real: filenames, byte counts and date phrasings taken from the twelve
// attachments retrieved by hand from SAM.gov on 2026-12-01. The assertions that matter are the
// ones about the QUESTION CUTOFF — a date that is also a deadline, also in the document, and
// three months earlier than the one that counts.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const S = require('./solicitation-documents');

const USGS_NOTICE = '39a788e82d06474b82aa030f8f5e5bda';
const NIEHS_NOTICE = '8362fcb0188340bfb4e4fb61fa8e28c9';

// The USGS resource payload, in the shape the live route returned.
const usgsPayload = {
  _embedded: {
    opportunityAttachmentList: [{
      attachments: [
        { name: 'Sol_140G0226Q0047_Amd_0005.pdf', mimeType: '.pdf', size: 208138, resourceId: '30d11b4c636f4b73ad74e4b06f4ebac1' },
        { name: 'Sol_140G0226Q0047_Amd_0004.pdf', mimeType: '.pdf', size: 208000, resourceId: 'b4e6e197234342faa2ac5df443f8a13d' },
        { name: 'Sol_140G0226Q0047_Amd_0003.pdf', mimeType: '.pdf', size: 207749, resourceId: '35a93e1acd6246ed8bfa89628350f85d' },
        { name: 'Questions_CEG_0003.pdf', mimeType: '.pdf', size: 41271, resourceId: '4501a2461acb42cd9c6bbaef12ada086' },
        { name: 'Sol_140G0226Q0047_Amd_0002.pdf', mimeType: '.pdf', size: 207807, resourceId: '9a564048f91349c69c6c9f7f08db9f8f' },
        { name: 'Sol_140G0226Q0047_Amd_0001.pdf', mimeType: '.pdf', size: 207428, resourceId: '24b4c4da593648ecb07eb2b8d11d1773' },
        { name: 'Attachement_1_Questions_and_Answers_0001.pdf', mimeType: '.pdf', size: 105890, resourceId: 'f72be32bc80a4132a5778c93a5f0e17e' },
        { name: 'Sol_140G0226Q0047.pdf', mimeType: '.pdf', size: 378732, resourceId: '8de7c428a6814286ba4a4e09ab2a1f17' },
        { name: 'B08_Attachment_A__Statement_of_Work.pdf', mimeType: '.pdf', size: 171453, resourceId: '0567096826594b21ac61ab66001a9c94' },
        { name: 'B08_Attachment_B_Pricing_Schedule.xlsx', mimeType: '.xlsx', size: 40589, resourceId: '21ce6626a94a4e059b440e3bbc2547ce' },
      ],
    }],
  },
};

// ── ROUTES ──────────────────────────────────────────────────────────────────

test('an id that is not a notice id is refused before it reaches a URL', () => {
  assert.match(S.resourceListUrl(USGS_NOTICE), new RegExp(`${USGS_NOTICE}/resources$`));
  // The failure this prevents: `undefined` concatenates into a perfectly well-formed request for
  // a different resource, which returns a 200 and somebody else's attachments.
  for (const bad of [undefined, null, '', 'undefined', '140G0226Q0047', 'xyz']) {
    assert.throws(() => S.resourceListUrl(bad), /not a 32-hex SAM.gov notice id/, String(bad));
  }
});

test('the download URL reproduces the querystring the SAM.gov UI itself sends', () => {
  // Measured working with the trailing `?&token=`. An undocumented endpoint is not the place to
  // tidy away a querystring on the assumption it is decorative.
  assert.strictEqual(
    S.resourceFileUrl('8de7c428a6814286ba4a4e09ab2a1f17'),
    'https://sam.gov/api/prod/opps/v3/opportunities/resources/files/8de7c428a6814286ba4a4e09ab2a1f17/download?&token=');
});

// ── THE DOUBLE-NESTED WRAPPER ───────────────────────────────────────────────

test('the real payload yields all ten attachments', () => {
  const { attachments, groups } = S.parseAttachmentList(usgsPayload, USGS_NOTICE);
  assert.strictEqual(groups, 1);
  assert.strictEqual(attachments.length, 10);
  assert.strictEqual(attachments[0].bytes, 208138);
  assert.strictEqual(attachments[0].extension, '.pdf');
});

test('a renamed wrapper throws instead of reporting zero attachments', () => {
  // `_embedded.attachments` reads as undefined and produces an empty list, which is
  // indistinguishable from a notice that has no attachments. "Nothing to read" and "we did not
  // read anything" are not the same finding, and only one of them is about the notice.
  assert.throws(
    () => S.parseAttachmentList({ _embedded: { attachments: [] } }, 'x'),
    /the wrapper has been renamed/);
});

test('a notice with genuinely no attachments is reported as a genuine empty', () => {
  const r = S.parseAttachmentList({ page: { totalElements: 0 } }, 'x');
  assert.deepStrictEqual(r.attachments, []);
  assert.strictEqual(r.empty_is_genuine, true);
});

test('duplicate resource ids collapse to one attachment', () => {
  const r = S.parseAttachmentList({
    _embedded: {
      opportunityAttachmentList: [
        { attachments: [{ name: 'a.pdf', resourceId: '0567096826594b21ac61ab66001a9c94' }] },
        { attachments: [{ name: 'a.pdf', resourceId: '0567096826594b21ac61ab66001a9c94' }] },
      ],
    },
  }, 'x');
  assert.strictEqual(r.attachments.length, 1);
});

// ── CLASSIFICATION, FROM THE REAL FILENAMES ─────────────────────────────────

test('every real filename classifies as what it is', () => {
  const cases = [
    ['Sol_140G0226Q0047.pdf', 'base_solicitation', null],
    ['Sol_140G0226Q0047_Amd_0005.pdf', 'amendment', 5],
    ['Sol_140G0226Q0047_Amd_0001.pdf', 'amendment', 1],
    ['B08_Attachment_A__Statement_of_Work.pdf', 'statement_of_work', null],
    ['B08_Attachment_B_Pricing_Schedule.xlsx', 'pricing_schedule', null],
    ['Questions_CEG_0003.pdf', 'qa_attachment', null],
    ['NIEHS_DNA_Sequencing_Technical_Evaluation_Criteria_2026.docx', 'evaluation_criteria', null],
    ['Combined_syn_sol PCA-NIEHS-00080.docx', 'base_solicitation', null],
  ];
  for (const [name, kind, sequence] of cases) {
    const c = S.classifyAttachment(name);
    assert.strictEqual(c.kind, kind, `${name} → ${c.kind}`);
    assert.strictEqual(c.sequence, sequence, `${name} sequence → ${c.sequence}`);
    assert.ok(S.KINDS.includes(c.kind));
  }
});

test("the agency's own misspelling still classifies as a Q&A", () => {
  // 'Attachement_1_Questions_and_Answers_0001.pdf' is the real filename on the live notice.
  // Matching only the correct spelling would have missed it.
  const c = S.classifyAttachment('Attachement_1_Questions_and_Answers_0001.pdf');
  assert.strictEqual(c.kind, 'qa_attachment');
  // And its trailing _0001 is a revision suffix, NOT an amendment sequence.
  assert.strictEqual(c.sequence, null);
});

test('a trailing _0001 on a non-amendment is not read as amendment one', () => {
  // The failure: 'Attachement_1_Questions_and_Answers_0001.pdf' read as amendment 1 would inject
  // a Q&A date into the amendment chain at governing standing.
  for (const n of ['Questions_CEG_0003.pdf', 'Attachement_1_Questions_and_Answers_0001.pdf']) {
    assert.notStrictEqual(S.classifyAttachment(n).kind, 'amendment', n);
  }
});

test('an unnumbered amendment is an amendment with no sequence', () => {
  const c = S.classifyAttachment('Solicitation_Amendment.pdf');
  assert.strictEqual(c.kind, 'amendment');
  assert.strictEqual(c.sequence, null);
});

// ── READING ORDER ───────────────────────────────────────────────────────────

test('amendments are read last and in ascending order', () => {
  const { attachments } = S.parseAttachmentList(usgsPayload, USGS_NOTICE);
  const order = S.readingOrder(attachments);

  assert.strictEqual(order[0].name, 'Sol_140G0226Q0047.pdf', 'requirements first');
  assert.strictEqual(order[1].kind, 'statement_of_work');

  const amendments = order.filter((a) => a.kind === 'amendment');
  assert.deepStrictEqual(amendments.map((a) => a.sequence), [1, 2, 3, 4, 5],
    'reading 0005 before 0004 makes the superseded date the last one seen');
  // And they are at the very end.
  assert.strictEqual(order[order.length - 1].sequence, 5);
});

// ── THE QUESTION CUTOFF IS NOT THE CLOSING DATE ─────────────────────────────

test('the question cutoff is never read as a closing date', () => {
  // THE MOST DANGEROUS NEIGHBOUR IN THE DOCUMENT. Verbatim from the USGS base solicitation. Its
  // question cutoff is 27 August and its close was 4 September; with the amendments applied, the
  // close is 11 December. Reading the first as the second reports a deadline three months gone.
  const text = 'Questions relating to this Solicitation shall be presented by e-mail to, '
    + 'yvette_sornberger@ios.doi.gov not later 5:00 P.M. Eastern time, on August 27, 2026. '
    + 'Questions should be worded to avoid disclosing quotation strategies.';
  const hits = S.findClosingDates(text);
  assert.deepStrictEqual(hits.map((h) => h.date), [],
    `question cutoff leaked through: ${JSON.stringify(hits)}`);
});

test('the base solicitation closing date is found, with its odd spacing', () => {
  // "2:30P.M." with no space is how the real document renders it.
  const text = 'Quotations are due no later than 2:30P.M. Eastern time, Sept 4, 2026, by e-mail '
    + 'to yvette_sornberger@ios.doi.gov.';
  const hits = S.findClosingDates(text, { source: 'Sol_140G0226Q0047.pdf' });
  assert.deepStrictEqual(hits.map((h) => h.date), ['2026-09-04']);
  assert.strictEqual(hits[0].source, 'Sol_140G0226Q0047.pdf');
  assert.strictEqual(hits[0].confirmed_by, null, 'machine-read is never confirmed');
});

test('all three amendment phrasings parse', () => {
  // Three real amendments, three different ways of saying the same thing.
  const cases = [
    ['Closing date will be extended to 9/18/2026.  Please see attachment', '2026-09-18'],
    ['The new closing date and time for receipt of quotations is October 23, 2026, at 2:30 PM '
      + 'Eastern Time.', '2026-10-23'],
    ['Solicitation closes December 11, 2026', '2026-12-11'],
    ['the solicitation is hereby amended to extend the solicitation closing date to November 5, '
      + '2026.', '2026-11-05'],
  ];
  for (const [text, expected] of cases) {
    const hits = S.findClosingDates(text);
    assert.deepStrictEqual(hits.map((h) => h.date), [expected], text.slice(0, 50));
  }
});

test('the NIEHS phrasing parses', () => {
  const text = 'All responses must be received by December 07, 2026 at 8:00 A.M. EST and must '
    + 'reference solicitation number 75N98027Q00090.';
  assert.deepStrictEqual(S.findClosingDates(text).map((h) => h.date), ['2026-12-07']);
});

test('period of performance and effective dates are not closing dates', () => {
  const text = 'PERIOD OF PERFORMANCE: Base 01/04/2027 - 01/03/2028. '
    + '3. EFFECTIVE DATE 11/14/2026. '
    + 'The period of performance will be updated at the time of award.';
  assert.deepStrictEqual(S.findClosingDates(text).map((h) => h.date), []);
});

test('a two-digit year is refused rather than guessed into a century', () => {
  assert.strictEqual(S.parseDateFragment('closing date 12/11/26'), null);
  assert.strictEqual(S.parseDateFragment('Solicitation closes December 11, 2026'), '2026-12-11');
});

test('a slash date is read in US order, because the form is a US federal form', () => {
  assert.strictEqual(S.parseDateFragment('extended to 9/18/2026'), '2026-09-18');
  // Not 18 September read as month 18.
  assert.strictEqual(S.parseDateFragment('extended to 18/9/2026'), null);
});

// ── THE BRIDGE TO deadline-evidence ─────────────────────────────────────────

test('extracted documents become ranked deadline sources', () => {
  const D = require('./deadline-evidence');
  const documents = [
    { name: 'Sol_140G0226Q0047.pdf', kind: 'base_solicitation', sequence: null,
      text: 'Quotations are due no later than 2:30P.M. Eastern time, Sept 4, 2026.' },
    { name: 'Sol_140G0226Q0047_Amd_0001.pdf', kind: 'amendment', sequence: 1,
      text: 'Closing date will be extended to 9/18/2026.' },
    { name: 'Sol_140G0226Q0047_Amd_0004.pdf', kind: 'amendment', sequence: 4,
      text: 'Solicitation closes December 11, 2026' },
    { name: 'Sol_140G0226Q0047_Amd_0005.pdf', kind: 'amendment', sequence: 5,
      text: 'Solicitation closes December 11, 2026.' },
  ];
  const sources = S.deadlineSources(documents);
  assert.strictEqual(sources.length, 4);
  assert.strictEqual(sources.find((s) => s.sequence === 5).date, '2026-12-11');

  // And the whole point: fed to the evidence assembler, the base date is SUPERSEDED, not a
  // conflict, and the governing date is the one amendment five states.
  const packet = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources,
    now: new Date('2026-12-01T12:00:00Z'),
  });
  assert.deepStrictEqual(packet.conflicts, []);
  assert.strictEqual(packet.governing.slice(0, 10), '2026-12-11');
  assert.strictEqual(packet.status, 'source_verified');
  // Still not biddable without a person. The chain of five amendments does not change that.
  assert.strictEqual(packet.satisfies_biddable_gate, false);
});

// ── COVERAGE ────────────────────────────────────────────────────────────────

test('a gap in the amendment chain is reported loudly', () => {
  // If 0005 is present but 0003 was never retrieved, a superseded date may be the most recent one
  // read — and the deadline shown would be wrong while looking fully evidenced.
  const attachments = [1, 2, 4, 5].map((n) => ({
    resource_id: `${n}`.repeat(32).slice(0, 32), name: `Amd_000${n}.pdf`,
    extension: '.pdf', bytes: 1000, kind: 'amendment', sequence: n,
  }));
  const cov = S.documentCoverage(attachments, attachments.map((a) => ({
    resource_id: a.resource_id, text: 'Solicitation closes December 11, 2026',
  })));
  assert.deepStrictEqual(cov.missing_amendments, [3]);
  assert.strictEqual(cov.highest_amendment, 5);
  assert.strictEqual(cov.complete, false);
  assert.match(cov.note, /superseded closing date may be the most recent one read/);
});

test('no attachments retrieved is not evidence the notice has none', () => {
  const cov = S.documentCoverage([], []);
  assert.strictEqual(cov.attachments, 0);
  assert.strictEqual(cov.complete, false);
  assert.match(cov.note, /not evidence that the notice has none/);
});

test('an extraction failure is reported per document, not as a total', () => {
  const atts = [
    { resource_id: 'a'.repeat(32), name: 'ok.pdf', extension: '.pdf', bytes: 10, kind: 'other', sequence: null },
    { resource_id: 'b'.repeat(32), name: 'scanned.pdf', extension: '.pdf', bytes: 10, kind: 'other', sequence: null },
  ];
  const cov = S.documentCoverage(atts, [
    { resource_id: 'a'.repeat(32), text: 'words' },
    { resource_id: 'b'.repeat(32), text: '', error: 'no text layer — scanned image' },
  ]);
  assert.strictEqual(cov.read, 1);
  assert.strictEqual(cov.failed.length, 1);
  assert.strictEqual(cov.failed[0].name, 'scanned.pdf');
  assert.match(cov.failed[0].reason, /no text layer/);
});

test('an oversized or unparseable attachment is not counted as readable', () => {
  assert.strictEqual(S.isReadable({ extension: '.pdf', bytes: 1000 }), true);
  assert.strictEqual(S.isReadable({ extension: '.zip', bytes: 1000 }), false);
  assert.strictEqual(S.isReadable({ extension: '.pdf', bytes: S.MAX_BYTES + 1 }), false);
  assert.strictEqual(S.isReadable(null), false);
});

// ── NO SIDE EFFECTS ─────────────────────────────────────────────────────────

test('the module reaches no network and writes nothing', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const LEX = require('../../../scripts/js-lex.js');
  const src = LEX.blankCommentsOnly(
    fs.readFileSync(path.join(__dirname, 'solicitation-documents.js'), 'utf8'));
  for (const forbidden of ['fetch(', 'INSERT', 'UPDATE ', 'DELETE', 'child_process']) {
    assert.ok(!src.includes(forbidden),
      `${forbidden} belongs in the job module, not in the pure one`);
  }
  // The route CONSTANTS are strings here; no call is made with them.
  assert.ok(src.includes('https://sam.gov/api/prod/opps/v3/'), 'the routes are declared here');
});

// ── AN EXCLUSION MUST LOOK BACKWARDS, NOT FORWARDS ──────────────────────────

test('boilerplate AFTER the closing date does not disqualify it', () => {
  // THE BUG THIS PINS LOST THREE OF THE FIVE REAL AMENDMENTS.
  //
  // Verbatim from Amendment 0005. The exclusion window originally reached 40 characters past the
  // match, and "The period of performance will be updated at the time of award" follows the
  // closing sentence in every one of these amendments. So 0003, 0004 and 0005 yielded NO date,
  // the chain terminated at 0002, and the governing deadline came out as 23 October — a date
  // already superseded, reported with every appearance of being fully evidenced.
  //
  // Every disqualifying label PRECEDES its date. Nothing in the observed set is disqualified by
  // what follows.
  const text = 'Government.\nSolicitation closes December 11, 2026.\nThe period of performance '
    + 'will be updated at\nthe time of award.\nAll other terms and conditions of the\nsolicitation '
    + 'remain unchanged.';
  assert.deepStrictEqual(S.findClosingDates(text).map((h) => h.date), ['2026-12-11'],
    'the closing date must survive the period-of-performance boilerplate that follows it');
});

test('all five real amendments and the base document yield their dates', () => {
  // The whole chain, as the extractor actually produces it. This is the measurement that matters:
  // a chain missing its last three links resolves to a superseded date and looks evidenced.
  const chain = [
    ['Quotations are due no later than 2:30P.M. Eastern time, Sept 4, 2026, by e-mail to '
      + 'yvette_sornberger@ios.doi.gov.', '2026-09-04'],
    ['corresponding answers. Closing date will be\nextended to 9/18/2026.   Please see attachment',
      '2026-09-18'],
    ['competition. The new closing date and time for\nreceipt of quotations is October 23, 2026, at'
      + '\n2:30 PM Eastern Time.\n\nThe period of performance will be updated at', '2026-10-23'],
    ['solicitation and to extend the solicitation\nclosing date to November 5, 2026.\n\nThe period '
      + 'of performance will be updated at', '2026-11-05'],
    ['Solicitation closes December 11, 2026\n\nThe period of performance will be updated at\nthe '
      + 'time of award.', '2026-12-11'],
    ['Solicitation closes December 11, 2026.\n\n\n\nThe period of performance will be updated at',
      '2026-12-11'],
  ];
  for (const [text, expected] of chain) {
    assert.deepStrictEqual(S.findClosingDates(text).map((h) => h.date), [expected],
      text.replace(/\n/g, ' ').slice(0, 60));
  }
});

test('a date whose own label disqualifies it is still refused', () => {
  // The backward window must keep working where the label sits before the date but after the
  // matched phrase — otherwise fixing the forward overreach would open the question cutoff again.
  const text = 'Response date: questions are due 5:00 P.M. Eastern time, on August 27, 2026.';
  assert.deepStrictEqual(S.findClosingDates(text).map((h) => h.date), []);
});

test('a period-of-performance date is not harvested as a closing date', () => {
  // And the forward extension must not reach past a phrase into an unrelated date.
  const text = 'Date offers due: TBD. PERIOD OF PERFORMANCE: Base 01/04/2027 - 01/03/2028.';
  assert.deepStrictEqual(S.findClosingDates(text).map((h) => h.date), []);
});

test('a question cutoff in the PREVIOUS sentence does not suppress the closing date', () => {
  // Verbatim from the NIEHS notice, both sentences. A fixed lookback reached into the first one
  // and the exclusion fired, dropping the closing date that governs the bid. A label governs the
  // date in its own sentence; reaching further back is not more careful, it is wrong in both
  // directions — over-excluding real dates while adding nothing, since a cutoff two sentences
  // away was never the date that matched.
  const text = 'Questions must be in writing and are due by Tuesday, November 24, 2026 at '
    + '8:00 A.M. EST. All responses must be received by December 07, 2026 at 8:00 A.M. EST and '
    + 'must reference solicitation number 75N98027Q00090.';
  assert.deepStrictEqual(S.findClosingDates(text).map((h) => h.date), ['2026-12-07'],
    'the closing date is 7 December; the 24 November question cutoff must not be taken either');
});

test('and the USGS question cutoff is still refused, in its own full paragraph', () => {
  const text = 'Questions relating to this Solicitation shall be presented by e-mail to, '
    + 'yvette_sornberger@ios.doi.gov not later 5:00 P.M. Eastern time, on August 27, 2026. '
    + 'Questions should be worded to avoid disclosing quotation strategies.';
  assert.deepStrictEqual(S.findClosingDates(text).map((h) => h.date), []);
});
