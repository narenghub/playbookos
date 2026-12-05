// ── A CATALOGUE MATCH IS NOT A SUPPLY CAPABILITY ─────────────────────────────
//
//   node --test src/lib/office/requirement-matching.test.js
//
// Owner, 2026-12-01: "A catalog match alone does not establish inventory availability, supplier
// commitment, regulatory compliance or commercial feasibility." Every assertion below is about that
// line holding under pressure — the pressure being that a board showing 28 opportunities and zero
// supply evidence is unsatisfying, and the easiest way to make it satisfying is to let a price list
// count as stock.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const M = require('./requirement-matching');

const CAS_ASPIRIN = '50-78-2';
const materialReq = (over = {}) => ({
  requirement_kind: 'material',
  description: `Material identified by CAS ${CAS_ASPIRIN}`,
  specification: `CAS ${CAS_ASPIRIN}`,
  quantity_value: null,
  quantity_unit: null,
  ...over,
});

const pricingRow = (over = {}) => ({
  id: 'mp-1', molecule_name: 'Aspirin', cas_number: CAS_ASPIRIN,
  price_per_kg_usd: 120, min_quantity_g: 1000, lead_time_days: 14,
  purity: '99%', gmp_certified: 1, dmf_available: 0, coa_available: 1, ...over,
});

// ── THE CENTRAL CLAIM ───────────────────────────────────────────────────────

test('a price-list row establishes identity and NOT supply', () => {
  const r = M.matchRequirement(materialReq(), { pricing: [pricingRow()] });

  assert.strictEqual(r.verdict, 'partial', 'we list it; that is not the same as having it');
  assert.strictEqual(r.cas, CAS_ASPIRIN);
  assert.strictEqual(r.evidence.length, 1);

  const [e] = r.evidence;
  assert.strictEqual(e.evidence_class, 'catalog_listing');
  assert.strictEqual(e.evidence_sufficient, false,
    'a price, an MOQ and a lead time are TERMS ON RECORD, not a commitment and not inventory');
  assert.match(e.why_not_sufficient, /indicative/);

  // And the gap becomes work, not an optimistic verdict.
  const confirm = r.verification_tasks.find((t) => t.kind === 'confirm_supply');
  assert.ok(confirm, 'missing supply evidence must create a verification task');
  assert.match(confirm.question, /indicative/);
});

test('no quantity of indicative evidence adds up to sufficiency', () => {
  // Ten listings and three supplier relationships. Still nothing that says it can be supplied.
  const r = M.matchRequirement(materialReq(), {
    pricing: Array.from({ length: 10 }, (_, i) => pricingRow({ id: `mp-${i}` })),
    supplierProducts: Array.from({ length: 3 }, (_, i) => ({
      id: `sp-${i}`, supplier: `Supplier ${i}`, cas: CAS_ASPIRIN, grade: 'api', confidence: 'high',
    })),
  });
  assert.strictEqual(r.verdict, 'partial');
  assert.strictEqual(r.evidence.filter((e) => e.evidence_sufficient).length, 0,
    'graded by KIND of evidence, never by how much');
});

test('a supplier having listed the CAS is a sourcing option, not a quote', () => {
  const r = M.matchRequirement(materialReq(), {
    supplierProducts: [{ id: 'sp-1', supplier: 'BLD', cas: CAS_ASPIRIN, grade: 'api', markers: 'GMP' }],
  });
  assert.strictEqual(r.verdict, 'sourcing_option');
  assert.strictEqual(r.evidence[0].evidence_class, 'supplier_relationship');
  assert.strictEqual(r.evidence[0].evidence_sufficient, false);
});

test('stock on hand is the one local thing that can be sufficient — and needs a date', () => {
  const withDate = M.matchRequirement(materialReq(), {
    skus: [{ id: 'sku-1', name: 'Aspirin', cas_number: CAS_ASPIRIN, units_in_stock: 40,
      is_active: 1, lead_time_days: 7, stock_as_of: '2026-12-01' }],
  });
  assert.strictEqual(withDate.verdict, 'exact');
  assert.strictEqual(withDate.evidence[0].evidence_class, 'stock_on_hand');
  assert.strictEqual(withDate.evidence[0].evidence_sufficient, true);
  assert.strictEqual(withDate.evidence[0].quantity_covered, 40);

  // Inventory is a fact AS OF a date. Without one the claim is not made — the schema requires
  // evidence_as_of for sufficiency and this module must not reach it without one.
  const undated = M.matchRequirement(materialReq(), {
    skus: [{ id: 'sku-1', name: 'Aspirin', cas_number: CAS_ASPIRIN, units_in_stock: 40, is_active: 1 }],
  });
  assert.strictEqual(undated.evidence[0].evidence_sufficient, false);

  // Zero stock on an active SKU is a listing, not stock.
  const empty = M.matchRequirement(materialReq(), {
    skus: [{ id: 'sku-1', name: 'Aspirin', cas_number: CAS_ASPIRIN, units_in_stock: 0,
      is_active: 1, stock_as_of: '2026-12-01' }],
  });
  assert.strictEqual(empty.evidence[0].evidence_class, 'catalog_listing');
  assert.strictEqual(empty.verdict, 'partial');
});

// ── IDENTITY IS BY CHECKSUM-VALIDATED CAS, NEVER BY NAME ────────────────────

test('matching is by CAS, and a wrong CAS is not a match', () => {
  const r = M.matchRequirement(materialReq(), { pricing: [pricingRow({ cas_number: '58-08-2' })] });
  assert.strictEqual(r.verdict, 'unavailable', 'caffeine is not aspirin');
  assert.strictEqual(r.evidence.length, 0);
});

test('a material requirement with no CAS is not guessed at by name', () => {
  // "sodium bicarbonate" and "sodium bicarbonate USP" are different products and a name match
  // cannot tell them apart. An unmatchable requirement says so and asks for identification.
  const r = M.matchRequirement(materialReq({
    description: 'Supply sodium bicarbonate, pharmaceutical grade',
    specification: null,
  }), { pricing: [pricingRow({ molecule_name: 'Sodium bicarbonate' })] });

  assert.strictEqual(r.matchable, false);
  assert.strictEqual(r.verdict, 'unavailable');
  assert.strictEqual(r.evidence.length, 0, 'no evidence may be attached to an unidentified material');
  assert.strictEqual(r.verification_tasks[0].kind, 'identify_material');
});

test('a CAS-shaped token with a bad check digit is not an identity', () => {
  // BOTH fields carry the invalid token. The first version of this test left the default
  // description in place — which contains a VALID CAS — so requirementCas correctly fell back to it
  // and the test failed for the right reason: the fallback works. Clearing both is what actually
  // exercises the checksum.
  const r = M.matchRequirement(
    materialReq({ specification: 'CAS 50-78-3', description: 'Supply CAS 50-78-3' }),
    { pricing: [pricingRow({ cas_number: '50-78-3' })] });
  assert.strictEqual(r.matchable, false, 'an invalid checksum is not a CAS number');
  assert.strictEqual(r.evidence.length, 0);
});

test('an invalid specification falls back to a valid CAS in the description', () => {
  // The behaviour the broken test above accidentally discovered, now asserted deliberately.
  const r = M.matchRequirement(
    materialReq({ specification: 'CAS 50-78-3', description: `Material identified by CAS ${CAS_ASPIRIN}` }),
    { pricing: [pricingRow()] });
  assert.strictEqual(r.cas, CAS_ASPIRIN);
  assert.strictEqual(r.matchable, true);
});

// ── QUANTITY ────────────────────────────────────────────────────────────────

test('a requirement below the recorded MOQ raises it rather than ignoring it', () => {
  const r = M.matchRequirement(materialReq({ quantity_value: 100, quantity_unit: 'g' }),
    { pricing: [pricingRow({ min_quantity_g: 1000 })] });
  assert.strictEqual(r.requirement_quantity_grams, 100);
  const moq = r.verification_tasks.find((t) => t.kind === 'quantity_below_moq');
  assert.ok(moq, '100 g against a 1,000 g minimum is a commercial problem that must surface');
  assert.match(moq.question, /minimum order is 1000 g/);
});

test('units that cannot be converted to mass are not silently compared to an MOQ', () => {
  // 50 vials against a 1,000 g minimum is not a comparison anybody can make without a fill volume.
  const r = M.matchRequirement(materialReq({ quantity_value: 50, quantity_unit: 'vial' }),
    { pricing: [pricingRow()] });
  assert.strictEqual(r.requirement_quantity_grams, null);
  assert.strictEqual(r.verification_tasks.some((t) => t.kind === 'quantity_below_moq'), false,
    'an incomparable quantity must not produce a confident MOQ finding');
});

test('toGrams converts only what it can', () => {
  assert.strictEqual(M.toGrams(2, 'kg'), 2000);
  assert.strictEqual(M.toGrams(500, 'mg'), 0.5);
  assert.strictEqual(M.toGrams(5, 'mL'), null, 'volume needs a density');
  assert.strictEqual(M.toGrams(5, 'each'), null);
});

// ── THE AUTHORITATIVE CATALOGUE ─────────────────────────────────────────────

test('not consulting the authoritative catalogue is reported, not treated as absence', () => {
  // THE DISTINCTION THAT STOPS A FALSE NEGATIVE. PlayNexa holds 40 priced molecules; the ABIOZEN
  // platform holds tens of thousands of products. `unavailable` computed without asking it says
  // almost nothing, and reporting that verdict as if it had been asked would be the mirror image of
  // the false-positive this file mostly guards against.
  const notAsked = M.matchRequirement(materialReq(), { pricing: [] });
  assert.strictEqual(notAsked.authoritative_catalogue_checked, false);
  assert.ok(notAsked.verification_tasks.some((t) => t.kind === 'authoritative_catalogue_not_consulted'));

  const asked = M.matchRequirement(materialReq(), { pricing: [], abiozenProducts: [] });
  assert.strictEqual(asked.authoritative_catalogue_checked, true,
    'an empty array means we asked and it has nothing — different from not asking');
  assert.strictEqual(
    asked.verification_tasks.some((t) => t.kind === 'authoritative_catalogue_not_consulted'), false);
});

test('an authoritative product that is not published cannot be counted toward a bid', () => {
  const r = M.matchRequirement(materialReq(), {
    abiozenProducts: [{ id: 'p-1', name: 'Aspirin', cas_number: CAS_ASPIRIN, status: '0',
      overall_status: 'draft', price: 120, coa_status: 'available' }],
  });
  assert.strictEqual(r.verdict, 'partial');
  assert.match(r.evidence[0].detail, /NOT published/);
  assert.ok(r.verification_tasks.some((t) => t.kind === 'product_not_published'),
    'a draft product must raise a question rather than silently count');
});

// ── CLINICAL-STUDY MOLECULES STAY OUT ───────────────────────────────────────

test('the matcher never reads the clinical-study molecules table', () => {
  // `molecules` holds model-inferred demand signal from trial records — study_id, nct_id,
  // inference_confidence, infer_prompt_version. Matching against it would report a demand list as a
  // product range. Asserted against the source because the mistake is one rename away.
  const src = fs.readFileSync(path.join(__dirname, 'requirement-matching.js'), 'utf8');
  const code = require('../../../scripts/js-lex.js').blankCommentsOnly(src);
  for (const forbidden of ['study_molecules', 'inference_confidence', 'nct_id', 'molecules']) {
    assert.ok(!code.includes(forbidden),
      `the matcher must not reference ${forbidden} — demand signal is not commercial availability`);
  }
  // Nor may it reach a database or the network: the caller supplies rows.
  for (const forbidden of ['INSERT', 'UPDATE ', 'DELETE', 'SELECT ', 'fetch(']) {
    assert.ok(!code.includes(forbidden), `the matcher must not ${forbidden}`);
  }
});

// ── THE ROLL-UP CANNOT FLATTER ──────────────────────────────────────────────

test('the summary keeps matches and supply evidence apart', () => {
  const results = [
    M.matchRequirement(materialReq(), { pricing: [pricingRow()], abiozenProducts: [] }),
    M.matchRequirement(materialReq(), { supplierProducts: [{ id: 's', supplier: 'X', cas: CAS_ASPIRIN }], abiozenProducts: [] }),
    M.matchRequirement(materialReq(), { pricing: [], abiozenProducts: [] }),
  ];
  const s = M.summarise(results);
  assert.strictEqual(s.requirements, 3);
  assert.strictEqual(s.tally.partial, 1);
  assert.strictEqual(s.tally.sourcing_option, 1);
  assert.strictEqual(s.tally.unavailable, 1);
  // The number that decides whether a bid is possible, reported separately so a board cannot show
  // "3 matched" over zero supply evidence.
  assert.strictEqual(s.with_sufficient_evidence, 0);
  assert.ok(s.open_verification_tasks >= 3);
});

test('a non-material requirement is not forced through catalogue matching', () => {
  const r = M.matchRequirement({ requirement_kind: 'certification', description: 'ISO 17025 referenced' }, {});
  assert.strictEqual(r.matchable, false);
  assert.strictEqual(r.verification_tasks[0].kind, 'requirement_triage');
  assert.strictEqual(r.verification_tasks[0].blocking, false);
});
