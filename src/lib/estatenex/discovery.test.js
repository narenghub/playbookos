'use strict';
// Pure rules of discovery.js. The database behaviour is proved by scripts/check-estatenex-discovery-db.js.
const test = require('node:test');
const assert = require('node:assert');
const D = require('./discovery');

test('roles: discovery finds opportunities, enrichment describes known parcels', () => {
  // Discovery by key even when the kind alone would say otherwise.
  assert.strictEqual(D.roleOf({ key: 'il_cook_land_bank', kind: 'government' }), 'discovery');
  assert.strictEqual(D.roleOf({ key: 'il_broker_mls_listings', kind: 'commercial' }), 'discovery');
  assert.strictEqual(D.roleOf({ key: 'il_lake_sheriff_sales', kind: 'court_officer' }), 'discovery');
  assert.strictEqual(D.roleOf({ key: 'us_fannie_homepath', kind: 'financial_institution' }), 'discovery');
  // Enrichment by key even when the kind is not government.
  assert.strictEqual(D.roleOf({ key: 'fx_vendor_assessor_feed', kind: 'commercial' }), 'enrichment');
  assert.strictEqual(D.roleOf({ key: 'il_lake_parcels', kind: 'government' }), 'enrichment');
  assert.strictEqual(D.roleOf({ key: 'il_cook_assessor_parcel_sales', kind: 'government' }), 'enrichment');
  assert.strictEqual(D.roleOf({ key: 'company_transaction_records', kind: 'manual_import' }), 'context');
});

test('next scheduled run is 06:30 Chicago, across daylight saving', () => {
  assert.strictEqual(D.nextScheduledRun(new Date('2027-01-02T18:00:00Z')), '2027-01-03T12:30:00.000Z'); // CST, after today's run
  assert.strictEqual(D.nextScheduledRun(new Date('2027-01-03T10:00:00Z')), '2027-01-03T12:30:00.000Z'); // CST, before today's run
  assert.strictEqual(D.nextScheduledRun(new Date('2027-07-01T12:00:00Z')), '2027-07-02T11:30:00.000Z'); // CDT, 07:00 local → next day
  assert.strictEqual(D.nextScheduledRun(new Date('2027-07-01T10:00:00Z')), '2027-07-01T11:30:00.000Z'); // CDT, before the run
});

test('schedule blockers name every reason, in order', () => {
  const env = { ESTATENEX_DAILY_CYCLE_ENABLED: '1', ESTATENEX_CONTACT_EMAIL: 'x@example.invalid' };
  assert.deepStrictEqual(D.scheduleBlockers({ access_status: 'authorized', collection_enabled: true }, env), []);
  const pending = D.scheduleBlockers({ access_status: 'pending_review', collection_enabled: false }, {});
  assert.match(pending[0], /access review pending review/);
  assert.match(pending.join(' '), /switched off/);
  assert.match(pending.join(' '), /ESTATENEX_DAILY_CYCLE_ENABLED/);
  assert.match(pending.join(' '), /ESTATENEX_CONTACT_EMAIL/);
  assert.match(D.scheduleBlockers({ access_status: 'manual_only', collection_enabled: false }, env)[0], /manual only/);
  assert.match(D.scheduleBlockers({ access_status: 'prohibited', collection_enabled: false, terms_summary: 'robots disallow' }, env)[0], /prohibited: robots disallow/);
});

test('manual routes mirror the import refusals', () => {
  assert.match(D.manualRoute({ key: 'il_lake_sheriff_sales', access_status: 'pending_review' }, 'discovery').import, /auction/);
  assert.match(D.manualRoute({ key: 'us_fannie_homepath', access_status: 'manual_only' }, 'discovery').import, /listings/);
  assert.strictEqual(D.manualRoute({ key: 'il_cook_land_bank', access_status: 'pending_review' }, 'discovery'), null); // listings import refuses pending review
  assert.strictEqual(D.manualRoute({ key: 'il_cook_clerk_recordings', access_status: 'pending_review' }, 'discovery'), null); // lis pendens import refuses pending review
  assert.strictEqual(D.manualRoute({ key: 'il_dupage_sheriff_sales', access_status: 'prohibited' }, 'discovery'), null);
  assert.strictEqual(D.manualRoute({ key: 'il_lake_parcels', access_status: 'authorized' }, 'enrichment'), null);
});

test('queue partition: active only when credible, current and unblocked; submitted work stays visible', () => {
  const live = new Map([[1, { credible: true, reasons: [] }], [2, { credible: false, reasons: ['judicial_sale: sale status last observed 15 days ago (limit 7)'] }]]);
  const tasks = [
    { id: 10, property_id: 1, status: 'open', due_on: '2027-01-05' },
    { id: 11, property_id: 1, status: 'open', due_on: '2026-12-20' },
    { id: 12, property_id: 1, status: 'blocked', due_on: null },
    { id: 13, property_id: 2, status: 'open', due_on: '2027-01-05' },
    { id: 14, property_id: 2, status: 'open', due_on: '2026-12-20', review_status: 'submitted' },
    { id: 15, property_id: 3, status: 'open', due_on: null },
  ];
  const { active, parked } = D.partitionQueue(tasks, live, { today: '2027-01-02' });
  assert.deepStrictEqual(active.map((t) => t.id), [10, 14]);
  const why = Object.fromEntries(parked.map((t) => [t.id, t.parked_because.join(' | ')]));
  assert.match(why[11], /overdue since 2026-12-20/);
  assert.match(why[12], /blocked/);
  assert.match(why[13], /15 days ago/);
  assert.match(why[15], /property not checked/);
  // A deal's own task stays visible whatever its property's listing status or due date.
  const deal = D.partitionQueue([{ id: 17, property_id: 2, deal_id: 5, status: 'open', due_on: '2026-12-20' }], live, { today: '2027-01-02' });
  assert.deepStrictEqual(deal.active.map((t) => t.id), [17]);
  // A Date due date (as pg returns it) is read the same way as a string.
  const asDate = D.partitionQueue([{ id: 16, property_id: 1, status: 'open', due_on: new Date('2026-12-20T00:00:00Z') }], live, { today: '2027-01-02' });
  assert.strictEqual(asDate.parked.length, 1);
});
