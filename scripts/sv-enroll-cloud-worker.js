#!/usr/bin/env node
// ── ENROL THE SYNTHETIC-VALIDATION CLOUD WORKER, WITH NO HUMAN IN THE PATH ──
//
//   PLAYNEXA_SV_CONFIRM=yes DATABASE_URL=<pinned SV database> RAILWAY_TOKEN=<its project token> \
//   node scripts/sv-enroll-cloud-worker.js --service sv-cloud-worker \
//     --api https://<sv worker api>/ --operator admin@northwind.invalid [--apply]
//
//   exit 0 = enrolled and configured · 2 = refused before minting anything · 3 = minted but the
//   credential could not be stored, which is reported loudly because the identity now exists
//
// ── WHY A WRAPPER AND NOT THE CHECKLIST ────────────────────────────────────
//
// `enroll-worker-no-transcript.js` already keeps the secret out of a transcript: it writes the
// value to a 0600 file and prints only the worker id and a fingerprint prefix. The remaining step
// in that procedure is a HUMAN copying the file's contents into a Railway variable field. That is
// the one step nobody can perform remotely, and it is also the step that puts a live credential on
// a clipboard.
//
// Owner, 2026-11-25: *"Do not expose enrollment tokens or worker secrets in chat, terminal
// transcripts, reports or logs."* And 2026-11-29: *"Do not require me to distribute DATABASE_URL to
// another machine."* Both point the same way — the credential should travel from the server that
// minted it to the service that uses it and be seen by nobody. So this process does the copy
// itself, in memory, and the value is never written to a transcript, a log, this script's output,
// or a file that outlives the process.
//
// ── WHERE IT HAS TO RUN, AND WHY THAT IS NOT NEGOTIABLE ────────────────────
//
// Minting requires the synthetic-validation DATABASE_URL, and that database is reachable only on
// Railway's private network — deliberately, because the owner forbade exposing it through a public
// TCP proxy. So this runs as a one-shot start command on a service INSIDE the project, where the
// database URL arrives as a `${{Postgres.DATABASE_URL}}` reference and is never written down
// anywhere.
//
// ── WHAT IT REFUSES ────────────────────────────────────────────────────────
//
// The six-way synthetic-validation gate first: minting a credential that can execute tasks is not
// something to do against a database that has not proved what it is. `sv-identity.js` names this
// file as an authorized entrypoint, so requiring the module is not enough to accept its verdict.
//
// Then the target service, checked rather than assumed:
//
//   • it must exist, by name, in the pinned project and environment;
//   • it must NOT have a DATABASE_URL (or MIGRATION_DATABASE_URL) variable. A worker with a
//     database is a worker that can migrate a schema — the exact trap `railway.worker.json` exists
//     to avoid, and the one `worker-railway-config.test.js` documents at length;
//   • it must not be the database service, the API or the scheduler.
//
// ── HOW IT PROVES THE RIGHT VALUE LANDED, WITHOUT READING IT BACK ──────────
//
// After writing the variable it reads the service's variables again and digests what Railway
// returns, then compares that digest with the digest of what it sent. A digest comparison confirms
// the value without rendering it, and the comparison is printed as a 12-hex prefix, which is a
// hash of a 32-byte random value and reconstructs nothing.
//
// Printing `set` without that read-back would be a claim rather than a measurement — and this
// repository's recurring defect is exactly that: a measurement standing in for the property.

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { spawnSync } = require('node:child_process');

const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const APPLY = argv.includes('--apply');
// ── REPLACING AN IDENTITY, BECAUSE A GRANT IS IMMUTABLE ────────────────────
//
// Owner, 2026-11-29: *"The enrollment default correction alone does not change an existing
// immutable grant. If necessary, securely replace the identity with a minimally privileged
// synthetic-only identity and revoke the predecessor."*
//
// Correct, and I had left this as a note rather than a step. `worker_identities.capabilities` is
// set at enrolment and nothing narrows it afterwards — by design, because a capability that can be
// edited in place is a capability whose audit trail is a guess. So the only way to drop a grant is
// a new identity plus revocation of the old one, and `--replace` does both in one operation so
// there is no window in which two live identities can claim the same work.
const REPLACE = argv.includes('--replace');

const SERVICE_NAME = arg('service', 'sv-cloud-worker');
const API = arg('api');
const OPERATOR = arg('operator');
// ── THE DEFAULT IS NONE, AND THAT IS NOT AN OVERSIGHT ──────────────────────
//
// It used to default to `exec:shell`. Owner, 2026-11-29: *"Review the cloud worker's exec:shell
// capability. Demonstrate that arbitrary shell execution is unavailable and that the granted
// capability is necessary."*
//
// Both halves came back badly. `exec:shell` is not a capability this system recognises: the only
// two are `exec:hardware` and `exec:gui`, and cloud-eligible work demands neither. Measured,
// `claimableTypesFor([])` and `claimableTypesFor(['exec:shell'])` are the same eight types — so
// the grant conferred nothing and was not necessary. I invented the name in this script's own
// default.
//
// Conferring nothing is not the same as harmless. It sat on the identity row as a grant whose NAME
// asserts arbitrary shell execution, and if somebody later adds a handler that runs a shell and
// guards it with that string, the grant is already there. Meanwhile the executor cannot run a
// shell at all: its dispatch table is a frozen map of statically required handlers, with no
// dynamic require, no eval, no Function constructor and no shell — see executor.js's header.
//
// So the default is none, and an unrecognised name is refused rather than recorded.
const CAPABILITIES = arg('capabilities', '');

const die = (msg, extra, code = 2) => {
  process.stderr.write(`REFUSED  ${msg}\n`);
  if (extra) process.stderr.write(`         ${extra}\n`);
  process.exit(code);
};
const ok = (m) => console.log(`  ok    ${m}`);
const note = (m) => console.log(`  --    ${m}`);

const PINS = require('./lib/sv-pins');
const SV = require('./lib/sv-identity');

const ENTRY = 'scripts/sv-enroll-cloud-worker.js';

// ── 1. THE MARKERS ─────────────────────────────────────────────────────────
if (String(process.env.PLAYNEXA_SV_CONFIRM) !== 'yes') {
  die("PLAYNEXA_SV_CONFIRM must be 'yes'.", 'Minting a worker credential is a deliberate act.');
}
if (String(process.env.NODE_ENV) === 'production') die('NODE_ENV=production.');
if (!process.env.DATABASE_URL) die('DATABASE_URL is not set.');
if (!process.env.RAILWAY_TOKEN) {
  die('RAILWAY_TOKEN is not set.',
    'Five of the six identity conditions are Railway facts, and the credential has to be stored '
    + 'on the target service. Neither is possible without it.');
}
if (!API || !OPERATOR) {
  die('usage: --service <name> --api <https url> --operator <email> [--apply]');
}
if (PINS.projectId === PINS.refuseProjectId) die('the pinned project IS the production project.');

// ── A CAPABILITY NAME NOTHING CHECKS IS WORSE THAN NO CAPABILITY ───────────
//
// The recognised set comes from the task-type registry, not from a list here, so the two cannot
// drift. `exec:hardware` and `exec:gui` are additionally refused outright further down: the cloud
// pilot must have neither.
{
  const TYPES = require('../src/lib/worker/task-types');
  const recognised = new Set(Object.values(TYPES.EXECUTION_CAPABILITY).filter(Boolean));
  const asked = CAPABILITIES.split(',').map((s) => s.trim()).filter(Boolean);
  const unknown = asked.filter((c) => !recognised.has(c));
  if (unknown.length) {
    die(`${unknown.join(', ')} is not a capability this system recognises.`,
      `The recognised capabilities are ${[...recognised].sort().join(', ')}, and cloud-eligible `
      + 'work demands none of them. A grant nothing checks confers nothing today and authorises '
      + 'whatever somebody later guards with that name — which is how "exec:shell" came to sit on '
      + 'a worker identity whose executor cannot run a shell.');
  }
  // The cloud pilot must have neither of the two real capabilities. `enroll-worker-no-transcript`
  // refuses them too, but it is reached after a Railway round trip, and a refusal that arrives
  // after the privileged work has started is a worse refusal than one that arrives before it.
  for (const c of asked) {
    if (c === 'exec:hardware' || c === 'exec:gui') {
      die(`refusing to grant ${c} to the cloud worker.`,
        'The owner\'s §3 forbids granting either to the cloud pilot, and exec:gui is blocked for '
        + 'every identity until B4.4c is implemented and verified.');
    }
  }
  if (!asked.length) {
    note('no capabilities requested — cloud-eligible work demands none, and this worker will be '
      + `able to claim exactly: ${TYPES.claimableTypesFor([]).join(', ')}`);
  }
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

const digest = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');

(async () => {
  const { query } = require('../src/lib/db');

  // ── 2. THE DATABASE, IDENTIFIED SIX WAYS ─────────────────────────────────
  const v = await gql(
    `query($p:String!,$e:String!,$s:String!){ variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
    { p: PINS.projectId, e: PINS.environmentId, s: PINS.databaseServiceId });
  const dbVars = v.variables || {};
  const url = dbVars.DATABASE_URL || dbVars.DATABASE_PRIVATE_URL || null;
  const infra = {
    projectId: PINS.projectId,
    environmentId: PINS.environmentId,
    databaseServiceId: PINS.databaseServiceId,
    databaseUrlDigest: url ? SV.credentialDigest(url) : null,
    environmentNonce: dbVars[PINS.nonceVariable] || null,
  };
  const id = await SV.assertSyntheticValidationDatabase(query, {
    entrypoint: ENTRY, pins: PINS, infra, credential: process.env.DATABASE_URL,
    log: (m) => console.log(m),
  });
  if (!id.ok) {
    die('this database is not the synthetic-validation environment.', (id.disagreed || []).join('; '));
  }

  // ── 3. THE TARGET SERVICE, CHECKED RATHER THAN ASSUMED ───────────────────
  const proj = await gql(`query($id:String!){ project(id:$id){ services{edges{node{id name}}} } }`,
    { id: PINS.projectId });
  const services = proj.project.services.edges.map((e) => e.node);
  const target = services.find((s) => s.name === SERVICE_NAME);
  if (!target) {
    die(`no service named ${SERVICE_NAME} in the pinned project.`,
      `present: ${services.map((s) => s.name).join(', ')}. Create it before enrolling — a `
      + 'credential minted with nowhere to put it is a credential that has to be revoked.');
  }
  if (target.id === PINS.databaseServiceId) die('that is the DATABASE service.');
  ok(`target service ${SERVICE_NAME} (${target.id})`);

  const tv = (await gql(
    `query($p:String!,$e:String!,$s:String!){ variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
    { p: PINS.projectId, e: PINS.environmentId, s: target.id })).variables || {};
  for (const forbidden of ['DATABASE_URL', 'MIGRATION_DATABASE_URL', 'DATABASE_PRIVATE_URL']) {
    if (String(tv[forbidden] || '').trim() !== '') {
      die(`${SERVICE_NAME} has ${forbidden} set.`,
        'A worker with a database URL is a worker that can migrate a schema. Remove it; the worker '
        + 'reaches the platform only through the authenticated API.');
    }
  }
  ok('the target service has no database URL of any kind — it reaches the platform only through the API');

  if (!APPLY) {
    console.log('');
    note('PLAN ONLY. Nothing was minted and no variable was written.');
    note(`would enrol ${SERVICE_NAME} against ${API} as ${OPERATOR}, capabilities: ${CAPABILITIES}`);
    note('re-run with --apply to mint the identity and store the credential.');
    process.exit(0);
  }

  // ── 4. MINT. The secret lands in a file this process owns and deletes. ───
  //
  // Through the existing script rather than a second copy of the enrolment logic: it carries the
  // operator check, the production-host refusal and the capability refusals, and a parallel
  // implementation would be correct today and wrong after the next change to either.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'svenrol-'));
  const secretFile = path.join(dir, 'secret');
  let secret = null;
  try {
    const r = spawnSync(process.execPath, [
      path.join(__dirname, 'enroll-worker-no-transcript.js'),
      '--label', SERVICE_NAME, '--api', API, '--out', secretFile,
      '--operator', OPERATOR, '--capabilities', CAPABILITIES,
    ], {
      encoding: 'utf8',
      env: { ...process.env, PLAYNEXA_WORKER_ENV: 'development' },
    });
    // Its stdout carries the worker id and a fingerprint prefix and never the secret, so it is
    // safe to pass through. Printed whatever the status, because a failure's reason is in it.
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.status !== 0) {
      die(`enrolment failed (exit ${r.status}).`,
        'Nothing was stored. If a token was minted it is spent; mint a fresh one.', 3);
    }
    if (!fs.existsSync(secretFile)) {
      die('enrolment reported success but wrote no secret file.', null, 3);
    }
    secret = fs.readFileSync(secretFile, 'utf8').trim();

    const WORKER_ID = (r.stdout.match(/WORKER_ID\s+(wkr_[0-9a-f]{32})/) || [])[1];
    if (!WORKER_ID) {
      die('the enrolled worker id could not be read from the enrolment output.',
        'The identity exists and its id is unknown to this process — revoke it and enrol again.',
        3);
    }
    if (!secret) die('the secret file was empty.', null, 3);

    // ── 5. STORE. Four variables, the secret among them, never printed. ───
    const sent = digest(secret).slice(0, 12);
    const vars = {
      WORKER_API_BASE_URL: API.replace(/\/+$/, ''),
      WORKER_ID,
      PLAYNEXA_WORKER_ENV: 'development',
      PLAYNEXA_DEV_WORKER_SECRET: secret,
    };
    for (const [name, value] of Object.entries(vars)) {
      await gql(`mutation($i:VariableUpsertInput!){ variableUpsert(input:$i) }`, {
        i: { projectId: PINS.projectId, environmentId: PINS.environmentId,
          serviceId: target.id, name, value },
      });
      ok(`${name} written${name === 'PLAYNEXA_DEV_WORKER_SECRET' ? ' (value never printed)' : `: ${value}`}`);
    }

    // ── 6. READ BACK AND COMPARE DIGESTS ─────────────────────────────────
    const after = (await gql(
      `query($p:String!,$e:String!,$s:String!){ variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
      { p: PINS.projectId, e: PINS.environmentId, s: target.id })).variables || {};
    const landed = digest(String(after.PLAYNEXA_DEV_WORKER_SECRET || '')).slice(0, 12);
    if (landed !== sent) {
      die('the credential Railway reports for this service is not the one that was sent.',
        `sent sha256:${sent}… · stored sha256:${landed}…  The identity is enrolled and the service `
        + 'cannot use it. Revoke this worker and enrol again.', 3);
    }
    ok(`the stored credential is the one that was minted — sha256:${sent}… on both sides`);
    if (String(after.WORKER_ID || '') !== WORKER_ID) {
      die('WORKER_ID did not land.', null, 3);
    }

    // ── 7. THE CREDENTIAL, EXERCISED AGAINST BOTH ENVIRONMENTS ───────────
    //
    // Owner point 4, 2026-11-29: *"verify authenticated heartbeat … separate credentials and
    // cross-environment refusal."* This is the only process that will ever legitimately hold this
    // secret in memory outside the worker itself, so it is the only place those two facts can be
    // measured with the REAL credential rather than inferred from the schema.
    //
    // The positive control lands FIRST and deliberately: a refusal from the gated API proves
    // nothing unless the same signed request is known to be accepted somewhere. Owner's standing
    // rule — *"preserve independent positive controls so one authorization refusal cannot mask the
    // boundary under test."* Without it, a typo in the signing code would produce a refusal from
    // both APIs and read as a passed isolation test.
    const AUTH = require('../src/lib/worker/auth');
    const signedFetch = async (base, pathname, bodyObj) => {
      const body = JSON.stringify(bodyObj);
      const headers = {
        'content-type': 'application/json',
        ...AUTH.signRequest(secret, {
          workerId: WORKER_ID, method: 'POST', path: pathname,
          timestamp: Date.now(), nonce: crypto.randomBytes(16).toString('hex'), body,
        }),
      };
      const r = await fetch(`${base.replace(/\/+$/, '')}${pathname}`,
        { method: 'POST', headers, body });
      let parsed = null;
      try { parsed = await r.json(); } catch { parsed = null; }
      return { status: r.status, body: parsed };
    };

    // ── WHAT "ACCEPTED" MEANS HERE, AND WHY IT IS NOT A 200 ───────────────
    //
    // `/api/worker/claim` answers 404 `nothing_to_do` for an authenticated worker with no queued
    // task, which is the normal state of a freshly enrolled worker. So the question asked is
    // AUTHENTICATION, not success: a request that got as far as "there is nothing for you" was
    // authenticated, and one refused with an auth code was not.
    //
    // Asserting 200 would have been wrong and would have failed this gate for the right system —
    // the same class of mistake as asserting an exit code where the message is the evidence.
    const AUTH_FAILURE = new Set(['unsigned', 'unknown_worker', 'bad_signature', 'revoked']);
    const authenticated = (r) => r.status < 400
      || !(r.body && AUTH_FAILURE.has(String(r.body.code)));

    const own = await signedFetch(API, '/api/worker/claim', {});
    if (authenticated(own)) {
      ok('CONTROL: this credential AUTHENTICATES against the synthetic-validation API '
        + `(${own.status}${own.body && own.body.code ? ` ${own.body.code}` : ''}) — the credential `
        + 'works, so a refusal elsewhere means something');
    } else {
      die('the enrolled credential was refused by its own API.',
        `claim returned ${own.status} ${own.body && own.body.code ? own.body.code : ''}. The `
        + 'identity exists and cannot be used; revoke it and enrol again.', 3);
    }

    // The gated development API — a different project, a different database, a different worker
    // registry. This worker does not exist there, so the request must be refused. Its base URL is
    // not read from anything in this environment: a cross-environment test whose target came from
    // the environment under test would be checking a value it had already trusted.
    const GATED_API = 'https://m7-dev-worker-api-production.up.railway.app';
    const cross = await signedFetch(GATED_API, '/api/worker/claim', {});
    if (authenticated(cross)) {
      die('the synthetic-validation worker credential AUTHENTICATED against the gated development '
        + 'API.', `claim returned ${cross.status}`
        + `${cross.body && cross.body.code ? ` ${cross.body.code}` : ''}. The two environments do `
        + 'not have separate worker identities. Revoke this worker.', 3);
    }
    ok(`cross-environment refusal holds — the gated development API refused this credential `
      + `(${cross.status}${cross.body && cross.body.code ? ` ${cross.body.code}` : ''}), while the `
      + 'same signed request authenticated against its own API moments ago');

    // ── 8. REVOKE THE PREDECESSOR, AFTER THE SUCCESSOR IS PROVEN ─────────
    //
    // Order matters and this order is deliberate. The new identity has already authenticated
    // against its own API and been refused by the other environment's, and its credential is
    // already stored on the service. Revoking first would leave a window with no usable worker;
    // revoking last leaves a window with two, which is why the predecessor's capabilities are
    // reported before it goes — so what is being removed is on the record.
    if (REPLACE) {
      const IDENT = require('../src/lib/worker/identity');
      const all = await IDENT.listWorkers({ includeRevoked: false });
      const predecessors = all.filter((w) => String(w.id) !== String(WORKER_ID));
      if (!predecessors.length) {
        note('--replace was given and there is no other live identity to revoke');
      }
      for (const w of predecessors) {
        const caps = Array.isArray(w.capabilities) ? w.capabilities : [];
        note(`predecessor ${w.id} (${w.label || 'no label'}) held: `
          + `${caps.length ? caps.join(', ') : '(none)'}`);
        const r = await IDENT.revokeWorker(w.id, {
          reason: `replaced by ${WORKER_ID}: minimally privileged synthetic-only identity`
            + `${caps.length ? ` (predecessor held ${caps.join(', ')})` : ''}`,
          actor: OPERATOR,
        });
        if (!r.ok) {
          die(`the predecessor ${w.id} could not be revoked (${r.code}).`,
            'Two live identities now exist and one of them holds a grant that was meant to go. '
            + 'Revoke it by hand before the office runs.', 3);
        }
        ok(`predecessor ${w.id} REVOKED — its secret is destroyed and its leases released`);
      }
      // Measured, not assumed: the predecessor must no longer authenticate.
      const after = await IDENT.listWorkers({ includeRevoked: false });
      if (after.length !== 1 || String(after[0].id) !== String(WORKER_ID)) {
        die(`${after.length} live identities remain after replacement.`,
          `expected exactly ${WORKER_ID}; got ${after.map((w) => w.id).join(', ')}`, 3);
      }
      ok(`exactly one live worker identity remains, and it is ${WORKER_ID} with `
        + `${CAPABILITIES ? CAPABILITIES : 'no'} capabilities`);
    }

    console.log('');
    console.log(`  ENROLLED  ${SERVICE_NAME} → ${WORKER_ID}`);
    console.log('  The secret passed from the database that minted it to the service that uses it.');
    console.log('  It was not printed, not logged, and not written to any file that outlives this');
    console.log('  process. No human saw it, which is the point.');
    console.log('');
  } finally {
    // Overwrite before unlinking: a deleted file's blocks are not necessarily gone, and this one
    // is in a container image layer nobody audits.
    try {
      if (fs.existsSync(secretFile)) {
        const n = fs.statSync(secretFile).size;
        fs.writeFileSync(secretFile, crypto.randomBytes(Math.max(n, 64)));
      }
    } catch (_) { /* best effort */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* best effort */ }
    secret = null;
  }
  process.exit(0);
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.stack ? e.stack : e}\n`);
  process.exit(2);
});
