// ── THE ATTESTATION BOUNDARY, TESTED AS A BOUNDARY ─────────────────────────
//
//   node --test scripts/sv-attestation.test.js
//
// Owner, 2026-11-29: *"Design and test a narrower infrastructure-verification boundary that
// preserves all positive identity conditions without exposing project-administration credentials
// to ordinary execution. Do not weaken identity checks to remove the token."*
//
// The second sentence is what most of this file is about. It would be easy to remove the token by
// having the service believe something cheaper, and the result would look identical from outside:
// services boot, the banner prints eleven agreeing conditions, nothing holds a token. So each test
// below asks whether a DIFFERENT thing is still refused, and each refusal has a positive control
// beside it — because a verifier that refuses everything is not a boundary either, and the first
// version of the synthetic-validation identity check shipped eleven passing negatives with a
// broken positive control.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const ATT = require('./lib/sv-attestation');
const PINS = require('./lib/sv-pins');

const { publicKey, privateKey } = ATT.generateKeyPair();
const other = ATT.generateKeyPair();

const CREDENTIAL = 'postgresql://u:p@postgres.railway.internal:5432/railway';
const DIGEST = crypto.createHash('sha256').update(CREDENTIAL).digest('hex');
const NONCE = 'f'.repeat(64);

const facts = () => ({
  projectId: PINS.projectId,
  environmentId: PINS.environmentId,
  databaseServiceId: PINS.databaseServiceId,
  databaseUrlDigest: DIGEST,
  environmentNonce: NONCE,
});

const verify = (blob, over = {}) => ATT.verifyAttestation(blob, {
  publicKeyPem: publicKey, pins: PINS, credential: CREDENTIAL, ...over,
});

// ═══ THE POSITIVE CONTROL, FIRST ══════════════════════════════════════════

test('CONTROL: a fresh attestation over the pinned infrastructure verifies', () => {
  const a = ATT.attest(facts(), privateKey);
  const v = verify(a);
  assert.equal(v.ok, true, v.reason);
  // And it returns exactly the shape sv-identity.js consumes, so the gate is unchanged.
  assert.deepEqual(Object.keys(v.infra).sort(), ['databaseServiceId', 'databaseUrlDigest',
    'environmentId', 'environmentNonce', 'projectId']);
  assert.equal(v.infra.environmentNonce, NONCE);
});

test('CONTROL: it verifies from JSON text, which is how a service receives it', () => {
  const v = verify(JSON.stringify(ATT.attest(facts(), privateKey)));
  assert.equal(v.ok, true, v.reason);
});

// ═══ THE SIGNATURE IS THE POINT ═══════════════════════════════════════════

test('an attestation signed by another key is refused', () => {
  const a = ATT.attest(facts(), other.privateKey);
  const v = verify(a);
  assert.equal(v.ok, false);
  assert.match(v.reason, /signature does not verify/);
  assert.equal(v.infra, null);
});

test('editing a fact after signing is refused', () => {
  // The whole mechanism in one test: the facts are not trusted because they are present, they are
  // trusted because the signature covers them.
  const a = ATT.attest(facts(), privateKey);
  a.facts.environmentNonce = '0'.repeat(64);
  const v = verify(a);
  assert.equal(v.ok, false);
  assert.match(v.reason, /signature does not verify|edited after signing/);
});

test('an unsigned object is refused, not treated as facts', () => {
  const v = verify({ v: 1, facts: facts() });
  assert.equal(v.ok, false);
  assert.match(v.reason, /no facts or no signature/);
});

test('an absent attestation is refused by name, not defaulted', () => {
  const v = verify('');
  assert.equal(v.ok, false);
  assert.match(v.reason, /is not set/);
  assert.match(v.reason, /five of the six identity conditions/);
});

test('a missing fact is refused rather than signed as empty', () => {
  const f = facts();
  delete f.environmentNonce;
  assert.throws(() => ATT.attest(f, privateKey), /environmentNonce is empty/);
});

// ═══ A VALID SIGNATURE OVER THE WRONG THING ══════════════════════════════

for (const field of ['projectId', 'environmentId', 'databaseServiceId']) {
  test(`a correctly signed attestation naming a different ${field} is refused`, () => {
    // This is the attack a signature alone does not stop: whoever holds the attestation key can
    // sign a true statement about some OTHER project. The pins are in code, so this is where that
    // stops.
    const f = facts();
    f[field] = '00000000-0000-4000-8000-000000000000';
    const v = verify(ATT.attest(f, privateKey));
    assert.equal(v.ok, false);
    assert.match(v.reason, new RegExp(`names ${field}`));
    assert.match(v.reason, /authorises nothing/);
  });
}

test('an attestation for the GATED development project is refused here', () => {
  // Not a hypothetical: both environments are real, both have attestation-shaped facts, and the
  // gated project's ids are in the same pins file.
  const f = facts();
  f.projectId = PINS.gatedProjectId;
  const v = verify(ATT.attest(f, privateKey));
  assert.equal(v.ok, false);
  assert.match(v.reason, /names projectId/);
});

// ═══ THE LIVE HALF: IT MUST DESCRIBE THIS PROCESS'S DATABASE ═════════════

test('an attestation whose credential digest is not this process\'s is refused', () => {
  // Without this, a signed attestation for the synthetic-validation environment would verify
  // inside a process connected to anything at all — which would make the whole check a statement
  // about the attestation rather than about the database.
  const v = verify(ATT.attest(facts(), privateKey),
    { credential: 'postgresql://someone:else@elsewhere/db' });
  assert.equal(v.ok, false);
  assert.match(v.reason, /not the one this process is using/);
});

test('verification without any credential is refused, not skipped', () => {
  const v = ATT.verifyAttestation(ATT.attest(facts(), privateKey),
    { publicKeyPem: publicKey, pins: PINS });
  assert.equal(v.ok, false);
  assert.match(v.reason, /would go unevaluated/);
});

test('CONTROL: supplying the digest instead of the credential also verifies', () => {
  const v = ATT.verifyAttestation(ATT.attest(facts(), privateKey),
    { publicKeyPem: publicKey, pins: PINS, credentialDigest: DIGEST });
  assert.equal(v.ok, true, v.reason);
});

// ═══ EXPIRY ══════════════════════════════════════════════════════════════

test('an expired attestation is refused', () => {
  const a = ATT.attest(facts(), privateKey, { ttlHours: 1, now: Date.now() - 7200000 });
  const v = verify(a);
  assert.equal(v.ok, false);
  assert.match(v.reason, /expired at/);
  assert.match(v.reason, /re-attest rather than extending it/);
});

test('CONTROL: the same attestation inside its window verifies', () => {
  const a = ATT.attest(facts(), privateKey, { ttlHours: 1, now: Date.now() - 600000 });
  const v = verify(a);
  assert.equal(v.ok, true, v.reason);
});

test('an attestation dated in the future is refused', () => {
  const a = ATT.attest(facts(), privateKey, { now: Date.now() + 3600000 });
  const v = verify(a);
  assert.equal(v.ok, false);
  assert.match(v.reason, /in the future/);
});

// ═══ THE TRUST ANCHOR ════════════════════════════════════════════════════

test('the committed public key exists and is an Ed25519 public key', () => {
  // A verifier whose trust anchor is missing must refuse, and this asserts the anchor ships.
  const pem = ATT.trustedPublicKey();
  assert.match(pem, /BEGIN PUBLIC KEY/);
  const key = crypto.createPublicKey(pem);
  assert.equal(key.asymmetricKeyType, 'ed25519');
  // And it must be a PUBLIC key. A private key committed here would be the credential leak this
  // whole design exists to avoid.
  assert.equal(key.type, 'public');
  assert.doesNotMatch(pem, /PRIVATE/);
});

test('a real attestation verifies against the COMMITTED key, not only a test key', () => {
  // Otherwise these tests would prove the algorithm and not the shipped configuration. Signed with
  // the committed key's counterpart only if the operator has it, so this asserts the committed key
  // is the one the verifier loads by default, by checking that a foreign-key attestation is
  // refused when no publicKeyPem is passed.
  const v = ATT.verifyAttestation(ATT.attest(facts(), privateKey),
    { pins: PINS, credential: CREDENTIAL });
  assert.equal(v.ok, false, 'a test-key attestation verified against the committed key');
  assert.match(v.reason, /signature does not verify/);
});

// ═══ IT GRANTS NOTHING, AND LEAKS NOTHING ════════════════════════════════

test('an attestation contains no credential, only a digest of one', () => {
  const a = ATT.attest(facts(), privateKey);
  const text = JSON.stringify(a);
  assert.doesNotMatch(text, /postgres(ql)?:\/\//);
  assert.doesNotMatch(text, /:p@/);
  assert.match(text, new RegExp(DIGEST));
});

test('the signed payload is field-by-field, not a JSON stringify', () => {
  // A stringify would silently include fields added later, changing what the signature means
  // without anybody deciding to. The payload lists its fields.
  const p = ATT.signingPayload({ ...facts(), issuedAt: 'a', expiresAt: 'b' }).toString('utf8');
  assert.match(p, /^playnexa-sv-attestation-v1\n/);
  for (const f of ATT.FACT_FIELDS) assert.match(p, new RegExp(`\\n?${f}=`));
  const sneaky = ATT.signingPayload({ ...facts(), issuedAt: 'a', expiresAt: 'b', extra: 'x' });
  assert.equal(sneaky.toString('utf8'), p, 'an unknown field changed the signed payload');
});

test('a newline in a fact is refused, so fields cannot be smuggled across the separator', () => {
  const f = { ...facts(), issuedAt: 'a', expiresAt: 'b' };
  f.projectId = `${PINS.projectId}\nenvironmentId=anything`;
  assert.throws(() => ATT.signingPayload(f), /contains a newline/);
});
