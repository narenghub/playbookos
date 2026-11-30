// ── INFRASTRUCTURE FACTS, ATTESTED RATHER THAN FETCHED ─────────────────────
//
// Owner, 2026-11-29: *"The Railway project token in the API and scheduler is an outstanding
// security concern. Removing it from process.env alone is not sufficient. Design and test a
// narrower infrastructure-verification boundary that preserves all positive identity conditions
// without exposing project-administration credentials to ordinary execution. Do not weaken
// identity checks to remove the token."*
//
// ── THE PROBLEM, STATED EXACTLY ─────────────────────────────────────────────
//
// Five of the six synthetic-validation identity conditions are facts only Railway can report: the
// project id, the environment id, the database service id, the digest of the credential Railway
// issues for that service, and the environment nonce. The API and the scheduler were fetching them
// themselves, which meant each held `RAILWAY_TOKEN` — a credential that can create services, read
// and write every variable in the project, and delete things. Ordinary request handling and
// ordinary cron work ran in a process holding it. Deleting it from `process.env` after boot would
// narrow the window and not the credential: it is still delivered to the container, still in the
// deploy configuration, still readable by anything that runs before the delete.
//
// ── THE BOUNDARY ────────────────────────────────────────────────────────────
//
// Split the one operation into two with different privileges.
//
//   ATTESTING — needs the project token. Runs as a deliberate operator step, outside any
//   long-lived service, from a machine that already has the token. It queries Railway for the five
//   facts and signs them with an Ed25519 key. The signed statement is not secret: it is a public
//   claim about ids and digests, and publishing it reveals nothing a reader could use.
//
//   VERIFYING — needs no project token at all. The service checks the signature against a public
//   key COMMITTED TO THIS REPOSITORY, then checks the attested facts against its pins, then checks
//   two things against reality it can reach by itself:
//
//     • the attested credential digest must equal the digest of the DATABASE_URL this process is
//       actually using — so a valid attestation for environment A cannot authorise a process
//       connected to environment B;
//     • the attested environment nonce must equal the nonce in the marker row of the database it
//       is connected to — so an attestation cannot be paired with a different database.
//
//   Those two are live, local and unforgeable without the database credential. The other three are
//   vouched for by a signature from a process that did hold the token.
//
// ── WHAT THIS IS AND IS NOT ─────────────────────────────────────────────────
//
// It is not a weakening dressed up as a redesign, and the test for that is explicit: every
// condition that previously had to agree still has to agree, and `sv-identity.js` is UNCHANGED —
// it receives the same `infra` shape it always did. What changed is who obtained it and with what
// privilege. A caller that supplies `infra` from an unverified source is not reaching a weaker
// gate; it is simply not able to produce one, because this module is the only thing that builds
// that shape without a token and it refuses to build it from anything unsigned.
//
// It is also not a bearer token. An attestation grants nothing. If one leaks, the holder learns
// three uuids and two digests, and can use it only against a process already connected to that
// exact database.
//
// ── WHY THE PUBLIC KEY IS IN THE REPOSITORY AND NOT IN A VARIABLE ──────────
//
// A verifier that reads its trust anchor from configuration can be re-pointed by whoever controls
// configuration — which is the same person the attestation is meant to constrain. In the
// repository it is covered by the committed approval record and by the artifact digest the process
// measures of its own files, so changing it is a commit, reviewable, and visible in the digest.
//
// ── EXPIRY, AND WHY IT IS SHORT ─────────────────────────────────────────────
//
// An attestation says what Railway reported at a moment. Infrastructure changes: a database can be
// re-provisioned and reissue credentials, an environment can be deleted and recreated. A statement
// with no expiry would still verify long after it stopped being true. So each carries `expiresAt`,
// and a service refuses an expired one rather than treating age as a detail. Re-attesting is one
// operator command; a stale attestation stops a restart, which is the correct direction for this
// to fail.

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Where the trusted public key lives. Committed, so changing it is a reviewable commit. */
const PUBLIC_KEY_PATH = 'docs/office/sv-attestation-key.pub';

// ── SIGNING IDENTITIES THAT MAY NEVER BE TRUSTED AGAIN ─────────────────────
//
// Owner, 2026-11-29: a key replacement must come *"with verified trust-anchor replacement and
// rejection of the old signing identity."*
//
// Replacing the committed file is most of that: the verifier reads one anchor and a different one
// no longer matches. But "the old key is no longer the anchor" and "the old key is rejected" are
// different statements, and only the second survives somebody restoring a file from history,
// cherry-picking an old commit, or copying the wrong `.pub` back into place during an incident at
// two in the morning.
//
// So the fingerprints of retired signing identities are listed here, and `trustedPublicKey`
// refuses to load an anchor that matches one — whatever the file says. A revoked key cannot be
// reinstated by editing a file; it takes editing this list, which is a different and more visible
// act.
//
// `bed81f5ffd69ae4e` is the first attestation key. Its private half was generated inside an
// execution container and lost when that container was replaced on 2026-11-30, so no attestation
// can ever be signed with it again by anyone who should be signing one. A key whose private half
// is in unknown hands — or in nobody's — is exactly what this list is for.
//
// `1cbffca8774d0790` is its replacement, generated in the same container and destroyed hours later
// when the owner disapproved keeping a signing key on a volume that ignores `chmod`. Nothing can
// sign for it either, and it never signed anything that was deployed — it is listed because the
// alternative is a public key sitting in git history with no recorded status, which is precisely
// what somebody restores during an incident on the reasonable assumption that a committed anchor
// was once valid.
const REVOKED_KEY_FINGERPRINTS = Object.freeze([
  'bed81f5ffd69ae4e',
  '1cbffca8774d0790',
]);

/** sha256 of the PEM, abbreviated the way the keygen and this list write it. */
function keyFingerprint(pem) {
  return crypto.createHash('sha256').update(String(pem)).digest('hex').slice(0, 16);
}

/** The variable a service reads its attestation from. Not a secret; see the header. */
const ATTESTATION_VARIABLE = 'PLAYNEXA_SV_ATTESTATION';

/** Facts an attestation carries, in the order they are signed. */
const FACT_FIELDS = Object.freeze([
  'projectId', 'environmentId', 'databaseServiceId',
  'databaseUrlDigest', 'environmentNonce', 'issuedAt', 'expiresAt',
]);

const DEFAULT_TTL_HOURS = 24 * 14;

/**
 * The exact bytes that get signed. Canonical and explicit: a JSON stringify of the whole object
 * would include fields added later and change the signature's meaning without anybody noticing,
 * and would depend on key order. This lists the fields, in order, separated by a character that
 * cannot appear in any of them.
 */
function signingPayload(facts) {
  const parts = FACT_FIELDS.map((f) => {
    const v = facts[f];
    if (v === null || v === undefined || v === '') {
      throw new Error(`attestation field ${f} is empty — an attestation with a missing fact is not `
        + 'a weaker attestation, it is a different statement');
    }
    const s = String(v);
    if (s.includes('\n')) throw new Error(`attestation field ${f} contains a newline`);
    return `${f}=${s}`;
  });
  return Buffer.from(`playnexa-sv-attestation-v1\n${parts.join('\n')}\n`, 'utf8');
}

/** @returns {{publicKey:string, privateKey:string}} a fresh Ed25519 pair, PEM encoded. */
function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

/**
 * Sign the five infrastructure facts. Called only by the operator step that holds the project
 * token; nothing in a long-lived service calls this.
 */
function attest(facts, privateKeyPem, { ttlHours = DEFAULT_TTL_HOURS, now = Date.now() } = {}) {
  const full = {
    ...facts,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlHours * 3600 * 1000).toISOString(),
  };
  const payload = signingPayload(full);
  const signature = crypto.sign(null, payload, privateKeyPem).toString('base64');
  return { v: 1, facts: Object.fromEntries(FACT_FIELDS.map((f) => [f, String(full[f])])), signature };
}

/** The committed public key, read from disk. */
function trustedPublicKey(gitRoot = path.join(__dirname, '..', '..'),
  { revoked = REVOKED_KEY_FINGERPRINTS } = {}) {
  const p = path.join(gitRoot, PUBLIC_KEY_PATH);
  if (!fs.existsSync(p)) {
    throw new Error(`the trusted attestation key is missing at ${PUBLIC_KEY_PATH}. Without it `
      + 'nothing can be verified, and treating that as "no attestation required" would be the '
      + 'bypass this design exists to remove');
  }
  const pem = fs.readFileSync(p, 'utf8');
  const fp = keyFingerprint(pem);
  if (revoked.includes(fp)) {
    throw new Error(`the key committed at ${PUBLIC_KEY_PATH} is a REVOKED signing identity `
      + `(sha256:${fp}…). It is refused however it got there — restoring a file from history or `
      + 'copying the wrong .pub back during an incident must not reinstate a retired key. Generate '
      + 'a new pair with scripts/sv-attestation-keygen.js, commit its public half, and write a '
      + 'fresh attestation.');
  }
  return pem;
}

/**
 * Verify an attestation and return the `infra` shape `sv-identity.js` expects.
 *
 * Every refusal is named. `ok:false` is never accompanied by a usable `infra`, so a caller that
 * ignores `ok` gets nothing it can pass to the gate.
 *
 * @param {string|object} blob            the attestation, as JSON text or parsed
 * @param {object}  o
 * @param {string}  o.publicKeyPem        trust anchor; defaults to the committed key
 * @param {object}  o.pins                scripts/lib/sv-pins.js
 * @param {string}  o.credential          this process's own DATABASE_URL
 * @param {string}  o.credentialDigest    its digest, if already computed
 * @param {number}  o.now                 for tests
 */
function verifyAttestation(blob, {
  publicKeyPem = null, pins, credential = null, credentialDigest = null, now = Date.now(),
} = {}) {
  const refuse = (reason) => ({ ok: false, reason, infra: null });

  let parsed = blob;
  if (typeof blob === 'string') {
    if (!blob.trim()) {
      return refuse(`${ATTESTATION_VARIABLE} is not set. The five infrastructure facts cannot be `
        + 'established without either a project token or an attestation, and proceeding without '
        + 'them would leave five of the six identity conditions unevaluated');
    }
    try { parsed = JSON.parse(blob); } catch (e) {
      return refuse(`the attestation is not JSON: ${String(e.message).slice(0, 120)}`);
    }
  }
  if (!parsed || typeof parsed !== 'object') return refuse('the attestation is not an object');
  if (Number(parsed.v) !== 1) return refuse(`unknown attestation version ${parsed.v}`);
  if (!parsed.facts || !parsed.signature) return refuse('the attestation has no facts or no signature');

  let payload;
  try { payload = signingPayload(parsed.facts); } catch (e) {
    return refuse(String(e.message).slice(0, 200));
  }

  let key;
  try { key = publicKeyPem || trustedPublicKey(); } catch (e) {
    return refuse(String(e.message).slice(0, 220));
  }

  let good = false;
  try {
    good = crypto.verify(null, payload, key, Buffer.from(String(parsed.signature), 'base64'));
  } catch (e) {
    return refuse(`the signature could not be checked: ${String(e.message).slice(0, 120)}`);
  }
  if (!good) {
    return refuse('the attestation signature does not verify against the committed public key. '
      + 'Either it was not produced by the holder of the attestation key, or its facts were '
      + 'edited after signing');
  }

  // ── EXPIRY ───────────────────────────────────────────────────────────────
  const expires = Date.parse(parsed.facts.expiresAt);
  const issued = Date.parse(parsed.facts.issuedAt);
  if (!Number.isFinite(expires) || !Number.isFinite(issued)) {
    return refuse('the attestation carries an unparseable issuedAt or expiresAt');
  }
  if (now > expires) {
    return refuse(`the attestation expired at ${parsed.facts.expiresAt}. It states what Railway `
      + 'reported at a moment, and infrastructure changes; re-attest rather than extending it');
  }
  if (issued - now > 5 * 60 * 1000) {
    return refuse(`the attestation is dated ${parsed.facts.issuedAt}, in the future`);
  }

  // ── IT MUST ATTEST THE PINNED INFRASTRUCTURE, NOT SOME INFRASTRUCTURE ────
  //
  // A correctly signed attestation for a DIFFERENT project is still correctly signed. The pins are
  // in code, so this is where a signature stops being sufficient on its own.
  if (!pins) return refuse('verification was called without the pins');
  for (const [field, pinned] of [
    ['projectId', pins.projectId],
    ['environmentId', pins.environmentId],
    ['databaseServiceId', pins.databaseServiceId],
  ]) {
    if (String(parsed.facts[field]) !== String(pinned)) {
      return refuse(`the attestation names ${field} ${parsed.facts[field]}, and the pinned value `
        + `is ${pinned}. A valid signature over the wrong infrastructure authorises nothing`);
    }
  }
  if (String(pins.projectId) === String(pins.refuseProjectId)) {
    return refuse('the pinned project IS the production project');
  }

  // ── AND IT MUST DESCRIBE THE DATABASE THIS PROCESS IS USING ──────────────
  //
  // The live half, and the reason this is not just "trust a signature". Without it, an attestation
  // for the synthetic-validation environment would verify inside a process connected to anything
  // at all.
  const digest = credentialDigest
    || (credential ? crypto.createHash('sha256').update(String(credential)).digest('hex') : null);
  if (!digest) {
    return refuse('no credential was supplied to compare against the attested digest, so the one '
      + 'live condition in this check would go unevaluated');
  }
  if (digest !== String(parsed.facts.databaseUrlDigest)) {
    return refuse('the attested database credential is not the one this process is using '
      + `(attested ${String(parsed.facts.databaseUrlDigest).slice(0, 16)}…, in use `
      + `${digest.slice(0, 16)}…). A signature over another environment\'s facts does not become `
      + 'true by being presented here');
  }

  return {
    ok: true,
    reason: null,
    attestedAt: parsed.facts.issuedAt,
    expiresAt: parsed.facts.expiresAt,
    infra: {
      projectId: String(parsed.facts.projectId),
      environmentId: String(parsed.facts.environmentId),
      databaseServiceId: String(parsed.facts.databaseServiceId),
      databaseUrlDigest: String(parsed.facts.databaseUrlDigest),
      environmentNonce: String(parsed.facts.environmentNonce),
    },
  };
}

// ── WHERE THE SIGNING KEY LIVES: THE OWNER'S KEYCHAIN, NOT A FILE ──────────
//
// Owner, 2026-11-30: *"I do not approve permanently storing the Railway token, transfer private key
// or attestation signing private key in an outputs directory where restrictive filesystem
// permissions cannot be enforced. Use an approved secure credential store, preferably the
// owner-controlled Mac Keychain or equivalent protected storage."*
//
// That is the right call and it corrects a decision of mine. I had put a signing key on a volume
// measured to ignore `chmod`, where a `0600` write lands `0644`. The first signing key died with an
// ephemeral container; the second sat readable in a directory. Neither belongs to this session.
//
// So the key lives in the macOS Keychain under this service name, and these helpers read it there.
// The Keychain is the owner's, protected by the OS, and the private half never becomes a file this
// or any other process can copy. On a machine without `security` these refuse rather than falling
// back to a file, because a silent fallback would reintroduce exactly what was removed.
const KEYCHAIN_SERVICE = 'playnexa-sv-attestation';
const KEYCHAIN_ACCOUNT = 'playnexa';

/** @returns {boolean} is the macOS Keychain usable here? */
function keychainAvailable({ exec = null } = {}) {
  const run = exec || ((args) => require('node:child_process')
    .execFileSync('/usr/bin/security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  if (process.platform !== 'darwin' && !exec) return false;
  try { run(['-h']); return true; } catch { return false; }
}

/**
 * Store the signing key in the Keychain. The PEM is passed on stdin-equivalent (`-w` with the
 * value) and never written to a file by this process.
 */
function keychainStore(privateKeyPem, { exec = null, update = false } = {}) {
  const run = exec || ((args) => require('node:child_process')
    .execFileSync('/usr/bin/security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const args = ['add-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE,
    '-D', 'PlayNexa synthetic-validation attestation signing key',
    '-w', String(privateKeyPem)];
  if (update) args.push('-U');
  run(args);
  return { service: KEYCHAIN_SERVICE, account: KEYCHAIN_ACCOUNT };
}

/** @returns {string} the signing key PEM from the Keychain, or throws with why not. */
function keychainRead({ exec = null } = {}) {
  const run = exec || ((args) => require('node:child_process')
    .execFileSync('/usr/bin/security', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  let out;
  try {
    out = run(['find-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE, '-w']);
  } catch (e) {
    throw new Error(`the attestation signing key is not in the Keychain under service `
      + `"${KEYCHAIN_SERVICE}" (${String(e.message).slice(0, 100)}). Generate it with `
      + 'scripts/sv-attestation-keygen.js --keychain. This does NOT fall back to a file: a silent '
      + 'fallback would reintroduce the unprotected key this store exists to replace.');
  }
  const pem = String(out).trim();
  if (!/BEGIN PRIVATE KEY/.test(pem)) {
    throw new Error('the Keychain item does not contain a PKCS#8 private key');
  }
  return pem;
}

module.exports = {
  PUBLIC_KEY_PATH, ATTESTATION_VARIABLE, FACT_FIELDS, DEFAULT_TTL_HOURS,
  REVOKED_KEY_FINGERPRINTS, keyFingerprint,
  KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, keychainAvailable, keychainStore, keychainRead,
  signingPayload, generateKeyPair, attest, trustedPublicKey, verifyAttestation,
};
