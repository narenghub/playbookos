// Tests for the single-organisation pin (src/lib/auth/org-pin.js). Synthetic only: no database, no
// Auth0, no network beyond a loopback test server. The "verified identity" is simulated by a test-only
// header, standing in for what the Auth0 session layer will set; production code never reads it.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const express = require('express');
const pathToRegexp = require('path-to-regexp'); // express 4's own matcher (0.1.x)

const { PRE_AUTH_ROUTES, loadOrgPin, decide, orgPinMiddleware, orgPinnedJob, parseConsumerOrgs, replayKey, REFUSED_BODY } = require('./org-pin');
const { ROUTE_PRODUCT } = require('../products/route-map');
const { scanTables, scopeClass } = require('./table-scan');

const PINNED = 'org_4Xakul3J0DHvSTCO';
const FOREIGN = 'org_2YmrsnxSv5Qjwb16';
const PIN = loadOrgPin({ ONE_AUTH0_ORG_ID: PINNED });
const ROOT = path.join(__dirname, '..', '..', '..');

// ── route matching: request → ROUTE_PRODUCT key, as the real middleware will need ──
const COMPILED = Object.keys(ROUTE_PRODUCT).map((k) => {
  const [method, p] = [k.slice(0, k.indexOf(' ')), k.slice(k.indexOf(' ') + 1)];
  return { key: k, method, wildcard: p === '*', re: p === '*' ? /^.*$/ : pathToRegexp(p, [], { end: true }) };
});
function routeKeyOf(req) {
  const p = req.path;
  const hit = COMPILED.find((r) => !r.wildcard && r.method === req.method && r.re.test(p)) || COMPILED.find((r) => r.wildcard && r.method === req.method);
  return hit ? hit.key : null;
}
const identityOf = (req) => (req.get('x-test-org') === undefined ? null : { org_id: req.get('x-test-org') || undefined });

async function serve(app) {
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}
const concrete = (p) => (p === '*' ? '/some/spa/page' : p.replace(/:([A-Za-z_]\w*)/g, 'x1'));

// ── 1. configuration fails closed ──

test('configuration: a missing or malformed pin refuses every request and every job', async () => {
  for (const env of [{}, { ONE_AUTH0_ORG_ID: '' }, { ONE_AUTH0_ORG_ID: 'acme' }, { ONE_AUTH0_ORG_ID: 'org_x' }]) {
    const pin = loadOrgPin(env);
    assert.equal(pin.ok, false, JSON.stringify(env));
    const d = decide(pin, { org_id: PINNED });
    assert.equal(d.allow, false, 'even the would-be pinned org is refused');
    assert.equal(d.status, 503, 'refused because the pin is missing, not by coincidence');
    assert.match(d.body.error, /not configured/);
    const r = await orgPinnedJob(pin, PINNED, 'probe', async () => 'ran')();
    assert.equal(r.ran, false);
  }
  assert.equal(PIN.ok, true);
});

// ── 2. every HTTP route ──

test('every route in ROUTE_PRODUCT: missing org → 401, foreign org → 403, and no handler runs; only the explicit pre-auth list is open', async () => {
  const app = express();
  app.use(orgPinMiddleware({ pin: PIN, routeKeyOf, identityOf }));
  const hits = new Map();
  for (const r of COMPILED) {
    const p = r.key.slice(r.key.indexOf(' ') + 1);
    app[r.method.toLowerCase()](p, (req, res) => { hits.set(r.key, (hits.get(r.key) || 0) + 1); res.json({ ok: true }); });
  }
  const s = await serve(app);
  try {
    let checked = 0;
    for (const r of COMPILED) {
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method)) continue;
      const url = s.base + concrete(r.key.slice(r.key.indexOf(' ') + 1));
      const call = (org) => fetch(url, { method: r.method, headers: { 'content-type': 'application/json', ...(org === null ? {} : { 'x-test-org': org }) }, ...(r.method === 'GET' ? {} : { body: '{}' }) });
      const before = hits.get(r.key) || 0;
      const missing = await call(null);
      const foreign = await call(FOREIGN);
      if (PRE_AUTH_ROUTES.has(r.key)) {
        assert.notEqual(missing.status, 401, `${r.key} is pre-auth`);
      } else {
        assert.equal(missing.status, 401, `${r.key}: missing org`);
        assert.equal(foreign.status, 403, `${r.key}: foreign org`);
        assert.deepEqual(await foreign.json(), REFUSED_BODY, `${r.key}: same refusal body everywhere`);
        assert.equal(hits.get(r.key) || 0, before, `${r.key}: a handler ran for a refused request`);
        const ok = await call(PINNED);
        assert.notEqual(ok.status, 401, `${r.key}: pinned org`);
        assert.notEqual(ok.status, 403, `${r.key}: pinned org`);
      }
      checked++;
    }
    assert.ok(checked >= 280, `checked ${checked} routes`);
    // An empty org claim counts as missing; an unknown route is refused, not skipped.
    assert.equal((await fetch(`${s.base}/api/auth/me`, { headers: { 'x-test-org': '' } })).status, 401);
    assert.equal((await fetch(`${s.base}/api/not-a-route`, { method: 'POST', headers: { 'x-test-org': FOREIGN } })).status, 403);
  } finally {
    await s.close();
  }
});

test('the pre-auth list is closed: six entries, all present in ROUTE_PRODUCT, none under /api except the legacy auth pair', () => {
  assert.equal(PRE_AUTH_ROUTES.size, 6);
  for (const k of PRE_AUTH_ROUTES) assert.ok(k in ROUTE_PRODUCT, `${k} is not a real route`);
  const api = [...PRE_AUTH_ROUTES].filter((k) => k.includes('/api/'));
  assert.deepEqual(api.sort(), ['POST /api/auth/accept-invite', 'POST /api/auth/login']);
});

// ── 3. direct id, list, read, write, replay against a synthetic resource ──

test('cross-org: list, direct-id read (existing or not), write and idempotent replay are refused for another org with one indistinguishable reply', async () => {
  const store = new Map([['t1', { id: 't1', name: 'synthetic record' }]]);
  const ledger = new Map(); // replayKey → stored response
  const app = express();
  app.use(express.json());
  const keyOf = (req) => (req.path === '/api/things' ? `${req.method} /api/things` : `${req.method} /api/things/:id`);
  app.use(orgPinMiddleware({ pin: PIN, routeKeyOf: keyOf, identityOf }));
  app.get('/api/things', (req, res) => res.json([...store.values()]));
  app.get('/api/things/:id', (req, res) => (store.has(req.params.id) ? res.json(store.get(req.params.id)) : res.status(404).json({ error: 'not found' })));
  app.put('/api/things/:id', (req, res) => { store.set(req.params.id, { id: req.params.id, ...req.body }); res.json({ ok: true }); });
  app.post('/api/things', (req, res) => {
    const k = replayKey(identityOf(req).org_id, req.get('idempotency-key'));
    if (ledger.has(k)) return res.json({ replayed: true, ...ledger.get(k) });
    const id = `t${store.size + 1}`;
    store.set(id, { id, ...req.body });
    ledger.set(k, { id });
    res.status(201).json({ id });
  });
  const s = await serve(app);
  const h = (org, extra = {}) => ({ 'content-type': 'application/json', 'x-test-org': org, ...extra });
  try {
    // the pinned org works
    assert.equal((await fetch(`${s.base}/api/things`, { headers: h(PINNED) })).status, 200);
    const created = await fetch(`${s.base}/api/things`, { method: 'POST', headers: h(PINNED, { 'idempotency-key': 'k-1' }), body: '{"name":"a"}' });
    assert.equal(created.status, 201);
    const sizeAfterCreate = store.size;
    // foreign org: every shape refused identically
    const replies = [];
    for (const [method, url, body] of [['GET', '/api/things'], ['GET', '/api/things/t1'], ['GET', '/api/things/does-not-exist'], ['PUT', '/api/things/t1', '{"name":"overwritten"}'], ['POST', '/api/things', '{"name":"b"}']]) {
      const r = await fetch(s.base + url, { method, headers: h(FOREIGN, { 'idempotency-key': 'k-1' }), ...(body ? { body } : {}) });
      replies.push([r.status, JSON.stringify(await r.json())]);
    }
    assert.ok(replies.every(([st, b]) => st === 403 && b === JSON.stringify(REFUSED_BODY)), JSON.stringify(replies));
    assert.equal(store.get('t1').name, 'synthetic record', 'the write did not land');
    assert.equal(store.size, sizeAfterCreate, 'the replayed create did not land');
    // replay keys are namespaced: even if a foreign request reached a handler, A's result is not B's
    assert.notEqual(replayKey(PINNED, 'k-1'), replayKey(FOREIGN, 'k-1'));
    assert.ok(!ledger.has(replayKey(FOREIGN, 'k-1')));
    assert.throws(() => replayKey(undefined, 'k-1'));
    // the pinned org's own replay returns its stored result
    const again = await fetch(`${s.base}/api/things`, { method: 'POST', headers: h(PINNED, { 'idempotency-key': 'k-1' }), body: '{"name":"a"}' });
    assert.equal((await again.json()).replayed, true);
  } finally {
    await s.close();
  }
});

// ── 4. scheduled jobs ──

test('every scheduled job in server.js: runs only for the pinned org; missing or foreign org, or no pin, never runs it', async () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const names = [...src.matchAll(/withAlerts\(\s*'([^']+)'/g)].map((m) => m[1]);
  assert.ok(names.length >= 5, `found ${names.length} jobs`);
  const nopin = loadOrgPin({});
  for (const name of names) {
    let runs = 0;
    const fn = async () => { runs++; return 'done'; };
    for (const [pin, org] of [[PIN, FOREIGN], [PIN, undefined], [PIN, ''], [nopin, PINNED]]) {
      const r = await orgPinnedJob(pin, org, name, fn)();
      assert.equal(r.ran, false, `${name} ran for ${org}`);
    }
    assert.equal(runs, 0, `${name}: the job body ran while refused`);
    assert.deepEqual(await orgPinnedJob(PIN, PINNED, name, fn)(), { ran: true, result: 'done' });
  }
});

// ── 5. consumer keys ──

test('consumer keys: each key lists exactly one org, the pinned one; any violation refuses the whole registry', () => {
  assert.ok(parseConsumerOrgs(JSON.stringify({ 'think-1': { orgs: [PINNED] } }), PIN).ok);
  for (const [raw, re] of [
    [{ 'think-1': { orgs: [PINNED, FOREIGN] } }, /exactly one/],
    [{ 'think-1': { orgs: [FOREIGN] } }, /not this workspace/],
    [{ 'think-1': { orgs: [] } }, /exactly one/],
    [{ 'think-1': { orgs: [PINNED] }, 'think-2': { orgs: [FOREIGN] } }, /not this workspace/],
    [{}, /no consumer keys/],
    [{ 'think-1': {} }, /must be a list/],
  ]) {
    const r = parseConsumerOrgs(JSON.stringify(raw), PIN);
    assert.equal(r.ok, false, JSON.stringify(raw));
    assert.match(r.reason, re);
  }
  assert.equal(parseConsumerOrgs('not json', PIN).ok, false);
  assert.equal(parseConsumerOrgs(JSON.stringify({ 'think-1': { orgs: [PINNED] } }), loadOrgPin({})).ok, false);
});

// ── 6. table ownership classification ──

test('table classification: every table in src is classified, and each class matches its scoping columns', () => {
  const file = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'tenancy', 'table-ownership.json'), 'utf8'));
  const scanned = scanTables(ROOT);
  const missing = Object.keys(scanned).filter((t) => !(t in file.tables));
  const stale = Object.keys(file.tables).filter((t) => !(t in scanned));
  assert.deepEqual(missing, [], 'new tables need a classification: run node scripts/tenancy-classify.js --write and review');
  assert.deepEqual(stale, [], 'classified tables that no longer exist');
  for (const [t, v] of Object.entries(scanned)) {
    assert.equal(file.tables[t].class, scopeClass(v.cols), `${t}: scoping columns changed; reclassify`);
    assert.equal(file.tables[t].pinnedOrg, 'single');
  }
  assert.match(file.model, /SINGLE ORGANISATION/);
  assert.match(file.model, /does not claim multi-tenancy/);
});
