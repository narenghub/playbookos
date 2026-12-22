'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const L = require('./abiozen-ledger');

const ENV = { ABIOZEN_BRIDGE_KEY: 'secret-1' };
const body = (orders, extra = {}) => ({ schema: L.SCHEMA, window: { from: 'a', to: 'b' }, orders, excluded: {}, ...extra });

test('plan: GET, fixed Abiozen host, key in a header and never in the URL', () => {
  const p = L.planLedger(ENV, { from: '2026-12-01', to: '2027-01-01' });
  assert.equal(p.method, 'GET');
  assert.match(p.url, /^https:\/\/www\.abiozen\.com\/aros\/bridge\/finance\/ledger\/\?from=2026-12-01&to=2027-01-01$/);
  assert.equal(p.headers['X-AROS-Secret'], 'secret-1');
  assert.doesNotMatch(p.url, /secret-1/);
});

test('plan: refuses a non-Abiozen or non-https base, and a missing key', () => {
  assert.throws(() => L.planLedger({ ...ENV, ABIOZEN_BASE_URL: 'https://evil.example' }, { from: '2026-12-01', to: '2027-01-01' }));
  assert.throws(() => L.planLedger({ ...ENV, ABIOZEN_BASE_URL: 'http://www.abiozen.com' }, { from: '2026-12-01', to: '2027-01-01' }));
  assert.throws(() => L.planLedger({}, { from: '2026-12-01', to: '2027-01-01' }), /not set/);
});

test('read: unknown schema refused; unknown fields dropped; null kept as null', () => {
  assert.throws(() => L.readLedger({ schema: 'other/v9', orders: [] }));
  const r = L.readLedger(body([{ order_ref: 'A1', channel: 'catalogue', total: '10.50', refunded: null,
    customer_email: 'x@y.z', secret_margin: '99', unknown: ['processing_fees'] }]));
  const o = r.orders[0];
  assert.equal(o.total, 10.5);
  assert.equal(o.refunded, null);
  assert.equal(o.customer_email, undefined);
  assert.equal(o.secret_margin, undefined);
  assert.deepEqual(o.unknown, ['processing_fees']);
});

test('fetch never throws: HTTP errors and timeouts become { ok:false, reason }', async () => {
  const r1 = await L.fetchLedger(ENV, { from: '2026-12-01', to: '2027-01-01' },
    { fetchImpl: async () => ({ ok: false, status: 401 }) });
  assert.deepEqual([r1.ok, r1.reason], [false, 'storefront ledger answered HTTP 401']);
  const r2 = await L.fetchLedger({}, { from: '2026-12-01', to: '2027-01-01' });
  assert.equal(r2.ok, false);
  const r3 = await L.fetchLedger(ENV, { from: '2026-12-01', to: '2027-01-01' },
    { fetchImpl: async (url, opts) => { assert.equal(opts.method, 'GET'); assert.equal(opts.redirect, 'error');
      return { ok: true, json: async () => body([]) }; } });
  assert.equal(r3.ok, true);
});

test('this module never touches the storefront database', () => {
  const src = fs.readFileSync(path.join(__dirname, 'abiozen-ledger.js'), 'utf8');
  const code = src.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(code, /ABIOZEN_DATABASE_URL|require\(['"]pg['"]\)/);
});
