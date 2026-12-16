// Daily collection step (collect.js). What is checked is the CYCLE'S decisions: which sources it
// attempts, which it refuses and why, what it records, and that it never collects twice in a day.
// The county connectors are stubbed at their module boundary; their own behaviour is tested in
// connectors.test.js and the DB harnesses.
'use strict';
const test = require('node:test');
const assert = require('node:assert');

const ingest = require('./ingest');
const lakeParcels = require('./connectors/lake-parcels');
const lakeSheriff = require('./connectors/lake-sheriff');
const src = (r, key) => r.sources.find((x) => x.source === key);
const pilot = require('./pilot');
const collect = require('./collect');

function harness({ sources, provisional = [], matches = [], runExists = new Set() }) {
  const calls = { startRun: [], finishRun: [], tasks: [], clients: 0, matched: [], researched: [] };
  const real = { getSource: ingest.getSource, startRun: ingest.startRun, finishRun: ingest.finishRun,
    match: lakeParcels.matchProperty, pub: lakeParcels.layerPublishedAt, research: pilot.researchProperty };
  ingest.getSource = async (_q, key) => ({ id: key, key, access_method: 'api', rate_limit_ms: 0, max_requests_per_run: 50, ...sources[key] });
  ingest.startRun = async (_q, sourceId, o) => {
    calls.startRun.push(o.idempotencyKey);
    if (runExists.has(o.idempotencyKey)) return { run: { id: 'old' }, duplicate: true };
    return { run: { id: `run-${sourceId}` }, duplicate: false };
  };
  ingest.finishRun = async (_q, id, stats) => { calls.finishRun.push({ id, stats }); return { status: stats.status || (stats.error_count ? 'partial' : 'succeeded') }; };
  lakeParcels.layerPublishedAt = async () => null;
  lakeParcels.matchProperty = async (_q, { property }) => { calls.matched.push(property.id); return { outcome: property.outcome }; };
  pilot.researchProperty = async (_q, { propertyId }) => { calls.researched.push(propertyId); return { indication: { comps_used: 3, indication: 210000 }, analysis: { status: 'incomplete', mao_cents: null } }; };
  const query = async (sql) => {
    if (/FROM estatenex_properties p WHERE/.test(sql)) return { rows: provisional };
    if (/FROM estatenex_parcel_matches m JOIN/.test(sql)) return { rows: matches };
    return { rows: [] };
  };
  const withTransaction = async (fn) => fn({ query: async (sql, p) => {
    if (/INSERT INTO estatenex_research_tasks/.test(sql)) { calls.tasks.push(p[0]); return { rowCount: 1, rows: [] }; }
    return { rows: [], rowCount: 0 };
  } });
  const makeClient = () => { calls.clients++; return { requests: () => 0, notes: () => [] }; };
  const restore = () => { Object.assign(ingest, { getSource: real.getSource, startRun: real.startRun, finishRun: real.finishRun });
    lakeParcels.matchProperty = real.match; lakeParcels.layerPublishedAt = real.pub; pilot.researchProperty = real.research; };
  return { calls, query, withTransaction, makeClient, restore };
}

const ON = { collection_enabled: true, access_status: 'authorized' };
const OFF = { collection_enabled: false, access_status: 'pending_review' };

test('C1 — a source that is not enabled is reported NOT ATTEMPTED with its reason; no run, no client', async () => {
  const h = harness({ sources: { il_lake_parcels: OFF, il_lake_tax_parcel_info: OFF } });
  try {
    const r = await collect.collectEnabled({ query: h.query, withTransaction: h.withTransaction, today: '2026-12-09', makeClient: h.makeClient });
    assert.deepStrictEqual(r.sources.map((s) => s.attempted), [false, false, false]);
    assert.match(src(r,'il_lake_parcels').reason, /not enabled \(access status: pending_review\)/);
    assert.strictEqual(h.calls.startRun.length, 0);
    assert.strictEqual(h.calls.clients, 0);
  } finally { h.restore(); }
});

test('C2 — without ESTATENEX_CONTACT_EMAIL the real client refuses, so nothing is requested and no run is opened', async () => {
  const h = harness({ sources: { il_lake_parcels: ON, il_lake_tax_parcel_info: ON } });
  try {
    const r = await collect.collectEnabled({ query: h.query, withTransaction: h.withTransaction, today: '2026-12-09', env: {} });
    assert.deepStrictEqual(r.sources.map((s) => s.attempted), [false, false, false]);
    assert.match(src(r,'il_lake_parcels').reason, /ESTATENEX_CONTACT_EMAIL/);
    assert.strictEqual(h.calls.startRun.length, 0);
  } finally { h.restore(); }
});

test('C3 — an enabled source is collected: every provisional property matched, the run closed, unresolved identities get a task', async () => {
  const h = harness({ sources: { il_lake_parcels: ON, il_lake_tax_parcel_info: OFF },
    provisional: [{ id: 1, outcome: 'verified' }, { id: 2, outcome: 'unresolved' }, { id: 3, outcome: 'conflict' }, { id: 4, outcome: 'candidate' }] });
  try {
    const r = await collect.collectEnabled({ query: h.query, withTransaction: h.withTransaction, today: '2026-12-09', makeClient: h.makeClient });
    const parcels = src(r,'il_lake_parcels');
    assert.strictEqual(parcels.attempted, true);
    assert.deepStrictEqual(h.calls.matched, [1, 2, 3, 4]);
    assert.deepStrictEqual(parcels.outcomes, { verified: 1, unresolved: 1, conflict: 1, candidate: 1 });
    assert.deepStrictEqual(h.calls.startRun, ['il_lake_parcels:daily:2026-12-09']);
    assert.strictEqual(h.calls.finishRun.length, 1);
    assert.deepStrictEqual(h.calls.tasks, [2, 3], 'only unresolved and conflicting identities become research tasks');
    assert.strictEqual(r.research_tasks_created, 2);
  } finally { h.restore(); }
});

test('C4 — the same day is never collected twice: a second run for the day is refused at the run ledger', async () => {
  const h = harness({ sources: { il_lake_parcels: ON, il_lake_tax_parcel_info: OFF }, provisional: [{ id: 1, outcome: 'verified' }],
    runExists: new Set(['il_lake_parcels:daily:2026-12-09']) });
  try {
    const r = await collect.collectEnabled({ query: h.query, withTransaction: h.withTransaction, today: '2026-12-09', makeClient: h.makeClient });
    assert.strictEqual(src(r,'il_lake_parcels').attempted, false);
    assert.match(src(r,'il_lake_parcels').reason, /already collected for 2026-12-09/);
    assert.deepStrictEqual(h.calls.matched, [], 'no property was matched a second time');
  } finally { h.restore(); }
});

test('C5 — research runs only for properties with exactly one candidate PIN, and reports the screening', async () => {
  const h = harness({ sources: { il_lake_parcels: OFF, il_lake_tax_parcel_info: ON },
    matches: [{ property_id: 10, candidate_pins: ['1234567890'] }, { property_id: 11, candidate_pins: ['1', '2'] }, { property_id: 12, candidate_pins: [] }] });
  try {
    const r = await collect.collectEnabled({ query: h.query, withTransaction: h.withTransaction, today: '2026-12-09', makeClient: h.makeClient });
    assert.deepStrictEqual(h.calls.researched, [10]);
    assert.deepStrictEqual(src(r,'il_lake_tax_parcel_info').screened, [{ property_id: 10, comps_used: 3, preliminary_value: 210000, analysis_status: 'incomplete', max_allowable_offer: null }]);
  } finally { h.restore(); }
});

test('C6 — a connector error on one property does not stop the others, and is counted', async () => {
  const h = harness({ sources: { il_lake_parcels: ON, il_lake_tax_parcel_info: OFF },
    provisional: [{ id: 1, outcome: 'verified' }, { id: 2, outcome: 'boom' }, { id: 3, outcome: 'verified' }] });
  const m = lakeParcels.matchProperty;
  lakeParcels.matchProperty = async (q, o) => { if (o.property.outcome === 'boom') throw new Error('parcel service returned 500'); return m(q, o); };
  try {
    const r = await collect.collectEnabled({ query: h.query, withTransaction: h.withTransaction, today: '2026-12-09', makeClient: h.makeClient });
    assert.strictEqual(src(r,'il_lake_parcels').errors, 1);
    assert.deepStrictEqual(src(r,'il_lake_parcels').outcomes, { verified: 2 });
  } finally { h.restore(); }
});

function cycleTx({ got, prior }) {
  const seen = [];
  const withTransaction = async (fn) => fn({ query: async (sql) => {
    seen.push(sql);
    if (/pg_try_advisory_xact_lock/.test(sql)) return { rows: [{ got }] };
    if (/FROM estatenex_daily_runs/.test(sql)) return { rows: prior ? [{ id: prior }] : [] };
    return { rows: [] };
  } });
  return { withTransaction, seen };
}

test('C7 — a replica that cannot take the day lock does nothing: no collection, no run', async () => {
  const t = cycleTx({ got: false });
  let collected = false;
  const query = async () => { collected = true; return { rows: [] }; };
  const r = await collect.runScheduledCycle({ query, withTransaction: t.withTransaction, today: '2026-12-09', env: { ESTATENEX_DAILY_CYCLE_ENABLED: '1' } });
  assert.match(r.skipped, /another replica/);
  assert.strictEqual(collected, false, 'collection ran without the lock');
});

test('C8 — a day already recorded is skipped before any collection', async () => {
  const t = cycleTx({ got: true, prior: 41 });
  let collected = false;
  const query = async () => { collected = true; return { rows: [] }; };
  const r = await collect.runScheduledCycle({ query, withTransaction: t.withTransaction, today: '2026-12-09', env: { ESTATENEX_DAILY_CYCLE_ENABLED: '1' } });
  assert.deepStrictEqual(r, { id: 41, skipped: 'already_ran_today' });
  assert.strictEqual(collected, false);
});

test('C9 — discovery: the sheriff list is collected first when authorised; refused and reported when not', async () => {
  let called = 0; const realCollect = lakeSheriff.collect;
  lakeSheriff.collect = async () => { called++; return { records_seen: 74, records_new: 2, records_changed: 3, records_removed: 1, error_count: 0, errors: [], missing_fields: {} }; };
  try {
    const off = harness({ sources: { il_lake_sheriff_sales: OFF, il_lake_parcels: OFF, il_lake_tax_parcel_info: OFF } });
    try {
      const r = await collect.collectEnabled({ query: off.query, withTransaction: off.withTransaction, today: '2026-12-17', makeClient: off.makeClient });
      assert.strictEqual(r.sources[0].source, 'il_lake_sheriff_sales');
      assert.strictEqual(r.sources[0].attempted, false);
      assert.match(r.sources[0].reason, /not enabled/);
      assert.strictEqual(called, 0);
    } finally { off.restore(); }
    const on = harness({ sources: { il_lake_sheriff_sales: ON, il_lake_parcels: OFF, il_lake_tax_parcel_info: OFF } });
    try {
      const r = await collect.collectEnabled({ query: on.query, withTransaction: on.withTransaction, today: '2026-12-17', makeClient: on.makeClient });
      const d = r.sources[0];
      assert.strictEqual(called, 1);
      assert.deepStrictEqual([d.attempted, d.records_new, d.records_changed, d.records_removed], [true, 2, 3, 1]);
      assert.ok(on.calls.startRun.includes('il_lake_sheriff_sales:daily:2026-12-17'));
    } finally { on.restore(); }
    const again = harness({ sources: { il_lake_sheriff_sales: ON, il_lake_parcels: OFF, il_lake_tax_parcel_info: OFF }, runExists: new Set(['il_lake_sheriff_sales:daily:2026-12-17']) });
    try {
      const r = await collect.collectEnabled({ query: again.query, withTransaction: again.withTransaction, today: '2026-12-17', makeClient: again.makeClient });
      assert.match(r.sources[0].reason, /already collected for 2026-12-17/);
      assert.strictEqual(called, 1);
    } finally { again.restore(); }
  } finally { lakeSheriff.collect = realCollect; }
});
