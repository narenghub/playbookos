#!/usr/bin/env node
// ── THE M7 DEVELOPMENT WORKER API — NOT server.js ───────────────────────────
//
//   M7_DEV_API=yes DATABASE_URL=<dev> WORKER_API_ENABLED=true \
//   WORKER_SECRET_SEAL_KEY=<64 hex> node scripts/dev-worker-api-server.js
//
// This exists so the Mac mini has something to talk to that is NOT the PlaybookOS server.
//
// ── WHY NOT JUST RUN server.js WITH A FLAG ──────────────────────────────────
//
// server.js registers 42 cron jobs at module load, unconditionally. Among them: performance
// scoring, which emails coaching; the command-center briefing, which emails Naresh; the GitHub
// sync, which calls GitHub; and the product shadow read, which connects to the Abiozen Django
// PRODUCTION database through ABIOZEN_DATABASE_URL. A development deploy of server.js would
// register every one of them, and the only thing standing between those crons and a real send
// would be the ABSENCE of provider credentials plus 42 stop rows — that is, configuration.
//
// So this file does not import server.js. No cron is registered because the module that registers
// them is never loaded, and no provider client is constructed because nothing here requires one.
// "No consequential provider integrations" becomes a property of what this process CONTAINS rather
// than of what it has been told not to do. The 42 stop rows (scripts/m7-dev-seed-containment.js)
// remain as a second layer, for the case where somebody runs the real server against the dev
// database anyway.
//
// It serves exactly two things: /health, and /api/worker/*. There is no UI, no auth router, no
// agent, no mailer, no LLM client, no Algolia, no Apollo, no Twilio.
//
// EXIT 2 refused to start

'use strict';

const express = require('express');

// ── REFUSALS, BEFORE A SOCKET IS OPENED ─────────────────────────────────────

// postgres.railway.internal is deliberately NOT here. Railway's private DNS is scoped to a project
// and environment, so inside playnexa-m7-dev that name is the DEVELOPMENT Postgres and cannot reach
// production's. Blocking it forced the only workaround available — giving the dev database a public
// internet address — which weakened a real system to satisfy a check aimed at the wrong thing.
//
// Identity is established below instead, at boot, by asking the database what it contains. That
// answer holds for any URL, and unlike a hostname it catches a dev database restored from a
// production dump. This list keeps only hosts that are publicly reachable AND unambiguously
// production.
const FORBIDDEN_DB_HOSTS = [
  'interchange.proxy.rlwy.net',
];

function refuse(msg, extra) {
  process.stderr.write(`REFUSED: ${msg}\n`);
  if (extra) process.stderr.write(`${extra}\n`);
  process.exit(2);
}

if (process.env.M7_DEV_API !== 'yes') {
  refuse('set M7_DEV_API=yes to confirm this is the development worker API.',
    'This is a deliberate second pair of eyes. This process exposes the worker API and nothing else;\n'
    + 'it is not the PlaybookOS server and must never be deployed as one.');
}
if (process.env.NODE_ENV === 'production') {
  refuse('NODE_ENV=production. This entry point is development-only.');
}
if (!process.env.DATABASE_URL) refuse('DATABASE_URL is not set.');

let dbHost = '';
try { dbHost = new URL(process.env.DATABASE_URL).hostname; } catch (_) {
  refuse('DATABASE_URL is not a URL this process can inspect, so it cannot be cleared as non-production.');
}
for (const h of FORBIDDEN_DB_HOSTS) {
  if (dbHost === h || dbHost.endsWith(`.${h}`)) {
    refuse(`${dbHost} is a production database host.`,
      'The M7 worker API will not be pointed at production data.');
  }
}

// Provider credentials are not merely unused here — their PRESENCE means somebody has pointed a
// production environment at this file, and that is worth stopping for rather than ignoring.
const PROVIDER_VARS = [
  'RESEND_API_KEY', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY', 'APOLLO_API_KEY', 'LINKEDIN_ACCESS_TOKEN', 'ALGOLIA_API_KEY',
  'GOOGLE_REFRESH_TOKEN', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'ABIOZEN_DATABASE_URL',
];
const present = PROVIDER_VARS.filter((v) => process.env[v]);
if (present.length) {
  refuse(`${present.length} provider credential(s) are set in this environment: ${present.join(', ')}`,
    'This process needs none of them and must not run anywhere they exist. Requirement 6 of the M7\n'
    + 'development environment is no consequential provider integrations; a credential that is\n'
    + 'present is one that can be used by a later edit. Remove them from this service.');
}

const WR = require('../src/api/worker.routes');
if (!WR.isMountEnabled(process.env)) {
  refuse(`WORKER_API_ENABLED must be exactly 'true' (it is ${JSON.stringify(process.env.WORKER_API_ENABLED)}).`,
    'The worker API is opt-in by design. This is requirement 3: explicit development-only activation.');
}
if (!/^[0-9a-f]{64}$/i.test(String(process.env.WORKER_SECRET_SEAL_KEY || ''))) {
  refuse('WORKER_SECRET_SEAL_KEY must be 64 hex characters (32 bytes).',
    'Generate one with:  openssl rand -hex 32\nIt is a DEVELOPMENT key. Do not reuse it anywhere else, and do not paste it into a chat.');
}

// ── THE PROCESS ─────────────────────────────────────────────────────────────

const { Pool } = require('pg');

// A small pool: one Mac mini, one task at a time. A dev database does not need 20 connections, and
// a small pool makes a connection leak visible instead of absorbing it.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const query = (sql, params) => pool.query(sql, params);
const withTransaction = async (fn) => {
  const c = await pool.connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; } catch (e) {
    try { await c.query('ROLLBACK'); } catch (_) {}
    throw e;
  } finally { c.release(); }
};

const app = express();
app.disable('x-powered-by');

// Matches server.js, because worker.routes.js verifies signatures over the RAW body and a body
// re-serialised by express would hash differently.
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

// ── WHAT /health HAS TO CARRY, AND WHY ────────────────────────────────────
//
// Owner correction 2026-11-29, point 4: the independent monitor must *"verify expected environment
// identity, production=false, database connectivity and deployed artifact identity."* A monitor can
// only check what the endpoint publishes, so all four are published here.
//
// `commit` is a LABEL — asserted by whoever deployed. Owner, 2026-11-25: *"An environment variable
// containing a commit SHA alone is not proof of deployed code identity."* So `artifact` sits beside
// it: a digest measured from this container's own files at boot, by this process. The monitor pins
// the digest; the label is for a human comparing the two. A service uploaded rather than
// git-deployed has no RAILWAY_GIT_COMMIT_SHA at all, which is why PLAYNEXA_COMMIT is read as well —
// and why reporting the label alone would have been worthless on exactly this service.
//
// `environment` is the PINNED id this process proved itself against, never a name: the name
// `production` is used by this very environment and decides nothing anywhere in this system.
const BOOT = { artifact: null, environment: null };

app.get('/health', async (req, res) => {
  let db = 'unknown';
  try { await query('SELECT 1'); db = 'connected'; } catch (e) { db = 'error'; }
  res.json({
    status: db === 'connected' ? 'ok' : 'degraded',
    service: 'm7-dev-worker-api',
    production: false,
    db,
    commit: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.PLAYNEXA_COMMIT || null,
    artifact: BOOT.artifact,
    environment: BOOT.environment,
    worker_api: 'enabled',
  });
});

app.use('/api', WR.createWorkerRouter({
  enable: true, query, withTransaction, env: process.env,
}));

// Anything else does not exist here. Said explicitly so a request to /api/auth/login against this
// host returns a clear 404 rather than looking like a broken production server.
app.use((req, res) => {
  res.status(404).json({
    ok: false,
    code: 'not_this_service',
    detail: 'This is the M7 development worker API. It serves /health and /api/worker/* only.',
  });
});

// ── IDENTIFY THE DATABASE BEFORE SERVING A SINGLE REQUEST ──────────────────
//
// The worker API writes: it leases tasks, records results and writes audit rows. So it establishes
// what it is connected to before it accepts anything, and exits rather than serving against a
// database it cannot identify as development. A refusal at boot is visible in the deploy log; a
// wrong database discovered later is visible in somebody's data.
const IDENTITY = require('./lib/db-identity');

const port = Number(process.env.PORT) || 3100;
let server = null;

// ── TWO WAYS A DATABASE MAY PROVE IT IS NOT PRODUCTION ─────────────────────
//
// The gated development database holds nothing but the M7 subsystem's own tables, so
// `assertDevelopmentDatabase` can identify it. The synthetic-validation database holds the full
// production SCHEMA with synthetic rows in it, and that same detector correctly calls it
// `production_fingerprint` — populated `users` and `companies` are precisely its fingerprint.
//
// Weakening the detector to let the second one through was never an option: it is the one check
// that catches a development database restored from a production dump. So that environment proves
// itself the other way, through the six-way synthetic-validation gate.
//
// WITHOUT `PLAYNEXA_SV_CONFIRM=yes` THIS FILE BEHAVES EXACTLY AS BEFORE. The gated service does not
// set it, takes the original branch, and none of its refusals change. The alternative is opt-in by
// an explicit marker, the same shape as every other switch in this file.
async function identifyTarget() {
  const log = (m) => console.log(`[m7-dev-worker-api]${m ? ` ${m}` : ''}`);
  if (String(process.env.PLAYNEXA_SV_CONFIRM) !== 'yes') {
    return IDENTITY.assertDevelopmentDatabase(query, { log });
  }

  const PINS = require('./lib/sv-pins');
  const SV = require('./lib/sv-identity');
  const ATT = require('./lib/sv-attestation');

  // ── THE NARROWER BOUNDARY ──────────────────────────────────────────────
  //
  // Owner, 2026-11-29: the project token in this API is *"an outstanding security concern"*, and
  // *"removing it from process.env alone is not sufficient"*. It is not: the credential is still
  // delivered to the container and readable by anything that runs before the delete.
  //
  // So the five Railway facts can arrive as a SIGNED ATTESTATION instead, verified against a public
  // key committed to this repository. This process then holds no credential that can create a
  // service, read a variable or delete anything — while every condition the gate checks still has
  // to agree, because the gate is unchanged and receives the same `infra` shape.
  //
  // Two of the five are not taken on trust even then: the attested credential digest must equal
  // the digest of the DATABASE_URL this process is using, and the attested nonce must equal the
  // one in the marker row of the database it is connected to. Those are live and local.
  const attestation = String(process.env[ATT.ATTESTATION_VARIABLE] || '').trim();
  if (attestation) {
    const v = ATT.verifyAttestation(attestation,
      { pins: PINS, credential: process.env.DATABASE_URL });
    if (!v.ok) {
      log(`  REFUSED — the infrastructure attestation was not accepted: ${v.reason}`);
      return { ok: false, verdict: 'refused' };
    }
    log(`  ok    the five Railway facts come from a signed attestation issued ${v.attestedAt}, `
      + `valid until ${v.expiresAt}; this process holds no project token`);
    return SV.assertSyntheticValidationDatabase(query, {
      entrypoint: 'scripts/dev-worker-api-server.js',
      pins: PINS, infra: v.infra, credential: process.env.DATABASE_URL, log,
      // The facts came from the signed attestation, so the credential condition must say that
      // rather than claiming the Railway-issued credential — which, after the cutover to the
      // restricted role, it deliberately is not.
      infraSource: 'attestation',
    });
  }

  if (!process.env.RAILWAY_TOKEN) {
    log(`  REFUSED — PLAYNEXA_SV_CONFIRM is set but neither ${ATT.ATTESTATION_VARIABLE} nor `
      + 'RAILWAY_TOKEN is. Five of the six identity conditions are Railway facts for the pinned '
      + 'ids, and not evaluated is a refusal.');
    return { ok: false, verdict: 'refused' };
  }
  log('  --    no attestation present — falling back to a project token, which this process then '
    + 'holds for its whole life. Prefer scripts/sv-attest.js --write.');
  const https = require('node:https');
  const infra = await new Promise((resolve, reject) => {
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
        if (parsed.errors) return reject(new Error(parsed.errors.map((e) => e.message).join('; ')));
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

  return SV.assertSyntheticValidationDatabase(query, {
    entrypoint: 'scripts/dev-worker-api-server.js',
    pins: PINS, infra, credential: process.env.DATABASE_URL, log,
    infraSource: 'railway',
  });
}

/**
 * Measure this container's own files. In-process on purpose: a digest taken anywhere else proves
 * the archive was faithful, not that THIS process is running it. Never fatal — an API that refused
 * to serve because it could not hash itself would be an outage caused by its own evidence
 * gathering, and `artifact: null` is a visible, honest absence that a pinned monitor rejects.
 */
function measureArtifact() {
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  try {
    const out = execFileSync(process.execPath,
      [path.join(__dirname, 'artifact-digest.js'), '--json'], { encoding: 'utf8', timeout: 60000 });
    return JSON.parse(out).digest || null;
  } catch (e) {
    console.error(`[m7-dev-worker-api] artifact digest not measured: ${String(e.message).slice(0, 120)}`);
    return null;
  }
}

(async () => {
  BOOT.artifact = measureArtifact();
  if (String(process.env.PLAYNEXA_SV_CONFIRM) === 'yes') {
    BOOT.environment = require('./lib/sv-pins').environmentId;
  }
  const identified = await identifyTarget();
  if (!identified.ok) {
    console.error(`REFUSED: the database was not identified as an approved target `
      + `(${identified.verdict}). Nothing is served.`);
    await pool.end().catch(() => {});
    process.exit(2);
  }
  start();
})().catch(async (e) => {
  console.error(`REFUSED: the database could not be identified: ${String(e.message).slice(0, 200)}`);
  await pool.end().catch(() => {});
  process.exit(2);
});

function start() {
server = app.listen(port, () => {
  console.log(`[m7-dev-worker-api] listening on ${port}`);
  console.log(`[m7-dev-worker-api] database host: ${dbHost}`);
  console.log(`[m7-dev-worker-api] labelled commit: ${process.env.RAILWAY_GIT_COMMIT_SHA || process.env.PLAYNEXA_COMMIT || '(unset)'}`);
  console.log(`[m7-dev-worker-api] artifact digest (measured here): ${BOOT.artifact || '(not measured)'}`);
  console.log('[m7-dev-worker-api] crons registered: 0 (server.js is not loaded by this process)');
  console.log('[m7-dev-worker-api] provider clients constructed: 0');
  console.log('[m7-dev-worker-api] routes: GET /health, POST /api/worker/{enroll,claim,heartbeat,result}, GET /api/worker/lease/:runId');
});
}

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    console.log(`[m7-dev-worker-api] ${sig} — closing`);
    if (!server) { pool.end().then(() => process.exit(0), () => process.exit(0)); return; }
    server.close(() => pool.end().then(() => process.exit(0), () => process.exit(0)));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}

module.exports = { app };
