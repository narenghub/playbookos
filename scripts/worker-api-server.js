#!/usr/bin/env node
// ── THE PRODUCTION WORKER API — A SEPARATE SERVICE, NOT server.js ───────────
//
//   WORKER_API_SERVICE=yes WORKER_API_ENABLED=true \
//   WORKER_SECRET_SEAL_KEY=<64 hex> DATABASE_URL=<production> \
//   node scripts/worker-api-server.js
//
// This is the sibling of scripts/dev-worker-api-server.js, for PRODUCTION data. It exists because
// the office iMac has to claim real tasks for real companies, and the dev entry point refuses
// production on purpose (forbidden hosts, NODE_ENV, assertDevelopmentDatabase) — correctly, and
// those refusals were not loosened. A second file is the honest way to serve production: the dev
// one keeps every refusal it had.
//
// ── WHY NOT A FLAG ON server.js ─────────────────────────────────────────────
//
// src/api/worker.routes.js exports a FACTORY, not a router, specifically so that the repository's
// ordinary mounting idiom fails on it, and a preflight check asserts server.js never names the
// file. That is a real property — "cannot be mounted by accident" rather than "not mounted yet" —
// and mounting it behind an environment variable in server.js would spend it. One unset variable
// would then be all that stood between the main API host and an endpoint that leases executable
// work.
//
// So the worker API runs in its own process, with its own start command, and server.js stays
// unaware of it. The mounting property is preserved rather than argued around.
//
// ── WHAT THIS PROCESS CONTAINS, WHICH IS THE POINT ─────────────────────────
//
// It does not import server.js, so none of the scheduled jobs registered there at module load are
// registered here. No mailer, no LLM client, no Algolia, no Apollo, no Twilio, no agent, no auth
// router, no SPA. "This service sends nothing" is a property of what it CONTAINS, not of what it
// has been told not to do — which is the only version of that claim that survives a later edit.
//
// It serves exactly two things: /health, and /api/worker/*.
//
// ── TWO REFUSALS THAT MATTER MORE HERE THAN IN THE DEV SIBLING ─────────────
//
// 1. MIGRATION_DATABASE_URL must be ABSENT. The worker API leases and records; it must never be
//    able to apply a schema change to production. The dev file did not need this because the dev
//    database was disposable. Here it is the difference between a service that executes work and a
//    service that can rewrite the schema the work runs against.
//
// 2. Provider credentials must be ABSENT. This process needs none of them. Their presence means
//    somebody has pointed the main API's environment at this file, and that is worth stopping for
//    rather than ignoring — a credential that is present is one a later edit can use.
//
// EXIT 2 refused to start

'use strict';

const express = require('express');

// ── REFUSALS, BEFORE A SOCKET IS OPENED ─────────────────────────────────────

function refuse(msg, extra) {
  process.stderr.write(`REFUSED: ${msg}\n`);
  if (extra) process.stderr.write(`${extra}\n`);
  process.exit(2);
}

// A deliberate second pair of eyes, the same shape as the dev sibling's M7_DEV_API marker. This
// process exposes the worker API and nothing else; it is not the PlaybookOS server and must never
// be deployed as one.
if (process.env.WORKER_API_SERVICE !== 'yes') {
  refuse('set WORKER_API_SERVICE=yes to confirm this service is the worker API.',
    'This entry point serves /health and /api/worker/* only. If you meant to start the PlaybookOS\n'
    + 'API, the start command is `node server.js`.');
}

if (!process.env.DATABASE_URL) refuse('DATABASE_URL is not set.');

// See note 1 in the header. A worker API that can migrate is a different and more dangerous thing
// than a worker API.
if (process.env.MIGRATION_DATABASE_URL) {
  refuse('MIGRATION_DATABASE_URL is set on this service.',
    'The worker API leases tasks and records results. It must not hold a credential that can apply\n'
    + 'a schema change to the database it is executing against. Remove the variable from this\n'
    + 'service; migrations belong to the API service\'s pre-deploy step.');
}

// See note 2 in the header.
const PROVIDER_VARS = [
  'RESEND_API_KEY', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY', 'APOLLO_API_KEY', 'LINKEDIN_ACCESS_TOKEN', 'LINKEDIN_CLIENT_SECRET',
  'ALGOLIA_API_KEY', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_SERVICE_ACCOUNT_JSON',
  'ABIOZEN_DATABASE_URL', 'STRIPE_SECRET_KEY', 'SAM_API_KEY', 'GITHUB_TOKEN',
];
const present = PROVIDER_VARS.filter((v) => process.env[v]);
if (present.length) {
  refuse(`${present.length} provider credential(s) are set in this environment: ${present.join(', ')}`,
    'This process needs none of them and must not run anywhere they exist. A credential that is\n'
    + 'present is one that can be used by a later edit. Remove them from this service — it is a\n'
    + 'separate Railway service precisely so its variable set can be this small.');
}

const WR = require('../src/api/worker.routes');
if (!WR.isMountEnabled(process.env)) {
  refuse(`WORKER_API_ENABLED must be exactly 'true' (it is ${JSON.stringify(process.env.WORKER_API_ENABLED)}).`,
    'The worker API is opt-in by design. Truthiness is not accepted: \'false\', \'0\' and \'yes\' are\n'
    + 'all refusals, so a half-configured service does not quietly serve.');
}

if (!/^[0-9a-f]{64}$/i.test(String(process.env.WORKER_SECRET_SEAL_KEY || ''))) {
  refuse('WORKER_SECRET_SEAL_KEY must be 64 hex characters (32 bytes).',
    'This key seals the per-worker secrets in the database. Generate it with Railway\'s own variable\n'
    + 'generator, or `openssl rand -hex 32`, and set it directly in the service\'s variables.\n'
    + 'Do not paste it into a chat, a commit, or a log.');
}

// ── THE PROCESS ─────────────────────────────────────────────────────────────

const { Pool } = require('pg');

// A small pool on purpose: one iMac, one task at a time. A small pool makes a connection leak
// visible instead of absorbing it.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.WORKER_API_POOL_MAX) || 6,
  ssl: /\bsslmode=disable\b/.test(process.env.DATABASE_URL) ? false : { rejectUnauthorized: false },
});
const query = (sql, params) => pool.query(sql, params);
const withTransaction = async (fn) => {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    try { await c.query('ROLLBACK'); } catch (_) { /* the original error is the one worth raising */ }
    throw e;
  } finally {
    c.release();
  }
};

const app = express();
app.disable('x-powered-by');

// Matches server.js, because worker.routes.js verifies signatures over the RAW body and a body
// re-serialised by express would hash differently — which would surface as 'bad_signature' on every
// request, the confusing failure.
app.use(express.json({ limit: '1mb', verify: (req, res, buf) => { req.rawBody = buf; } }));

// ── /health ─────────────────────────────────────────────────────────────────
//
// `commit` is a LABEL, asserted by whoever deployed; an environment variable holding a SHA is not
// proof of deployed code identity. So `artifact` sits beside it when it can be measured: a digest
// taken from this container's own files, by this process. A monitor pins the digest; the label is
// for a human comparing the two.
//
// Unlike the worker CLIENT, this service does listen — so Railway's healthcheckPath may point here.
const BOOT = { artifact: null, startedAt: new Date().toISOString() };

app.get('/health', async (req, res) => {
  let db = 'unknown';
  try { await query('SELECT 1'); db = 'connected'; } catch (_) { db = 'error'; }
  res.json({
    status: db === 'connected' ? 'ok' : 'degraded',
    service: 'worker-api',
    db,
    commit: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.PLAYNEXA_COMMIT || null,
    artifact: BOOT.artifact,
    environment: process.env.RAILWAY_ENVIRONMENT_NAME || null,
    worker_api: 'enabled',
    started_at: BOOT.startedAt,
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
    detail: 'This is the worker API. It serves /health and /api/worker/* only.',
  });
});

/**
 * Measure this container's own files, in-process: a digest taken anywhere else proves the archive
 * was faithful, not that THIS process is running it. Never fatal — a service that refused to serve
 * because it could not hash itself would be an outage caused by its own evidence gathering, and
 * `artifact: null` is a visible, honest absence rather than a wrong answer.
 */
function measureArtifact() {
  try {
    const { execFileSync } = require('node:child_process');
    const path = require('node:path');
    const fs = require('node:fs');
    const digester = path.join(__dirname, 'artifact-digest.js');
    if (!fs.existsSync(digester)) return null;
    const out = execFileSync(process.execPath, [digester, '--json'], {
      encoding: 'utf8', timeout: 60000,
    });
    return JSON.parse(out).digest || null;
  } catch (_) {
    return null;
  }
}

const port = Number(process.env.PORT) || 3100;

function start() {
  BOOT.artifact = measureArtifact();
  const server = app.listen(port, () => {
    console.log(`[worker-api] listening on ${port}`);
    console.log(`[worker-api] commit=${process.env.RAILWAY_GIT_COMMIT_SHA || process.env.PLAYNEXA_COMMIT || 'unset'} `
      + `artifact=${BOOT.artifact || 'unmeasured'}`);
    console.log('[worker-api] serving /health and /api/worker/* only; no scheduled jobs registered');
  });

  // Railway stops a service with SIGTERM. Close the listener first so no request is accepted
  // mid-shutdown, then drain the pool. A lease already held by the iMac is unaffected: it expires
  // on its own clock and the worker re-claims, which is the recovery path the lease design exists
  // for.
  const stop = (sig) => {
    console.log(`[worker-api] ${sig} — closing`);
    server.close(() => { pool.end().finally(() => process.exit(0)); });
    setTimeout(() => process.exit(0), 10000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}

if (require.main === module) start();

module.exports = { app, start, PROVIDER_VARS };
