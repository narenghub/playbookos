#!/usr/bin/env node
// ── ACTIVATION IS AN EXPLICIT ACT, NOT A MIGRATION SIDE EFFECT ──────────────
//
//   node scripts/activate-connector.js sam_sgs                      # plan only
//   DATABASE_URL=… PLAYNEXA_ACTIVATE_CONFIRM=yes \
//     node scripts/activate-connector.js sam_sgs --apply
//
// ── WHY THIS SCRIPT HAS TO EXIST ────────────────────────────────────────────
//
// Found on 2026-12-01 while flipping `activated: true` in the connector seed, after the owner
// authorized sam_sgs. The seed's upsert is:
//
//     ON CONFLICT (source_key) DO UPDATE SET
//       display_name, base_url, kind, auth_mode, access_mode, daily_call_ceiling, notes
//
// `activated` IS NOT IN THAT LIST, and that is deliberate and right. A migration runs on every
// deploy, often unattended, and a migration that can switch a data source on is a migration that
// can switch a data source on by accident. So the seed declares INTENT and the database holds
// STATE, and the two are moved by different hands.
//
// The consequence, which is the part worth knowing: editing the seed does nothing to any database
// where the row already exists. Production has had a sam_sgs row since 2026-11-12. Flipping the
// seed and deploying would have changed the code, passed every test, and left discovery inert —
// the most expensive kind of wrong, because everything reports success.
//
// Hence one command, which:
//   · refuses a source the seed does not declare as authorized, so the seed remains the record of
//     what was approved and this cannot be used to switch on something nobody ruled on;
//   · requires DATABASE_URL and an explicit confirmation variable, because an activation typed
//     into the wrong shell is exactly the class of accident the excluded column prevents;
//   · prints the before and after state and changes nothing without --apply;
//   · is reversible by the same command with --deactivate.

'use strict';

const { CONNECTOR_SEED } = require('../src/lib/connectors/schema');

const key = process.argv[2];
const APPLY = process.argv.includes('--apply');
const DEACTIVATE = process.argv.includes('--deactivate');

if (!key || key.startsWith('--')) {
  console.error('usage: activate-connector.js <source_key> [--apply] [--deactivate]');
  process.exit(2);
}

const seed = CONNECTOR_SEED.find((c) => c.source_key === key);
if (!seed) {
  console.error(`"${key}" is not a seeded connector. The seed is the record of what exists;`);
  console.error('this command cannot invent a source.');
  process.exit(2);
}

// THE AUTHORIZATION CHECK. The seed is where an owner ruling is recorded, so a source whose seed
// still says `activated: false` has not been authorized, and no amount of DATABASE_URL makes it so.
if (!DEACTIVATE && seed.activated !== true) {
  console.error(`REFUSED. The seed for "${key}" declares activated: false, so it has not been`);
  console.error('authorized. Activation is an owner ruling recorded in the seed first, and this');
  console.error('command applies that ruling to a database — it does not make one.');
  process.exit(2);
}

(async () => {
  console.log(`── ${DEACTIVATE ? 'DEACTIVATE' : 'ACTIVATE'} ${key} ──────────────────────────────\n`);
  console.log(`seed declares activated: ${seed.activated}`);
  console.log(`auth_mode              : ${seed.auth_mode}`);
  console.log(`daily_call_ceiling     : ${seed.daily_call_ceiling === null ? 'null (unmetered)' : seed.daily_call_ceiling}`);
  console.log(`notes                  : ${String(seed.notes || '').slice(0, 100)}…\n`);

  if (!APPLY) {
    console.log('PLAN ONLY. Nothing has been read from or written to any database.');
    console.log('To apply:');
    console.log(`  DATABASE_URL=… PLAYNEXA_ACTIVATE_CONFIRM=yes node scripts/activate-connector.js ${key} --apply`
      + `${DEACTIVATE ? ' --deactivate' : ''}`);
    return;
  }

  const url = process.env.DATABASE_URL;
  if (!url) { console.error('--apply needs DATABASE_URL. Refusing to guess a connection.'); process.exit(2); }
  if (process.env.PLAYNEXA_ACTIVATE_CONFIRM !== 'yes') {
    console.error('--apply needs PLAYNEXA_ACTIVATE_CONFIRM=yes.');
    console.error('An activation typed into the wrong shell is the accident the excluded column prevents.');
    process.exit(2);
  }

  const { Client } = require('pg');
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    const before = await c.query(
      `SELECT source_key, activated, daily_call_ceiling FROM source_connectors WHERE source_key = $1`,
      [key]);
    if (!before.rows.length) {
      console.error(`no source_connectors row for "${key}" — run the connector migration first.`);
      console.error('This command moves STATE; the migration creates the row.');
      process.exit(1);
    }
    console.log(`before: activated=${before.rows[0].activated} ceiling=${before.rows[0].daily_call_ceiling}`);

    const target = !DEACTIVATE;
    if (before.rows[0].activated === target) {
      console.log(`\nAlready activated=${target}. Nothing to do.`);
      return;
    }

    // The ceiling moves with the activation, because a source switched on without its rate limit
    // is the one configuration nobody wants: source_sync_runs CHECKs calls_made <= call_ceiling,
    // and a NULL ceiling means that check can never fire.
    await c.query(
      `UPDATE source_connectors SET activated = $2, daily_call_ceiling = $3, notes = $4
        WHERE source_key = $1`,
      [key, target, seed.daily_call_ceiling, seed.notes]);

    const after = await c.query(
      `SELECT activated, daily_call_ceiling FROM source_connectors WHERE source_key = $1`, [key]);
    console.log(`after : activated=${after.rows[0].activated} ceiling=${after.rows[0].daily_call_ceiling}`);
    console.log(`\n${key} is now ${target ? 'ACTIVE' : 'INACTIVE'}.`);
    if (target) {
      console.log('Reverse it with the same command plus --deactivate. Stored opportunities,');
      console.log('documents and assessments are untouched either way.');
    }
  } finally {
    await c.end();
  }
})().catch((e) => { console.error(`FAILED ${e.message}`); process.exit(1); });
