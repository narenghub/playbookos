// node --test src/lib/office/business-scope.test.js
//
// The assertion that matters is the one the relevance engine cannot make: a research funding
// announcement and a purchase order are not the same opportunity, however well they score.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const S = require('./business-scope');

const long = (s) => `${s} ${'. '.repeat(70)}`;

test('a BARDA Broad Agency Announcement is research funding, not a sale', () => {
  const r = S.classifyScope({
    title: 'Biomedical Advanced Research and Development Authority (BARDA) Broad Agency Announcement',
    text: long('Proposals are solicited for advanced development of medical countermeasures.'),
    psc: 'AN13', naics: '541714',
  });
  assert.strictEqual(r.commercial_character, 'research_funding');
  assert.strictEqual(r.genuine_commercial, false,
    'a BAA was counted as a commercial opportunity');
});

test('an ARPA-H Innovative Solutions Opening is research funding', () => {
  const r = S.classifyScope({
    title: 'UNifying Imaging with QUantum Entanglement (UNIQUE) Innovative Solutions Opening (ISO)',
    text: long('ARPA-H seeks proposals.'), psc: 'AN13', naics: '541714',
  });
  assert.strictEqual(r.commercial_character, 'research_funding');
});

test('a chemical buy with quantities is a supply opportunity', () => {
  const r = S.classifyScope({
    title: 'Propylene Glycol',
    text: long('Contractor shall deliver 500 gallons, USP grade, FOB destination.'),
    psc: '6810', naics: '325998',
  });
  assert.strictEqual(r.commercial_character, 'supply');
  assert.ok(r.in_named_scope);
  assert.ok(r.genuine_commercial);
});

test('laboratory testing is a services opportunity in a named category', () => {
  const r = S.classifyScope({
    title: 'Q301--Reference and Esoteric Laboratory Testing',
    text: long('The contractor shall perform reference laboratory testing of specimens.'),
    psc: 'Q301', naics: '621511',
  });
  assert.strictEqual(r.commercial_character, 'services');
  assert.ok(r.categories.includes('analytical_services'));
  assert.ok(r.genuine_commercial);
});

test('each of the seven named categories is reachable', () => {
  // A category nothing can ever match is a category that silently narrows the report.
  const probes = {
    research_chemicals: 'ACS-grade solvent and calibration standard',
    apis: 'active pharmaceutical ingredient, USP-grade drug substance',
    intermediates: 'advanced intermediate and key starting material',
    stable_isotopes: 'stable-isotope labelled internal standard, 13C-labelled',
    custom_synthesis: 'custom synthesis and process chemistry, scale-up',
    analytical_services: 'HPLC method validation and impurity profiling',
    cro_partnership: 'contract research organization for IND-enabling tox studies',
  };
  for (const [key, text] of Object.entries(probes)) {
    const r = S.classifyScope({ title: text, text: long(text) });
    assert.ok(r.categories.includes(key), `${key} did not match its own vocabulary`);
  }
});

test('"API" does not match a software API', () => {
  // The single most likely false positive in a federal corpus, and it would put IT contracts in
  // the pharmaceutical-ingredient column.
  for (const t of ['API gateway modernization', 'REST API endpoint development',
    'API key management service', 'enterprise API call routing']) {
    const r = S.classifyScope({ title: t, text: long(t) });
    assert.ok(!r.categories.includes('apis'), t);
  }
});

test('a PSC alone never puts something in scope', () => {
  // PSC 6810 is "chemicals" and covers a tanker of pool chlorine as readily as a reagent. A
  // category must be earned by the text.
  const r = S.classifyScope({
    title: 'Sodium hypochlorite for pool maintenance',
    text: long('Deliver 2000 gallons for facility pool treatment.'), psc: '6810',
  });
  assert.deepStrictEqual(r.categories, []);
  assert.strictEqual(r.in_named_scope, false);
  assert.strictEqual(r.genuine_commercial, false);
});

test('a supplies-coded record with nothing readable is UNKNOWN, not rejected', () => {
  // The defect this fixes, from the first live run: "Propylene Glycol", PSC 6810, relevance 97,
  // closing that same day, was filed under "records that inflate a count without adding an
  // opportunity" because the stored description carries no reagent vocabulary. A chemical
  // purchase had been put under the heading for noise.
  const r = S.classifyScope({ title: 'Propylene Glycol', text: '', psc: '6810', naics: '325998' });
  assert.strictEqual(r.needs_notice, true);
  assert.strictEqual(r.commercial_character, 'unclear');
  assert.ok(r.reasons.some((x) => /do not file this as out of scope/.test(x)));
});

test('the unknown rule does NOT fire once a category is identified', () => {
  // It is a fallback for silence, not a blanket over PSC 65/66/68. A record whose text names a
  // category has been judged, and must not be sent back for a document fetch.
  const r = S.classifyScope({
    title: 'Reagent-grade acetonitrile', text: long('ACS-grade solvent, deliver 20 litres.'),
    psc: '6810',
  });
  assert.strictEqual(r.needs_notice, false);
  assert.strictEqual(r.commercial_character, 'supply');
  assert.ok(r.genuine_commercial);
});

test('an R&D code outranks a delivery noun', () => {
  // A NASA R&D solicitation containing the word "deliverable" came out as a purchase of goods on
  // the first run. An R&D code is a stronger statement about the instrument than a delivery noun,
  // which appears in nearly every research solicitation ever written.
  const r = S.classifyScope({
    title: 'Venous Thrombosis (VT)',
    text: long('The contractor shall deliver quarterly reports on each deliverable.'),
    psc: 'AN22', naics: '541715',
  });
  assert.notStrictEqual(r.commercial_character, 'supply');
  assert.strictEqual(r.commercial_character, 'unclear');
  assert.ok(r.reasons.some((x) => /could be a contract or an assistance instrument/.test(x)));
});

test('R&D-coded with no text is UNCLEAR, not quietly filed as funding', () => {
  // Guessing here is how a real procurement gets filed as a grant and dropped. The honest output
  // is "fetch the notice", and it must say so.
  const r = S.classifyScope({ title: 'Technology InteGrator and AcceleratoR', text: '', psc: 'AN13' });
  assert.strictEqual(r.commercial_character, 'unclear');
  assert.ok(r.text_was_thin);
  assert.ok(r.reasons.some((x) => /too thin/.test(x)));
});

test('thin text is reported, because "no match" and "nothing to match" differ', () => {
  const thin = S.classifyScope({ title: 'Dry Ice', text: '', psc: '6810' });
  assert.strictEqual(thin.text_was_thin, true);
  const fat = S.classifyScope({ title: 'Dry Ice', text: long('x'), psc: '6810' });
  assert.strictEqual(fat.text_was_thin, false);
});

test('in scope but research-funded is NOT genuine_commercial', () => {
  // The exact combination the owner's instruction is about: it is our subject matter, and winning
  // it is not a sale.
  const r = S.classifyScope({
    title: 'Broad Agency Announcement for custom synthesis of medical countermeasures',
    text: long('Proposals sought for synthesis research.'), psc: 'AN13',
  });
  assert.ok(r.in_named_scope);
  assert.strictEqual(r.genuine_commercial, false);
});

test('triage splits a set the way a person works it', () => {
  const mk = (scope) => ({ scope });
  const t = S.triage([
    mk({ genuine_commercial: true, in_named_scope: true, commercial_character: 'supply' }),
    mk({ genuine_commercial: false, in_named_scope: true, commercial_character: 'research_funding' }),
    mk({ genuine_commercial: false, in_named_scope: false, commercial_character: 'services' }),
    mk({ genuine_commercial: false, in_named_scope: true, commercial_character: 'unclear' }),
  ]);
  assert.strictEqual(t.commercial.length, 1);
  assert.strictEqual(t.funding.length, 1);
  assert.strictEqual(t.outside.length, 1);
  assert.strictEqual(t.unclear.length, 1);
});
