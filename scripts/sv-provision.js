#!/usr/bin/env node
// ── PROVISION THE SYNTHETIC-VALIDATION DATABASE FROM A VERIFIED ARTIFACT ────
//
//   RAILWAY_TOKEN=… DATABASE_URL=… node scripts/sv-provision.js --artifact <dir> [--apply]
//
//     exit 0 = provisioned (or the plan printed) · 1 = a step failed · 2 = refused
//
// Owner directive 2026-11-29 (second): *"Preserve the previous directive prohibiting real business
// records from ever entering persistent validation storage. Do not execute the migration chain
// followed by sanitization directly against the persistent Railway database. Use the verified clean
// schema and reviewed configuration artifact prepared from disposable infrastructure."*
//
// ── WHAT CHANGED, AND WHY THE OWNER WAS RIGHT ───────────────────────────────
//
// The first version of this script ran the approved migration chain against the persistent database
// and then deleted the real-world rows the chain inserts — a named real employee, the real company,
// its revenue plan. That is a weaker property than it looks: the rows exist in persistent storage,
// briefly but really; a deleted row is a dead tuple until VACUUM, it is in the write-ahead log, and
// it is in any backup that ran in between. "Deleted immediately afterwards" describes an intention,
// not the contents of the storage.
//
// So the chain now runs on disposable infrastructure in `sv-build-schema-artifact.js`, and only the
// SCHEMA and a reviewed configuration set cross over. The real records never exist here at all.
//
// ── THE ORDER ───────────────────────────────────────────────────────────────
//
//   0. refuse unless this is the PINNED empty database, reached by its own credential
//   1. verify the artifact: its manifest says verified, and both digests still match
//   2. apply schema.sql with ON_ERROR_STOP=1 — all of it, or none of it
//   3. load the reviewed configuration rows
//   4. install the marker, carrying the nonce the environment already holds
//   5. load the declared synthetic fixtures
//   6. verify: the six-way gate, the inventory, runtime privileges, cross-environment isolation

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const SV = require('./lib/sv-identity');
const FIX = require('./lib/sv-fixtures');
const PINS = require('./lib/sv-pins');
const IDENT = require('./lib/db-identity');

const ROOT = path.join(__dirname, '..');
const ENTRY = 'scripts/sv-provision.js';
const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const APPLY = argv.includes('--apply');
// --reset drops the public schema before applying. It is guarded by the marker-ROW check above:
// an environment that was ever provisioned refuses before this flag is consulted, so it can only
// ever discard the debris of a run that failed partway.
const RESET = argv.includes('--reset');
const ARTIFACT = arg('artifact');

let failed = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { failed += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 300)}`); };
const note = (m) => console.log(`  --    ${m}`);
const head = (m) => console.log(`\n  ── ${m} ──\n`);
const die = (code, msg) => { process.stderr.write(`\nREFUSED  ${msg}\n\n`); process.exit(code); };

// ── REFUSALS BEFORE ANYTHING IS READ ───────────────────────────────────────
//
// The provider credentials come FIRST, deliberately. They were below the pin check in the first
// version, which made them unreachable in the only state this script could be run in before
// provisioning — the guard existed, could not be exercised, and the refusal that fired was the
// lesser one. A guard whose order means it never runs is a guard nobody has tested.
const FORBIDDEN_CREDENTIALS = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'RESEND_API_KEY',
  'TWILIO_AUTH_TOKEN', 'APOLLO_API_KEY', 'LINKEDIN_ACCESS_TOKEN', 'GOOGLE_REFRESH_TOKEN',
  'GOOGLE_SERVICE_ACCOUNT_JSON', 'ALGOLIA_API_KEY'];
for (const k of FORBIDDEN_CREDENTIALS) {
  if (process.env[k]) {
    die(2, `${k} is set in this process. Provisioning the validation environment must not run `
      + 'anywhere a real provider can be reached.');
  }
}
if (PINS.projectId === PINS.refuseProjectId) {
  die(2, 'the pinned project IS the production project. Nothing will be migrated.');
}
if (!process.env.DATABASE_URL) die(2, 'DATABASE_URL is not set.');
if (!process.env.RAILWAY_TOKEN) {
  die(2, 'RAILWAY_TOKEN is not set. Five of the six identity conditions are Railway facts for the '
    + 'pinned ids, and provisioning without being able to check them would install a marker into '
    + 'whatever database happened to be configured.');
}
if (!ARTIFACT) {
  die(2, 'no --artifact <dir>. The migration chain must NOT be run against this database: build a '
    + 'verified artifact on disposable infrastructure with scripts/sv-build-schema-artifact.js '
    + 'first, and pass its directory here.');
}
if (!PINS.environmentId || !PINS.databaseServiceId) {
  die(2, 'scripts/lib/sv-pins.js has no environment or database service id, so there is no pinned '
    + 'environment to provision. Read both back from the API and commit them — never typed from a '
    + 'screenshot.');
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

// `projectId` is a parameter, not PINS.projectId: the gated database now lives in a DIFFERENT
// PROJECT, and a lookup hard-wired to this project's id would have asked the wrong one and reported
// "no database URL" — which reads as "the comparison could not be made" and is one short step from
// "the comparison passed".
const variablesFor = async (projectId, environmentId, serviceId) => {
  const r = await gql(
    `query($p:String!,$e:String!,$s:String!){ variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
    { p: projectId, e: environmentId, s: serviceId });
  if (r.errors) throw new Error(r.errors.map((e) => e.message).join('; ').slice(0, 200));
  return r.data.variables || {};
};

/** The five infrastructure facts, by PINNED id. No environment name is read for any purpose. */
async function fetchInfra() {
  const v = await variablesFor(PINS.projectId, PINS.environmentId, PINS.databaseServiceId);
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
  console.log(`\n  PROVISIONING FROM A VERIFIED ARTIFACT${APPLY ? '' : '  (PLAN ONLY)'}\n`);

  const infra = await fetchInfra().catch((e) => die(2,
    `the pinned environment's variables could not be read: ${e.message}. If this says Not `
    + 'Authorized, the token is scoped to another environment and does not reach this one.'));

  const { query } = require('../src/lib/db');

  // ══ 0. IS THIS THE RIGHT DATABASE, AND IS IT EMPTY? ══════════════════════
  head('0. the database this process is pointed at');

  if (!infra.databaseUrlDigest) {
    die(2, 'Railway reports no DATABASE_URL for the pinned database service, so the credential in '
      + 'use cannot be confirmed to be that service\'s.');
  }
  if (SV.credentialDigest(process.env.DATABASE_URL) !== infra.databaseUrlDigest) {
    die(2, 'the DATABASE_URL in this process is NOT the one Railway issues for the pinned database '
      + 'service in the pinned environment. Nothing will be applied. (No URL is printed.)');
  }
  ok('the credential in use is the pinned database service\'s (digests match; no URL is printed)');

  if (!infra.environmentNonce) {
    die(2, `${PINS.nonceVariable} is not set on the pinned environment. It must exist on the `
      + 'environment BEFORE the marker records it — minting it here would mean the database and '
      + 'the environment agreed because one process wrote both.');
  }
  ok(`${PINS.nonceVariable} is set on the pinned environment`);

  const baseline = await IDENT.identifyDatabase(query);
  if (baseline.verdict === IDENT.VERDICT.CANNOT_TELL) {
    die(2, `the database could not be inspected: ${baseline.detail}`);
  }
  // ── THE MARKER ROW, NOT THE MARKER TABLE ─────────────────────────────────
  //
  // This asked whether the marker TABLE existed, and that was wrong from the moment the artifact
  // started carrying the marker's DDL — which it does by design, so the persistent database gets
  // the table and its immutability trigger without running a migration here. The table therefore
  // exists the instant the schema is applied, and a run that got as far as step 2 and then failed
  // left every later attempt refusing "this database already carries a marker" when it carried no
  // marker at all. The check named a thing that was present and meant a thing that was not.
  //
  // What makes a database already-provisioned is a marker ROW. Asked with to_regclass first, so a
  // database without the table answers "no row" rather than raising.
  let markerRows = 0;
  if (baseline.tables.includes(SV.MARKER_TABLE)) {
    markerRows = (await query(
      `SELECT COUNT(*)::int AS n FROM ${SV.MARKER_TABLE}`)).rows[0].n;
  }
  if (markerRows) {
    die(2, 'this database already carries a synthetic-validation marker ROW, which is immutable by '
      + 'database trigger. Re-provisioning starts from a NEW database, not an overwrite. Use '
      + 'scripts/sv-inventory.js to see what is in this one.');
  }
  if (baseline.tables.length && !RESET) {
    die(2, `the database already holds ${baseline.tables.length} table(s) and no marker row `
      + `(${baseline.verdict}). The artifact applies to an EMPTY database — a half-built one is `
      + 'the state this refuses to guess about. If this is the debris of a provisioning run that '
      + 'failed partway, --reset drops the public schema and starts over; it refuses outright if a '
      + 'marker row exists, so it can never discard a provisioned environment.');
  }
  if (baseline.tables.length && RESET) {
    // Guarded by the marker-row check above, which has already refused if this environment was
    // ever provisioned. What is dropped here is the debris of a failed run and nothing else.
    note(`--reset: dropping ${baseline.tables.length} table(s) left by a previous attempt`);
    if (!APPLY) {
      note('(plan only — nothing is dropped without --apply)');
    } else {
      await query('DROP SCHEMA public CASCADE');
      await query('CREATE SCHEMA public');
      const left = (await query(
        `SELECT COUNT(*)::int AS n FROM pg_tables WHERE schemaname = current_schema()`)).rows[0].n;
      if (left) bad(`${left} table(s) survived the reset`);
      else ok('the schema is empty again');
    }
  }
  ok('the database is empty — nothing has been created here yet');

  // ══ 1. THE ARTIFACT ══════════════════════════════════════════════════════
  head('1. the artifact');

  // Every one of these conditions lives in `scripts/lib/sv-artifact.js` and is exercised by
  // `check-synthetic-validation-identity-db.js` against real files on disk — because written
  // inline here they sat behind the pin refusal, which fires first, and could not be reached at
  // all before provisioning.
  const ART = require('./lib/sv-artifact');
  // The committed approval record FIRST, because without it the artifact's own manifest is the only
  // witness to its own contents — which is the hole the owner named: a rewritten artifact and a
  // rewritten manifest agree with each other whoever wrote them.
  // `allowUnverifiedCommit`: this script runs INSIDE the synthetic-validation project, as an
  // uploaded tarball with no `.git`. There is no history here to check a commit against — and more
  // to the point, there is no repository here, so the approval record travelling with the upload is
  // not independently anchored either way. `scripts/sv-verify-upload.js` does that anchoring before
  // the upload is staged, where the repository is real and the commit check is enforced.
  //
  // What this run can still do honestly is re-compute the DIGESTS against the record it carries,
  // which catches an artifact that drifted from its record in transit. Whether the commit was
  // verified is printed either way, because a check that silently downgrades is worse than one that
  // is absent. A repository that EXISTS and lacks the commit is still refused.
  // ── THE ATTESTATION, WHICH COMES FROM OUTSIDE THE UPLOAD ────────────────
  //
  // Owner point 2, 2026-11-29: *"Where Git history is unavailable in the deployed artifact, require
  // independently trusted build provenance."* Everything else this run can read came in the same
  // tarball and moves with it. These two facts do not: they are service variables, set with the
  // project token, delivered by Railway. The digest is MEASURED here, in this process, over this
  // container's files — a digest computed anywhere else would prove the archive was faithful rather
  // than that this code is running.
  const measuredArtifact = (() => {
    try {
      const out = require('node:child_process').execFileSync(process.execPath,
        [path.join(__dirname, 'artifact-digest.js'), '--json'], { encoding: 'utf8', timeout: 60000 });
      return JSON.parse(out).digest || '';
    } catch (e) {
      // Not fatal HERE: readApproval refuses on an empty measurement, and it says why better than
      // a second message would. What must not happen is proceeding as if it were verified.
      note(`the artifact digest could not be measured: ${String(e.message).slice(0, 100)}`);
      return '';
    }
  })();
  const appr = ART.readApproval(ROOT, {
    allowUnverifiedCommit: true,
    attestation: {
      measuredArtifact,
      expectedArtifact: process.env.PLAYNEXA_EXPECTED_ARTIFACT || '',
      commit: process.env.RAILWAY_GIT_COMMIT_SHA || process.env.PLAYNEXA_COMMIT || '',
    },
  });
  if (!appr.ok) die(2, appr.reason);
  if (appr.commitVerified) {
    ok(`the committed approval record approves an artifact built from `
      + `${String(appr.approval.builtFromCommit).slice(0, 7)}, and that commit is in this history`);
  } else {
    ok(`the approval record names commit ${String(appr.approval.builtFromCommit).slice(0, 7)} and `
      + 'this run has no history to check it against — so it is attested instead, from outside the '
      + `upload: measured artifact ${measuredArtifact.slice(0, 16)}… equals the digest recorded for `
      + 'this deployment, and the deployed commit label agrees with the record');
  }

  const v = ART.verifyArtifact(ARTIFACT, {
    declaredConfigurationTables: FIX.RETAINED_CONFIGURATION.map((c) => c.table),
    approval: appr.approval,
    requireApproval: true,
  });
  if (!v.ok) die(2, v.reason);
  const { manifest } = v;
  const { schema: schemaPath, configuration: configPath } = v.paths;

  ok(`verified artifact, built ${String(manifest.builtAt).slice(0, 19)}Z from commit `
    + `${String(manifest.builtFromCommit).slice(0, 7)} on disposable infrastructure`);
  ok(`both digests re-computed and still match the manifest — schema `
    + `${manifest.schemaSha256.slice(0, 16)}…`);
  note(`${manifest.tables} tables, 0 data rows when test-applied`);

  const configuration = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  ok(`the configuration set holds only declared tables: `
    + Object.entries(configuration).map(([t, r]) => `${t} (${r.length})`).join(', '));

  if (!APPLY) {
    head('the plan');
    note('1. psql -v ON_ERROR_STOP=1 -f schema.sql   — all of it, or none of it');
    note(`2. load ${Object.values(configuration).reduce((s, r) => s + r.length, 0)} reviewed `
      + 'configuration rows');
    note('3. install the marker with the nonce the environment already holds');
    note(`4. load ${FIX.FIXTURES.companies.length} synthetic companies, `
      + `${FIX.FIXTURES.users.length} users, ${FIX.FIXTURES.senderIdentities.length} declared `
      + `senders, ${FIX.FIXTURES.objectives.length} active objectives`);
    note('5. verify the gate, the inventory, runtime privileges and cross-environment isolation');
    console.log('\n  The migration chain is NOT run here. Nothing was written. Re-run with '
      + '--apply.\n');
    process.exit(0);
  }

  // ══ 2. APPLY THE SCHEMA ══════════════════════════════════════════════════
  head('2. the schema');

  try {
    execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', schemaPath,
      process.env.DATABASE_URL], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  } catch (e) {
    die(1, `the schema did not apply: ${String((e.stderr || e.message || '')).slice(0, 400)}. `
      + 'ON_ERROR_STOP=1 means nothing after the failure was attempted.');
  }
  const applied = (await query(
    `SELECT COUNT(*)::int AS n FROM pg_tables WHERE schemaname = current_schema()`)).rows[0].n;
  if (applied === manifest.tables) ok(`${applied} tables, the number the artifact declares`);
  else bad(`${applied} tables applied where the artifact declares ${manifest.tables}`);

  // ══ 3. THE REVIEWED CONFIGURATION ════════════════════════════════════════
  head('3. the reviewed configuration');

  let configRows = 0;
  for (const [table, rows] of Object.entries(configuration)) {
    if (!rows.length) continue;
    const cols = Object.keys(rows[0]);

    // ── JSON COLUMNS HAVE TO BE SERIALISED BACK BY HAND ────────────────────
    //
    // `pg` PARSES json and jsonb on the way out, so what the artifact holds for such a column is a
    // JavaScript value, not text. On the way back in, an object is serialised to JSON — but an
    // ARRAY is serialised as a Postgres array literal, `{a,b}`, which is not valid JSON and raises
    // `invalid input syntax for type json`. That is what stopped the first apply, two tables in.
    //
    // The column's declared type is read from the catalogue rather than guessed from the value,
    // because the value cannot tell them apart: a JS array is a legitimate shape for both a json
    // column and a text[] column, and serialising a text[] as JSON would be the same bug mirrored.
    const jsonCols = new Set((await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = $1
          AND data_type IN ('json','jsonb')`, [table])).rows.map((r) => r.column_name));
    if (jsonCols.size) note(`${table}: ${jsonCols.size} json column(s) re-serialised explicitly`);

    const encode = (col, value) => {
      if (value === null || value === undefined) return null;
      if (!jsonCols.has(col)) return value;
      return typeof value === 'string' ? value : JSON.stringify(value);
    };

    for (const row of rows) {
      const ph = cols.map((_, i) => `$${i + 1}`).join(',');
      await query(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(',')}) VALUES (${ph})
           ON CONFLICT DO NOTHING`,
        cols.map((c) => encode(c, row[c])));
      configRows += 1;
    }
    note(`${table}: ${rows.length} row(s)`);
  }
  ok(`${configRows} reviewed configuration rows loaded, and nothing else`);

  // ══ 4. THE MARKER ════════════════════════════════════════════════════════
  head('4. the marker');

  await SV.installMarker(query, {
    projectId: PINS.projectId,
    environmentId: PINS.environmentId,
    databaseServiceId: PINS.databaseServiceId,
    nonce: infra.environmentNonce,
  });
  ok('installed, carrying the nonce the pinned environment already held. Its table and the '
    + 'immutability trigger came with the artifact.');

  // ══ 5. THE FIXTURES ══════════════════════════════════════════════════════
  head('5. the declared synthetic fixtures');

  const loaded = await FIX.loadFixtures({ query });
  ok(`${loaded.companies} synthetic companies, ${loaded.users} users, ${loaded.memberships} `
    + `memberships, ${loaded.senders} declared senders, ${loaded.objectives} active objectives`);

  // ══ 6. VERIFY ════════════════════════════════════════════════════════════
  head('6. the environment identifies itself');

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

  head('runtime privileges');

  const who = (await query(
    `SELECT current_user AS u, current_database() AS d,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super,
            (SELECT rolcreatedb FROM pg_roles WHERE rolname = current_user) AS createdb`)).rows[0];
  note(`connected as ${who.u} to ${who.d}`);
  if (who.super) {
    note('the role is a SUPERUSER. That is what a Railway-provisioned Postgres gives you, and it '
      + 'is worth stating rather than discovering: GRANT, REVOKE and row-level security are all '
      + 'bypassed by it, so in-database privilege separation is not available here. Every '
      + 'isolation property this environment demonstrates therefore rests on constraints and '
      + 'triggers, which a superuser still cannot violate, rather than on privileges, which it '
      + 'can.');
  } else {
    ok('the role is not a superuser, so in-database privilege separation is available');
  }

  head('cross-environment isolation');

  // The gated development environment's own database credential must be DIFFERENT. Read from the
  // API for its own pinned ids — if this ever matched, the two environments would be one database
  // wearing two names, and every isolation claim in this exercise would be void.
  try {
    const gatedDb = PINS.gatedProjectId && PINS.gatedEnvironment && PINS.gatedDatabaseServiceId
      ? await variablesFor(PINS.gatedProjectId, PINS.gatedEnvironment, PINS.gatedDatabaseServiceId)
      : null;
    if (!gatedDb) {
      note('the gated environment\'s ids are not pinned, so the comparison was not made — which '
        + 'is not the same as having made it and passed');
    } else {
      const gurl = gatedDb.DATABASE_URL || gatedDb.DATABASE_PRIVATE_URL;
      if (!gurl) {
        note('the gated environment reports no database URL, so the comparison was not made');
      } else if (SV.credentialDigest(gurl) === SV.credentialDigest(process.env.DATABASE_URL)) {
        bad('THE TWO ENVIRONMENTS SHARE ONE DATABASE CREDENTIAL',
          'they are one database wearing two names, and every isolation claim here is void');
      } else {
        ok('the gated development environment\'s database credential is a DIFFERENT one — '
          + 'separate credentials by construction, not by configuration (digests compared; no URL '
          + 'is printed)');
      }
    }
  } catch (e) {
    note(`the gated environment could not be read for comparison (${String(e.message).slice(0, 80)})`);
  }

  console.log(`\n  ${failed ? 'PROVISIONING FAILED' : 'PROVISIONED'} — ${failed} failure(s)\n`);
  if (!failed) {
    console.log('  The migration chain was never run against this database. Only a verified schema');
    console.log('  and a reviewed configuration set crossed over, so no real business record has');
    console.log('  ever existed in this persistent storage — which is a different property from');
    console.log('  having removed one.\n');
    console.log('  scripts/sv-inventory.js is the standing, read-only answer to what is in here.\n');
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  process.stderr.write(`\nREFUSED  ${e && e.stack ? e.stack : e}\n\n`);
  process.exit(2);
});
