// PlaybookOS (PLAYNEXA One) — One's signing key for PLAYNEXA hand-offs, derived from a platform-generated
// seed that no person sees (Railway `${{secret(64,"0123456789abcdef")}}`, sealed). HKDF-SHA256 gives a P-256
// scalar, so the same seed gives the same key across restarts. Only the PUBLIC half is ever published.
//
// Refuses rather than guessing: a missing, short or unevaluated-template seed yields no key, because a key
// derived from the literal text "${{secret()}}" is a key anyone could recompute. Never throws from keyFromEnv,
// and never returns or logs the seed.
'use strict';
const crypto = require('crypto');

const SEED_ENV = 'ONE_THINK_KEY_SEED';
const KID_ENV = 'ONE_THINK_KEY_ID';
const N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551'); // P-256 order
const INFO = 'playnexa-one/think-handoff-signing/v1';

function seedProblem(seed) {
  if (!seed) return `${SEED_ENV} is not set`;
  if (seed.includes('${{') || seed.includes('}}')) return `${SEED_ENV} holds unevaluated template text`;
  if (seed.length < 43) return `${SEED_ENV} is too short (needs at least 256 bits)`;
  if (new Set(seed).size < 10) return `${SEED_ENV} has too little variety to be random`;
  return null;
}

function deriveKey(seed, kid) {
  const p = seedProblem(seed);
  if (p) throw new Error(p);
  const okm = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(seed, 'utf8'), Buffer.alloc(0), INFO, 48));
  const d = (BigInt('0x' + okm.toString('hex')) % (N - 1n)) + 1n;
  const dBuf = Buffer.from(d.toString(16).padStart(64, '0'), 'hex');
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(dBuf);
  const pub = ecdh.getPublicKey();
  const x = pub.subarray(1, 33).toString('base64url');
  const y = pub.subarray(33, 65).toString('base64url');
  const privateKey = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x, y, d: dBuf.toString('base64url') }, format: 'jwk' });
  return {
    kid,
    publicJwk: { kty: 'EC', crv: 'P-256', x, y },
    signer: { kid, sign: async (data) => crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' }) },
  };
}

function keyFromEnv(env = process.env) {
  const p = seedProblem(env[SEED_ENV]);
  if (p) return { ok: false, reason: p };
  const kid = env[KID_ENV] || 'one-staging-1';
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(kid)) return { ok: false, reason: `${KID_ENV} is not a valid key id` };
  try { return { ok: true, key: deriveKey(env[SEED_ENV], kid) }; } catch { return { ok: false, reason: 'the signing key could not be derived' }; }
}

module.exports = { SEED_ENV, KID_ENV, seedProblem, deriveKey, keyFromEnv };
