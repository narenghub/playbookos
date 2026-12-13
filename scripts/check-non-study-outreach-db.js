#!/usr/bin/env node
// ── NON-STUDY OUTREACH: THE DEDUPLICATION PROMISE, AGAINST REAL POSTGRES ─────
//
//   node scripts/check-non-study-outreach-db.js;  echo $?
//
// The migration in src/lib/research/non-study-outreach.js makes research_outreach.study_id
// nullable so a prospect found by reading a published page can carry a draft without a fabricated
// clinical study. The owner's directive required deduplication to be preserved while doing it.
//
// THE CLAIM THAT NEEDS A DATABASE TO CHECK. In Postgres a UNIQUE index treats NULLs as DISTINCT,
// so `UNIQUE (study_id, contact_id)` constrains nothing once study_id may be NULL. That is not
// something source review shows — the constraint is still there, still listed, still checked. Only
// an insert proves whether it holds. So this runs the real migration on a real cluster and tries
// the duplicate.
//
// It also proves the BACKWARD half: the original constraint still serves the study path, because
// two live writers name it in ON CONFLICT and would fail 42P10 without it.
//
// Exit 0 = every assertion passed. Exit 3 = could not execute (no Postgres binaries here), which
// is NOT a pass. Exit 1 = a real failure.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55433;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-non-study-');
  const asPostgres = process.getuid && process.getuid() === 0;
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd],
    { env, encoding: 'utf8', stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (e) { console.error(`  (cluster start failed: ${e.message})`); return null; }
  temp = { base, dir, asPostgres };
  return base;
}
function stopCluster() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch { /* going away anyway */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch { /* temp dir */ }
}

async function main() {
  const base = startCluster();
  if (!base) {
    console.log('  --    no Postgres binaries here; this check did NOT execute');
    process.exit(EXIT_NOT_EXECUTED);
  }

  const { Client } = require('pg');
  // The socket-directory form, with the role named: the cluster is owned by `postgres` when this
  // runs as root, and a connection with no user in the startup packet is refused outright.
  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);

  // The table as it is BEFORE the correction: study_id NOT NULL, one unique constraint.
  await q(`CREATE TABLE research_outreach (
             id TEXT PRIMARY KEY,
             study_id TEXT NOT NULL,
             contact_id TEXT NOT NULL,
             subject TEXT,
             body TEXT,
             UNIQUE (study_id, contact_id)
           )`);

  const MIG = require('../src/lib/research/non-study-outreach');

  // ── 1. THE MIGRATION ─────────────────────────────────────────────────────
  const r1 = await MIG.migrate(q);
  if (r1.ok && r1.nullable && r1.noStudyIndex && r1.originalPreserved) {
    ok('migration reports nullable study_id, the no-study index, and the original constraint intact');
  } else bad(`migration verdict incomplete: ${JSON.stringify(r1)}`);

  // ── 2. IDEMPOTENT ────────────────────────────────────────────────────────
  try {
    const r2 = await MIG.migrate(q);
    if (r2.ok) ok('running it a second time changes nothing and still passes'); else bad('second run did not report ok');
  } catch (e) { bad(`second run threw: ${e.message}`); }

  // ── 3. A DRAFT WITH NO STUDY IS NOW POSSIBLE ─────────────────────────────
  try {
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject) VALUES ('o1', NULL, 'c1', 'first')`);
    ok('a draft with no clinical study inserts — no fabricated study needed');
  } catch (e) { bad(`non-study draft refused: ${e.message}`); }

  // ── 4. THE CLAIM THAT NEEDED A DATABASE ──────────────────────────────────
  //
  // Without the partial index this insert SUCCEEDS, because (NULL,'c1') does not equal (NULL,'c1')
  // for uniqueness. A second live draft to the same contact is exactly the duplicate the directive
  // said to prevent.
  let duped = false;
  try {
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject) VALUES ('o2', NULL, 'c1', 'duplicate')`);
    duped = true;
  } catch (e) {
    if (/duplicate key|unique/i.test(e.message)) ok('a SECOND non-study draft to the same contact is refused — deduplication preserved');
    else bad(`refused for the wrong reason: ${e.message}`);
  }
  if (duped) bad('a second non-study draft to the same contact was ACCEPTED — deduplication is not enforced on the NULL path');

  // ── 5. NEGATIVE CONTROL: THE BUG THIS EXISTS TO CATCH ────────────────────
  //
  // Drop the partial index and show assertion 4 inverts. Without this, a passing run of 4 proves
  // only that something refused the insert, not that the index is what refused it.
  await q(`DROP INDEX ${MIG.NO_STUDY_INDEX}`);
  let acceptedWithoutIndex = false;
  try {
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject) VALUES ('o3', NULL, 'c1', 'would duplicate')`);
    acceptedWithoutIndex = true;
  } catch { /* unexpected */ }
  if (acceptedWithoutIndex) ok('negative control: with the index dropped the duplicate IS accepted, so the index is what refuses it');
  else bad('negative control failed: the duplicate was refused even without the partial index, so assertion 4 proves nothing');
  await q(`DELETE FROM research_outreach WHERE id = 'o3'`);
  for (const sql of MIG.DDL) await q(sql);

  // ── 6. THE STUDY PATH STILL WORKS, BY ITS OWN ON CONFLICT TARGET ─────────
  //
  // Both live writers say ON CONFLICT (study_id, contact_id). If the original constraint were
  // dropped or made partial, this raises 42P10 on every insert.
  try {
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject) VALUES ('o4','s1','c9','a')`);
    await q(`INSERT INTO research_outreach (id, study_id, contact_id, subject) VALUES ('o5','s1','c9','b')
             ON CONFLICT (study_id, contact_id) DO UPDATE SET subject = EXCLUDED.subject`);
    const n = await q(`SELECT COUNT(*)::int n, MAX(subject) s FROM research_outreach WHERE study_id = 's1'`);
    if (n.rows[0].n === 1 && n.rows[0].s === 'b') ok("the study path's ON CONFLICT (study_id, contact_id) still upserts — no 42P10");
    else bad(`study path upsert wrong: ${JSON.stringify(n.rows[0])}`);
  } catch (e) { bad(`study path broke: ${e.message}`); }

  // ── 7. THE MIGRATION REFUSES IF ITS PROMISE IS BROKEN ────────────────────
  await q(`ALTER TABLE research_outreach DROP CONSTRAINT research_outreach_study_id_contact_id_key`);
  try {
    await MIG.migrate(q);
    bad('migration passed with UNIQUE (study_id, contact_id) removed — it does not assert its own promise');
  } catch (e) {
    if (/42P10|ON CONFLICT|is gone/i.test(e.message)) ok('with the original constraint removed the migration REFUSES, naming the consequence');
    else bad(`refused for the wrong reason: ${e.message}`);
  }

  // ── 8. A FRESH DATABASE WITH NO TABLE YET ────────────────────────────────
  await q(`DROP TABLE research_outreach`);
  try {
    const r = await MIG.migrate(q);
    if (r.ok && r.skipped) ok('on a database without the table it skips rather than raising 42P01 from a required step');
    else bad(`expected a skip verdict, got ${JSON.stringify(r)}`);
  } catch (e) { bad(`threw on a missing table: ${e.message}`); }

  await client.end();
  stopCluster();

  if (fail) { console.log(`\nFAIL  ${fail} assertion(s) failed`); process.exit(1); }
  console.log('\nPASS  non-study drafts persist, deduplicate, and the clinical-study path is untouched');
  process.exit(0);
}

main().catch((e) => { console.error(`  FAIL  ${e.message}`); stopCluster(); process.exit(1); });
