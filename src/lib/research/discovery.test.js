'use strict';

// Tests for the discovery detector. The polarity cases come first because they are the ones that
// decide whether this produces leads or manufactured citations: "we provide internal standards"
// and "you must provide your own internal standards" share every keyword and mean opposite things.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const D = require('./discovery');

// ── 1. THE REQUIREMENT IS DETECTED ──────────────────────────────────────────

test('the real sentence this whole thesis came from qualifies', () => {
  // Van Andel Institute's published policy, which is the best-evidenced page in the hand-built
  // set and the reason the thesis exists at all.
  const r = D.qualifyingSignal(
    'Researchers must supply their own neat chemical standards and isotopically labeled '
    + 'internal standards for targeted assays.');
  assert.equal(r.matched, true);
  assert.match(r.sentence, /isotopically labeled internal standards/);
});

test('the passive voice qualifies, because that is how a policy page words it', () => {
  const r = D.qualifyingSignal(
    'Internal standards are to be supplied by the investigator prior to sample submission.');
  assert.equal(r.matched, true);
});

test('a bulleted requirement with no full stop qualifies', () => {
  const page = [
    'Sample submission checklist',
    '  - Samples in labelled cryovials',
    '  - Users must provide deuterated standards for each analyte',
    '  - Completed submission form',
  ].join('\n');
  const r = D.qualifyingSignal(page);
  assert.equal(r.matched, true);
  assert.match(r.sentence, /deuterated standards/);
});

test('"your own" alone carries the obligation', () => {
  const r = D.qualifyingSignal('Please bring your own authentic standards for quantitation.');
  assert.equal(r.matched, true);
});

// ── 2. POLARITY: THE FACILITY ALREADY SUPPLIES THEM ─────────────────────────

test('a core that PROVIDES standards is not a lead', () => {
  const r = D.qualifyingSignal(
    'We provide all internal standards required for the assay, so users need not supply them.');
  assert.equal(r.matched, false);
  // No obligation on the requester ever matched here — "need NOT supply" is not an obligation —
  // so this is an ordinary miss rather than a suppression. Asserting suppressedBy here was my
  // error: the sentence never reached the polarity check. The outcome is identical and correct.
  assert.equal(r.suppressedBy, null);
});

test('a sentence carrying BOTH a requirement and a provides-phrase is suppressed, with the reason', () => {
  // This is the shape the polarity check exists for: one sentence, a standards noun, a real
  // obligation on the investigator, and the facility saying it supplies them.
  const r = D.qualifyingSignal(
    'Investigators must provide a sample manifest, and the facility provides the isotopically '
    + 'labelled internal standards for every targeted panel.');
  assert.equal(r.matched, false);
  assert.ok(r.suppressedBy, 'rejected silently — the reason is the useful part');
  assert.match(r.suppressedBy, /facility provides/);
});

test('an inclusion in the price is the opposite of a requirement', () => {
  const r = D.qualifyingSignal(
    'Reference standards must be prepared fresh and are included in the cost of the analysis.');
  assert.equal(r.matched, false);
});

test('the facility phrased as the center, not as "we", is also not a lead', () => {
  const r = D.qualifyingSignal(
    'The Metabolomics Core provides isotopically labelled internal standards; investigators should '
    + 'provide sample metadata only.');
  // The standards sentence is suppressed. The second clause is about metadata, not standards, so
  // nothing else in the text can qualify it.
  assert.equal(r.matched, false);
});

// ── 3. SENTENCE SCOPING, WHICH IS WHY POLARITY WORKS AT ALL ─────────────────

test('a provides-phrase elsewhere on the page does not cancel a real requirement', () => {
  const page = 'We provide columns, solvents and consumables for all submitted runs.\n'
    + 'Investigators must supply their own isotopically labeled internal standards.';
  const r = D.qualifyingSignal(page);
  assert.equal(r.matched, true, 'an unrelated provides-sentence suppressed a genuine requirement');
  assert.match(r.sentence, /Investigators must supply/);
  assert.doesNotMatch(r.sentence, /columns/);
});

test('and a requirement elsewhere does not rescue a provides-page', () => {
  // The obligation here is about the FORM, not about standards. Nothing should qualify.
  const page = 'The facility provides internal standards for every targeted panel.\n'
    + 'Users must provide a completed submission form.';
  assert.equal(D.qualifyingSignal(page).matched, false);
});

// ── 4. THE NEAR MISSES, EACH OF WHICH A KEYWORD MATCHER WOULD FILE ──────────

test('a standards noun with no obligation does not qualify', () => {
  assert.equal(D.qualifyingSignal(
    'Our panel uses isotopically labelled internal standards throughout.').matched, false);
});

test('an obligation with no standards noun does not qualify', () => {
  assert.equal(D.qualifyingSignal(
    'Users must provide their own sample tubes and a completed requisition.').matched, false);
});

test('empty, null and non-string input do not qualify and do not throw', () => {
  for (const v of ['', null, undefined, 0, {}, []]) {
    assert.equal(D.qualifyingSignal(v).matched, false);
  }
});

test('a long page returns a citation bounded to 400 characters', () => {
  const pad = 'x'.repeat(5000);
  const r = D.qualifyingSignal(`Users must provide their own internal standards ${pad}`);
  assert.equal(r.matched, true);
  assert.ok(r.sentence.length <= 400, `citation was ${r.sentence.length} characters`);
});

// ── 5. THE VOCABULARY ITSELF, SO IT CANNOT BE QUIETLY WIDENED ───────────────

test('every pattern set is non-empty and case-insensitive', () => {
  for (const [name, set] of [['STANDARD_NOUNS', D.STANDARD_NOUNS],
    ['USER_SUPPLIES', D.USER_SUPPLIES], ['FACILITY_SUPPLIES', D.FACILITY_SUPPLIES]]) {
    assert.ok(set.length > 0, `${name} is empty`);
    for (const re of set) {
      assert.ok(re instanceof RegExp, `${name} holds a non-regex`);
      assert.ok(re.flags.includes('i'), `${name} has a case-sensitive pattern: ${re}`);
    }
  }
});

test('both spellings of labelled are covered, so non-US facilities are not silently missed', () => {
  assert.equal(D.qualifyingSignal('Users must supply isotopically labelled internal standards.').matched, true);
  assert.equal(D.qualifyingSignal('Users must supply isotopically labeled internal standards.').matched, true);
});

// ── 6. ONE HOP, SAME HOST, CAPPED ──────────────────────────────────────────

const DIRECTORY = `
  <a href="/cores/metabolomics">Metabolomics Core</a>
  <a href="/cores/proteomics/">Proteomics Shared Resource</a>
  <a href="https://other-university.edu/cores/metabolomics">A different institution</a>
  <a href="/about/news">News</a>
  <a href="/cores/handbook.pdf">Core handbook (PDF)</a>
  <a href="mailto:core@example.edu">Email the core</a>
  <a href="/cores/metabolomics#staff">Metabolomics Core staff anchor</a>
`;

test('only same-host facility-looking links survive', () => {
  const links = D.candidateFacilityLinks(DIRECTORY, 'https://example.edu/cores/');
  assert.ok(links.includes('https://example.edu/cores/metabolomics'));
  assert.ok(links.includes('https://example.edu/cores/proteomics/'));
  assert.ok(!links.some((l) => /other-university/.test(l)), 'followed a link off-host');
  assert.ok(!links.some((l) => /\.pdf/.test(l)), 'queued a PDF it cannot read');
  assert.ok(!links.some((l) => /^mailto:/.test(l)));
  assert.ok(!links.some((l) => /\/about\/news/.test(l)), 'queued a news page');
});

test('a fragment is not a second page', () => {
  const links = D.candidateFacilityLinks(DIRECTORY, 'https://example.edu/cores/');
  assert.equal(links.filter((l) => l === 'https://example.edu/cores/metabolomics').length, 1);
});

test('the page it was found on is never queued as its own child', () => {
  const html = '<a href="/cores/">Core facilities</a><a href="/cores/metabolomics">Metabolomics Core</a>';
  const links = D.candidateFacilityLinks(html, 'https://example.edu/cores/');
  assert.ok(!links.includes('https://example.edu/cores/'));
});

test('the cap holds even on a page of a thousand facility links', () => {
  const many = Array.from({ length: 1000 }, (_, i) => `<a href="/cores/metabolomics-${i}">Core ${i}</a>`).join('');
  assert.equal(D.candidateFacilityLinks(many, 'https://example.edu/cores/', { max: 25 }).length, 25);
});

test('an unparseable base URL yields nothing rather than throwing', () => {
  assert.deepEqual(D.candidateFacilityLinks(DIRECTORY, 'not a url'), []);
});

// ── 7. THE PLANNER, WHOSE REFUSALS MUST BE READABLE ─────────────────────────

test('a full pipeline does not run, and the reason names both numbers', () => {
  const p = D.planDiscovery({ depth: 40, threshold: 25, remainingCalls: 100 });
  assert.equal(p.shouldRun, false);
  assert.equal(p.pageBudget, 0);
  assert.match(p.because, /40/);
  assert.match(p.because, /25/);
});

test('depth exactly at the threshold does not run — the threshold is a floor, not a target', () => {
  assert.equal(D.planDiscovery({ depth: 25, threshold: 25, remainingCalls: 100 }).shouldRun, false);
});

test('a depleted pipeline runs, bounded by the page cap', () => {
  const p = D.planDiscovery({ depth: 0, threshold: 25, remainingCalls: 1000 });
  assert.equal(p.shouldRun, true);
  assert.equal(p.pageBudget, D.MAX_PAGES_PER_RUN);
});

test('a nearly-spent budget bounds the run below the page cap', () => {
  const p = D.planDiscovery({ depth: 0, threshold: 25, remainingCalls: 3 });
  assert.equal(p.shouldRun, true);
  assert.equal(p.pageBudget, 3);
});

test('a spent budget refuses even with an empty pipeline', () => {
  const p = D.planDiscovery({ depth: 0, threshold: 25, remainingCalls: 0 });
  assert.equal(p.shouldRun, false);
  assert.match(p.because, /budget/);
});

test('an unpublished ceiling is metered-but-uncapped, and the page cap still binds', () => {
  const p = D.planDiscovery({ depth: 0, threshold: 25, remainingCalls: null });
  assert.equal(p.shouldRun, true);
  assert.equal(p.pageBudget, D.MAX_PAGES_PER_RUN, 'a null ceiling read as unlimited pages');
});

test('an unknown depth refuses rather than treating it as zero', () => {
  // Zero would be the dangerous default: "we could not measure the pipeline" would become "the
  // pipeline is empty, read everything".
  for (const depth of [NaN, undefined, null, -1, 'lots']) {
    const p = D.planDiscovery({ depth, remainingCalls: 100 });
    assert.equal(p.shouldRun, false, `depth ${String(depth)} planned a run`);
    assert.match(p.because, /unknown/);
  }
});

test('every refusal carries a reason, because a bare false is indistinguishable from a bug', () => {
  const refusals = [
    D.planDiscovery({ depth: 99, remainingCalls: 10 }),
    D.planDiscovery({ depth: 0, remainingCalls: 0 }),
    D.planDiscovery({ depth: NaN, remainingCalls: 10 }),
  ];
  for (const r of refusals) {
    assert.equal(r.shouldRun, false);
    assert.ok(r.because && r.because.length > 10, `thin reason: ${r.because}`);
  }
});

// ── 8. THE REAL CORPUS ──────────────────────────────────────────────────────
//
// Sentences read from the live pages the hand-built set came from, on 2026-12-13. These are the
// reason the detector was widened at all: the first version, written from imagined wordings,
// MISSED three of the four genuine requirements and would have reported a clean sweep.
//
// Each row is a published sentence and the strength it must be filed under. A future widening that
// makes the weak rows match, or a tightening that makes the strong rows miss, has to break one of
// these to get through.

const CORPUS = [
  // ── requirement: the customer supplies or pays ──
  ['requirement', 'UMass Chan rate page',
    'For quantitative metabolomics we require our customers to provide standards.'],
  ['requirement', 'University of Michigan',
    'Extra charges may be necessary for purchasing project-specific isotope-labelled internal standards.'],
  ['requirement', 'Mount Sinai Dean\'s CoRE',
    'Method development uses researcher-provided standards for absolute quantitation.'],
  ['requirement', 'Van Andel Institute',
    'Researchers must supply their own neat chemical standards and isotopically labeled internal standards.'],

  // ── use only: the core consumes standards, and says nothing about who buys ──
  ['use', 'UNC MAP Core',
    'Heavy labeled metabolites/lipids are used as internal standards for normalization and/or quantification.'],
  ['use', 'Columbia Biomarkers Core',
    'Quantitation uses stable isotope labelled internal standards (13C, 2H) and external reference standards.'],

  // ── neither ──
  ['none', 'UMass Chan rates inclusion',
    'Rates include the cost of extraction reagents, our typical internal standard mix, and LC-MS vials.'],
  ['none', 'governance sense of the word',
    'All work must comply with institutional safety standards of practice.'],
  ['none', 'governance sense, with a supply verb in front of it',
    'The laboratory must provide standards of care consistent with ISO guidance.'],
];

for (const [strength, who, sentence] of CORPUS) {
  test(`real page — ${who} files as ${strength}`, () => {
    const req = D.qualifyingSignal(sentence);
    const use = D.standardsUseSignal(sentence);
    const got = req.matched ? 'requirement' : (use.matched ? 'use' : 'none');
    assert.equal(got, strength, `filed as ${got}: ${sentence}`);
    if (strength === 'requirement') assert.ok(req.sentence, 'matched without a citation');
  });
}

test('the two strengths are mutually exclusive on every corpus sentence', () => {
  // A page cannot be filed under both, or a caller would record whichever it checked first.
  for (const [, who, sentence] of CORPUS) {
    const both = D.qualifyingSignal(sentence).matched && D.standardsUseSignal(sentence).matched;
    assert.equal(both, false, `${who} matched both strengths`);
  }
});

test('the basis codes the detector hands out are the ones the dataset uses', () => {
  // Two files spelling the same category differently is how a vocabulary drifts apart.
  const dataset = require('./first20-dataset');
  const used = new Set(dataset.ORGS.map((o) => o.basis));
  assert.ok(used.has(D.BASIS_FOR.requirement), 'dataset does not use the requirement code');
  assert.ok(used.has(D.BASIS_FOR.use), 'dataset does not use the standards-use code');
});

test('a zero page budget does not plan a run — it would reach reserveCalls as a throw', () => {
  // Found by check-discovery-run-db.js, not by reading this function: in isolation
  // {shouldRun: true, pageBudget: 0} looks merely redundant, and in the runner it crashed the
  // scheduled firing because reserveCalls refuses a non-positive n by throwing.
  const p = D.planDiscovery({ depth: 0, threshold: 25, remainingCalls: 100, maxPages: 0 });
  assert.equal(p.shouldRun, false);
  assert.equal(p.pageBudget, 0);
  assert.match(p.because, /page budget is 0/);
});

test('every planned run has a budget of at least one page', () => {
  // The property, rather than the one case: no input may yield shouldRun with nothing to spend.
  for (const depth of [0, 1, 12, 24]) {
    for (const remainingCalls of [null, 1, 5, 100]) {
      for (const maxPages of [0, 1, 12]) {
        const p = D.planDiscovery({ depth, threshold: 25, remainingCalls, maxPages });
        if (p.shouldRun) {
          assert.ok(p.pageBudget >= 1,
            `planned a run with budget ${p.pageBudget} (depth=${depth} remaining=${remainingCalls} max=${maxPages})`);
        }
      }
    }
  }
});
