#!/usr/bin/env node
// ── THE SYNTHETIC-VALIDATION OFFICE SCHEDULER ───────────────────────────────
//
//   PLAYNEXA_SV_CONFIRM=yes NODE_ENV=development \
//   OFFICE_INITIATOR_ENABLED=true OFFICE_MONITOR_ENABLED=true \
//   DATABASE_URL=<the pinned synthetic-validation database> RAILWAY_TOKEN=<its project token> \
//   node scripts/sv-office-scheduler.js
//
//   exit 2 = refused before registering anything · otherwise it runs until stopped
//
// Owner directive 2026-11-29 (third), point 3: *"Activate the synthetic-validation API, cloud
// worker and restricted scheduler."* And from 2026-11-28, still binding: *"Do not duplicate the
// office orchestration logic or substitute a test driver."*
//
// ── IT REGISTERS NOTHING OF ITS OWN ─────────────────────────────────────────
//
// The whole of the schedule is `registerOfficeSchedule()` from `src/lib/office/scheduler.js` — the
// same function `server.js` calls and the same one the gated development scheduler calls, with the
// same cron expressions, the same `withAlerts` kill-switch wrapper and the same office modules
// underneath. There is no second definition of the office schedule here and no tick driver. This
// file is a BOOT GUARD, and everything past the guard is one call.
//
// ── WHY THIS EXISTS RATHER THAN RUNNING dev-office-scheduler.js ─────────────
//
// One difference, and it is not cosmetic. That scheduler requires `db-identity` to return
// `development`, which it does only for a database holding nothing but the M7 subsystem's own
// tables. THIS database holds the full production SCHEMA with synthetic rows in it, so the same
// detector correctly returns `production_fingerprint` — populated `users` and `companies` are
// precisely its fingerprint.
//
// Weakening that detector to let this boot was never an option: it is the one check that catches a
// development database restored from a production dump. So this environment proves itself the
// other way, through the six-way synthetic-validation gate — the pinned Railway project, the
// environment, the database service, the credential in use, an environment nonce held both in the
// database and on the environment, and the complete synthetic-data rules. A marker row alone
// authorises nothing, and `sv-identity.js` names this file as an authorized entrypoint, so the
// verdict cannot be accepted by a script that merely requires the module.
//
// Everything else — the required tables, the forbidden provider credentials, the module load, the
// containment report, the artifact digest — comes from `scripts/lib/office-boot-guard.js`, shared
// with the gated scheduler so the two cannot drift apart.
//
// ── NO INBOUND LISTENER, DELIBERATELY ───────────────────────────────────────
//
// A scheduler needs no port, and a port on a service holding a database URL is surface for
// nothing. Liveness is published where the design already publishes it: `office_scheduler_
// heartbeats`, written by the advancement tick on every firing including a skipped or stopped one,
// which is what lets `office/monitor.js` tell a quiet office from a dead one. That is a better
// liveness signal than a 200 from a health route, because it is written by the thing whose
// liveness is in question.

'use strict';

const https = require('node:https');

const refuse = (msg, extra) => {
  process.stderr.write(`REFUSED  ${msg}\n`);
  if (extra) process.stderr.write(`         ${extra}\n`);
  process.exit(2);
};

const ok = (m) => console.log(`  ok    ${m}`);
const note = (m) => console.log(`  --    ${m}`);

const GUARD = require('./lib/office-boot-guard');
const PINS = require('./lib/sv-pins');
const SV = require('./lib/sv-identity');

const ENTRY = 'scripts/sv-office-scheduler.js';

// ── 1. THE MARKERS THAT MAKE THIS A DELIBERATE ACT ─────────────────────────
if (String(process.env.PLAYNEXA_SV_CONFIRM) !== 'yes') {
  refuse("PLAYNEXA_SV_CONFIRM must be 'yes'.",
    'Starting an autonomous office is not something a stray invocation should be able to do.');
}
if (String(process.env.NODE_ENV) === 'production') {
  refuse('NODE_ENV=production. This is the SYNTHETIC-VALIDATION office scheduler.');
}
if (String(process.env.M7_DEV_API) === 'yes') {
  refuse('M7_DEV_API=yes marks a worker API service.',
    'The scheduler is a different service; running both in one process would make one of them '
    + 'impossible to stop without stopping the other.');
}
if (!process.env.DATABASE_URL) refuse('DATABASE_URL is not set.');
// ── FIVE RAILWAY FACTS, AND TWO WAYS TO ESTABLISH THEM ─────────────────────
//
// Owner, 2026-11-29: *"The Railway project token in the API and scheduler is an outstanding
// security concern… Design and test a narrower infrastructure-verification boundary that preserves
// all positive identity conditions without exposing project-administration credentials to ordinary
// execution. Do not weaken identity checks to remove the token."*
//
// So: a signed attestation is PREFERRED, and a project token is accepted only as the fallback it
// used to be. Either establishes the same five facts and feeds the same unchanged gate. What
// differs is what this process holds while it runs crons: a public statement it can verify, or a
// credential that can create and delete services.
//
// Neither present is a refusal. Five of the six conditions would otherwise go unevaluated, and
// this process would be trusting the database's own marker — which authorises nothing.
const ATT = require('./lib/sv-attestation');
const HAS_ATTESTATION = String(process.env[ATT.ATTESTATION_VARIABLE] || '').trim() !== '';
if (!HAS_ATTESTATION && !process.env.RAILWAY_TOKEN) {
  refuse(`neither ${ATT.ATTESTATION_VARIABLE} nor RAILWAY_TOKEN is set.`,
    'Five of the six identity conditions are Railway facts. Without either an attestation to '
    + 'verify or a token to fetch them with, this process would be trusting the database\'s own '
    + 'marker, which authorises nothing. Run scripts/sv-attest.js --write.');
}
if (PINS.projectId === PINS.refuseProjectId) {
  refuse('the pinned project IS the production project.');
}
if (!PINS.environmentId || !PINS.databaseServiceId) {
  refuse('the synthetic-validation environment is not pinned in scripts/lib/sv-pins.js.');
}

// ── 2. NO PROVIDER CREDENTIALS MAY BE PRESENT ──────────────────────────────
{
  const present = GUARD.providerCredentialsPresent();
  if (present.length) {
    refuse(`${present.length} provider credential(s) are set on this service: ${present.join(', ')}.`,
      'This scheduler must not be able to make a real provider call, send a real message or spend '
      + 'a paid AI call. Remove them from this service rather than relying on a STOP alone.');
  }
}

/** The five infrastructure facts, by PINNED id. No environment name is read for any purpose. */
function fetchInfra() {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      query: `query($p:String!,$e:String!,$s:String!){ variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
      variables: { p: PINS.projectId, e: PINS.environmentId, s: PINS.databaseServiceId },
    });
    const req = https.request({
      hostname: 'backboard.railway.com', path: '/graphql/v2', method: 'POST',
      headers: { 'Project-Access-Token': process.env.RAILWAY_TOKEN,
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 30000,
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        let parsed;
        try { parsed = JSON.parse(out); } catch { return reject(new Error(out.slice(0, 160))); }
        if (parsed.errors) {
          return reject(new Error(parsed.errors.map((e) => e.message).join('; ').slice(0, 200)));
        }
        const v = parsed.data.variables || {};
        const url = v.DATABASE_URL || v.DATABASE_PRIVATE_URL || null;
        return resolve({
          projectId: PINS.projectId,
          environmentId: PINS.environmentId,
          databaseServiceId: PINS.databaseServiceId,
          databaseUrlDigest: url ? SV.credentialDigest(url) : null,
          environmentNonce: v[PINS.nonceVariable] || null,
        });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(body);
  });
}

(async () => {
  const { query } = require('../src/lib/db');

  GUARD.reportArtifactDigest();

  // ── 3. THE DATABASE, IDENTIFIED SIX WAYS ─────────────────────────────────
  //
  // The attestation path first. It needs no project token, and the two conditions it does not take
  // on trust are the two that matter most: the attested credential digest must equal the digest of
  // the DATABASE_URL this process is actually using (checked inside verifyAttestation), and the
  // attested nonce must equal the one in the marker row of the database it is connected to
  // (checked by the gate below, unchanged).
  let infra;
  if (HAS_ATTESTATION) {
    const v = ATT.verifyAttestation(process.env[ATT.ATTESTATION_VARIABLE],
      { pins: PINS, credential: process.env.DATABASE_URL });
    if (!v.ok) {
      refuse(`the infrastructure attestation was not accepted: ${v.reason}`,
        'An attestation that does not verify is not weaker evidence; it is none.');
    }
    infra = v.infra;
    ok(`the five Railway facts come from a signed attestation issued ${v.attestedAt}, valid until `
      + `${v.expiresAt} — verified against the committed public key, and this process holds no `
      + 'project token');
  } else {
    note('no attestation present — falling back to a project token, which this process then holds '
      + 'for its whole life. Prefer scripts/sv-attest.js --write.');
    try {
      infra = await fetchInfra();
    } catch (e) {
      refuse(`the pinned environment's Railway facts could not be read: ${e.message}`,
        'Not fetched is a refusal, not permission: five of the six conditions would go unevaluated.');
    }
  }

  const id = await SV.assertSyntheticValidationDatabase(query, {
    entrypoint: ENTRY, pins: PINS, infra, credential: process.env.DATABASE_URL,
    // Says where the five facts came from, so the credential condition reports what was actually
    // compared. After the cutover the attested credential is the restricted role, not Railway's.
    infraSource: HAS_ATTESTATION ? 'attestation' : 'railway',
    log: (m) => console.log(m),
  });
  if (!id.ok) {
    refuse('this database is not the synthetic-validation environment.',
      (id.disagreed || []).join('; '));
  }

  // ── 4. THE SCHEMA THE CYCLE ACTUALLY NEEDS ───────────────────────────────
  //
  // A missing table is reported BY NAME. A boot that half-works and fails six phases later is the
  // opposite of identifying a schema incompatibility explicitly.
  {
    const missing = await GUARD.missingTables(query);
    if (missing.length) {
      refuse(`${missing.length} table(s) the office cycle needs are absent: ${missing.join(', ')}.`,
        'Provision this database with scripts/sv-provision.js from a verified artifact.');
    }
    ok(`all ${GUARD.requiredTables().length} tables the cycle needs are present`);
  }

  {
    const bad = GUARD.moduleThatDoesNotLoad();
    if (bad) refuse(bad);
    ok('every office module the cycle uses loads');
  }

  // ── 5. EVERYTHING THIS OFFICE COULD ACT ON MUST BE SYNTHETIC ─────────────
  //
  // Checked against the DATABASE, not against how the fixtures were created: an objective is
  // permitted only if its company is marked `is_synthetic`. A non-synthetic objective is a refusal,
  // not a warning, because the scheduler is about to start acting on whatever it finds.
  //
  // Through the kernel accessor rather than inline SQL — `objectives` is a kernel table and the
  // scope discipline applies to every caller, including a guard, including a script.
  {
    const { activeCount, nonSynthetic } = await require('../src/lib/office/scope')
      .bootstrapActiveObjectiveSyntheticAudit({ query });
    if (nonSynthetic.length) {
      refuse(`${nonSynthetic.length} active objective(s) do not belong to a synthetic company: `
        + `${nonSynthetic.map((r) => `${r.id}→${r.company_id || 'no company'}`).join(', ')}.`,
        'This scheduler may only act on synthetic data.');
    }
    ok(`${activeCount} active objective(s), every one of them owned by a synthetic company`);
  }

  // ── 6. THE CONTAINMENT POSTURE, REPORTED AND NOT CHANGED ─────────────────
  await GUARD.reportContainment(query, { ok, note, refuse });

  // ── 7. THE SCHEDULE. ONE CALL, SHARED WITH server.js ────────────────────
  const { registerOfficeSchedule } = require('../src/lib/office/scheduler');
  const out = registerOfficeSchedule({});

  console.log('');
  console.log(`  REGISTERED  ${out.registered.join(', ') || '(none)'}`);
  if (out.skipped.length) console.log(`  NOT REGISTERED  ${out.skipped.join(', ')}`);
  console.log('');
  console.log('  The synthetic-validation office scheduler is running. It opens no inbound port;');
  console.log('  liveness is in office_scheduler_heartbeats, written on every advancement tick');
  console.log('  including a skipped or stopped one.');

  // Keep the process alive explicitly. node-cron holds a timer, so this is belt and braces — and it
  // means a future change that registers nothing exits instead of idling forever while appearing
  // to work.
  if (!out.registered.length) {
    refuse('no office cron was registered, so this process would idle while appearing to run.',
      'Set OFFICE_INITIATOR_ENABLED=true (and OFFICE_MONITOR_ENABLED=true for the monitor).');
  }

  const shutdown = (sig) => {
    console.log(`[SCHED] ${sig} — stopping`);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.stack ? e.stack : e}\n`);
  process.exit(2);
});
