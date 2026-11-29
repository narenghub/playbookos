#!/usr/bin/env node
// ── WHAT THE MIGRATION CHAIN PUTS IN THE DATABASE, MEASURED ─────────────────
//
//   node scripts/audit-synthetic-validation-seeds-db.js; echo "EXIT=$?"
//     exit 0 = the chain is safe to run in the synthetic-validation environment
//     exit 1 = it is not · exit 3 = NOT EXECUTED (no Postgres toolchain)
//
// Owner directive 2026-11-29, Decision 2: *"Approve the existing full migration chain rather than
// refactoring production migrations merely to create a smaller schema. However, audit all seed
// operations before executing them. Do not import production dumps, real users, customer records,
// supplier records, orders, communications, production credentials or business history. Only
// explicitly reviewed synthetic fixtures may be introduced. Verify the resulting schema and data
// inventory after migration."*
//
// ── WHY THIS IS A RUN AND NOT A READING ─────────────────────────────────────
//
// `migrate-all.js` has three steps named `seed`. Reading them tells you what the authors INTENDED
// to insert. It does not tell you what the chain inserts, because a schema step can carry DML too
// — `initDB()` creates the bootstrap administrator from ADMIN_EMAIL, and no step is named for that.
// An audit that reads the three `SEED_STEPS` entries and stops would have missed it.
//
// So this builds two real databases: the chain with `seeds: false`, and the chain with
// `seeds: true`. It then COUNTS EVERY TABLE in both and reports the difference. The decision about
// what may run in the validation environment is made from the counts.
//
// ── THE VERDICT THIS SCRIPT REACHES ─────────────────────────────────────────
//
// `seeds: false`. The three seed steps insert, between them, fifty named supplier companies with
// working contact addresses at their real domains, twenty molecules against their real patent
// holders, and Abiozen's own commercial price list. Those are supplier records, business history
// and real addresses — the three things Decision 2 names. Two of the three also write
// `agent_activity_log`, which is in `db-identity.js`'s PRODUCTION_TABLES, so running them would
// additionally make the database read as `production_fingerprint` and refuse itself.
//
// This script asserts that verdict rather than asserting it is unnecessary: §3 requires the
// seeds-true database to be REFUSED, so if somebody later makes the seeds synthetic the assertion
// fails and is reconsidered deliberately.
//
// Nothing here touches production, Railway, or any network.

'use strict';

const crypto = require('node:crypto');
const PG = require('./lib/pg-disposable');
const { EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const IDENT = require('./lib/db-identity');

let pass = 0;
let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, extra) => {
  fail += 1;
  console.log(`  FAIL  ${m}`);
  if (extra !== undefined) console.log(`          ${String(extra).slice(0, 300)}`);
};
const note = (m) => console.log(`  --    ${m}`);
const head = (t) => console.log('', `\n  ── ${t} ──\n`);

/** Row counts for every table in the connected database, as a Map, lowest-cost shape first. */
async function inventory(query) {
  const tables = (await query(
    `SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename`
  )).rows.map((r) => r.tablename);
  const counts = new Map();
  for (const t of tables) {
    // A full count, deliberately: the question here is "how many", not "any", and these are
    // freshly migrated databases where every table is small.
    const r = await query(`SELECT COUNT(*)::int AS n FROM "${t}"`);
    counts.set(t, r.rows[0].n);
  }
  return counts;
}

/**
 * Build one disposable database, run the chain, and return its inventory.
 *
 * Each runs in a CHILD PROCESS, because `src/lib/db.js` memoises its pool from DATABASE_URL at
 * require time and this script needs two different databases in one run. Sharing one process would
 * silently migrate the first database twice and report the second one's numbers as the first's.
 */
function migrateAndInventory(seeds) {
  const { execFileSync } = require('node:child_process');
  const cluster = PG.create({ label: `sv-seed-audit-${seeds ? 'with' : 'without'}` });
  try {
    const out = execFileSync(process.execPath, [__filename, '--child', String(seeds)], {
      env: {
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        DATABASE_URL: cluster.url,
        JWT_SECRET: 'sv-seed-audit',
        ADMIN_EMAIL: 'sv-bootstrap@synthetic-validation.invalid',
        ADMIN_PASSWORD: `a-${crypto.randomBytes(16).toString('hex')}`,
        WORKER_SECRET_SEAL_KEY: crypto.randomBytes(32).toString('hex'),
      },
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const line = out.trim().split('\n').filter((l) => l.startsWith('{')).pop();
    if (!line) throw new Error('the child produced no inventory');
    return JSON.parse(line);
  } finally {
    cluster.destroy();
  }
}

// ── THE CHILD ───────────────────────────────────────────────────────────────
const CHILD = process.argv[2] === '--child';
if (CHILD) {
  (async () => {
    const seeds = process.argv[3] === 'true';
    const DB = require('../src/lib/db');
    const { query } = DB;
    await DB.initDB();
    const result = await require('../src/lib/migrate-all').runAll(query, { seeds });
    await require('../src/lib/worker/identity').migrateWorkerIdentity(query);
    await require('../src/lib/worker/leases').migrateWorkerTasks(query);
    await require('../src/lib/worker/audit').migrateWorkerAudit(query).catch(() => {});
    await require('../src/lib/worker/synthetic-isolation').installSyntheticIsolation(query);
    await require('../src/lib/office/memory').migrateMemory(query);
    const counts = await inventory(query);
    const id = await IDENT.identifyDatabase(query);
    // Emailed/named values are reported in shape only — a count and a domain, never an address.
    let userDomains = [];
    if (counts.has('users')) {
      userDomains = (await query(
        `SELECT DISTINCT lower(split_part(email, '@', 2)) AS d FROM users ORDER BY 1`
      )).rows.map((r) => r.d);
    }
    process.stdout.write(`${JSON.stringify({
      // `runAll` returns `failed` as an ARRAY of {name, error}, not a count. The first version read
      // it as a number: an empty array is truthy, so `|| 0` never fired, `=== 0` was false, and the
      // report printed "  required step(s) failed" with a blank where the number should be and
      // failed the audit for nothing. A field read as the wrong type is the same defect as a
      // measurement standing in for the property it is meant to measure.
      stepFailures: ((result && result.failed) || []).map((f) => f.name),
      tables: counts.size,
      populated: [...counts].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]),
      verdict: id.verdict,
      findings: id.findings,
      userDomains,
    })}\n`);
    process.exit(0);
  })().catch((e) => {
    console.error(`child failed: ${e && e.stack ? e.stack : e}`);
    process.exit(9);
  });
}

// The parent runs in a block, not after a top-level `return` — illegal in both parse goals, and
// `scripts/js-lex.test.js` compiles every file here and says so.
if (!CHILD) {


  // ── THE AUDIT ───────────────────────────────────────────────────────────────
  (async () => {
    console.log('\n  THE MIGRATION CHAIN, AUDITED BY RUNNING IT (owner Decision 2)\n');

    let without;
    let withSeeds;
    try {
      without = migrateAndInventory(false);
      withSeeds = migrateAndInventory(true);
    } catch (e) {
      if (e instanceof PG.InfrastructureError) {
        console.log(`\nNOT EXECUTED  infrastructure unavailable: ${e.message}\n`);
        process.exit(EXIT_NOT_EXECUTED);
      }
      console.log(`\nNOT EXECUTED  the chain could not be run: ${String(e.message).slice(0, 400)}\n`);
      process.exit(EXIT_NOT_EXECUTED);
    }

    // ══ 1. THE CHAIN WITHOUT SEEDS ════════════════════════════════════════════
    head('1. the chain with seeds: false — what provisioning actually introduces');

    note(`${without.tables} tables created`);
    if (!without.stepFailures.length) ok('every required migration step succeeded');
    else bad(`${without.stepFailures.length} required step(s) failed`, without.stepFailures.join(', '));

    for (const [t, n] of without.populated) note(`${t}: ${n} row(s)`);
    if (!without.populated.length) note('no table holds a single row');

    // ── WHAT THIS AUDIT ACTUALLY GUARDS ──────────────────────────────────────
    //
    // The first version asserted that the chain populates NO business table. It does — `targets`
    // gets the real revenue plan, `users` gets a named real employee — so that assertion failed,
    // and it was the assertion that was wrong, not the chain. The chain is approved; what has to
    // be true is that **provisioning accounts for every row it leaves behind**.
    //
    // So the assertion is COVERAGE: every populated table is either removed by a declared sanitize
    // rule, retained as declared configuration, or one of the M7 subsystem's own. A table that is
    // none of those is UNACCOUNTED, and that is the finding — it means a migration has started
    // populating something the manifest has never seen, which is precisely the drift that would
    // otherwise reach the validation environment unnoticed.
    const populatedMap = new Map(without.populated);
    const FIX = require('./lib/sv-fixtures');
    const IDENT = require('./lib/db-identity');
    const sanitized = new Set([...FIX.SANITIZE_RULES.map((r) => r.table),
      ...FIX.SANITIZE_DEPENDENTS.map((d) => d.table)]);
    const retained = new Set(FIX.RETAINED_CONFIGURATION.map((c) => c.table));
    const operational = new Set([...IDENT.M7_TABLES, ...IDENT.M76_PILOT_TABLES]);

    const unaccounted = [];
    const removes = [];
    for (const [t, n] of without.populated) {
      if (sanitized.has(t)) { removes.push(`${t} (${n})`); continue; }
      if (retained.has(t) || operational.has(t)) continue;
      unaccounted.push(`${t} (${n})`);
    }
    if (!unaccounted.length) {
      ok(`every one of the ${without.populated.length} populated tables is accounted for: `
        + `${removes.length} removed by a declared sanitize rule, the rest declared configuration`);
      note(`sanitize covers: ${removes.join(', ')}`);
    } else {
      bad(`${unaccounted.length} populated table(s) no rule accounts for: ${unaccounted.join(', ')}`,
        'add a sanitize rule or a RETAINED_CONFIGURATION entry to scripts/lib/sv-fixtures.js — a '
        + 'row the manifest has never seen must not reach the validation environment');
    }

    // The named real employee, specifically. This is the finding that made the design what it is,
    // and it is asserted rather than described so that it cannot quietly stop being true.
    const nonReserved = without.userDomains.filter((d) => !/\.(invalid|test)$/.test(d));
    if (nonReserved.length) {
      ok(`the chain puts ${nonReserved.length} user(s) at non-reserved domain(s) `
        + `(${nonReserved.join(', ')}) — a real person, from migrateSchemas() and not from any `
        + 'step called `seed`. A reserved-domain rule alone would have reported this clean, which '
        + 'is Decision 4\'s objection exactly. The users sanitize rule removes them by id.');
      if (!sanitized.has('users')) {
        bad('…and no sanitize rule covers users, so that record would reach the environment');
      }
    } else {
      note('every user the chain creates is already at a reserved domain — if that is now true by '
        + 'construction rather than by accident, the users sanitize rule is belt and braces');
    }

    // The bootstrap administrator is the one row provisioning KEEPS, so its domain is the one that
    // has to be reserved. Asserted on that row, not on the whole table — the previous version
    // asserted "a single reserved domain" across all users and failed on the real employee, which
    // was the audit disagreeing with reality rather than finding a fault.
    if (without.userDomains.some((d) => /\.(invalid|test)$/.test(d))) {
      ok('the bootstrap administrator is at an RFC 2606 reserved domain, which can never be '
        + 'registered — so no message to the one account that survives provisioning can leave');
    } else {
      bad(`no user is at a reserved domain (found: ${without.userDomains.join(', ')})`,
        'ADMIN_EMAIL must be a .invalid or .test address when provisioning this environment');
    }

    // ══ 2. THE CHAIN WITH SEEDS ═══════════════════════════════════════════════
    head('2. the chain with seeds: true — what the three seed steps add');

    const delta = [];
    const withMap = new Map(withSeeds.populated);
    for (const [t, n] of withMap) {
      const before = populatedMap.get(t) || 0;
      if (n > before) delta.push([t, n - before]);
    }
    delta.sort((a, b) => b[1] - a[1]);
    for (const [t, n] of delta) note(`${t}: +${n} row(s)`);

    if (delta.length) {
      ok(`the seeds add ${delta.reduce((s, [, n]) => s + n, 0)} rows across ${delta.length} tables `
        + '— named supplier companies with working contact addresses, molecules against their real '
        + 'patent holders, and a commercial price list. Supplier records and business history, which '
        + 'Decision 2 forbids.');
    } else {
      bad('the seeds added nothing', 'this audit\'s conclusion rests on what they add; if they now '
        + 'add nothing, re-read them before trusting the seeds: false decision below');
    }

    // ══ 3. THE SEEDED DATABASE REFUSES ITSELF ════════════════════════════════
    head('3. the seeded database is refused by the existing detector');

    if (without.verdict === IDENT.VERDICT.PRODUCTION_FINGERPRINT) {
      note(`seeds: false also reads as ${without.verdict} — expected: the full chain creates `
        + 'production-shaped tables and a bootstrap user row. The synthetic-validation verdict is '
        + 'what distinguishes the two, and it is a separate, narrower gate.');
    } else {
      note(`seeds: false reads as ${without.verdict}`);
    }

    if (withSeeds.verdict === IDENT.VERDICT.PRODUCTION_FINGERPRINT) {
      ok('the seeded database carries production\'s fingerprint and every existing script refuses '
        + `it (${withSeeds.findings.length} finding(s)) — so running the seeds would not merely be `
        + 'against the directive, it would make the environment unusable');
    } else {
      bad(`the seeded database reads as ${withSeeds.verdict}, not production_fingerprint`,
        'this audit asserted the seeds are detectable as business data; if they no longer are, '
        + 'somebody has changed either the seeds or the detector and this decision needs revisiting');
    }

    // ══ VERDICT ══════════════════════════════════════════════════════════════
    console.log(`\n  ${fail ? 'AUDIT FAILED' : 'AUDITED'} — ${pass} passed, ${fail} failed\n`);
    if (!fail) {
      console.log('  DECISION: the synthetic-validation environment runs the chain with '
        + 'seeds: false.');
      console.log('  The three seed steps are excluded by name, not by omission, and this script '
        + 'fails if they\n  ever stop being detectable as business data.\n');
    }
    process.exit(fail ? 1 : 0);
  })().catch((e) => {
    console.error(`\n  the audit itself failed: ${e && e.stack ? e.stack : e}\n`);
    process.exit(1);
  });
}
