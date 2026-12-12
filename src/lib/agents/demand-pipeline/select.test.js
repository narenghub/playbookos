// Demand pipeline selection — the decision rule, tested where being wrong costs money.
//
// decideOrgMatch is the one place in this feature where a wrong answer is not a crash
// but a quiet error: four Apollo credits spent on the wrong company, real strangers
// written into research_contacts, and a personalised email drafted to them. The
// external-email HOLD is what stops that draft going out. It is not what stops the
// CRM being wrong. So the tests that matter here are the ones asserting it REFUSES.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { rankStudies, decideOrgMatch, pitchScore, CATALOG_WEIGHT, SOURCING_WEIGHT } =
  require('./select');

const org = (name, extra = {}) => ({
  apollo_org_id: 'apollo-' + name.toLowerCase().replace(/\W+/g, '-'),
  name, primary_domain: name.toLowerCase().replace(/\W+/g, '') + '.com', ...extra,
});

// ── pitchScore ───────────────────────────────────────────────────────────────

test('a catalog match outweighs a sourcing opportunity, it is not merely counted', () => {
  const one = pitchScore([{ catalog_match_status: 'catalog_match' }]);
  const two = pitchScore([{ catalog_match_status: 'sourcing_opportunity' }, { catalog_match_status: 'sourcing_opportunity' }]);
  assert.equal(one, CATALOG_WEIGHT);
  assert.equal(two, SOURCING_WEIGHT * 2);
  assert.ok(one > two, 'one molecule we actually supply beats two we would have to go and find');
});

test("'unknown' is not a pitch", () => {
  assert.equal(pitchScore([{ catalog_match_status: 'unknown' }]), 0);
  assert.equal(pitchScore([{}, null, undefined]), 0);
  assert.equal(pitchScore(null), 0);
});

// ── rankStudies ──────────────────────────────────────────────────────────────

test('a study with nothing pitchable is dropped, not ranked last', () => {
  const out = rankStudies([
    { id: 'a', molecules: [{ catalog_match_status: 'unknown' }] },
    { id: 'b', molecules: [{ catalog_match_status: 'catalog_match' }] },
  ]);
  assert.deepEqual(out.map((s) => s.id), ['b'],
    'spending Apollo credits to find contacts for a study we cannot pitch buys nothing');
});

test('ranks by commercial weight, then confidence, then recency', () => {
  const out = rankStudies([
    { id: 'low', molecules: [{ catalog_match_status: 'sourcing_opportunity' }], classification_confidence: 0.9, last_update_post_date: '2026-12-01' },
    { id: 'high', molecules: [{ catalog_match_status: 'catalog_match' }], classification_confidence: 0.4, last_update_post_date: '2020-01-01' },
  ]);
  assert.deepEqual(out.map((s) => s.id), ['high', 'low'], 'weight dominates confidence and recency');
});

test('among equals, the more recently updated trial wins — a live buying signal', () => {
  const mol = [{ catalog_match_status: 'catalog_match' }];
  const out = rankStudies([
    { id: 'stale', molecules: mol, classification_confidence: 0.8, last_update_post_date: '2021-06-01' },
    { id: 'fresh', molecules: mol, classification_confidence: 0.8, last_update_post_date: '2026-12-05' },
  ]);
  assert.deepEqual(out.map((s) => s.id), ['fresh', 'stale']);
});

test('a missing date sorts last rather than winning a descending compare', () => {
  // '' > any real date would be false, but the bug to guard is the reverse: a null
  // date becoming '' and beating '2026-12-05' through a careless comparator.
  const mol = [{ catalog_match_status: 'catalog_match' }];
  const out = rankStudies([
    { id: 'nodate', molecules: mol, classification_confidence: 0.8, last_update_post_date: null },
    { id: 'dated', molecules: mol, classification_confidence: 0.8, last_update_post_date: '2026-12-05' },
  ]);
  assert.deepEqual(out.map((s) => s.id), ['dated', 'nodate']);
});

test('a null confidence does not become a real zero that outranks a genuine 0', () => {
  // Number(null) === 0, so a careless num() would make these indistinguishable.
  const mol = [{ catalog_match_status: 'catalog_match' }];
  const out = rankStudies([
    { id: 'nullconf', molecules: mol, classification_confidence: null, last_update_post_date: '2026-12-01' },
    { id: 'realconf', molecules: mol, classification_confidence: 0.5, last_update_post_date: '2026-12-01' },
  ]);
  assert.deepEqual(out.map((s) => s.id), ['realconf', 'nullconf']);
});

test('a confidence that arrives as a numeric string is real signal, not discarded', () => {
  // node-postgres returns some numeric column types as strings. Rejecting every
  // string would flatten this study to "no confidence" and lose the ordering.
  const mol = [{ catalog_match_status: 'catalog_match' }];
  const out = rankStudies([
    { id: 'mid', molecules: mol, classification_confidence: 0.5, last_update_post_date: '2026-12-01' },
    { id: 'strstrong', molecules: mol, classification_confidence: '0.9', last_update_post_date: '2026-12-01' },
  ]);
  assert.deepEqual(out.map((s) => s.id), ['strstrong', 'mid']);
});

test('a non-numeric confidence does not put NaN in the comparator', () => {
  // NaN is not caught by `?? 0`, and a comparator returning NaN makes the sort order
  // implementation-defined — the ranking would quietly stop ranking. The junk study
  // is listed FIRST so a comparator that no-ops leaves it wrongly in front.
  const mol = [{ catalog_match_status: 'catalog_match' }];
  const out = rankStudies([
    { id: 'junk', molecules: mol, classification_confidence: 'high-ish', last_update_post_date: '2026-12-01' },
    { id: 'real', molecules: mol, classification_confidence: 0.5, last_update_post_date: '2026-12-01' },
  ]);
  assert.deepEqual(out.map((s) => s.id), ['real', 'junk']);
});

test('ordering is deterministic for fully tied studies, and the input is not mutated', () => {
  const mol = [{ catalog_match_status: 'catalog_match' }];
  const input = [
    { id: 'zz', molecules: mol, classification_confidence: 0.5, last_update_post_date: '2026-12-01' },
    { id: 'aa', molecules: mol, classification_confidence: 0.5, last_update_post_date: '2026-12-01' },
  ];
  const first = rankStudies(input).map((s) => s.id);
  const second = rankStudies(input).map((s) => s.id);
  assert.deepEqual(first, second, 'two shifts must work the same study, not race on ordering');
  assert.deepEqual(input.map((s) => s.id), ['zz', 'aa'], 'rankStudies must not sort the caller array in place');
});

test('a row with no id is dropped — it cannot be claimed or persisted', () => {
  assert.equal(rankStudies([{ molecules: [{ catalog_match_status: 'catalog_match' }] }]).length, 0);
});

// ── decideOrgMatch — AUTO ────────────────────────────────────────────────────

test('one candidate whose name agrees exactly, with a domain, resolves automatically', () => {
  const d = decideOrgMatch('Alnylam Pharmaceuticals Inc.', [org('Alnylam Pharmaceuticals')]);
  assert.equal(d.decision, 'auto');
  assert.equal(d.reason, 'unique_exact_name_match_with_domain');
  assert.equal(d.org.apollo_org_id, 'apollo-alnylam-pharmaceuticals');
});

test('the agreement test is against the SPONSOR, not the truncated fallback query', () => {
  // findOrgCandidates falls back to the first token when the full name returns 0, so
  // the query that produced this candidate was "alnylam". Comparing the candidate to
  // the QUERY would reject the very case the fallback exists to rescue.
  const d = decideOrgMatch('Alnylam Pharmaceuticals', [org('Alnylam Pharmaceuticals')]);
  assert.equal(d.decision, 'auto', 'the sponsor and the candidate agree even though the query was shorter');
});

test('one exact match among several near-misses still resolves', () => {
  const d = decideOrgMatch('Pfizer', [
    org('Pfizer Ventures'), org('Pfizer'), org('Pfizer Animal Health'),
  ]);
  assert.equal(d.decision, 'auto');
  assert.equal(d.org.name, 'Pfizer');
  assert.equal(d.exact_matches, 1);
  assert.equal(d.candidates, 3, 'the queue/auto counters report what was actually considered');
});

test('the normalized name is passed through so the column stops being written null', () => {
  const d = decideOrgMatch('Vertex Pharmaceuticals', [org('Vertex Pharmaceuticals')]);
  assert.equal(d.org.normalized_name, 'vertex pharmaceuticals');
});

// ── decideOrgMatch — QUEUE (the half that protects the CRM) ──────────────────

test('no candidates queues for a human-typed domain instead of inventing one', () => {
  const d = decideOrgMatch('Obscure Biotech', []);
  assert.equal(d.decision, 'queue');
  assert.equal(d.reason, 'no_candidates');
  assert.equal(d.org, null);
});

test('the first candidate is NEVER taken when no name agrees', () => {
  const d = decideOrgMatch('Genentech', [org('Genentech Foundation'), org('Gene Logic')]);
  assert.equal(d.decision, 'queue');
  assert.equal(d.reason, 'no_exact_name_match');
  assert.equal(d.org, null,
    'taking candidate[0] here would enrich the Genentech Foundation and email its staff about APIs');
});

test('two candidates that both agree is genuine ambiguity, so a person decides', () => {
  const d = decideOrgMatch('Bayer', [
    org('Bayer', { apollo_org_id: 'apollo-bayer-ag' }),
    org('Bayer', { apollo_org_id: 'apollo-bayer-us' }),
  ]);
  assert.equal(d.decision, 'queue');
  assert.equal(d.reason, 'ambiguous_exact_matches');
  assert.equal(d.exact_matches, 2);
  assert.equal(d.org, null, 'a parent and its subsidiary are not interchangeable to a seller');
});

test('an exact match with no domain is queued — nothing corroborates it', () => {
  const d = decideOrgMatch('Shadow Labs', [{ apollo_org_id: 'x', name: 'Shadow Labs', primary_domain: null }]);
  assert.equal(d.decision, 'queue');
  assert.equal(d.reason, 'exact_match_without_domain');
});

test('an empty sponsor name queues rather than matching everything', () => {
  for (const name of [null, undefined, '', '   ', ',,,']) {
    const d = decideOrgMatch(name, [org('Something')]);
    assert.equal(d.decision, 'queue', `sponsor ${JSON.stringify(name)} must not auto-resolve`);
    assert.equal(d.reason, 'no_sponsor_name');
  }
});

test('a candidate with no apollo_org_id is not a candidate — it cannot be persisted', () => {
  const d = decideOrgMatch('Moderna', [{ name: 'Moderna', primary_domain: 'moderna.com' }]);
  assert.equal(d.decision, 'queue');
  assert.equal(d.reason, 'no_candidates', 'filtered out before counting, so this reads as nothing came back');
});

test('candidates that is not an array is handled, not thrown on', () => {
  for (const bad of [null, undefined, 'nope', 42, {}]) {
    const d = decideOrgMatch('Pfizer', bad);
    assert.equal(d.decision, 'queue');
  }
});

test('a legal-suffix difference is agreement, a different company is not', () => {
  assert.equal(decideOrgMatch('Novartis AG', [org('Novartis')]).decision, 'auto');
  assert.equal(decideOrgMatch('Novartis AG', [org('Novartis Institutes')]).decision, 'queue');
});
