'use strict';

// ── PUBLIC-SOURCE PROSPECT DISCOVERY: THE PURE PART ─────────────────────────
//
// Owner directive 2026-12-13: "Implement public-source autonomous prospect discovery and
// continuous pipeline replenishment within existing expenditure limits."
//
// This file decides WHAT QUALIFIES and WHAT TO FETCH NEXT. It performs no I/O, holds no
// credentials and knows nothing about budgets or runs — discovery-run.js does that, so that the
// judgement below can be tested exhaustively without a network or a database.
//
// ── THE QUALIFYING THESIS, AND WHY IT IS NARROW ─────────────────────────────
//
// The fourteen organisations already in the first-20 set were found by hand on one thesis: a core
// facility that PUBLISHES a requirement that researchers supply their own isotopically labelled
// internal standards has published a purchasing requirement. That is a fact about the page, not an
// inference about the institution, which is why it can be cited.
//
// Automating it is a detector, and a detector that is merely keyword-based would be worse than
// nothing here. "We provide internal standards" and "you must provide your own internal standards"
// share every keyword and mean opposite things — one is a lead and the other is a competitor. A
// bag-of-words match would file both, and a pipeline of leads that cite a sentence saying the
// facility already supplies them is fabricated qualification wearing a citation.
//
// So the detector requires THREE things in ONE sentence:
//
//   1. a standards noun          — "internal standard", "isotopically labelled", "reference standard"
//   2. a supplied-BY-THE-USER obligation — "must provide", "are required to supply", "please bring"
//   3. the ABSENCE of a facility-provides phrase in that same sentence
//
// Sentence scope matters: a page may say "we provide columns and solvents" in one paragraph and
// "investigators must supply their own internal standards" in another. Scanning the page as one
// blob would let either phrase cancel the other depending on which regex ran first.
//
// ── WHAT THIS DETECTOR CANNOT DO, STATED SO IT IS NOT OVERSOLD ──────────────
//
// It cannot read a PDF price list, a table, or a page that states the policy only in an image. It
// cannot tell a metabolomics core from a mass-spec core. It has no opinion on whether the
// institution buys from a distributor or synthesises in-house. Everything it finds is a CANDIDATE
// carrying the sentence that made it one, for a human to accept or reject — which is why
// discovery-run.js writes to a review queue and not into the sendable pipeline.

// ── 1. STANDARDS NOUNS ──────────────────────────────────────────────────────
//
// Both spellings of labelled, because institutional pages use both and a US-only spelling would
// silently miss every Canadian and European facility.
const STANDARD_NOUNS = Object.freeze([
  /\binternal standards?\b/i,
  /\bisotopically[- ]label(?:l)?ed\b/i,
  /\bstable[- ]isotope[- ]label(?:l)?ed\b/i,
  /\bdeuterated standards?\b/i,
  /\breference standards?\b/i,
  /\bneat standards?\b/i,
  /\bauthentic standards?\b/i,
  /\bcalibration standards?\b/i,
]);

// ── 2. THE OBLIGATION FALLS ON THE REQUESTER ────────────────────────────────
//
// Deliberately includes the passive voice ("standards must be supplied by the investigator"),
// because that is how a policy page usually words it and an active-voice-only pattern would miss
// the most formal, most reliable statements of the requirement.
//
// ── WIDENED 2026-12-13 AGAINST REAL PAGES, NOT AGAINST GUESSES ──────────────
//
// The first version was written from imagined wordings and then measured against the pages the
// hand-built set actually came from. It MISSED the clearest requirement in the whole sweep —
// UMass Chan's "require our customers to provide standards" — twice over: the obligation is
// phrased as the facility REQUIRING it rather than the user being obliged, and the noun is a bare
// "standards" rather than an "internal standard". Michigan's "extra charges may be necessary for
// purchasing project-specific isotope-labelled internal standards" was missed too: a cost passed
// to the investigator is the same requirement expressed as money.
//
// Each pattern below that was added has a real published sentence behind it, named in the tests.
const USER_SUPPLIES = Object.freeze([
  /\b(?:must|should|will need to|are required to|need to)\s+(?:also\s+)?(?:provide|supply|bring|purchase|obtain|source)\b/i,
  /\b(?:supplied|provided|purchased|obtained)\s+by\s+the\s+(?:user|investigator|researcher|client|customer|requester|submitting|pi\b|lab)/i,
  /\bplease\s+(?:provide|supply|bring|send)\b/i,
  /\byour\s+own\b/i,
  /\bresponsib(?:le|ility)\s+for\s+(?:providing|supplying|obtaining|purchasing)\b/i,
  // "require our customers to provide standards" — UMass Chan, read 2026-12-13.
  /\brequires?\s+(?:our\s+|all\s+|that\s+)?(?:customers?|users?|investigators?|researchers?|clients?|submitters?|labs?)\s+(?:to\s+)?(?:provide|supply|bring|purchase|obtain|source)\b/i,
  // "researcher-provided standards" / "user-supplied standards" / "customer provided".
  /\b(?:user|investigator|researcher|customer|client)[- ](?:supplied|provided|furnished)\b/i,
  // The requirement expressed as a charge: "extra charges may be necessary for purchasing …".
  /\b(?:additional|extra|separate)\s+(?:charges?|costs?|fees?)\b[^.]{0,60}?\b(?:purchas|provid|suppl|obtain|source)/i,
  /\b(?:charged|billed|invoiced)\s+(?:to|for)\b[^.]{0,40}?\b(?:purchas|standard)/i,
]);

// A bare "standards" is far too broad on its own — "safety standards", "ISO standards",
// "standards of care" — so it qualifies as an analytical noun ONLY when it is the direct object of
// a supply verb, which is the form UMass uses. The lookahead excludes "standards of", which is how
// the governance senses of the word are almost always written.
const BARE_STANDARDS_IN_SUPPLY = Object.freeze([
  /\b(?:provide|supply|bring|purchase|obtain|source|provides|supplies|providing|supplying|purchasing)\s+(?:the\s+|their\s+own\s+|your\s+own\s+|our\s+|additional\s+|appropriate\s+)?standards?\b(?!\s+of\b)/i,
  // The adjectival form, which carries the supply relation without a verb: "method development
  // uses researcher-provided standards" (Mount Sinai, read 2026-12-13). The obligation pattern
  // above already matched this sentence; it was the NOUN that failed, so it qualified as neither.
  /\b(?:user|investigator|researcher|customer|client)[- ](?:supplied|provided|furnished)\s+standards?\b/i,
]);

// ── 3. THE FACILITY ALREADY SUPPLIES THEM — NOT A LEAD ──────────────────────
//
// A page matching one of these in the SAME sentence is describing a service it already performs.
// Filing it would be filing a competitor, or an institution with no need.
//
// "we offer" and "included in the" are here because a core's price list phrases its inclusions
// that way, and an inclusion is the opposite of a requirement.
const FACILITY_SUPPLIES = Object.freeze([
  /\bwe\s+(?:provide|supply|offer|stock|maintain|have)\b/i,
  /\b(?:the\s+)?(?:core|facility|center|centre|laboratory|lab)\s+(?:provides|supplies|offers|stocks|will provide|maintains)\b/i,
  /\b(?:are|is)\s+(?:provided|supplied|included|available)\s+(?:by|at|in|through)\s+(?:the\s+)?(?:core|facility|center|centre|us\b|our\b)/i,
  /\bincluded\s+in\s+the\s+(?:price|cost|fee|charge)\b/i,
  /\bno\s+(?:need|charge)\s+to\s+(?:provide|supply)\b/i,
]);

/**
 * Split text into sentences for polarity scoping.
 *
 * Not a linguistic sentence splitter and does not need to be. It splits on terminal punctuation
 * and on line breaks, because institutional policy pages are written as bullet lists at least as
 * often as prose and a bullet carries no full stop. Over-splitting is the safe direction: a
 * requirement and a provides-phrase separated by a newline SHOULD be treated as two statements.
 */
function sentences(text) {
  return String(text || '')
    .replace(/\s*\n\s*/g, '\n')
    .split(/(?<=[.!?;:])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const firstMatch = (patterns, s) => patterns.find((re) => re.test(s)) || null;

/**
 * Does this text publish a requirement that the requester supplies their own standards?
 *
 * @returns {{matched:boolean, sentence:string|null, noun:string|null, obligation:string|null,
 *            suppressedBy:string|null}}
 *   `suppressedBy` is populated when a sentence carried both a standards noun and an obligation
 *   but ALSO said the facility provides them. Reported rather than discarded, because "we looked
 *   and the page says the core supplies them" is a useful answer and silence is not.
 */
function qualifyingSignal(text) {
  let suppressedBy = null;
  for (const s of sentences(text)) {
    const noun = firstMatch(STANDARD_NOUNS, s) || firstMatch(BARE_STANDARDS_IN_SUPPLY, s);
    if (!noun) continue;
    const obligation = firstMatch(USER_SUPPLIES, s);
    if (!obligation) continue;
    const provides = firstMatch(FACILITY_SUPPLIES, s);
    if (provides) {
      // Keep the first one only: the reason, not a catalogue of near-misses.
      if (!suppressedBy) suppressedBy = s.slice(0, 400);
      continue;
    }
    return {
      matched: true,
      sentence: s.slice(0, 400),
      noun: String(noun),
      obligation: String(obligation),
      suppressedBy: null,
    };
  }
  return { matched: false, sentence: null, noun: null, obligation: null, suppressedBy };
}

// ── THE WEAKER SIGNAL, KEPT SEPARATE ON PURPOSE ─────────────────────────────
//
// A page saying "heavy labeled metabolites are used as internal standards for normalization"
// (UNC, read 2026-12-13) states that the core CONSUMES labelled standards and says nothing about
// who buys them. A core consuming them is buying them from somebody, so it is commercially
// relevant — but that is an inference about procurement, not a published requirement, and the two
// must not share a label. Five rows of the hand-built set carried the stronger label on exactly
// this evidence until the pages were re-read.
//
// So this is a SECOND function rather than a widening of the first. Widening would have made the
// detector match more pages and destroyed the distinction that makes the stronger match worth
// citing — the tempting fix, and the wrong one.
const STANDARDS_IN_USE = Object.freeze([
  /\b(?:are|is|were|was)\s+used\s+as\b/i,
  /\b(?:uses|using|utili[sz]es|utili[sz]ing|employs|spiked\s+with|addition\s+of)\b/i,
  /\bnormali[sz]ation\b/i,
  /\bquantitation\s+(?:uses|is\s+performed)\b/i,
]);

/**
 * Does this text state that the facility USES analytical standards in its methods?
 *
 * Weaker than qualifyingSignal and must be recorded under its own basis code. Returns no match
 * when a genuine requirement is present, so the two are mutually exclusive and a caller cannot
 * accidentally record the weaker finding for a page that states the stronger one.
 *
 * @returns {{matched:boolean, sentence:string|null, noun:string|null}}
 */
function standardsUseSignal(text) {
  if (qualifyingSignal(text).matched) {
    return { matched: false, sentence: null, noun: null };
  }
  for (const s of sentences(text)) {
    const noun = firstMatch(STANDARD_NOUNS, s);
    if (!noun) continue;
    if (!firstMatch(STANDARDS_IN_USE, s)) continue;
    return { matched: true, sentence: s.slice(0, 400), noun: String(noun) };
  }
  return { matched: false, sentence: null, noun: null };
}

/** The basis code each signal earns, so a caller cannot invent a third spelling. */
const BASIS_FOR = Object.freeze({
  requirement: 'requirement_stated_on_page',
  use: 'standards_use_stated_on_page',
});

// ── FOLLOWING A DIRECTORY PAGE, WITHOUT BECOMING A CRAWLER ──────────────────
//
// A university core-facility index lists its facilities. One hop from that index reaches the pages
// that state a standards policy. Two hops reaches the whole site, and a general crawler is both a
// different thing to operate and a different thing to be allowed to operate.
//
// So: ONE hop, SAME host, and a cap. Same-host is not politeness, it is the boundary that keeps a
// link to a vendor's site from turning a facility index into an unbounded walk of the web.
const FACILITY_HINTS = Object.freeze([
  /core[- ]?facilit/i, /\bcore\b/i, /metabolomic/i, /mass[- ]spec/i, /proteomic/i,
  /analytic/i, /\bshared[- ]resource/i, /lipidomic/i, /\bLC[- ]?MS\b/, /\bGC[- ]?MS\b/i,
  /bioanalytic/i, /chemistry[- ]core/i, /pharmacokinetic/i,
]);

const SKIP_LINK = Object.freeze([
  /\.(?:pdf|docx?|xlsx?|pptx?|zip|jpe?g|png|gif|svg|mp4|csv)(?:$|\?)/i,
  /^mailto:/i, /^tel:/i, /^javascript:/i, /^#/,
  /\/(?:login|signin|logout|search|calendar|events|news|privacy|accessibility)\b/i,
]);

/**
 * Candidate facility pages linked from a directory page.
 *
 * @param {string} html
 * @param {string} baseUrl  the page these links were found on, for resolution and host comparison
 * @param {{max?:number}} [opts]
 * @returns {string[]} absolute, deduplicated, same-host URLs, capped
 */
function candidateFacilityLinks(html, baseUrl, { max = 25 } = {}) {
  let base;
  try { base = new URL(baseUrl); } catch (_) { return []; }

  const out = [];
  const seen = new Set();
  // Attribute-order tolerant enough for real markup, and intentionally not a parser: a regex that
  // misses an exotic link costs one candidate, where an HTML parser dependency costs an audit.
  const re = /<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const href = m[1].trim();
    const label = m[2].replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    if (SKIP_LINK.some((r) => r.test(href))) continue;

    let u;
    try { u = new URL(href, base); } catch (_) { continue; }
    if (u.host !== base.host) continue;          // one site, not the web
    if (u.protocol !== 'https:' && u.protocol !== 'http:') continue;
    u.hash = '';
    const abs = u.toString();
    if (abs === base.toString() || seen.has(abs)) continue;

    // The hint may be in the link text or in the path — a facility is as often "Metabolomics Core"
    // in the label as /cores/metabolomics in the href.
    const hay = `${label} ${u.pathname}`;
    if (!FACILITY_HINTS.some((r) => r.test(hay))) continue;

    seen.add(abs);
    out.push(abs);
    if (out.length >= max) break;
  }
  return out;
}

// ── WHETHER TO RUN AT ALL, AND HOW MUCH TO READ ─────────────────────────────
//
// Separated from the orchestration so that "we did not run, and here is the sentence saying why"
// is a tested value rather than a log line. Every refusal carries `because`: a planner that
// returns a bare false is indistinguishable from one that is broken.

/** Replenish only when the claimable pipeline has fallen below this. */
const REPLENISH_BELOW = 25;

/** Never read more than this many pages in one firing, whatever the budget allows. */
const MAX_PAGES_PER_RUN = 12;

/**
 * @param {{depth:number, threshold?:number, remainingCalls:number|null, maxPages?:number}} s
 *   `remainingCalls` is null when the connector publishes no ceiling — metered but uncapped. That
 *   is not a licence to read the whole internet, so MAX_PAGES_PER_RUN still applies.
 * @returns {{shouldRun:boolean, pageBudget:number, because:string}}
 */
function planDiscovery({ depth, threshold = REPLENISH_BELOW, remainingCalls, maxPages = MAX_PAGES_PER_RUN }) {
  if (!Number.isFinite(depth) || depth < 0) {
    return { shouldRun: false, pageBudget: 0, because: 'pipeline depth is unknown, so no run is planned' };
  }
  if (depth >= threshold) {
    return {
      shouldRun: false,
      pageBudget: 0,
      because: `pipeline depth ${depth} is at or above the replenishment threshold ${threshold}`,
    };
  }
  if (remainingCalls !== null && !(remainingCalls > 0)) {
    return {
      shouldRun: false,
      pageBudget: 0,
      because: "today's call budget for this source is spent",
    };
  }
  const pageBudget = remainingCalls === null ? maxPages : Math.min(maxPages, remainingCalls);
  // A plan that says "run, and read nothing" is incoherent, and it is not harmless: the runner
  // reserves `pageBudget` calls before it reads, and reserveCalls refuses a non-positive n with a
  // THROW. So a zero budget arrived at the scheduler as a crash rather than as a refusal. Found by
  // check-discovery-run-db.js exercising maxPages: 0 — reading the planner would not have shown it,
  // because in isolation `{shouldRun: true, pageBudget: 0}` looks merely redundant.
  if (!(pageBudget > 0)) {
    return {
      shouldRun: false,
      pageBudget: 0,
      because: `pipeline depth ${depth} is below ${threshold}, but the page budget is ${pageBudget}`,
    };
  }
  return {
    shouldRun: true,
    pageBudget,
    because: `pipeline depth ${depth} is below ${threshold}; reading up to ${pageBudget} page(s)`,
  };
}

module.exports = {
  qualifyingSignal,
  standardsUseSignal,
  BASIS_FOR,
  candidateFacilityLinks,
  planDiscovery,
  sentences,
  REPLENISH_BELOW,
  MAX_PAGES_PER_RUN,
  // Exported for the tests to assert the vocabulary itself, so a pattern cannot be quietly
  // widened into "any page mentioning standards".
  STANDARD_NOUNS,
  USER_SUPPLIES,
  FACILITY_SUPPLIES,
  BARE_STANDARDS_IN_SUPPLY,
  STANDARDS_IN_USE,
};
