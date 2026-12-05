// node --test src/lib/connectors/sam-sgs-accounting.test.js
//
// ── THE LEDGER MUST EQUAL REALITY ───────────────────────────────────────────
//
// Owner directive 2026-12-02 item 6: "Do not count a logical harvest as one HTTP request if it
// makes multiple requests."
//
// It made one request per NAICS/PSC filter per page, plus one per description, and charged a
// literal 1 against a 900/day ceiling. The ledger read calls=1/900 after spending dozens. That is
// not an off-by-something: a quota reporting 0.1% of a ceiling it has spent 7% of is a control
// that will authorise the request which gets the API key throttled, and it will show green while
// doing it.
//
// The defect class is the one running through this whole project: A MEASUREMENT STANDING IN FOR
// THE PROPERTY. "One logical harvest" stood in for "the number of times we called SAM.gov".
//
// So these tests do not check that the counter increments. They check it against a count taken
// INDEPENDENTLY, at the fetch boundary, by the test itself. A counter asserted against its own
// arithmetic would have passed on the old code too.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const S = require('./sam-sgs');

const PAGE = 2;   // small, so pagination is exercised rather than assumed
const TOTAL = 5;  // → pages 0,1,2 then (3*2)>=5 ends the loop: 3 requests per filter

/**
 * A fake SAM.gov that counts every call made to it.
 *
 * This count is the ground truth. The production counter is only correct if it agrees with a
 * number produced by something other than itself.
 */
function fakeSam({ failDetails = false } = {}) {
  const state = { calls: 0, searchCalls: 0, detailCalls: 0 };
  const fetchImpl = async (url) => {
    state.calls += 1;
    if (url.includes('/opportunities/')) {
      state.detailCalls += 1;
      if (failDetails) throw new Error('simulated 500');
      return { ok: true, status: 200, json: async () => ({ description: [{ body: 'real text' }] }) };
    }
    state.searchCalls += 1;
    const page = Number(/page=(\d+)/.exec(url)[1]);
    const code = /(?:naics|psc)=(\d+)/.exec(url)[1];
    const results = [];
    for (let i = 0; i < PAGE && page * PAGE + i < TOTAL; i += 1) {
      results.push({
        _id: `n-${code}-${page}-${i}`,
        title: 'Analytical services',
        type: { value: 'Solicitation' },
        responseDate: '2027-01-01T17:00:00Z',
        naicsCode: '541380',
      });
    }
    return { ok: true, status: 200, json: async () => ({ _embedded: { results }, page: { totalElements: TOTAL } }) };
  };
  return { state, fetchImpl };
}

// allowUnmetered because every request here goes to `fetchImpl`, a function defined in this file.
// Nothing reaches SAM.gov, so there is no allowance to take. It is spelled out at the call site
// rather than defaulted, so a test that needs to prove metering cannot get it by forgetting —
// those pass a real `reserve` instead, at the end of this file.
const harvestOpts = (fetchImpl, over = {}) => ({
  naics: ['541380', '325412'], psc: ['6505'], allowUnmetered: true,
  pageSize: PAGE, maxPagesPerNaics: 10, fetchImpl, pauseMs: 0, log: () => {}, ...over,
});

test('THE SEARCH HALF REPORTS THE REQUESTS IT ACTUALLY MADE, NOT ONE', async () => {
  const { state, fetchImpl } = fakeSam();
  const { stats } = await S.harvest(harvestOpts(fetchImpl));
  assert.strictEqual(state.searchCalls, 9, 'fixture sanity: 3 filters x 3 pages');
  assert.strictEqual(stats.httpRequests, state.searchCalls,
    `counter said ${stats.httpRequests}; the fetch boundary saw ${state.searchCalls}`);
  assert.notStrictEqual(stats.httpRequests, 1, 'the old code charged 1 for exactly this run');
});

test('a failed request is spent even though it never became a page', async () => {
  // pagesFetched increments after a response parses, so a timeout is not a page — but it IS a
  // request, and the far end counted it against us. The old code had no number for the second
  // thing at all, which is why a run that burned quota and aborted charged nothing.
  const { state, fetchImpl } = fakeSam();
  let n = 0;
  const flaky = async (url) => { n += 1; if (n === 2) throw new Error('simulated timeout'); return fetchImpl(url); };
  await assert.rejects(() => S.harvest(harvestOpts(flaky)), /simulated timeout/);
  assert.strictEqual(state.calls, 1, 'one request answered, one threw before reaching the fake');
  assert.strictEqual(n, 2, 'two requests were spent');
});

test('the description half reports its own requests, not the search half\'s', async () => {
  const { state, fetchImpl } = fakeSam();
  const meter = { requests: 0 };
  const { rows } = await S.harvest(harvestOpts(fetchImpl, { meter }));
  const afterSearch = state.calls;
  const d = await S.fetchDescriptions(rows, { allowUnmetered: true, fetchImpl, pauseMs: 0, meter });
  assert.ok(d.fetched > 0, 'fixture sanity: descriptions were actually fetched');
  assert.strictEqual(d.httpRequests, state.detailCalls, 'must match the boundary');
  assert.strictEqual(d.httpRequests, state.calls - afterSearch, 'must exclude the search half');
});

test('A SHARED METER TOTALS BOTH HALVES — this is what the quota charge rests on', async () => {
  const { state, fetchImpl } = fakeSam();
  const meter = { requests: 0 };
  const { rows } = await S.harvest(harvestOpts(fetchImpl, { meter }));
  await S.fetchDescriptions(rows, { allowUnmetered: true, fetchImpl, pauseMs: 0, meter });
  assert.strictEqual(meter.requests, state.calls,
    `the shared meter said ${meter.requests}; the boundary saw ${state.calls}`);
  assert.ok(meter.requests > 10, `fixture sanity: ${meter.requests} requests, not one`);
});

test('A FAILED DESCRIPTION REQUEST IS STILL A REQUEST', async () => {
  // Counting successes would under-report exactly during an incident, when every retry burns
  // quota and the ledger is the only thing anyone is looking at.
  const { state, fetchImpl } = fakeSam({ failDetails: true });
  const meter = { requests: 0 };
  const { rows } = await S.harvest(harvestOpts(fetchImpl, { meter }));
  const d = await S.fetchDescriptions(rows, { allowUnmetered: true, fetchImpl, pauseMs: 0, meter });
  assert.strictEqual(d.fetched, 0, 'fixture sanity: nothing succeeded');
  assert.ok(d.failed > 0, 'fixture sanity: it failed');
  assert.strictEqual(d.httpRequests, d.failed, 'every failure was a request and must be counted');
  assert.strictEqual(meter.requests, state.calls);
});

test('harvest works without a meter, and still reports its own count', async () => {
  // The meter is optional so existing callers keep working. An optional counter that silently
  // reported zero when omitted would be worse than none.
  const { state, fetchImpl } = fakeSam();
  const { stats } = await S.harvest(harvestOpts(fetchImpl));
  assert.strictEqual(stats.httpRequests, state.searchCalls);
  assert.ok(stats.httpRequests > 1);
});

test('the count is the requests made, not the records found', async () => {
  // The two move independently: a filter matching nothing still costs a request. Charging by
  // records would make an empty harvest free and a wasted one invisible.
  const state = { calls: 0 };
  const fetchImpl = async () => {
    state.calls += 1;
    return { ok: true, status: 200, json: async () => ({ _embedded: { results: [] }, page: { totalElements: 0 } }) };
  };
  const { rows, stats } = await S.harvest(harvestOpts(fetchImpl));
  assert.strictEqual(rows.length, 0, 'nothing found');
  assert.strictEqual(stats.httpRequests, 3, 'and three requests were still spent');
  assert.strictEqual(stats.httpRequests, state.calls);
});

// ── PREVENTIVE ACCOUNTING: RESERVE BEFORE THE ATTEMPT ───────────────────────
//
// Everything above measures requests honestly. None of it PREVENTS one. The charge landed at
// close, so a run that overran the day only said so once it was over, and a run that was killed
// said nothing at all.
//
// Owner directive 2026-12-02: "Reserve or charge request allowance before each network attempt,
// including retries and document retrieval." These tests are about ORDER and REFUSAL, which is
// what separates a meter from a gate.

/** A reserve that grants `budget` times and refuses after, recording the order of events. */
function fakeReserve(budget, trace) {
  let left = budget;
  return async (n = 1) => {
    if (left < n) {
      trace.push('reserve:refused');
      return { granted: false, reserved: budget, ceiling: budget, remaining: 0, because: 'today\'s budget is spent' };
    }
    left -= n;
    trace.push('reserve:granted');
    return { granted: true, reserved: budget - left, ceiling: budget, remaining: left, because: null };
  };
}

test('NO ACCOUNTING, NO REQUESTS — harvest refuses rather than running unmetered', async () => {
  // The production failure this reverses: beginSync threw, the job logged "sync record: NOT
  // OPENED", and the harvest carried on. 193 import batches against 0 sync runs.
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error('must never be reached'); };
  await assert.rejects(
    () => S.harvest({ naics: ['325412'], psc: [], fetchImpl, log: () => {} }),
    (e) => e.name === 'QuotaRefused' && /refuses to run without request accounting/.test(e.message));
  assert.strictEqual(called, false, 'and not one request was attempted');
});

test('fetchDescriptions refuses too — document retrieval is not the cheap half', async () => {
  let called = false;
  const fetchImpl = async () => { called = true; throw new Error('must never be reached'); };
  await assert.rejects(
    () => S.fetchDescriptions([{ NoticeId: 'n1' }], { fetchImpl, pauseMs: 0 }),
    (e) => e.name === 'QuotaRefused');
  assert.strictEqual(called, false);
});

test('THE RESERVATION HAPPENS BEFORE THE REQUEST, NOT AFTER IT', async () => {
  // The whole of the directive's first sentence. If these interleave the other way, the ceiling is
  // a report rather than a control, which is exactly what it was.
  const trace = [];
  const { fetchImpl } = fakeSam();
  const wrapped = async (...args) => { trace.push('fetch'); return fetchImpl(...args); };
  await S.harvest(harvestOpts(wrapped, { allowUnmetered: false, reserve: fakeReserve(99, trace) }));

  assert.ok(trace.length >= 2, 'fixture sanity: something happened');
  assert.strictEqual(trace[0], 'reserve:granted', 'the first event must be a reservation');
  // Every fetch is immediately preceded by a grant, with no fetch running on unreserved allowance.
  for (let i = 0; i < trace.length; i += 1) {
    if (trace[i] === 'fetch') {
      assert.strictEqual(trace[i - 1], 'reserve:granted',
        `the fetch at position ${i} was not preceded by a granted reservation`);
    }
  }
  const grants = trace.filter((x) => x === 'reserve:granted').length;
  const fetches = trace.filter((x) => x === 'fetch').length;
  assert.strictEqual(grants, fetches, 'one reservation per request, neither more nor fewer');
});

test('A REFUSAL MEANS THE REQUEST IS NOT MADE', async () => {
  const trace = [];
  const { state, fetchImpl } = fakeSam();
  const wrapped = async (...args) => { trace.push('fetch'); return fetchImpl(...args); };
  // Two grants, then refusal. The harvest wants nine.
  await assert.rejects(
    () => S.harvest(harvestOpts(wrapped, { reserve: fakeReserve(2, trace) })),
    (e) => e.name === 'QuotaRefused' && /budget is spent/.test(e.message));
  assert.strictEqual(state.searchCalls, 2, 'exactly the two that were paid for');
  assert.strictEqual(trace.filter((x) => x === 'fetch').length, 2);
  assert.strictEqual(trace[trace.length - 1], 'reserve:refused',
    'the run ends on the refusal, not on a request that slipped through');
});

test('a retry costs allowance, because the far end counted it', async () => {
  // A failing request is still a request. Reserving only for successes would make an outage free
  // precisely when the API is least willing to be hammered.
  const trace = [];
  const fetchImpl = async () => { trace.push('fetch'); throw new Error('simulated timeout'); };
  await assert.rejects(
    () => S.harvest(harvestOpts(fetchImpl, { reserve: fakeReserve(99, trace) })),
    /simulated timeout/);
  assert.strictEqual(trace.filter((x) => x === 'reserve:granted').length,
    trace.filter((x) => x === 'fetch').length,
    'the failed attempt reserved allowance like any other');
  assert.ok(trace.filter((x) => x === 'fetch').length >= 1);
});

test('a QuotaRefused is a HarvestError, so existing handlers still catch it', async () => {
  // It must not be a NEW error class that every caller has to learn about. It carries a different
  // name so logs can tell a control from an outage, and the same ancestry so nothing breaks.
  const err = new S.QuotaRefused('spent', { remaining: 0 });
  assert.ok(err instanceof S.HarvestError);
  assert.ok(err instanceof Error);
  assert.strictEqual(err.name, 'QuotaRefused');
});

test('allowUnmetered is the ONLY way past accounting, and it has to be written down', async () => {
  // Grepping for it finds every place that opted out. A default would have no such property.
  const src = require('node:fs').readFileSync(require.resolve('./sam-sgs'), 'utf8');
  const m = src.match(/function requireAccounting\(\{[^}]*\}\) \{([\s\S]*?)\n\}/);
  assert.ok(m, 'requireAccounting is gone — the refusal it enforces is gone with it');
  assert.ok(/allowUnmetered === true/.test(m[1]),
    'the exemption must be an explicit true, not any truthy value');
  assert.ok(/throw new QuotaRefused/.test(m[1]), 'and the default path must refuse');
});
