// ── WHAT IS THIS SOLICITATION ACTUALLY ASKING FOR? ───────────────────────────
//
// `solicitation_requirements` and `requirement_matches` have existed since migration v3. Both hold
// ZERO rows in production, and the only code that has ever written to them is two migration check
// scripts. Nothing in the product extracts a requirement, so nothing can match one, and the board
// says so in its own words on all 28 live opportunities:
//
//   "the solicitation's required capabilities have not been extracted, so there is nothing to map"
//   "minimum_order_quantity: no quantities stated in the notice, and no supplier MOQ on record"
//   "proprietary_oem: the notice does not say what is being bought; read it before assuming it is
//    sourceable"
//
// Meanwhile the other side of the join is populated: 2,447 molecules, 422 supplier_products, 50
// suppliers, 40 molecule_pricing rows, 15 analytical methods, 3,437 labs. The catalogue is there.
// The solicitation side is empty. This file is the missing half — the same shape as the grants
// connector, where the adapter and the persistence layer were both already correct and nothing
// called either.
//
// ── DETERMINISTIC, AND THAT IS A DESIGN CHOICE ───────────────────────────────
//
// No model. Every requirement here is found by a pattern over the notice text and carries the exact
// span it came from, so `extraction_method` is honestly `deterministic-v1` rather than naming a
// model — the schema requires attribution precisely because "a machine said so" is not provenance.
//
// A model would read more of a notice than regular expressions can. It would also invent a required
// certification that the notice never mentioned, and a fabricated requirement is worse than a
// missed one: a missed requirement leaves a gap somebody notices, while an invented one becomes a
// row in a federal bid file. The deterministic pass is the floor, and it is a floor that cannot
// hallucinate. A model pass can be layered on later, writing with its own method and confidence,
// and it must never overwrite a deterministic finding.
//
// ── WHAT THIS FILE WILL NOT DO ───────────────────────────────────────────────
//
// It does not write. It returns candidates; the caller persists them. It does not decide
// feasibility, does not match against the catalogue, and holds no reference to anything that can
// quote, commit, or send. A requirement is a reading of a document, not a claim about Abiozen.

'use strict';

/** Requirement kinds, matching solicitation_requirements_kind_check exactly. */
const KINDS = Object.freeze(['material', 'quantity', 'delivery', 'certification', 'analytical',
  'specification', 'other']);

/** Business lines, matching solicitation_requirements_line_check exactly. */
const LINES = Object.freeze(['molecule_commerce', 'custom_synthesis', 'analytical_services',
  'scientific_intelligence']);

const METHOD = 'deterministic-v1';

// ── CAS REGISTRY NUMBERS — THE EXISTING LIBRARY, NOT A SECOND ONE ────────────
//
// src/lib/catalogue/cas.js already does this, and it does it better than the version that first
// stood here. I wrote a duplicate before finding it; this is the correction.
//
// What the shared one has that mine did not:
//
//   · `(?<![\d-]) … (?![\d-])` lookarounds, so a CAS is not matched out of the middle of a longer
//     digit run — my `\b` anchors would happily find "1234-56-7" inside "91234-56-78".
//   · `collapseDigitHyphens`, for text layers that render every hyphen spaced — "205393 - 21 - 1".
//     Its comment records a three-page supplier product list that reported ZERO products while
//     appearing to parse cleanly. Solicitation attachments are PDFs, so this is exactly the input
//     that problem comes from, and I would not have thought of it.
//
// The check digit is why a CAS can be VERIFIED rather than guessed, and that matters more than it
// looks: a wrong CAS does not fail loudly, it silently matches the WRONG molecule and the bid is
// then for a different chemical than the one the Government asked for.
const CAS = require('../catalogue/cas');

// ── QUANTITIES ─────────────────────────────────────────────────────────────
//
// Unit-anchored on purpose. A bare number in a notice is far more often a clause reference, a FAR
// citation or a line-item count than a quantity of material.
const UNITS = Object.freeze({
  mg: 'mg', mgs: 'mg', milligram: 'mg', milligrams: 'mg',
  g: 'g', gram: 'g', grams: 'g', gm: 'g',
  kg: 'kg', kilogram: 'kg', kilograms: 'kg',
  ml: 'mL', milliliter: 'mL', milliliters: 'mL', millilitre: 'mL', millilitres: 'mL',
  l: 'L', liter: 'L', liters: 'L', litre: 'L', litres: 'L',
  vial: 'vial', vials: 'vial', bottle: 'bottle', bottles: 'bottle',
  each: 'each', ea: 'each', unit: 'unit', units: 'unit',
  test: 'test', tests: 'test', sample: 'sample', samples: 'sample',
});
const QTY = new RegExp(
  `\\b(\\d{1,3}(?:,\\d{3})+|\\d+(?:\\.\\d+)?)\\s*(${Object.keys(UNITS).join('|')})\\b`, 'gi');

// ── DIBBS / DLA UNIT-OF-ISSUE NOTATION ─────────────────────────────────────
//
// The vocabulary above is laboratory and chemical — mg, mL, vial, each. It reads the flattened
// SF-1449 schedule correctly (SPMYM227Q0262 yields 32 each and 250 each, with source spans).
//
// It reads a DIBBS notice as NOTHING. Measured on SPE4A627T226M, whose entire requirement is one
// line:
//
//     Line 0001 Qty 427    UI BX  Deliver To: W1A8 DLA DIST SAN JOAQUIN By: 0334 DAYS ADO
//
// Two independent reasons it missed, and both had to be fixed:
//   1. `BX` is a DLA unit-of-issue code and is absent from UNITS entirely.
//   2. QTY requires the unit ADJACENT to the number (`\s*`), and here `UI ` sits between them —
//      so even adding BX above would still have matched nothing.
//
// Hence a separate pattern rather than a widened one. The codes are NOT merged into UNITS because
// two of them collide with the laboratory vocabulary in a way that would silently corrupt it:
// `GL` (gallon) against `g`/`L`, and `LB` against `L`. A unit-of-issue code is only meaningful
// inside the `Qty N UI XX` notation that declares it, so that is the only place it is read.
//
// A UI code that is not recognised yields NO quantity rather than a defaulted one. A defaulted
// unit is how 427 boxes silently becomes 427 each — which is the same class of error as the 4 and
// 2 that reached a supplier on 2026-12-05, and the reason this file exists.
const UI_CODES = Object.freeze({
  EA: 'each', BX: 'box', KT: 'kit', PR: 'pair', PG: 'package', CN: 'can', BT: 'bottle',
  DR: 'drum', GL: 'gallon', LB: 'pound', QT: 'quart', PT: 'pint', OZ: 'ounce',
  RO: 'roll', SH: 'sheet', SE: 'set', TU: 'tube', FT: 'foot', YD: 'yard',
  HD: 'hundred', TO: 'ton', LO: 'lot', AY: 'assembly', CY: 'cylinder', JR: 'jar',
});
// `Line 0001 Qty 427 UI BX` — the CLIN is captured too, because unlike the flattened table this
// notation states which line a quantity belongs to rather than leaving it to be inferred.
const DIBBS_QTY = /\bLine\s+(\d{3,4})\s+Qty\s+([\d,]+)\s*(?:UI\s+([A-Z]{2}))?/gi;

// ── CERTIFICATIONS AND REGULATORY REGIMES ──────────────────────────────────
//
// Each entry is a thing a notice can REQUIRE of an offeror. Phrases are matched literally; nothing
// is inferred from context, because "ISO" near "quality" is not a requirement for ISO 9001.
const CERTIFICATIONS = Object.freeze([
  { code: 'ISO17025', re: /\bISO(?:\/IEC)?[\s-]*17025\b/i, name: 'ISO/IEC 17025 testing laboratory accreditation' },
  { code: 'ISO9001', re: /\bISO[\s-]*9001\b/i, name: 'ISO 9001 quality management certification' },
  { code: 'ISO13485', re: /\bISO[\s-]*13485\b/i, name: 'ISO 13485 medical device quality management' },
  { code: 'GLP', re: /\b(?:good laboratory practice|\bGLP\b)/i, name: 'Good Laboratory Practice' },
  { code: 'GCP', re: /\b(?:good clinical practice|\bGCP\b)/i, name: 'Good Clinical Practice' },
  { code: 'CGMP', re: /\b(?:c?GMP|current good manufacturing practice)\b/i, name: 'Current Good Manufacturing Practice' },
  { code: 'CLIA', re: /\bCLIA\b/i, name: 'CLIA certification' },
  { code: 'CAP', re: /\bCollege of American Pathologists\b|\bCAP[\s-]accredit/i, name: 'CAP accreditation' },
  { code: 'DEA', re: /\bDEA\s*(?:registration|licen[sc]e|number)\b|\bcontrolled substance\b/i, name: 'DEA registration / controlled substance handling' },
  { code: 'FDA_ESTABLISHMENT', re: /\bFDA\s*establishment\s*registration\b/i, name: 'FDA establishment registration' },
  { code: 'CFR_PART_11', re: /\b21\s*CFR\s*(?:Part\s*)?11\b/i, name: '21 CFR Part 11 electronic records' },
  { code: 'TAA', re: /\bTrade Agreements? Act\b|\bTAA\s*compliant\b/i, name: 'Trade Agreements Act compliance' },
  { code: 'BUY_AMERICAN', re: /\bBuy American\b/i, name: 'Buy American Act compliance' },
  { code: 'USP_COMPENDIAL', re: /\bUSP(?:\s*\/\s*NF)?\s*(?:grade|compendial|monograph)\b/i, name: 'USP compendial grade' },
]);

// ── ANALYTICAL METHODS ─────────────────────────────────────────────────────
const ANALYTICAL = Object.freeze([
  { code: 'USP_CHAPTER', re: /\bUSP\s*<\s*(\d{1,4})\s*>/gi, name: (m) => `USP <${m[1]}>` },
  { code: 'HPLC', re: /\b(?:HPLC|UPLC|high[- ]performance liquid chromatography)\b/gi, name: () => 'HPLC' },
  { code: 'GCMS', re: /\bGC[-\/]?MS\b/gi, name: () => 'GC-MS' },
  { code: 'LCMS', re: /\bLC[-\/]?MS(?:\/MS)?\b/gi, name: () => 'LC-MS' },
  { code: 'ICPMS', re: /\bICP[-\/]?(?:MS|OES|AES)\b/gi, name: () => 'ICP-MS' },
  { code: 'NMR', re: /\bNMR\b|\bnuclear magnetic resonance\b/gi, name: () => 'NMR' },
  { code: 'KARL_FISCHER', re: /\bKarl[\s-]?Fischer\b/gi, name: () => 'Karl Fischer titration' },
  { code: 'DISSOLUTION', re: /\bdissolution testing\b/gi, name: () => 'Dissolution testing' },
  { code: 'STERILITY', re: /\bsterility testing\b/gi, name: () => 'Sterility testing' },
  { code: 'ENDOTOXIN', re: /\b(?:endotoxin|LAL)\b/gi, name: () => 'Endotoxin / LAL testing' },
]);

// ── DOCUMENTATION A NOTICE ASKS TO BE SUPPLIED WITH THE GOODS ──────────────
const DOCUMENTATION = Object.freeze([
  { code: 'COA', re: /\b(?:certificate of analysis|\bCoA\b|\bC of A\b)/i, name: 'Certificate of Analysis' },
  { code: 'SDS', re: /\b(?:safety data sheet|\bSDS\b|\bMSDS\b)/i, name: 'Safety Data Sheet' },
  { code: 'COO', re: /\b(?:country of origin|certificate of origin)\b/i, name: 'Country of origin documentation' },
  { code: 'DMF', re: /\b(?:drug master file|\bDMF\b)/i, name: 'Drug Master File reference' },
]);

/** Delivery windows: "within 30 days ARO", "delivery 45 days after receipt of order". */
const DELIVERY = /\b(?:within|deliver(?:y|ed)?\s*(?:in|within)?)\s*(\d{1,3})\s*(calendar\s*|business\s*|work(?:ing)?\s*)?days?\b(?:[^.]{0,40}?\b(?:ARO|after receipt of order)\b)?/gi;

/** FOB terms, which decide who carries freight and therefore the landed cost. */
const FOB = /\bF\.?O\.?B\.?\s*(destination|origin)\b/gi;

// Whitespace is normalised, and spaced hyphens between digits are closed up FIRST, because a PDF
// text layer that renders "205393 - 21 - 1" carries a CAS number that no pattern will match until
// it does. Narrow by construction: only a hyphen with a digit on both sides is touched, so chemical
// names like "Pinanediol - L - phenylalanine" are left alone.
const clean = (s) => CAS.collapseDigitHyphens(String(s == null ? '' : s)).replace(/\s+/g, ' ').trim();

/** One candidate, with the provenance the schema demands. */
function candidate({ kind, line = null, mandatory = true, description, specification = null,
  quantityValue = null, quantityUnit = null, requiredBy = null, deliveryTerms = null,
  field, start, end, text, confidence }) {
  return {
    requirement_kind: kind,
    business_line: line,
    mandatory,
    description,
    specification,
    quantity_value: quantityValue,
    quantity_unit: quantityUnit,
    required_by: requiredBy,
    delivery_terms: deliveryTerms,
    extracted_from: field,
    // THE SPAN IS THE POINT. "A requirement nobody can trace back to a span of a document is an
    // assertion, not a finding" — the schema's own words. Stored so a reviewer can read the
    // sentence the machine read, and disagree with it.
    source_span: { field, start, end, text: text.slice(0, 300) },
    extraction_method: METHOD,
    extraction_confidence: confidence,
    // NOT CONFIRMED. Every row this file produces is machine-read and unconfirmed by a person;
    // confirmed_by/confirmed_at stay null until somebody reads the span and agrees.
    confirmed_by: null,
  };
}

/**
 * Read one solicitation record and return the requirements its text actually states.
 *
 * Deduplicated by (kind, code/description) because a notice repeats "ISO 17025" in the synopsis and
 * again in the evaluation criteria, and two rows for one requirement would double-count a gap.
 */
function extractRequirements(record = {}) {
  const fields = [
    ['title', clean(record.title)],
    ['description', clean(record.description)],
  ].filter(([, v]) => v);

  const out = [];
  const seen = new Set();
  const add = (c, dedupeKey) => {
    const key = `${c.requirement_kind}::${dedupeKey}`.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };

  for (const [field, text] of fields) {
    // ── CAS numbers: found and checksum-validated by the shared library ──
    for (const hit of CAS.findCas(text)) {
      const whole = hit.cas;
      add(candidate({
        kind: 'material',
        line: 'molecule_commerce',
        description: `Material identified by CAS ${whole}`,
        specification: `CAS ${whole}`,
        field,
        start: hit.index,
        end: hit.index + whole.length,
        text: text.slice(Math.max(0, hit.index - 60), hit.index + whole.length + 60),
        // High, because the check digit makes this verifiable rather than probable. Not 1.0:
        // the number is certainly a CAS, but that it is the DELIVERABLE is an inference.
        confidence: 0.9,
      }), whole);
    }

    // ── quantities ───────────────────────────────────────────────────────
    for (const m of text.matchAll(QTY)) {
      const value = Number(String(m[1]).replace(/,/g, ''));
      if (!Number.isFinite(value) || value <= 0) continue;
      const unit = UNITS[String(m[2]).toLowerCase()];
      add(candidate({
        kind: 'quantity',
        description: `Quantity stated in the notice: ${m[1]} ${unit}`,
        quantityValue: value,
        quantityUnit: unit,
        field,
        start: m.index,
        end: m.index + m[0].length,
        text: text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60),
        // Lower. A unit-anchored number is usually a quantity and sometimes a specification
        // ("stored in 50 mL vials"), and which one it is needs a human.
        confidence: 0.6,
      }), `${value}-${unit}`);
    }

    // ── quantities, DIBBS notation ───────────────────────────────────────
    for (const m of text.matchAll(DIBBS_QTY)) {
      const value = Number(String(m[2]).replace(/,/g, ''));
      if (!Number.isFinite(value) || value <= 0) continue;
      const code = m[3] ? String(m[3]).toUpperCase() : null;
      const unit = code ? UI_CODES[code] : null;
      // An unrecognised UI code is skipped, not defaulted. 427 of an unknown unit is not 427 each,
      // and a plausible wrong unit is worse here than no row at all.
      if (code && !unit) continue;
      add(candidate({
        kind: 'quantity',
        description: unit
          ? `Line ${m[1]}: ${value} ${unit} (unit of issue ${code})`
          : `Line ${m[1]}: ${value}, unit of issue not stated`,
        quantityValue: value,
        quantityUnit: unit,
        field,
        start: m.index,
        end: m.index + m[0].length,
        text: text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60),
        // HIGHER than the 0.6 above, and the difference is the point. In the flattened table a
        // quantity and its line are in separate column runs and their pairing is inferred from
        // order. Here the document itself puts line, quantity and unit on one line — the
        // association is STATED, not reconstructed, so there is materially less to be wrong about.
        confidence: 0.85,
      }), `line${m[1]}-${value}-${unit || 'nounit'}`);
    }

    // ── certifications ───────────────────────────────────────────────────
    for (const c of CERTIFICATIONS) {
      const m = text.match(c.re);
      if (!m) continue;
      add(candidate({
        kind: 'certification',
        description: `${c.name} is referenced in the notice`,
        specification: c.code,
        field,
        start: m.index,
        end: m.index + m[0].length,
        text: text.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80),
        // MENTIONED IS NOT REQUIRED, and this is the honest confidence for it. A notice may name
        // ISO 17025 to say the Government holds it, or to exclude it. Which is why the description
        // says "referenced" rather than "required" — overstating here would put a requirement in a
        // bid file that the notice never made.
        confidence: 0.5,
      }), c.code);
    }

    // ── analytical methods ───────────────────────────────────────────────
    for (const a of ANALYTICAL) {
      for (const m of text.matchAll(a.re)) {
        const name = a.name(m);
        add(candidate({
          kind: 'analytical',
          line: 'analytical_services',
          description: `Analytical method referenced: ${name}`,
          specification: name,
          field,
          start: m.index,
          end: m.index + m[0].length,
          text: text.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80),
          confidence: 0.6,
        }), `${a.code}-${name}`);
      }
    }

    // ── documentation ────────────────────────────────────────────────────
    for (const d of DOCUMENTATION) {
      const m = text.match(d.re);
      if (!m) continue;
      add(candidate({
        kind: 'specification',
        description: `${d.name} is referenced in the notice`,
        specification: d.code,
        field,
        start: m.index,
        end: m.index + m[0].length,
        text: text.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80),
        confidence: 0.6,
      }), d.code);
    }

    // ── delivery windows ─────────────────────────────────────────────────
    for (const m of text.matchAll(DELIVERY)) {
      const days = Number(m[1]);
      if (!Number.isFinite(days) || days <= 0 || days > 3650) continue;
      add(candidate({
        kind: 'delivery',
        description: `Delivery within ${days} day(s) of the stated trigger`,
        deliveryTerms: clean(m[0]),
        field,
        start: m.index,
        end: m.index + m[0].length,
        text: text.slice(Math.max(0, m.index - 80), m.index + m[0].length + 80),
        confidence: 0.6,
      }), `days-${days}`);
    }

    for (const m of text.matchAll(FOB)) {
      add(candidate({
        kind: 'delivery',
        description: `Freight terms: ${clean(m[0])}`,
        deliveryTerms: clean(m[0]),
        field,
        start: m.index,
        end: m.index + m[0].length,
        text: text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60),
        // Freight terms decide who carries the cost to destination, so they belong in the landed
        // cost rather than being read as a general delivery requirement.
        confidence: 0.8,
      }), `fob-${String(m[1]).toLowerCase()}`);
    }
  }

  return out;
}

/**
 * What a reader needs to know about an extraction before trusting it.
 *
 * NOT HAVING READ THE DOCUMENT IS REPORTED, not inferred from an empty result. A notice whose
 * description was never harvested yields zero requirements for a reason that has nothing to do with
 * the notice, and "no requirements found" would read as "this notice asks for nothing".
 */
function extractionCoverage(record = {}, requirements = []) {
  const description = clean(record.description);
  const byKind = {};
  for (const r of requirements) byKind[r.requirement_kind] = (byKind[r.requirement_kind] || 0) + 1;
  return {
    method: METHOD,
    hasDescription: !!description,
    descriptionChars: description.length,
    // The honest headline. Zero requirements from a notice with no text is not a finding about the
    // notice; it is a finding about our data.
    readable: !!description || !!clean(record.title),
    requirementCount: requirements.length,
    byKind,
    unconfirmed: requirements.length,
    note: description
      ? null
      : 'no description on record — only the title was read, so this extraction is not a complete '
        + 'reading of the solicitation',
  };
}

module.exports = {
  KINDS,
  LINES,
  METHOD,
  CERTIFICATIONS,
  ANALYTICAL,
  DOCUMENTATION,
  // Re-exported from src/lib/catalogue/cas.js rather than reimplemented. Named here so callers and
  // tests of THIS surface do not need to know which module owns the checksum, and so a second
  // implementation does not reappear the next time somebody needs one.
  casCheckDigitValid: CAS.validCas,
  findCas: CAS.findCas,
  extractRequirements,
  extractionCoverage,
};
