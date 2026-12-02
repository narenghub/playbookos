// ── IS THIS OPPORTUNITY ANYTHING TO DO WITH ABIOZEN? ─────────────────────────
//
// A separate question from opportunity-qualify.js, and asked first.
//
//   RELEVANCE  — is this procurement in our business at all?        (this file)
//   QUALIFICATION — do we hold evidence we can deliver it?          (opportunity-qualify.js)
//
// They were conflated, and the cost was visible: of 149 live solicitations, 69 were R&D for
// defense systems — metal castings, test ranges, ship simulators — every one of them sitting in
// the owner's review queue as NEEDS_REVIEW, indistinguishable from the VA laboratory contract
// that was actually worth bidding. A queue where 7 in 10 items are noise is a queue nobody reads,
// and a board nobody reads is worse than no board.
//
// ── WHY NOT JUST FILTER ON NAICS ─────────────────────────────────────────────
//
// Because NAICS says what kind of company, not what is being bought, and the real data proves it
// both ways:
//
//   541715  R&D in physical/engineering/life sciences — 115 of our 149 records. It holds
//           "2027 NIAID DMID Omnibus BAA" AND "Advanced Metal Castings R&D". One code, two
//           completely different businesses.
//   541380  Testing laboratories — holds "Laboratory Analysis of Water Samples" AND
//           "USNS KAISER Ultrasonic Gauging Hull Special Survey". Also "TDA Isolated Phase Bus
//           and Duct Inspection". A testing-laboratory NAICS on a hull survey.
//
// So NAICS is kept as a weak corroborating signal only. The work is done by PSC — the Product
// Service Code, which describes what the government is buying — corroborated or vetoed by the
// solicitation text, which we already store for 147 of 149 records.
//
// ── WHY PSC ALONE IS NOT ENOUGH EITHER ───────────────────────────────────────
//
// The PSC family is a strong prior, not an answer. Observed, in our own live data:
//
//   H389  "AMS Designated Laboratory Meat Testing Services"        — ours
//   H219  "USNS KAISER Ultrasonic Gauging Hull Special Survey"     — not ours
//
// Same H family (quality control, testing and inspection). One is a laboratory contract and one
// is a diver with a thickness gauge. Only the words separate them. Hence: prior from the PSC
// family, then evidence from the text to confirm, then vetoes for the physical-plant work that
// keeps turning up under laboratory codes.
//
// ── WHAT THIS MODULE WILL NOT DO ─────────────────────────────────────────────
//
// 1. It will not delete or hide anything. NOT_RELEVANT is a stored verdict carrying its reasons,
//    not a silent drop. If this engine is wrong about a contract, the owner can see that it was
//    wrong and why — which is the only way it ever gets fixed.
// 2. It will not claim capability. A high relevance score says "this is our kind of work", never
//    "we can do it". That remains opportunity-qualify.js's question, answered against the
//    verified-capability registry.
// 3. It will not invent a line. Where the signals support no business line, the verdict is
//    NOT_RELEVANT with "no business line could be identified" — not a guess at the nearest one.
'use strict';

const { BUSINESS_LINES } = require('./intake-schema');
const { isoDay, onOrBefore, onOrAfter } = require('./iso-day');

// ── THE PRIOR: PSC FAMILY ────────────────────────────────────────────────────
//
// Keyed on the first two characters of the PSC. Every entry below is annotated with a real title
// observed in production on 2026-11-09, so the next person can check the judgement rather than
// trust it. `base` is the starting score out of 100; `lines` are the candidate business lines.
//
// A base of 0 does not disqualify — strong text evidence can still carry a record to MARGINAL.
// What a 0 does is refuse to carry it on the code alone.
const PSC_FAMILY = Object.freeze({
  // ── R&D (A-family). Overwhelmingly defence and engineering. One exception that matters. ──
  AN: { base: 70, lines: ['analytical_services', 'custom_synthesis'],
    note: 'R&D, medical — "2027 NIAID DMID Omnibus BAA", "BARDA DRIVe EZ-BAA", "ARPA-H EHI"' },
  AC: { base: 0, lines: [], note: 'R&D, defense systems — "Advanced Metal Castings R&D"' },
  AG: { base: 0, lines: [], note: 'R&D, building/construction — "Building America SME Support"' },
  AH: { base: 0, lines: [], note: 'R&D, civil works — "ERDC Civil Works Strategic"' },
  AR: { base: 0, lines: [], note: 'R&D, space — "CSO for Space Domain Awareness"' },
  AS: { base: 0, lines: [], note: 'R&D, transport/exploratory — "ITS4US Deployment Accelerator"' },
  // General science: a mixed bag that only the text can resolve. "SBIR FY26 Phase I BAA" may carry
  // biomedical topics; "ARMY APPLICATIONS LABORATORY BAA" does not. Low prior, decided by evidence.
  AJ: { base: 20, lines: ['analytical_services', 'custom_synthesis'],
    note: 'R&D, general science — "SBIR FY26 Phase I BAA" vs "2026 ERDC BAA"' },

  // ── Special studies and analysis (B-family). Laboratory analysis lives here. ──
  B5: { base: 55, lines: ['analytical_services'],
    note: 'studies/analysis — "Sample Analysis, Maurepas cyanotoxin", "Laboratory Analysis of Water Samples"' },

  // ── Medical services (Q-family). Clinical delivery, which is NOT the current priority. ──
  Q3: { base: 40, lines: ['analytical_services'],
    note: 'medical laboratory testing — clinical diagnostics, OUTSIDE the current priority as of '
      + '2026-12-02; still scoreable because analytical testing of materials is in scope, but no '
      + 'longer the heaviest weight in the engine ("New Reference Lab Testing | VISN 15")' },
  Q5: { base: 30, lines: ['analytical_services'],
    note: 'medical services — pathology and clinical service delivery, outside the current priority '
      + '("NWI Offsite Pathology Services")' },

  // ── Quality control, testing and inspection (H-family). Genuinely split; text decides. ──
  H3: { base: 25, lines: ['analytical_services'],
    note: 'test and inspection — "AMS Designated Laboratory Meat Testing" vs "Isolated Phase Bus and Duct Inspection"' },
  H9: { base: 35, lines: ['analytical_services'],
    note: 'other inspection — "Biological Sampling and Analysis, Pharmacy Clean Room"' },
  H2: { base: 0, lines: [], note: 'equipment inspection — "USNS KAISER Ultrasonic Gauging Hull Survey"' },

  // ── Goods. When the government buys the molecule itself. ──
  //
  // These are now a FALLBACK. The 65 and 66 families each span products Abiozen supplies and
  // products it has nothing to do with — 6810 reagent chemicals and 6515 surgical instruments are
  // both "goods", and only one is a molecule — so the discriminating weight lives in PSC_GROUP
  // below, on the full four-character code.
  65: { base: 55, lines: ['molecule_commerce'],
    note: 'medical and laboratory goods — a broad family; the four-digit code decides' },
  66: { base: 10, lines: [],
    note: 'instruments and laboratory equipment — mostly instruments, which are not the business; '
      + '6640 laboratory supplies is the exception and is scored on its own code' },
  68: { base: 80, lines: ['molecule_commerce'],
    note: 'chemicals, dyes, gases, chemical specialties' },
  87: { base: 60, lines: ['molecule_commerce'], note: 'agricultural chemicals (older coding)' },

  // ── Known-irrelevant service families, named so the reason is specific. ──
  J0: { base: 0, lines: [], note: 'equipment maintenance — "Granite Surface Plate Calibration"' },
  F1: { base: 10, lines: ['analytical_services'],
    note: 'environmental services — "D AND D LABORATORY STEAM & WATER TESTING"' },
  R4: { base: 0, lines: [], note: 'professional services — "Watercraft and Ship Simulator Support"' },
});

// ── THE FOUR-CHARACTER CODE, WHICH IS WHERE THE BUSINESS ACTUALLY LIVES ──────
//
// Added 2026-12-02 from a MEASUREMENT of the 197 stored opportunities, not from a guess. The PSC
// families present were:
//
//   AC 60 · 66 20 · AN 18 · AJ 14 · 65 7 · B5 6 · 68 5 · AR 5 · H2 4 · Q3 4 · AS 3 · R4 2
//
// Two things were wrong with that, and both are about weight landing in the wrong place.
//
// 1. FAMILY 66 HAD NO ENTRY AT ALL, so twenty records scored nothing and fell out as "not a family
//    this engine recognises". Among them is PSC 6640 — Laboratory Equipment and Supplies — which
//    sam-sgs.js harvests DELIBERATELY and which returned 27 biddable notices, the largest single
//    contributor of any filter. The harvester was fetching the most on-business category in the
//    feed and the scorer was discarding it for want of a table row.
//
// 2. Q3 CARRIED 85 — the highest weight in the engine — on four records, for medical laboratory
//    testing. The owner's instruction of 2026-12-02 puts clinical diagnostic testing outside the
//    current priority. Analytical TESTING of materials remains in scope; running clinical
//    diagnostics on patients is a different business, and the engine was ranking it top.
//
// Checked before the two-character family and REPLACES it rather than adding to it, so a code with
// its own weight is scored once. Where a four-digit code is absent the family prior still applies,
// which is why family 66 keeps a small non-zero value rather than nothing.
const PSC_GROUP = Object.freeze({
  // ── The core: the government buying the substance itself ──
  6810: { base: 85, lines: ['molecule_commerce'],
    note: 'chemicals — reagent and laboratory grades, the centre of the research-chemical business' },
  6850: { base: 80, lines: ['molecule_commerce'],
    note: 'miscellaneous chemical specialties' },
  // 6640 IS "LABORATORY EQUIPMENT **AND** SUPPLIES", AND THE TWO HALVES ARE OPPOSITE BUSINESSES.
  //
  // I set this to 75 on 2026-12-02 because 6640 was the largest contributor in the feed, and that
  // raise produced most of a "RELEVANT 34 → 55" improvement I reported as a win. Then the workflow
  // demonstration picked the top-ranked 6640 notice and it was "Induction heater with water chiller
  // option". Reading all 22 open 6640 titles: induction heaters, programmable power supplies, NIR
  // analyzers, ion source controllers, flotation cells, differential probes, robotic platforms, a
  // surgical light system, XRF guns, a tube furnace. TWENTY-ONE of the 22 are capital equipment.
  // Exactly one — "STOPPER,BOTTLE" — is a consumable.
  //
  // So the improvement was mostly the "unrelated instruments" the owner excluded by name, and I had
  // reported the count as progress without reading what was in it. Measuring the SIZE of a category
  // is not measuring its RELEVANCE, which is the same substitution this whole engine exists to stop.
  //
  // A weak prior now: 6640 is the right family and says nothing on its own. The consumable evidence
  // below has to carry it, and the capital-equipment veto takes it back down when the notice is for
  // an instrument.
  6640: { base: 20, lines: [],
    note: 'laboratory equipment AND supplies — the family is right and ambiguous; consumable '
      + 'evidence in the text has to carry it, because most of this family is instruments' },
  6820: { base: 65, lines: ['molecule_commerce'], note: 'dyes' },
  6830: { base: 55, lines: ['molecule_commerce'], note: 'gases — supplied, not manufactured' },

  // In-vitro diagnostic SUBSTANCES are a reagent purchase. That is a product, and distinct from
  // performing clinical diagnostics, which is not the current priority.
  6550: { base: 45, lines: ['molecule_commerce'],
    note: 'in-vitro diagnostic substances — a reagent purchase, not a diagnostic service' },

  // ── Explicitly outside the current priority, scored so the REASON is specific ──
  // UNREACHABLE, AND KEPT DELIBERATELY. PSC_BARS returns INELIGIBLE for 6505 before scoring is
  // reached, with a better reason than this one — it names the FDA establishment registration and
  // state wholesale distributor licence, and says explicitly that 6810 research chemicals and 6550
  // diagnostic reagents are unaffected. This row therefore never executes. It is here so that a
  // reader of the priority table is not left to infer the exclusion from an absence, and it is
  // labelled unreachable so nobody mistakes it for the control that does the work.
  6505: { base: 0, lines: [],
    note: 'drugs and biologicals — finished pharmaceutical distribution, outside the current '
      + 'priority (the operative control is the INELIGIBLE bar in PSC_BARS, not this row)' },
  6515: { base: 0, lines: [], note: 'medical and surgical instruments — not the business' },
  6630: { base: 10, lines: [],
    note: 'chemical analysis instruments — the instrument, not the chemical' },
  6665: { base: 10, lines: [], note: 'hazard-detecting instruments — an instrument' },
  6625: { base: 0, lines: [], note: 'electrical measurement instruments — not the business' },
});

// ── CORROBORATION: NAICS ─────────────────────────────────────────────────────
//
// Deliberately small weights. NAICS can nudge a record across a boundary; it can never carry one
// on its own, because 541715 alone would carry 115 of 149 straight into the queue.
const NAICS_BONUS = Object.freeze({
  325411: 20, 325412: 20, 325413: 18, 325414: 15, 325199: 15, 325998: 12,
  621511: 20, 541380: 10, 541714: 12, 541713: 8, 541715: 4, 541940: 8,
  424210: 15, 423450: 10,
});

// ── EVIDENCE: what the solicitation actually says ────────────────────────────
//
// Each pattern carries the line it supports and what it is worth. Weights are small on purpose —
// evidence accumulates, so a genuine laboratory solicitation trips several of these, while a
// passing mention of "analysis" in a shipbuilding notice trips one.
const EVIDENCE = Object.freeze([
  // Analytical / CRO services
  [/\b(clinical|reference|diagnostic|pathology|toxicolog\w*|microbiolog\w*)\s+(lab|laborator)/i, 14, 'analytical_services'],
  [/\b(specimen|sample)\s+(collection|analysis|testing|handling|transport)/i, 12, 'analytical_services'],
  [/\b(assay|bioassay|immunoassay|ELISA|PCR|qPCR|sequencing)\b/i, 12, 'analytical_services'],
  [/\b(HPLC|UPLC|LC-MS|GC-MS|ICP-MS|mass spectrometr\w*|chromatograph\w*)\b/i, 14, 'analytical_services'],
  [/\b(method validation|stability stud\w*|bioanalytical|potency testing|sterility testing)\b/i, 14, 'analytical_services'],
  [/\b(CLIA|CAP[- ]accredited|ISO[\/ ]?IEC 17025|GLP|good laboratory practice)\b/i, 12, 'analytical_services'],
  [/\b(contract research organization|CRO)\b/i, 10, 'analytical_services'],

  // Molecules and chemistry
  [/\b(CAS\s*(no\.?|number|#)?\s*\d{2,7}-\d{2}-\d)\b/i, 18, 'molecule_commerce'],
  [/\b(active pharmaceutical ingredient|\bAPI\b|drug substance|drug product)\b/i, 14, 'molecule_commerce'],
  [/\b(reference standard|certified reference material|analytical standard)\b/i, 14, 'molecule_commerce'],
  [/\b(reagent|compound librar\w*|research chemical|fine chemical|excipient)\b/i, 10, 'molecule_commerce'],
  [/\b(impurit\w*|metabolite|isotope[- ]labell?ed|deuterated)\b/i, 12, 'molecule_commerce'],

  // ── Named by the owner on 2026-12-02 as core business, and absent from this table until now ──
  //
  // "research chemicals, building blocks, intermediates, APIs, stable isotope-labeled molecules,
  // custom synthesis, analytical testing and qualified CRO partnerships."
  //
  // Building blocks and intermediates had NO pattern at all, and the isotope pattern above missed
  // every way a chemist actually writes a label: "stable isotope", "13C", "15N", "D6", "C13-labeled".
  // A solicitation for deuterated internal standards is one of the most distinctly on-business
  // things in the feed, and it was scoring on the word "deuterated" alone or not at all.
  [/\b(stable[- ]isotope|isotopolog\w*|isotopically[- ]?(labell?ed|enriched))\b/i, 16, 'molecule_commerce'],
  [/(\b|[^A-Za-z])(13C|15N|2H|18O|D[0-9]{1,2})[- ](labell?ed|enriched|standard)/i, 16, 'molecule_commerce'],
  [/\b(internal standards?|surrogate standards?|spiking solutions?)\b/i, 12, 'molecule_commerce'],
  [/\b(building blocks?|synthetic intermediates?|key intermediates?|advanced intermediates?)\b/i, 14, 'molecule_commerce'],
  [/\b(boronic acids?|heterocycl\w*|amino acid derivatives?|protected amino acids?|linkers?)\b/i, 10, 'molecule_commerce'],
  [/\b(purity|assay)\s*(of\s*)?(>|≥|not less than)?\s*9[0-9](\.[0-9]+)?\s*%/i, 12, 'molecule_commerce'],
  [/\b(USP|EP|BP|JP|ACS)[- ]grade\b/i, 12, 'molecule_commerce'],

  // ── WHAT MAKES A 6640 NOTICE A SUPPLIES NOTICE RATHER THAN AN EQUIPMENT ONE ──
  // These are the words that distinguish the half of "Laboratory Equipment and Supplies" Abiozen
  // actually sells. Without one of them a 6640 notice stays on its weak prior.
  [/\b(reagents?|consumables?|labware|glassware|disposables?)\b/i, 30, 'molecule_commerce'],
  [/\b(pipette tips?|vials?|septa|stoppers?|cuvettes?|petri dishes?|microplates?)\b/i, 28, 'molecule_commerce'],
  [/\b(culture m(edia|edium)|agar|buffers?|standard solutions?|calibration standards?)\b/i, 28, 'molecule_commerce'],
  [/\b(chromatography column|SPE cartridges?|syringe filters?|membrane filters?)\b/i, 26, 'molecule_commerce'],

  // Synthesis
  [/\b(custom synthesis|contract manufactur\w*|route scouting|process chemistry)\b/i, 16, 'custom_synthesis'],
  [/\b(synthes\w+|scale[- ]?up|kilo ?lab|cGMP intermediate|peptide synthesis)\b/i, 12, 'custom_synthesis'],
  [/\b(preclinical|IND[- ]enabling|formulation development)\b/i, 10, 'custom_synthesis'],

  // Discovery / target work — the molecule platform's own territory, which is the
  // scientific_intelligence line, not synthesis. A sponsor asking which molecule to pursue is
  // buying the answer, not the compound.
  [/\b(target identification|target validation|hit[- ]to[- ]lead|lead optimi[sz]ation)\b/i, 14, 'scientific_intelligence'],
  [/\b(drug discovery|therapeutic candidate|mechanism of action)\b/i, 12, 'scientific_intelligence'],
  [/\b(disease[- ]target association|literature surveillance|evidence synthesis)\b/i, 10, 'scientific_intelligence'],

  // Fulfilment. NOTE: there is no 'scientific_fulfillment' business line — BUSINESS_LINES holds
  // exactly four values and that is not one of them, though opportunity-qualify.js maps several
  // NAICS codes to it. Supplying material IS molecule_commerce, so that is where this belongs.
  [/\b(laboratory suppl\w*|consumables|cold chain|controlled substance storage)\b/i, 10, 'molecule_commerce'],
  [/\b(distribut\w+ agreement|wholesale|drop[- ]ship)\b/i, 8, 'molecule_commerce'],
]);

// ── VETOES: physical-plant work wearing a laboratory code ────────────────────
//
// These keep appearing under NAICS 541380 and the H family. A veto subtracts hard, because the
// failure they prevent — a hull survey in a pharmaceutical bid queue — is the exact thing that
// made the board unreadable. Each is tied to a real observed title.
const VETOES = Object.freeze([
  [/\b(hull|vessel|shipboard|watercraft|USNS|ultrasonic gauging)\b/i, 60, 'marine or vessel work'],
  [/\b(HVAC|duct|boiler|steam plant|chiller|phase bus|switchgear)\b/i, 55, 'building plant work'],
  [/\b(simulator|training range|test range|live[- ]fire|munition|weapon|missile|warhead)\b/i, 70, 'defense systems work'],
  [/\b(metal casting|forging|machining|welding|composite structure)\b/i, 60, 'materials or manufacturing engineering'],
  [/\b(pavement|bridge|roadway|dredg\w+|levee|culvert)\b/i, 60, 'civil engineering work'],
  [/\b(janitorial|custodial|groundskeeping|landscap\w+|snow removal)\b/i, 70, 'facilities services'],
  [/\b(calibration of|surface plate|torque wrench|gauge block)\b/i, 40, 'instrument calibration, not analysis'],
  [/\b(software development|cybersecurity|help desk|IT support|cloud migration)\b/i, 55, 'information technology work'],
  [/\b(construction|renovation|roof replacement|demolition)\b/i, 65, 'construction work'],

  // ── CAPITAL EQUIPMENT WEARING A LABORATORY CODE ─────────────────────────
  //
  // The owner put "unrelated instruments" outside the current priority. PSC 6640 and 66xx are full
  // of them, and an instrument purchase is not a molecule purchase however laboratory it sounds.
  // Taken from the 22 open 6640 titles actually in the feed, not invented.
  [/\b(analyz|spectrometers?|spectrophotometers?|chromatograph(?!y column)|microscopes?|centrifuges?)\w*/i, 55, 'an analytical instrument, not a consumable'],
  [/\b(furnaces?|incubators?|autoclaves?|freezers?|cryo(cart|stat)s?|gloveboxe?s?|fume hoods?)\b/i, 55, 'laboratory capital equipment'],
  [/\b(power supp(ly|lies)|controllers?|probes?|sensors?|robotic platforms?|benchtop (instruments?|systems?)|XRFs?)\b/i, 50, 'an instrument or a component of one'],
  [/\b(induction heaters?|separators?|flotation|gradient makers?|light systems?|SPE units?)\b/i, 50, 'process or laboratory machinery'],
  [/\bbrand[- ]name or equal\b/i, 30, 'a named-make equipment buy, which a distributor of substances cannot satisfy'],
]);

// ── LICENCE BARS: RELEVANT WORK ABIOZEN MAY NOT LAWFULLY SUPPLY ──────────────
//
// ADDED 2026-12-01, because the scoring above gets this exactly backwards and the live board
// proved it.
//
// PSC family 65 carries a base of 85 — "drugs, biologicals, in-vitro diagnostics, laboratory
// supplies" — and that is correct about relevance and catastrophic as advice. Measured against the
// live index on 2026-12-01, the open 6505 notices in Abiozen's codes were: Minneapolis VAHCS FDG,
// Nitroglycerin SL Tablets, Radiopharmaceuticals for Muskogee VAMC, VA Loma Linda FDG, Ramipril
// Capsules, Sodium Bicarbonate injection, Morphine Sulfate Solution, Filgrastim Syringes, two
// influenza vaccines, and the Department of War Pharmacy Uniform Formulary. Every one scored
// RELEVANT and sorted to the top of the owner's queue. Abiozen cannot lawfully supply a single one
// of them.
//
// AN ELIGIBILITY BAR IS NOT A WEIGHT. The vetoes above subtract points, which is right for a hull
// survey — strong enough text evidence should be able to rescue a miscoded record. It is wrong
// here. A notice for morphine sulfate solution is genuinely, strongly relevant to a chemical
// distributor's vocabulary: it names a molecule, a grade and a quantity, and it would accumulate
// evidence hits all the way up. The reason not to bid it is not that it scored too low. It is that
// supplying it without DEA registration is a federal offence. No score may cross that, so this is
// evaluated before scoring and returns its own verdict.
//
// ── A BAR STATES WHAT THE NOTICE REQUIRES, NEVER WHAT WE LACK ────────────────
//
// CORRECTED 2026-12-01 (second pass). The first version of this list hard-coded the conclusion:
// each entry asserted that Abiozen "holds neither" the named instruments and "operates no
// laboratory". That is a snapshot of one afternoon's evidence written into the engine as a
// permanent property of the company — and it is wrong in the direction that does real damage,
// because a QC and analytical laboratory is being built in Buffalo Grove and the ISO 17025 that
// goes with it would have been contradicted by a constant in a source file.
//
// So a bar now declares ONLY the credential a notice requires. Whether Abiozen holds it is read
// from `verified_capabilities` — evidence-gated, dated, and scoped to the holding entity — and
// passed in. The consequences, all deliberate:
//
//   · Record an accreditation in the registry and the matching notices stop being barred. No code
//     change, no redeploy, no edit to this file.
//   · A credential whose validity window has closed stops counting on the day it closes, which a
//     constant can never express.
//   · Partner-held credentials do not silently become ours: the registry rows carry
//     responsible_entity, and the caller resolves them against the bidding entity.
//   · An empty profile bars everything. That is the conservative default and NOT a claim about
//     the company — it is the honest output of having been told nothing.
//
// A planned credential is reported as planned rather than absent. The Buffalo Grove laboratory is
// the case this exists for: "in development, not yet accredited" and "does not and will not exist"
// are different answers, and the second one is what a hard-coded exclusion keeps giving.
//
// STILL RECORDED, NEVER HIDDEN — the same rule the rest of this file obeys. These notices are the
// evidence for why the pipeline is thin. A board that silently dropped them would show the owner an
// empty page and explain nothing.
const LICENCE_BARS = Object.freeze([
  [/\b(radiopharmaceutical\w*|fluorodeoxyglucose|FDG|F-?18|technetium|Tc-?99m?|radioisotope dose)\b/i,
    'radiopharmaceutical — requires an NRC or Agreement State radioactive materials licence and a '
    + 'registered radiopharmacy', ['nrc_materials_licence', 'radiopharmacy_registration']],

  [/\b(vaccine|biosimilar|filgrastim|epoetin|insulin|monoclonal antibod\w*|blood bank reagent)\b/i,
    'biologic, vaccine or blood product — requires an FDA biologics licence holder or an '
    + 'authorised distributor of record', ['fda_bla_or_authorised_distributor']],

  [/\b(morphine|oxycodone|hydrocodone|fentanyl|ketamine|methadone|buprenorphine|amphetamine)\b/i,
    'controlled substance — requires DEA registration', ['dea_registration']],
  [/\bschedule\s+(I{1,3}V?|[1-5])\s+(controlled substance|drug)/i,
    'controlled substance — requires DEA registration', ['dea_registration']],

  // Finished dosage form. The pharmaceutical presentations a pharmacy dispenses, as distinct from
  // research-grade material in a bottle. Anchored on the presentation word so that "sodium
  // bicarbonate, ACS grade, 500 g" stays addressable while "Sodium Bicarbonate Injection USP,
  // 50 mEq/50 mL vial" does not.
  [/\b(tablets?|capsules?|caplets?|suppositor\w+|pre-?filled syringes?|unit[- ]dose|oral solution|solution for injection|injectable|ophthalmic (solution|ointment)|transdermal patch)\b/i,
    'finished dosage form pharmaceutical for human administration — requires FDA establishment '
    + 'registration and a state wholesale drug distributor licence',
    ['fda_establishment_registration', 'state_wholesale_distributor_licence']],
  [/\bpharmacy\s+(uniform\s+)?formulary|\bprime vendor\b|\bdispens\w+ to patients\b/i,
    'pharmacy supply programme — requires a state wholesale drug distributor licence and an FDA '
    + 'registered establishment', ['state_wholesale_distributor_licence',
      'fda_establishment_registration']],
]);

// ── CAPABILITY BARS: WORK PERFORMED ON OUR OWN PREMISES ─────────────────────
//
// Added 2026-12-01, third pass, after running the whole pipeline end to end against the two real
// sequencing solicitations. It produced the right answers for entirely the wrong reasons, which is
// worse than producing wrong ones.
//
//   NIEHS 75N98027Q00090  →  PREPARE, "One thing stands between this and a bid",
//                            blocked only by "response deadline not confirmed by a person".
//
// That contract needs high-throughput Sanger and whole-plasmid sequencing at 2,000–3,000 samples
// per month, on the contractor's own instruments, with courier pickup from Research Triangle Park.
// The engine saw "sample collection" and "sequencing" in the text, scored them as analytical
// services, and concluded a deadline confirmation was the only thing in the way.
//
//   USGS 140G0226Q0047    →  SKIP, "Not our line of work", because the 108,000-character base
//                            solicitation contains the words "missile" and "construction" in FAR
//                            clause boilerplate.
//
// The right answer, by accident. Without those two words in the boilerplate it would also have
// been PREPARE.
//
// WHAT WAS MISSING IS NOT A SCORE. A licence bar asks "may we lawfully supply this"; this asks a
// different question — "is this work performed in a facility we operate" — and no amount of
// vocabulary fit answers it. Abiozen supplies material. A notice asking for a service performed on
// the contractor's premises with the contractor's instruments cannot be satisfied by supplying
// material, however well the molecule is known.
//
// IT IS NOT AN EXCLUSION EITHER, and that is the instruction this obeys: R&D must not be dropped
// wholesale, because a qualified partner may legitimately fulfil it. So the verdict is
// PARTNER_REQUIRED and the next step is a human feasibility assessment of two things the notice
// cannot answer — whether the solicitation permits the technical work to be subcontracted, and
// whether a partner holds the SPECIFIC capability. ISO 17025 and GLP/GCP are not evidence of a
// named instrument at a named throughput; the NIEHS review is the worked example.
//
// And it reads from the same profile the licence bars do, so the Buffalo Grove QC and analytical
// laboratory lifts these the moment it is recorded as verified — no code change.
const CAPABILITY_BARS = Object.freeze([
  [/\bequipment\s+on-?site\b|\blisting\s+of\s+personnel\s+who\s+will\s+perform\s+the\s+work\s+on-?site\b|\bon-?site\s+personnel\b/i,
    'the notice scores offerors on equipment and personnel AT THEIR OWN SITE',
    ['on_site_laboratory']],
  [/contractor'?s\s+(?:own\s+)?(?:laboratory|facility|facilities|premises)|\bat\s+the\s+Contractor'?s\s+facility\b/i,
    'the work is performed at the contractor\'s own facility',
    ['on_site_laboratory']],
  [/\b(?:sufficient|maintain)\s+(?:personnel,\s*)?instrumentation\s+and\s+laborator(?:y|ies)\s+capacity\b|\bsequencing\s+instrumentation\b/i,
    'the offeror must hold its own instrumentation and laboratory capacity',
    ['on_site_laboratory']],
  // A named sequencing platform. The USGS requirement is an operating Element AVITI, and the
  // government refused three separate requests to accept a substitute — including an Illumina
  // NextSeq 2000 from an actual university genomics core.
  [/\bAVITI\b|\bMiSeq\b|\bNextSeq\b|\bamplicon\s+sequencing\b|\bSanger\s+(?:DNA\s+)?sequencing\b|\bwhole-?plasmid\s+sequencing\b|\blibrary\s+prep(?:aration)?\b/i,
    'the notice requires sequencing performed on named instruments',
    ['sequencing_laboratory']],
  // Analytical testing performed by the offeror, as distinct from supplying a standard.
  [/\b(?:HPLC|GC-?MS|LC-?MS|ICP-?MS)\s+(?:assay|analysis|testing)\s+(?:shall|must|will)\s+be\s+performed\b|\bmethod\s+validation\s+(?:shall|must)\s+be\s+performed\b/i,
    'the notice requires analytical testing performed by the offeror',
    ['iso_17025']],
]);

/** Capability requirements a notice states, and which of them are unmet. */
function capabilityBars(text) {
  const hits = [];
  const seen = new Set();
  for (const [re, reason, missing] of CAPABILITY_BARS) {
    const m = String(text || '').match(re);
    if (!m) continue;
    if (seen.has(reason)) continue;
    seen.add(reason);
    hits.push({ matched: String(m[0]).slice(0, 48), reason, missing: [...missing] });
  }
  return hits;
}

// Score boundaries. RELEVANT goes to the owner's queue; MARGINAL is visible but separated;
// NOT_RELEVANT is recorded with its reasons and kept off the board.
const RELEVANT_AT = 60;
const MARGINAL_AT = 30;

// INELIGIBLE is listed first because it outranks every other verdict and is decided before any of
// them. It is not "very not relevant" — it means the work is squarely ours and we may not do it.
const VERDICTS = Object.freeze(['INELIGIBLE', 'PARTNER_REQUIRED', 'RELEVANT', 'MARGINAL', 'NOT_RELEVANT']);

// A BAR CARRIED BY THE CODE ITSELF, not by the words.
//
// Found while testing the text bars above against the live titles. Two of the open notices are
// called "6505--Sodium Bicarbonate (VA-27-00011802)" and "6505--Nitroglycerin SL Tablets" — and
// their descriptions are FOUR CHARACTERS LONG. The Nitroglycerin one trips the dosage-form
// pattern on its title. The sodium bicarbonate one trips nothing at all: no dosage word, no
// controlled substance, nothing. On text alone it reads as a bulk chemical, scores RELEVANT on
// PSC family 65's base of 85, and lands at the top of the queue — and it is a VA pharmaceutical
// buy for an injectable drug product.
//
// Which is the whole lesson: a text classifier cannot bar what the text does not say, and a title
// plus four characters says nothing. PSC 6505 is the Federal Supply Class for Drugs and
// Biologicals — pharmaceutical product for administration. Research-grade chemicals are 6810 and
// diagnostic reagents are 6550, both of which stay fully addressable. So the class is the bar,
// regardless of how little the notice bothers to say.
const PSC_BARS = Object.freeze({
  6505: ['Federal Supply Class 6505 is Drugs and Biologicals — pharmaceutical product intended '
    + 'for administration, which requires FDA establishment registration and a state wholesale '
    + 'drug distributor licence. Research chemicals (6810) and diagnostic reagents (6550) are '
    + 'unaffected by this bar.',
  ['fda_establishment_registration', 'state_wholesale_distributor_licence']],
  6508: ['Federal Supply Class 6508 is Medicated Cosmetics and Toiletries — a regulated drug '
    + 'product class requiring FDA establishment registration',
  ['fda_establishment_registration']],
});

/**
 * Resolve a credential profile from `verified_capabilities` rows.
 *
 * THE POINT OF THE WHOLE REFACTOR. Nothing in this module knows what Abiozen holds; it is told,
 * from rows whose `verification_status = 'verified'` is itself unreachable without evidence, a
 * verifier, a date and an approval id — a CHECK constraint enforces that, so a planned
 * accreditation cannot be promoted by editing one column.
 *
 * Three filters, each guarding a different way of accidentally claiming a credential:
 *
 *   · status must be 'verified'. 'planned' and 'pending' are reported separately, never held.
 *   · the validity window must contain `asOf`. An accreditation expiring tomorrow counts today
 *     and stops counting the day after, with no code change and no cron.
 *   · responsible_entity must be the bidding entity. The partner manufacturer's ISO 17025 is
 *     real and is not Abiozen's, and a bid by Abiozen LLC cannot rest on it.
 *
 * @param {object[]} rows   verified_capabilities rows
 * @param {object} opts     biddingEntity (required to count anything), asOf
 */
function credentialProfile(rows = [], { biddingEntity = null, asOf = new Date() } = {}) {
  // isoDay and the comparison helpers, NOT String().slice(0, 10) — see src/lib/office/iso-day.js.
  // The first version of this function used the naive form and the sweep in
  // scripts/check-opportunity-tracker.js caught it, which is the sixth time that coercion has been
  // written in this repo. Postgres hands back DATE columns as Date objects, and
  // String(new Date('2027-03-01')).slice(0, 10) is "Mon Mar 01" — compared against an ISO day it
  // sorts by weekday name, so a credential valid from 2027 would have counted as current today
  // and an expired one would never have lapsed. Nothing would have thrown.
  const day = isoDay(asOf);
  const norm = (x) => String(x || '').trim().toLowerCase();
  const wanted = norm(biddingEntity);

  const held = new Set();
  const planned = new Map();
  const heldByOthers = new Map();

  for (const r of rows) {
    const code = norm(r.code);
    if (!code) continue;
    const entity = norm(r.responsible_entity);
    const inWindow = (!r.valid_from || onOrBefore(r.valid_from, day))
      && (!r.valid_to || onOrAfter(r.valid_to, day));

    if (r.verification_status !== 'verified' || !inWindow) {
      // Planned, pending, disputed, revoked, or outside its window. Worth reporting — "being
      // built" is a different answer from "absent" — and not worth counting.
      if (!planned.has(code)) {
        planned.set(code, {
          code,
          status: r.verification_status,
          entity: r.responsible_entity || null,
          expected_from: isoDay(r.valid_from),
          expired_on: r.valid_to && isoDay(r.valid_to) < day ? isoDay(r.valid_to) : null,
        });
      }
      continue;
    }

    // Verified and current — but whose?
    if (!wanted) {
      // No bidding entity supplied, so no row can be attributed. Refusing to count is the only
      // safe reading: counting them would let one entity's accreditation qualify another's bid.
      heldByOthers.set(code, r.responsible_entity || null);
      continue;
    }
    if (entity && entity !== wanted) {
      heldByOthers.set(code, r.responsible_entity || null);
      continue;
    }
    held.add(code);
  }

  return {
    bidding_entity: biddingEntity || null,
    as_of: day,
    held: [...held].sort(),
    planned: [...planned.values()].sort((a, b) => a.code.localeCompare(b.code)),
    held_by_other_entity: [...heldByOthers.entries()]
      .map(([code, entity]) => ({ code, entity })).sort((a, b) => a.code.localeCompare(b.code)),
    // Said plainly, because an empty profile looks identical to a company with no credentials and
    // is not the same thing at all.
    note: !rows.length
      ? 'no capability rows were supplied — every credential reads as not held, which reflects '
        + 'the absence of input and is not a finding about the company'
      : (!biddingEntity
        ? 'no bidding entity was supplied, so no verified row could be attributed to us'
        : null),
  };
}

/**
 * The licence bars a notice trips, if any.
 *
 * Returns every bar rather than the first: a pharmacy formulary notice listing controlled
 * substances trips two, and an owner deciding what licences to pursue needs both.
 */
function licenceBars(text, psc) {
  const hits = [];
  const seen = new Set();

  // The class bar first — it holds even when the notice says nothing at all, which is exactly the
  // case the text patterns cannot reach.
  const cls = psc ? String(psc).trim().toUpperCase().slice(0, 4) : null;
  if (cls && PSC_BARS[cls]) {
    const [reason, missing] = PSC_BARS[cls];
    seen.add(reason);
    hits.push({ matched: `PSC ${cls}`, reason, missing: [...missing] });
  }

  for (const [re, reason, missing] of LICENCE_BARS) {
    const m = String(text || '').match(re);
    if (!m) continue;
    if (seen.has(reason)) continue;
    seen.add(reason);
    hits.push({ matched: String(m[0]).slice(0, 40), reason, missing: [...missing] });
  }
  return hits;
}

/**
 * Which of a notice's required credentials are not held, given a profile.
 *
 * `requires` is a property of the NOTICE. `unmet` is the only part that depends on us, and it is
 * recomputed from the registry on every assessment — so the same notice flips from barred to
 * assessable the moment an accreditation is recorded, and back if it lapses.
 */
function unmetRequirements(bars, profile) {
  const held = new Set((profile && profile.held) || []);
  const plannedBy = new Map(((profile && profile.planned) || []).map((p) => [p.code, p]));
  const unmet = [];
  for (const b of bars) {
    const missing = b.missing.filter((c) => !held.has(c));
    if (!missing.length) continue;
    unmet.push({
      ...b,
      missing,
      // Satisfied in part is worth saying: one more instrument may open the category.
      satisfied: b.missing.filter((c) => held.has(c)),
      // "Being built" rather than "absent", where the registry says so.
      in_progress: missing.map((c) => plannedBy.get(c)).filter(Boolean),
    });
  }
  return unmet;
}

function familyKey(psc) {
  if (!psc) return null;
  return String(psc).trim().toUpperCase().slice(0, 2) || null;
}

function clamp(n) {
  if (n < 0) return 0;
  if (n > 100) return 100;
  return n;
}

/**
 * Assess whether an opportunity is Abiozen's kind of work.
 *
 * Pure: no database, no network, no clock. Everything it concludes is derived from the record
 * passed in, which is what makes the verdicts reproducible and the tests meaningful.
 *
 * @param {object} opp  psc_code, naics_code, title, description
 * @returns {{verdict:string, score:number, lines:string[], reasons:string[], vetoes:string[]}}
 */
function assessRelevance(opp, {
  // The credential profile, from credentialProfile(). Omitted means nothing is held — the
  // conservative default, and a statement about the input rather than about the company.
  credentials = null,
  // ── THE ATTACHMENT TEXT, KEPT SEPARATE FROM THE NOTICE TEXT ──────────────
  //
  // Added 2026-12-01 after feeding a full solicitation corpus in as `description` and watching the
  // engine reject the USGS amplicon contract as "defense systems work — missile" and "construction
  // work — construction". Both words are in FAR clause boilerplate inside a 108,000-character base
  // solicitation. The right verdict, by accident: without those two words it would have come out
  // PREPARE.
  //
  // The vetoes and the evidence weights are calibrated for a notice title and a synopsis — a few
  // hundred characters of an agency describing what it wants. Run across every attachment they
  // stop discriminating entirely, because a long federal solicitation eventually contains every
  // word: a transportation clause, a construction wage determination, a defense priority rating.
  // Scoring that is not more thorough, it is noise with a number on it.
  //
  // So the two texts answer different questions and are read separately. The NOTICE identifies the
  // work, and scoring runs on it alone. The ATTACHMENTS specify the requirements, and only the
  // CAPABILITY and LICENCE bars read them — categorical tests for a stated requirement, which do
  // not degrade with length because they are looking for a specific demand rather than weighing
  // vocabulary.
  documentText = null,
} = {}) {
  const o = opp || {};
  const psc = o.psc_code ? String(o.psc_code).trim().toUpperCase() : null;
  const naics = o.naics_code ? String(o.naics_code).trim() : null;
  const text = `${o.title || ''}\n${o.description || ''}`;
  // What the bars read: the notice plus whatever documents have been extracted. A requirement
  // stated only in a statement of work is still a requirement.
  const barText = documentText ? `${text}\n${documentText}` : text;

  const reasons = [];
  const vetoes = [];
  const lines = new Set();
  let score = 0;

  // 0. ELIGIBILITY, BEFORE ANYTHING IS SCORED.
  //
  // Deliberately first and deliberately categorical. Scoring this would be a design error: the
  // text of a morphine or radiopharmaceutical notice accumulates genuine evidence hits — it names
  // a molecule, a grade, a quantity — and would score its way to RELEVANT on the merits. The bar
  // is not that the evidence is weak. It is that the licence does not exist.
  const required = licenceBars(barText, psc);

  // WHAT THE NOTICE REQUIRES, MINUS WHAT WE ACTUALLY HOLD.
  //
  // The bar only stands where a required credential is unmet. Record an accreditation in
  // `verified_capabilities` — with its evidence, verifier, approval and validity window — and the
  // notices that needed it stop being barred on the next assessment. That is the whole difference
  // between an eligibility profile and a hard-coded exclusion, and it is why the Buffalo Grove
  // laboratory will not need this file edited.
  const bars = unmetRequirements(required, credentials);

  // Every requirement met. The notice asked for credentials and we hold them, so eligibility is
  // simply not the question here and it proceeds to ordinary scoring below. Recorded in reasons so
  // a cleared bar is visible rather than invisible — the absence of a bar should be auditable too.
  if (required.length && !bars.length) {
    reasons.push(
      `eligibility satisfied: the notice requires ${
        [...new Set(required.flatMap((b) => b.missing))].join(', ').replace(/_/g, ' ')
      }, held by ${(credentials && credentials.bidding_entity) || 'the bidding entity'} `
      + `as of ${(credentials && credentials.as_of) || 'today'} [+0]`);
  }

  // THE CLASS BAR IS BLUNTER THAN THE TEXT BARS, AND MUST NOT OVER-EXCLUDE.
  //
  // FSC 6505 does include bulk drug substance, so a notice coded 6505 whose text plainly describes
  // research-grade material — a CAS number, a reference standard, a certificate of analysis — may
  // be a legitimate research-chemical purchase that the contracting officer coded by molecule
  // rather than by use. Barring it outright would be the over-exclusion the owner warned against.
  //
  // Clearing it would be worse. Whether Abiozen may supply a bulk drug substance to a federal
  // agency turns on what the agency does with it, and the notice rarely says. So neither verdict
  // is available on this evidence, and the honest output is the third one: relevant, not cleared,
  // licence question named, task raised. A machine that cannot tell says it cannot tell.
  //
  // This applies ONLY when the class bar is alone. A dosage form, a controlled substance or a
  // radiopharmaceutical in the text is never softened by research-sounding vocabulary around it.
  const classOnly = bars.length === 1 && bars[0].matched.startsWith('PSC ');
  const researchUse = /\b(CAS\s*(no\.?|number|#)?\s*\d{2,7}-\d{2}-\d|reference standard|certified reference material|analytical standard|research[- ]grade|for (laboratory|research) use)\b/i.exec(barText);
  if (classOnly && researchUse) {
    return {
      verdict: 'MARGINAL',
      score: MARGINAL_AT,
      lines: ['molecule_commerce'],
      reasons: [
        `${bars[0].matched} — ${bars[0].reason}`,
        `but the text describes research-grade material ("${String(researchUse[0]).slice(0, 40)}"), `
        + 'so the class code may reflect the molecule rather than the intended use',
        'NOT CLEARED AND NOT EXCLUDED: whether Abiozen may supply this depends on what the agency '
        + 'administers it for, which the notice does not state. Confirm the intended use with the '
        + 'contracting officer before any pricing work.',
      ],
      vetoes: [],
      missing_credentials: [...bars[0].missing],
      eligibility_barred: false,
      licence_verification_required: true,
    };
  }

  if (bars.length) {
    const inProgress = [...new Map(
      bars.flatMap((b) => b.in_progress).map((p) => [p.code, p]),
    ).values()];
    return {
      verdict: 'INELIGIBLE',
      score: 0,
      lines: [],
      reasons: [
        ...bars.map((b) => `INELIGIBLE: "${b.matched}" — ${b.reason}`
          + (b.satisfied.length
            ? ` (already held: ${b.satisfied.join(', ').replace(/_/g, ' ')})` : '')),
        // "Being built" is not "absent", and a board that cannot tell them apart keeps telling the
        // owner his own laboratory does not exist.
        ...inProgress.map((p) => `IN PROGRESS, NOT YET USABLE: ${p.code.replace(/_/g, ' ')} is `
          + `recorded as ${p.status}${p.entity ? ` for ${p.entity}` : ''}`
          + `${p.expected_from ? `, valid from ${p.expected_from}` : ''}`
          + `${p.expired_on ? `, EXPIRED ${p.expired_on}` : ''}`
          + ' — this notice becomes assessable once it is verified in the registry, with no code '
          + 'change'),
        'recorded rather than hidden: this notice is the evidence for why a licence is worth '
        + 'obtaining, and a board that dropped it could not show that',
        ...(credentials && credentials.note ? [`profile: ${credentials.note}`] : []),
      ],
      vetoes: [],
      // What would have to be true for this to become biddable. Never asserted as obtainable, and
      // computed against the registry rather than declared in this file.
      missing_credentials: [...new Set(bars.flatMap((b) => b.missing))].sort(),
      credentials_in_progress: inProgress,
      // Partner-held and therefore not ours to bid on — but worth seeing, because a teaming
      // arrangement is a legitimate route and an invisible credential cannot be considered.
      credentials_held_by_other_entity: (credentials && credentials.held_by_other_entity) || [],
      // No capability claim of any kind is made or implied here, in either direction.
      eligibility_barred: true,
    };
  }

  // 0b. CAN WE PERFORM IT — a different question from may we supply it.
  //
  // After the licence bars and before any scoring, for the same reason: a notice requiring work on
  // the contractor's own premises is not made satisfiable by vocabulary fit, and the engine
  // previously concluded a DEADLINE CONFIRMATION was all that stood between Abiozen and a bid on a
  // contract needing Sanger sequencing at 2,000–3,000 samples a month.
  //
  // NOT an exclusion. A qualified partner may legitimately fulfil this, so the verdict names the
  // two questions a person has to answer and assumes neither.
  const capRequired = capabilityBars(barText);
  const capUnmet = unmetRequirements(capRequired, credentials);
  if (capUnmet.length) {
    const capProgress = [...new Map(
      capUnmet.flatMap((b) => b.in_progress).map((p) => [p.code, p]),
    ).values()];
    return {
      verdict: 'PARTNER_REQUIRED',
      // Deliberately below RELEVANT_AT, so no consumer reading only the number treats this as
      // queue-ready — and deliberately not 0, because the work IS Abiozen's line and a partner
      // route is real.
      score: MARGINAL_AT,
      lines: [...new Set(capUnmet.flatMap(() => ['analytical_services']))]
        .filter((l) => BUSINESS_LINES.includes(l)),
      reasons: [
        ...capUnmet.map((b) => `PARTNER REQUIRED: "${b.matched}" — ${b.reason}; `
          + `${b.missing.join(', ').replace(/_/g, ' ')} is not recorded as held`
          + (b.satisfied.length ? ` (held: ${b.satisfied.join(', ').replace(/_/g, ' ')})` : '')),
        ...capProgress.map((p) => `IN PROGRESS: ${p.code.replace(/_/g, ' ')} is recorded as `
          + `${p.status}${p.expected_from ? `, valid from ${p.expected_from}` : ''} — this notice `
          + 'becomes assessable once it is verified, with no code change'),
        'NOT EXCLUDED. Two things decide whether a partner can fulfil it, and the notice answers '
        + 'neither: whether the solicitation permits the technical work to be subcontracted, and '
        + 'whether a qualified partner holds the SPECIFIC capability. An accreditation is not '
        + 'evidence of a named instrument at a named throughput.',
      ],
      vetoes: [],
      missing_credentials: [],
      // Kept apart from missing_credentials: a licence is a legal bar, a capability is an
      // operational one, and conflating them would put "build a laboratory" and "obtain a licence"
      // in the same list.
      missing_capabilities: [...new Set(capUnmet.flatMap((b) => b.missing))].sort(),
      capabilities_in_progress: capProgress,
      capabilities_held_by_other_entity: (credentials && credentials.held_by_other_entity) || [],
      eligibility_barred: false,
      partner_required: true,
      verification_task: {
        kind: 'assess_partner_feasibility',
        detail: 'confirm (a) that the solicitation permits subcontracting the technical work and '
          + '(b) that a named partner holds the specific capability, with evidence. Neither may '
          + 'be assumed.',
      },
    };
  }

  // 1. PSC prior — the four-digit code first, the family only as a fallback.
  //
  // REPLACES rather than adds: a code with its own weight is scored once, or 6810 would collect
  // both its own 85 and family 68's 80 and arrive at a ceiling-clamped 100 for the wrong reason.
  const fam = familyKey(psc);
  const group = psc ? PSC_GROUP[String(psc).trim().toUpperCase().slice(0, 4)] : null;
  const prior = group || (fam ? PSC_FAMILY[fam] : null);
  const priorLabel = group ? `PSC ${psc}` : `PSC ${psc} (${fam})`;
  if (prior) {
    score += prior.base;
    for (const l of prior.lines) lines.add(l);
    reasons.push(prior.base > 0
      ? `${priorLabel}: ${prior.note} [+${prior.base}]`
      : `${priorLabel} carries no weight: ${prior.note} [+0]`);
  } else if (psc) {
    reasons.push(`PSC ${psc} is not a family this engine recognises — decided on text alone [+0]`);
  } else {
    reasons.push('no PSC code on the record — decided on text alone [+0]');
  }

  // 2. NAICS corroboration.
  if (naics && NAICS_BONUS[naics]) {
    score += NAICS_BONUS[naics];
    reasons.push(`NAICS ${naics} corroborates [+${NAICS_BONUS[naics]}]`);
  } else if (naics) {
    reasons.push(`NAICS ${naics} is outside our codes [+0]`);
  }

  // 3. Evidence from the solicitation text.
  let evidenceHits = 0;
  for (const [re, weight, line] of EVIDENCE) {
    const m = text.match(re);
    if (!m) continue;
    evidenceHits += 1;
    score += weight;
    lines.add(line);
    reasons.push(`text: "${String(m[0]).slice(0, 48)}" supports ${line} [+${weight}]`);
  }
  if (!evidenceHits) {
    reasons.push('no supporting term found anywhere in the title or solicitation text [+0]');
  }

  // 4. Vetoes. Applied last so they can always overrule an accumulated score.
  for (const [re, penalty, label] of VETOES) {
    const m = text.match(re);
    if (!m) continue;
    score -= penalty;
    vetoes.push(`${label} — "${String(m[0]).slice(0, 32)}" [-${penalty}]`);
  }

  score = clamp(score);

  // A line is required. A score with no identifiable line is not relevance, it is a coincidence
  // of vocabulary, and promoting it would put work we have no business doing in front of the
  // owner with a confident number attached.
  const lineList = [...lines].filter((l) => BUSINESS_LINES.includes(l)).sort();
  let verdict;
  if (!lineList.length) {
    verdict = 'NOT_RELEVANT';
    reasons.push('no business line could be identified — relevance cannot be asserted without one');
    score = Math.min(score, MARGINAL_AT - 1);
  } else if (score >= RELEVANT_AT) {
    verdict = 'RELEVANT';
  } else if (score >= MARGINAL_AT) {
    verdict = 'MARGINAL';
  } else {
    verdict = 'NOT_RELEVANT';
  }

  return {
    verdict, score, lines: lineList, reasons, vetoes,
    missing_credentials: [],
    missing_capabilities: [],
    eligibility_barred: false,
    partner_required: false,
  };
}

module.exports = {
  assessRelevance,
  licenceBars,
  capabilityBars,
  CAPABILITY_BARS,
  credentialProfile,
  unmetRequirements,
  LICENCE_BARS,
  PSC_BARS,
  PSC_FAMILY,
  PSC_GROUP,
  NAICS_BONUS,
  EVIDENCE,
  VETOES,
  VERDICTS,
  RELEVANT_AT,
  MARGINAL_AT,
};
