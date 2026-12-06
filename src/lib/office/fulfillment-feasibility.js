// ── CAN ABIOZEN ACTUALLY FULFIL THIS? ────────────────────────────────────────
//
// Ruling 24 items 3, 4 and 6. Eligibility and fulfilment are different questions, and the ranking
// engine conflated them: 36C25627Q0074 scored well because it is unrestricted, matches NAICS
// 325413, and says "reagent" — and it is unfulfillable, because the deliverable is 1,500
// proprietary Roche SKUs we have no channel to.
//
//   ELIGIBLE     = the Government would accept a quote from us
//   FEASIBLE     = we could actually deliver the thing
//
// A notice can be perfectly eligible and completely unfulfillable. That combination is the most
// expensive one on the board, because nothing stops you spending a week on it.
//
// ── THE SEVEN CHECKS ─────────────────────────────────────────────────────────
//
// Each returns 'ok' | 'blocked' | 'unknown', and UNKNOWN NEVER READS AS PASS. Most will be
// unknown, because we hold no supplier quotes and no capability evidence — and an unknown that
// scored like a pass is how a ranking becomes a recommendation it cannot support.
//
// ── WHAT THIS DELIBERATELY DOES NOT DO ───────────────────────────────────────
//
// It does not assume a chemical supplier can fulfil an OEM diagnostic order (ruling 24 item 6).
// BLD, ChemScene and ChemSync are small-molecule and research-chemical catalogue houses. Roche
// Ventana, Abbott Architect, Beckman, Cepheid and bioMérieux consumables are proprietary in-vitro
// diagnostic products formulated for a specific instrument. The distinction is categorical rather
// than commercial: these are not products that exist in a chemical catalogue at any price.
'use strict';

const { isoDay } = require('./iso-day');

// Manufacturers whose clinical-diagnostic consumables are OEM-proprietary. Appearing in a notice
// does not prove a restriction — it proves the deliverable is that manufacturer's product, which
// is the thing we cannot source.
const OEM_DIAGNOSTIC_MANUFACTURERS = Object.freeze([
  'roche', 'ventana', 'abbott', 'architect', 'alinity', 'beckman', 'coulter', 'siemens healthineers',
  'sysmex', 'ortho clinical', 'cepheid', 'genexpert', 'biomerieux', 'bio-merieux', 'vitek',
  'hologic', 'diagenode', 'bio-rad', 'biorad', 'illumina', 'qiagen', 'stago', 'werfen',
  'instrumentation laboratory', 'diasorin', 'quidel', 'luminex', 'nanostring',
]);

// Instrument and hardware manufacturers — a different unfulfillable class. Supplying these needs a
// dealer agreement, not a chemical supply chain.
const INSTRUMENT_MANUFACTURERS = Object.freeze([
  'netzsch', 'spectra-physics', 'teledyne', 'agilent', 'waters corporation', 'shimadzu',
  'perkinelmer', 'bruker', 'jeol', 'zeiss', 'leica', 'olympus', 'nikon', 'fluke', 'mettler',
  'thermo scientific', 'thermo fisher', 'hach', 'ge healthcare', 'millipore',
]);

// What Abiozen's supply channel actually reaches. From the supply-channel record: BLD onboarded,
// ChemSync onboarding, ChemScene a major supplier — all small-molecule / research-chemical.
const SUPPLY_CHANNEL = Object.freeze({
  partners: ['BLD (BLDpharm)', 'ChemSync (onboarding)', 'ChemScene'],
  reaches: ['research_chemical', 'generic_api', 'reference_standard'],
  does_not_reach: [
    'oem_diagnostic_consumable', 'instrument_hardware', 'medical_device',
    // Ruling 24 item 6: "Distinguish research chemicals from proprietary clinical diagnostic
    // consumables." A clinical diagnostic consumable is instrument-matched and validated as part of
    // a regulated assay system. Whether or not a notice happens to name the OEM, a research-chemical
    // catalogue does not stock it — the Roche case is this class with the manufacturer named, not a
    // different kind of problem.
    'clinical_diagnostic_consumable',
    // Requires an NRC or Agreement State radioactive materials licence, and an isotope with a
    // half-life measured in hours cannot be shipped through a catalogue supply chain at all.
    'radiopharmaceutical',
  ],
});

const PRODUCT_CLASSES = Object.freeze([
  'research_chemical', 'generic_api', 'reference_standard', 'lab_consumable_generic',
  'oem_diagnostic_consumable', 'clinical_diagnostic_consumable', 'radiopharmaceutical',
  'instrument_hardware', 'analytical_service', 'cro_service', 'facility_service',
  'unrelated', 'unknown',
]);

// Business lines Abiozen declares. A notice whose deliverable sits outside all of them is not a
// supply problem to solve, it is somebody else's trade — and saying so is more useful than leaving
// it UNKNOWN at the top of the board.
const DECLARED_BUSINESS = Object.freeze([
  'molecule_commerce', 'custom_synthesis', 'scientific_fulfillment',
  'analytical_services', 'cro_services',
]);

const CLASS_PATTERNS = [
  // Radiopharmaceuticals before everything: FDG and the diagnostic isotopes read as "6505
  // pharmaceutical" to every other pattern, and the constraint that decides them is neither the
  // molecule nor the price but the licence and the half-life.
  ['radiopharmaceutical', /\b(radiopharmaceutical|radioisotope|fluorodeoxyglucose|\bFDG\b|F[- ]?18\b|Tc[- ]?99m?\b|technetium|I[- ]?131\b|Lu[- ]?177\b|gallium[- ]?68|PET (tracer|radio)|radioactive materials licen[cs]e)/i],

  // Clinical diagnostic consumables before the generic-chemical patterns. "Reagent" matches
  // research_chemical, so a VA coagulation or flow-cytometry reagent buy would otherwise be read as
  // something ChemScene could ship (ruling 24 item 6).
  ['clinical_diagnostic_consumable', /\b(flow cytometry reagent|coagulation (testing|reagent)|immunoassay|ELISA kit|IHC|immunohistochem|in situ hybridi|blood bank|hematology (control|reagent)|clinical (analy[sz]er|chemistry) (reagent|consumable)|diagnostic (reagent|assay|test kit)|calibrator(s)? and control|assay (cartridge|kit)|CLIA[- ]waived|reference (and esoteric )?laborator)/i],

  // Services next: a notice asking us to PERFORM testing is not a supply problem.
  ['cro_service', /\b(clinical (trial|stud)|GLP|GCP|contract research|study (report|protocol)|preclinical|toxicolog(y|ical) stud|data coordinat(ing|ion) center)/i],
  ['analytical_service', /\b(testing services|analysis services|laborator(y|ies) (testing|services|analysis)|method validation|stability (stud|testing)|sample analysis|water (quality )?(testing|analysis)|effluent|DNA sequencing|sequencing service|embedding and sectioning|histolog|mineralogy|X-ray diffraction|image analys|groundwater monitoring|quantitative analysis of)/i],

  // Facility and site services. Not Abiozen's trade at all, and currently the largest single source
  // of UNKNOWN rows sitting high on the board.
  ['facility_service', /\b(medical gas (testing|certification)|husbandry|animal (care|facility) service|boiler|steam (and|&) water testing|HVAC|elevator|pest control|grounds maintenance|janitorial|calibration services for (facility|plant)|fire (alarm|suppression)|deicer|de-icing|snow removal)/i],
  ['reference_standard', /\b(reference standard|USP (reference|standard)|certified reference material|\bCRM\b|calibration standard|proficiency (test|sample))/i],
  ['generic_api', /\b(active pharmaceutical ingredient|\bAPI\b|bulk drug substance|injection, USP|ophthalmic solution|tablets?, USP|generic drug)/i],
  // The single generic tokens that used to live on this line — `solvent`, `\bacid\b`,
  // `\bhydroxide\b` — have moved to WEAK_CLASS_PATTERNS below, which is matched against the TITLE
  // ONLY. On 2026-12-04 the word "solvent", appearing once inside a FAR clause in a 57-page
  // solicitation, classified the Microset replication compound as a research chemical and then
  // reported Abiozen's supply channel as REACHING it.
  ['research_chemical', /\b(research chemical|custom synthes|synthesis and distribution|compound librar|building block|intermediate|reagent grade chemical|organic chemical)/i],
  // "tip" on its own matched the acronym TIP (NSF's Directorate for Technology, Innovation and
  // Partnerships) and classified a research funding announcement as a consumables buy. A
  // three-letter word is not a product class; the tip has to be a pipette tip.
  ['lab_consumable_generic', /\b(pipette|pipet(te)? tips?|glassware|microscope slide|culture media|microbiological media|agar|petri|centrifuge tube|nitrile glove|consumable supplies|laboratory suppl)/i],

  // Clearly another industry. A 541715 "R&D" NAICS or a 541380 "testing" NAICS is wide enough to
  // cover buildings, airfields and marine coatings, and a notice that matched a business line on
  // that basis alone is the item-3 failure in a quieter form.
  ['unrelated', /\b(building envelope|new construction|buildings industry|home ?builder|HVAC|weatheri[sz]ation|airfield|runway|aircraft|avionics|corrosion (science|control|engineering)|marine coating|shipboard|munition|ordnance|textile|uniform|furniture|vehicle (maintenance|fleet)|information technology services|software (development|licen[cs])|cloud (hosting|migration)|staff augmentation)/i],
  ['instrument_hardware', /\b(instrument|analyzer|spectrometer|chromatograph system|printer|laser|dilatometer|microscope|incubator|freezer|centrifuge|workstation|software (and|&) hardware)/i],
];

// ── WEAK SIGNALS: TITLE ONLY ─────────────────────────────────────────────────
//
// A single generic word can identify a product when it is the TITLE of the notice — "SODIUM
// HYDROXIDE" is a chemical buy. The same word inside a contract-terms paragraph identifies nothing,
// and a federal solicitation contains thousands of words of contract terms.
//
// So these are matched against the title and never against the body. Boilerplate stripping (below)
// removes most clause text, but stripping is best-effort and a generic token is exactly the case
// where a missed clause would still produce a false class. Two controls, because the optimistic
// direction is the expensive one.
const WEAK_CLASS_PATTERNS = [
  ['research_chemical', /\b(solvent|acid|hydroxide|chloride|sulfate|sulphate|nitrate|carbonate|phosphate|acetate|oxide|chromate|peroxide|ethanol|methanol|acetone|toluene|glycerin|glycerol|urea)\b/i],
];

/**
 * Classify what the notice is actually buying. Unknown when the text does not say.
 *
 * The body is passed through far-boilerplate.stripFarBoilerplate() first, so FAR and DFARS clause
 * text cannot establish a product class. The title is used unstripped — it is never boilerplate.
 */
function classifyProduct(opp) {
  const title = opp.title || '';
  // eslint-disable-next-line global-require
  const { stripFarBoilerplate } = require('./far-boilerplate');
  const body = stripFarBoilerplate(opp.description || '');
  const hay = `${title} ${body}`;
  const oem = OEM_DIAGNOSTIC_MANUFACTURERS.find((m) => new RegExp(`\\b${m}\\b`, 'i').test(hay));
  const instrument = INSTRUMENT_MANUFACTURERS.find((m) => new RegExp(`\\b${m}\\b`, 'i').test(hay));

  // A named diagnostic OEM plus consumable language is the Roche/Abbott case, and it dominates:
  // the product class is decided by WHOSE product it is, not by what category the words suggest.
  if (oem && /\b(reagent|consumable|assay|cartridge|kit|stainer|analyzer suppl)/i.test(hay)) {
    return { product_class: 'oem_diagnostic_consumable', manufacturer: oem, basis: `names ${oem} with consumable language` };
  }
  if (instrument) {
    return { product_class: 'instrument_hardware', manufacturer: instrument, basis: `names instrument manufacturer ${instrument}` };
  }
  for (const [cls, re] of CLASS_PATTERNS) {
    if (re.test(hay)) {
      const m = hay.match(re);
      return { product_class: cls, manufacturer: oem || null, basis: `matched "${String(m[0]).slice(0, 42)}"` };
    }
  }
  if (oem) return { product_class: 'oem_diagnostic_consumable', manufacturer: oem, basis: `names ${oem}` };

  // ── WEAK SIGNALS, TITLE ONLY ──────────────────────────────────────────────
  for (const [cls, re] of WEAK_CLASS_PATTERNS) {
    const m = title.match(re);
    if (m) {
      return {
        product_class: cls,
        manufacturer: null,
        basis: `the TITLE names "${String(m[0]).slice(0, 32)}" — a weak signal, accepted only from `
          + 'the title',
      };
    }
  }

  // ── AN NSN OR A PART NUMBER IS A PURCHASE WE CANNOT CLASS, NOT A BLANK ────
  //
  // A DLA notice reading "Proposed procurement for NSN 6850015748506 SCALE PREVENTION CO: Line 0001
  // Qty 427 UI BX" says precisely what is being bought. It simply does not say it in prose that any
  // product pattern matches, and on 2026-12-04 the answer was `unknown — the notice text does not
  // say what is being bought`, which is false and reads as missing data.
  //
  // The class stays unresolved, because the class genuinely is unresolved — a scale prevention
  // compound might be a research chemical or a proprietary formulation and the notice does not say.
  // What changes is the REASON, which now points at the identity that exists rather than denying
  // there is one. procurement-identity.requiredIdentityType() is what reads it.
  const idSignal = `${title} ${body}`.match(/\bNSN[: ]\s*([\d-]{13,20})/i)
    || `${title} ${body}`.match(/\bPart (?:Reference )?Number[: ]\s*([A-Za-z0-9.\-/]{3,40})/i);
  if (idSignal) {
    return {
      product_class: 'unknown',
      manufacturer: null,
      identity_signal: idSignal[1],
      basis: `the notice identifies the item by ${/NSN/i.test(idSignal[0]) ? 'NSN' : 'part number'} `
        + `${idSignal[1]} rather than by description, so the PRODUCT CLASS is unresolved — but the `
        + 'ITEM is identified. Resolve it through procurement-identity, not by reading prose',
    };
  }

  return { product_class: 'unknown', manufacturer: null, basis: 'the notice text does not say what is being bought' };
}

/**
 * The seven checks ruling 24 item 4 names. Each is explicit, each can be UNKNOWN, and UNKNOWN
 * never counts as a pass.
 *
 * @param {object} opp         tracker row
 * @param {object} ctx         { capabilities, verification, supplierQuotes, today }
 */
function assessFeasibility(opp, ctx = {}) {
  const today = ctx.today || new Date().toISOString().slice(0, 10);
  const caps = ctx.capabilities || [];
  const verified = (ctx.verification && ctx.verification[opp.solicitation_number]) || null;
  const quotes = ctx.supplierQuotes || {};
  const { product_class, manufacturer, basis } = classifyProduct(opp);
  const checks = {};
  const blockers = [];
  const unknowns = [];

  const set = (name, status, detail) => {
    checks[name] = { status, detail };
    if (status === 'blocked') blockers.push(`${name}: ${detail}`);
    if (status === 'unknown') unknowns.push(`${name}: ${detail}`);
  };

  // 1. PROPRIETARY OEM PRODUCT
  if (product_class === 'oem_diagnostic_consumable') {
    set('proprietary_oem', 'blocked',
      `the deliverable is ${manufacturer ? `${manufacturer}'s` : 'a named manufacturer\'s'} proprietary `
      + 'diagnostic consumable. No distribution channel to it is on record, and a chemical supplier cannot source it '
      + 'at any price — these products do not exist in a chemical catalogue');
  } else if (product_class === 'clinical_diagnostic_consumable') {
    // The distinction ruling 24 item 6 asks for, stated at the point it changes the answer.
    set('proprietary_oem', 'blocked',
      'the deliverable is a clinical diagnostic consumable — instrument-matched and validated as part '
      + 'of a regulated assay system, not a research chemical. '
      + (manufacturer ? `The notice names ${manufacturer}. ` : 'The notice does not name the manufacturer, which does not help: ')
      + 'these are supplied by the diagnostics OEM or its authorised distributors, and a '
      + 'research-chemical catalogue does not stock them');
  } else if (product_class === 'radiopharmaceutical') {
    set('proprietary_oem', 'blocked',
      'the deliverable is a radiopharmaceutical. Two independent barriers: it requires an NRC or '
      + 'Agreement State radioactive materials licence, which is not on record, and a '
      + 'short half-life isotope must be produced near the point of use — neither is a sourcing problem');
  } else if (product_class === 'facility_service' || product_class === 'unrelated') {
    set('proprietary_oem', 'blocked',
      `the deliverable is ${product_class === 'unrelated' ? 'in another industry' : 'a facility or site service'}, `
      + `outside every declared Abiozen business line (${DECLARED_BUSINESS.join(', ')}). `
      + `${basis}. It is not a supply question`);
  } else if (product_class === 'instrument_hardware') {
    set('proprietary_oem', 'blocked',
      `the deliverable is instrument hardware${manufacturer ? ` (${manufacturer})` : ''}, which needs a `
      + 'dealer agreement rather than a chemical supply chain');
  } else if (product_class === 'unknown') {
    set('proprietary_oem', 'unknown', 'the notice does not say what is being bought; read it before assuming it is sourceable');
  } else {
    set('proprietary_oem', 'ok', `product class ${product_class} — ${basis}`);
  }

  // 2. AUTHORIZATION — TWO RESTRICTIONS, HELD APART
  //
  // This was ONE check, and it produced a false pass on 2026-12-04. For SPE4A627T226M —
  // "Approved sources are 1UHZ1 CHTC-CA-6; 1UHZ1 INTEK CHTC (CHEMICAL); 1WAH6 CHTC-CA-6" — it
  // reported `ok: no manufacturer authorization is required by the notice`.
  //
  // Meanwhile office/early-signals.js, in this same directory and on this same commit, returned
  // `{restricted: true, cages: ["1UHZ1","1WAH6"], blockers: ["award is restricted to approved
  // sources"]}` for the same notice. Two modules, opposite answers, and the optimistic one fed the
  // board. The detection was never missing; nothing consumed it.
  //
  // So early-signals is now the source of truth for the Government's restriction, and the two
  // restrictions are separate checks because they have separate evidence and separate remedies:
  //
  //   approved_source_restriction  the GOVERNMENT restricts award to named CAGE codes.
  //                                Satisfied by being one, or by traceable supply of one's part.
  //   distributor_authorization    the MANUFACTURER requires evidence of authorised distribution.
  //                                Satisfied by a letter.
  //
  // Neither is satisfied by the absence of a clause.
  // eslint-disable-next-line global-require
  const PI = require('../procurement/procurement-identity');
  // eslint-disable-next-line global-require
  const EARLY = require('./early-signals');
  let signals = ctx.signals || null;
  if (!signals) {
    try { signals = EARLY.earlySignals(opp); } catch (_) { signals = null; }
  }
  const auth = PI.authorizationRequirement(opp, signals, {
    we_are_approved_source: ctx.weAreApprovedSource === true,
    traceable_supply_of: ctx.traceableSupplyOf || null,
    oem_authorization_on_record: ctx.oemAuthorizationOnRecord === true,
  });

  if (auth.approved_source.status === 'unsatisfied') {
    set('approved_source_restriction', 'blocked', auth.approved_source.because);
  } else if (auth.approved_source.required === false) {
    set('approved_source_restriction', 'ok', auth.approved_source.because);
  } else {
    set('approved_source_restriction', 'ok', auth.approved_source.because);
  }

  if (auth.distributor_authorization.status === 'unsatisfied') {
    set('distributor_authorization', 'blocked', auth.distributor_authorization.because);
  } else if (auth.distributor_authorization.status === 'satisfied') {
    set('distributor_authorization', 'ok', auth.distributor_authorization.because);
  } else if (product_class === 'oem_diagnostic_consumable' || product_class === 'unknown') {
    set('distributor_authorization', 'unknown',
      `${auth.distributor_authorization.because}. The product class is ${product_class}, so a `
      + 'manufacturer requirement is likely and unverified');
  } else {
    set('distributor_authorization', 'unknown', auth.distributor_authorization.because);
  }

  // 3. SUPPLIER AVAILABILITY
  if (SUPPLY_CHANNEL.does_not_reach.includes(product_class)) {
    set('supplier_availability', 'blocked',
      `no Abiozen supply partner reaches ${product_class}. Channel: ${SUPPLY_CHANNEL.partners.join(', ')} — all small-molecule/research-chemical`);
  } else if (SUPPLY_CHANNEL.reaches.includes(product_class)) {
    set('supplier_availability', quotes[opp.solicitation_number] ? 'ok' : 'unknown',
      quotes[opp.solicitation_number]
        ? 'a supplier quote is on record'
        : `${product_class} is within the channel's reach in principle, but NO SUPPLIER QUOTE EXISTS for this requirement`);
  } else if (product_class === 'facility_service' || product_class === 'unrelated') {
    set('supplier_availability', 'blocked',
      `${product_class === 'unrelated' ? 'Another industry\'s work' : 'A facility service'}, outside `
      + 'Abiozen\'s declared business lines — there is no supply channel to reach because there is no '
      + 'product here to source');
  } else if (product_class === 'analytical_service' || product_class === 'cro_service') {
    set('supplier_availability', 'unknown', 'a service, not a supply — feasibility depends on in-house capability, checked below');
  } else {
    set('supplier_availability', 'unknown', 'product class unresolved, so supplier reach cannot be judged');
  }

  // 4. MINIMUM ORDER QUANTITIES
  //
  // ⚠️ THIS CHECK STATED SOMETHING FALSE, AND THE DIRECTOR CAUGHT IT.
  //
  // It searched for a `minimum (order|quantity|purchase)` CLAUSE, and when that regex missed it
  // reported "no quantities stated in the notice". On SPMYM227Q0262 the notice states 32 Each and
  // 250 Each — visible in the FROM THE NOTICE panel directly above this assessment. The regex was
  // right that there is no MOQ clause; the MESSAGE generalised a missed match into a claim about
  // the document. A measurement standing in for a property.
  //
  // AND THE DEEPER CAUSE: this ran its own ad-hoc regex while office/requirement-extraction.js
  // already existed, was deterministic, and already returned {quantity_value: 32, quantity_unit:
  // "each"} and {250, "each"} for this exact notice, with source spans. Nothing in the product
  // called it — its only non-test caller was a demo script — so solicitation_requirements holds
  // zero rows and every feasibility verdict was computed from prose by a second, worse
  // implementation of something that already worked.
  //
  // That is the integration gap behind the 2026-12-05 incident: with no structured quantity any
  // consumer could read, the supplier RFQ had nothing authoritative to quote and a demo fixture's
  // 4 and 2 filled the vacuum. The duplicate regex is gone; the existing extractor is the single
  // source — the same correction that file's own header records making for CAS numbers.
  const qtyHay = `${opp.title || ''} ${opp.description || ''}`;
  // eslint-disable-next-line global-require
  const RX = require('./requirement-extraction');
  let extractedQty = [];
  try {
    extractedQty = RX.extractRequirements({ title: opp.title, description: opp.description })
      .filter((r) => r.requirement_kind === 'quantity');
  } catch (e) {
    // Extraction must never take the assessment down with it. A failure means the quantity is
    // UNREAD, reported as such rather than silently becoming "none stated".
    extractedQty = [];
  }
  const moq = qtyHay.match(/minimum (order|quantity|purchase)[^.]{0,60}/i);
  const qtyList = extractedQty.map((r) => `${r.quantity_value} ${r.quantity_unit}`).join(', ');

  if (moq) {
    set('minimum_order_quantity', 'unknown',
      `the notice states: "${moq[0].slice(0, 80)}" — compare against supplier MOQ, which is not on record`);
  } else if (extractedQty.length) {
    // Three separate facts, where there used to be one false one.
    set('minimum_order_quantity', 'unknown',
      `the notice states quantities (${qtyList}) but no minimum-order clause, and no supplier MOQ `
      + 'is on record — so the comparison has a government side and no supplier side');
  } else {
    set('minimum_order_quantity', 'unknown',
      'no quantity could be READ from the notice text, and no supplier MOQ is on record. That is '
      + 'a statement about extraction, not about the document: the text is retained in full and a '
      + 'human may well see a quantity the extractor could not');
  }

  // 5. FULFILMENT LEAD TIME
  const firstDelivery = verified && verified.first_delivery_required;
  const deliveryWindow = qtyHay.match(/within (\d+) (business )?days/i);
  const dLeft = opp.response_deadline
    ? Math.round((Date.parse(`${isoDay(opp.response_deadline)}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 864e5)
    : null;
  // ── THREE DURATIONS, AND THEY ARE NOT INTERCHANGEABLE ─────────────────────
  //
  // The branch below used to fall through to the RESPONSE deadline when it could not read a
  // delivery window, and report that as a lead-time problem. On 2026-12-04, for SPE4A627T226M,
  // it produced "7 day(s) to respond — too little to establish a supply route from a standing
  // start" about a requirement whose notice says `By: 0334 DAYS ADO` — 334 days to deliver. The
  // most comfortable delivery window in the pipeline, reported as the reason not to bid.
  //
  // office/delivery-terms.js reads the CONTRACT's requirement and holds it apart from the response
  // deadline and from our supplier's lead time. Whether there is time to prepare a quote is a real
  // question — it is just not this check's question, and it now has its own check below.
  // eslint-disable-next-line global-require
  const DT = require('./delivery-terms');
  const contractDelivery = DT.readDeliveryTerms(opp);
  const tl = DT.timeline({
    responseDeadline: opp.response_deadline ? isoDay(opp.response_deadline) : null,
    contractDelivery,
    supplierLeadDays: (quotes[opp.solicitation_number] || {}).lead_time_days ?? null,
    today,
  });
  if (firstDelivery) {
    // A VERIFIED first-delivery date outranks a duration read from prose: somebody confirmed it.
    const days = Math.round((Date.parse(firstDelivery) - Date.parse(today)) / 864e5);
    set('fulfilment_lead_time', days < 30 ? 'blocked' : 'unknown',
      `first delivery required in ${days} day(s), verified, and no supply route exists to build in that time`);
  } else {
    set('fulfilment_lead_time', tl.delivery.status, tl.delivery.because);
  }
  checks.fulfilment_lead_time.contract_delivery = contractDelivery;
  checks.fulfilment_lead_time.supplier_lead_days = tl.delivery.supplierLeadDays;

  // The response deadline, as its OWN check, so it can never again be read as a supply constraint.
  set('response_window',
    tl.response.status === 'closed' ? 'blocked' : tl.response.status === 'open' ? 'ok' : 'unknown',
    tl.response.daysRemaining === null
      ? 'the notice carries no response deadline'
      : `${tl.response.daysRemaining} day(s) to prepare and submit a quote`
        + (tl.response.status === 'very_tight'
          ? ' — a PAPERWORK constraint. It says nothing about whether we could deliver if we won'
          : ''));
  if (deliveryWindow && !contractDelivery) {
    checks.response_window.note = `a delivery phrase was present ("${deliveryWindow[0]}") that `
      + 'delivery-terms did not parse — read it by hand';
  }

  // 6. REQUIRED CERTIFICATIONS
  const certText = qtyHay.match(/\b(ISO[\s/]?\d{4,5}|CLIA|CAP[- ]accredit|NELAP|ELAP|GLP|GCP|cGMP|FDA[- ]approved|510\(k\)|DEA registration|state licen[cs]e)\b/i);
  const heldCerts = caps.filter((c) => ['accreditation', 'certification', 'regulatory_authorization'].includes(c.kind));
  if (certText && !heldCerts.length) {
    // PHRASING, AND IT IS NOT COSMETIC. This said "and Abiozen holds NO verified certification or
    // accreditation of any kind" — a claim about the COMPANY, stated as a settled fact, written by
    // a module that only ever reads the registry.
    //
    // opportunity-relevance.js was refactored on the owner's instruction — "do not hard-code current
    // unverified capabilities as permanent business exclusions" — so that nothing in it knows what
    // Abiozen holds; it is told. Its test forbids bar text containing "Abiozen holds", "does not" or
    // "operates no". THIS MODULE WAS NEVER COVERED BY THAT, so the same sentence survived next door.
    // The refactor fixed the place the defect was looked for.
    //
    // What this function actually knows is that the registry returned nothing. That is a statement
    // about the record, it is true, and it stops being true the moment somebody records evidence —
    // which is exactly the updateable profile the owner asked for.
    set('required_certifications', 'blocked',
      `the notice references ${certText[0]} and no verified certification or accreditation is on record`);
  } else if (certText) {
    set('required_certifications', 'unknown', `the notice references ${certText[0]}; check scope against what is held`);
  } else if (!heldCerts.length) {
    set('required_certifications', 'unknown',
      'no certification requirement read from the notice, but the registry is empty so none could be met if one appears');
  } else {
    set('required_certifications', 'ok', `${heldCerts.length} verified certification(s) on record`);
  }

  // 7. ESTIMATED GROSS MARGIN
  // ── LANDED COST, NOT GOODS COST ───────────────────────────────────────────
  //
  // This used to be `(value - quote.cost) / value`. A supplier quote is a GOODS cost, and every
  // component it omits — freight, duties, packaging, direct compliance work — makes the margin look
  // BIGGER than it is. The error ran in the direction that encourages a bid.
  //
  // The worked example: SPMYM227Q0262 is 282 Microset cartridges. A supplier quote alone could show
  // a healthy margin while hazmat air freight from the UK to Bremerton, MIL-STD-129 marking and a
  // shelf-life-compliant fresh fill are all unpriced. office/landed-cost.js assembles the whole
  // cost and returns NO NUMBER while any required component is missing — see its header for why a
  // conservative partial number is worse than none.
  // eslint-disable-next-line global-require
  const LC = require('./landed-cost');
  const q = quotes[opp.solicitation_number] || null;
  const landed = LC.landedCost({
    unit_cost: q ? q.unit_cost ?? q.cost ?? null : null,
    quantity: q ? q.quantity ?? opp.quantity ?? null : (opp.quantity ?? null),
    freight: q ? q.freight ?? null : null,
    duties: q ? q.duties ?? null : null,
    packaging: q ? q.packaging ?? null : null,
    other_direct: q ? q.other_direct ?? null : null,
    currency: (q && q.currency) || 'USD',
  }, { applicable: q && Array.isArray(q.applicable_components) ? q.applicable_components : null });

  // `government_estimate`, NOT `awarded_contract`. The top line here is the solicitation's own
  // estimated value — published by the Government BEFORE any award, and it may differ from what is
  // eventually awarded and from what we would bid. The arithmetic is the same as an awarded margin;
  // the provenance is not, and the label has to say which, or a pre-award estimate ends up in a
  // report as an awarded margin. Same failure as list pricing arriving as "contract value".
  const gm = LC.grossMargin({ award_value: opp.estimated_value_usd, landed }, { basis: 'government_estimate' });
  set('estimated_gross_margin', gm.status, gm.because);
  checks.estimated_gross_margin.basis = gm.basis;
  checks.estimated_gross_margin.is_realized = gm.is_realized;
  checks.estimated_gross_margin.value = gm.expected_margin;
  checks.estimated_gross_margin.landed_cost = landed;
  checks.estimated_gross_margin.missing_components = gm.missing;

  // ── verdict ──────────────────────────────────────────────────────────────
  // NOT_FEASIBLE when something is blocked. Otherwise UNPROVEN — never "feasible", because with an
  // empty capability registry and no supplier quotes nothing can currently be proved fulfillable.
  const verdict = blockers.length ? 'NOT_FEASIBLE'
    : unknowns.length ? 'UNPROVEN' : 'FEASIBLE';

  return {
    verdict, product_class, manufacturer, classification_basis: basis,
    checks, blockers, unknowns,
    // A score in [0,1] for ranking. Blocked collapses it; unknowns hold it well below the top.
    confidence: blockers.length ? 0
      : Math.max(0, 1 - (unknowns.length / Object.keys(checks).length)),
  };
}

module.exports = {
  OEM_DIAGNOSTIC_MANUFACTURERS,
  INSTRUMENT_MANUFACTURERS,
  SUPPLY_CHANNEL,
  PRODUCT_CLASSES,
  classifyProduct,
  assessFeasibility,
};
