// node --test src/lib/connectors/day-budget.test.js
//
// ── A DAILY CEILING THAT WAS NEVER DAILY ────────────────────────────────────
//
// Owner directive 2026-12-02 item 6: "actual HTTP request accounting, rate limits".
//
// `source_connectors.daily_call_ceiling` was copied onto every run as
// `source_sync_runs.call_ceiling`, and `chargeCalls` compared against that ONE run's `calls_made`.
// Grep across src/ and scripts/ found no per-day aggregation anywhere. So 900/day was 900 per run,
// and at the three-hourly cadence the real allowance was 7,200 — eight times the agreed number,
// with every individual run reporting itself comfortably inside budget.
//
// The tests below are written against the SQL the function actually issues, with a stub query. That
// is a real limit on what they prove: they cannot catch a Postgres-side mistake. What they can
// catch, and what the defect was, is the SHAPE of the question being asked — one run versus a day,
// and which clock the day is measured on.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const S = require('./sync-run');

const CTX = Object.freeze({ companyId: 'co-abiozen', objectiveId: null, source: 'test' });

/**
 * A stub that records the statements it was asked to run.
 *
 * `spent` and `runs` are what the aggregate returns. `ceiling` is what the connector lookup
 * returns, so the two halves can be varied independently — which is how the per-run-versus-daily
 * difference becomes visible at all.
 */
function stub({ ceiling = 900, spent = 0, runs = 0, noConnector = false } = {}) {
  const seen = [];
  const query = async (text, values) => {
    seen.push({ text, values });
    if (/FROM source_connectors/i.test(text)) {
      return { rows: noConnector ? [] : [{ source_key: 'sam_sgs', daily_call_ceiling: ceiling }] };
    }
    if (/SUM\(calls_made\)/i.test(text)) return { rows: [{ spent, runs }] };
    throw new Error(`unexpected statement: ${text.slice(0, 80)}`);
  };
  return { query, seen };
}

test('THE QUESTION IS ABOUT A DAY, NOT ABOUT ONE RUN', () => {
  // The whole defect in one assertion. The old check read a single row's calls_made; this must
  // aggregate, and it must aggregate over a date boundary rather than over a run id.
  const { query, seen } = stub({ spent: 120, runs: 3 });
  return S.dayBudget(CTX, 'sam_sgs', { query }).then(() => {
    const agg = seen.find((s) => /SUM\(calls_made\)/i.test(s.text));
    assert.ok(agg, 'no aggregate statement was issued, so this is still a per-run check');
    assert.match(agg.text, /date_trunc\('day'/, 'the window must be a day');
    assert.ok(!/\bid\s*=\s*\$/.test(agg.text),
      'the aggregate is keyed on a single run id, which is the defect it is meant to fix');
  });
});

test('THE DAY IS PINNED TO UTC ON BOTH SIDES OF THE COMPARISON', async () => {
  // A sibling project lost a day to a cost dashboard that read zero every evening: one side of a
  // comparison used UTC and the other the session's America/Chicago, so between UTC midnight and
  // local midnight today's rows landed in yesterday's bucket. Both sides, or neither.
  const { query, seen } = stub();
  await S.dayBudget(CTX, 'sam_sgs', { query });
  const agg = seen.find((s) => /SUM\(calls_made\)/i.test(s.text));
  const pins = agg.text.match(/AT TIME ZONE 'UTC'/g) || [];
  assert.strictEqual(pins.length, 2,
    `both sides of the day comparison must be pinned to UTC; found ${pins.length}`);
});

test('a day under budget is allowed, with the remainder stated', async () => {
  const { query } = stub({ ceiling: 900, spent: 120, runs: 2 });
  const b = await S.dayBudget(CTX, 'sam_sgs', { query });
  assert.strictEqual(b.exhausted, false);
  assert.strictEqual(b.spent, 120);
  assert.strictEqual(b.remaining, 780);
  assert.strictEqual(b.runs, 2, 'the run count is reported so a log can say "across N runs"');
});

test('A DAY SPREAD ACROSS RUNS IS CAUGHT — THE CASE THE OLD CHECK PASSED', async () => {
  // Eight runs of 120 calls each. Every single one was inside a 900 per-run ceiling, and together
  // they are over the daily one. This is the exact arithmetic that made the old limit meaningless,
  // and it is the assertion that would have failed before today.
  const { query } = stub({ ceiling: 900, spent: 960, runs: 8 });
  const b = await S.dayBudget(CTX, 'sam_sgs', { query });
  assert.strictEqual(b.exhausted, true);
  assert.strictEqual(b.remaining, 0, 'a spent budget has no remainder, and never a negative one');
});

test('exactly at the ceiling is exhausted', async () => {
  // >= and not >. At 900 of 900 the next request is the 901st, and the boundary is where an
  // off-by-one actually costs something.
  const b = await S.dayBudget(CTX, 'sam_sgs', { query: stub({ ceiling: 900, spent: 900 }).query });
  assert.strictEqual(b.exhausted, true);
});

test('one under the ceiling is not exhausted', async () => {
  const b = await S.dayBudget(CTX, 'sam_sgs', { query: stub({ ceiling: 900, spent: 899 }).query });
  assert.strictEqual(b.exhausted, false);
  assert.strictEqual(b.remaining, 1);
});

test('A NULL CEILING IS UNLIMITED, NOT A DEFAULT NUMBER', async () => {
  // The connector seed's own rule: an unpublished limit is NULL, because an invented number looks
  // like knowledge. Defaulting to anything here would reintroduce the invented figure the seed
  // deliberately removed — and a too-low default would refuse valid harvests forever.
  const b = await S.dayBudget(CTX, 'sam_sgs', { query: stub({ ceiling: null, spent: 50_000 }).query });
  assert.strictEqual(b.ceiling, null);
  assert.strictEqual(b.exhausted, false);
  assert.strictEqual(b.remaining, null, 'a remainder against no ceiling is not a number');
  assert.strictEqual(b.spent, 50_000, 'the spend is still reported, because it is still a fact');
});

test('an unknown source is an error, not an unlimited budget', async () => {
  // Fail closed on the identity of the source. Returning "no ceiling found, carry on" for a source
  // key nobody registered is how an unregistered connector harvests unmetered — which is precisely
  // the production condition documented in docs/release/prod-sam-sgs-connector.md.
  await assert.rejects(
    () => S.dayBudget(CTX, 'sam_sgs', { query: stub({ noConnector: true }).query }),
    /unknown source_key/,
  );
});

test('the aggregate is scoped to this company AND this source', async () => {
  // Two tenants sharing a source must not spend each other's budget, and two sources must not
  // share one. Both are in the WHERE clause rather than assumed from context.
  const { query, seen } = stub();
  await S.dayBudget(CTX, 'sam_sgs', { query });
  const agg = seen.find((s) => /SUM\(calls_made\)/i.test(s.text));
  assert.match(agg.text, /company_id = \$1/);
  assert.match(agg.text, /source_key = \$2/);
  assert.deepStrictEqual(agg.values, ['co-abiozen', 'sam_sgs']);
});

test('a read session cannot be used to read a budget', async () => {
  // assertContext requires the frozen object. An unfrozen literal is how a caller fabricates a
  // company id, and the budget is per company.
  await assert.rejects(
    () => S.dayBudget({ companyId: 'co-abiozen' }, 'sam_sgs', { query: stub().query }),
    /frozen/,
  );
});
