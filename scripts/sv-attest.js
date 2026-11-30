#!/usr/bin/env node
// ── THE OPERATOR STEP THAT HOLDS THE TOKEN, SO THE SERVICES DO NOT ─────────
//
//   RAILWAY_TOKEN=<project token> node scripts/sv-attest.js \
//     --key /path/to/sv-attestation-key.pem [--ttl-hours 336] [--write]
//
//   exit 0 = attestation produced (and written, with --write) · 2 = refused
//
// This is the privileged half of the boundary described in `scripts/lib/sv-attestation.js`. It
// queries Railway for the five infrastructure facts, signs them, and — with `--write` — stores the
// signed statement as a variable on each consuming service. Then the project token is removed from
// those services, and nothing that handles a request or runs a cron holds one again.
//
// ── IT RUNS WHERE THE TOKEN ALREADY IS ──────────────────────────────────────
//
// Deliberately not a service. A long-lived service holding the token is the thing being removed,
// and replacing three of them with a fourth would be theatre. It runs from an operator context
// that already has the token, for a few seconds, and leaves nothing behind that holds one.
//
// ── THE PRIVATE KEY IS NEVER WRITTEN ANYWHERE BY THIS SCRIPT ───────────────
//
// It is read from `--key` and used in memory. It is not copied, not uploaded, not set as a
// variable, and not printed. A signing key on a runtime service would let that service mint its
// own attestations, which would make the signature decorative.
//
// ── WHAT IT PRINTS ─────────────────────────────────────────────────────────
//
// The attestation itself, which is not secret: three uuids, two digests and two timestamps. It
// grants nothing and can only be used against a process already connected to the attested
// database. The credential digest is printed; the credential is not, and this script never reads a
// DATABASE_URL into a variable it prints.

'use strict';

const fs = require('node:fs');
const https = require('node:https');

const ATT = require('./lib/sv-attestation');
const PINS = require('./lib/sv-pins');
const SV = require('./lib/sv-identity');

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const WRITE = argv.includes('--write');
const KEY = arg('key');
// The owner's Keychain is the intended source. `--key` stays for a machine without one, and the
// two are mutually exclusive so there is never a doubt about which key signed an attestation.
const KEYCHAIN = argv.includes('--keychain');
// ── REFUSE TO SIGN BEFORE THE RESTRICTED ROLE EXISTS ───────────────────────
//
// Owner, 2026-11-30: *"The final attestation must be signed AFTER the restricted playnexa_office
// database credential is provisioned and must bind that actual credential digest… Do not assume
// you can independently re-sign after changing the database credential."*
//
// The second sentence is the operative one: the signing key is the owner's, so an attestation
// signed against the wrong credential cannot be quietly corrected — it needs another owner-side
// session. So this flag makes the mistake impossible rather than documented. With it, signing
// refuses while the consuming services still hold the Railway-issued superuser credential, which
// is exactly the state that means the role has not been provisioned yet.
//
// That lets the final signing script be handed over before the role exists: run it too early and
// it declines and says why, instead of binding a digest that is about to change.
const REQUIRE_SEPARATE_ROLE = argv.includes('--require-separate-role');
const TTL = Number(arg('ttl-hours', String(ATT.DEFAULT_TTL_HOURS)));
// The services that verify an attestation instead of holding a token. The provisioner is not
// listed: it is temporary and is being deleted.
const CONSUMERS = (arg('services', 'sv-worker-api,sv-scheduler') || '').split(',').map((s) => s.trim()).filter(Boolean);

const die = (msg, extra) => {
  process.stderr.write(`REFUSED  ${msg}\n`);
  if (extra) process.stderr.write(`         ${extra}\n`);
  process.exit(2);
};
const ok = (m) => console.log(`  ok    ${m}`);
const note = (m) => console.log(`  --    ${m}`);

if (!process.env.RAILWAY_TOKEN) die('RAILWAY_TOKEN is not set. This is the step that needs it.');
if (KEYCHAIN && KEY) {
  die('give either --keychain or --key, not both.',
    'Which key signed an attestation must never be ambiguous.');
}
if (!KEYCHAIN && !KEY) {
  die('give --keychain (preferred) or --key <path to the attestation private key>');
}
if (KEY && !fs.existsSync(KEY)) die(`no key at ${KEY}`);
if (PINS.projectId === PINS.refuseProjectId) die('the pinned project IS the production project.');
if (!Number.isFinite(TTL) || TTL <= 0 || TTL > 24 * 60) {
  die(`--ttl-hours ${TTL} is outside the permitted range (1 to 1440). An attestation states what `
    + 'Railway reported at a moment; a very long one would still verify after it stopped being true');
}

function gql(query, variables) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ query, variables });
    const req = https.request({
      hostname: 'backboard.railway.com', path: '/graphql/v2', method: 'POST',
      headers: { 'Project-Access-Token': process.env.RAILWAY_TOKEN,
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 60000,
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(out); } catch { return reject(new Error(out.slice(0, 200))); }
        if (parsed.errors) return reject(new Error(parsed.errors.map((e) => e.message).join('; ').slice(0, 220)));
        return resolve(parsed.data);
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(body);
  });
}

(async () => {
  console.log('');
  console.log('  ATTESTING THE SYNTHETIC-VALIDATION INFRASTRUCTURE');
  console.log('');

  // ── 1. THE FIVE FACTS, BY PINNED ID ────────────────────────────────────
  //
  // Queried for the pinned ids and never for a name. If Railway refuses, that is a refusal: an
  // attestation assembled from anything less than a successful query would be a signed guess.
  let vars;
  try {
    vars = (await gql(
      `query($p:String!,$e:String!,$s:String!){ variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
      { p: PINS.projectId, e: PINS.environmentId, s: PINS.databaseServiceId })).variables;
  } catch (e) {
    die(`Railway could not be queried for the pinned ids: ${e.message}`,
      'An attestation signed without a successful query would be a signed guess.');
  }
  if (!vars || typeof vars !== 'object' || !Object.keys(vars).length) {
    die('Railway returned no variables for the pinned database service.',
      'Railway injects its own into every service, so an empty set means the read failed.');
  }

  const issued = vars.DATABASE_URL || vars.DATABASE_PRIVATE_URL || null;
  if (!issued) die('the pinned database service publishes no DATABASE_URL.');
  const nonce = vars[PINS.nonceVariable] || null;
  if (!nonce) {
    die(`the pinned environment has no ${PINS.nonceVariable}.`,
      'The nonce is one of the six conditions and cannot be defaulted.');
  }

  // ── 1b. THE CREDENTIAL THE SERVICES ACTUALLY USE ───────────────────────
  //
  // The attested digest must be the digest of the credential the verifying process holds, because
  // that comparison is the one live condition in the verifier. Attesting the digest of the URL the
  // DATABASE SERVICE publishes only works while the services use that exact URL — which they do
  // today, and which stops being true the moment they are moved to the non-superuser role
  // `sv-provision-runtime-role.js` creates. Getting that wrong makes both services refuse to boot:
  // the correct direction, and still an outage.
  //
  // So the digest comes from the CONSUMERS, and they must agree. One attestation covers both
  // services, so two different credentials cannot both be attested by it.
  const consumerUrls = new Map();
  {
    const proj0 = await gql(`query($id:String!){ project(id:$id){ services{edges{node{id name}}} } }`,
      { id: PINS.projectId });
    const svcs0 = proj0.project.services.edges.map((e) => e.node);
    for (const name of CONSUMERS) {
      const svc = svcs0.find((x) => x.name === name);
      if (!svc) die(`no service named ${name}`, `present: ${svcs0.map((x) => x.name).join(', ')}`);
      const cv = (await gql(
        `query($p:String!,$e:String!,$s:String!){ variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
        { p: PINS.projectId, e: PINS.environmentId, s: svc.id })).variables || {};
      // ── THE PENDING CREDENTIAL, IF ONE IS STAGED ────────────────────────
      //
      // The attestation has to bind the restricted role's credential, and the services have to be
      // running when it is signed — and those two pull in opposite directions. Setting
      // `DATABASE_URL` to the new role first makes Railway redeploy both services immediately,
      // where they check the attestation they currently hold, find it binds the OLD digest, and
      // refuse to boot. The office is then down for however long it takes the owner to sign, which
      // on a key only they hold is not a duration I can bound.
      //
      // `PLAYNEXA_PENDING_DATABASE_URL` is the way out. It is read by nothing at boot, so staging
      // it costs one harmless redeploy on the old credential; the attestation is signed against it;
      // and the cutover then swaps it into `DATABASE_URL` in the same deploy that the already-stored
      // attestation covers. One restart, with the credential and the statement about it agreeing.
      //
      // It takes precedence BECAUSE it is the one that is about to be live. Attesting the current
      // credential while a pending one is staged would sign a digest with a known expiry.
      const pending = String(cv.PLAYNEXA_PENDING_DATABASE_URL || '').trim();
      const u = pending || String(cv.DATABASE_URL || '').trim();
      if (pending) {
        note(`${name}: attesting the PENDING credential, which the cutover will make live`);
      }
      if (!u) die(`${name} has no DATABASE_URL.`, 'There is no credential to attest for it.');
      // An unresolved Railway reference would be attested as the literal text of the reference,
      // and the service would then compare its RESOLVED url against a digest of "${{...}}".
      if (u.includes('${{')) {
        die(`${name}'s DATABASE_URL came back as an unresolved reference.`,
          'Attesting the digest of a reference string would make every boot fail the credential '
          + 'condition. Resolve it, or set a literal URL.');
      }
      consumerUrls.set(name, u);
    }
    const digests = new Set([...consumerUrls.values()].map((u) => SV.credentialDigest(u)));
    if (digests.size !== 1) {
      die(`the ${CONSUMERS.length} consuming services use ${digests.size} different database `
        + 'credentials.', 'One attestation cannot be true for both. Point them at the same role.');
    }
  }
  const runtimeUrl = [...consumerUrls.values()][0];
  const runtimeDigest = SV.credentialDigest(runtimeUrl);

  const facts = {
    projectId: PINS.projectId,
    environmentId: PINS.environmentId,
    databaseServiceId: PINS.databaseServiceId,
    databaseUrlDigest: runtimeDigest,
    environmentNonce: nonce,
  };
  ok('five infrastructure facts read from Railway for the pinned ids');
  note(`credential digest ${runtimeDigest.slice(0, 16)}… — the credential the consuming services `
    + 'hold (not printed)');
  if (runtimeDigest === SV.credentialDigest(issued)) {
    if (REQUIRE_SEPARATE_ROLE) {
      die('the consuming services still hold the Railway-issued superuser credential.',
        'That means the restricted playnexa_office role has not been provisioned and bound yet, so '
        + 'signing now would bind a digest that is about to change — and the signing key is '
        + 'yours, so I could not re-sign it for you. Nothing was signed. Run this again once I '
        + 'tell you the role is in place.');
    }
    note('that is the same credential Railway issues for the pinned database service');
  } else {
    note('that is NOT the Railway-issued superuser credential — the services are on a separate '
      + 'role, which is the intended end state');
  }
  note(`environment nonce  ${String(nonce).slice(0, 16)}…`);

  // ── 2. SIGN ────────────────────────────────────────────────────────────
  // Read at the moment of signing and held only for this call: the PEM is never written anywhere
  // by this process, and with --keychain it never existed as a file at all.
  let signingKey;
  if (KEYCHAIN) {
    try { signingKey = ATT.keychainRead(); } catch (e) { die(String(e.message).slice(0, 300)); }
    note(`signing key read from the macOS Keychain (service "${ATT.KEYCHAIN_SERVICE}")`);
  } else {
    signingKey = fs.readFileSync(KEY, 'utf8');
    note(`signing key read from ${KEY} — prefer --keychain, which keeps it out of the filesystem`);
  }
  const attestation = ATT.attest(facts, signingKey, { ttlHours: TTL });
  signingKey = null;
  ok(`signed, valid until ${attestation.facts.expiresAt}`);

  // ── 3. VERIFY WHAT WAS JUST PRODUCED, AGAINST THE COMMITTED KEY ────────
  //
  // Not ceremony. If the private key given does not match the committed public key, every service
  // would refuse to boot after the token is removed — discovered one deploy later, with the office
  // down. The check costs nothing here and the failure is recoverable here.
  const check = ATT.verifyAttestation(attestation,
    { pins: PINS, credentialDigest: runtimeDigest });
  if (!check.ok) {
    die(`the attestation just produced does not verify against the committed public key: ${check.reason}`,
      `Either --key is not the counterpart of ${ATT.PUBLIC_KEY_PATH}, or that file has changed. `
      + 'Nothing was written.');
  }
  ok('it verifies against the committed public key — the services will accept it');

  if (!WRITE) {
    console.log('');
    console.log(JSON.stringify(attestation));
    console.log('');
    note('PLAN ONLY. Re-run with --write to store this on the consuming services.');
    return;
  }

  // ── 4. STORE IT ON EACH CONSUMER ───────────────────────────────────────
  const proj = await gql(`query($id:String!){ project(id:$id){ services{edges{node{id name}}} } }`,
    { id: PINS.projectId });
  const services = proj.project.services.edges.map((e) => e.node);
  const blob = JSON.stringify(attestation);
  for (const name of CONSUMERS) {
    const svc = services.find((s) => s.name === name);
    if (!svc) { die(`no service named ${name}`, `present: ${services.map((s) => s.name).join(', ')}`); }
    await gql(`mutation($i:VariableUpsertInput!){ variableUpsert(input:$i) }`, {
      i: { projectId: PINS.projectId, environmentId: PINS.environmentId, serviceId: svc.id,
        name: ATT.ATTESTATION_VARIABLE, value: blob },
    });
    // Read back and verify what Railway now holds, rather than trusting the mutation's return.
    const after = (await gql(
      `query($p:String!,$e:String!,$s:String!){ variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
      { p: PINS.projectId, e: PINS.environmentId, s: svc.id })).variables || {};
    const stored = ATT.verifyAttestation(String(after[ATT.ATTESTATION_VARIABLE] || ''),
      { pins: PINS, credentialDigest: runtimeDigest });
    if (!stored.ok) die(`the attestation stored on ${name} does not verify: ${stored.reason}`);
    ok(`${name} — attestation stored and verified as stored`);
  }

  console.log('');
  console.log('  Each consuming service can now establish all five Railway facts without a project');
  console.log('  token. Remove RAILWAY_TOKEN from them, then redeploy so the change takes effect.');
  console.log('');
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.stack ? e.stack : e}\n`);
  process.exit(2);
});
