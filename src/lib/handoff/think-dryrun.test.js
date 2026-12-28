// One's receipt to Think and its dry run of a proposal: synthetic, no network, no database, no real key.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { dryRun, BLOCKED } = require('./think-dryrun');
const { sendReceipt, receiptPath, proposalRef } = require('./think-receipt');
const { loadOrgPin } = require('../auth/org-pin');

const ORG = 'org_4Xakul3J0DHvSTCO';
const PIN = loadOrgPin({ ONE_AUTH0_ORG_ID: ORG });
const TEXT = 'Approved: draft a supplier follow-up for the CoA discrepancy. A person reviews before anything is sent.';
const rec = Object.freeze({
  tenantId: ORG, consumer: 'one:operations-intake', purpose: 'operations-intake', handoffId: 'ho_one_1', sessionId: 's1', version: 1,
  textSha256: crypto.createHash('sha256').update(TEXT).digest('hex'), decisionText: TEXT, unresolved: ['Which supplier contact?'], approvedById: 'auth0|a',
  thinkConsumedAt: '2026-12-28T00:00:00.000Z', recovered: false, status: 'proposal-awaiting-approval', actionsTaken: [], executionAuthorized: false,
});
const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const signer = { kid: 'one-staging-1', sign: async (b) => crypto.sign('sha256', b, { key: privateKey, dsaEncoding: 'ieee-p1363' }) };
function deps(status = 201) {
  const seen = [];
  return { seen, d: { thinkBaseUrl: 'https://think.test', issuer: 'one-staging', audience: 'playnexa-staging', signer, now: () => Date.now(),
    transport: async (req) => { seen.push({ req, body: await req.clone().text() }); return new Response('{}', { status }); } } };
}
const claimsOf = (req) => JSON.parse(Buffer.from(req.headers.get('authorization').split('.')[1], 'base64url').toString());

test('dry run: plans only items awaiting a person, carries open points forward, takes no action', () => {
  const r = dryRun(PIN, rec);
  assert.equal(r.ok, true);
  assert.deepEqual(r.actionsTaken, []);
  assert.equal(r.executionAuthorized, false);
  assert.equal(r.sideEffects, 0);
  assert.ok(r.wouldCreate.every((x) => /^awaiting-/.test(x.status)), 'every planned item waits for a person');
  assert.ok(r.wouldCreate.some((x) => x.type === 'question' && x.text === 'Which supplier contact?'), 'open points are carried forward');
});

test('dry run: sending, deploying, purchasing, paying, signing, supplier approval and regulatory decisions are blocked, never planned', () => {
  const cases = {
    'send-message': 'Email the supplier the corrective action today.',
    deploy: 'Deploy the new intake form to production.',
    purchase: 'Purchase 20 kg of the replacement API.',
    payment: 'Pay the outstanding invoice.',
    sign: 'Sign the quality agreement.',
    'supplier-quality-approval': 'Approve the supplier batch after the CoA check.',
    'regulatory-decision': 'Decide whether to file the FDA submission.',
  };
  for (const [kind, text] of Object.entries(cases)) {
    const r = dryRun(PIN, { ...rec, decisionText: text });
    assert.ok(r.blocked.some((b) => b.kind === kind), `${kind} must be blocked for: ${text}`);
    assert.ok(r.wouldCreate.every((x) => x.status.startsWith('awaiting-')), `${kind}: nothing planned runs by itself`);
    assert.deepEqual(r.actionsTaken, []);
  }
  assert.equal(BLOCKED.length, Object.keys(cases).length, 'every blocked kind has a case');
});

test('dry run: a record from another organisation, without a pin, or claiming execution is refused', () => {
  assert.equal(dryRun(PIN, { ...rec, tenantId: 'org_2YmrsnxSv5Qjwb16' }).ok, false);
  assert.equal(dryRun(loadOrgPin({}), rec).ok, false);
  assert.equal(dryRun(PIN, { ...rec, executionAuthorized: true }).ok, false);
  assert.equal(dryRun(PIN, { ...rec, actionsTaken: ['sent'] }).ok, false);
  assert.equal(dryRun(PIN, { ...rec, consumer: 'studio:workspace-intake' }).ok, false);
});

test('receipt: request-bound POST to the receipt path, reference + digest only, no decision text', async () => {
  const { d, seen } = deps();
  assert.deepEqual(await sendReceipt(d, rec), { ok: true, repeated: false });
  const { req, body } = seen[0];
  assert.equal(new URL(req.url).pathname, receiptPath('ho_one_1'));
  const b = JSON.parse(body);
  assert.deepEqual(Object.keys(b).sort(), ['actionsTaken', 'executionAuthorized', 'proposalRef', 'proposalSha256', 'status']);
  assert.equal(b.proposalRef, proposalRef(rec));
  assert.ok(!body.includes(TEXT) && !body.includes('supplier contact'), 'no content in the receipt');
  const c = claimsOf(req);
  assert.equal(c.htu, receiptPath('ho_one_1'));
  assert.equal(c.bsha, crypto.createHash('sha256').update(body, 'utf8').digest('base64url'));
});

test('receipt: a decline sends only a reason code; a record claiming execution sends nothing', async () => {
  const a = deps();
  assert.equal((await sendReceipt(a.d, rec, 'insufficient-information')).ok, true);
  assert.deepEqual(JSON.parse(a.seen[0].body), { status: 'declined', reason: 'insufficient-information', actionsTaken: [], executionAuthorized: false });
  const b = deps();
  assert.equal((await sendReceipt(b.d, { ...rec, executionAuthorized: true })).ok, false);
  assert.equal(b.seen.length, 0);
});
