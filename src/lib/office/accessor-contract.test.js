'use strict';

// ACCESSOR CONTRACT TESTS — one harness over EVERY accessor-backed dataset.
//
// Founder, 2026-12-23: "Implement reusable accessor contract tests ... Prevent this recurring class
// of integration defects across all future datasets."
//
// WHY A HARNESS AND NOT MORE PER-DATASET TESTS. Three accessor-mechanism defects were found by
// reading, and a fourth reached production: a hardcoded module path, a wrong call signature, an
// array assumption against a single-object return, and `collected_cents` arriving as a Number from
// one accessor and a STRING from another. Each was a NEW instance of the same class, because every
// dataset was checked on its own and nothing checked the contract they all share. So this is driven
// off BUSINESS_DATASETS itself: a dataset added tomorrow is covered the moment it is registered,
// with no new test written and no way to forget.
//
// NO DATABASE. Every accessor takes its query through `deps`, so the contract is exercised with an
// injected query and canned rows. That is the point of the injection — and the first thing tested,
// because an accessor that IGNORES `deps` falls back to the module-level pool and silently talks to
// the real database.

const test = require('node:test');
const assert = require('node:assert');

const FACTS = require('./operational-facts');

// Datasets that reach a named accessor rather than carrying fixed SQL.
const ACCESSOR_DATASETS = Object.entries(FACTS.BUSINESS_DATASETS)
  .filter(([, spec]) => spec && spec.accessor)
  .map(([key, spec]) => ({
    key,
    spec,
    where: spec.accessorModule || './scope',
    fn: (() => {
      const mod = require(spec.accessorModule || './scope');
      return mod[spec.accessor];
    })(),
  }));

const CTX = Object.freeze({ companyId: 'co-contract-test' });
const SENTINEL = 'CONTRACT_TEST_INJECTED_QUERY';

/** A canned row shaped from the dataset's own declared fields, with money as pg really returns it. */
function cannedRow(fields) {
  const row = {};
  for (const f of fields) {
    if (/_cents$/.test(f)) row[f] = '250000';          // bigint → STRING, as pg hands it over
    else if (/^(calls|unknown_calls|invoices_paid|tokens_|studies_|sites_|molecules_)/.test(f)
             || /_count$/.test(f)) row[f] = 3;
    else if (/_at$/.test(f) || /_date$/.test(f)) row[f] = new Date('2026-12-01T00:00:00Z');
    else if (/^cost_usd$/.test(f)) row[f] = '1.2345';
    else row[f] = 'x';
  }
  return row;
}

function depsReturning(rows, capture) {
  return {
    query: async (sql, params) => {
      if (capture) { capture.sql = String(sql); capture.params = params; capture.calls = (capture.calls || 0) + 1; }
      return { rows };
    },
  };
}

test('there is at least one accessor-backed dataset to hold to the contract', () => {
  assert.ok(ACCESSOR_DATASETS.length > 0,
    'no dataset declares an accessor — this harness would pass vacuously');
});

for (const d of ACCESSOR_DATASETS) {
  const name = `${d.key} (${d.spec.accessor} in ${d.where})`;

  // ── 1. IT IS EXPORTED, AND IT IS A FUNCTION ───────────────────────────────
  test(`${name}: is exported by the module the dataset names`, () => {
    assert.equal(typeof d.fn, 'function',
      `accessor '${d.spec.accessor}' is not exported by ${d.where}. `
      + 'A dataset naming an accessor that does not exist fails at first use, in production.');
  });

  // ── 2. DEPENDENCY INJECTION ───────────────────────────────────────────────
  // The hazard named in operational-facts.js: every accessor defaults `deps` to {} and falls back
  // to the module pool, so one that ignores an injected query reaches the REAL database without
  // saying so. An injected query that throws must therefore surface.
  test(`${name}: uses the injected query rather than the module pool`, async () => {
    const boom = { query: async () => { throw new Error(SENTINEL); } };
    await assert.rejects(
      () => d.fn(CTX, d.spec.accessorOpts || {}, boom),
      (e) => e.message.includes(SENTINEL),
      'the injected query was not used — this accessor falls back to the module-level pool, which '
      + 'means it queries the real database whenever a caller omits deps');
  });

  // ── 3. TENANT ISOLATION ───────────────────────────────────────────────────
  test(`${name}: refuses a context with no company`, async () => {
    for (const bad of [Object.freeze({}), { companyId: null }, { companyId: '' }]) {
      await assert.rejects(
        () => d.fn(bad, d.spec.accessorOpts || {}, depsReturning([])),
        `accepted ${JSON.stringify(bad)} as a context. An accessor that runs without a resolved `
        + 'company returns another tenant\'s rows, or every tenant\'s.');
    }
  });

  test(`${name}: passes the company id into the query as a parameter`, async () => {
    const cap = {};
    await d.fn(CTX, d.spec.accessorOpts || {}, depsReturning([cannedRow(d.spec.fields)], cap));
    assert.ok(Array.isArray(cap.params) && cap.params.includes(CTX.companyId),
      `the company id never reached the query parameters (${JSON.stringify(cap.params)}). `
      + 'A scope not carried as a bound parameter is not a scope.');
    assert.ok(/company_id/.test(cap.sql || ''),
      'the SQL does not mention company_id, so nothing restricts the rows to this tenant');
  });

  // ── 4. MONETARY PRECISION AND SERIALIZATION ───────────────────────────────
  // pg has no type parser in this process, so `::bigint` arrives as a STRING. An accessor that
  // returns the row untouched hands a string to arithmetic, where `+` concatenates and `===`
  // silently fails. This is the defect that shipped: a Number from one accessor, a string from
  // another, same field name, same table.
  const moneyFields = d.spec.fields.filter((f) => /_cents$/.test(f));
  if (moneyFields.length) {
    test(`${name}: returns money as an exact integer, never a string`, async () => {
      const got = await d.fn(CTX, d.spec.accessorOpts || {},
        depsReturning([cannedRow(d.spec.fields)]));
      const rows = Array.isArray(got) ? got : [got];
      for (const r of rows) {
        for (const f of moneyFields) {
          if (r[f] === undefined) continue;
          assert.equal(typeof r[f], 'number',
            `${f} came back as ${typeof r[f]} (${JSON.stringify(r[f])}). pg returns bigint as a `
            + 'string; every money field must be normalised at the accessor boundary.');
          assert.ok(Number.isSafeInteger(r[f]),
            `${f} is ${r[f]}, which is not an exact integer of cents`);
        }
      }
    });

    test(`${name}: refuses an amount too large to represent exactly`, async () => {
      const huge = cannedRow(d.spec.fields);
      for (const f of moneyFields) huge[f] = '9007199254740993';   // 2^53 + 1
      await assert.rejects(
        () => d.fn(CTX, d.spec.accessorOpts || {}, depsReturning([huge])),
        'an amount beyond the exact integer range was accepted and silently rounded. A rounded '
        + 'amount of money is worse than a failed read: the read says it could not be done.');
    });
  }

  // ── 5. CURRENCY SEPARATION ────────────────────────────────────────────────
  // A total summed across currencies is not a quantity. Either the accessor groups by currency, or
  // it tells the caller that more than one is present so the total can be withdrawn.
  if (moneyFields.length) {
    test(`${name}: never presents one total across several currencies`, async () => {
      const got = await d.fn(CTX, d.spec.accessorOpts || {},
        depsReturning([cannedRow(d.spec.fields)]));
      const rows = Array.isArray(got) ? got : [got];
      const perCurrency = d.spec.fields.includes('currency') || /GROUP BY[\s\S]*currency/i.test(String(d.fn));
      const flags = rows.every((r) => 'cross_currency' in r || 'currency' in r);
      assert.ok(perCurrency || flags,
        'this accessor sums money without grouping by currency and without reporting which '
        + 'currencies are present, so a mixed-currency company reads one meaningless number. '
        + 'Group by currency, or return cross_currency so the caller can withdraw the total.');
    });
  }

  // ── 6. SENSITIVE FIELD EXCLUSION ──────────────────────────────────────────
  // The demand-intelligence offering excludes licence-restricted contact data. A dataset reaching a
  // contact table is a licensing breach, not a formatting slip.
  test(`${name}: touches no contact or enrichment table`, () => {
    const src = String(d.fn);
    for (const banned of ['research_contacts', 'hr_contacts', 'apollo_contacts', 'apollo_org']) {
      assert.ok(!new RegExp(`\\b${banned}\\b`).test(src),
        `the accessor's SQL reaches ${banned}. Contact data carries licence restrictions that `
        + 'forbid redistribution, and a commercial dataset must not reach it.');
    }
  });

  // ── 7. FAILURE HANDLING ───────────────────────────────────────────────────
  // A read that cannot be done must say so. An accessor that swallows an error and resolves to an
  // empty result reports "no records" for "the table is missing", and a founder cannot tell a
  // company with no invoices from an un-migrated database.
  test(`${name}: surfaces a failed read instead of resolving to nothing`, async () => {
    const missing = Object.assign(new Error('relation does not exist'), { code: '42P01' });
    await assert.rejects(
      () => d.fn(CTX, d.spec.accessorOpts || {}, { query: async () => { throw missing; } }),
      (e) => e.code === '42P01' || /relation/.test(e.message),
      'the accessor swallowed a missing-table error. "No rows" and "no table" are different facts '
      + 'and collapsing them reports an un-migrated database as a company with no records.');
  });

  // ── 8. RESPONSE SHAPE ─────────────────────────────────────────────────────
  // The dataset publishes `fields`; the rows must actually carry them, or the retrieval presents
  // declared columns that are permanently blank.
  test(`${name}: returns the fields the dataset declares`, async () => {
    const got = await d.fn(CTX, d.spec.accessorOpts || {},
      depsReturning([cannedRow(d.spec.fields)]));
    const rows = Array.isArray(got) ? got : [got];
    assert.ok(rows.length > 0, 'a canned row went in and nothing came out');
    const keys = new Set(Object.keys(rows[0]));
    const missing = d.spec.fields.filter((f) => !keys.has(f));
    assert.equal(missing.length, 0,
      `declared but not returned: ${missing.join(', ')}. A declared field that never arrives is a `
      + 'column the reader is told to expect and never sees.');
  });
}

// ── THE RENAMED ACCESSOR, HELD TO ITS NEW MEANING ───────────────────────────
//
// `revenueRecognised` summed payments, which is cash collected, and the name asserted an accounting
// concept the query did not compute. The figure was right; the label was not. These two tests stop
// it drifting back.

test('cashCollected reports cash, and flags a cross-currency total rather than presenting it', async () => {
  const REC = require('./commercial-records');
  const got = await REC.cashCollected(CTX, {}, depsReturning([{
    invoices_paid: 2, collected_cents: '450000', currency_count: 2,
    currencies: ['EUR', 'USD'], first_payment_at: null, last_payment_at: null,
  }]));
  assert.equal(typeof got.collected_cents, 'number', 'cash must be an exact integer, not a string');
  assert.equal(got.collected_cents, 450000);
  assert.equal(got.cross_currency, true,
    'two currencies were present and the total was not flagged, so a caller would present it');
  assert.deepEqual(got.currencies, ['EUR', 'USD']);
});

test('revenueRecognised reports itself UNAVAILABLE rather than returning a cash figure as revenue', async () => {
  const REC = require('./commercial-records');
  const got = await REC.revenueRecognised(CTX, {}, depsReturning([{
    invoices_paid: 1, collected_cents: '100000', currency_count: 1,
    currencies: ['USD'], first_payment_at: null, last_payment_at: null,
  }]));
  assert.equal(got.state, 'unavailable',
    'recognised revenue resolved to a value. Cash receipt is a different event from revenue, and '
    + 'no recognition rules are established, so a figure here would look recognised and not be.');
  assert.ok(/performance obligation/i.test(got.reason), 'the reason must say what is missing');
  assert.ok(Array.isArray(got.requires) && got.requires.length,
    'an unavailable metric must say what establishing it would take');
  // The cash that IS supportable still travels, under its own name.
  assert.equal(got.cash_collected.collected_cents, 100000);
});
