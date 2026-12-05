// ── CAN WE SUPPLY WHAT THE NOTICE ASKED FOR? ──────────────────────────────────
//
// requirement-extraction.js reads what a solicitation asks for. This decides what we hold against
// it, and the whole value of the file is in what it REFUSES to conclude.
//
//   "A catalog match alone does not establish inventory availability, supplier commitment,
//    regulatory compliance or commercial feasibility."
//
// That sentence is the specification. A price in a price list is not a shelf; a supplier listing a
// CAS number is not a quote; a product being published on the marketplace is not stock. Each is
// real evidence of something, and none of them is evidence of supply.
//
// ── NO DATABASE, NO NETWORK ──────────────────────────────────────────────────
//
// Pure, for the reason award-comparables.js gives about itself: the thing that matters here is that
// a conclusion put in front of the owner is defensible, and that can only be tested directly if the
// arithmetic is separable from the I/O. The caller does the SQL and passes rows in.
//
// ── WHAT IT WILL NOT READ ────────────────────────────────────────────────────
//
// `molecules` — 2,447 rows — is NOT a product catalogue, and is not a source here. Its columns are
// study_id, nct_id, inference_rationale, inference_confidence and its own catalog_match_status:
// molecules INFERRED BY A MODEL from clinical trial records. Demand signal, with a prompt version
// attached. scripts/api-catalogue-source-audit.js reached the same conclusion independently and put
// it plainly — publishing that table as a catalogue "would publish a demand list as a product
// range". A test asserts this module never reads it, because the mistake is one rename away.

'use strict';

const CAS = require('../catalogue/cas');

// ── EVIDENCE CLASSES, TAKEN FROM THE SCHEMA THAT ALREADY DEFINES THEM ────────
//
// requirement_matches has a CHECK constraint forbidding `evidence_sufficient = true` for the three
// indicative classes. The database would refuse the claim. This module must not get as far as
// trying to make it.
const INDICATIVE = Object.freeze(['catalog_listing', 'synthesis_prediction', 'supplier_relationship']);
const SUFFICIENT = Object.freeze(['stock_on_hand', 'prior_delivery', 'method_validated',
  'supplier_quote', 'accreditation']);

/** What each of our data sources actually proves. This mapping is the honest core of the file. */
const SOURCE_EVIDENCE = Object.freeze({
  // A row in molecule_pricing is a PRICE LIST ENTRY. It carries a price, an MOQ and a lead time —
  // terms on record, not a commitment, and certainly not inventory. Indicative.
  molecule_pricing: 'catalog_listing',
  // A supplier having listed a CAS number at a trade show is a relationship, not an offer. The
  // class name is the schema's own, and its comment is exact: "a supplier exists and talks to us.
  // Not a delivery."
  supplier_products: 'supplier_relationship',
  // A SKU with units_in_stock > 0 is the one thing in PlayNexa that can be stock on hand — and only
  // when the count is positive and the row is active. A SKU at zero is a catalogue listing.
  skus_in_stock: 'stock_on_hand',
  skus_listed: 'catalog_listing',
  // The authoritative Abiozen marketplace. A published product is a listing; its publication status
  // says it can be ordered, not that a unit exists.
  abiozen_product: 'catalog_listing',
});

const VERDICTS = Object.freeze(['exact', 'partial', 'sourcing_option', 'unavailable']);

const norm = (s) => String(s == null ? '' : s).trim().toLowerCase();

/** A CAS from a field that may hold junk, or null. Checksum-validated, never shape-matched. */
function casOf(value) {
  const s = CAS.collapseDigitHyphens(String(value == null ? '' : value));
  const hit = CAS.findCas(s)[0];
  return hit ? hit.cas : null;
}

/** The CAS a requirement is about, if any. */
function requirementCas(requirement = {}) {
  return casOf(requirement.specification) || casOf(requirement.description);
}

/** Grams, for comparing a requirement against an MOQ recorded in grams. */
function toGrams(value, unit) {
  if (!Number.isFinite(value)) return null;
  switch (String(unit || '').toLowerCase()) {
    case 'mg': return value / 1000;
    case 'g': return value;
    case 'kg': return value * 1000;
    default: return null;   // mL, vials, each — not convertible to mass without a density
  }
}

/**
 * One piece of evidence, with the honesty built in.
 *
 * `sufficient` is computed, never passed: an indicative class cannot be sufficient however the
 * caller feels about it, which is the same rule the database enforces one layer down.
 */
function evidence({ source, ref, name, cas, detail, asOf = null, quantityCovered = null,
  quantityUnit = null, sufficientClaim = false }) {
  const evidenceClass = SOURCE_EVIDENCE[source];
  const canBeSufficient = SUFFICIENT.includes(evidenceClass);
  return {
    source,
    evidence_class: evidenceClass,
    evidence_ref: ref,
    name,
    cas: cas || null,
    detail,
    evidence_as_of: asOf,
    quantity_covered: quantityCovered,
    quantity_unit: quantityUnit,
    evidence_sufficient: canBeSufficient && sufficientClaim === true,
    // Said out loud on the row rather than left for the reader to work out from the class name.
    why_not_sufficient: canBeSufficient
      ? null
      : `${evidenceClass} is indicative: it establishes that the item is known to us, not that it `
        + 'can be supplied',
  };
}

/** A thing somebody has to go and find out. Never a substitute for a positive result. */
function verificationTask({ kind, subject, question, blocking = true }) {
  return { kind, subject, question, blocking, created_by: 'requirement-matching', status: 'open' };
}

/**
 * Match one requirement against the supply-side rows the caller supplies.
 *
 * sources: { pricing: [], supplierProducts: [], skus: [], abiozenProducts: [] }
 *   pricing          — molecule_pricing rows (cas_number, price_per_kg_usd, min_quantity_g,
 *                      lead_time_days, purity, gmp_certified, dmf_available, coa_available)
 *   supplierProducts — supplier_products rows (cas, supplier, grade, markers, confidence)
 *   skus             — skus rows (name, units_in_stock, lead_time_days, is_gmp, is_active)
 *   abiozenProducts  — authoritative marketplace rows, when a scoped read-only connector exists.
 *                      ABSENT IS NOT EMPTY: see the note on `authoritativeChecked` below.
 */
function matchRequirement(requirement = {}, sources = {}, { today = null } = {}) {
  const pricing = sources.pricing || [];
  const supplierProducts = sources.supplierProducts || [];
  const skus = sources.skus || [];
  // undefined means "we did not ask the authoritative catalogue"; [] means "we asked and it has
  // nothing". Collapsing those two is how a system reports an unasked question as a negative answer.
  const authoritativeChecked = Array.isArray(sources.abiozenProducts);
  const abiozenProducts = sources.abiozenProducts || [];

  const cas = requirementCas(requirement);
  const wantGrams = toGrams(Number(requirement.quantity_value), requirement.quantity_unit);
  const found = [];
  const tasks = [];

  if (requirement.requirement_kind !== 'material') {
    return {
      verdict: 'unavailable',
      matchable: false,
      cas: null,
      evidence: [],
      verification_tasks: [verificationTask({
        kind: 'requirement_triage',
        subject: requirement.description,
        question: `This is a ${requirement.requirement_kind} requirement, not a material one. `
          + 'Catalogue matching does not apply; it needs assessing against capabilities or terms.',
        blocking: false,
      })],
      authoritative_catalogue_checked: authoritativeChecked,
    };
  }

  if (!cas) {
    // A material requirement with no CAS cannot be matched by identity, and matching it by NAME
    // would be a guess dressed as a finding — "sodium bicarbonate" and "sodium bicarbonate USP" are
    // different products and a name match cannot tell them apart.
    return {
      verdict: 'unavailable',
      matchable: false,
      cas: null,
      evidence: [],
      verification_tasks: [verificationTask({
        kind: 'identify_material',
        subject: requirement.description,
        question: 'No CAS number was extracted for this material. Identify it from the solicitation '
          + 'documents before matching — a name match cannot distinguish grades or salt forms.',
      })],
      authoritative_catalogue_checked: authoritativeChecked,
    };
  }

  // ── IDENTITY MATCHES, BY CAS ────────────────────────────────────────────
  for (const p of pricing) {
    if (casOf(p.cas_number) !== cas) continue;
    const moq = Number(p.min_quantity_g);
    found.push(evidence({
      source: 'molecule_pricing',
      ref: p.id || p.molecule_name,
      name: p.molecule_name,
      cas,
      asOf: p.updated_at || p.created_at || null,
      detail: [
        p.price_per_kg_usd != null ? `$${p.price_per_kg_usd}/kg listed` : 'no price on record',
        Number.isFinite(moq) ? `MOQ ${moq} g` : 'no MOQ on record',
        p.lead_time_days != null ? `lead time ${p.lead_time_days} d` : 'no lead time on record',
        p.purity ? `purity ${p.purity}` : null,
        p.coa_available ? 'COA available' : 'COA not stated',
        p.gmp_certified ? 'GMP stated' : null,
        p.dmf_available ? 'DMF stated' : null,
      ].filter(Boolean).join(' · '),
    }));

    // QUANTITY COVERAGE. A listing whose MOQ exceeds the requirement does not cover it, and a
    // requirement below an MOQ is a commercial problem rather than a sourcing one.
    if (Number.isFinite(moq) && wantGrams != null && wantGrams < moq) {
      tasks.push(verificationTask({
        kind: 'quantity_below_moq',
        subject: `${p.molecule_name} (CAS ${cas})`,
        question: `The notice asks for ${requirement.quantity_value} ${requirement.quantity_unit} `
          + `(${wantGrams} g); the recorded minimum order is ${moq} g. Confirm whether a smaller `
          + 'quantity can be supplied, and at what price.',
      }));
    }
  }

  for (const sp of supplierProducts) {
    if (casOf(sp.cas) !== cas) continue;
    found.push(evidence({
      source: 'supplier_products',
      ref: sp.id || `${sp.supplier}:${sp.cas}`,
      name: sp.product_name || null,
      cas,
      detail: [
        `offered by ${sp.supplier}`,
        sp.grade ? `grade ${sp.grade}` : null,
        sp.markers ? `markers ${sp.markers}` : null,
        sp.confidence ? `extraction confidence ${sp.confidence}` : null,
      ].filter(Boolean).join(' · '),
    }));
  }

  for (const s of skus) {
    if (!s.is_active) continue;
    if (casOf(s.cas_number) !== cas && casOf(s.name) !== cas) continue;
    const inStock = Number(s.units_in_stock) > 0;
    found.push(evidence({
      source: inStock ? 'skus_in_stock' : 'skus_listed',
      ref: s.id,
      name: s.name,
      cas,
      quantityCovered: inStock ? Number(s.units_in_stock) : 0,
      quantityUnit: 'unit',
      detail: inStock
        ? `${s.units_in_stock} unit(s) recorded in stock${s.lead_time_days != null ? `, lead time ${s.lead_time_days} d` : ''}`
        : 'listed but zero units recorded in stock',
      // A stock count IS stock on hand — the one sufficient class PlayNexa can source locally. It
      // still needs a date to be read at, which the caller supplies; without one the sufficiency
      // claim is not made.
      sufficientClaim: inStock && !!(s.stock_as_of || today),
      asOf: s.stock_as_of || today,
    }));
  }

  for (const a of abiozenProducts) {
    if (casOf(a.cas_number) !== cas) continue;
    const published = String(a.overall_status || '') === 'active' && String(a.status) === '1';
    found.push(evidence({
      source: 'abiozen_product',
      ref: a.id || a.slug,
      name: a.name,
      cas,
      detail: [
        published ? 'published on the marketplace' : 'present but NOT published',
        a.purity ? `purity ${a.purity}` : null,
        a.price != null ? `list price ${a.price}` : 'no list price',
        a.coa_status ? `COA ${a.coa_status}` : 'COA status unknown',
        a.sds_status ? `SDS ${a.sds_status}` : 'SDS status unknown',
        a.is_gmp ? 'GMP flagged' : null,
        a.is_hazmat ? 'HAZMAT flagged' : null,
      ].filter(Boolean).join(' · '),
    }));
    if (!published) {
      tasks.push(verificationTask({
        kind: 'product_not_published',
        subject: `${a.name} (CAS ${cas})`,
        question: 'The authoritative catalogue holds this product but it is not published. Confirm '
          + 'whether it is sellable before it is counted toward a bid.',
      }));
    }
  }

  // ── THE VERDICT ─────────────────────────────────────────────────────────
  //
  // Graded by WHAT KIND of evidence was found, never by how much. Ten indicative rows are still
  // indicative.
  let verdict;
  if (!found.length) {
    verdict = 'unavailable';
  } else if (found.some((e) => e.evidence_sufficient)) {
    verdict = 'exact';
  } else if (found.some((e) => e.source === 'molecule_pricing' || e.source === 'abiozen_product'
    || e.source === 'skus_listed')) {
    // We list it, or we have terms for it. Identity established; supply not.
    verdict = 'partial';
  } else {
    // Only a supplier relationship. Somebody in the channel has mentioned this molecule.
    verdict = 'sourcing_option';
  }

  // ── MISSING EVIDENCE BECOMES A TASK, NEVER A POSITIVE ───────────────────
  if (verdict !== 'exact') {
    tasks.push(verificationTask({
      kind: 'confirm_supply',
      subject: `CAS ${cas}`,
      question: found.length
        ? `Identity is established (${found.length} record(s)) but nothing shows it can be supplied: `
          + `${found.map((e) => e.evidence_class).join(', ')} are all indicative. Obtain a supplier `
          + 'quote, a stock confirmation or a prior-delivery record before this counts toward a bid.'
        : 'Nothing on record matches this CAS. Establish whether it is sourceable at all.',
    }));
  }

  // NOT ASKING THE AUTHORITATIVE CATALOGUE IS ITS OWN GAP, and it is reported rather than left to
  // look like absence. PlayNexa holds 40 priced molecules; Abiozen's own platform holds tens of
  // thousands of products. A verdict of `unavailable` computed without consulting it says almost
  // nothing about whether Abiozen can supply the item.
  if (!authoritativeChecked) {
    tasks.push(verificationTask({
      kind: 'authoritative_catalogue_not_consulted',
      subject: `CAS ${cas}`,
      question: 'The authoritative ABIOZEN catalogue was not consulted for this requirement — no '
        + 'scoped read-only connector is available yet. This verdict rests only on PlayNexa-local '
        + 'records, which are a small fraction of the commercial catalogue.',
      blocking: false,
    }));
  }

  return {
    verdict,
    matchable: true,
    cas,
    requirement_quantity_grams: wantGrams,
    evidence: found,
    verification_tasks: tasks,
    authoritative_catalogue_checked: authoritativeChecked,
  };
}

/** Roll several requirement results into the one sentence a reader needs. */
function summarise(results = []) {
  const tally = {};
  for (const v of VERDICTS) tally[v] = 0;
  let sufficient = 0;
  let tasks = 0;
  for (const r of results) {
    if (tally[r.verdict] != null) tally[r.verdict] += 1;
    if (r.evidence && r.evidence.some((e) => e.evidence_sufficient)) sufficient += 1;
    tasks += (r.verification_tasks || []).length;
  }
  return {
    requirements: results.length,
    tally,
    // The number that decides whether a bid is possible, kept separate from the match tally so a
    // board cannot show "28 matched" over zero supply evidence.
    with_sufficient_evidence: sufficient,
    open_verification_tasks: tasks,
    authoritative_catalogue_checked: results.every((r) => r.authoritative_catalogue_checked === true),
  };
}

module.exports = {
  INDICATIVE,
  SUFFICIENT,
  SOURCE_EVIDENCE,
  VERDICTS,
  casOf,
  requirementCas,
  toGrams,
  matchRequirement,
  summarise,
};
