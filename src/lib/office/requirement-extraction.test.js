// ── A REQUIREMENT IS A READING OF A DOCUMENT, NOT A CLAIM ABOUT US ───────────
//
//   node --test src/lib/office/requirement-extraction.test.js
//
// The assertions that matter here are the ones about RESTRAINT. Anyone can match "ISO 17025" in a
// string; the question is whether the extractor overstates what it found, invents a requirement the
// notice never made, or asserts a CAS number that is not one.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const E = require('./requirement-extraction');

const find = (reqs, kind, needle) => reqs.find((r) => r.requirement_kind === kind
  && `${r.description} ${r.specification || ''}`.toLowerCase().includes(String(needle).toLowerCase()));

// ── CAS NUMBERS ARE VERIFIED, NOT PATTERN-MATCHED ───────────────────────────

test('the CAS check digit is computed, against real registry numbers', () => {
  // Real: aspirin, caffeine, sodium bicarbonate, morphine sulfate.
  for (const cas of ['50-78-2', '58-08-2', '144-55-8', '6211-15-0']) {
    assert.strictEqual(E.casCheckDigitValid(cas), true, `${cas} is a real CAS number`);
  }
  // Same shape, wrong check digit. A notice full of contract line items and part numbers produces
  // these constantly, and a wrong CAS does not fail loudly — it silently matches the WRONG molecule
  // in a 2,447-row catalogue, and the bid is then for a different chemical than the one asked for.
  for (const bogus of ['50-78-3', '1234-56-7', '11-11-1', '99-99-9']) {
    assert.strictEqual(E.casCheckDigitValid(bogus), false, `${bogus} must be refused`);
  }
});

test('a CAS-shaped token that fails its check digit produces no requirement', () => {
  const ok = E.extractRequirements({ title: 'Buy', description: 'Supply aspirin, CAS 50-78-2, USP grade.' });
  assert.ok(find(ok, 'material', '50-78-2'), 'a valid CAS must be extracted');

  const bad = E.extractRequirements({ title: 'Buy', description: 'Reference line item 1234-56-7 applies.' });
  assert.strictEqual(bad.filter((r) => r.requirement_kind === 'material').length, 0,
    'a shaped-but-invalid number must not become a material requirement');
});

test('a CAS whose hyphens are spaced by the text layer is still found', () => {
  // SOLICITATION ATTACHMENTS ARE PDFs. A text layer that renders "205393 - 21 - 1" carries a CAS
  // number that no pattern matches until the digit-hyphens are closed up — src/lib/catalogue/cas.js
  // records a three-page supplier list that reported ZERO products while appearing to parse
  // cleanly. This behaviour comes from reusing that library instead of reimplementing it.
  const reqs = E.extractRequirements({ title: 't', description: 'Supply CAS 205393 - 21 - 1 in bulk.' });
  assert.ok(find(reqs, 'material', '205393-21-1'), 'the spaced form must still resolve to a CAS');
});

test('a CAS is not matched out of the middle of a longer digit run', () => {
  // `\b` anchors would find "1234-56-78" acceptable. The shared library's lookarounds do not.
  const reqs = E.extractRequirements({ title: 't', description: 'Part number 91234-56-78 applies.' });
  assert.strictEqual(reqs.filter((r) => r.requirement_kind === 'material').length, 0);
});

// ── RESTRAINT ───────────────────────────────────────────────────────────────

test('a certification is reported as REFERENCED, never as required', () => {
  // A notice may name ISO 17025 because the GOVERNMENT holds it, or to say it is NOT required.
  // Reading a mention as a requirement would put an obligation in a federal bid file that the
  // notice never created — and the confidence says so too.
  const reqs = E.extractRequirements({
    title: 'Testing services',
    description: 'The Government laboratory maintains ISO/IEC 17025 accreditation for this work.',
  });
  const cert = find(reqs, 'certification', 'ISO17025');
  assert.ok(cert, 'the mention is still worth recording');
  assert.match(cert.description, /referenced in the notice/,
    'it must not claim the notice REQUIRES it');
  assert.ok(cert.extraction_confidence <= 0.5,
    'a mention carries low confidence — mentioned is not required');
});

test('nothing is extracted that the text does not contain', () => {
  const reqs = E.extractRequirements({
    title: 'Janitorial services for building 7',
    description: 'Contractor shall provide cleaning services weekly. Supplies furnished by contractor.',
  });
  // No CAS, no certification, no analytical method, no quantity. An extractor that invented a COA
  // or a GMP requirement here would be worse than one that found nothing.
  assert.deepStrictEqual(reqs.map((r) => r.requirement_kind).filter((k) => k !== 'delivery'), [],
    `invented requirements: ${JSON.stringify(reqs.map((r) => r.description))}`);
});

test('a bare number is not a quantity — units anchor it', () => {
  const reqs = E.extractRequirements({
    title: 'RFQ',
    description: 'See FAR 52.212-4 and clause 252.225-7001. Award under 15 of the solicitation.',
  });
  assert.strictEqual(reqs.filter((r) => r.requirement_kind === 'quantity').length, 0,
    'clause references are not quantities');
});

// ── PROVENANCE ──────────────────────────────────────────────────────────────

test('every requirement carries the span it was read from', () => {
  const description = 'Deliver 500 mg of material, CAS 58-08-2, with a Certificate of Analysis, '
    + 'FOB Destination, within 30 calendar days ARO.';
  const reqs = E.extractRequirements({ title: 'Supply', description });
  assert.ok(reqs.length >= 4, `expected several requirements, got ${reqs.length}`);

  for (const r of reqs) {
    assert.ok(r.source_span, 'a requirement with no span is an assertion, not a finding');
    assert.ok(['title', 'description'].includes(r.source_span.field));
    assert.ok(Number.isInteger(r.source_span.start) && Number.isInteger(r.source_span.end));
    assert.ok(r.source_span.end > r.source_span.start);
    assert.ok(r.source_span.text && r.source_span.text.length > 0,
      'the span must carry the text, so a reviewer can read what the machine read');
    assert.strictEqual(r.extraction_method, 'deterministic-v1');
    assert.ok(r.extraction_confidence > 0 && r.extraction_confidence <= 1);
    // NOT CONFIRMED BY ANYONE. Machine-read and unconfirmed is the only honest initial state, and
    // it is the distinction the board reports as "deadline not confirmed by a person".
    assert.strictEqual(r.confirmed_by, null);
  }
});

test('the span actually points at the matched text', () => {
  const description = 'Material required: CAS 144-55-8 in bulk.';
  const [req] = E.extractRequirements({ title: 't', description })
    .filter((r) => r.requirement_kind === 'material');
  // The recorded offsets must locate the thing in the source. A span that does not is decoration.
  assert.strictEqual(description.slice(req.source_span.start, req.source_span.end), '144-55-8');
});

// ── SHAPE THE SCHEMA WILL ACCEPT ────────────────────────────────────────────

test('every requirement_kind and business_line is one the constraint allows', () => {
  const reqs = E.extractRequirements({
    title: 'Analytical and supply',
    description: 'HPLC assay per USP <621>, 2 kg of CAS 50-78-2, cGMP, SDS and CoA required, '
      + 'FOB Origin, delivery within 45 days.',
  });
  assert.ok(reqs.length >= 6);
  for (const r of reqs) {
    assert.ok(E.KINDS.includes(r.requirement_kind), `bad kind ${r.requirement_kind}`);
    assert.ok(r.business_line === null || E.LINES.includes(r.business_line),
      `bad business_line ${r.business_line}`);
    assert.ok(typeof r.description === 'string' && r.description.length > 0,
      'description is NOT NULL in the schema');
  }
});

test('repeated mentions produce one requirement, not one per mention', () => {
  // A notice states a certification in the synopsis and again in the evaluation criteria. Two rows
  // for one requirement would double-count the gap it represents.
  const reqs = E.extractRequirements({
    title: 'ISO 17025 testing',
    description: 'Offeror shall hold ISO 17025. Evaluation considers ISO/IEC 17025 scope.',
  });
  assert.strictEqual(reqs.filter((r) => r.specification === 'ISO17025').length, 1);
});

// ── NOT HAVING READ THE DOCUMENT IS REPORTED ────────────────────────────────

test('an empty description is reported as unread, not as "nothing required"', () => {
  // THE MEASUREMENT THAT MATTERS ON THIS BOARD. The repo fixture carries 82 real notices and ZERO
  // descriptions, so extraction over it yields almost nothing — for a reason that has nothing to do
  // with the notices. Production is different: 192 of 197 current opportunities carry a
  // description, averaging 2,198 characters.
  const cov = E.extractionCoverage({ title: 'Ramipril Capsules RFP', description: '' }, []);
  assert.strictEqual(cov.hasDescription, false);
  assert.strictEqual(cov.requirementCount, 0);
  assert.match(cov.note, /no description on record/,
    'zero requirements from an unread notice must not read as a finding about the notice');

  const withText = E.extractionCoverage(
    { title: 't', description: 'Supply 10 kg of CAS 50-78-2.' },
    E.extractRequirements({ title: 't', description: 'Supply 10 kg of CAS 50-78-2.' }));
  assert.strictEqual(withText.hasDescription, true);
  assert.strictEqual(withText.note, null);
  assert.ok(withText.requirementCount >= 2);
  assert.strictEqual(withText.unconfirmed, withText.requirementCount,
    'everything machine-read starts unconfirmed');
});

test('the extractor writes nothing and reaches no transport', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const LEX = require('../../../scripts/js-lex.js');
  const src = LEX.blankCommentsOnly(
    fs.readFileSync(path.join(__dirname, 'requirement-extraction.js'), 'utf8'));
  for (const forbidden of ['INSERT', 'UPDATE ', 'DELETE', 'fetch(', 'http']) {
    assert.ok(!src.includes(forbidden),
      `the extractor must not ${forbidden} — it returns candidates and the caller persists them`);
  }

  // `require` is NOT forbidden, and the first version of this assertion wrongly said it was. The
  // property is that the extractor cannot write or reach the network, not that it cannot import —
  // and a blanket ban on imports is what pushes somebody to reimplement a library that already
  // exists, which is precisely the mistake this file had to correct for CAS validation.
  //
  // So the requires are enumerated instead. Every one must be a pure module.
  const requires = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]).sort();
  assert.deepStrictEqual([...new Set(requires)], ['../catalogue/cas'],
    'the extractor may import pure helpers and nothing else — no db, no mailer, no http client');
});
