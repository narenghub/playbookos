// ── THE DOCUMENTED SAM.gov OPPORTUNITIES API ────────────────────────────────
//
// The supported route, so that an undocumented one is not the sole production dependency.
//
// `sam-sgs.js` reads https://sam.gov/api/prod/sgs/v1/search — the SAM.gov web UI's own JSON
// backend. It works, it needs no key, and it is nobody's published interface: it can change field
// names or disappear without notice or deprecation period, and when it does the harvest stops and
// the board silently stops growing. That is an acceptable way to START a capability and a
// negligent way to depend on one.
//
// This module speaks the documented API at https://api.sam.gov/opportunities/v2/search. It needs
// an api_key, which is an owner action — see docs/connectors/sam-activation.md — so it is written
// to be the PREFERRED path when a key exists and absent otherwise, rather than a replacement that
// has to land with the key.
//
// ── THE TWO ROUTES DO NOT AGREE ON FIELD NAMES, AND THAT COST A RUN ─────────
//
// The documented API returns the closing date in `responseDeadLine`. The undocumented SGS route
// returns it in `responseDate`, with `responseDateActual` taking precedence where present, and has
// NO `responseDeadLine` field at all.
//
// Earlier in this work a NAICS probe was written against the SGS route using the documented
// spelling. Every record read `undefined`, so every notice looked like it had no closing date, so
// the probe reported ZERO open opportunities — and that is a plausible answer for a quiet week. It
// was wrong, and nothing threw.
//
// Hence `deadlineOf` is per-route and neither one guesses. A field this module cannot find is an
// error, not a null.

'use strict';

const OFFICIAL_SEARCH = 'https://api.sam.gov/opportunities/v2/search';

// MM/dd/yyyy, and the span between postedFrom and postedTo may not exceed one year. Both are
// REQUIRED: there is no "everything currently active" query on this route, which is the main
// behavioural difference from SGS and the reason the harvest has to carry a window.
const DATE_FORMAT = 'MM/dd/yyyy';
const MAX_RANGE_DAYS = 365;

// Notice-type codes. 'a' (Award Notice) and 'o' (Solicitation) are the two the GSA documentation
// states outright. The others are the conventional SAM codes and are NOT confirmed against the
// live API, because confirming them needs a key this session does not hold.
//
// So they are marked, and `buildSearch` will not send an unconfirmed code unless the caller opts
// in. A wrong ptype does not error — it returns a smaller result set, which looks exactly like a
// quiet week. That is the same shape as the bug above, and it is not being re-created on a guess.
const PTYPE = Object.freeze({
  o: { label: 'Solicitation', confirmed: true },
  a: { label: 'Award Notice', confirmed: true },
  k: { label: 'Combined Synopsis/Solicitation', confirmed: false },
  p: { label: 'Presolicitation', confirmed: false },
  r: { label: 'Sources Sought', confirmed: false },
  s: { label: 'Special Notice', confirmed: false },
});

const CONFIRMED_PTYPES = Object.freeze(
  Object.entries(PTYPE).filter(([, v]) => v.confirmed).map(([k]) => k));

class OfficialApiError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'OfficialApiError';
    this.detail = detail || null;
  }
}

/** MM/dd/yyyy from a Date or an ISO day. */
function samDate(v) {
  const d = v instanceof Date ? v : new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new OfficialApiError(`"${v}" is not a date`);
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${mm}/${dd}/${d.getUTCFullYear()}`;
}

/**
 * Build one search request.
 *
 * The api_key is taken as an argument and NEVER read from the environment inside this function, so
 * a test cannot accidentally pick up a real key and a caller cannot forget where it came from.
 * It is also never logged or returned in the result — see `redact`.
 */
function buildSearch({
  apiKey,
  postedFrom,
  postedTo,
  naics = null,
  psc = null,
  ptype = null,
  limit = 100,
  offset = 0,
  allowUnconfirmedPtype = false,
} = {}) {
  if (!apiKey || typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new OfficialApiError('buildSearch requires an api_key — the documented route has no '
      + 'anonymous mode. Obtain one from the SAM.gov Account Details page; see '
      + 'docs/connectors/sam-activation.md');
  }
  if (!postedFrom || !postedTo) {
    throw new OfficialApiError('postedFrom and postedTo are REQUIRED on this route — unlike the '
      + 'SGS route there is no "everything active" query, so the harvest must carry a window');
  }
  const from = samDate(postedFrom);
  const to = samDate(postedTo);
  const spanDays = (new Date(postedTo) - new Date(postedFrom)) / 86400000;
  if (spanDays < 0) throw new OfficialApiError(`postedFrom ${from} is after postedTo ${to}`);
  if (spanDays > MAX_RANGE_DAYS) {
    throw new OfficialApiError(
      `the range ${from}–${to} is ${Math.round(spanDays)} days; this route permits at most `
      + `${MAX_RANGE_DAYS}. Page the harvest by window rather than widening the request.`,
      { spanDays, max: MAX_RANGE_DAYS });
  }
  if (ptype && !PTYPE[ptype]) {
    throw new OfficialApiError(`"${ptype}" is not a notice-type code this module knows`);
  }
  if (ptype && !PTYPE[ptype].confirmed && !allowUnconfirmedPtype) {
    throw new OfficialApiError(
      `ptype "${ptype}" (${PTYPE[ptype].label}) is a conventional code that has NOT been confirmed `
      + 'against the live API. A wrong ptype does not error — it returns fewer records, which looks '
      + 'exactly like a quiet week. Pass allowUnconfirmedPtype: true deliberately, and verify the '
      + 'count against an unfiltered query on the same window.',
      { ptype, confirmed: CONFIRMED_PTYPES });
  }

  const params = new URLSearchParams({
    api_key: apiKey,
    postedFrom: from,
    postedTo: to,
    limit: String(limit),
    offset: String(offset),
  });
  if (naics) params.set('ncode', String(naics));
  if (psc) params.set('ccode', String(psc));
  if (ptype) params.set('ptype', String(ptype));

  return { url: `${OFFICIAL_SEARCH}?${params.toString()}`, from, to };
}

/**
 * A URL safe to log or return.
 *
 * The key travels in the QUERY STRING on this route, so every URL built here contains a secret.
 * An error message quoting the failing URL — the obvious thing to write — would put the key in the
 * logs, and on this project logs are read by people who should not have it.
 */
function redact(url) {
  return String(url).replace(/([?&]api_key=)[^&]*/gi, '$1[REDACTED]');
}

/**
 * The closing date, by THIS route's field name.
 *
 * `responseDeadLine` here. NOT the same as sam-sgs.js, which reads responseDateActual then
 * responseDate and has no responseDeadLine at all. Using one route's spelling on the other
 * silently yields no deadline on every record, which reads as "nothing is open".
 */
function deadlineOf(rec) {
  return (rec && rec.responseDeadLine) || null;
}

/**
 * Validate the response envelope.
 *
 * Loud, for the same reason sam-sgs.js is loud: a renamed envelope read as undefined produces an
 * empty harvest, and an empty harvest is indistinguishable from a week in which nothing was
 * posted — a calm, plausible, completely wrong answer.
 */
function assertEnvelope(payload, context = '') {
  if (!payload || typeof payload !== 'object') {
    throw new OfficialApiError(`no payload${context ? ` for ${context}` : ''}`);
  }
  if (!Array.isArray(payload.opportunitiesData)) {
    throw new OfficialApiError(
      `the response carries no opportunitiesData array${context ? ` for ${context}` : ''} — the `
      + `envelope has been renamed. Keys seen: ${Object.keys(payload).join(', ') || '(none)'}`,
      { keys: Object.keys(payload) });
  }
  const total = Number.isFinite(payload.totalRecords) ? payload.totalRecords : null;
  if (total === null) {
    throw new OfficialApiError('the response carries no totalRecords — pagination cannot '
      + 'terminate correctly without it, and a harvest that stops early looks complete');
  }
  return { results: payload.opportunitiesData, total };
}

/** Map one record onto the same row shape sam-sgs.js produces, so both feed one importer. */
function toRow(rec) {
  return {
    NoticeId: rec.noticeId || null,
    Title: rec.title || '',
    'Sol#': rec.solicitationNumber || '',
    'Department/Ind.Agency': rec.department || rec.fullParentPathName || '',
    'Sub-Tier': rec.subTier || '',
    Office: rec.office || '',
    PostedDate: rec.postedDate || '',
    Type: rec.type || '',
    BaseType: rec.baseType || '',
    ArchiveDate: rec.archiveDate || '',
    SetASideCode: rec.typeOfSetAside || '',
    SetASide: rec.typeOfSetAsideDescription || '',
    ResponseDeadLine: deadlineOf(rec),
    NaicsCode: rec.naicsCode || (Array.isArray(rec.naicsCodes) ? rec.naicsCodes[0] : '') || '',
    ClassificationCode: rec.classificationCode || '',
    PopCity: (rec.placeOfPerformance && rec.placeOfPerformance.city
      && rec.placeOfPerformance.city.name) || '',
    Active: rec.active || '',
    AwardNumber: (rec.award && rec.award.number) || '',
    Link: rec.uiLink || '',
    Description: '',
  };
}

// ── PAGINATION, AND THE TWO WAYS IT ENDS BADLY ──────────────────────────────
//
// This route pages by `offset`, and `totalRecords` is what tells a loop when to stop. Both failure
// modes are silent:
//
//   · stopping early looks like a complete harvest of a smaller market. The grants.gov harvest
//     reported 276 of 1,487 records this way and read as a quiet week for three weeks.
//   · never stopping walks the offset past the end, and an API that answers an out-of-range offset
//     with an empty page rather than an error produces an infinite loop with a healthy status code.
//
// So the loop is bounded three ways at once: by `totalRecords`, by an explicit page ceiling, and by
// a short-page check — a page smaller than the limit is the last page, whatever the total claims.
// The third exists because `totalRecords` is the server's number, and a server that under-reports
// it would otherwise make the loop stop early while agreeing with itself.
const MAX_PAGES = 50;

/**
 * Plan the page requests for one window, without making any.
 *
 * Pure, so the arithmetic is testable with no key and no network — which matters because this is
 * the part that cannot be checked by looking at one response.
 *
 * @returns {{pages: object[], complete: boolean, note: string|null}}
 */
function planPages({ total, limit = 100, maxPages = MAX_PAGES } = {}) {
  if (!Number.isFinite(total) || total < 0) {
    throw new OfficialApiError('planPages needs a numeric totalRecords — pagination cannot '
      + 'terminate correctly without it, and a harvest that stops early looks complete',
    { total });
  }
  if (!Number.isFinite(limit) || limit < 1) {
    throw new OfficialApiError(`limit must be a positive number, got ${limit}`);
  }
  const needed = Math.ceil(total / limit);
  const pages = [];
  for (let i = 0; i < Math.min(needed, maxPages); i += 1) {
    pages.push({ offset: i * limit, limit });
  }
  const complete = needed <= maxPages;
  return {
    pages,
    total,
    pages_needed: needed,
    complete,
    // A truncated harvest says so. This is the line between "the market is this size" and "we
    // stopped reading", and conflating them is how a thin board gets believed.
    note: complete ? null
      : `${needed} pages needed for ${total} records but the ceiling is ${maxPages}; this harvest `
        + 'is TRUNCATED and must not be reported as a complete read of the window',
  };
}

/**
 * Should the loop stop after this page?
 *
 * The short-page rule is the independent check: a page returning fewer records than the limit is
 * the last page regardless of what `totalRecords` said. It catches both a server under-reporting
 * the total and one that pads it.
 */
function isLastPage({ received, limit, offset, total }) {
  if (received < limit) return { stop: true, reason: 'short page — fewer records than the limit' };
  if (Number.isFinite(total) && offset + received >= total) {
    return { stop: true, reason: 'reached totalRecords' };
  }
  if (received === 0) return { stop: true, reason: 'empty page' };
  return { stop: false, reason: null };
}

/**
 * Split a date range into windows this route will accept.
 *
 * `postedFrom`/`postedTo` are mandatory and may not span more than a year, so any longer backfill
 * is several requests by construction. Returned as a plan rather than walked, so a caller can see
 * how many windows a backfill will cost before it starts making them.
 */
function planWindows({ from, to, maxDays = MAX_RANGE_DAYS } = {}) {
  const start = new Date(from);
  const end = new Date(to);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new OfficialApiError('planWindows needs two parseable dates', { from, to });
  }
  if (end < start) throw new OfficialApiError(`from ${from} is after to ${to}`);
  const windows = [];
  let cursor = new Date(start);
  while (cursor < end) {
    const next = new Date(cursor.getTime() + maxDays * 86400000);
    const stop = next > end ? end : next;
    windows.push({ postedFrom: samDate(cursor), postedTo: samDate(stop) });
    if (stop >= end) break;
    cursor = new Date(stop.getTime() + 86400000);   // next day, so windows do not overlap
  }
  return windows;
}

/**
 * Which route to use, and why.
 *
 * Returned as a decision object rather than taken silently, so the harvest can record which
 * interface produced its rows. "Where did this board's data come from" must have an answer that
 * does not depend on reading the code — particularly while one of the two routes is undocumented
 * and could stop working on any given morning.
 */
// ── THIS RETURNS A PREFERENCE, NOT AN OBSERVATION ───────────────────────────
//
// It answers "which interface would we like to use", from one input: whether a key exists. It does
// NOT contact anything, so it cannot and does not tell you which interface produced any records.
//
// That distinction was lost once and it mattered. sam-sgs-job recorded this value as the run's
// `route`, so every sync row and every Refresh Now response said `official` on a day when
// api.sam.gov returned a zero-byte 404 from three independent networks and the job's fetch was an
// unconditional call to the SGS backend. A false provenance label, in a federal compliance pipeline.
//
// A caller that needs to state where data CAME FROM must record what actually fetched it. The name
// of this function is `choose`, and choosing is not doing.
function chooseRoute({ apiKey = null, preferOfficial = true } = {}) {
  if (apiKey && String(apiKey).trim()) {
    return {
      route: preferOfficial ? 'official' : 'sgs',
      reason: preferOfficial
        ? 'an api_key is configured, so the documented API is used'
        : 'an api_key is configured but the caller asked for the SGS route explicitly',
      fallback: preferOfficial ? 'sgs' : null,
      supported: preferOfficial,
    };
  }
  return {
    route: 'sgs',
    reason: 'no SAM_API_KEY is configured, so the only available route is the undocumented '
      + 'SGS backend. It works and it is nobody\'s published interface: it can change or '
      + 'disappear without notice. Obtain a key to move to the supported route.',
    fallback: null,
    supported: false,
  };
}

module.exports = {
  OFFICIAL_SEARCH, DATE_FORMAT, MAX_RANGE_DAYS, PTYPE, CONFIRMED_PTYPES,
  OfficialApiError,
  MAX_PAGES,
  samDate, buildSearch, redact, deadlineOf, assertEnvelope, toRow, chooseRoute,
  planPages, isLastPage, planWindows,
};
