#!/usr/bin/env node
// ── PROVISION THE SYNTHETIC-VALIDATION DATABASE ─────────────────────────────
//
//   RAILWAY_TOKEN=… DATABASE_URL=… node scripts/sv-provision.js --apply
//   RAILWAY_TOKEN=… DATABASE_URL=… node scripts/sv-provision.js           # plan only
//
//     exit 0 = provisioned (or the plan printed) · 1 = a step failed · 2 = refused
//
// Owner directive 2026-11-29. Decision 2 approves the full migration chain with its seeds audited;
// Decision 3 the six-way identity; Decision 4 the fixture manifest. This is the one script that
// performs them, in the one order that works, and it is a DECLARED entrypoint in sv-identity.js.
//
// ── THE ORDER IS THE DESIGN ─────────────────────────────────────────────────
//
//   0. refuse unless this is an empty database in the PINNED environment
//   1. migrate the production chain, seeds: false
//   2. SANITIZE — remove the chain's real-world rows, by id
//   3. install the marker, carrying the nonce already set on the pinned environment
//   4. load the declared synthetic fixtures
//   5. verify: the six-way gate must now accept, and the inventory must be clean
//
// Step 2 is not optional and it is not cosmetic. `scripts/audit-synthetic-validation-seeds-db.js`
// ran the approved chain and found that it inserts a NAMED REAL EMPLOYEE — unconditionally, from
// `migrateSchemas()`, at a domain that is not reserved — along with the real company, its actual
// revenue plan, its actual milestones and a real counterparty. None of that comes from a step
// called `seed`. Without step 2 the environment holds real people's records, and
// `check-synthetic-validation-identity-db.js` §14 asserts exactly that: the migrated-but-
// unsanitized database is REFUSED.
//
// ── WHY --apply IS REQUIRED ─────────────────────────────────────────────────
//
// Step 2 deletes from `users` and `companies`. Without `--apply` this prints the plan and the
// counts it WOULD remove and writes nothing. The plan is worth reading once before it runs, and a
// script whose default is to delete is a script somebody runs by accident.

'use strict';

const https = require('node:https');
const SV = require('./lib/sv-identity');
const FIX = require('./lib/sv-fixtures');
const PINS = require('./lib/sv-pins');
const IDENT = require('./lib/db-identity');

const ENTRY = 'scripts/sv-provision.js';
const APPLY = process.argv.includes('--apply');

let failed = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { failed += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 300)}`); };
const note = (m) => console.log(`  --    ${m}`);
const head = (m) => console.log(`\n  ── ${m} ──\n`);
const die = (code, msg) => { process.stderr.write(`\nREFUSED  ${msg}\n\n`); process.exit(code); };

// ── REFUSALS BEFORE ANYTHING IS READ ───────────────────────────────────────
if (!process.env.DATABASE_URL) die(2, 'DATABASE_URL is not set.');
if (!process.env.RAILWAY_TOKEN) {
  die(2, 'RAILWAY_TOKEN is not set. Five of the six identity conditions are Railway facts for the '
    + 'pinned ids, and provisioning without being able to check them would install a marker into '
    + 'whatever database happened to be configured.');
}
// ── THE PROVIDER CREDENTIALS COME FIRST ────────────────────────────────────
//
// Before the pins, deliberately. These were below the pin check in the first version, which made
// them UNREACHABLE in the only state this script could be run in before provisioning — the guard
// existed, could not be exercised, and the refusal that fired was the lesser one. A guard whose
// order means it never runs is a guard nobody has tested.
//
// Same nine the development scheduler refuses to boot with. Listed here too because provisioning
// runs earlier than the scheduler, and a database created by a process that can reach a provider
// is a database that can be reached from one.
const FORBIDDEN_CREDENTIALS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'RESEND_API_KEY',
  'TWILIO_AUTH_TOKEN', 'APOLLO_API_KEY', 'LINKEDIN_ACCESS_TOKEN', 'GOOGLE_REFRESH_TOKEN',
  'GOOGLE_SERVICE_ACCOUNT_JSON', 'ALGOLIA_API_KEY'];
for (const k of FORBIDDEN_CREDENTIALS) {
  if (process.env[k]) {
    die(2, `${k} is set in this process. Provisioning the validation environment must not run `
      + 'anywhere a real provider can be reached.');
  }
}
// Decision 5 / §8: a negative pin, by name. The token should make this impossible; a refusal that
// names the production project is easier to act on than `Not Authorized`.
if (PINS.projectId === PINS.refuseProjectId) {
  die(2, 'the pinned project IS the production project. Nothing will be migrated.');
}
if (!PINS.environmentId || !PINS.databaseServiceId) {
  die(2, 'scripts/lib/sv-pins.js has no environment or database service id, so there is no pinned '
    + 'environment to provision. Create the environment and its Postgres service, read their ids '
    + 'back from the API, and commit them to sv-pins.js first — never typed from a screenshot.');
}

function gql(query, variables) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ query, variables });
    const req = https.request({
      hostname: 'backboard.railway.com', path: '/graphql/v2', method: 'POST',
      headers: { 'Project-Access-Token': process.env.RAILWAY_TOKEN,
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      timeout: 30000,
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(out)); } catch { reject(new Error(out.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(payload);
  });
}

/** The five infrastructure facts, by PINNED id. No environment name is read for any purpose. */
async function fetchInfra() {
  const r = await gql(
    `query($p:String!,$e:String!,$s:String!){
       variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
    { p: PINS.projectId, e: PINS.environmentId, s: PINS.databaseServiceId });
  if (r.errors) {
    throw new Error(`the pinned environment's variables could not be read: `
      + `${r.errors.map((e) => e.message).join('; ').slice(0, 200)}`);
  }
  const v = r.data.variables || {};
  const url = v.DATABASE_URL || v.DATABASE_PRIVATE_URL || null;
  return {
    projectId: PINS.projectId,
    environmentId: PINS.environmentId,
    databaseServiceId: PINS.databaseServiceId,
    databaseUrlDigest: url ? SV.credentialDigest(url) : null,
    environmentNonce: v[PINS.nonceVariable] || null,
  };
}

(async () => {
  console.log(`\n  PROVISIONING THE SYNTHETIC-VALIDATION DATABASE${APPLY ? '' : '  (PLAN ONLY)'}\n`);

  const infra = await fetchInfra().catch((e) => die(2, e.message));

  // ══ 0. IS THIS THE RIGHT DATABASE, AND IS IT EMPTY? ══════════════════════
  head('0. the database this process is pointed at');

  const { query } = require('../src/lib/db');

  // The credential in use must be the one Railway issues for the PINNED service. Checked here,
  // before a single statement is run, because every refusal after this point is too late.
  if (!infra.databaseUrlDigest) {
    die(2, 'Railway reports no DATABASE_URL for the pinned database service, so the credential in '
      + 'use cannot be confirmed to be that service\'s.');
  }
  if (SV.credentialDigest(process.env.DATABASE_URL) !== infra.databaseUrlDigest) {
    die(2, 'the DATABASE_URL in this process is NOT the one Railway issues for the pinned database '
      + 'service in the pinned environment. Nothing will be migrated. (No URL is printed.)');
  }
  ok('the credential in use is the pinned database service\'s (digests match; no URL is printed)');

  if (!infra.environmentNonce) {
    die(2, `${PINS.nonceVariable} is not set on the pinned environment. Set it to 32 random bytes `
      + 'hex-encoded — once, as a service variable — before provisioning: the marker records it, '
      + 'and the gate compares the two. Minting it here would mean the database and the '
      + 'environment agreed because one process wrote both.');
  }
  ok(`${PINS.nonceVariable} is set on the pinned environment`);

  const baseline = await IDENT.identifyDatabase(query);
  if (baseline.verdict === IDENT.VERDICT.CANNOT_TELL) {
    die(2, `the database could not be inspected: ${baseline.detail}`);
  }
  if (baseline.tables.length === 0) {
    ok('the database is empty — nothing has been created here yet');
  } else if (baseline.tables.includes(SV.MARKER_TABLE)) {
    die(2, 'this database already carries a synthetic-validation marker. The marker is immutable '
      + 'by database trigger, so re-provisioning starts from a NEW database rather than an '
      + 'overwrite. Use scripts/sv-inventory.js to see what is in this one.');
  } else {
    die(2, `the database already holds ${baseline.tables.length} table(s) and no marker `
      + `(${baseline.verdict}). Provisioning runs against an empty database only — a half-built `
      + 'one is the state this refuses to guess about.');
  }

  if (!APPLY) {
    head('the plan');
    note('1. migrate-all.runAll(query, { seeds: false })  — the full approved chain');
    note('   plus migrateWorkerIdentity, migrateWorkerTasks, migrateWorkerAudit,');
    note('   installSyntheticIsolation, migrateMemory');
    note('2. SANITIZE — the chain\'s own real-world rows, read as ids and deleted by id:');
    for (const r of FIX.SANITIZE_RULES) note(`     ${r.table.padEnd(18)} ${r.reason.slice(0, 90)}`);
    note('3. install the marker, with the nonce already set on the pinned environment');
    note(`4. load ${FIX.FIXTURES.companies.length} synthetic companies, `
      + `${FIX.FIXTURES.users.length} users, ${FIX.FIXTURES.senderIdentities.length} declared `
      + `senders, ${FIX.FIXTURES.objectives.length} objectives`);
    note('5. verify the six-way gate accepts and the inventory is clean');
    console.log('\n  Nothing was written. Re-run with --apply.\n');
    process.exit(0);
  }

  // ══ 1. THE CHAIN ═════════════════════════════════════════════════════════
  head('1. the approved migration chain, seeds: false');

  const DB = require('../src/lib/db');
  await DB.initDB();
  const chain = await require('../src/lib/migrate-all').runAll(query, { seeds: false });
  await require('../src/lib/worker/identity').migrateWorkerIdentity(query);
  await require('../src/lib/worker/leases').migrateWorkerTasks(query);
  await require('../src/lib/worker/audit').migrateWorkerAudit(query).catch(() => {});
  await require('../src/lib/worker/synthetic-isolation').installSyntheticIsolation(query);
  await require('../src/lib/office/memory').migrateMemory(query);
  const tableCount = (await query(
    `SELECT COUNT(*)::int AS n FROM pg_tables WHERE schemaname = current_schema()`)).rows[0].n;
  ok(`the chain applied — ${tableCount} tables`);
  if (chain && chain.failed) bad(`${chain.failed} required step(s) failed`);

  // ══ 2. SANITIZE ══════════════════════════════════════════════════════════
  head('2. the chain\'s real-world rows, removed by id');

  const rep = await FIX.sanitize(query, { confirmed: 'synthetic-validation-provisioning' });
  for (const r of rep.removed) note(`${r.table.padEnd(26)} ${r.count} row(s) removed`);
  for (const r of rep.refusals) bad(`${r.table}: ${r.detail}`);
  if (!rep.refusals.length) {
    ok(`${rep.removed.reduce((s, r) => s + r.count, 0)} rows removed across `
      + `${rep.removed.length} tables, each read as an id first and deleted by that id`);
  }

  // ══ 3. THE MARKER ════════════════════════════════════════════════════════
  head('3. the marker');

  await SV.migrateMarker(query);
  await SV.installMarker(query, {
    projectId: PINS.projectId,
    environmentId: PINS.environmentId,
    databaseServiceId: PINS.databaseServiceId,
    nonce: infra.environmentNonce,
  });
  ok('installed, carrying the nonce the pinned environment already holds — and immutable: UPDATE '
    + 'and DELETE on it are refused by a database trigger');

  // ══ 4. THE FIXTURES ══════════════════════════════════════════════════════
  head('4. the declared synthetic fixtures');

  const loaded = await FIX.loadFixtures({ query });
  ok(`${loaded.companies} synthetic companies, ${loaded.users} users, ${loaded.memberships} `
    + `memberships, ${loaded.senders} declared senders, ${loaded.objectives} active objectives`);

  // ══ 5. VERIFY ════════════════════════════════════════════════════════════
  head('5. the environment identifies itself');

  const id = await SV.assertSyntheticValidationDatabase(query, {
    entrypoint: ENTRY, pins: PINS, infra, credential: process.env.DATABASE_URL });
  if (!id.ok) bad('the provisioned database does not identify as the synthetic-validation environment');

  const inv = await FIX.inventory(query);
  if (inv.ok) {
    ok(`every row in all ${inv.populated.length} populated tables is accounted for`);
  } else {
    for (const u of inv.unclassified) bad(`${u.table}: ${u.why}`);
    for (const t of inv.notEmpty) bad(`${t.table} must be empty and holds ${t.rows} row(s)`);
  }

  console.log(`\n  ${failed ? 'PROVISIONING FAILED' : 'PROVISIONED'} — ${failed} failure(s)\n`);
  if (!failed) {
    console.log('  Run scripts/sv-inventory.js at any time for the standing answer to what is in');
    console.log('  here. It is read-only and does not require this script.\n');
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  process.stderr.write(`\nREFUSED  ${e && e.stack ? e.stack : e}\n\n`);
  process.exit(2);
});
