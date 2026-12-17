#!/usr/bin/env node
// ── THE UPGRADE PATH PRODUCTION WILL ACTUALLY TAKE ──────────────────────────
//
//   PGURL=postgres://… node scripts/check-opportunity-schema-upgrade.js
//   echo $?                       # 0 = additive, idempotent and reversible
//
// Production runs opportunity-schema v4. This release is v5. Every other schema harness in the
// repo applies the DDL to an EMPTY database, which is the one scenario production will never be
// in — so none of them exercises the upgrade, and "it applies cleanly" was true and did not mean
// what it sounded like.
//
// So this builds the v4 world on a real Postgres, puts real-shaped rows in it, runs the full v5
// DDL over the top, and then checks the four things that could go wrong on the night:
//
//   · the new table appears and the existing rows are untouched;
//   · `is_biddable` does not change value — a generated column recomputes on write, and a deploy
//     that silently flipped a human deadline confirmation would be the worst possible outcome of
//     a schema change, since that column is the human gate;
//   · re-running is harmless, because applyVersioned re-runs every statement on every deploy and
//     does not track versions — the VERSION string is informational;
//   · dropping the new table leaves the parent and its data intact, so rollback is a real path
//     rather than an assumed one.
//
// It also proves the two CHECK constraints bite, since a constraint nobody has seen reject
// anything is a comment with a syntax.
//
// Skips with exit 0 when no Postgres is configured: a check that cannot run must say so rather
// than pass silently, and must not fail a preflight on a machine with no database.
// Production is at v4; a fresh-install test does not exercise the path production will take.
const { Client } = require('pg');
const OPP = require('../src/lib/office/opportunity-schema');
const CONN = require('../src/lib/connectors/schema');

(async () => {
  const url = process.env.PGURL || process.env.PRERELEASE_PG_URL || process.env.TEST_DATABASE_URL;
  if (!url) {
    console.log('  skip  no Postgres configured (set PGURL) — the upgrade path was NOT exercised');
    process.exit(0);
  }
  const c = new Client({ connectionString: url });
  await c.connect();
  const q = (text, params) => c.query(text, params);
  let fail = 0;
  const ok = (m) => console.log('  ok    ' + m);
  const bad = (m) => { fail++; console.log('  FAIL  ' + m); };

  // ── 1. Build the v4 world: the prerequisite tables, then the schema AS IT IS ON origin/main.
  await q(`CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, display_name TEXT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT, role TEXT)`);
  await q(`INSERT INTO companies (id, display_name) VALUES ('abiozen','Abiozen LLC')
           ON CONFLICT DO NOTHING`);

  // verified_capabilities comes from the connectors schema.
  for (const stmt of CONN.DDL) {
    try { await q(stmt); } catch (e) { /* unrelated connector tables may need other prereqs */ }
  }
  const vc = await q(`SELECT to_regclass('public.verified_capabilities') IS NOT NULL AS ok`);
  if (!vc.rows[0].ok) { bad('verified_capabilities did not create — cannot test the upgrade'); process.exit(1); }
  ok('prerequisites in place (companies, users, verified_capabilities)');

  // The v4 DDL = every statement except the two opportunity_documents ones added in v5.
  const v4 = OPP.DDL.filter((s) => !/opportunity_documents/.test(s));
  if (v4.length !== OPP.DDL.length - 2) {
    bad(`expected exactly 2 new statements in v5, found ${OPP.DDL.length - v4.length}`);
  } else {
    ok('v5 adds exactly 2 DDL statements over v4');
  }
  for (const stmt of v4) await q(stmt);
  ok('v4 schema applied');

  // ── 2. Put REAL-SHAPED DATA in, so the upgrade is tested against a populated table.
  await q(`INSERT INTO opportunity_import_batches (id, company_id, source, source_detail, imported_by)
           VALUES ('b1','abiozen','csv','upgrade-test.csv','naren@abiozen.com') ON CONFLICT DO NOTHING`);
  await q(`INSERT INTO federal_opportunities
             (id, company_id, import_batch_id, solicitation_number, content_hash, notice_id, title,
              notice_type, status, response_deadline)
           VALUES ('o1','abiozen','b1','140G0226Q0047',repeat('a',64),'39a788e8',
                   'Amplicon sequencing','solicitation','open','2026-12-11T19:30:00Z')
           ON CONFLICT DO NOTHING`);
  const pre = await q(`SELECT COUNT(*)::int n FROM federal_opportunities`);
  if (pre.rows[0].n !== 1) bad(`seed failed: ${pre.rows[0].n} rows`); else ok('v4 database carries data');

  const preBiddable = await q(`SELECT is_biddable FROM federal_opportunities WHERE id='o1'`);

  // ── 3. THE UPGRADE: run the FULL v5 DDL over the populated v4 database.
  const t0 = Date.now();
  for (const stmt of OPP.DDL) await q(stmt);
  const ms = Date.now() - t0;
  ok(`v5 DDL applied over the populated v4 database in ${ms}ms`);

  // ── 4. The new table exists and the old data is untouched.
  const nt = await q(`SELECT to_regclass('public.opportunity_documents') IS NOT NULL AS ok`);
  if (!nt.rows[0].ok) bad('opportunity_documents was not created'); else ok('opportunity_documents created');

  const post = await q(`SELECT COUNT(*)::int n FROM federal_opportunities`);
  if (post.rows[0].n !== 1) bad(`row count changed: ${pre.rows[0].n} -> ${post.rows[0].n}`);
  else ok('existing rows survived the upgrade');

  const postBiddable = await q(`SELECT is_biddable FROM federal_opportunities WHERE id='o1'`);
  if (postBiddable.rows[0].is_biddable !== preBiddable.rows[0].is_biddable) {
    bad('the is_biddable generated column changed value across the upgrade');
  } else {
    ok(`is_biddable unchanged (${postBiddable.rows[0].is_biddable}) — the human gate is not moved by a deploy`);
  }

  // ── 5. IDEMPOTENCE. applyVersioned re-runs every statement each time, so a second deploy of the
  //      same version must be a no-op rather than an error.
  for (const stmt of OPP.DDL) await q(stmt);
  ok('v5 DDL is idempotent — a redeploy re-runs it harmlessly');

  // ── 6. The constraints that matter actually bite.
  await q(`INSERT INTO opportunity_documents
            (id, company_id, opportunity_id, notice_id, resource_id, filename, document_kind,
             amendment_sequence, sha256, extracted_text)
           VALUES ('d1','abiozen','o1','39a788e8','r1','Amd_0005.pdf','amendment',5,'abc','text')`);
  ok('an amendment row with a sequence inserts');

  try {
    await q(`INSERT INTO opportunity_documents
              (id, company_id, opportunity_id, notice_id, resource_id, filename, document_kind,
               amendment_sequence, sha256, extracted_text)
             VALUES ('d2','abiozen','o1','39a788e8','r2','Questions_0001.pdf','qa_attachment',1,'def','t')`);
    bad('a sequence on a Q&A attachment was ACCEPTED — the _0001 misread can reach the chain');
  } catch (e) {
    ok('a sequence on a non-amendment is refused by the database');
  }

  try {
    await q(`INSERT INTO opportunity_documents
              (id, company_id, opportunity_id, notice_id, resource_id, filename, document_kind, sha256)
             VALUES ('d3','abiozen','o1','39a788e8','r3','scan.pdf','other','ghi')`);
    bad('a document with neither text nor an error was ACCEPTED — a silent coverage gap');
  } catch (e) {
    ok('extraction must record text or a reason — no silent gaps');
  }

  // ── 7. ROLLBACK: children before parents, and the parent survives.
  const order = OPP.ROLLBACK_ORDER;
  if (order[0] !== 'opportunity_documents') {
    bad(`rollback order starts with ${order[0]} — the child must drop first`);
  } else {
    ok('rollback order drops opportunity_documents first');
  }
  await q(`DROP TABLE IF EXISTS opportunity_documents`);
  const still = await q(`SELECT COUNT(*)::int n FROM federal_opportunities`);
  if (still.rows[0].n !== 1) bad('dropping the child lost parent rows');
  else ok('rolling back the new table leaves federal_opportunities and its data intact');

  console.log('');
  console.log(fail ? `FAIL  ${fail} check(s) failed.`
    : 'PASS  the upgrade over a populated previous-version database is additive, idempotent\n      and reversible, and it does not move the human deadline gate.');
  await c.end();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('THREW', e.message); process.exit(1); });
