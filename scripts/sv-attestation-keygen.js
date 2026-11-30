#!/usr/bin/env node
// ── GENERATE AN ATTESTATION KEY PAIR, ON A MACHINE THAT PERSISTS ───────────
//
//   node scripts/sv-attestation-keygen.js --out ~/.playnexa/sv-attestation-key.pem
//
//   exit 0 = a pair was written and verified · 2 = refused
//
// ── WHY THIS EXISTS ────────────────────────────────────────────────────────
//
// The first attestation key pair was generated inside my working container and the private half
// lived in its scratchpad. On 2026-11-30 the container was restarted, the scratchpad was emptied,
// and the private key was gone. The consequences were bounded and real: the attestation already
// written to the services stays valid until 2026-12-14, and after that both services refuse to
// boot — correct behaviour, and an outage — because no new attestation can be signed.
//
// A signing key whose only copy is in ephemeral storage is a key with an expiry date nobody chose.
// So this script is for the OWNER to run, on a machine whose disk survives, and it is written so
// the private key never passes through a transcript or a chat message:
//
//   • the private key is written to --out with mode 0600 and is never printed;
//   • the PUBLIC key is printed, because it is public, and it is what gets committed to
//     docs/office/sv-attestation-key.pub;
//   • the pair is verified against itself before either is reported, so a mismatched pair cannot
//     be discovered later by every service refusing to boot at once.
//
// ── WHAT TO DO WITH THE OUTPUT ─────────────────────────────────────────────
//
//   1. keep the file at --out, backed up wherever you keep credentials;
//   2. put the printed public key in docs/office/sv-attestation-key.pub and commit it — the
//      verifier reads its trust anchor from the repository on purpose, so that re-pointing it is a
//      reviewable commit rather than a variable somebody can change;
//   3. run scripts/sv-attest.js --key <that file> --write, which signs the five infrastructure
//      facts and stores the signed statement on the consuming services;
//   4. redeploy those services and read the boot banner: the attestation line must appear and the
//      eleven identity conditions must still agree.
//
// Steps 2 and 3 go together. A committed public key with no matching attestation stored, or an
// attestation signed by a key that is not the committed one, both end with the services refusing
// to boot. That is the right direction to fail, and it is still an outage, so do both.

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ATT = require('./lib/sv-attestation');

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const OUT = arg('out');
const FORCE = argv.includes('--force');
// ── THE OWNER'S KEYCHAIN, NOT A FILE ───────────────────────────────────────
//
// `--keychain` is now the intended path: the private half goes into the macOS Keychain and never
// becomes a file. `--out` remains for a machine without a Keychain, and the permissions it reports
// are measured rather than assumed — see below.
//
// `--write-anchor` writes the PUBLIC half straight into docs/office/sv-attestation-key.pub, so one
// operator session can generate the key, install the trust anchor and sign an attestation without
// a round trip through me for each step.
const KEYCHAIN = argv.includes('--keychain');
const WRITE_ANCHOR = argv.includes('--write-anchor');

const die = (msg, extra) => {
  process.stderr.write(`REFUSED  ${msg}\n`);
  if (extra) process.stderr.write(`         ${extra}\n`);
  process.exit(2);
};

if (!OUT && !KEYCHAIN) {
  die('give --keychain (preferred) or --out <path for the private key>',
    'With --keychain the private half goes into the macOS Keychain and never becomes a file. '
    + 'With --out it is written to that path and never printed.');
}
if (KEYCHAIN && !ATT.keychainAvailable()) {
  die('--keychain was given and the macOS Keychain is not available here.',
    'Run this on the owner\'s Mac. This deliberately does not fall back to a file: a silent '
    + 'fallback would put a signing key back on an unprotected disk.');
}
const abs = OUT
  ? path.resolve(OUT.replace(/^~(?=$|\/)/, process.env.HOME || '~'))
  : null;
if (abs && fs.existsSync(abs) && !FORCE) {
  die(`${abs} already exists.`,
    'Refusing to overwrite a signing key: if it is the live one, overwriting it means every '
    + 'service refuses to boot once the current attestation expires. Pass --force only if you '
    + 'mean to replace it, and expect to re-commit the public key and re-attest.');
}

const { publicKey, privateKey } = ATT.generateKeyPair();

// ── VERIFY THE PAIR BEFORE REPORTING EITHER HALF ──────────────────────────
//
// Cheap here; discovered otherwise by every consuming service refusing at once, after a deploy.
{
  const probe = Buffer.from('playnexa-sv-attestation-keygen-pairing-check');
  const sig = crypto.sign(null, probe, privateKey);
  if (!crypto.verify(null, probe, publicKey, sig)) {
    die('the generated pair does not verify against itself. Nothing was written.');
  }
  const key = crypto.createPublicKey(publicKey);
  if (key.asymmetricKeyType !== 'ed25519' || key.type !== 'public') {
    die(`the generated public key is ${key.asymmetricKeyType}/${key.type}, not ed25519/public.`);
  }
}

let keychain = null;
if (KEYCHAIN) {
  try {
    keychain = ATT.keychainStore(privateKey, { update: FORCE });
  } catch (e) {
    die(`the Keychain refused the key: ${String(e.message).slice(0, 160)}`,
      'If an item already exists under that service, pass --force to replace it.');
  }
} else {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, privateKey, { mode: 0o600 });
}

// ── REPORT THE MODE THAT WAS ACHIEVED, NOT THE ONE THAT WAS REQUESTED ──────
//
// `{ mode: 0o600 }` is a request. Some filesystems ignore it — measured on the container's own
// outputs volume, where a 0600 write lands as 0644 and chmod has no effect. Printing "mode 0600"
// there would be a false assurance about a signing key, which is the worst place for one, so the
// mode is read back from the file and a surprise is called out.
const mode = abs ? (() => {
  try { return (fs.statSync(abs).mode & 0o777).toString(8).padStart(3, '0'); } catch { return '???'; }
})() : null;

const fingerprint = crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16);

console.log('');
console.log('  AN ATTESTATION KEY PAIR WAS GENERATED');
console.log('');
if (keychain) {
  console.log(`    private key   macOS Keychain, service "${keychain.service}", account `
    + `"${keychain.account}" (NOT printed, never written to a file)`);
} else {
  console.log(`    private key   ${abs}   (NOT printed)`);
  if (mode === '600') {
    console.log('    permissions   600 — owner only, as intended');
  } else {
    console.log(`    permissions   ${mode} — NOT 600. This filesystem ignored the request, so the`);
    console.log('                  key is readable by anything that can read that directory. Move it');
    console.log('                  to a filesystem that honours permissions if that matters here.');
  }
}
console.log(`    public  key   fingerprint sha256:${fingerprint}…`);
console.log('');
if (WRITE_ANCHOR) {
  // Written here so one operator session can install the anchor and sign against it, rather than
  // waiting on somebody else to commit a file first.
  const anchorPath = path.join(__dirname, '..', ATT.PUBLIC_KEY_PATH);
  fs.mkdirSync(path.dirname(anchorPath), { recursive: true });
  fs.writeFileSync(anchorPath, publicKey);
  console.log(`    trust anchor  written to ${ATT.PUBLIC_KEY_PATH} — commit this file`);
  // And prove it loads, so a mistake surfaces now rather than at a service boot.
  try {
    const loaded = ATT.trustedPublicKey();
    if (ATT.keyFingerprint(loaded) !== fingerprint) die('the anchor just written does not read back');
    console.log('    anchor loads  yes, and it is not a revoked signing identity');
  } catch (e) {
    die(`the anchor was written and will not load: ${String(e.message).slice(0, 200)}`);
  }
} else {
  console.log(`  Put the following in ${ATT.PUBLIC_KEY_PATH} and commit it:`);
  console.log('');
  process.stdout.write(publicKey.endsWith('\n') ? publicKey : `${publicKey}\n`);
}
console.log('');
console.log('  Then, in the same session:');
console.log('');
console.log(`    RAILWAY_TOKEN=<project token> node scripts/sv-attest.js `
  + `${keychain ? '--keychain' : `--key ${abs}`} --write`);
console.log('');
console.log('  and redeploy the consuming services. The boot banner must show the attestation');
console.log('  line and eleven agreeing conditions. Keep the private key backed up: a signing key');
console.log('  whose only copy is in ephemeral storage is a key with an expiry nobody chose.');
console.log('');
