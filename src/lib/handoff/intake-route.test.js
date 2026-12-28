// One's PLAYNEXA intake route policy and key: synthetic. No network, no database, no real key.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { collectHandoff, configFromEnv } = require('./intake-route');
const { deriveKey, keyFromEnv, seedProblem } = require('./derived-key');
const { MemoryIntakeStore } = require('./think-intake');

const ORG = 'org_4Xakul3J0DHvSTCO';
const SEED = 'a3f9c1e07b5d24680f1e2d3c4b5a69788796a5b4c3d2e1f00123456789abcdef';
const ID = 'ho_ab6a1f20-24af-44be-a7cf-f344a6688e5d';
const ENV = { ONE_AUTH0_ORG_ID: ORG, THINK_BASE_URL: 'https://think.example', ONE_THINK_KEY_SEED: SEED, ONE_THINK_KEY_ID: 'one-staging-1' };
const ADMIN = { id: 'u1', role: 'admin' };

function deps(over = {}) {
  const order = [];
  return {
    order,
    d: {
      enabled: true, who: ADMIN, env: ENV, store: new MemoryIntakeStore(),
      transport: async () => { order.push('think'); return new Response('{}', { status: 404 }); },
      log: async (e) => { order.push(e.action); },
      ...over,
    },
  };
}

test('refuses in order: flag off, no session, wrong role, bad id — without contacting PLAYNEXA', async () => {
  for (const [over, id, status] of [
    [{ enabled: false }, ID, 404],
    [{ who: null }, ID, 401],
    [{ who: { id: 'u2', role: 'member' } }, ID, 403],
    [{}, 'ho_not-an-id', 400],
    [{}, { handoffId: ID }, 400],
  ]) {
    const { d, order } = deps(over);
    const r = await collectHandoff(id, d);
    assert.equal(r.status, status);
    assert.equal(r.body.executionAuthorized, false);
    assert.deepEqual(order, [], 'nothing logged or fetched before the request is admitted');
  }
});

test('refuses with 503 when the organisation pin or the signing key is missing', async () => {
  for (const env of [{ ...ENV, ONE_AUTH0_ORG_ID: '' }, { ...ENV, ONE_THINK_KEY_SEED: '' }, { ...ENV, THINK_BASE_URL: 'http://think.example' }]) {
    const { d, order } = deps({ env });
    const r = await collectHandoff(ID, d);
    assert.equal(r.status, 503);
    assert.deepEqual(order, []);
  }
});

test('logs the request BEFORE contacting PLAYNEXA, and a refusal executes nothing', async () => {
  const { d, order } = deps();
  const r = await collectHandoff(ID, d);
  assert.equal(r.status, 409);
  assert.equal(r.body.executionAuthorized, false);
  assert.deepEqual(order.slice(0, 2), ['think.handoff_collect_requested', 'think']);
  assert.equal(order.at(-1), 'think.handoff_collect_refused');
});

test('never throws: a transport that throws becomes a refusal', async () => {
  const { d } = deps({ transport: async () => { throw new Error('network down'); } });
  const r = await collectHandoff(ID, d);
  assert.equal(r.body.executionAuthorized, false);
  assert.ok(r.status >= 400);
});

test('the collecting organisation is the pin, never configurable per request', () => {
  const c = configFromEnv(ENV);
  assert.equal(c.ok, true);
  assert.equal(c.config.pin.orgId, ORG);
});

test('key: deterministic from the seed, refuses templates and weak seeds, never exposes the seed', async () => {
  const a = deriveKey(SEED, 'k'), b = deriveKey(SEED, 'k');
  assert.deepEqual(a.publicJwk, b.publicJwk);
  assert.notDeepEqual(deriveKey(SEED.replace('a3', 'b3'), 'k').publicJwk, a.publicJwk);
  const sig = await a.signer.sign(Buffer.from('x'));
  assert.ok(Buffer.isBuffer(sig) && sig.length === 64);
  for (const s of [undefined, '${{secret(64,"0123456789abcdef")}}', 'short', 'a'.repeat(64)]) assert.ok(seedProblem(s));
  const k = keyFromEnv({ ONE_THINK_KEY_SEED: '${{secret()}}' + 'x'.repeat(50) });
  assert.equal(k.ok, false);
  assert.ok(!JSON.stringify(keyFromEnv(ENV)).includes(SEED));
});
