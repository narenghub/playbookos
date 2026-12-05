// ── THE HARVEST MUST READ THE WHOLE RESULT SET, NEWEST FIRST ─────────────────
//
//   node --test src/lib/connectors/grants-gov-pagination.test.js
//
// Verified in production on 2026-12-01: the job sent `startRecordNum: 0` with no sort, so it read
// 276 of 1,487 matching opportunities and had inserted nothing new since 24 November while logging
// success every six hours. A single 50-record page spanned openDates from 2009 to 2026 — the API's
// default order is not chronological, so a new posting entered the window only by coincidence.
//
// Every assertion below was confirmed RED against the previous implementation before being accepted
// green. The ones that matter most are not "pagination works" but the two that stop this failing
// quietly again:
//
//   · the sort is verified from the RESPONSE, not assumed from the request
//   · a run that did not read everything does not earn a watermark
//
// Both exist because the defect's whole character was that every measurement said success.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const G = require('./grants-gov');
const JOB = require('./grants-gov-job');

const CTX = Object.freeze({ companyId: 'co-1', objectiveId: JOB.OBJECTIVE_ID, runId: 'run-1' });
const fakeRun = async () => ({ duplicate: false, runId: 'run-1', rootRunId: 'run-1', context: CTX });

/** A search hit. `d` is a grants.gov display date, MM/DD/YYYY. */
const hit = (id, d = '11/20/2026') => ({
  id: String(id), number: `OPP-${id}`, title: `Opportunity ${id}`,
  openDate: d, closeDate: '12/31/2026', agencyCode: 'HHS', agencyName: 'HHS',
  oppStatus: 'posted', docType: 'synopsis',
});

function fakeSync(over = {}) {
  const calls = { charged: 0, completed: 0, ended: [], upserted: null, watermarks: [] };
  return {
    calls,
    beginSync: async () => ({ syncId: 'sync-1' }),
    chargeCalls: async () => { calls.charged += 1; return { allowed: true, ceiling: null }; },
    lastWatermark: async () => null,
    upsertFundingOpportunities: async (ctx, id, rows) => {
      calls.upserted = rows; return { inserted: rows.length, updated: 0 };
    },
    completeSync: async (ctx, id, { highWaterMark } = {}) => {
      calls.completed += 1; calls.watermarks.push(highWaterMark); return {};
    },
    endSyncUnsuccessfully: async (ctx, id, { status, error }) => {
      calls.ended.push({ status, error }); return {};
    },
    ...over,
  };
}

/** Records every request the job makes, and answers from `pages` keyed by startRecordNum. */
function recordingSearch(answer) {
  const sent = [];
  return {
    sent,
    search: async (body) => { sent.push(body); return answer(body); },
  };
}

const ONE_KEYWORD = ['pharmaceutical'];

// ── THE REQUEST ─────────────────────────────────────────────────────────────

test('an unlisted sort spelling is refused at construction, not discovered as an empty result', () => {
  // Measured live: "openDate:desc" and "openDate" both return ZERO rows with HTTP 200 and
  // errorcode 0. A typo therefore does not fail — it empties the harvest, and the job's own
  // zero-records guard then blames the host for a request we malformed.
  assert.throws(() => G.buildSearchRequest({ keyword: 'x', sortBy: 'openDate:desc' }),
    /sortBy must be one of/);
  assert.throws(() => G.buildSearchRequest({ keyword: 'x', sortBy: 'openDate' }),
    /ZERO records/);

  // The one proven spelling is accepted and actually reaches the body.
  const ok = G.buildSearchRequest({ keyword: 'x', sortBy: 'openDate|desc' });
  assert.strictEqual(ok.sortBy, 'openDate|desc');

  // And no sort at all stays absent rather than becoming a default the caller did not ask for.
  assert.strictEqual('sortBy' in G.buildSearchRequest({ keyword: 'x' }), false);
});

test('every search the harvest sends is sorted newest-first', async () => {
  const r = recordingSearch(() => ({ hits: [hit(1)], hitCount: 1 }));
  await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD,
    deps: { beginObjectiveRun: fakeRun, sync: fakeSync(), search: r.search },
  });
  assert.ok(r.sent.length >= 1);
  // THE LITERAL, not JOB.SORT_NEWEST_FIRST. Against an implementation that exports no such
  // constant, both sides are `undefined` and this assertion passes while proving nothing — which is
  // how it behaved when first written, and the reason it is spelled out here.
  assert.strictEqual(JOB.SORT_NEWEST_FIRST, 'openDate|desc');
  for (const body of r.sent) {
    assert.strictEqual(body.sortBy, 'openDate|desc',
      'an unsorted request reads an arbitrary slice — the defect this change exists to fix');
    assert.strictEqual(body.oppStatuses, 'posted', 'forecast exclusion must survive the change');
  }
});

// ── PAGINATION ──────────────────────────────────────────────────────────────

test('pagination continues until every reported match has been read', async () => {
  // 120 matches at 50 a page: the old implementation read 50 and stopped.
  const all = Array.from({ length: 120 }, (_, i) => hit(i + 1));
  const r = recordingSearch((b) => ({
    hits: all.slice(b.startRecordNum, b.startRecordNum + b.rows), hitCount: all.length,
  }));
  const s = fakeSync();
  const res = await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD,
    deps: { beginObjectiveRun: fakeRun, sync: s, search: r.search },
  });

  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(r.sent.map((b) => b.startRecordNum), [0, 50, 100],
    'the job must walk the offsets, not re-read page 0');
  assert.strictEqual(res.stats.seen, 120, 'every match must be read');
  assert.strictEqual(res.stats.available, 120);
  assert.strictEqual(res.stats.pages, 3);
  assert.strictEqual(s.calls.charged, 3, 'each page is charged before its call');
});

test('a page beyond the end stops the walk rather than looping', async () => {
  const all = [hit(1), hit(2)];
  const r = recordingSearch((b) => ({
    // hitCount deliberately overstates, which is what a set shrinking mid-walk looks like.
    hits: all.slice(b.startRecordNum, b.startRecordNum + b.rows), hitCount: 500,
  }));
  const res = await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD, rows: 2,
    deps: { beginObjectiveRun: fakeRun, sync: fakeSync(), search: r.search },
  });
  assert.strictEqual(res.ok, true);
  assert.ok(r.sent.length <= JOB.MAX_PAGES_STEADY + 1, 'an empty page must end the walk');
  assert.strictEqual(res.stats.seen, 2);
});

test('the page cap bounds the walk and the shortfall is reported, not hidden', async () => {
  const r = recordingSearch((b) => ({
    hits: Array.from({ length: b.rows }, (_, i) => hit(b.startRecordNum + i + 1)), hitCount: 10000,
  }));
  const s = fakeSync();
  const res = await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD,
    deps: { beginObjectiveRun: fakeRun, sync: s, search: r.search },
  });

  assert.strictEqual(res.ok, true, 'a capped run still keeps the rows it read');
  assert.strictEqual(res.stats.pages, JOB.MAX_PAGES_STEADY);
  assert.strictEqual(res.stats.truncated.length, 1, 'the shortfall must be stated');
  assert.match(res.stats.truncated[0], /saw \d+ of 10000/);

  // AND IT MUST NOT CLAIM THE GROUND. This is the assertion that stops one capped run from
  // permanently hiding everything below it from every later run.
  assert.strictEqual(res.complete, false);
  assert.deepStrictEqual(s.calls.watermarks, [null],
    'a run that did not read everything must not advance the watermark');
});

test('a catch-up run reads deeper than a steady-state one, through the same code path', async () => {
  const mk = () => recordingSearch((b) => ({
    hits: Array.from({ length: b.rows }, (_, i) => hit(b.startRecordNum + i + 1)), hitCount: 10000,
  }));
  const steady = mk();
  await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD,
    deps: { beginObjectiveRun: fakeRun, sync: fakeSync(), search: steady.search },
  });
  const caught = mk();
  const res = await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD, catchUp: true,
    deps: { beginObjectiveRun: fakeRun, sync: fakeSync(), search: caught.search },
  });

  assert.ok(caught.sent.length > steady.sent.length,
    'catch-up must reach past the steady-state depth');
  assert.strictEqual(res.stats.catchUp, true, 'the run must record that it was a catch-up');
  assert.strictEqual(caught.sent.length, JOB.MAX_PAGES_CATCH_UP);
});

test('a steady-state run stops once a page predates the watermark lookback', async () => {
  // Newest-first, so page 1 is already older than the cutoff: there is nothing new below it.
  const r = recordingSearch((b) => ({
    hits: b.startRecordNum === 0
      ? [hit(1, '11/28/2026'), hit(2, '11/27/2026')]
      : [hit(3, '01/05/2026'), hit(4, '01/04/2026')],
    hitCount: 10000,
  }));
  const res = await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD, rows: 2,
    deps: {
      beginObjectiveRun: fakeRun,
      sync: fakeSync({ lastWatermark: async () => '2026-11-25' }),
      search: r.search,
    },
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(r.sent.length, 2, 'it must stop below the cutoff instead of walking to the cap');

  // A catch-up ignores the watermark entirely — that is the whole difference between them.
  const c = recordingSearch((b) => ({
    hits: [hit(b.startRecordNum + 1, '01/04/2026')], hitCount: 10000,
  }));
  await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD, rows: 1, catchUp: true,
    deps: {
      beginObjectiveRun: fakeRun,
      sync: fakeSync({ lastWatermark: async () => '2026-11-25' }),
      search: c.search,
    },
  });
  assert.strictEqual(c.sent.length, JOB.MAX_PAGES_CATCH_UP);
});

test('sinceDate subtracts the lookback, and an unreadable watermark is not a cutoff', () => {
  // A YYYY-MM-DD STRING, matching what G.parseGrantsDate returns. Comparing a Date against that
  // string is how the cutoff came to be dead code in the first draft of this file.
  assert.strictEqual(JOB.sinceDate('2026-11-25', 7), '2026-11-18');
  assert.strictEqual(typeof JOB.sinceDate('2026-11-25', 7), 'string');
  assert.strictEqual(JOB.sinceDate(null, 7), null, 'never synced must read to the cap, not refuse');
  assert.strictEqual(JOB.sinceDate('not-a-date', 7), null,
    'an unreadable watermark must not silently become a cutoff at the epoch');
});

// ── DUPLICATES ──────────────────────────────────────────────────────────────

test('the same opportunity reached twice is upserted once', async () => {
  // Page 1 repeats one of page 0 — what a set shifting mid-walk produces — and the second keyword
  // matches the same grant again, which is ordinary.
  const r = recordingSearch((b) => {
    if (b.keyword === 'two') return { hits: [hit(1)], hitCount: 1 };
    return b.startRecordNum === 0
      ? { hits: [hit(1), hit(2)], hitCount: 3 }
      : { hits: [hit(2), hit(3)], hitCount: 3 };
  });
  const s = fakeSync();
  const res = await JOB.runGrantsHarvest({
    keywords: ['one', 'two'], rows: 2,
    deps: { beginObjectiveRun: fakeRun, sync: s, search: r.search },
  });

  const ids = s.calls.upserted.map((row) => String(row.opportunityId ?? row.opportunity_id ?? row.id));
  assert.strictEqual(new Set(ids).size, ids.length, 'no id may reach upsert twice');
  assert.strictEqual(ids.length, 3, 'three distinct opportunities across both keywords');
  assert.ok(res.stats.duplicatesWithinRun >= 2, 'the repeats must be counted, not silently dropped');
});

// ── AMENDMENTS ──────────────────────────────────────────────────────────────

test('search-hit ingestion records no amendment history, and that is pinned as a known gap', () => {
  // Not an aspiration — a measurement. The version trail is fed from `normalized.versions`, which
  // only normalizeDetail produces, and the harvest never calls it because the search response
  // carries no revision history. So a grant amended after posting is updated IN PLACE with no
  // record of what changed.
  //
  // Pinned so the gap is a recorded fact rather than an assumption. If someone later wires the
  // detail fetch, this assertion fails and forces the claim to be re-stated deliberately — which is
  // the opposite of discovering months later that "amendments are handled" was never true.
  const n = G.normalizeSearchHit(hit(1), { companyId: 'co-1' });
  assert.strictEqual(n.versions, undefined,
    'if this now has versions, amendment handling changed — update the claim, do not delete the test');
  assert.strictEqual(n.currentRevision, undefined);
  assert.ok('rawJson' in n, 'the raw response IS retained, so a later backfill has something to read');
});

// ── THE RESPONSE IS NOT TAKEN ON TRUST ──────────────────────────────────────

test('a page that is not newest-first fails the harvest', async () => {
  // The API accepting sortBy and ignoring it returns us to the original defect with every
  // measurement still reporting success. So the ORDER IS CHECKED, not the parameter.
  const r = recordingSearch(() => ({
    hits: [hit(1, '01/01/2020'), hit(2, '11/30/2026')], hitCount: 2,
  }));
  const s = fakeSync();
  const res = await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD,
    deps: { beginObjectiveRun: fakeRun, sync: s, search: r.search },
  });

  assert.strictEqual(res.ok, false);
  assert.match(res.error, /ignored sortBy/);
  assert.strictEqual(s.calls.completed, 0, 'a harvest reading an unsorted page must not complete');
  assert.strictEqual(s.calls.ended.at(-1).status, 'failed');
});

test('zero rows against a non-zero hitCount is a failure, not an empty market', async () => {
  const r = recordingSearch(() => ({ hits: [], hitCount: 519 }));
  const s = fakeSync();
  const res = await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD,
    deps: { beginObjectiveRun: fakeRun, sync: s, search: r.search },
  });
  assert.strictEqual(res.ok, false);
  assert.match(res.error, /reported 519 matches .* and returned none/);
  assert.strictEqual(s.calls.completed, 0);
});

test('a genuinely empty keyword is fine as long as another found something', async () => {
  // LEGITIMATE EMPTINESS. 0 of 0 is the host answering honestly, and must not be read as the
  // breakage above — otherwise a narrow keyword fails every harvest for ever.
  const r = recordingSearch((b) => (b.keyword === 'empty'
    ? { hits: [], hitCount: 0 }
    : { hits: [hit(1)], hitCount: 1 }));
  const res = await JOB.runGrantsHarvest({
    keywords: ['empty', 'full'],
    deps: { beginObjectiveRun: fakeRun, sync: fakeSync(), search: r.search },
  });
  assert.strictEqual(res.ok, true, '0 of 0 is an answer, not a fault');
  assert.strictEqual(res.stats.seen, 1);
});

// ── PARTIAL FAILURE ─────────────────────────────────────────────────────────

test('a failure part way through pagination keeps earlier pages and forfeits the watermark', async () => {
  const r = recordingSearch((b) => {
    if (b.startRecordNum === 0) return { hits: [hit(1), hit(2)], hitCount: 100 };
    throw new Error('HTTP 503');
  });
  const s = fakeSync();
  const res = await JOB.runGrantsHarvest({
    keywords: ONE_KEYWORD, rows: 2,
    deps: { beginObjectiveRun: fakeRun, sync: s, search: r.search },
  });

  assert.strictEqual(res.ok, true, 'the rows already read are still worth keeping');
  assert.strictEqual(res.stats.seen, 2);
  assert.deepStrictEqual(res.stats.partial, ONE_KEYWORD);
  assert.match(res.stats.errors[0], /HTTP 503/);
  assert.strictEqual(res.complete, false);
  assert.deepStrictEqual(s.calls.watermarks, [null],
    'a partially-read keyword must not let the next run skip the depth it never reached');
});

test('one keyword failing outright still does not abort the others', async () => {
  const r = recordingSearch((b) => {
    if (b.keyword === 'bad') throw new Error('boom');
    return { hits: [hit(9)], hitCount: 1 };
  });
  const res = await JOB.runGrantsHarvest({
    keywords: ['bad', 'good'],
    deps: { beginObjectiveRun: fakeRun, sync: fakeSync(), search: r.search },
  });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.stats.seen, 1, 'the healthy keyword still contributes');
});
