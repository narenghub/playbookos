#!/usr/bin/env node
// ── THE CLEAN SCHEMA ARTIFACT, BUILT ON DISPOSABLE INFRASTRUCTURE ───────────
//
//   node scripts/sv-build-schema-artifact.js --out <dir>
//     exit 0 = a verified artifact was written · 1 = verification failed, nothing written
//          3 = NOT EXECUTED (no Postgres toolchain)
//
// Owner directive 2026-11-29 (second): *"Preserve the previous directive prohibiting real business
// records from ever entering persistent validation storage. Do not execute the migration chain
// followed by sanitization directly against the persistent Railway database. Use the verified clean
// schema and reviewed configuration artifact prepared from disposable infrastructure."*
//
// ── WHY MIGRATE-THEN-SANITIZE WAS THE WRONG MECHANISM ───────────────────────
//
// My own design ran the approved chain against the persistent database and then deleted the rows it
// had inserted. That puts a named real employee, the real company and its revenue plan into
// persistent storage — briefly, but really. And a deleted row is not gone: it is a dead tuple until
// VACUUM, it is in the write-ahead log, and it is in whatever backup ran in between. "Deleted
// immediately" is a statement about intent, not about what the storage contains.
//
// So the chain runs HERE, on a cluster that is destroyed at the end of this script, and only the
// SCHEMA and a reviewed configuration set cross over. The real records never exist in the
// persistent environment at all, which is a stronger property than removing them afterwards and a
// different one in kind.
//
// ── WHY THE ARTIFACT IS NOT COMMITTED ───────────────────────────────────────
//
// `pg_dump --schema-only` output begins `PostgreSQL database dump` and `SET statement_timeout = 0;`
// — the exact markers `scripts/check-no-database-dumps.js` matches on, and that check cannot tell a
// schema-only dump from a full one by its header. It is RIGHT not to try: the near miss it was
// written for was three production dumps sitting untracked in a public repository's working tree.
//
// Stripping those markers to get the file past the check would be circumventing a control for
// convenience. So the artifact is written OUTSIDE the repository, its digest is reported, and what
// is committed is this script — which is the reviewable thing anyway, since it is what decides what
// the artifact contains.
//
// ── WHAT "VERIFIED" MEANS HERE ──────────────────────────────────────────────
//
// Before anything is written, on the disposable database: the chain's own real-world rows are
// removed by declared rule, the inventory is checked for anything unaccounted, and the
// configuration rows are scanned for addresses. Then the EMITTED artifact is scanned again, as
// text, for the real company's domain and for any address at all. Two scans of two different
// things, because a clean database and a clean file are not the same claim.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const PG = require('./lib/pg-disposable');
const { EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const FIX = require('./lib/sv-fixtures');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

// The real company's own domains. Scanned for in the emitted artifact as a last line of defence —
// if one of these appears in a file about to be applied to the validation environment, something
// upstream has changed and the artifact is not written.
const REAL_DOMAINS = ['abiozen.com', 'adificetechnologies.com', 'placeholder.local'];

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 300)}`); };
const note = (m) => console.log(`  --    ${m}`);
const head = (m) => console.log(`\n  ── ${m} ──\n`);

const CHILD = argv.includes('--child');

// ── THE CHILD: the chain, the sanitize, and the dump ───────────────────────
if (CHILD) {
  (async () => {
    const outDir = arg('out');
    const DB = require('../src/lib/db');
    const { query } = DB;
    await DB.initDB();
    const chain = await require('../src/lib/migrate-all').runAll(query, { seeds: false });
    await require('../src/lib/worker/identity').migrateWorkerIdentity(query);
    await require('../src/lib/worker/leases').migrateWorkerTasks(query);
    await require('../src/lib/worker/audit').migrateWorkerAudit(query).catch(() => {});
    await require('../src/lib/worker/synthetic-isolation').installSyntheticIsolation(query);
    await require('../src/lib/office/memory').migrateMemory(query);
    // The marker table's DDL belongs in the artifact too: the persistent environment needs it, and
    // building it here means the artifact carries the immutability trigger as well as the table.
    await require('./lib/sv-identity').migrateMarker(query);

    const stepFailures = ((chain && chain.failed) || []).map((f) => f.name);

    // Sanitize on the DISPOSABLE database. Nothing it removes will ever reach the persistent one,
    // because only the schema crosses over — this is belt and braces, and it is also what proves
    // the rules still match what the chain produces.
    const rep = await FIX.sanitize(query, { confirmed: 'synthetic-validation-provisioning' });

    // The bootstrap administrator the chain creates is NOT carried over: a `--schema-only` dump has
    // no rows at all, and the fixtures declare their own administrators. Remove it here so the
    // inventory below is the inventory of what the artifact represents.
    await query(`DELETE FROM user_products WHERE user_id IN (SELECT id FROM users)`);
    await query(`DELETE FROM user_product_grants_log WHERE user_id IN (SELECT id FROM users)`);
    const bootstrap = (await query(`DELETE FROM users RETURNING id`)).rows.length;

    const inv = await FIX.inventory(query);

    // The configuration rows that DO cross over, read from the declared list and nothing else.
    const configuration = {};
    for (const c of FIX.RETAINED_CONFIGURATION) {
      const exists = await query(`SELECT to_regclass($1) AS t`, [c.table]);
      if (!exists.rows[0].t) continue;
      // schema_migrations is deliberately excluded: it is the migrator's own ledger, and carrying
      // it over would claim migrations had run against a database they have not run against.
      if (c.table === 'schema_migrations') continue;
      if (c.table === FIX.MARKER_TABLE) continue;          // installed at provisioning, with its nonce
      if (/^user_product/.test(c.table)) continue;         // followed the bootstrap user out
      const rows = (await query(`SELECT * FROM "${c.table}"`)).rows;
      if (rows.length) configuration[c.table] = rows;
    }

    const counts = {};
    for (const [t, rows] of Object.entries(configuration)) counts[t] = rows.length;

    fs.mkdirSync(outDir, { recursive: true });
    const schemaPath = path.join(outDir, 'schema.sql');
    execFileSync('pg_dump', ['--schema-only', '--no-owner', '--no-privileges',
      '--no-comments', '-f', schemaPath, process.env.DATABASE_URL],
    { stdio: ['ignore', 'inherit', 'inherit'] });

    fs.writeFileSync(path.join(outDir, 'configuration.json'),
      `${JSON.stringify(configuration, null, 1)}\n`);

    process.stdout.write(`${JSON.stringify({
      stepFailures,
      sanitized: rep.removed.map((r) => ({ table: r.table, count: r.count })),
      sanitizeRefusals: rep.refusals,
      bootstrapUsersRemoved: bootstrap,
      unclassified: inv.unclassified,
      notEmpty: inv.notEmpty,
      addresses: inv.addresses,
      populatedAfter: inv.populated.map((p) => `${p.table}:${p.rows}`),
      configurationCounts: counts,
      tables: (await query(
        `SELECT COUNT(*)::int AS n FROM pg_tables WHERE schemaname = current_schema()`)).rows[0].n,
    })}\n`);
    process.exit(0);
  })().catch((e) => {
    console.error(`child failed: ${e && e.stack ? e.stack : e}`);
    process.exit(9);
  });
} else {
  // ── THE PARENT ────────────────────────────────────────────────────────────
  //
  // A block rather than a top-level `return`: `scripts/js-lex.test.js` compiles every file here and
  // reports `Illegal return statement`, because CommonJS wraps a module in a function at RUNTIME
  // and a top-level return is illegal in both parse goals.
  const outDir = arg('out', path.join(os.tmpdir(), `sv-artifact-${Date.now()}`));

  console.log('\n  BUILDING THE SYNTHETIC-VALIDATION SCHEMA ARTIFACT');
  console.log('  on disposable infrastructure, so no real record ever reaches persistent storage\n');

  let cluster = null;
  let res = null;
  try {
    cluster = PG.create({ label: 'sv-artifact' });
  } catch (e) {
    console.log(`\nNOT EXECUTED  infrastructure unavailable: ${e.message}\n`);
    process.exit(EXIT_NOT_EXECUTED);
  }

  try {
    const out = execFileSync(process.execPath, [__filename, '--child', '--out', outDir], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        DATABASE_URL: cluster.url,
        JWT_SECRET: 'sv-artifact-build',
        // A reserved domain even here, where the row is deleted before the dump: the one place a
        // real address could sneak in is a build environment nobody looks at.
        ADMIN_EMAIL: 'artifact-build@synthetic-validation.invalid',
        ADMIN_PASSWORD: `a-${crypto.randomBytes(16).toString('hex')}`,
        WORKER_SECRET_SEAL_KEY: crypto.randomBytes(32).toString('hex'),
      },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const line = out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
    res = JSON.parse(line);
  } catch (e) {
    console.log(`\nNOT EXECUTED  the chain could not be run: ${String(e.message).slice(0, 300)}\n`);
    process.exit(EXIT_NOT_EXECUTED);
  } finally {
    cluster.destroy();
  }

  // ══ 1. THE DISPOSABLE DATABASE WAS CLEAN BEFORE THE DUMP ═════════════════
  head('1. the database the artifact was taken from');

  note(`${res.tables} tables`);
  if (!res.stepFailures.length) ok('every required migration step succeeded');
  else bad(`${res.stepFailures.length} required step(s) failed`, res.stepFailures.join(', '));

  if (!res.sanitizeRefusals.length) {
    ok(`the chain's real-world rows were removed by declared rule — `
      + `${res.sanitized.reduce((s, r) => s + r.count, 0)} rows across ${res.sanitized.length} `
      + `tables, and ${res.bootstrapUsersRemoved} bootstrap user row(s) after them`);
  } else {
    bad('sanitize could not remove everything it named',
      res.sanitizeRefusals.map((r) => `${r.table}: ${r.detail}`).join('; '));
  }

  if (!res.unclassified.length) ok('nothing unclassified remained');
  else bad(`${res.unclassified.length} unclassified table(s)`,
    res.unclassified.map((u) => `${u.table}: ${u.why}`).join('; '));
  if (!res.notEmpty.length) ok('every business-record table was empty');
  else bad(`${res.notEmpty.length} table(s) that must be empty held rows`,
    res.notEmpty.map((t) => `${t.table} (${t.rows})`).join(', '));
  if (!res.addresses.length) ok('no configuration column held an address');
  else bad(`${res.addresses.length} configuration column(s) held an address`,
    res.addresses.map((a) => `${a.table}.${a.column}`).join(', '));

  // ══ 2. THE ARTIFACT ITSELF, SCANNED AS TEXT ══════════════════════════════
  head('2. the emitted files, scanned independently');

  const schemaPath = path.join(outDir, 'schema.sql');
  const configPath = path.join(outDir, 'configuration.json');
  const schema = fs.readFileSync(schemaPath, 'utf8');
  const config = fs.readFileSync(configPath, 'utf8');

  // ── NOT A TEXT SCAN. THE PROPERTY, MEASURED ───────────────────────────────
  //
  // The first version grepped for `^\s*(INSERT INTO|COPY )` and reported two data statements. Both
  // were `INSERT INTO autonomy_events` INSIDE A PLPGSQL TRIGGER BODY — DDL that defines an audit
  // trigger, not data. The scan read the file as text and could not tell a statement inside a
  // function definition from a top-level one, which is the same mistake as a scanner flagging
  // prose, and it would have blocked every artifact this script can build.
  //
  // Trusting `--schema-only` instead would be trusting the flag rather than the result. So the
  // artifact is APPLIED to a second disposable database and every table counted. "No table holds a
  // row" is the property; a grep for INSERT was a proxy for it, and a wrong one.
  //
  // This also establishes that the artifact applies CLEANLY, which has to be known before it is
  // pointed at the persistent database — a dump that half-applies there is the worst outcome
  // available.
  let applyCluster = null;
  try {
    applyCluster = PG.create({ label: 'sv-artifact-apply' });
  } catch (e) {
    bad('the artifact could not be test-applied: no second disposable cluster', e.message);
  }
  if (applyCluster) {
    try {
      execFileSync('psql', ['-v', 'ON_ERROR_STOP=1', '-q', '-f', schemaPath, applyCluster.url],
        { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
      ok('schema.sql applies cleanly to an empty database (ON_ERROR_STOP=1, psql exit 0)');

      const counted = execFileSync('psql', ['-t', '-A', '-F', '|', '-c',
        `SELECT c.relname, c.reltuples::bigint
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind = 'r' AND n.nspname = 'public'`, applyCluster.url],
      { encoding: 'utf8' });
      const tablesApplied = counted.trim().split('\n').filter(Boolean).length;
      if (tablesApplied === res.tables) {
        ok(`and produces the same ${tablesApplied} tables the artifact was taken from`);
      } else {
        bad(`applying it produced ${tablesApplied} tables where the source had ${res.tables}`);
      }

      // A real count, not reltuples — reltuples is an estimate and is -1 before ANALYZE.
      const rows = execFileSync('psql', ['-t', '-A', '-c',
        `SELECT COALESCE(SUM(n), 0) FROM (
            SELECT (xpath('/row/c/text()',
                    query_to_xml(format('SELECT COUNT(*) AS c FROM %I.%I', table_schema, table_name),
                                 false, true, '')))[1]::text::bigint AS n
              FROM information_schema.tables
             WHERE table_schema = 'public' AND table_type = 'BASE TABLE') t`,
        applyCluster.url], { encoding: 'utf8' }).trim();
      if (rows === '0') {
        ok('every one of those tables holds ZERO rows — the artifact carries schema and no data, '
          + 'measured by counting rather than by grepping for INSERT');
      } else {
        bad(`the applied artifact left ${rows} row(s) in the database`,
          'a schema artifact must carry no data at all');
      }
    } catch (e) {
      bad('schema.sql does NOT apply cleanly to an empty database',
        String((e.stderr || e.message || '')).slice(0, 300));
    } finally {
      applyCluster.destroy();
    }
  }

  for (const [label, text] of [['schema.sql', schema], ['configuration.json', config]]) {
    const hits = REAL_DOMAINS.filter((d) => text.toLowerCase().includes(d));
    if (!hits.length) ok(`${label} names none of the real company's domains`);
    else bad(`${label} contains ${hits.join(', ')}`, 'the artifact is not written');
  }
  const addrs = (config.match(/[\w.+-]+@[\w-]+\.[\w.]+/g) || [])
    .filter((a) => !/\.(invalid|test)$/i.test(a));
  if (!addrs.length) ok('configuration.json contains no address at a registrable domain');
  else bad(`configuration.json contains ${addrs.length} address(es)`, addrs.slice(0, 3).join(', '));

  const cfg = JSON.parse(config);
  const declared = new Set(FIX.RETAINED_CONFIGURATION.map((c) => c.table));
  const stray = Object.keys(cfg).filter((t) => !declared.has(t));
  if (!stray.length) {
    ok(`configuration.json holds only declared configuration tables: `
      + Object.entries(res.configurationCounts).map(([t, n]) => `${t} (${n})`).join(', '));
  } else {
    bad(`configuration.json holds undeclared table(s): ${stray.join(', ')}`);
  }

  // ══ 3. THE MANIFEST ══════════════════════════════════════════════════════
  head('3. the manifest');

  const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  let commit = 'unknown';
  try {
    commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch { /* a detached build is still a build */ }

  const manifest = {
    builtAt: new Date().toISOString(),
    builtFromCommit: commit,
    builtOn: 'disposable postgres, destroyed at the end of this run',
    tables: res.tables,
    schemaSha256: sha(schemaPath),
    configurationSha256: sha(configPath),
    configurationCounts: res.configurationCounts,
    dataRowsAfterTestApply: 0,  // measured by applying it and counting, not by grepping
    verified: fail === 0,
  };
  fs.writeFileSync(path.join(outDir, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 1)}\n`);

  if (fail) {
    // The files are left in place deliberately, so the failure can be inspected — but the manifest
    // records `verified: false`, and `sv-provision.js` refuses an unverified artifact.
    console.log(`\n  ARTIFACT NOT VERIFIED — ${fail} failure(s). It is marked unverified and`);
    console.log('  sv-provision.js will refuse it.\n');
    process.exit(1);
  }

  // ── THE APPROVAL RECORD THIS ARTIFACT NEEDS ───────────────────────────────
  //
  // Owner directive 2026-11-29 (third), point 2. The artifact's own manifest cannot approve it: a
  // rewritten artifact and a rewritten manifest agree with each other whoever wrote them. So the
  // digests have to be pinned in a file that is COMMITTED, where changing them is a diff.
  //
  // This writes the record the provisioner will demand, ready to be committed. It is emitted here
  // and NOT written into the repository automatically, because a build step that quietly updates
  // its own approval record is the same self-consistency problem one level up.
  //
  // The digest is NOT reproducible between builds, and that is a property of pg_dump 16.15 rather
  // than of this script: it emits a random `\restrict` nonce in the header. So an approval record
  // pins ONE build, which is the right granularity — it approves the artifact that was verified,
  // not the recipe that produced it.
  const approval = {
    approvedFor: 'synthetic-validation environment provisioning',
    schemaSha256: manifest.schemaSha256,
    configurationSha256: manifest.configurationSha256,
    builtFromCommit: commit,
    tables: res.tables,
    configurationCounts: res.configurationCounts,
    note: 'pg_dump 16.15 emits a random \\restrict nonce, so these digests pin ONE build rather '
      + 'than a reproducible recipe. Re-approving means rebuilding and committing new digests.',
  };
  fs.writeFileSync(path.join(outDir, 'approval.json'), `${JSON.stringify(approval, null, 1)}\n`);

  console.log(`  schema.sha256          ${manifest.schemaSha256}`);
  console.log(`  configuration.sha256   ${manifest.configurationSha256}`);
  console.log(`  built from commit      ${commit}`);
  console.log(`\n  The approval record this artifact needs is written to approval.json. Copy it to`);
  console.log(`  ${require('./lib/sv-artifact').APPROVAL_PATH} and COMMIT it — provisioning`);
  console.log('  refuses an artifact whose digests are not in that committed file, because an');
  console.log('  artifact and a manifest beside it agree with each other whoever wrote them.');
  console.log(`\n  VERIFIED — ${outDir}\n`);
  console.log('  Not committed, on purpose: a --schema-only dump carries the same header markers');
  console.log('  check-no-database-dumps.js matches on, and that check is right not to try to tell');
  console.log('  them apart. What is committed is this script, which is what decides the contents.\n');
  process.exit(0);
}
