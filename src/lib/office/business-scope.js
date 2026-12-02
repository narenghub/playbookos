// ── IS THIS A THING ABIOZEN SELLS, OR MERELY A THING IT SCORES WELL ON? ─────
//
//   const { classifyScope } = require('./business-scope');
//   const s = classifyScope({ title, text, psc, naics });
//   s.categories           // ['research_chemicals', 'apis']  — the owner's own words
//   s.commercial_character // 'supply' | 'services' | 'research_funding' | 'unclear'
//   s.in_named_scope       // false => relevant by score, outside the stated business
//
// Owner directive 2026-12-02: "Review all 29 currently relevant opportunities against ABIOZEN's
// actual business scope. Show which ones involve research chemicals, APIs, intermediates, stable
// isotopes, custom synthesis, analytical services or qualified CRO partnerships. PRIORITIZE
// GENUINE COMMERCIAL OPPORTUNITIES RATHER THAN INCREASING THE NUMBER OF RECORDS."
//
// ── WHY THE RELEVANCE ENGINE CANNOT ANSWER THIS ─────────────────────────────
//
// opportunity-relevance.js answers "does this look like our line of work", and it answers it well
// now. It scores PSC, NAICS and solicitation language. What it does NOT ask is whether the thing
// being scored is something a supplier SELLS.
//
// The clearest case is PSC AN — R&D. It scores 70, the highest base in the table, because R&D in
// our therapeutic area genuinely is our field. But an ARPA-H Innovative Solutions Opening or a
// BARDA Broad Agency Announcement is a RESEARCH FUNDING instrument. Winning one means performing
// funded research under a cooperative agreement, with the cost accounting, reporting and
// institutional apparatus that implies. It is not a purchase order for a molecule.
//
// Both can be worth pursuing. They are not the same decision, they are not won the same way, and
// one of them is not a sale. Counting them together is precisely how a board shows thirty
// opportunities and no revenue.
//
// ── WHY THIS IS A SEPARATE AXIS AND NOT A SCORE ADJUSTMENT ──────────────────
//
// The instinct was to down-weight PSC AN in the relevance engine. That would be the third time in
// two days a measurement got bent to produce a nicer-looking number, and it would destroy real
// information: a BARDA BAA in our therapeutic area IS relevant. It is relevant AND it is not a
// sale. Those are two facts, and collapsing them into one score loses the one the owner asked for.
//
// So relevance stays as it is and this is reported BESIDE it.
//
// ── WHAT THIS DELIBERATELY DOES NOT DO ─────────────────────────────────────
//
// It does not decide whether to bid, and it does not know what Abiozen can supply. "In scope"
// means the SUBJECT MATTER is one of the seven the owner named. Whether we hold the molecule, the
// certification or the past performance is a question for the capability registry and the
// catalogue, and answering it from a title match would be the invented-positive-result failure
// this whole pipeline exists to prevent.

'use strict';

// The owner's seven categories, in his words, each with the vocabulary a solicitation actually
// uses. A category matches on EVIDENCE IN THE TEXT, never on a PSC code alone: PSC 6810 is
// "chemicals" and covers both a research reagent and a tanker of pool chlorine.
const CATEGORIES = Object.freeze({
  research_chemicals: {
    label: 'Research chemicals',
    patterns: [
      /\b(reagent|research[- ]grade|laboratory[- ]grade|analytical[- ]grade|ACS[- ]grade)\b/i,
      /\b(solvent|buffer|standard solution|calibration standard|reference standard)\b/i,
      /\b(fine chemical|speciality chemical|specialty chemical|laboratory chemical)\b/i,
      /\b(cell culture media|growth media|agar|assay kit)\b/i,
    ],
  },
  apis: {
    label: 'APIs (active pharmaceutical ingredients)',
    patterns: [
      /\b(active pharmaceutical ingredient|\bAPI\b(?!\s*(gateway|key|endpoint|call)))/i,
      /\b(drug substance|bulk drug|bulk pharmaceutical|USP[- ]grade|EP[- ]grade|BP[- ]grade)\b/i,
      /\b(pharmacopoeia|pharmacopeial|monograph[- ]compliant)\b/i,
      /\bcGMP\b.*\b(substance|ingredient|material)\b/i,
    ],
  },
  intermediates: {
    label: 'Intermediates and building blocks',
    patterns: [
      /\b(intermediate|building block|synthon|precursor|starting material)\b/i,
      /\b(key starting material|KSM|advanced intermediate)\b/i,
      /\b(scaffold|fragment librar\w+)\b/i,
    ],
  },
  stable_isotopes: {
    label: 'Stable isotope-labelled molecules',
    patterns: [
      /\bstable[- ]isotope\b/i,
      /\bisotopolog\w*/i,
      /\bisotopically[- ]?(labell?ed|enriched)\b/i,
      /\b(13C|15N|2H|18O|D[0-9]{1,2})[- ](labell?ed|enriched|standard)\b/i,
      /\b(deuterated|deuterium[- ]labell?ed)\b/i,
      /\binternal standard\b/i,
    ],
  },
  custom_synthesis: {
    label: 'Custom synthesis',
    patterns: [
      /\b(custom synthesis|contract manufactur\w*|route scouting|process chemistry)\b/i,
      /\b(synthes\w+|scale[- ]?up|kilo ?lab|peptide synthesis|oligo\w* synthesis)\b/i,
      /\bcGMP intermediate\b/i,
      /\b(toll manufactur\w*|custom manufactur\w*)\b/i,
    ],
  },
  analytical_services: {
    label: 'Analytical and testing services',
    patterns: [
      /\b(HPLC|UPLC|LC-MS|GC-MS|ICP-MS|NMR|mass spectrometr\w*|chromatograph\w*)\b/i,
      /\b(method validation|stability stud\w*|bioanalytical|potency testing|sterility testing)\b/i,
      /\b(assay|bioassay|immunoassay|ELISA|PCR|qPCR|sequencing)\b/i,
      /\b(impurity profil\w*|characteri[sz]ation|purity (analysis|testing)|elemental analysis)\b/i,
      /\b(laboratory testing|reference lab\w*|specimen (analysis|testing))\b/i,
      /\b(ISO[\/ ]?IEC 17025|CLIA|CAP[- ]accredited|GLP|good laboratory practice)\b/i,
    ],
  },
  cro_partnership: {
    label: 'Qualified CRO partnership',
    patterns: [
      /\b(contract research organi[sz]ation|\bCRO\b)\b/i,
      /\b(preclinical|IND[- ]enabling|tox(icology)? stud\w+|GLP stud\w+)\b/i,
      /\b(clinical trial (support|services|material)|study conduct)\b/i,
      /\b(formulation development|analytical development)\b/i,
    ],
  },
});

// ── COMMERCIAL CHARACTER ────────────────────────────────────────────────────
//
// What KIND of instrument this is, which decides who inside the company owns it and whether a win
// is a sale at all.

// A research funding instrument. Named by the forms they actually take, because "BAA" alone misses
// an ISO and an "Initiative", and PSC alone misses nothing but says nothing either.
const RESEARCH_FUNDING_SIGNALS = Object.freeze([
  [/\bbroad agency announcement\b/i, 'a Broad Agency Announcement is a funding instrument, not a purchase'],
  [/\bBAA\b/, 'BAA — a funding instrument, not a purchase'],
  [/\binnovative solutions opening\b/i, 'an Innovative Solutions Opening solicits research proposals'],
  [/\b(ISO)\b.*\b(solutions opening)\b/i, 'an Innovative Solutions Opening solicits research proposals'],
  [/\bcooperative agreement\b/i, 'a cooperative agreement is assistance, not procurement'],
  [/\b(grant|funding opportunity announcement|FOA)\b/i, 'a grant or FOA is assistance, not procurement'],
  [/\b(research initiative|seed fund\w*|accelerator program\w*)\b/i, 'a research programme, not a purchase'],
  [/\bSBIR|STTR\b/i, 'SBIR/STTR is a research funding programme'],
]);

// R&D product-service codes. PSC A* is R&D by definition, and 5417xx is R&D in the physical and
// life sciences. Neither PROVES a funding instrument on its own — an agency can buy R&D services
// on a normal contract — so these only corroborate the language above.
const RD_PSC = /^A/i;
const RD_NAICS = /^5417/;

// A purchase of goods: supplies, with a quantity and a delivery.
const SUPPLY_SIGNALS = Object.freeze([
  [/\b(deliver\w*|quantit\w+|each|per (gram|kilogram|litre|liter|unit|vial|case)|pack size)\b/i, 'quantities and delivery'],
  [/\b(brand name or equal|salient characteristic\w*)\b/i, 'a supplies solicitation shape'],
  [/\b(FOB|free on board|shipping|freight)\b/i, 'shipping terms'],
]);

const SERVICE_PSC = /^(Q|B|H|R|F)/i;

function anyMatch(patterns, text) {
  for (const re of patterns) if (re.test(text)) return re;
  return null;
}

/**
 * Classify one opportunity against the owner's named business scope.
 *
 * `text` should be title + description + whatever solicitation text has been retrieved. A missing
 * description is normal and is reported as such rather than silently narrowing the search space:
 * "no category matched" and "there was almost nothing to match against" are different answers, and
 * only the second one tells a reader the record needs fetching before it can be judged.
 */
function classifyScope({ title = '', text = '', psc = '', naics = '', noticeType = '' } = {}) {
  const hay = `${title || ''}\n${text || ''}`;
  const thin = (text || '').trim().length < 120;

  const categories = [];
  const reasons = [];
  for (const [key, def] of Object.entries(CATEGORIES)) {
    const hit = anyMatch(def.patterns, hay);
    if (hit) {
      categories.push(key);
      reasons.push(`${def.label}: matched ${String(hit).slice(0, 48)}`);
    }
  }

  // Character. Research funding is decided on LANGUAGE, with the codes corroborating, because the
  // code alone would reclassify every R&D services contract as a grant.
  let character = 'unclear';
  const funding = [];
  for (const [re, why] of RESEARCH_FUNDING_SIGNALS) {
    if (re.test(hay)) funding.push(why);
  }
  const rdCoded = RD_PSC.test(psc || '') || RD_NAICS.test(naics || '');

  if (funding.length) {
    character = 'research_funding';
    reasons.push(...funding.map((f) => `character: ${f}`));
  } else if (rdCoded && thin) {
    // R&D-coded with nothing to read. Not called funding — called unclear, loudly — because
    // guessing here is how a procurement gets filed as a grant and dropped.
    character = 'unclear';
    reasons.push('character: R&D-coded, but the solicitation text is too thin to tell a purchase '
      + 'from a funding announcement — fetch the notice before deciding');
  } else {
    const supply = anyMatch(SUPPLY_SIGNALS.map(([re]) => re), hay);
    if (supply) {
      character = 'supply';
      reasons.push('character: quantities, delivery or shipping terms — a purchase of goods');
    } else if (SERVICE_PSC.test(psc || '')) {
      character = 'services';
      reasons.push(`character: PSC ${psc} is a services code`);
    } else if (rdCoded) {
      character = 'research_funding';
      reasons.push(`character: R&D-coded (${psc || naics}) with no purchase language`);
    }
  }

  return {
    categories,
    category_labels: categories.map((c) => CATEGORIES[c].label),
    in_named_scope: categories.length > 0,
    commercial_character: character,
    // The one the owner actually asked for: a thing we could sell, in a category he named.
    genuine_commercial: categories.length > 0
      && (character === 'supply' || character === 'services'),
    text_was_thin: thin,
    reasons,
  };
}

/** Group a classified set the way a person reads it: what to work, and what to park. */
function triage(rows) {
  const commercial = rows.filter((r) => r.scope.genuine_commercial);
  const funding = rows.filter((r) => r.scope.commercial_character === 'research_funding');
  const outside = rows.filter((r) => !r.scope.in_named_scope
    && r.scope.commercial_character !== 'research_funding');
  const unclear = rows.filter((r) => !commercial.includes(r) && !funding.includes(r)
    && !outside.includes(r));
  return { commercial, funding, outside, unclear };
}

module.exports = { CATEGORIES, classifyScope, triage, RESEARCH_FUNDING_SIGNALS };
