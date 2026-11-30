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

const die = (msg, extra) => {
  process.stderr.write(`REFUSED  ${msg}\n`);
  if (extra) process.stderr.write(`         ${extra}\n`);
  process.exit(2);
};

if (!OUT) {
  die('--out <path for the private key> is required',
    'It is written with mode 0600 and never printed. Choose a path on a disk that persists.');
}
const abs = path.resolve(OUT.replace(/^~(?=$|\/)/, process.env.HOME || '~'));
if (fs.existsSync(abs) && !FORCE) {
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

fs.mkdirSync(path.dirname(abs), { recursive: true });
fs.writeFileSync(abs, privateKey, { mode: 0o600 });

// ── REPORT THE MODE THAT WAS ACHIEVED, NOT THE ONE THAT WAS REQUESTED ──────
//
// `{ mode: 0o600 }` is a request. Some filesystems ignore it — measured on the container's own
// outputs volume, where a 0600 write lands as 0644 and chmod has no effect. Printing "mode 0600"
// there would be a false assurance about a signing key, which is the worst place for one, so the
// mode is read back from the file and a surprise is called out.
const mode = (() => {
  try { return (fs.statSync(abs).mode & 0o777).toString(8).padStart(3, '0'); } catch { return '???'; }
})();

const fingerprint = crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16);

console.log('');
console.log('  AN ATTESTATION KEY PAIR WAS GENERATED');
console.log('');
console.log(`    private key   ${abs}   (NOT printed)`);
if (mode === '600') {
  console.log('    permissions   600 — owner only, as intended');
} else {
  console.log(`    permissions   ${mode} — NOT 600. This filesystem ignored the request, so the`);
  console.log('                  key is readable by anything that can read that directory. Move it');
  console.log('                  to a filesystem that honours permissions if that matters here.');
}
console.log(`    public  key   fingerprint sha256:${fingerprint}…`);
console.log('');
console.log(`  Put the following in ${ATT.PUBLIC_KEY_PATH} and commit it:`);
console.log('');
process.stdout.write(publicKey.endsWith('\n') ? publicKey : `${publicKey}\n`);
console.log('  Then:');
console.log('');
console.log(`    RAILWAY_TOKEN=<project token> node scripts/sv-attest.js --key ${abs} --write`);
console.log('');
console.log('  and redeploy the consuming services. The boot banner must show the attestation');
console.log('  line and eleven agreeing conditions. Keep the private key backed up: a signing key');
console.log('  whose only copy is in ephemeral storage is a key with an expiry nobody chose.');
console.log('');
