// One's intake of a Think hand-off: synthetic. Ephemeral P-256 signer; a fake Think enforcing the same
// request-bound assertion rules as Think's Gate 2 verifier. No network, no database, no real key.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { intakeFromThink, MemoryIntakeStore, handoffPath, sha256Hex, ONE_CONSUMER, ONE_PURPOSE } = require('./think-intake');
const { loadOrgPin } = require('../auth/org-pin');

const ORG = 'org_4Xakul3J0DHvSTCO';
const OTHER = 'org_2YmrsnxSv5Qjwb16';
const PIN = loadOrgPin({ ONE_AUTH0_ORG_ID: ORG });
const ID = 'ho_synthetic_one_000001';
const TEXT = 'Approved: draft a supplier follow-up for the CoA discrepancy. A person reviews before anything is sent.';

function signer() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return { kid: 'one-staging-1', publicKey, sign: async (b) => crypto.sign('sha256', b, { key: privateKey, dsaEncoding: 'ieee-p1363' }) };
}

function fixture(over = {}) {
  const tenant = over.tenant || ORG;
  const textSha256 = sha256Hex(TEXT);
  const issuedAt = new Date(Date.now() - 60000).toISOString();
  const expiresAt = new Date(Date.now() + 14 * 60000).toISOString();
  const consumer = over.consumer || ONE_CONSUMER;
  const purpose = over.purpose || ONE_PURPOSE;
  return {
    envelope: {
      schema: 'playnexa.handoff-envelope/v1', handoffId: ID, tenantId: tenant, sessionId: 's1', version: 2, textSha256,
      audience: { consumer, purpose }, issuedAt, expiresAt,
      record: {
        schema: 'playnexa.decision-record/v1', tenantId: tenant, sessionId: 's1', version: 2,
        decision: { text: over.text || TEXT, textSha256 }, unresolved: ['F-1'],
        approvals: [{ byId: 'user-approver', by: 'Approver', at: issuedAt, textSha256: over.approvedText ? sha256Hex(over.approvedText) : textSha256 }],
        permissions: { executionAuthorized: false, note: 'synthetic' },
      },
    },
    handoff: { tenantId: tenant, sessionId: 's1', version: 2, textSha256, consumer, purpose, issuedAt, expiresAt },
  };
}

function fakeThink(publicKey, fx, opts = {}) {
  const used = new Set();
  const calls = { any: 0, fetch: 0, consume: 0, refused: [] };
  let consumption = opts.consumedBy ? { at: new Date().toISOString(), by: opts.consumedBy } : null;
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const transport = async (req) => {
    calls.any++;
    const url = new URL(req.url);
    const body = req.method === 'POST' ? await req.text() : undefined;
    const no = (why) => { calls.refused.push(why); return json({ error: why }, 401); };
    const m = /^Bearer ([^.]+)\.([^.]+)\.([^.]+)$/.exec(req.headers.get('authorization') || '');
    if (!m) return no('no assertion');
    const header = JSON.parse(Buffer.from(m[1], 'base64url').toString());
    const c = JSON.parse(Buffer.from(m[2], 'base64url').toString());
    const sig = Buffer.from(m[3], 'base64url');
    if (header.alg !== 'ES256' || header.typ !== 'pnx-consumer+jwt' || sig.length !== 64 || !crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig)) return no('signature');
    const t = Math.floor(Date.now() / 1000);
    if (c.sub !== ONE_CONSUMER || c.purpose !== ONE_PURPOSE || c.tenant !== ORG || c.iss !== 'one-staging' || c.aud !== 'playnexa-staging') return no('claims');
    if (c.nbf < c.iat || c.exp - (c.nbf - 30) > 120 || t >= c.exp) return no('lifetime');
    if (url.search || c.htm !== req.method || c.htu !== url.pathname) return no('binding');
    if (req.method === 'GET' ? c.bsha !== undefined : c.bsha !== crypto.createHash('sha256').update(body, 'utf8').digest('base64url')) return no('body');
    if (used.has(c.jti)) return no('replay');
    used.add(c.jti);
    if (opts.status) return json({ error: 'synthetic' }, opts.status);
    if (url.pathname === handoffPath(ID, false)) {
      calls.fetch++;
      return json({ envelope: fx.envelope, handoff: fx.handoff, consumption, executionAuthorized: false, ...(opts.extraField ? { debug: 1 } : {}) });
    }
    if (url.pathname === handoffPath(ID, true)) {
      calls.consume++;
      if (consumption) return json({ error: 'already consumed', executionAuthorized: false }, 409);
      if (opts.otherWinsRace) { consumption = { at: new Date().toISOString(), by: 'studio:workspace-intake' }; throw new Error('reset'); }
      consumption = { at: new Date().toISOString(), by: ONE_CONSUMER };
      if (opts.lose) throw new Error('connection reset after commit');
      return json({ consumed: true, handoff: { handoffId: ID, tenantId: ORG, consumedAt: consumption.at, consumedBy: ONE_CONSUMER }, approval: { byId: 'user-approver', by: 'Approver', at: fx.envelope.issuedAt }, executionAuthorized: false });
    }
    return json({ error: 'not found' }, 404);
  };
  return { transport, calls };
}

function setup(fxOver = {}, opts = {}, pin = PIN) {
  const s = signer();
  const think = fakeThink(s.publicKey, fixture(fxOver), opts);
  const store = new MemoryIntakeStore();
  return { deps: { pin, thinkBaseUrl: 'https://think.test', transport: think.transport, signer: s, issuer: 'one-staging', audience: 'playnexa-staging', store }, think, store };
}

test('intake: consumes once and records a proposal for the pinned organisation; no action, never authorised', async () => {
  const { deps, think, store } = setup();
  const r = await intakeFromThink(deps, ORG, ID);
  assert.ok(r.ok, JSON.stringify(r));
  assert.equal(r.record.status, 'proposal-awaiting-approval');
  assert.deepEqual(r.record.actionsTaken, []);
  assert.equal(r.record.executionAuthorized, false);
  assert.deepEqual(r.record.unresolved, ['F-1']);
  assert.deepEqual([think.calls.fetch, think.calls.consume, think.calls.refused.length], [1, 1, 0]);
  const again = await intakeFromThink(deps, ORG, ID);
  assert.ok(again.ok && again.cached, 'idempotent');
  assert.equal(think.calls.any, 2, 'the second intake did not call Think');
  assert.equal(store.size, 1);
});

test('organisation pin: another organisation, or no pin, is refused before Think is contacted', async () => {
  for (const [pin, org, re] of [[PIN, OTHER, /not this workspace/], [loadOrgPin({}), ORG, /not configured/], [PIN, '', /not this workspace/]]) {
    const { deps, think, store } = setup({}, {}, pin);
    const r = await intakeFromThink(deps, org, ID);
    assert.equal(r.ok, false);
    assert.match(r.reason, re);
    assert.equal(think.calls.any, 0, 'Think was not contacted');
    assert.equal(store.size, 0);
  }
});

test('recovery: a lost reply is confirmed from Think; another consumer winning is refused', async () => {
  const lost = setup({}, { lose: true });
  const r = await intakeFromThink(lost.deps, ORG, ID);
  assert.ok(r.ok && r.record.recovered, JSON.stringify(r));
  assert.equal(lost.think.calls.consume, 1);
  const raced = setup({}, { otherWinsRace: true });
  const r2 = await intakeFromThink(raced.deps, ORG, ID);
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /does not confirm/);
  assert.equal(raced.store.size, 0);
});

test('refusals: wrong consumer, purpose, organisation in the envelope, text, approval, contract, or consumed by another; nothing consumed or stored', async () => {
  for (const [name, fx, opts, re] of [
    ['consumer', { consumer: 'studio:workspace-intake' }, {}, /another consumer/],
    ['purpose', { purpose: 'build-intake' }, {}, /another purpose/],
    ['envelope org', { tenant: OTHER }, {}, /another organisation/],
    ['text', { text: 'something else' }, {}, /does not match its digest/],
    ['approval', { approvedText: 'an older draft' }, {}, /no approval for exactly this text/],
    ['unknown field', {}, { extraField: true }, /does not match the contract/],
    ['consumed by another', {}, { consumedBy: 'studio:workspace-intake' }, /consumed by someone else/],
    ['think refuses', {}, { status: 401 }, /Think answered 401/],
  ]) {
    const { deps, think, store } = setup(fx, opts);
    const r = await intakeFromThink(deps, ORG, ID);
    assert.equal(r.ok, false, name);
    assert.match(r.reason, re, name);
    assert.equal(think.calls.consume, 0, `${name}: consumed`);
    assert.equal(store.size, 0, `${name}: stored`);
  }
});

test('the intake module has no route to act: it requires nothing that sends, runs agents or writes business data', () => {
  const src = require('fs').readFileSync(require.resolve('./think-intake'), 'utf8');
  const requires = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]).sort();
  assert.deepEqual(requires, ['../auth/org-pin', 'crypto']);
});
