#!/usr/bin/env node
// ── PROVISION A DATABASE THAT HAS NEVER BEEN MIGRATED, AND NOTHING ELSE ─────
//
//   node scripts/provision-if-empty.js            # no-op on a migrated database
//   node scripts/provision-if-empty.js --plan     # say what it would do, connect to nothing
//
// Exit 0 when the schema is already present (the overwhelmingly common case) or when provisioning
// succeeded; 1 when provisioning was needed and failed.
//
// ── WHY THIS EXISTS, AND WHY IT IS NOT "RUN THE MIGRATION ON EVERY DEPLOY" ──
//
// Created 2026-12-01 to bring up an isolated STAGING environment. Railway's preDeployCommand is
// `node scripts/migrate-inquiry-direction-check.js --apply` — a single targeted constraint change,
// deliberately chosen over `scripts/migrate.js` for two reasons this file must not undo:
//
//   1. LOCK RISK. The full migration is 55 autocommit steps with no lock timeout anywhere in the
//      chain. Against a live production database that is far more surface than one constraint
//      deserves.
//   2. SEED WRITES. `migrate.js` runs seed steps by default, and one of them INSERTs into
//      molecule_pricing — the table every quotation takes its price from. ON CONFLICT DO NOTHING
//      cannot overwrite a price, but it can add new quotable molecules. That is a business-data
//      write inside something named like a schema migration.
//
// Both objections are about a LIVE, ALREADY-MIGRATED database. Neither applies to one that has
// never been migrated: there is no traffic to lock out, and a fresh database needs its seeds —
// without the company row every kernel-table endpoint returns 503, because every one of those
// tables is company-welded.
//
// So this runs the full migration ONLY when the schema is absent, and otherwise does nothing at
// all. On production the sentinel exists, this prints one line and exits, and the targeted
// pre-deploy that follows is unchanged. Production's deploy behaviour is therefore identical
// before and after this file — which is the property that made it acceptable to add.
//
// ── WHY A SENTINEL TABLE AND NOT THE MIGRATION LEDGER ───────────────────────
//
// `schema_migrations` is created by the migration itself and would be the obvious thing to check.
// It is the wrong thing: a run that created the ledger and then failed on step 3 leaves the ledger
// present and the schema absent, so checking it would report a half-built database as provisioned
// and then hand it to the application. `companies` is the first table the kernel needs and the one
// every other table references, so its absence is the honest signal for "nothing is here yet".

'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

// The table whose absence means "this database has never been migrated". Chosen because every
// company-welded kernel table carries a foreign key to it, so it cannot exist in a database that
// has no schema, and it cannot be missing from one that does.
const SENTINEL = 'companies';

const PLAN_ONLY = process.argv.includes('--plan');

function say(s) { console.log(s); }

if (PLAN_ONLY) {
  say('── PLAN — connects to nothing ─────────────────────────────────────────');
  say(`  1. check whether the table "${SENTINEL}" exists`);
  say('  2. if it exists: print one line and exit 0, changing nothing');
  say('  3. if it does not: run `node scripts/migrate.js` and propagate its exit status');
  say('');
  say('  On an already-migrated database only step 2 happens, so a deploy against production');
  say('  behaves exactly as it did before this file existed.');
  process.exit(0);
}

(async () => {
  // Same connection precedence as scripts/migrate.js: the migrator may hold DDL while the
  // application's role does not. Resolved here only to run the sentinel check; the migration
  // resolves it again for itself.
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) {
    console.error('provision-if-empty: neither MIGRATION_DATABASE_URL nor DATABASE_URL is set.');
    console.error('Refusing to guess a connection.');
    process.exit(1);
  }
  const which = process.env.MIGRATION_DATABASE_URL ? 'MIGRATION_DATABASE_URL' : 'DATABASE_URL';

  const { Client } = require('pg');
  const c = new Client({ connectionString: url });
  try {
    await c.connect();
  } catch (e) {
    // A database that cannot be reached is not an empty database, and must never be treated as
    // one: provisioning would then be attempted against nothing, fail confusingly, and the real
    // fault — a wrong or unreachable connection — would be buried under a migration error.
    console.error(`provision-if-empty: could not connect using ${which}: ${e.message}`);
    console.error('This is a connection fault, NOT an empty database. Nothing was provisioned.');
    process.exit(1);
  }

  let present;
  try {
    const r = await c.query('SELECT to_regclass($1) IS NOT NULL AS present', [`public.${SENTINEL}`]);
    present = r.rows[0].present === true;
  } finally {
    await c.end();
  }

  if (present) {
    say(`provision-if-empty: "${SENTINEL}" exists (via ${which}) — the schema is already present, `
      + 'nothing to provision.');
    process.exit(0);
  }

  say(`provision-if-empty: "${SENTINEL}" is absent (via ${which}) — this database has never been `
    + 'migrated.');
  say('Running the full migration WITH seeds: a fresh database needs the company row, because');
  say('every kernel table is company-welded and without it every endpoint returns 503.');
  say('');

  // spawnSync rather than require(): migrate.js is a process with its own exit-status contract
  // (0 applied, 1 a required step failed, 2 bad usage), and that contract is the thing worth
  // propagating. Importing it would discard exactly the signal the pre-deploy gate reads.
  const res = spawnSync(process.execPath, [path.join(__dirname, 'migrate.js')], {
    stdio: 'inherit',
    env: process.env,
  });

  if (res.error) {
    console.error(`provision-if-empty: could not run the migration: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`provision-if-empty: the migration exited ${res.status} — the database is NOT `
      + 'provisioned and the deploy must not continue.');
    process.exit(1);
  }
  say('');
  say('provision-if-empty: the database is provisioned.');
  process.exit(0);
})().catch((e) => {
  console.error(`provision-if-empty: ${e.message}`);
  process.exit(1);
});
