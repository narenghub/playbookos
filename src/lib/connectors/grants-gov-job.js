// ── THE GRANTS.GOV HARVEST JOB ───────────────────────────────────────────────
//
// One implementation, used by BOTH the cron in server.js and scripts/harvest-grants-gov.js, for
// the reason sam-sgs-job.js gives: a scheduled job that drifts from the command an operator runs
// by hand is a job nobody can reproduce when it misbehaves at 3am.
//
// The adapter (grants-gov.js) and the persistence layer (sync-run.js) already existed and were
// already correct. Nothing called either of them, so `funding_opportunities` held zero rows while
// the connector displayed as ACTIVE. This file is the missing join.
//
// ── ONLY LIVE, OPEN OPPORTUNITIES ────────────────────────────────────────────
//
// Owner instruction, 2026-11-09: "make sure live real contract should be we extract". So the
// search asks for oppStatuses 'posted' and nothing else.
//
// That one word does real work. The API's own default is "forecasted|posted", and a FORECAST IS
// NOT AN OPPORTUNITY — it is an agency saying it intends to publish something later, usually with
// an empty closeDate. In the first probe of this API, five of ten hits were forecasts. Harvesting
// the default would have filled the board with announcements nobody can apply to, each displaying
// a blank deadline that reads like "no deadline" rather than "not real yet".
//
// The adapter derives biddability in the schema as a generated column rather than trusting a
// field, so even a forecast that slipped through could not present itself as submittable. This is
// the belt to that braces.
//
// ── WHY A RUN, AND WHY AN OBJECTIVE ──────────────────────────────────────────
//
// Ingestion writes through sync-run.js, which requires a frozen company context, which comes only
// from an objective. The kernel enforces that with a composite MATCH FULL foreign key: agent work
// cannot be attributed to a company without also naming the stated objective it serves.
//
// So this harvest runs against obj-abiozen-federal-contracts. Attaching it to the pre-existing
// supplier-RFQ objective would have worked and been wrong — every federal record in the system
// filed under an objective it has nothing to do with, invisible until somebody audited it.
//
// ── THE INTENT KEY IS PER FIRING, NOT PER DAY ────────────────────────────────
//
// beginObjectiveRun defaults to a DAY-slot intent key, which makes a second run of the same
// workflow against the same objective on the same day a declined duplicate. Correct for a daily
// review; fatal for a job that runs several times a day — every firing after the first would be
// silently declined and the board would look stale for no visible reason. cronIntentKey carries a
// minute slot, so each firing is its own intent while a double-fire of the same minute is still
// refused.
'use strict';

const G = require('./grants-gov');
const sync = require('./sync-run');
const { beginObjectiveRun } = require('../office/run');
const { cronIntentKey } = require('../runs');

const OBJECTIVE_ID = 'obj-abiozen-federal-contracts';
const SOURCE_KEY = 'grants_gov';

// Keywords, one search each. Chosen to cover the four business lines rather than to maximise
// volume: a keyword that returns thousands of records returns thousands of irrelevant ones, and
// relevance is decided downstream by opportunity-relevance.js, not by how wide the net was.
const DEFAULT_KEYWORDS = Object.freeze([
  'pharmaceutical',
  'analytical laboratory',
  'drug discovery',
  'custom synthesis',
  'clinical laboratory testing',
  'active pharmaceutical ingredient',
]);

const ROWS_PER_SEARCH = 50;

/** Verified against the live host 2026-12-01. See SORTABLE in grants-gov.js for the other spellings
 *  and what they silently do. */
const SORT_NEWEST_FIRST = 'openDate|desc';

// Steady state walks only as deep as it needs to reach records it already has; a catch-up run walks
// as deep as the cap allows. 519 was the largest hitCount measured, so 12 pages of 50 covers every
// keyword outright — the cap is a runaway guard, not a budget.
const MAX_PAGES_STEADY = 4;
const MAX_PAGES_CATCH_UP = 12;

// How far before the last watermark a steady-state run keeps reading. A grant edited after it was
// posted, or posted while the previous run was mid-flight, lands behind the watermark; without an
// overlap it would be stepped over exactly once and then never revisited.
const LOOKBACK_DAYS = 7;

/**
 * The date a steady-state run stops reading below, as YYYY-MM-DD, or null to read to the page cap.
 *
 * A STRING, not a Date, because that is what G.parseGrantsDate returns and ISO dates compare
 * chronologically under ordinary string comparison. Mixing the two is not a style question: the
 * first version of this file compared `parseGrantsDate(...) instanceof Date`, which is never true,
 * so the cutoff and the sort check were both dead code that could not fire. Every existing test
 * passed over it.
 */
function sinceDate(watermark, lookbackDays) {
  if (!watermark) return null;                 // never synced: take everything the cap allows
  const s = String(watermark).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;  // unreadable watermark is not a cutoff
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() - lookbackDays);
  return d.toISOString().slice(0, 10);
}

/**
 * Harvest live grants.gov funding opportunities into funding_opportunities.
 *
 * @param {object} opts  { log, dryRun, keywords, rows, now }
 * @returns {{ok: boolean, stats: object, error?: string}}
 */
async function runGrantsHarvest({
  log = () => {},
  dryRun = false,
  keywords = DEFAULT_KEYWORDS,
  rows = ROWS_PER_SEARCH,
  now = new Date(),
  // A catch-up run reads past the watermark to the page cap, to recover a period the broken window
  // never reached. It is otherwise the SAME code path — same dedup, same upsert, same guards — so a
  // backfill cannot double-write what a steady-state run already has.
  catchUp = false,
  maxPagesPerKeyword = catchUp ? MAX_PAGES_CATCH_UP : MAX_PAGES_STEADY,
  lookbackDays = LOOKBACK_DAYS,
  deps = {},
} = {}) {
  // Collaborators are injectable so the decisions this file makes — posted-only, forecast
  // exclusion, zero-records-is-a-failure, stop-on-ceiling — can be tested without a database or a
  // network. The defaults are the real ones; a test supplies fakes, nothing else does.
  const search = deps.search || ((body) => G.fetchSearch(body));
  const startRun = deps.beginObjectiveRun || beginObjectiveRun;
  const S = deps.sync || sync;

  const stats = {
    keywords: keywords.length,
    searched: 0,
    seen: 0,
    // What the host says exists, against what we actually read. `seen < available` is the condition
    // that hid this defect for three weeks: the job reported the records it fetched and never the
    // ones it had not.
    available: 0,
    pages: 0,
    normalized: 0,
    skipped: 0,
    inserted: 0,
    updated: 0,
    forecastsExcluded: 0,
    duplicatesWithinRun: 0,
    sortVerified: 0,
    catchUp: !!catchUp,
    truncated: [],   // keywords whose matches were not fully read
    partial: [],     // keywords that failed part way through pagination
    errors: [],
  };

  // ── 1. A RUN, DERIVED FROM THE OBJECTIVE ─────────────────────────────────
  const begun = await startRun({
    objectiveId: OBJECTIVE_ID,
    trigger: 'cron',
    triggerDetail: 'grants-gov-harvest',
    workflow: 'federal-funding-harvest',
    agent: 'grants-gov-connector',
    product: 'abiozen',
    intentKey: cronIntentKey('grants-gov-harvest', now),
  }, deps);

  if (begun.duplicate) {
    // Another firing of the same minute already owns this intent. Declined, not failed.
    log('  declined: another run already owns this intent');
    return { ok: true, stats, declined: true };
  }

  const ctx = begun.context;
  log(`  run ${String(begun.runId).slice(0, 8)}… · objective ${OBJECTIVE_ID}`);

  // ── 2. OPEN THE SYNC ─────────────────────────────────────────────────────
  // beginSync refuses a connector that is not activated, and refuses manual_assisted sources
  // outright. Those refusals are the point and are not caught here — a refusal must reach the
  // caller, not be logged and shrugged off.
  const { syncId } = await S.beginSync(ctx, { sourceKey: SOURCE_KEY, runId: begun.runId }, deps);

  // How deep a steady-state run has to read. A catch-up run deliberately ignores it.
  const watermark = catchUp ? null : await S.lastWatermark(ctx, SOURCE_KEY, deps);
  log(`  watermark ${watermark || '(none)'}${catchUp ? ' — CATCH-UP, reading past it' : ''}`);

  try {
    const collected = [];
    // In-run dedup. Pagination can return the same opportunity twice when the underlying set
    // shifts between pages, and the same grant legitimately matches several keywords. Both would
    // reach upsert as separate rows of the same natural key — harmless to the database, which
    // conflict-updates, but it would make `seen` and `inserted` disagree for no visible reason.
    const seenIds = new Set();
    const cutoff = sinceDate(watermark, lookbackDays);

    for (const keyword of keywords) {
      let page = 0;
      let hitCount = null;
      let got = 0;
      let stoppedAtPageCap = false;

      for (;;) {
        // Charge BEFORE the call, never after. Counting afterwards discovers the overrun by
        // receiving a 429 mid-page, which is exactly the half-finished state the watermark rule
        // exists to protect against.
        const charge = await S.chargeCalls(ctx, syncId, 1, deps);
        if (!charge.allowed) {
          log(`  ceiling reached during "${keyword}" page ${page} — stopping, not retrying`);
          await S.endSyncUnsuccessfully(ctx, syncId,
            { status: 'ceiling_reached', error: `daily call ceiling ${charge.ceiling} reached` }, deps);
          return { ok: false, stats, error: 'daily call ceiling reached' };
        }

        let res;
        try {
          res = await search(G.buildSearchRequest({
            keyword,
            rows,
            startRecordNum: page * rows,
            // LIVE ONLY. See the header: the API default would include forecasts.
            oppStatuses: 'posted',
            // NEWEST FIRST. Without this the API's order is not chronological — a single 50-record
            // page spanned openDates from 2009 to 2026 — so new postings entered the window only by
            // coincidence and the harvest inserted nothing for a week while reporting success.
            sortBy: SORT_NEWEST_FIRST,
          }));
        } catch (e) {
          // A failure PART WAY THROUGH a keyword is not the same as a keyword that returned
          // nothing. Keep the pages already collected, record the gap, and do not let the run
          // claim completeness for this keyword.
          stats.errors.push(`${keyword} page ${page}: ${e.message}`);
          stats.partial.push(keyword);
          log(`  "${keyword}" page ${page} FAILED — ${e.message}`);
          break;
        }

        if (page === 0) {
          stats.searched += 1;
          hitCount = res.hitCount;
          if (hitCount != null) stats.available += hitCount;

          // DID THE SORT ACTUALLY TAKE EFFECT? Asked of the response, not assumed from the request.
          // An unlisted sort spelling returns zero rows with HTTP 200 (buildSearchRequest refuses
          // those), but an API that silently ignored a listed one would hand back its arbitrary
          // order and the harvest would be back to the defect this change exists to fix — looking
          // healthy the whole time.
          const order = res.hits.map((h) => G.parseGrantsDate(h.openDate)).filter(Boolean);
          const nonIncreasing = order.every((v, i) => i === 0 || order[i - 1] >= v);
          if (order.length > 1 && !nonIncreasing) {
            await S.endSyncUnsuccessfully(ctx, syncId,
              { status: 'failed', error: `sortBy was ignored for "${keyword}"` }, deps);
            return {
              ok: false,
              stats,
              error: `grants.gov ignored sortBy=${SORT_NEWEST_FIRST} for "${keyword}" — the page is `
                   + 'not newest-first, so paginating it would miss new postings exactly as before. '
                   + 'Verify the parameter by hand before trusting the board.',
            };
          }
          if (order.length > 1) stats.sortVerified += 1;

          // Zero rows against a non-zero hitCount is the signature of a request the host accepted
          // and did not honour. It must not read as an empty market.
          if (res.hits.length === 0 && hitCount) {
            await S.endSyncUnsuccessfully(ctx, syncId,
              { status: 'failed', error: `"${keyword}" returned 0 of ${hitCount}` }, deps);
            return {
              ok: false,
              stats,
              error: `grants.gov reported ${hitCount} matches for "${keyword}" and returned none — `
                   + 'the request shape has changed.',
            };
          }
        }

        stats.pages += 1;
        stats.seen += res.hits.length;
        got += res.hits.length;

        let oldestOnPage = null;
        for (const hit of res.hits) {
          const opened = G.parseGrantsDate(hit.openDate);   // YYYY-MM-DD string, or null
          if (opened && (oldestOnPage === null || opened < oldestOnPage)) oldestOnPage = opened;

          // Belt to the schema's braces. A forecast reaching this point would mean the API ignored
          // oppStatuses, which is worth knowing about rather than silently storing.
          if (String(hit.docType || '').toLowerCase() === 'forecast'
              || String(hit.oppStatus || '').toLowerCase() === 'forecasted') {
            stats.forecastsExcluded += 1;
            continue;
          }
          const key = String(hit.id ?? hit.number ?? '');
          if (key && seenIds.has(key)) { stats.duplicatesWithinRun += 1; continue; }
          if (key) seenIds.add(key);
          collected.push(G.normalizeSearchHit(hit, { companyId: ctx.companyId }));
        }

        // ── WHEN TO STOP ────────────────────────────────────────────────────
        if (res.hits.length === 0) break;                       // the set is exhausted
        if (hitCount != null && got >= hitCount) break;         // every match covered
        if (page + 1 >= maxPagesPerKeyword) { stoppedAtPageCap = true; break; }
        // Steady state only: the page is sorted newest-first, so once a page's oldest record
        // predates the cutoff, every later page does too and there is nothing new below it. A
        // catch-up run passes no cutoff and keeps going to the page cap.
        if (cutoff && oldestOnPage && oldestOnPage < cutoff) break;
        page += 1;
      }

      // Completeness is REPORTED, never assumed. A keyword stopped by the page cap has unseen
      // matches, and that is a fact about this run that belongs in its record.
      if (stoppedAtPageCap && hitCount != null && got < hitCount) {
        stats.truncated.push(`${keyword}: saw ${got} of ${hitCount}`);
      }
      log(`  "${keyword}": ${got} of ${hitCount == null ? '?' : hitCount}`
        + ` over ${page + 1} page(s)${stoppedAtPageCap ? ' — PAGE CAP' : ''}`);
    }

    // ZERO RECORDS SEEN IS A FAILURE, NOT AN EMPTY DAY.
    //
    // Measured 2026-11-09: "pharmaceutical" alone returns 24 posted opportunities and "analytical
    // laboratory" returns 292. These keywords have standing federal activity. Zero across all of
    // them means the request shape changed or the host stopped answering — and an empty harvest
    // reported as success is indistinguishable from "nothing was posted today", which is the
    // calm, plausible, completely wrong answer.
    if (stats.searched > 0 && stats.seen === 0) {
      await S.endSyncUnsuccessfully(ctx, syncId,
        { status: 'failed', error: 'every search returned zero records' }, deps);
      return {
        ok: false,
        stats,
        error: 'grants.gov returned zero records across every keyword — the request shape or the '
             + 'host has changed. Verify by hand before trusting the board.',
      };
    }
    if (stats.searched === 0) {
      await S.endSyncUnsuccessfully(ctx, syncId,
        { status: 'failed', error: 'no search completed' }, deps);
      return { ok: false, stats, error: 'no grants.gov search completed — see errors' };
    }

    const usable = collected.filter((n) => n && !n.skip);
    stats.normalized = usable.length;
    stats.skipped = collected.length - usable.length;

    if (dryRun) {
      await S.endSyncUnsuccessfully(ctx, syncId,
        { status: 'failed', error: 'dry run — no rows written' }, deps);
      return { ok: true, stats, dryRun: true };
    }

    const up = await S.upsertFundingOpportunities(ctx, syncId, collected, deps);
    stats.inserted = up.inserted;
    stats.updated = up.updated;

    // ── AMENDMENTS: A KNOWN GAP, REPORTED RATHER THAN IMPLIED ───────────────
    //
    // Measured 2026-12-01: this is always 0, and will be until something changes. The version
    // trail is fed from `normalized.versions`, which only `normalizeDetail` produces — and the
    // harvest never calls it, because the search response carries no revision history at all.
    // `normalizeSearchHit` returns no `versions` and no `currentRevision`.
    //
    // So a grant amended after posting has its row updated IN PLACE with no record of what changed:
    // funding_opportunity_versions stays empty and current_revision stays null. The table, the
    // upsert support and the normalizer all exist; nothing joins them — the same shape as this
    // connector's original defect, where the adapter and the persistence layer were both correct
    // and nothing called either.
    //
    // Closing it means one detail fetch per opportunity (623 on the measured catch-up), which is a
    // scope decision rather than a bug fix. Surfaced here so the zero is a visible fact instead of
    // an absence nobody reads, because "amendments are handled" is exactly the kind of claim this
    // codebase keeps discovering was never true.
    stats.versions = up.versions || 0;

    // The watermark moves only here, only on success.
    //
    // A RUN THAT DID NOT READ EVERYTHING DOES NOT EARN A WATERMARK. If a keyword failed part way
    // through its pages, or the page cap cut it short, the next steady-state run must not treat
    // this depth as already covered — that is how a one-off API wobble becomes a permanent hole.
    // The run still succeeds and still keeps its rows; it simply does not claim ground it did not
    // take.
    const complete = stats.partial.length === 0 && stats.truncated.length === 0;
    await S.completeSync(ctx, syncId,
      { highWaterMark: complete ? now.toISOString().slice(0, 10) : null }, deps);
    if (!complete) {
      log('  watermark NOT advanced — this run did not read every match '
        + `(${stats.truncated.length} truncated, ${stats.partial.length} partial)`);
    }

    log(`  ingested: ${up.inserted} new · ${up.updated} updated · ${stats.skipped} skipped`
      + ` · ${stats.duplicatesWithinRun} dup-in-run`);
    log(`  coverage: read ${stats.seen} of ${stats.available} available over ${stats.pages} page(s)`
      + ` · sort verified on ${stats.sortVerified}/${stats.searched} keyword(s)`
      + (stats.truncated.length ? ` · TRUNCATED: ${stats.truncated.join('; ')}` : '')
      + (stats.partial.length ? ` · PARTIAL: ${stats.partial.join(', ')}` : ''));
    return { ok: true, stats, complete };
  } catch (e) {
    // A thrown error must close the run, or the sync sits 'running' forever and the next firing
    // reads a watermark that was never earned.
    try {
      await S.endSyncUnsuccessfully(ctx, syncId, { status: 'failed', error: e.message }, deps);
    } catch { /* the original error is the one that matters */ }
    return { ok: false, stats, error: e.message };
  }
}

module.exports = {
  runGrantsHarvest,
  OBJECTIVE_ID,
  SOURCE_KEY,
  DEFAULT_KEYWORDS,
  ROWS_PER_SEARCH,
  SORT_NEWEST_FIRST,
  MAX_PAGES_STEADY,
  MAX_PAGES_CATCH_UP,
  LOOKBACK_DAYS,
  sinceDate,
};
