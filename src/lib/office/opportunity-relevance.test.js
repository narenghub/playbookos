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

// ── ELIGIBILITY IS A PROFILE, NOT A CONSTANT ────────────────────────────────
//
// The first version of the licence bars wrote one afternoon's evidence into the engine as a
// permanent property: "Abiozen holds neither", "operates no laboratory". A QC and analytical
// laboratory is being built in Buffalo Grove, and a constant in a source file would have gone on
// contradicting it. These tests pin the property that replaced it.

const cap = (over = {}) => ({
  code: 'fda_establishment_registration',
  responsible_entity: 'Abiozen LLC',
  verification_status: 'verified',
  valid_from: '2026-01-01',
  valid_to: null,
  ...over,
});

const ABI = { biddingEntity: 'Abiozen LLC', asOf: new Date('2026-12-01T00:00:00Z') };

test('recording a credential lifts the bar, with no change to this file', () => {
  const notice = ['6505', '325412', '6505--Ramipril Capsules RFP', 'Supply of capsules.'];

  // Nothing recorded: barred. This is the state on 2026-12-01.
  const before = of(...notice);
  assert.strictEqual(before.verdict, 'INELIGIBLE');

  // Both required credentials recorded, verified, current, held by the bidding entity.
  const profile = R.credentialProfile([
    cap(),
    cap({ code: 'state_wholesale_distributor_licence' }),
  ], ABI);
  assert.deepStrictEqual(profile.held,
    ['fda_establishment_registration', 'state_wholesale_distributor_licence']);

  const after = R.assessRelevance({
    psc_code: notice[0], naics_code: notice[1], title: notice[2], description: notice[3],
  }, { credentials: profile });

  assert.notStrictEqual(after.verdict, 'INELIGIBLE', JSON.stringify(after.reasons));
  assert.strictEqual(after.eligibility_barred, false);
  assert.deepStrictEqual(after.missing_credentials, []);
  // A cleared bar is auditable, not invisible.
  assert.ok(after.reasons.some((x) => /eligibility satisfied/.test(x)), JSON.stringify(after.reasons));
});

test('a partially satisfied bar still bars, and says what is already held', () => {
  const profile = R.credentialProfile([cap()], ABI);
  const r = R.assessRelevance(
    { psc_code: '6505', naics_code: '325412', title: '6505--Ramipril Capsules RFP' },
    { credentials: profile });
  assert.strictEqual(r.verdict, 'INELIGIBLE');
  assert.deepStrictEqual(r.missing_credentials, ['state_wholesale_distributor_licence']);
  assert.ok(r.reasons.some((x) => /already held: fda establishment registration/.test(x)),
    JSON.stringify(r.reasons));
});

test('a planned credential reads as IN PROGRESS, never as absent', () => {
  // THE BUFFALO GROVE CASE. "Being built, not yet accredited" and "does not and will not exist"
  // are different answers, and a hard-coded exclusion only ever gives the second.
  const profile = R.credentialProfile([
    cap({ code: 'iso_17025', verification_status: 'planned', valid_from: '2027-03-01' }),
    cap({ verification_status: 'pending' }),
    cap({ code: 'state_wholesale_distributor_licence', verification_status: 'planned' }),
  ], ABI);
  assert.deepStrictEqual(profile.held, [], 'planned and pending are never held');
  assert.strictEqual(profile.planned.length, 3);

  const r = R.assessRelevance(
    { psc_code: '6505', naics_code: '325412', title: '6505--Ramipril Capsules RFP' },
    { credentials: profile });
  assert.strictEqual(r.verdict, 'INELIGIBLE');
  assert.ok(r.credentials_in_progress.length >= 1, JSON.stringify(r.credentials_in_progress));
  assert.ok(r.reasons.some((x) => /IN PROGRESS, NOT YET USABLE/.test(x)), JSON.stringify(r.reasons));
  assert.ok(r.reasons.some((x) => /with no code change/.test(x)));
});

test('an expired credential stops counting on the day it expires', () => {
  // A constant cannot express this at all, which is the other half of why it had to go.
  const rows = [cap({ valid_to: '2026-11-30' }), cap({ code: 'state_wholesale_distributor_licence' })];

  const lapsed = R.credentialProfile(rows, ABI);
  assert.deepStrictEqual(lapsed.held, ['state_wholesale_distributor_licence']);
  assert.ok(lapsed.planned.some((p) => p.expired_on === '2026-11-30'),
    'an expiry is reported as an expiry, not as never having existed');

  const stillValid = R.credentialProfile(rows,
    { biddingEntity: 'Abiozen LLC', asOf: new Date('2026-11-29T00:00:00Z') });
  assert.ok(stillValid.held.includes('fda_establishment_registration'));
});

test("a partner's credential never becomes ours", () => {
  // The partner manufacturer's ISO 17025 is real and is not Abiozen's. A bid by Abiozen LLC
  // cannot rest on it, and the registry's responsible_entity is what keeps them apart.
  const profile = R.credentialProfile([
    cap({ responsible_entity: 'Partner Manufacturing Pvt Ltd' }),
    cap({ code: 'state_wholesale_distributor_licence', responsible_entity: 'Partner Manufacturing Pvt Ltd' }),
  ], ABI);
  assert.deepStrictEqual(profile.held, []);
  assert.strictEqual(profile.held_by_other_entity.length, 2);

  const r = R.assessRelevance(
    { psc_code: '6505', naics_code: '325412', title: '6505--Ramipril Capsules RFP' },
    { credentials: profile });
  assert.strictEqual(r.verdict, 'INELIGIBLE');
  // Visible, because a teaming arrangement is a legitimate route and an invisible credential
  // cannot be considered.
  assert.strictEqual(r.credentials_held_by_other_entity.length, 2);
});

test('no bidding entity means nothing can be attributed, and it says so', () => {
  const profile = R.credentialProfile([cap()], { asOf: new Date('2026-12-01T00:00:00Z') });
  assert.deepStrictEqual(profile.held, []);
  assert.match(profile.note, /no bidding entity was supplied/);
});

test('an empty profile is reported as no input, not as a finding about the company', () => {
  const profile = R.credentialProfile([], ABI);
  assert.deepStrictEqual(profile.held, []);
  assert.match(profile.note, /absence of input and is not a finding about the company/);
});

test('no bar text asserts what Abiozen lacks', () => {
  // A bar states what the NOTICE requires. The moment one states what we do not hold, it is a
  // hard-coded exclusion again.
  const texts = [
    ...R.LICENCE_BARS.map((b) => b[1]),
    ...Object.values(R.PSC_BARS).map((b) => b[0]),
  ];
  for (const t of texts) {
    assert.doesNotMatch(t, /Abiozen (holds|has|does not|operates)/i, t);
    assert.doesNotMatch(t, /\b(we|our)\b/i, t);
    assert.match(t, /requires|is a regulated|Federal Supply Class/i, t);
  }
});

test('a credential window is compared as a date, not as a weekday name', () => {
  // THE SIXTH INSTANCE OF A BUG THAT HAS SHIPPED FIVE TIMES. Postgres returns DATE columns as Date
  // OBJECTS, and String(new Date('2027-03-01')).slice(0, 10) is "Mon Mar 01". Compared against an
  // ISO day that sorts by weekday name — 'M' > '2' — so a credential valid from 2027 reads as
  // current today and an expired one never lapses. Nothing throws.
  //
  // The repo's own sweep in scripts/check-opportunity-tracker.js caught the pattern. This pins the
  // BEHAVIOUR, because a sweep only catches the spelling it knows and the next way to write it
  // wrongly will be spelled differently.
  const future = R.credentialProfile(
    [cap({ valid_from: new Date('2027-03-01T00:00:00Z') })], ABI);
  assert.deepStrictEqual(future.held, [],
    'a credential that becomes valid in 2027 is NOT held on 2026-12-01');
  assert.ok(future.planned.some((p) => p.expected_from === '2027-03-01'));

  const lapsed = R.credentialProfile(
    [cap({ valid_to: new Date('2026-01-01T00:00:00Z') })], ABI);
  assert.deepStrictEqual(lapsed.held, [], 'a credential that expired in January is not current');
  assert.ok(lapsed.planned.some((p) => p.expired_on === '2026-01-01'));

  const current = R.credentialProfile(
    [cap({ valid_from: new Date('2026-01-01T00:00:00Z'), valid_to: new Date('2027-01-01T00:00:00Z') })],
    ABI);
  assert.deepStrictEqual(current.held, ['fda_establishment_registration']);
});

// ── CAN WE PERFORM IT, WHICH IS NOT MAY WE SUPPLY IT ────────────────────────
//
// Found by running the whole pipeline end to end against the two real sequencing solicitations.
// It produced the right answers for entirely the wrong reasons, which is worse than wrong ones:
// NIEHS came out PREPARE with "response deadline not confirmed by a person" as the ONLY blocker,
// on a contract needing Sanger and whole-plasmid sequencing at 2,000-3,000 samples a month.

const NIEHS_SOW = 'Independently and not as an agent of the Federal Government, the Contractor '
  + 'shall provide all qualified personnel, supervision, services, materials, supplies, equipment, '
  + 'software, facilities, transportation, and other resources necessary to perform the work '
  + "described in this SOW. The Contractor shall maintain sufficient personnel, instrumentation "
  + 'and laboratory capacity throughout the period of performance. Capability to perform '
  + 'high-throughput Sanger DNA sequencing using appropriate automated instrumentation.';

const USGS_FACTOR_A = 'Evaluation Factor A: Qualifications. Offerors shall provide a listing of '
  + 'equipment on-site that will be used to complete work as described in the Performance Work '
  + 'Statement and provide dates of the last calibration. Offerors shall provide a listing of '
  + 'personnel who will perform the work on-site.';

test('a notice requiring work on the contractor\'s own premises is PARTNER_REQUIRED', () => {
  for (const [label, docText] of [['NIEHS', NIEHS_SOW], ['USGS', USGS_FACTOR_A]]) {
    const r = R.assessRelevance(
      { naics_code: '541714', title: 'Sequencing services', description: '' },
      { credentials: R.credentialProfile([], ABI), documentText: docText });
    assert.strictEqual(r.verdict, 'PARTNER_REQUIRED', `${label}: ${JSON.stringify(r.reasons)}`);
    assert.ok(r.missing_capabilities.length, `${label} names no missing capability`);
    assert.strictEqual(r.partner_required, true);
    // NOT an eligibility bar. Nothing here is unlawful; it is unperformed.
    assert.strictEqual(r.eligibility_barred, false);
    assert.deepStrictEqual(r.missing_credentials, [],
      'a capability gap must not be reported as a missing licence — "build a laboratory" and '
      + '"obtain a licence" do not belong in the same list');
    // And it is explicitly not an exclusion, because a partner may legitimately fulfil it.
    assert.ok(r.reasons.some((x) => /NOT EXCLUDED/.test(x)));
    assert.strictEqual(r.verification_task.kind, 'assess_partner_feasibility');
  }
});

test('recording the laboratory capability lifts the partner requirement', () => {
  // The Buffalo Grove case again, from the other side: when the laboratory is verified in the
  // registry, these notices stop requiring a partner. No code change.
  const held = R.credentialProfile([
    cap({ code: 'on_site_laboratory' }),
    cap({ code: 'sequencing_laboratory' }),
    cap({ code: 'iso_17025' }),
  ], ABI);
  const r = R.assessRelevance(
    { naics_code: '541714', title: 'Sequencing services', description: '' },
    { credentials: held, documentText: NIEHS_SOW });
  assert.notStrictEqual(r.verdict, 'PARTNER_REQUIRED', JSON.stringify(r.reasons));
  assert.deepStrictEqual(r.missing_capabilities, []);
});

test('a planned laboratory reads as in progress, not as absent', () => {
  const planned = R.credentialProfile([
    cap({ code: 'on_site_laboratory', verification_status: 'planned', valid_from: '2027-06-01' }),
  ], ABI);
  const r = R.assessRelevance(
    { naics_code: '541714', title: 'Sequencing services', description: '' },
    { credentials: planned, documentText: USGS_FACTOR_A });
  assert.strictEqual(r.verdict, 'PARTNER_REQUIRED');
  assert.ok(r.capabilities_in_progress.some((p) => p.code === 'on_site_laboratory'));
  assert.ok(r.reasons.some((x) => /IN PROGRESS/.test(x)), JSON.stringify(r.reasons));
});

// ── THE VETOES MUST NOT RUN OVER FAR BOILERPLATE ────────────────────────────

test('attachment text does not feed the scoring vetoes', () => {
  // THE SECOND HALF OF THE SAME DISCOVERY. Passing a full solicitation corpus as `description`
  // made the engine reject the USGS amplicon contract as "defense systems work — missile" and
  // "construction work — construction". Both words are in FAR clause boilerplate inside a
  // 108,000-character base solicitation. The right verdict for a reason that had nothing to do
  // with the contract — and without those two words it would have come out PREPARE.
  //
  // The vetoes are calibrated for a notice title and a synopsis. Across every attachment they
  // stop discriminating, because a long federal solicitation eventually contains every word.
  const boilerplate = 'TRANSPORTATION OF SUPPLIES BY SEA. NOTICE OF PRIORITY RATING FOR NATIONAL '
    + 'DEFENSE. Clauses applicable to construction and to missile systems are incorporated by '
    + 'reference. ' + USGS_FACTOR_A;

  // As documentText: the capability bar fires and the vetoes do not get a vote.
  const correct = R.assessRelevance(
    { naics_code: '541714', title: 'Q--AMPLICON SEQUENCING SERVICES', description: '' },
    { credentials: R.credentialProfile([], ABI), documentText: boilerplate });
  assert.strictEqual(correct.verdict, 'PARTNER_REQUIRED', JSON.stringify(correct.reasons));
  assert.deepStrictEqual(correct.vetoes, [],
    'FAR boilerplate in an attachment must not veto the notice');

  // The vetoes still work where they belong — on the notice's own text.
  const genuine = R.assessRelevance({
    naics_code: '541380', psc_code: 'H219',
    title: 'USNS KAISER Ultrasonic Gauging Hull Special Survey', description: 'Hull survey.',
  }, { credentials: R.credentialProfile([], ABI) });
  assert.ok(genuine.vetoes.length, 'a hull survey in the notice title must still be vetoed');
  assert.strictEqual(genuine.verdict, 'NOT_RELEVANT');
});

test('PARTNER_REQUIRED is a declared verdict and scores below the queue threshold', () => {
  assert.ok(R.VERDICTS.includes('PARTNER_REQUIRED'));
  const r = R.assessRelevance(
    { naics_code: '541714', title: 'Sequencing', description: '' },
    { credentials: R.credentialProfile([], ABI), documentText: NIEHS_SOW });
  assert.ok(r.score < R.RELEVANT_AT,
    'a consumer reading only the number must not treat this as queue-ready');
  assert.ok(r.score > 0, 'nor as irrelevant — the work IS our line and a partner route is real');
});

// ── THE BUSINESS CORRECTION OF 2026-12-02 ───────────────────────────────────
//
// Owner: "research chemicals, building blocks, intermediates, APIs, stable isotope-labeled
// molecules, custom synthesis, analytical testing and qualified CRO partnerships… Finished
// pharmaceutical distribution, clinical diagnostic testing, unrelated instruments and unrelated
// defense work are not our current priority."
//
// Driven by a measurement of the 197 stored opportunities, whose PSC families were:
//   AC 60 · 66 20 · AN 18 · AJ 14 · 65 7 · B5 6 · 68 5 · AR 5 · H2 4 · Q3 4 · AS 3 · R4 2

test('PSC 6640 laboratory supplies scores — it was the largest harvested category and scored nothing', () => {
  const r = of('6640', '325998', 'Laboratory Consumables and Reagents, Annual Requirement');
  assert.ok(r.score >= 60, `6640 scored ${r.score}: ${JSON.stringify(r.reasons)}`);
  assert.ok(r.lines.includes('molecule_commerce'));
  assert.ok(['RELEVANT', 'MARGINAL'].includes(r.verdict), r.verdict);
});

// The four-digit code REPLACES the family prior. Added together, 6810's 85 and family 68's 80 would
// clamp at 100 — a ceiling reached for the wrong reason, and indistinguishable from a perfect fit.
test('a four-digit code replaces the family prior rather than stacking with it', () => {
  const r = of('6810', null, 'Reagent grade solvents');
  const priorReasons = r.reasons.filter((x) => /^PSC 6810/.test(x));
  assert.strictEqual(priorReasons.length, 1, `expected one PSC reason, got ${JSON.stringify(priorReasons)}`);
  assert.ok(/\+85\]/.test(priorReasons[0]), priorReasons[0]);
  assert.ok(!priorReasons[0].includes('(68)'), 'the family label leaked into a four-digit match');
});

test('clinical diagnostic testing is no longer the heaviest weight in the engine', () => {
  const heaviest = Math.max(...Object.values(R.PSC_FAMILY).map((f) => f.base));
  assert.ok(R.PSC_FAMILY.Q3.base < heaviest,
    `Q3 is ${R.PSC_FAMILY.Q3.base} and the heaviest family prior is ${heaviest}`);
  const topGroup = Math.max(...Object.values(R.PSC_GROUP).map((g) => g.base));
  assert.ok(R.PSC_FAMILY.Q3.base < topGroup,
    'clinical testing outranks the core product codes');
});

// Finished pharmaceutical distribution: scored zero, and the reason has to SAY why rather than
// leaving a reader to infer it from an absence.
// My first version of this test asserted the wrong mechanism and failed, which was the useful
// outcome: 6505 is stopped by the INELIGIBLE bar in PSC_BARS BEFORE scoring runs, so the PSC_GROUP
// row never executes. The bar's reason is the better one — it names the registrations required and
// says 6810 and 6550 are unaffected — so the test now asserts what actually protects the board.
test('finished pharmaceutical distribution is barred, and the bar spares research chemicals', () => {
  const r = of('6505', null, 'Pharmaceuticals, annual supply');
  assert.strictEqual(r.verdict, 'INELIGIBLE', JSON.stringify(r.reasons));
  assert.ok(r.reasons.some((x) => /establishment registration/i.test(x)), JSON.stringify(r.reasons));
  // The bar must not spill onto the core business.
  assert.notStrictEqual(of('6810', null, 'Reagent grade solvents').verdict, 'INELIGIBLE');
  assert.notStrictEqual(of('6550', null, 'Diagnostic reagents, bulk').verdict, 'INELIGIBLE');
});

test('unrelated instruments carry little or nothing', () => {
  assert.strictEqual(R.PSC_GROUP['6625'].base, 0);
  assert.ok(R.PSC_GROUP['6630'].base <= 10, 'a chemical ANALYSIS INSTRUMENT is not a chemical');
});

// ── The vocabulary the engine did not have ──────────────────────────────────
//
// "deuterated" was the only isotope word in the table, so none of the ways a chemist actually
// writes a label scored at all.
test('stable isotope-labeled molecules are recognised in the forms chemists write', () => {
  for (const t of [
    'Stable Isotope Labeled Internal Standards for LC-MS',
    'Supply of 13C-labeled amino acids',
    'Isotopically enriched 15N compounds',
    'D6-labeled surrogate standard procurement',
  ]) {
    const r = of(null, null, t);
    assert.ok(r.score > 0, `no evidence fired for: ${t}`);
    assert.ok(r.lines.includes('molecule_commerce'), `${t} → ${JSON.stringify(r.lines)}`);
  }
});

test('building blocks and intermediates are recognised', () => {
  for (const t of [
    'Synthetic intermediates for medicinal chemistry programme',
    'Boronic acid building blocks, catalogue quantities',
    'Key intermediate supply, 5 kg',
  ]) {
    const r = of(null, null, t);
    assert.ok(r.score > 0, `no evidence fired for: ${t}`);
    assert.ok(r.lines.includes('molecule_commerce'), t);
  }
});

test('grade and purity specifications corroborate a molecule purchase', () => {
  const r = of(null, null, 'Sodium chloride, USP-grade, purity not less than 99.5%');
  assert.ok(r.score > 0, JSON.stringify(r.reasons));
  assert.ok(r.lines.includes('molecule_commerce'));
});

// The negative control for the whole correction: unrelated defense R&D is the largest family in the
// feed (AC, 60 of 197) and must stay out. If this ever passes as relevant, the correction above has
// widened the net rather than aimed it.
test('unrelated defense R&D stays out', () => {
  const r = of('AC', null, 'Advanced Metal Castings R&D for Naval Propulsion');
  assert.ok(['NOT_RELEVANT', 'MARGINAL'].includes(r.verdict), `${r.verdict} score=${r.score}`);
});

// ── PSC 6640 IS "EQUIPMENT **AND** SUPPLIES", AND I SCORED THE WRONG HALF ─────
//
// I raised 6640 to 75 on 2026-12-02 because it was the largest contributor in the feed, and
// reported the resulting "RELEVANT 34 → 55" as progress. The workflow demonstration then picked the
// top-ranked 6640 notice: "Induction heater with water chiller option".
//
// All 22 open 6640 titles, read: 21 are capital equipment. Exactly one is a consumable. So the
// improvement was mostly the "unrelated instruments" the owner excluded by name. Measuring the SIZE
// of a category is not measuring its RELEVANCE.
//
// These are REAL titles from the live feed, not invented ones.
test('capital equipment under a laboratory PSC is not relevant', () => {
  for (const t of [
    'RFP-A27-0598 Induction heater with water chiller option',
    'Programmable AC/DC Power Supply System',
    'Portable Handheld NIR Analyzer for Cannabis and Drug Screening',
    'ION SOURCE CONTROLLERS',
    'Brand Name or Equal Sepor, Inc. Instruments',
    'Two-Zone Tube Furnace Integrated with Glovebox and Purification System',
    'Hitachi X-MET8000 Expert Geo XRFs & Accessories',
    'Two Automated SPE Units',
    'Tektronix TDP1500 differential probe',
    '3D Laser Sensor',
    'Eriez Model L-8 Wet Electromagnetic Separator',
    'Baxter/Hill-Rom Helux Pro Surgical Light System',
  ]) {
    const r = of('6640', null, t);
    assert.strictEqual(r.verdict, 'NOT_RELEVANT', `${t} → ${r.verdict} (${r.score})`);
  }
});

// The other half must still come through, or the veto has simply closed the category.
test('consumables and labware under the same PSC still come through', () => {
  for (const t of [
    'Laboratory Consumables and Reagents, Annual Requirement',
    'Pipette tips and microplates, annual supply',
    'STOPPER,BOTTLE',
    'Culture media and agar plates, recurring supply',
    'Chromatography column and syringe filters',
  ]) {
    const r = of('6640', null, t);
    assert.ok(['RELEVANT', 'MARGINAL'].includes(r.verdict), `${t} → ${r.verdict} (${r.score})`);
  }
});

// The plural bug, twice in one day: \b(controller)\b cannot match "CONTROLLERS". Pinned, because it
// is the specific way these pattern tables fail and I have now made it in both directions.
test('equipment vetoes match plural forms', () => {
  for (const t of ['CONTROLLERS', 'power supplies', 'differential probes', 'laser sensors',
    'tube furnaces', 'analyzers', 'spectrometers', 'centrifuges']) {
    const r = of('6640', null, `Procurement of ${t} for the laboratory`);
    assert.strictEqual(r.verdict, 'NOT_RELEVANT', `plural "${t}" → ${r.verdict} (${r.score})`);
  }
});

// A chromatography COLUMN is a consumable; a chromatograph is an instrument. The negative lookahead
// is the only thing separating them and it would be silently lost in a refactor.
test('a chromatography column is not a chromatograph', () => {
  assert.ok(['RELEVANT', 'MARGINAL'].includes(of('6640', null, 'Chromatography column, C18, 10 pack').verdict));
  assert.strictEqual(of('6640', null, 'Gas chromatograph with autosampler').verdict, 'NOT_RELEVANT');
});
