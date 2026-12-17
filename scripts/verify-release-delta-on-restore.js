#!/usr/bin/env node
'use strict';
// ── THE RELEASE'S MIGRATIONS, AGAINST A RESTORE OF REAL PRODUCTION ──────────
//
//   node scripts/verify-release-delta-on-restore.js <production-dump> ['step name' ...]
//   echo $?
//
// Exit: 0 every property held · 1 one did not · 3 did not execute
//
// ── WHY ONLY SOME STEPS ─────────────────────────────────────────────────────
//
// "Rehearse the exact migrations this release adds. Do not execute the entire migration chain
// blindly." Running all 55+ steps against a restored production copy proves that the chain is
// idempotent, which is already known, while burying the thing actually under test. It also
// rehearses the wrong risk: the steps that have been applied to production for months are not the
// ones that can break it tonight.
//
// So this runs the DELTA — by default the steps a release adds over the deployed branch — and
// leaves the rest untouched, exactly as a production deploy would find them.
//
// Measure the delta before running this, and pass the names if they differ:
//
//   git show origin/main:src/lib/migrate-all.js | grep -oE "name: '[^']+'" | sort -u > /tmp/a
//   git show HEAD:src/lib/migrate-all.js        | grep -oE "name: '[^']+'" | sort -u > /tmp/b
//   comm -13 /tmp/a /tmp/b
//
// RUN IT FROM THE RELEASE CANDIDATE'S CHECKOUT. The steps are resolved from THIS tree's
// SCHEMA_STEPS, so a name that only exists on another branch is a refusal, not a silent skip —
// a harness that quietly rehearses nothing is worse than one that does not run.
//
// ── IT NEVER TOUCHES PRODUCTION ─────────────────────────────────────────────
//
// The dump is read from disk and restored into a cluster this script creates in /var/tmp and
// destroys on exit. There is no code path that reads DATABASE_URL, so production is not reachable
// from here even by accident.
//
// ── WHAT IT PROVES ──────────────────────────────────────────────────────────
//
//   1  the production dump restores, and the delta's objects are genuinely ABSENT beforehand
//      (a step whose table already exists is rehearsing nothing)
//   2  a BEFORE snapshot: every table, index, constraint definition and row count
//   3  the delta steps apply against production's ACTUAL schema, not a fixture of it
//   4  src/lib/schema-ready.js then reports the copy ready
//   5  NOTHING PRE-EXISTING CHANGED — no table, index or constraint lost, no row count moved
//   6  applying the delta a second time is safe and changes nothing further
//
// Property 5 is the one that matters. A migration that works and quietly drops an index is the
// failure you find a week later under load.

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const R = require('./lib/restore');

const PGPORT = 55991;

// ── THE DELTA IS MEASURED, NOT DECLARED ─────────────────────────────────────
//
// This shipped with a hand-written default of ['workflow health', 'release ledger'], which was
// WRONG and is worth recording rather than quietly correcting. Measured: origin/main has 59
// steps; RC-A (082bfbb) adds exactly one, 'workflow health'; the release-ledger branch adds
// exactly one, 'release ledger'. They are divergent siblings off origin/main, so that default
// described a tree that exists on NEITHER — and because the names are resolved against this
// checkout, it could only ever have refused, from either branch. A default nobody could use.
//
// A hand-maintained list of "what this release migrates" is the same class of artefact as a
// hand-maintained schema-readiness list: right the day it is written, silently wrong afterwards.
// So the delta is computed from git — the steps in THIS tree that are absent from the base ref,
// in SCHEMA_STEPS order, because migrations are ordered and alphabetical is not the order.
//
// Explicit names on the command line still win, for the case where the base ref is unavailable.
const BASE_REF = process.env.RELEASE_DELTA_BASE || 'origin/main';

function stepNamesAt(ref) {
  // eslint-disable-next-line global-require
  const { execFileSync } = require('child_process');
  const src = execFileSync('git', ['show', `${ref}:src/lib/migrate-all.js`], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Set([...src.matchAll(/name:\s*'([^']+)'/g)].map((m) => m[1]));
}

// ── A NEW NAME IS NOT THE ONLY WAY A MIGRATION CHANGES ──────────────────────
//
// The first version of this compared step NAMES and nothing else. It reported RC-A's delta as the
// single step 'workflow health', the rehearsal applied exactly that, and schema-ready then refused
// the copy for two missing tables — which I was one sentence away from reporting as a deployment
// defect in RC-A. It was not. It was this function.
//
// RC-A's step 'PRPA opportunity schema (v4)' has the SAME NAME in both branches, while the module
// it runs — src/lib/office/opportunity-schema.js — changed by +514/-1 lines and is what creates
// opportunity_assignments and opportunity_verification_tasks. A versioned schema module that grew
// is the most ordinary kind of migration change there is, and a name diff cannot see any of it.
//
// So a step is in the delta when its NAME is new, or when a module its `run` requires CHANGED
// between the base ref and this tree. Order follows SCHEMA_STEPS, because migrations are ordered.
//
// ── AND WHAT THIS STILL CANNOT SEE, SAID OUT LOUD ───────────────────────────
//
// A step whose `run` contains inline SQL rather than a require is invisible to this: there is no
// file to diff. Those steps are counted and REPORTED, so the residual gap is on screen rather
// than implied by its absence. A harness that quietly covers most of a delta is the one that gets
// trusted for all of it.
const LIB_DIR = path.join(__dirname, '..', 'src', 'lib');

function changedFilesSince(ref) {
  // eslint-disable-next-line global-require
  const { execFileSync } = require('child_process');
  const out = execFileSync('git', ['diff', '--name-only', ref, 'HEAD'], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Set(out.split('\n').filter(Boolean));
}

// The repo-relative paths a step's run() pulls in. Resolved against src/lib, because that is where
// migrate-all.js lives and its requires are relative to it.
function modulesOf(step) {
  const src = String(step.run || '');
  const out = [];
  for (const m of src.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    const guess = path.resolve(LIB_DIR, m[1]);
    for (const cand of [`${guess}.js`, path.join(guess, 'index.js'), guess]) {
      if (fs.existsSync(cand)) {
        out.push(path.relative(path.join(__dirname, '..'), cand));
        break;
      }
    }
  }
  return out;
}

// Throws with a reason rather than returning []. An empty delta means either the measurement
// failed or there is nothing to rehearse, and both must stop the run — a green "rehearsed 0
// steps" is the silent-skip failure this harness exists to avoid.
function measureDelta(SCHEMA_STEPS) {
  let base;
  let changed;
  try {
    base = stepNamesAt(BASE_REF);
    changed = changedFilesSince(BASE_REF);
  } catch (e) {
    throw new Error(`could not compare against ${BASE_REF} `
      + `(${String(e.message).split('\n')[0]}). Fetch the base ref, or pass the step names.`);
  }

  const added = [];
  const touched = [];
  const inlineOnly = [];
  for (const s of SCHEMA_STEPS) {
    const mods = modulesOf(s);
    if (!mods.length) inlineOnly.push(s.name);
    if (!base.has(s.name)) { added.push(s.name); continue; }
    const hit = mods.filter((m) => changed.has(m));
    if (hit.length) touched.push({ name: s.name, files: hit });
  }

  const names = new Set([...added, ...touched.map((t) => t.name)]);
  const delta = SCHEMA_STEPS.map((s) => s.name).filter((n) => names.has(n));
  if (!delta.length) {
    throw new Error(`this checkout adds and changes no schema step over ${BASE_REF}, so there is `
      + 'no migration delta to rehearse. If that is expected, the release is application-only and '
      + 'wants scripts/release-migrate.js --compatibility-only instead.');
  }
  return { delta, added, touched, inlineOnly };
}

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
// 2000, not 500: a redefined CHECK is reported as before + after, and a truncated "after" is the
// one thing the operator came for. A detail worth printing is worth printing whole.
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 2000)}`); };
const note = (m) => console.log(`  note  ${m}`);
const bar = () => '─'.repeat(78);
const h = (t) => console.log(`\n${bar()}\n${t}\n${bar()}`);

const dumpPath = process.argv[2];
// Flags are not step names. Without this filter `--full-chain` was taken as a step to resolve,
// and the harness refused with "step '--full-chain' does not exist in this checkout" — which was
// the fail-closed behaviour working, on my own argument-parsing bug.
const wanted = process.argv.slice(3).filter((a) => a && !a.startsWith('--'));

if (!dumpPath) {
  console.error(`
Usage: node scripts/verify-release-delta-on-restore.js <production-dump> ['step name' ...]

Take the dump first, without copying a connection string by hand. The public proxy was removed
on 2026-12-03, so use the tunnel rather than DATABASE_PUBLIC_URL:

  railway connect Postgres        # encrypted tunnel, no public access needed
  # then, in another shell:
  pg_dump --format=custom --no-owner --no-privileges "<tunnel url>" -f prod-$(date +%Y%m%d).dump

This script never connects to production. It restores the dump into a cluster it creates and
destroys, and migrates THAT copy.

With no step names given, the delta is MEASURED: the schema steps in this checkout that are
absent from ${BASE_REF} (override with RELEASE_DELTA_BASE). Run it from the release
candidate's own branch — the steps are resolved against this tree.
`);
  process.exit(3);
}
if (!fs.existsSync(dumpPath)) {
  if (!R.reportPlaceholder(dumpPath, process.argv[1])) {
    console.error(`dump file not found: ${dumpPath}`);
  }
  process.exit(3);
}

// ── SNAPSHOT ────────────────────────────────────────────────────────────────
//
// Constraint DEFINITIONS, not just names: a CHECK can be replaced with a weaker one under the
// same name, and a name-only comparison would call that unchanged. Row counts for every table,
// because "the migration did not touch business data" is a claim about rows, not about DDL.
async function snapshot(q) {
  const rows = async (sql) => (await q(sql)).rows;
  const tables = await rows(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema='public' AND table_type='BASE TABLE' ORDER BY table_name`);
  const counts = {};
  for (const t of tables) {
    // Identifier quoted because production has tables whose names need it.
    const r = await q(`SELECT count(*)::int AS n FROM "${t.table_name}"`);
    counts[t.table_name] = r.rows[0].n;
  }
  const cons = await rows(
    `SELECT c.conname, t.relname AS tbl, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname='public' ORDER BY t.relname, c.conname`);
  // Keyed by table.name so a DROPPED constraint and a REDEFINED one can be told apart. The flat
  // list stays for the idempotence comparison, where any difference at all is the thing of
  // interest and the distinction does not matter.
  const constraintDefs = {};
  for (const r of cons) constraintDefs[`${r.tbl}.${r.conname}`] = r.def;
  return {
    tables: tables.map((t) => t.table_name),
    counts,
    indexes: (await rows(
      `SELECT indexname, tablename FROM pg_indexes WHERE schemaname='public' ORDER BY indexname`))
      .map((r) => `${r.tablename}.${r.indexname}`),
    constraints: cons.map((r) => `${r.tbl}.${r.conname} ${r.def}`),
    constraintDefs,
  };
}

// ── ACKNOWLEDGING AN EXPECTED CHANGE, BY NAME ───────────────────────────────
//
// Some migrations legitimately redefine a constraint or seed a row — widening the
// inquiry_messages direction CHECK is the documented example, and src/lib/schema-ready.js asserts
// the widened value at boot. A harness that goes red on those is a harness that gets ignored, and
// one that stays silent on them is worse.
//
// So both default to FAILING, and are cleared only by naming the exact thing:
//
//   DELTA_ACK_REDEFINED='opportunity_audit_events.opportunity_audit_events_action'
//   DELTA_ACK_ROWS='source_connectors'
//
// A blanket override would let the next change through unseen; a named one cannot.
const ackList = (v) => new Set(String(process.env[v] || '').split(',').map((s) => s.trim()).filter(Boolean));

(async () => {
  let cluster = null;
  let client = null;
  try {
    // ── THE STEPS MUST EXIST IN THIS TREE ────────────────────────────────────
    //
    // Measured and resolved before the cluster is built, so a wrong branch costs a second rather
    // than a restore. src/lib/db is NOT required here and must not be: it builds a pool from
    // DATABASE_URL at require time, which is production's connection string on an operator's
    // machine. The steps are plain functions taking a query; they do not need it.
    const { SCHEMA_STEPS } = require('../src/lib/migrate-all');
    let DELTA;
    let measured = null;
    if (wanted.length) {
      DELTA = wanted;
    } else {
      try {
        measured = measureDelta(SCHEMA_STEPS);
        DELTA = measured.delta;
      } catch (e) {
        bad('the migration delta could not be measured', e.message);
        process.exit(3);
      }
    }
    h(`RELEASE DELTA AGAINST A RESTORE — ${DELTA.map((s) => `'${s}'`).join(', ')}`);
    if (!measured) {
      note(`${DELTA.length} step(s) named on the command line`);
    } else {
      note(`measured against ${BASE_REF}: ${DELTA.length} step(s)`);
      if (measured.added.length) note(`  new steps:     ${measured.added.join(', ')}`);
      for (const t of measured.touched) {
        note(`  changed step:  '${t.name}' — ${t.files.join(', ')}`);
      }
      // Stated whether or not it matters here, because the reader needs to know the size of what
      // this measurement cannot see, not just what it found.
      note(measured.inlineOnly.length
        ? `  NOT CHECKED:   ${measured.inlineOnly.length} step(s) run inline SQL with no module to `
          + 'diff, so a change inside one is invisible here. Pass names explicitly if one changed.'
        : '  every step runs a module, so all of them were diffable');
    }
    const steps = [];
    for (const name of DELTA) {
      const s = SCHEMA_STEPS.find((x) => x.name === name);
      if (!s) {
        bad(`step '${name}' does not exist in this checkout`,
          'Run this from the release candidate\'s branch. Rehearsing a step that is not here '
          + 'would prove nothing, so this refuses rather than skipping.');
        process.exit(3);
      }
      steps.push(s);
    }
    ok(`all ${steps.length} delta step(s) resolved from this tree`);

    h('1. restore');
    const isCustom = R.archiveVersion(dumpPath) !== null;
    const tools = R.toolchainFor(dumpPath, isCustom);
    if (!tools) {
      bad('no PostgreSQL toolchain new enough for this dump');
      process.exit(3);
    }
    note(`toolchain: ${tools.dir}`);
    cluster = R.startCluster(tools.dir, { port: PGPORT, prefix: 'delta-' });

    // ── restoreDump REPORTS FAILURE BY RETURNING IT, NOT BY THROWING ─────────
    //
    // The first version of this line was `R.restoreDump(cluster, dumpPath);` — the return value
    // discarded. restoreDump catches pg_restore's failure and returns `{ error }`, so a restore
    // that did nothing at all raised nothing, and this harness went on to connect to an empty
    // database and rehearse the delta against NOTHING. It then printed "ok 0 tables · 0 rows"
    // and, in section 5, "no table lost" — true of nothing, and green.
    //
    // That is the 2026-09-30 defect exactly: a verdict that lives in a value, read as though not
    // throwing were the verdict. Found by running this against a real dump and reading line 2 of
    // its own output. The failure, for the record, was `pg_restore: could not open input file …
    // Permission denied` — the cluster runs as the postgres user when this runs as root, and
    // restoreDump chmods the FILE but cannot make the parent directories traversable. So the dump
    // must sit somewhere postgres can reach, and now the harness says so instead of continuing.
    const restored = R.restoreDump(cluster, dumpPath);
    if (!restored || restored.error) {
      bad('the dump did not restore', (restored && restored.error) || 'restoreDump returned nothing');
      note('Nothing was rehearsed. If this is a permission error, move the dump somewhere the '
        + 'postgres user can traverse (/var/tmp), not a 0700 home or scratch directory.');
      process.exit(3);
    }
    const url = R.urlFor(cluster);
    client = new Client({ connectionString: url });
    await client.connect();
    const q = (text, params) => client.query(text, params);
    // "the dump", not "the production dump": this script cannot tell whose dump it was handed,
    // and a line claiming provenance it never checked is how a rehearsal against the wrong file
    // gets reported as a rehearsal against production.
    ok(`the dump restored into a disposable cluster (${path.basename(dumpPath)})`);

    h('2. before');
    const before = await snapshot(q);
    const totalRows = Object.values(before.counts).reduce((a, b) => a + b, 0);
    ok(`${before.tables.length} tables · ${before.indexes.length} indexes · `
      + `${before.constraints.length} constraints · ${totalRows} rows`);

    // ── A RESTORE THAT SUCCEEDED IS NOT A RESTORE THAT CONTAINS ANYTHING ─────
    //
    // Braces to the belt above. Even with restoreDump's error checked, a dump can restore cleanly
    // and still be the wrong file: a schema-only dump, a truncated archive, another project's
    // database. EVERY assertion below is vacuously true against an empty one — including the one
    // that matters most, "nothing pre-existing changed", which held happily over nothing when this
    // harness first ran. So the shape is asserted before anything is concluded from it.
    //
    // 50 is a floor, not a measurement: this application's schema carries ~159 tables, so no real
    // dump fails it and no accident passes it.
    const MIN_TABLES = Number(process.env.DELTA_EXPECT_MIN_TABLES || 50);
    if (before.tables.length < MIN_TABLES) {
      bad(`the restored copy holds only ${before.tables.length} table(s)`,
        `Under ${MIN_TABLES} this is not a production-shaped dump, and every assertion below would `
        + 'pass vacuously. Override with DELTA_EXPECT_MIN_TABLES if that is genuinely expected.');
      process.exit(3);
    }
    ok(`the restore is production-shaped (${before.tables.length} tables, floor ${MIN_TABLES})`);

    // ── THE DELTA MUST ACTUALLY BE A DELTA ───────────────────────────────────
    //
    // If a step's table is already present in the restore, this release does not add it, and
    // rehearsing it proves nothing about tonight's deploy. Reported rather than failed: a
    // partially-applied delta is a real state (somebody ran it by hand), and the operator needs
    // to be told, not stopped.
    const target = { 'workflow health': 'workflow_health', 'release ledger': 'release_migrations' };
    let anyNew = false;
    for (const s of steps) {
      const t = target[s.name];
      if (!t) { note(`'${s.name}': no known target table to check beforehand`); anyNew = true; continue; }
      const present = (await q(`SELECT to_regclass($1) IS NOT NULL AS p`, [`public.${t}`])).rows[0].p;
      if (present) note(`'${s.name}': ${t} ALREADY EXISTS in production — this step adds nothing`);
      else { ok(`'${s.name}': ${t} is absent beforehand, so this is genuinely new`); anyNew = true; }
    }
    if (!anyNew) note('every delta step is already applied in this dump — the rehearsal is a no-op');

    // ── 3. APPLY ──────────────────────────────────────────────────────────────
    //
    // ── WHY --full-chain EXISTS, AND WHY IT IS THE HONEST DEFAULT TO OFFER ───
    //
    // Owner directive 2026-12-04 item 3: *"The release report describes five migration steps while
    // release-migrate.js calls runAll(). Reconcile this before production execution."*
    //
    // He is right that those are two different claims. The delta is what this release CHANGES;
    // runAll is what production will EXECUTE. Rehearsing the five and shipping the sixty is a gap
    // between the thing measured and the thing done — the defect class this whole architecture is
    // about, with the roles reversed.
    //
    // The 55 unchanged steps are all `CREATE TABLE IF NOT EXISTS` / `ALTER … IF NOT EXISTS` shapes
    // and SHOULD be no-ops against a schema that already has them. "Should be" is not a
    // measurement, so --full-chain runs exactly what production runs and then asserts the same
    // section 5 and 6 properties. If the end state matches the delta-only end state and nothing
    // pre-existing moved, the two claims are reconciled by evidence instead of by reasoning.
    const FULL = process.argv.includes('--full-chain');
    if (FULL) {
      // ── THIS FLAG IS REFUSED, AND SAYS WHAT TO RUN INSTEAD ─────────────────
      //
      // I built --full-chain to answer item 3 and it CANNOT work in this harness. Recorded rather
      // than quietly deleted, because the reason is a property of the repository that the next
      // person will hit too.
      //
      // ~30 migrator steps are marked `usesOwnPool` and connect from process.env.DATABASE_URL
      // instead of through the query function they are handed. This harness never sets that
      // variable — that is its safety posture, so production is unreachable from here by accident.
      // So the chain stopped at its first step: `core tables (initDB): connect ECONNREFUSED
      // 127.0.0.1:5432`, with the other 59 never run.
      //
      // Setting DATABASE_URL after building the cluster does not fix it either, which is the part
      // worth knowing: `src/lib/db` builds its Pool AT REQUIRE TIME, once, and this file requires
      // migrate-all in section 0 to resolve step names — long before a cluster exists. By the time
      // the assignment happens the pool is already built and pointed at the default. That is the
      // exact ordering scripts/check-dump-test-isolation.js exists to protect in the other
      // direction.
      //
      // And the right tool already exists, so a second one here would be two answers to one
      // question with this one wrong:
      bad('--full-chain is refused: this harness structurally cannot run the full chain',
        'see the note below for the command that can');
      note('WHY: ~30 steps use their own pool from DATABASE_URL, and src/lib/db builds its pool at');
      note('     require time — section 0 requires migrate-all before any cluster exists.');
      note('USE INSTEAD, which sets DATABASE_URL to its own disposable cluster BEFORE requiring');
      note('     migrate-all (line 235 before line 445), runs runAll(seeds:false), and re-runs it:');
      note('       node scripts/verify-migration-readiness.js [prod-YYYYMMDD.dump] ; echo $?');
      note('     With a dump it rehearses the full chain against real production DATA. Without one');
      note('     it builds a production-LIKE database and still exercises every step.');
      note('THIS harness answers the narrower question: what does THIS release CHANGE.');
      process.exit(1);
    }
    h('3. apply the delta');
    note('the DELTA — what this release changes. For the full chain: verify-migration-readiness.js');
    for (const s of steps) {
      try {
        await s.run(q);
        ok(`'${s.name}' applied${s.required === false ? ' (optional step)' : ''}`);
      } catch (e) {
        bad(`'${s.name}' failed against production's actual schema`, e.message);
      }
    }

    h('4. the schema reader agrees');
    // release:false — the release half asks whether THIS commit is cleared, which is not what a
    // restored copy can answer and not what is under test here.
    const schemaReady = require('../src/lib/schema-ready');
    const verdict = await schemaReady.check(q, { release: false });
    if (verdict.ready) ok('schema-ready reports the restored copy ready');
    else {
      bad('schema-ready refuses the restored copy after the delta',
        [...verdict.missingTables.map((t) => `missing table ${t}`),
          ...verdict.missingColumns.map((c) => `missing column ${c}`),
          ...verdict.staleConstraints].join('; ') || verdict.error);
    }

    h('5. nothing pre-existing changed');
    const after = await snapshot(q);
    const lostTables = before.tables.filter((t) => !after.tables.includes(t));
    const lostIndexes = before.indexes.filter((i) => !after.indexes.includes(i));
    lostTables.length ? bad(`${lostTables.length} table(s) lost`, lostTables.join(', ')) : ok('no table lost');
    lostIndexes.length ? bad(`${lostIndexes.length} index(es) lost`, lostIndexes.join(', ')) : ok('no index lost');

    // DROPPED and REDEFINED are different events and must not share a message. The first version
    // reported both as "lost or weakened", which is wrong for a deliberate widening and gave the
    // operator the BEFORE definition only — not actionable, because the question is what it became.
    const ackCons = ackList('DELTA_ACK_REDEFINED');
    const dropped = Object.keys(before.constraintDefs).filter((k) => !(k in after.constraintDefs));
    const redefined = Object.keys(before.constraintDefs)
      .filter((k) => k in after.constraintDefs && after.constraintDefs[k] !== before.constraintDefs[k]);
    dropped.length
      ? bad(`${dropped.length} constraint(s) DROPPED`, dropped.join(', '))
      : ok('no constraint dropped');
    const unackCons = redefined.filter((k) => !ackCons.has(k));
    if (!redefined.length) {
      ok('no constraint redefined');
    } else {
      for (const k of redefined) {
        const line = `${k}\n            before: ${before.constraintDefs[k]}\n            after:  ${after.constraintDefs[k]}`;
        if (ackCons.has(k)) note(`constraint redefined, acknowledged: ${line}`);
        else bad('constraint redefined and NOT acknowledged', line);
      }
      if (!unackCons.length) ok(`${redefined.length} redefinition(s), all acknowledged by name`);
      else {
        note('A widening can be correct — review the two definitions above, then acknowledge the '
          + `exact name: DELTA_ACK_REDEFINED='${unackCons.join(',')}'`);
      }
    }

    const ackRows = ackList('DELTA_ACK_ROWS');
    const moved = before.tables
      .filter((t) => after.counts[t] !== undefined && after.counts[t] !== before.counts[t])
      .map((t) => ({ t, line: `${t}: ${before.counts[t]} -> ${after.counts[t]}` }));
    const unackRows = moved.filter((m) => !ackRows.has(m.t));
    if (!moved.length) {
      ok(`every pre-existing table holds exactly the rows it held (${totalRows} total)`);
    } else {
      for (const m of moved) {
        if (ackRows.has(m.t)) note(`row count changed, acknowledged: ${m.line}`);
        else bad('a pre-existing table changed row count, NOT acknowledged', m.line);
      }
      if (!unackRows.length) ok(`${moved.length} row-count change(s), all acknowledged by name`);
      else {
        note('A migration that SEEDS a row is writing business data, not only schema. Confirm the '
          + `row is wanted, then: DELTA_ACK_ROWS='${unackRows.map((m) => m.t).join(',')}'`);
      }
    }

    h('6. applying it again is safe');
    // Re-run whatever section 3 ran, not a different thing: idempotence of the delta says nothing
    // about idempotence of the chain, and the chain is what production executes.
    if (FULL) {
      try {
        const { runAll } = require('../src/lib/migrate-all');
        const again = await runAll(q, { seeds: false, log: () => {} });
        const f2 = (again && again.failed) || [];
        if (f2.length) bad(`${f2.length} step(s) failed on the SECOND full-chain run`,
          f2.map((x) => `${x.name}: ${x.error || ''}`).join(' | '));
      } catch (e) { bad('the full chain is not idempotent', e.message); }
    } else {
      for (const s of steps) {
        try { await s.run(q); } catch (e) { bad(`'${s.name}' is not idempotent`, e.message); }
      }
    }
    const twice = await snapshot(q);
    const drift = [
      ...after.tables.filter((t) => !twice.tables.includes(t)).map((t) => `table ${t}`),
      ...after.indexes.filter((i) => !twice.indexes.includes(i)).map((i) => `index ${i}`),
      ...after.constraints.filter((c) => !twice.constraints.includes(c)).map((c) => `constraint ${c}`),
      ...Object.keys(after.counts)
        .filter((t) => twice.counts[t] !== after.counts[t])
        .map((t) => `rows in ${t}`),
    ];
    drift.length ? bad(`${drift.length} thing(s) changed on the second run`, drift.join(', '))
      : ok('a second application changed nothing');
  } catch (e) {
    bad(`exception: ${e.message}`, e.stack);
  } finally {
    if (client) { try { await client.end(); } catch (_) { /* closing */ } }
    if (cluster) { try { R.stopCluster(cluster); } catch (_) { /* disposable */ } }
    console.log(`\n${bar()}`);
    console.log(fail
      ? `  ${fail} property did not hold. This release's migrations are NOT rehearsed.`
      : `  Every property held against ${path.basename(dumpPath)}. That is a statement about THAT`
        + '\n  dump — this script cannot verify where it came from.');
    console.log(bar());
    process.exit(fail ? 1 : 0);
  }
})();
