// ── RELEVANCE, TESTED AGAINST THE REAL BOARD ─────────────────────────────────
//
//   node --test src/lib/office/opportunity-relevance.test.js
//
// Every title below was observed in production on 2026-11-09 in the live set of 149 open
// solicitations. That is the point: a relevance engine tested on invented examples tells you the
// author's imagination works, not that the filter does. The cases that matter are the ones that
// previously sat side by side in the queue, indistinguishable.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const R = require('./opportunity-relevance');
const { BUSINESS_LINES } = require('./intake-schema');

const of = (psc, naics, title, description) =>
  R.assessRelevance({ psc_code: psc, naics_code: naics, title, description: description || '' });

// ── THE PAIRS THAT BROKE THE BOARD ───────────────────────────────────────────

test('the VA reference-laboratory contract is RELEVANT', () => {
  // The single opportunity that qualified out of 149. If this engine ever stops ranking it, the
  // engine is wrong, not the contract.
  const r = of('Q301', '621511', 'Q301--New Reference Lab Testing | Legacy VISN 15',
    'The contractor shall provide clinical reference laboratory testing services including '
    + 'specimen collection, transport and reporting for the VISN.');
  assert.strictEqual(r.verdict, 'RELEVANT', JSON.stringify(r.reasons));
  assert.ok(r.lines.includes('analytical_services'));
});

test('a hull survey under a testing-laboratory NAICS is NOT_RELEVANT', () => {
  // NAICS 541380 is "testing laboratories". This is a diver with a thickness gauge. It sat in the
  // same queue as the contract above.
  const r = of('H219', '541380', 'USNS KAISER (T-187 Ultrasonic Gauging Hull Special Survey 8)',
    'Ultrasonic thickness gauging of hull plating and internal structure.');
  assert.strictEqual(r.verdict, 'NOT_RELEVANT', JSON.stringify(r));
  assert.ok(r.vetoes.some((v) => /marine or vessel/.test(v)), JSON.stringify(r.vetoes));
});

test('laboratory meat testing under the same H family IS relevant', () => {
  // Same family as the hull survey. Only the words separate them, which is the whole design.
  const r = of('H389', '541380', 'AMS Designated Laboratory Meat Testing Services (ADL)',
    'Microbiology laboratory analysis of meat samples; sample collection and testing by an '
    + 'accredited laboratory under ISO/IEC 17025.');
  assert.notStrictEqual(r.verdict, 'NOT_RELEVANT', JSON.stringify(r.reasons));
  assert.ok(r.lines.includes('analytical_services'));
});

test('NIAID and BARDA medical R&D are RELEVANT', () => {
  for (const [psc, naics, title] of [
    ['AN12', '541715', '2027 NIAID DMID Omnibus Broad Agency Announcement: Development of '
      + 'therapeutic candidates, preclinical services and assay development'],
    ['AN13', '541714', 'BARDA DRIVe EZ-BAA (EZBAA - 22-100-SOL-00003) drug discovery and '
      + 'IND-enabling studies'],
  ]) {
    const r = of(psc, naics, title);
    assert.strictEqual(r.verdict, 'RELEVANT', `${psc}: ${JSON.stringify(r)}`);
  }
});

test('defense-systems R&D is NOT_RELEVANT even under NAICS 541715', () => {
  // 69 of the 149 were this family. They are the reason the queue was unreadable.
  for (const [psc, title] of [
    ['AC33', 'Advanced Metal Castings Research & Development (R&D) Requirement'],
    ['AC34', 'Operational Test and Training Infrastructure (OTTI) Commercial Solutions'],
    ['AR12', 'Commercial Solutions Opening (CSO) for Space Domain Awareness'],
    ['R425', 'ERDC Watercraft and Ship Simulator Support Services'],
  ]) {
    const r = of(psc, '541715', title);
    assert.strictEqual(r.verdict, 'NOT_RELEVANT', `${psc}: ${JSON.stringify(r)}`);
  }
});

test('building plant work under a laboratory NAICS is vetoed', () => {
  const r = of('H361', '541380', 'TDA Isolated Phase Bus and Duct Inspection');
  assert.strictEqual(r.verdict, 'NOT_RELEVANT');
  assert.ok(r.vetoes.some((v) => /building plant/.test(v)));
});

test('instrument calibration is not analysis', () => {
  const r = of('J049', '541380', 'Granite Surface Plate Calibration and lapping - with Q&As');
  assert.strictEqual(r.verdict, 'NOT_RELEVANT', JSON.stringify(r));
});

// ── THE ENGINE'S OWN RULES ───────────────────────────────────────────────────

test('a score with no identifiable business line cannot be RELEVANT', () => {
  // The failure this prevents: vocabulary coincidence producing a confident number on work we
  // have no business doing. A PSC prior with no lines must not survive on its own.
  const r = R.assessRelevance({
    psc_code: 'ZZ99', naics_code: '999999', title: 'Analysis of something', description: '',
  });
  assert.strictEqual(r.verdict, 'NOT_RELEVANT');
  assert.deepStrictEqual(r.lines, []);
  assert.ok(r.score < R.MARGINAL_AT);
});

test('every line the engine can emit is a real business line', () => {
  // Guards the defect this module was written against: opportunity-qualify.js maps NAICS codes to
  // 'scientific_fulfillment', which is NOT in BUSINESS_LINES and which the database CHECK
  // constraint rejects. Nothing here may emit a line the schema will not accept.
  for (const [, , line] of R.EVIDENCE) {
    assert.ok(BUSINESS_LINES.includes(line), `EVIDENCE emits unknown business line: ${line}`);
  }
  for (const [fam, spec] of Object.entries(R.PSC_FAMILY)) {
    for (const line of spec.lines) {
      assert.ok(BUSINESS_LINES.includes(line), `PSC_FAMILY ${fam} emits unknown line: ${line}`);
    }
  }
});

test('a veto always outranks an accumulated score', () => {
  // A defense simulator notice stuffed with laboratory vocabulary must still lose.
  const r = of('AC33', '541715',
    'Missile range simulator support',
    'Includes HPLC, assay, method validation, reference standard and CAS 50-00-0 handling.');
  assert.strictEqual(r.verdict, 'NOT_RELEVANT', JSON.stringify(r));
});

test('reasons are always given, for every verdict', () => {
  // A verdict nobody can audit is a verdict nobody can correct.
  for (const r of [
    of('Q301', '621511', 'Reference lab testing', 'clinical laboratory specimen analysis'),
    of('AC33', '541715', 'Metal castings R&D'),
    of(null, null, ''),
  ]) {
    assert.ok(Array.isArray(r.reasons) && r.reasons.length > 0, JSON.stringify(r));
    assert.ok(R.VERDICTS.includes(r.verdict));
    assert.ok(r.score >= 0 && r.score <= 100);
  }
});

test('a missing PSC is survivable — strong text alone can reach MARGINAL', () => {
  const r = of(null, '541380', 'Custom synthesis of reference standards',
    'Supplier shall perform custom synthesis of certified reference material, CAS 1234-56-7, '
    + 'with HPLC purity determination and method validation.');
  assert.notStrictEqual(r.verdict, 'NOT_RELEVANT', JSON.stringify(r));
  assert.ok(r.lines.length > 0);
});

test('NAICS 541715 alone cannot make anything relevant', () => {
  // 115 of 149 records carry it. If it could carry a verdict, nothing would be filtered.
  const r = of('AJ11', '541715', '2026 ERDC Broad Agency Announcement');
  assert.ok(r.score < R.RELEVANT_AT, `541715 carried a record to ${r.score}`);
});

test('a molecule purchase is molecule_commerce, but a drug class code is not cleared', () => {
  // THIS TEST ASSERTED 'RELEVANT' UNTIL 2026-12-01, AND THAT EXPECTATION WAS WRONG.
  //
  // PSC 6505 is the Federal Supply Class for Drugs and Biologicals. Calling a 6505 notice RELEVANT
  // put it at the top of the owner's bid queue with no licence question attached — and Abiozen
  // holds neither FDA establishment registration nor a state wholesale drug distributor licence.
  // The fixture is a fair one (bulk API, a real CAS, a reference standard), which is the point:
  // its own evidence is genuinely good, and the thing standing in the way is not evidence quality.
  //
  // Barring it outright would be the opposite error, since FSC 6505 does cover bulk drug
  // substance and a CO may code by molecule rather than by use. So the verdict is the honest
  // third one — relevant, not cleared, licence question named.
  const r = of('6505', '325412', 'Pharmaceutical supply — bulk active pharmaceutical ingredient',
    'Delivery of API, CAS 59-67-6, with certificate of analysis and reference standard.');
  assert.strictEqual(r.verdict, 'MARGINAL', JSON.stringify(r));
  assert.ok(r.lines.includes('molecule_commerce'));
  assert.strictEqual(r.licence_verification_required, true);
  assert.deepStrictEqual(r.missing_credentials,
    ['fda_establishment_registration', 'state_wholesale_distributor_licence']);
  assert.strictEqual(r.eligibility_barred, false, 'not excluded — the question is open, not closed');
});

test('discovery work maps to scientific_intelligence, not synthesis', () => {
  const r = of('AN41', '541714', 'ARPA-H Emerging Health Innovators (EHI) Initiative',
    'Target identification and target validation for disease-target association, including '
    + 'mechanism of action characterisation.');
  assert.ok(r.lines.includes('scientific_intelligence'), JSON.stringify(r.lines));
});

// ── ELIGIBILITY BARS, BUILT FROM THE LIVE BOARD OF 2026-12-01 ───────────────
//
// Every title below is real, taken from the open solicitations in Abiozen's own codes on
// 2026-12-01. Before the licence bars existed, EVERY ONE scored RELEVANT and sorted to the top of
// the owner's queue, because PSC family 65 carries a base of 85 and they are, in vocabulary, very
// much our kind of work. Abiozen cannot lawfully supply a single one.

const barred = (psc, naics, title, desc = '') => of(psc, naics, title, desc);

test('radiopharmaceuticals are barred, with the licence named', () => {
  for (const [title, psc] of [
    ['Minneapolis VAHCS FDG (Fluorodeoxyglucose F18) Solicitation', '6505'],
    ['6505--Radiopharmaceuticals for the Muskogee VAMC', '6505'],
    ['RADIOPHARMACEUTICALS', '6505'],
  ]) {
    const r = barred(psc, '325412', title);
    assert.strictEqual(r.verdict, 'INELIGIBLE', `${title}: ${JSON.stringify(r)}`);
    assert.ok(r.missing_credentials.length, 'an unexplained refusal never gets corrected');
  }
});

test('controlled substances are barred on DEA registration', () => {
  const r = barred('6505', '325412', 'Morphine Sulfate Solution');
  assert.strictEqual(r.verdict, 'INELIGIBLE');
  assert.ok(r.missing_credentials.includes('dea_registration'), JSON.stringify(r.missing_credentials));
  assert.ok(r.reasons.some((x) => /DEA registration/.test(x)));
});

test('finished dosage forms and biologics are barred', () => {
  for (const title of [
    '6505--Nitroglycerin SL Tablets  (VA-27-00011802)',
    '6505--Ramipril Capsules RFP',
    'Injectable Egg-Free Influenza Vaccine 2027',
    'RFP - Filgrastim Syringes or Biosimilar',
    'Department of War Pharmacy Uniform Formulary Blanket Purchase Agreement',
  ]) {
    const r = barred('6505', '325412', title);
    assert.strictEqual(r.verdict, 'INELIGIBLE', `${title}: ${JSON.stringify(r.reasons)}`);
  }
});

test('a drug-class notice that says almost nothing is still barred', () => {
  // '6505--Sodium Bicarbonate (VA-27-00011802)' — description FOUR characters long. It trips no
  // text pattern whatever: no dosage form, no controlled substance, nothing. On text alone it
  // reads as a bulk chemical and scores RELEVANT. The class code is the only thing that knows.
  const r = barred('6505', '325412', '6505--Sodium Bicarbonate (VA-27-00011802)', 'TBD.');
  assert.strictEqual(r.verdict, 'INELIGIBLE', JSON.stringify(r));
  assert.ok(r.reasons.some((x) => /Federal Supply Class 6505/.test(x)));
});

test('the bar does not reach the chemicals and reagents Abiozen actually sells', () => {
  // The other half of the measurement, and the half that would make the bar worthless if it
  // failed. PSC 6810 Chemicals and 6550 diagnostic reagents must pass through untouched.
  for (const [psc, naics, title, desc] of [
    ['6810', '325199', 'POTASSIUM CRO4, 8%', 'Potassium chromate solution, reagent grade.'],
    ['6810', '325199', 'CHARCOAL,ACTIVATED,', 'Activated charcoal, laboratory supply.'],
    ['6550', '325413', 'Chemistry reagents for analyzer', 'In-vitro diagnostic reagent supply.'],
  ]) {
    const r = of(psc, naics, title, desc);
    assert.notStrictEqual(r.verdict, 'INELIGIBLE', `${title}: ${JSON.stringify(r.reasons)}`);
    assert.strictEqual(r.eligibility_barred, false);
    assert.deepStrictEqual(r.missing_credentials, []);
  }
});

test('research vocabulary never softens a dosage form or a controlled substance', () => {
  // The override exists for a class code standing alone. A text bar is not negotiable, and an
  // offeror quoting "reference standard" beside "tablets" is the exact case it must not rescue.
  const r = of('6505', '325412', 'Morphine Sulfate Solution, reference standard',
    'Supply morphine sulfate, CAS 6211-15-0, with certificate of analysis.');
  assert.strictEqual(r.verdict, 'INELIGIBLE', JSON.stringify(r));
  assert.ok(r.missing_credentials.includes('dea_registration'));
});

test('an ineligible notice is recorded with its reasons, never silently dropped', () => {
  const r = barred('6505', '325412', 'VA Loma Linda FDG');
  assert.ok(r.reasons.length >= 2);
  assert.ok(r.reasons.some((x) => /recorded rather than hidden/.test(x)),
    'the board must be able to show WHY the pipeline is thin, which needs the evidence kept');
  assert.ok(R.VERDICTS.includes(r.verdict), 'INELIGIBLE must be a declared verdict');
});
