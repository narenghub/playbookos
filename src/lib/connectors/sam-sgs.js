// ── SAM.gov HARVEST, VIA THE WEB UI's OWN JSON BACKEND ───────────────────────
//
//   sam.gov/api/prod/sgs/v1/search/?index=opp&…
//
// This is NOT the documented public API. open.gsa.gov documents api.sam.gov, and every documented
// path there returns HTTP 404 with an empty body and no rate-limit headers, from two unrelated
// networks, while open.gsa.gov and api.data.gov answer normally from both. That evidence is in
// claude/sam-gov-api-unreachable-evidence-for-fsd.md and the FSD questions still stand.
//
// What this module uses instead is the JSON backend of the SAM.gov web site itself, on the sam.gov
// host. It answers 200 application/hal+json with NO API KEY.
//
// ── THE RISK, STATED PLAINLY ─────────────────────────────────────────────────
//
// An undocumented endpoint carries no compatibility promise. It can change shape, move, start
// requiring auth, or close, without notice or deprecation. The decision to depend on it anyway was
// the owner's, made 2026-11-08, because a board that fills itself is worth more to the business
// than one that waits on GSA answering a ticket.
//
// That decision is only safe with ONE property, which is the whole design of this file:
//
//   **IT MUST FAIL LOUDLY, NEVER QUIETLY.**
//
// The failure that matters is not an exception — it is a harvest that returns zero records, or
// records whose fields have been renamed to something we read as null, and a board that therefore
// looks calm and current and is neither. That is the 2026-09-30 shape: green from outside, broken
// in use. So:
//
//   · assertShape() throws on a payload that is not the shape we have measured, rather than
//     mapping unknown fields to undefined.
//   · a page that yields zero results where the index reports a non-zero total is an ERROR, not an
//     empty harvest.
//   · a record without the response-deadline key is counted and reported; if NO record on a whole
//     page has it, that is a field rename and it throws.
//
// ── WHAT IS DELIBERATELY NOT COLLECTED ───────────────────────────────────────
//
// pointOfContacts. Every notice carries a federal contracting officer's name, email and phone.
// A HOLD on sending email is weaker than it looks if the system has meanwhile assembled the list
// to send to — so the list is never assembled. toCsv() emits no contact column and there is no
// code path here that reads that field. check-release-safety-posture.js asserts this.
//
// descriptions are not collected here either: the full solicitation text is large, and the record
// carries a canonical sam.gov link so any row can be read at the source.

'use strict';

const { isoDay } = require('../office/iso-day');

const SGS_SEARCH = 'https://sam.gov/api/prod/sgs/v1/search/';

// The per-notice detail record. The SEARCH index carries no description; this does, under
// data2.descriptions[].content, as HTML. It is the actual solicitation text — requirements,
// quantities, delivery terms, period of performance, submission instructions — and without it the
// board is a list of titles nobody can act on.
//
// It costs one request per notice, so descriptions are fetched ONLY for notices we do not already
// hold one for. A first run pays for the backlog; after that a three-hourly harvest fetches a
// handful. Hammering an undocumented endpoint 150 times every three hours would be both rude and
// the fastest way to get the route closed.
const SGS_DETAIL = 'https://sam.gov/api/prod/opps/v2/opportunities/';

// NO Accept HEADER. This endpoint serves application/hal+json and answers HTTP 406 to a request
// that asks for application/json specifically. Measured 2026-11-08 — it cost a failed harvest run.
const HEADERS = { 'User-Agent': 'PlaybookOS/1.0 (+https://app.playnexa.ai)' };

// What Abiozen could actually bid on. Overridable so this is not a code change to retune.
//
// CORRECTED 2026-12-01, after measuring every candidate code against the live index. The previous
// list was six codes, all of them MANUFACTURING or SERVICES: 325412/325411 make drugs, 541380
// tests, 541714/541715 do research, 621511 runs a clinical lab. Abiozen does none of those — it
// DISTRIBUTES research chemicals and reagents. So the board filled with finished-dosage drug and
// R&D-services notices nobody here can lawfully bid, and the supply notices Abiozen exists to sell
// into were never fetched at all.
//
// 424690 — the owner's recorded SAM registration code, and the obviously right one for a chemical
// wholesaler — IS ADDED HERE, AND IT WILL NOT PRODUCE BUSINESS. Measured on 2026-12-01: ONE record
// in the entire active index, ZERO of them open. Contracting officers classify a reagent purchase
// by what the thing IS (325199 basic organic chemical, 325998 other chemical preparation) and not
// by what the seller is, so a wholesaler's own code is nearly unused on the buy side. It stays in
// the list because it is a registered code and its absence was a real gap; it is NOT the fix.
//
// The codes that actually carry addressable supply notices are 325199 and 325998, with 325413 for
// diagnostic reagents. Those are the addition that matters.
//
// NARROWED 2026-12-08, on owner direction, after qualifying all 452 harvested notices. The
// 2026-12-01 correction above ADDED the supply codes and REMOVED NOTHING, so the six legacy codes
// kept filling the board faster than the new ones could fill it usefully: 541715 alone accounted
// for 138 of 452 — thirty per cent of the pipeline in R&D-services notices Abiozen cannot bid.
// 541715 is therefore dropped from routine discovery. 325180 (other basic inorganic chemical) is
// added as an owner-prioritised supply code that was simply missing.
//
// 325411 and 541380 STAY, at the owner's "selective coverage" direction.
//
// ── 541714 AND 621511 REMOVED 2026-12-08, ON OWNER DIRECTION ────────────────
//
// *"Remove 541714 and 621511 from ABIOZEN's default discovery unless a specific commercial use is
// demonstrated."* None was. 541714 is the sibling of the already-removed 541715 — biotechnology
// R&D against physical/engineering/life-sciences R&D — and 621511 is medical laboratories; both
// are SERVICES, and Abiozen supplies materials. Measured on the board before removal: 16 and 15
// current notices respectively, none of them a purchase of anything.
//
// What that leaves is a materials-only discovery profile, which is what the business actually is.
//
// 325412 was here too and is REMOVED — see the 2026-12-08 note under DEFAULT_PSC. The same
// distinction applies to all three: discovery stops asking for them; classification and every
// stored row are untouched.
const DEFAULT_NAICS = [
  // Owner-prioritised supply codes first. Ordering is for the reader: the harvest queries every
  // filter in the list (see harvest()), so position does not decide what gets fetched.
  '325199', '325998', '325180', '325413', '424690',
  // Retained at the owner's "selective coverage" direction.
  '325411', '541380',
];

// PRODUCT SERVICE CODES. What the government is BUYING, which is a better question than who it
// expects to sell it. PSC 6810 Chemicals separates a drum of potassium chromate from PSC 6505
// Drugs and Biologicals — and that split is precisely the eligibility line for Abiozen, which has
// no FDA establishment registration, no DEA registration and no state wholesale drug distributor
// licence, and therefore cannot supply 6505 at any price.
//
// 6505 is harvested anyway, deliberately. A notice nobody here can bid is still worth holding: it
// is the evidence FOR the exclusion, and a board that silently omits it cannot show the owner why
// the pipeline is thin. src/lib/office/opportunity-relevance.js marks them, it does not drop them.
//
// 6850 ADDED 2026-12-08, on owner direction. It is Miscellaneous Chemical Specialties — solvents,
// reagents and specialty preparations — and it was absent, which is why a board built to sell
// specialty chemicals returned none: not a scoring problem, the query was never made. 6810 and 6850
// are now the two codes this pipeline exists for; 6640 carries the consumables; 6550 (in-vitro
// diagnostics) is coverage.
//
// ── 6505 REMOVED FROM DISCOVERY, 2026-12-08, ON OWNER DIRECTION ─────────────
//
// The paragraph above argued 6505 should be harvested as the evidence FOR the exclusion. The owner
// answered that argument directly: *"Historical exclusion evidence does not require continuously
// discovering irrelevant notices."* He is right, and the measurement agrees — on the pre-release
// board 6505 held 26 current notices, 24 of them NAICS 325412 finished drugs, headed by "VA Loma
// Linda FDG", a radiopharmaceutical. Abiozen holds no FDA establishment registration, no DEA
// registration and no state wholesale drug distributor licence, so not one of them was ever
// biddable. The evidence was made once; it does not need re-making every three hours.
//
// NAICS 325412 is removed from DEFAULT_NAICS above for the same reason and by the same directive.
//
// WHAT IS DELIBERATELY NOT REMOVED: the 6505 and 325412 CLASSIFICATION rules in
// opportunity-relevance.js and opportunity-qualify.js, and every stored row carrying those codes.
// Discovery decides what we go looking for; classification decides what a record MEANS once held,
// and a different company profile — or a stored 2026 notice read in 2027 — still needs the second.
// Owner directive: *"Preserve historical records and do not remove classifications legitimately
// required by other company profiles."*
const DEFAULT_PSC = ['6810', '6850', '6640', '6550'];

// A SILENT FILTER FAILURE, measured 2026-12-01 — the reason queries are built through buildQuery()
// instead of by string concatenation at the call site.
//
// This route accepts `psc` and IGNORES `pscCode`. An ignored parameter does not 400 and does not
// warn: `&pscCode=6820` returned HTTP 200 and totalElements 45190 — THE ENTIRE INDEX, every active
// notice on SAM.gov, presented as if it were the 6820 result set. The same query with `psc` returns
// 0, which is the true answer. Harvesting the first spelling would have ingested tens of thousands
// of unrelated notices and reported a successful run with a healthy-looking count.
//
// So an unrecognised parameter name is not a typo to be corrected later; it is a filter that
// appears to work. Only names on this list may be used, and a total far above any plausible
// per-filter population is treated as proof the filter was dropped (see IMPLAUSIBLE_TOTAL).
// 'q' IS DELIBERATELY ABSENT. See KEYWORD_SEARCH_UNUSABLE below.
const FILTER_PARAMS = Object.freeze(['naics', 'psc']);

// No single NAICS or PSC filter legitimately matches this many active notices — the largest
// measured on 2026-12-01 was 541715 at 476. A total at or above this means the filter was ignored
// and the response is the whole index.
const IMPLAUSIBLE_TOTAL = 5000;

// Only these can be priced and bid. Sources Sought, Presolicitation and Award Notice are
// intelligence, not solicitations — src/lib/office/qualify.js refuses to call anything else
// biddable, and ingesting them as if they were would be the product lying about its own pipeline.
const BIDDABLE_TYPES = Object.freeze(['Solicitation', 'Combined Synopsis/Solicitation']);

// ── THE WATCH LIST, AND WHY IT COSTS NOTHING ────────────────────────────────
//
// Owner directive 2026-12-02 item 5: "Add the early-opportunity watch list for sources sought and
// presolicitations using the existing schema. Keep them separate from biddable solicitations."
//
// On 2026-12-02 three of four assessed notices had a presolicitation or sources-sought predecessor
// whose window had already closed — DOE BSA478026's by ten weeks. That is the stage at which a
// qualification gap can still be raised with a contracting officer, and it was the one stage the
// board did not show.
//
// THIS IS FREE IN REQUEST TERMS, which is the part worth knowing before weighing it. `types` is
// not a query parameter: FILTER_PARAMS is naics and psc only, and the type test happens at the
// loop below over records ALREADY FETCHED, counted as `wrongNoticeType` and discarded. These
// notices have been coming down the wire all along and being thrown away. Widening the filter
// ingests them and makes not one additional HTTP request.
//
// AND THEY CANNOT REACH THE BID BOARD. `federal_opportunities.is_biddable` is a GENERATED column
// whose definition includes `notice_type IN ('solicitation','combined_synopsis')`. A
// presolicitation is excluded by the database, not by a WHERE clause somebody has to remember, so
// no view built on top of this can promote one by accident.
//
// Spellings verified against fixtures/sam-opportunities-*.csv rather than recalled: this module's
// own header records a fixture written in the wrong dialect, and these two strings are exactly
// what SAM.gov returns in `type.value`.
const WATCH_TYPES = Object.freeze(['Presolicitation', 'Sources Sought']);

// What a governed harvest ingests: biddable notices AND the stage before them, separated
// downstream by notice_type rather than by having been fetched differently.
const HARVEST_TYPES = Object.freeze([...BIDDABLE_TYPES, ...WATCH_TYPES]);

// The columns the tracker's importer already accepts — SAM.gov's own CSV export names, identical
// to fixtures/sam-opportunities-real-2026-11-06.csv. Harvesting into THIS rather than into a new
// record shape is deliberate: importCsv() already does header mapping, normalisation, rejection,
// deduplication on notice id, and amendment detection against what is stored. None of that is
// reimplemented here, so none of it can drift from the manual-import path.
const COLUMNS = Object.freeze([
  'NoticeId', 'Title', 'Sol#', 'Department/Ind.Agency', 'Sub-Tier', 'Office', 'PostedDate',
  'Type', 'BaseType', 'ArchiveDate', 'SetASideCode', 'SetASide', 'ResponseDeadLine', 'NaicsCode',
  'ClassificationCode', 'PopCity', 'Active', 'AwardNumber', 'Link', 'Description',
]);

// ── WHY THERE IS NO KEYWORD DISCOVERY ON THIS ROUTE ─────────────────────────
//
// Asked for, measured on 2026-12-01, and it does not work. Three separate ways, each of which
// LOOKS like it works:
//
// 1. MULTI-WORD PHRASES ARE OR-ED, AND QUOTES ARE IGNORED.
//    `q="stable isotope labeled"` and `q=stable isotope labeled` return the identical total (169),
//    so the quotes do nothing. The results include BEARING,BALL,DUPLEX and a boiler-stack
//    replacement. `q="zzqqxx nonsense phrase"` returns 20 records, while `q=zzqqxx` alone returns
//    0 — which is the proof: an unmatched token contributes nothing and the others still match.
//    Every multi-word scientific phrase therefore floods the board. A 14-keyword sweep returned
//    317 "distinct open solicitations", almost all of them noise.
//
// 2. SINGLE TOKENS ARE PRECISE AND MOSTLY HOMONYMS. `potassium` returns 12, all genuinely
//    potassium. But the vocabulary of laboratory supply collides with the vocabulary of industrial
//    parts: a word-boundary re-check against title and description still left "BUFFER,PIPE
//    WAFFENV", MAGNET WIRE matching `buffer`, and nine valve assemblies matching `solvent` —
//    solvent-weld fittings and solvent resistance. 186 raw records reduced to 18, of which about
//    three were chemicals.
//
// 3. CAS NUMBERS ARE NOT INDEXED AT ALL. The one keyword class that cannot match by accident,
//    because it carries a check digit. Eight real CAS numbers — including water (7732-18-5) and
//    methanol (67-56-1), which must appear somewhere in an active federal index — returned
//    totalElements 0. Every one.
//
// POINT 3 EXPLAINS POINTS 1 AND 2, AND INVERTS THE DESIGN. CAS numbers live in ATTACHMENTS, and
// the attachments are not in this search index. The notice body is: and the notice body is nearly
// empty — four characters on "6505--Ramipril Capsules RFP", 28 on the USGS amplicon notice. There
// is no text to search where the chemistry is written down.
//
// So keyword discovery is not a filter to add here. It is what
// src/lib/office/solicitation-documents-job.js plus requirement-extraction's check-digit-validated
// CAS matching already do, on the documents where CAS numbers actually appear. Harvest by the
// structured codes, which are reliable; read the attachments, which is where the molecule is.
//
// Left as a constant and a guard rather than a comment in a document, because the next person to
// be asked for keyword discovery will reach for `q` first, and it will appear to work.
const KEYWORD_SEARCH_UNUSABLE = Object.freeze({
  measured: '2026-12-01',
  phrase_search: 'quotes ignored; multi-word queries OR their tokens',
  nonsense_phrase_hits: 20,
  cas_indexed: false,
  reason: 'CAS numbers and technical requirements live in attachments, which this index does not '
    + 'cover; the notice body it does cover is often under 100 characters',
  use_instead: 'src/lib/office/solicitation-documents-job.js + requirement-extraction CAS matching',
});

/**
 * Refuse a free-text keyword filter, with the measurements.
 *
 * Deliberately a throw and not a warning. A keyword sweep returns records, and records look like
 * discovery working.
 */
function buildKeywordFilter(keyword) {
  throw new HarvestError(
    `free-text keyword discovery is not usable on this route (measured ${KEYWORD_SEARCH_UNUSABLE.measured}): `
    + `${KEYWORD_SEARCH_UNUSABLE.phrase_search}; a nonsense phrase returns `
    + `${KEYWORD_SEARCH_UNUSABLE.nonsense_phrase_hits} records; CAS numbers are not indexed. `
    + `${KEYWORD_SEARCH_UNUSABLE.reason}. Use ${KEYWORD_SEARCH_UNUSABLE.use_instead} instead — `
    + 'harvest by the structured codes and read the attachments, which is where the chemistry is '
    + 'written down.',
    { keyword, ...KEYWORD_SEARCH_UNUSABLE });
}

/**
 * Build one filter clause, refusing any parameter name the route does not act on.
 *
 * The whole point: `pscCode` is accepted by the server and silently ignored, so a misspelling is
 * not caught at the request and is invisible in the response. It has to be caught here.
 */
function buildFilter(param, value) {
  if (!FILTER_PARAMS.includes(param)) {
    throw new HarvestError(
      `"${param}" is not a filter this route honours — allowed: ${FILTER_PARAMS.join(', ')}. `
      + 'An unrecognised filter name is NOT rejected by SAM.gov: it is dropped, and the response '
      + 'is the entire unfiltered index returned with HTTP 200.',
      { param, allowed: [...FILTER_PARAMS] });
  }
  if (!/^\d{3,6}$/.test(String(value))) {
    throw new HarvestError(`"${value}" is not a NAICS or PSC code`, { param, value });
  }
  return `${param}=${encodeURIComponent(value)}`;
}

class HarvestError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'HarvestError';
    this.detail = detail || null;
  }
}

/**
 * The day's allowance is spent, or there is nothing that can account for the request.
 *
 * A SEPARATE CLASS FROM HarvestError ON PURPOSE. A quota refusal is not a failure of the harvest —
 * nothing went wrong, a control worked, and the correct operator response is to wait rather than to
 * investigate. Folded into HarvestError it would surface in logs beside genuine SAM.gov outages and
 * train whoever reads them to skim past both.
 *
 * It extends HarvestError so no existing `catch (e) { if (e instanceof HarvestError) }` stops
 * working: a refusal still ends the harvest, it just says something different about why.
 */
class QuotaRefused extends HarvestError {
  constructor(message, detail) {
    super(message, detail);
    this.name = 'QuotaRefused';
  }
}

/**
 * NO ACCOUNTING, NO REQUESTS.
 *
 * Owner directive 2026-12-02: "Missing or unavailable quota accounting must not silently permit
 * unmetered requests." The word that earns this function is SILENTLY. The old failure was not a
 * decision to run unmetered; it was nobody noticing that the thing which would have metered it had
 * failed, because failing to account for a request has no symptom.
 *
 * So the default is refusal, and the exemption has to be written down at the call site. Offline
 * tests pass `allowUnmetered: true` — visible in the diff, greppable, and impossible to reach by
 * forgetting something. The opposite default is how production ended up with 193 import batches
 * and 0 sync runs.
 */
function requireAccounting({ reserve, allowUnmetered, what }) {
  if (reserve) return;
  if (allowUnmetered === true) return;
  throw new QuotaRefused(
    `${what} refuses to run without request accounting: pass { reserve } to meter each request, `
    + 'or { allowUnmetered: true } if no request will reach the network',
    { reserve: null, allowUnmetered: false });
}

/**
 * Throw unless the payload is the shape measured on 2026-11-08.
 *
 * Loud on purpose. A renamed wrapper read as undefined produces an empty harvest, and an empty
 * harvest is indistinguishable from "nothing was posted today" — which is a plausible, calm,
 * completely wrong answer.
 */
function assertShape(payload, context) {
  if (!payload || typeof payload !== 'object') {
    throw new HarvestError(`SAM.gov returned a non-object payload (${context})`);
  }
  const embedded = payload._embedded;
  const page = payload.page;

  // ── AN EMPTY PAGE IS NOT A CHANGED SHAPE ───────────────────────────────────
  //
  // This threw on a missing `_embedded` outright, and on 2026-12-18 that produced two confidently
  // wrong diagnoses. The harvest succeeded at 00:20, 03:20 and 06:20 and then failed at 09:20,
  // 12:20 and 15:20 reporting "the response shape has changed". It had not. The captured keys were
  // `["_links","page"]`: HAL omits `_embedded` ENTIRELY for an empty result set, so a well-formed
  // page carrying zero results is indistinguishable, to this check, from a renamed wrapper.
  //
  // The two need different handling and the difference is not cosmetic. A renamed wrapper means
  // nobody can read this source until the parser is updated. Zero results means the source answered
  // and said there is nothing — which for a NAICS with standing federal activity in the hundreds is
  // still alarming, but it is a DIFFERENT alarm, and `runHarvestAndImport` already raises it
  // precisely ("ZERO RECORDS SEEN IS A FAILURE, NOT AN EMPTY DAY") with the right remedy attached.
  //
  // So: trust `page.totalElements`, which is present in both cases, to tell them apart. An empty
  // page with a zero total is returned as an empty harvest and caught downstream by the check built
  // for it. Anything else still throws here, now carrying the total so the next failure says how
  // many records the source believes it has.
  // The `_embedded` check still leads, because a payload that has lost BOTH wrappers is a wholesale
  // rename and the useful diagnosis names the results wrapper. The empty-page exemption is a narrow
  // carve-out inside it, and it requires a READABLE zero total — never merely an absent one.
  if (!embedded || !Array.isArray(embedded.results)) {
    if (page && typeof page.totalElements === 'number' && page.totalElements === 0) {
      // Well-formed, and empty. Loudness belongs to the zero-records guard, not here.
      return { results: [], total: 0, emptyPage: true };
    }
    const reports = (page && typeof page.totalElements === 'number')
      ? ` but reports ${page.totalElements} total element(s)` : '';
    throw new HarvestError(
      `SAM.gov payload has no _embedded.results array (${context})${reports} — the response shape has changed`,
      { keys: Object.keys(payload).slice(0, 20), page: page || null });
  }

  if (!page || typeof page.totalElements !== 'number') {
    throw new HarvestError(
      `SAM.gov payload has no page.totalElements (${context}) — cannot tell a finished harvest from a truncated one`,
      { keys: Object.keys(payload).slice(0, 20) });
  }

  return { results: embedded.results, total: page.totalElements };
}

function orgName(hierarchy, level) {
  for (const h of hierarchy || []) if (h && h.level === level) return h.name || '';
  return '';
}

/** The deadline, preferring the timezone-correct spelling. Both are read; absence is reported. */
function deadlineOf(rec) {
  return rec.responseDateActual || rec.responseDate || '';
}

function toRow(rec) {
  const hier = rec.organizationHierarchy || [];
  const naics = rec.naics || [];
  const psc = rec.psc || [];
  const sol = rec.solicitation || {};
  const setAside = (sol.setAside && (sol.setAside.value || sol.setAside)) || '';
  const nid = rec._id;
  return {
    NoticeId: nid,
    Title: rec.title || '',
    'Sol#': String(rec.solicitationNumber || rec.cleanSolicitationNumber || '').trim(),
    'Department/Ind.Agency': orgName(hier, 1),
    'Sub-Tier': orgName(hier, 2),
    Office: orgName(hier, 3) || orgName(hier, 4),
    PostedDate: isoDay(rec.publishDate) || '',
    Type: (rec.type && rec.type.value) || '',
    BaseType: (rec.type && rec.type.value) || '',
    ArchiveDate: isoDay(rec.archiveDate) || '',
    SetASideCode: '',
    SetASide: typeof setAside === 'string' ? setAside : '',
    ResponseDeadLine: deadlineOf(rec),
    NaicsCode: (naics[0] && naics[0].code) || '',
    ClassificationCode: (psc[0] && psc[0].code) || '',
    PopCity: '',
    Active: rec.isActive ? 'Yes' : 'No',
    AwardNumber: '',
    Link: nid ? `https://sam.gov/opp/${nid}/view` : '',
    // THE SEARCH INDEX CARRIES THE SOLICITATION TEXT. Measured 2026-11-09: 18 of 20 results had a
    // non-empty descriptions[].content, several over 6,000 characters including period of
    // performance and amendment notes. The first version of this harvester sent an empty
    // Description and then fetched every notice's detail record to get it back — 149 extra
    // requests against an undocumented endpoint for data that had already arrived.
    Description: htmlToText(((rec.descriptions || [])
      .map((x) => x && x.content).filter(Boolean).join('\n\n'))).slice(0, 8000),
  };
}

function csvEscape(v) {
  return `"${String(v === null || v === undefined ? '' : v).replace(/"/g, '""')}"`;
}

/** Rows → the CSV text importCsv() consumes. */
function toCsv(rows) {
  const lines = [COLUMNS.map(csvEscape).join(',')];
  for (const r of rows) lines.push(COLUMNS.map((c) => csvEscape(r[c])).join(','));
  return `${lines.join('\n')}\n`;
}

/**
 * The ONE place this module performs an HTTP request, and therefore the only honest place to
 * count them.
 *
 * `meter` is incremented BEFORE the request, not after, because a request that fails or times out
 * still consumed quota at the far end. Counting successes would under-report exactly when the
 * number matters — during an incident.
 *
 * Owner directive 2026-12-02: "Do not count a logical harvest as one HTTP request if it makes
 * multiple requests." It made up to 65 search requests plus one per description, and charged 1.
 * Deriving the total from pagesFetched + descriptionsFetched would have been a second count that
 * drifts from the first; incrementing at the call site cannot.
 *
 * ── RESERVE FIRST, THEN ASK ─────────────────────────────────────────────────
 *
 * Owner directive, same day: "Reserve or charge request allowance BEFORE each network attempt,
 * including retries and document retrieval." Counting before the call made the number honest;
 * it did not make the ceiling preventive, because the charge still landed at the end of the run.
 * A run that overran the day only said so once it was over.
 *
 * `reserve` is awaited BEFORE the fetch and a refusal throws, so the request is never made. It is
 * the same hook for a search page and for a description: this is the only call site, so document
 * retrieval cannot quietly be the cheap one.
 *
 * `meter` still counts, and still counts before the attempt. Reservation is the GATE; the meter is
 * the EVIDENCE of what was actually attempted. They are allowed to differ — a refusal reserves
 * nothing and attempts nothing, a timeout reserves and attempts — and a reader who conflates them
 * will misread an incident.
 */
async function getJson(url, {
  fetchImpl = fetch, timeoutMs = 30000, meter = null, reserve = null,
} = {}) {
  if (reserve) {
    const grant = await reserve(1);
    if (!grant || grant.granted !== true) {
      throw new QuotaRefused(
        `request not attempted: ${(grant && grant.because) || 'no allowance was granted'}`,
        { remaining: grant ? grant.remaining : null, ceiling: grant ? grant.ceiling : null });
    }
  }
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  if (meter) meter.requests += 1;
  try {
    const res = await fetchImpl(url, { headers: HEADERS, signal: ctl.signal });
    if (!res.ok) {
      throw new HarvestError(`SAM.gov answered HTTP ${res.status} for ${redact(url)}`,
        { status: res.status });
    }
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/** No credential is sent to this endpoint, but keep URLs short in logs regardless. */
function redact(url) {
  return String(url).replace(/\?.*$/, '?…');
}

/**
 * SAM.gov descriptions are HTML. The importer stores TEXT, and the qualification engine reads it
 * looking for requirements — so tags are removed rather than escaped, entities are decoded, and
 * block boundaries become newlines so a requirements list does not collapse into one run-on line.
 */
function htmlToText(html) {
  if (!html) return '';
  return String(html)
    .replace(/<\s*(br|\/p|\/div|\/li|\/tr|\/h[1-6])\s*\/?>/gi, '\n')
    .replace(/<\s*li[^>]*>/gi, '\n· ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;|&#38;/gi, '&')
    .replace(/&lt;|&#60;/gi, '<')
    .replace(/&gt;|&#62;/gi, '>')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&rsquo;|&#8217;|&#39;/gi, "'")
    .replace(/&ldquo;|&rdquo;|&#8220;|&#8221;/gi, '"')
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/&ndash;|&#8211;/gi, '–')
    .replace(/&[a-z]+;|&#\d+;/gi, ' ')
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .replace(/^\s+|\s+$/g, '');
}

/**
 * Fetch the solicitation text for rows that need it.
 *
 * @param rows      harvested rows, mutated in place with a Description
 * @param have      Set of notice ids we already hold a description for — skipped
 * @param max       hard ceiling on requests for one run, so a backlog cannot become a stampede
 * @param meter     optional shared request counter; this function's own count is added to it
 * @returns {{fetched:number, skipped:number, empty:number, failed:number, httpRequests:number}}
 */
async function fetchDescriptions(rows, {
  have = new Set(), fetchImpl = fetch, max = 200, pauseMs = 250, log = () => {}, meter = null,
  // Document retrieval is named in the owner's directive alongside retries, and it is the half a
  // reader is most likely to think of as free. It is one HTTP request per notice.
  reserve = null, allowUnmetered = false,
} = {}) {
  requireAccounting({ reserve, allowUnmetered, what: 'fetchDescriptions' });
  // A local count so this function's own stats are about this function, and a push to the shared
  // meter so the caller's quota charge covers both halves of the harvest. One place increments
  // each; the shared total is the sum, never a second independent tally.
  const local = { requests: 0 };
  const stats = { fetched: 0, skipped: 0, empty: 0, failed: 0 };
  for (const row of rows) {
    if (stats.fetched >= max) { stats.skipped += 1; continue; }
    if (have.has(row.NoticeId)) { stats.skipped += 1; continue; }
    try {
      const d = await getJson(SGS_DETAIL + encodeURIComponent(row.NoticeId),
        { fetchImpl, meter: local, reserve });
      // TWO SHAPES, BOTH REAL. Some notices carry the text at the TOP level as
      // description[].body; others under data2.descriptions[].content. Reading only the second
      // returned "none published" for all 149 notices on 2026-11-09 while the text sat one level
      // up — a silent empty result rather than an error, which is why it took a payload dump to
      // see. Both are read, and whichever is present wins.
      const parts = []
        .concat(((d && d.description) || []).map((x) => x && x.body))
        .concat((((d && d.data2 && d.data2.descriptions) || []).map((x) => x && x.content)))
        .filter(Boolean);
      const text = htmlToText(parts.join('\n\n'));
      if (text) { row.Description = text.slice(0, 8000); stats.fetched += 1; } else { stats.empty += 1; }
    } catch (e) {
      // A description that cannot be fetched is a thinner row, NOT a failed harvest. The notice
      // itself is still real and still worth showing; losing the whole run over one 404 would
      // trade the 149 rows that worked for the one that did not.
      stats.failed += 1;
      log(`    description failed for ${row.NoticeId}: ${e.message}`);
    }
    if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
  }
  stats.httpRequests = local.requests;
  if (meter) meter.requests += local.requests;
  return stats;
}

/**
 * Harvest currently-active biddable notices.
 *
 * @returns {{rows: object[], stats: object}}
 */
async function harvest({
  naics = DEFAULT_NAICS,
  psc = DEFAULT_PSC,
  // Defaults to BIDDABLE_TYPES so this function's behaviour is unchanged for every existing
  // caller. The governed job asks for HARVEST_TYPES explicitly — a widening somebody chose, not
  // one that arrived with an upgrade.
  types = BIDDABLE_TYPES,
  pageSize = 100,
  maxPagesPerNaics = 5,
  // SAM.gov's index still flags notices from 2017 and 2020 as is_active, with deadlines long
  // past. They are not opportunities, and a bid board that lists them trains the reader to skim.
  // Filtered here rather than in the UI so the count on the page means "could be responded to".
  // Set false to take everything the index calls active.
  onlyOpen = true,
  now = new Date(),
  fetchImpl = fetch,
  log = () => {},
  // Shared with fetchDescriptions by the caller when both run under one quota charge, so the
  // charge covers every request the logical harvest actually made.
  //
  // Tolerates null as well as undefined on purpose. A caller reaching for a meter it does not have
  // (`rec && rec.meter`) passes null, and request ACCOUNTING must never be the thing that breaks a
  // harvest — the whole point of it is to make the harvest safe to run.
  meter: meterIn = null,
  // Allowance is taken before each request rather than charged after the run. See getJson and
  // requireAccounting: without one of these two, nothing is requested at all.
  reserve = null,
  allowUnmetered = false,
} = {}) {
  requireAccounting({ reserve, allowUnmetered, what: 'harvest' });
  const meter = meterIn || { requests: 0 };
  const seen = new Set();
  const rows = [];
  const queries = [
    ...naics.map((value) => ({ param: 'naics', value })),
    ...psc.map((value) => ({ param: 'psc', value })),
  ];
  const stats = {
    naicsQueried: naics.length, pscQueried: psc.length, filtersQueried: queries.length,
    pagesFetched: 0, recordsSeen: 0,
    // ── WHAT WE ACTUALLY ASKED SAM.GOV FOR ────────────────────────────────
    //
    // Owner directive 2026-12-02 item 6: "Do not count a logical harvest as one HTTP request if
    // it makes multiple requests." The job charged a literal 1 against a 900/day ceiling while
    // this function made up to 65 search requests — 13 filters x 5 pages — so the ledger read
    // calls=1/900 after spending 65. A quota reading 1.4% of a ceiling it had actually spent 7%
    // of is not a safety control; it is a number that will permit the request that gets the key
    // throttled.
    //
    // This is NOT pagesFetched. pagesFetched increments after the response parses, so a timeout
    // or a 500 is not a page — but it IS a request, and the far end counted it. The gap between
    // the two is the failure rate, and it belongs in the ledger on the expensive side.
    httpRequests: 0,
    biddable: 0, withDeadline: 0, withoutDeadline: 0, closedSkipped: 0,
    // ── THE STAGES THAT USED TO VANISH ────────────────────────────────────
    //
    // Owner directive 2026-12-02 item 2: "Clearly distinguish raw results, duplicates, filtered
    // records and unique opportunities."
    //
    // recordsSeen was 1,705 and biddable was 194, and nothing explained the other 1,511. Two of the
    // three filters below `continue` without counting anything, so the funnel could not be
    // reconciled and an unexplained drop was indistinguishable from a bug that silently ate records.
    wrongNoticeType: 0,   // not a Solicitation / Combined Synopsis — most of the gap
    duplicates: 0,        // the same notice reached by more than one NAICS or PSC query
    byNaics: {}, byFilter: {},
  };

  const isOpen = (iso) => {
    if (!iso) return false;              // no deadline → cannot be shown as respondable
    const d = new Date(iso);
    return !Number.isNaN(d.getTime()) && d.getTime() >= now.getTime();
  };

  for (const { param, value: code } of queries) {
    let before = seen.size;
    for (let page = 0; page < maxPagesPerNaics; page += 1) {
      const url = `${SGS_SEARCH}?index=opp&page=${page}&size=${pageSize}`
        + `&is_active=true&${buildFilter(param, code)}&sort=-modifiedDate`;
      const payload = await getJson(url, { fetchImpl, meter, reserve });
      const { results, total } = assertShape(payload, `${param}=${code} page=${page}`);
      stats.pagesFetched += 1;

      // THE FILTER WAS IGNORED. `pscCode` returned the whole 45,190-notice index with HTTP 200 on
      // 2026-12-01; a harvest that trusted it would have reported a record run. No legitimate
      // single-code population approaches this, so the run stops rather than ingest the index.
      if (total >= IMPLAUSIBLE_TOTAL) {
        throw new HarvestError(
          `${param}=${code} returned ${total} records — no single code matches that many active `
          + 'notices, so the filter was ignored and this response is the entire index. Refusing '
          + 'to ingest. Check that the parameter name is still one the route recognises.',
          { param, value: code, total, implausibleAbove: IMPLAUSIBLE_TOTAL });
      }

      // A first page that is empty while the index claims records exist is a BROKEN HARVEST, not
      // an empty one. Reported as an error rather than quietly contributing nothing.
      if (page === 0 && results.length === 0 && total > 0) {
        throw new HarvestError(
          `SAM.gov reports ${total} records for naics ${code} but returned an empty first page`,
          { naics: code, total });
      }
      if (results.length === 0) break;

      let deadlineKeysOnPage = 0;
      for (const rec of results) {
        stats.recordsSeen += 1;
        if (deadlineOf(rec)) deadlineKeysOnPage += 1;
        const t = (rec.type && rec.type.value) || '';
        if (!types.includes(t)) { stats.wrongNoticeType += 1; continue; }
        const nid = rec._id;
        if (!nid) {
          // The natural key is (company, source, notice id). Without it dedupe cannot work, so a
          // record with no id is refused rather than inserted as a perpetual duplicate.
          throw new HarvestError('a SAM.gov record arrived with no _id — the natural key for '
            + 'deduplication is absent, refusing to ingest', { title: rec.title });
        }
        // Counted, not silent: a notice matching several of our filters is EXPECTED — 6640 and
        // 325998 overlap heavily — and the size of that overlap is a fact about how well the filter
        // set is aimed, not noise to discard.
        if (seen.has(nid)) { stats.duplicates += 1; continue; }
        const row = toRow(rec);
        if (onlyOpen && !isOpen(row.ResponseDeadLine)) { stats.closedSkipped += 1; continue; }
        seen.add(nid);
        if (row.ResponseDeadLine) stats.withDeadline += 1; else stats.withoutDeadline += 1;
        rows.push(row);
      }

      // EVERY record on a page lacking a deadline is a field rename, not data. Award notices have
      // no deadline, so one record missing it is ordinary; a whole page missing it is not.
      if (results.length >= 5 && deadlineKeysOnPage === 0) {
        throw new HarvestError(
          `no record on ${param}=${code} page=${page} carried responseDate or responseDateActual — `
          + 'the deadline field has been renamed; every ingested notice would be non-biddable',
          { param, value: code, page, pageRecords: results.length });
      }

      if ((page + 1) * pageSize >= total) break;
    }
    const found = seen.size - before;
    stats.byFilter[`${param}=${code}`] = found;
    if (param === 'naics') stats.byNaics[code] = found;
    log(`  ${param} ${code}: ${found} biddable`);
  }

  stats.biddable = rows.length;
  stats.httpRequests = meter.requests;

  // ── THE FUNNEL MUST ADD UP ────────────────────────────────────────────────
  //
  // Every record seen leaves by exactly one door: wrong notice type, duplicate, closed, or kept. If
  // the arithmetic does not close, a record went somewhere this function cannot account for — which
  // is precisely the condition that made 1,705 → 194 unexplainable, and precisely the condition
  // under which a silent data-loss bug looks like ordinary filtering.
  //
  // Reported rather than thrown. A harvest that fetched real records must not be discarded over an
  // accounting discrepancy, but the discrepancy must be impossible to miss: it is non-null in the
  // stats, printed, and the reconciliation script treats it as a failure.
  const accounted = stats.wrongNoticeType + stats.duplicates + stats.closedSkipped + stats.biddable;
  stats.unaccounted = stats.recordsSeen - accounted;
  if (stats.unaccounted !== 0) {
    log(`  WARNING: the funnel does not reconcile — ${stats.recordsSeen} seen but ${accounted} `
      + `accounted for (${stats.unaccounted} unexplained). A record left by a door this function `
      + 'does not count.');
  }

  rows.sort((a, b) => String(a.ResponseDeadLine).localeCompare(String(b.ResponseDeadLine)));
  return { rows, stats };
}

module.exports = {
  SGS_SEARCH, SGS_DETAIL, DEFAULT_NAICS, DEFAULT_PSC, FILTER_PARAMS, IMPLAUSIBLE_TOTAL,
  buildFilter, buildKeywordFilter, KEYWORD_SEARCH_UNUSABLE, BIDDABLE_TYPES, WATCH_TYPES,
  HARVEST_TYPES, COLUMNS,
  HarvestError, QuotaRefused, requireAccounting,
  harvest, toCsv, toRow, assertShape, deadlineOf, fetchDescriptions, htmlToText,
};
