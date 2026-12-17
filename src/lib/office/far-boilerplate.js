// ── FAR CLAUSE TEXT IS NOT A PRODUCT DESCRIPTION ────────────────────────────
//
//   const { stripFarBoilerplate, boilerplateRatio } = require('./far-boilerplate');
//
// Pure. No network, no database, no clock.
//
// ── THE MEASURED DEFECT THIS EXISTS FOR ─────────────────────────────────────
//
// On 2026-12-04, fulfillment-feasibility.classifyProduct() read the 57-page solicitation
// SPMYM227Q0262 and returned `research_chemical`, basis `matched "solvent"`. The deliverable is
// Microset 101TH, a proprietary two-part silicone replication compound bought by manufacturer part
// number. The word "solvent" appears once, inside a FAR clause, in roughly 40,000 characters of
// contract terms — and that one token moved the notice into a product class whose supply channel
// the module then reported as REACHING it.
//
// The error was in the optimistic direction, which is the direction that costs a week of work.
//
// ── WHY STRIPPING, RATHER THAN A LONGER PATTERN LIST ────────────────────────
//
// The tempting fix is to delete "solvent" from the pattern. That treats one symptom: every federal
// solicitation carries thousands of words of clause text mentioning hazardous materials, chemicals,
// inspection, testing, packaging and transport, and any of those tokens can collide with any
// product pattern. The quantity of boilerplate is the problem, not the choice of word.
//
// So the clause text is removed BEFORE classification, and what remains is the part of the document
// that describes the purchase. A pattern that then matches has matched something a human would also
// read as describing the item.
//
// ── WHAT IS REMOVED, AND HOW IT IS RECOGNISED ───────────────────────────────
//
// Four shapes, all measured against the real documents retrieved on 2026-12-04:
//
//  1. CLAUSE CITATIONS — `52.212-4`, `252.232-7006`, `252.204-7012`. FAR is part 52, DFARS 252,
//     and the agency supplements follow the same NN.NNN-NN shape.
//  2. CLAUSE TITLES WITH AN EFFECTIVE DATE — `INSPECTION OF SUPPLIES--FIXED-PRICE (AUG 1996)`,
//     `ITEM UNIQUE IDENTIFICATION AND VALUATION (JAN 2023)`. An upper-case run followed by a
//     parenthesised month and year is a clause heading, not prose about a product.
//  3. THE PIPE-DELIMITED CLAUSE LIST — NAVSUP's notice bodies are a single line of clause titles
//     separated by `|` with numeric fill: `…(JAN 2023)|19||||||||INSPECTION OF SUPPLIES…`. Measured
//     on N0010427QBC45: 25,641 characters, essentially all of it this shape.
//  4. STANDARD-FORM FURNITURE — block labels from SF-1449 and SF-33 (`OFFEROR TO COMPLETE BLOCKS`,
//     `SOLICITATION/CONTRACT/ORDER FOR COMMERCIAL PRODUCTS`), and the representations-and-
//     certifications headings.
//
// ── AND WHAT IS DELIBERATELY NOT REMOVED ────────────────────────────────────
//
// The item schedule, the delivery schedule, part numbers, NSNs, nomenclature, quantities and any
// free prose. Those are the evidence. A stripper that ate them would turn a false positive into a
// false negative, and a notice classified `unknown` because its description was deleted is worse
// than one classified wrongly — it looks like missing data rather than a broken reader.
//
// `boilerplateRatio` is exported so a caller can tell "this document is nearly all clause text"
// from "this document is short". Those are different situations and they need different handling:
// the first means read the attachments, the second means there is nothing to read.

'use strict';

// FAR part 52, DFARS 252, and agency supplements — NN.NNN-NN with an optional alpha suffix.
const CLAUSE_CITATION = /\b\d{2}\.\d{3}-\d{1,2}[A-Za-z]?\b/g;

// An upper-case clause heading followed by a parenthesised effective date. The heading may carry
// hyphens, slashes, ampersands and commas; what identifies it is the date in parentheses.
const CLAUSE_TITLE_DATED =
  /[A-Z][A-Z0-9 ,.\-&/()'"]{8,120}\((?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*\.?\s+\d{4}\)/g;

// A DEV clause reference: (DEV 2026-O0040)(FEB 2026)
const CLAUSE_DEV = /\(DEV\s+\d{4}-[A-Z0-9]+\)/g;

// NAVSUP's pipe-delimited clause list: runs of pipes, with or without the numeric fill between.
const PIPE_FILL = /\|[\s\d|]*/g;

// Standard-form furniture. These are block labels, not description.
const SF_FURNITURE = [
  /SOLICITATION\/CONTRACT\/ORDER FOR COMMERCIAL PRODUCTS AND COMMERCIAL SERVICES/gi,
  /NOTE: OFFEROR TO COMPLETE BLOCKS[^.\n]{0,60}/gi,
  /STANDARD FORM \d+[A-Z]?(\s*\(REV\.?\s*[\d/]+\))?/gi,
  /Prescribed by GSA[ -]+FAR \(48 CFR\)[\d. ]*/gi,
  /\bSection [A-Z] - [A-Z][A-Za-z ,/&]{3,60}/g,
  /Additional (Regulation or Supplemental )?Clauses Incorporated by (Full Text|Reference)/gi,
  /The following (FAR |DFARS )?clauses? (are|is) incorporated by reference/gi,
  /OFFEROR REPRESENTATIONS AND CERTIFICATIONS[^.\n]{0,60}/gi,
  /Page \d+ of \d+/gi,
];

/**
 * Remove contract-terms text so what remains describes the purchase.
 *
 * Conservative by construction: it deletes only shapes that cannot describe a product. Anything it
 * does not recognise survives, because a stripper that guesses wrong in the deleting direction
 * produces a notice that looks like it has no description at all.
 *
 * @param {string} text
 * @returns {string}
 */
function stripFarBoilerplate(text) {
  if (!text || typeof text !== 'string') return '';
  let out = text;
  out = out.replace(CLAUSE_TITLE_DATED, ' ');
  out = out.replace(CLAUSE_DEV, ' ');
  out = out.replace(CLAUSE_CITATION, ' ');
  for (const re of SF_FURNITURE) out = out.replace(re, ' ');
  out = out.replace(PIPE_FILL, ' ');
  // Collapse whitespace last, so the patterns above see the document's real line structure.
  return out.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * How much of this text was contract terms, 0..1.
 *
 * A caller uses it to distinguish "nearly all clause text, so read the attachments" from "a short
 * notice with nothing in it". Reported rather than acted on here.
 */
function boilerplateRatio(text) {
  if (!text || typeof text !== 'string') return 0;
  const before = text.length;
  if (!before) return 0;
  const after = stripFarBoilerplate(text).length;
  return Math.max(0, Math.min(1, (before - after) / before));
}

module.exports = {
  CLAUSE_CITATION, CLAUSE_TITLE_DATED, PIPE_FILL, SF_FURNITURE,
  stripFarBoilerplate, boilerplateRatio,
};
