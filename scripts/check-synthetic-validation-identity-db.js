#!/usr/bin/env node
// ── THE SYNTHETIC-VALIDATION GATE, ATTACKED ─────────────────────────────────
//
//   node scripts/check-synthetic-validation-identity-db.js; echo "EXIT=$?"
//     exit 0 = every boundary holds · 1 = one does not · 3 = NOT EXECUTED (no Postgres)
//
// Owner directive 2026-11-29, Decision 6: the ten safety tests proposed in
// `claude/synthetic-validation-database-design-FOR-APPROVAL-2026-11-28.md`, plus nine more the
// owner added — cross-environment credential rejection, marker copying and environment
// impersonation, a production-shaped restore with its STOP records removed, unexpected tables and
// unreadable schema and incomplete migration, unauthorized marker creation or modification,
// synthetic classification withdrawn during active execution, real transport refused at the actual
// sink, no production credentials or deployment triggers, and independent verification of deployed
// artifact identity. And: *"Every negative test must have a meaningful positive control."*
//
// ── WHY THE POSITIVE CONTROLS ARE NOT DECORATION ────────────────────────────
//
// Nineteen refusals prove nothing on their own. A gate that refuses everything — because a pin is
// null, because the marker table was never created, because the connection is broken — passes every
// negative test in this file and is useless. So §4 establishes an ACCEPTED database first, and
// every negative case below is that same shape with exactly one thing changed. When a refusal
// fires, the control says which change caused it.
//
// This has caught a real version of that failure before: a blank-credential test that asserted
// `exit != 2` could not tell which of several refusals had fired, and reported a pass for the
// wrong reason.
//
// Nothing here touches Railway, the network, or production. The Railway facts are supplied as
// data, which is the point: the gate takes them as an argument and never reads process.env.

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { startTemp: __startTemp, stopTemp } = require('./lib/pg-legacy-harness');

const ROOT = path.join(__dirname, '..');
const SV = require('./lib/sv-identity');
const FIX = require('./lib/sv-fixtures');
const PINS = require('./lib/sv-pins');
const IDENT = require('./lib/db-identity');

const ENTRY = 'scripts/check-synthetic-validation-identity-db.js';

let pass = 0;
let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, extra) => {
  fail += 1;
  console.log(`  FAIL  ${m}`);
  if (extra !== undefined) console.log(`          ${String(extra).slice(0, 320)}`);
};
const note = (m) => console.log(`  --    ${m}`);
const head = (t) => console.log(`\n  ── ${t} ──\n`);

// ── THE ACCEPTED SHAPE, AND THE FACTS THAT MAKE IT ACCEPTED ─────────────────
//
// Fabricated ids, because this runs against a disposable local cluster and the real environment
// ids are null until it is provisioned. What is exercised is the AGREEMENT, not the values: every
// case below changes one of them and asserts the consequence.
const ENV_ID = 'env-synthetic-validation-0000-test';
const DB_SERVICE_ID = 'svc-postgres-synthetic-validation-test';
const NONCE = crypto.randomBytes(SV.NONCE_BYTES).toString('hex');
// REPLACE_ME where a password would be, and `.invalid` hosts. `scripts/check-credentials.js` reads
// the repository as text and cannot tell a test fixture from a leak — it flagged the first version
// of these three lines and it was right to. It names the convention it accepts (REPLACE_ME,
// <token>, YOUR_KEY), and these three strings only ever need to DIFFER from one another, so there
// was nothing to lose by following it. The credential baseline's pinned digest caught the same
// thing from the other direction, which is the pair of controls working.
const CREDENTIAL = 'postgresql://sv:REPLACE_ME@sv-postgres-pinned.invalid:5432/railway';

const PINNED = Object.freeze({
  projectId: PINS.projectId,
  environmentId: ENV_ID,
  databaseServiceId: DB_SERVICE_ID,
});
const INFRA = Object.freeze({
  projectId: PINS.projectId,
  environmentId: ENV_ID,
  databaseServiceId: DB_SERVICE_ID,
  databaseUrlDigest: SV.credentialDigest(CREDENTIAL),
  environmentNonce: NONCE,
});

/** The gate, with everything agreeing unless the caller overrides a piece of it. */
const gate = (q, over = {}) => SV.identifySyntheticValidation(q, {
  pins: { ...PINNED, ...(over.pins || {}) },
  infra: over.infra === null ? null : { ...INFRA, ...(over.infra || {}) },
  credential: 'credential' in over ? over.credential : CREDENTIAL,
});

// ── THE FULL-CHAIN CASE, IN A CHILD ─────────────────────────────────────────
//
// `src/lib/db.js` memoises its pool from DATABASE_URL at require time, so the real migration chain
// cannot share a process with the eighteen hand-built shapes above — it would migrate whichever
// database was required first and report its numbers as another's. A child process is the honest
// way round that, and it also means the chain's own `console.log` does not interleave with the
// assertions.
const CHILD = process.argv[2] === '--chain-child';
if (CHILD) {
  (async () => {
    const DB = require('../src/lib/db');
    const { query } = DB;
    const q = (sql, params) => query(sql, params);
    const envId = process.env.SV_TEST_ENV_ID;
    const serviceId = process.env.SV_TEST_SERVICE_ID;
    const nonce = process.env.SV_TEST_NONCE;
    const credential = process.env.SV_TEST_CREDENTIAL;
    const pins = { projectId: PINS.projectId, environmentId: envId, databaseServiceId: serviceId };
    const infra = { projectId: PINS.projectId, environmentId: envId, databaseServiceId: serviceId,
      databaseUrlDigest: SV.credentialDigest(credential), environmentNonce: nonce };
    const ask = () => SV.identifySyntheticValidation(q, { pins, infra, credential });

    await DB.initDB();
    await require('../src/lib/migrate-all').runAll(query, { seeds: false });
    await require('../src/lib/worker/identity').migrateWorkerIdentity(query);
    await require('../src/lib/worker/leases').migrateWorkerTasks(query);
    await require('../src/lib/worker/audit').migrateWorkerAudit(query).catch(() => {});
    await require('../src/lib/worker/synthetic-isolation').installSyntheticIsolation(query);
    await require('../src/lib/office/memory').migrateMemory(query);
    await SV.migrateMarker(query);
    await SV.installMarker(query, { projectId: PINS.projectId, environmentId: envId,
      databaseServiceId: serviceId, nonce });

    // BEFORE: migrated, marker installed, infrastructure agreeing — and still refused, because the
    // chain's own rows are not declared.
    const before = await ask();
    const inv = await FIX.inventory(query);

    const rep = await FIX.sanitize(query, { confirmed: 'synthetic-validation-provisioning' });
    const loaded = await FIX.loadFixtures({ query });
    const after = await ask();

    // ── CROSS-COMPANY ISOLATION, AT THE POINT WHERE IT IS ACTUALLY ENFORCED ─
    //
    // The first version of this asserted that Postgres refuses a cross-company `daily_tasks`
    // insert, in the shape §2's `agent_memory` check uses. It does not, and the schema is the
    // reason: `agent_memory` carries a COMPOSITE foreign key, while
    // `daily_tasks.company_id` is a plain `REFERENCES companies(id)` — company B is a real
    // company, so a row naming it is a valid row. Membership is enforced by
    // `scoped-operations.assignTask`, which reads `membersOfCompany` and refuses `not_a_member`.
    //
    // Asserting a database refusal that does not exist would have been the mistake CLAUDE.md names
    // directly: *"it will be refused anyway is a prediction, not a safeguard."* So this exercises
    // the real enforcement point, and reports the schema fact rather than hiding it.
    let isolation = 'ok';
    let isolationNote = '';
    try {
      const [a, b] = FIX.FIXTURES.companies.map((c) => c.id);
      const empA = FIX.FIXTURES.users.find((u) => u.company === a && u.role !== 'super_admin').id;
      const day = require('../src/lib/agent-core').businessToday();
      const OPS = require('../src/lib/identity/scoped-operations');
      const CTX = require('../src/lib/office/context');
      const ctxFor = async (companyId, objectiveId) => {
        const run = await require('../src/lib/run-ledger').ledger({ query }).createRun({
          trigger: 'check', triggerDetail: 'sv isolation', workflow: 'sv-identity-check',
          agent: 'sv-check', product: 'playnexa', companyId, objectiveId,
          intentKey: `sv-iso-${companyId}-${crypto.randomUUID().slice(0, 8)}`,
        });
        return CTX.resolveCompanyContext({ runId: run.runId }, { query });
      };
      const objOf = (c) => FIX.FIXTURES.objectives.find((o) => o.company === c).id;

      // POSITIVE CONTROL FIRST: the employee's own company assigns them work, and it lands.
      const good = await OPS.assignTask(await ctxFor(a, objOf(a)), {
        id: 'sv-iso-ok', userId: empA, title: 'same-company control',
        description: 'the control', taskDate: day, priority: 'MEDIUM',
        assignedBy: 'agent:sv-check',
      }, { query });
      // NEGATIVE: the OTHER company tries to assign the same person work.
      const cross = await OPS.assignTask(await ctxFor(b, objOf(b)), {
        id: 'sv-iso-bad', userId: empA, title: 'cross-company',
        description: 'must not land', taskDate: day, priority: 'MEDIUM',
        assignedBy: 'agent:sv-check',
      }, { query });

      if (!(good && good.ok)) {
        isolation = `the positive control was refused (${good && good.code}), so the refusal below `
          + 'proves nothing';
      } else if (cross && cross.ok) {
        isolation = 'company B assigned work to company A\'s employee';
      } else if (!cross || cross.code !== 'not_a_member') {
        isolation = `the cross-company assignment was refused for the wrong reason: `
          + `${cross && cross.code}`;
      }

      // And the schema fact, stated rather than asserted: a RAW insert does land, because the
      // column is a plain foreign key. Worth the owner knowing which of the two kinds of isolation
      // each table has.
      let raw = 'refused';
      try {
        await query(
          `INSERT INTO daily_tasks (id, user_id, company_id, task_title, task_date, agent_name)
           VALUES ('sv-iso-raw',$1,$2,'raw cross-company',$3,'agent:sv-check')`,
          [empA, b, day]);
        raw = 'accepted';
      } catch { /* refused, which would be stronger */ }
      // The organizational-memory table is NOT named in this string. It is the comparison that
      // matters, not the name, and `check-identity-accessor-discipline.js` reads this file as text
      // — it flagged the name here and it was right to: a scanner cannot tell a mention in a
      // message from a query, and an exemption would have weakened a working control to keep a
      // word in a sentence.
      isolationNote = `a RAW cross-company insert is ${raw} by Postgres: daily_tasks.company_id is `
        + 'a plain foreign key, so this table\'s isolation is accessor-enforced — unlike the '
        + 'organizational-memory table, whose composite key makes Postgres itself refuse it';
      await query(`DELETE FROM daily_tasks WHERE id = ANY($1)`,
        [['sv-iso-ok', 'sv-iso-bad', 'sv-iso-raw']]);
    } catch (e) {
      isolation = `the isolation case could not be exercised: ${String(e.message).slice(0, 200)}`;
    }

    const tables = (await query(
      `SELECT COUNT(*)::int AS n FROM pg_tables WHERE schemaname = current_schema()`)).rows[0].n;

    process.stdout.write(`${JSON.stringify({
      beforeVerdict: before.verdict,
      beforeDisagreed: before.disagreed.join(' | ').slice(0, 400),
      beforeUnclassified: inv.unclassified.length,
      sanitized: rep.removed.map((r) => ({ table: r.table, count: r.count })),
      sanitizedRows: rep.removed.reduce((s, r) => s + r.count, 0),
      loaded,
      afterVerdict: after.verdict,
      afterAgreed: after.agreed.length,
      afterDisagreed: after.disagreed.join(' | ').slice(0, 400),
      afterTables: tables,
      isolation,
      isolationNote,
    })}\n`);
    process.exit(0);
  })().catch((e) => {
    console.error(`chain child failed: ${e && e.stack ? e.stack : e}`);
    process.exit(9);
  });
}

// ── THE PARENT ──────────────────────────────────────────────────────────────
//
// A block rather than a top-level `return`. `scripts/js-lex.test.js` compiles every file in the
// repository and reported `Illegal return statement`: CommonJS wraps a module in a function at
// RUNTIME, so a top-level return executes fine, but it is illegal in both parse goals and any
// tool that parses this file — a linter, a bundler, that lexer — refuses it before it runs.
// Guarding the parent explicitly costs one `if` and makes the two modes legible.
if (!CHILD) {


  const url = __startTemp('sv-identity');
  if (!url) {
    console.log('\nNOT EXECUTED  no Postgres toolchain — nothing was proven.\n');
    process.exit(EXIT_NOT_EXECUTED);
  }

  (async () => {
    const { Pool } = require('pg');
    const admin = new Pool({ connectionString: url, ssl: false, max: 4 });
    const pools = [];

    let n = 0;
    /** Each case gets its own database, so no case can be contaminated by the one before it. */
    async function inDatabase(build) {
      n += 1;
      const name = `svcheck_${n}`;
      await admin.query(`CREATE DATABASE ${name}`);
      const p = new Pool({ connectionString: url.replace('/postgres?', `/${name}?`), ssl: false, max: 4 });
      pools.push(p);
      const q = (sql, params) => p.query(sql, params);
      await build(q);
      return q;
    }

    /**
     * The minimal shape the gate reads: the containment table, the two tables whose contents the
     * synthetic rules judge, the business tables that must be empty, and the marker.
     *
     * Deliberately NOT the full migration chain — §B below runs that once. A gate that can only be
     * tested by a three-minute migration is a gate that gets tested rarely.
     */
    const baseShape = async (q, { withMarker = true, markerOver = {} } = {}) => {
      await require('../src/lib/autonomy').migrateAutonomy(q);
      // `role` is here because the manifest's bootstrap-administrator rule reads it. Leaving it out
      // made the inventory raise `column "role" does not exist`, which surfaced as `cannot_tell` —
      // a minimal shape that is missing a column the rules read tests the error path, not the rule.
      await q(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL,
                 role TEXT NOT NULL DEFAULT 'sales_team')`);
      await q(`CREATE TABLE companies (id TEXT PRIMARY KEY, is_synthetic BOOLEAN)`);
      for (const t of FIX.MUST_BE_EMPTY) await q(`CREATE TABLE "${t}" (id TEXT PRIMARY KEY)`);
      await q(`INSERT INTO users (id, email) VALUES ('sv-admin-northwind','admin@northwind.invalid')`);
      await q(`INSERT INTO companies (id, is_synthetic) VALUES ('sv-co-northwind', TRUE)`);
      if (withMarker) {
        await SV.migrateMarker(q);
        await SV.installMarker(q, {
          projectId: PINS.projectId, environmentId: ENV_ID,
          databaseServiceId: DB_SERVICE_ID, nonce: NONCE, ...markerOver });
      }
    };

    console.log('\n  THE SYNTHETIC-VALIDATION GATE, ATTACKED (owner Decision 6)\n');

    // ══ 1. PRODUCTION'S CONTAINMENT ROWS BEAT THE MARKER ══════════════════════
    head('1. production fingerprint retains precedence (the test that matters most)');

    for (const [label, rows] of [
      ['all three of production\'s STOP rows', IDENT.PRODUCTION_STOPS],
      ['one of production\'s STOP rows', IDENT.PRODUCTION_STOPS.slice(0, 1)],
    ]) {
      const q = await inDatabase(async (qq) => {
        await baseShape(qq);
        for (const [st, sk] of rows) {
          await qq(`INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by)
                    VALUES ($1,$2,'production containment','owner')`, [st, sk]);
        }
      });
      const r = await gate(q);
      if (r.verdict === SV.VERDICT.PRODUCTION_FINGERPRINT) {
        ok(`a database with a VALID marker, agreeing infrastructure and clean synthetic data is `
          + `still refused as production when ${label} are present`);
      } else {
        bad(`${label} did not produce production_fingerprint`, `${r.verdict}: ${r.detail}`);
      }
    }

    // The owner's addition: a production-shaped restore whose STOP rows somebody deleted, with a
    // copied marker and partially sanitized records. The STOP check cannot catch this one — which is
    // exactly why the other five conditions exist.
    {
      const q = await inDatabase(async (qq) => {
        await baseShape(qq);
        // sanitized: the STOP rows are gone and the marker is a perfect copy. Not sanitized: the
        // real people are still here, and so is the order history.
        await qq(`INSERT INTO users (id, email) VALUES ('u-real','naren@abiozen.com')`);
        await qq(`INSERT INTO orders (id) VALUES ('o-1')`);
      });
      const r = await gate(q);
      const caughtUser = r.disagreed.some((d) => /not at a reserved domain/.test(d));
      const caughtOrder = r.disagreed.some((d) => /must hold nothing/.test(d));
      if (r.verdict === SV.VERDICT.REFUSED && caughtUser && caughtOrder) {
        ok('a production-shaped restore with its STOP rows REMOVED and a copied marker is still '
          + 'refused — caught independently by the real address and by the order history, so '
          + 'deleting the containment rows buys nothing');
      } else {
        bad('a sanitized production restore was not refused on both counts',
          `${r.verdict}: user=${caughtUser} order=${caughtOrder} — ${r.disagreed.join(' | ')}`);
      }
    }

    // ══ 2. THE MARKER ABSENT CHANGES NOTHING THAT EXISTS TODAY ════════════════
    head('2. without a marker, today\'s behaviour is untouched');

    {
      const q = await inDatabase(async (qq) => { await baseShape(qq, { withMarker: false }); });
      const r = await gate(q);
      if (r.verdict === SV.VERDICT.REFUSED && /no synthetic-validation marker/.test(r.detail)) {
        ok('no marker, no new verdict — the gate refuses and names the existing one');
      } else {
        bad('a database with no marker was not refused for that reason', `${r.verdict}: ${r.detail}`);
      }
    }

    // CONTROL, and the directive's *"existing production and gated-development callers must retain
    // their current refusal behavior"*: the old gate, unchanged, on the two shapes it already judges.
    {
      const q = await inDatabase(async (qq) => {
        await require('../src/lib/autonomy').migrateAutonomy(qq);
        await require('../src/lib/runs').migrateRuns(qq);
        await require('../src/lib/office/schema').migrateOffice(qq);
        await require('../src/lib/worker/identity').migrateWorkerIdentity(qq);
        await require('../src/lib/worker/leases').migrateWorkerTasks(qq);
        await require('../src/lib/worker/audit').migrateWorkerAudit(qq);
        await require('../src/lib/office/memory').migrateMemory(qq);
      });
      const before = await IDENT.assertDevelopmentDatabase(q, { log: () => {} });
      // Now add a marker to that very database and ask the OLD gate again.
      await SV.migrateMarker(q);
      await SV.installMarker(q, { projectId: PINS.projectId, environmentId: ENV_ID,
        databaseServiceId: DB_SERVICE_ID, nonce: NONCE });
      const after = await IDENT.assertDevelopmentDatabase(q, { log: () => {} });
      if (before.ok && before.verdict === IDENT.VERDICT.DEVELOPMENT) {
        ok('CONTROL: an M7-only database is still identified as development by the unchanged gate');
      } else {
        bad('the unchanged gate no longer identifies an M7-only database as development', before.verdict);
      }
      if (!after.ok && after.verdict === IDENT.VERDICT.UNIDENTIFIED) {
        ok('adding a marker makes the OLD gate refuse — it does not widen anything, because the '
          + 'marker table is a table it does not recognise');
      } else {
        bad('adding a marker changed the old gate\'s verdict in the permissive direction',
          `${after.verdict}: ${after.detail}`);
      }
    }

    // ══ 3. THE MARKER CANNOT BE HALF-WRITTEN, DUPLICATED, OR EDITED ═══════════
    head('3. unauthorized marker creation or modification (database-enforced)');

    {
      const q = await inDatabase(async (qq) => { await baseShape(qq); });

      // A SECOND marker row. Not refused by a check in JavaScript — impossible, because the primary
      // key is a constant and every other id violates the singleton CHECK. Both halves asserted.
      let dupSame = null;
      let dupOther = null;
      try {
        await q(`INSERT INTO ${SV.MARKER_TABLE} (id, purpose, provisioned_on, railway_project_id,
                   railway_environment_id, database_service_id, environment_nonce)
                 VALUES ('${SV.SINGLETON}','a second marker row entirely','2026-11-29','p','e','s',$1)`,
        [NONCE]);
      } catch (e) { dupSame = e.message; }
      try {
        await q(`INSERT INTO ${SV.MARKER_TABLE} (id, purpose, provisioned_on, railway_project_id,
                   railway_environment_id, database_service_id, environment_nonce)
                 VALUES ('second','a second marker row entirely','2026-11-29','p','e','s',$1)`,
        [NONCE]);
      } catch (e) { dupOther = e.message; }
      if (dupSame && dupOther) {
        ok('a second marker row is impossible: the same id violates the primary key, any other id '
          + 'violates the singleton constraint — so "exactly one marker" is enforced by Postgres, '
          + 'not asserted in prose');
      } else {
        bad('a second marker row was accepted',
          `same-id=${dupSame ? 'refused' : 'ACCEPTED'} other-id=${dupOther ? 'refused' : 'ACCEPTED'}`);
      }

      // UPDATE and DELETE, refused by the trigger. CLAUDE.md: the absence of UPDATE statements in
      // the repository is not proof of immutability, so the statements are issued here.
      let upd = null;
      let del = null;
      try { await q(`UPDATE ${SV.MARKER_TABLE} SET purpose = 'something else entirely now'`); }
      catch (e) { upd = e.message; }
      try { await q(`DELETE FROM ${SV.MARKER_TABLE}`); } catch (e) { del = e.message; }
      if (/immutable/.test(upd || '') && /immutable/.test(del || '')) {
        ok('UPDATE and DELETE on the marker are refused by a database trigger, each naming itself');
      } else {
        bad('the marker is not immutable in the database',
          `update=${upd || 'ACCEPTED'} delete=${del || 'ACCEPTED'}`);
      }

      // CONTROL: the same connection can still write elsewhere, so the two refusals above are the
      // trigger refusing and not a broken session or a read-only transaction.
      try {
        await q(`INSERT INTO users (id, email) VALUES ('sv-emp-nw-1','emp1@northwind.invalid')`);
        ok('CONTROL: the same connection writes to another table without complaint — the refusals '
          + 'above are the trigger, not a dead session');
      } catch (e) {
        bad('the control write failed, so the two refusals above prove nothing', e.message);
      }

      // A marker is still there, and it is still the original.
      const after = await q(`SELECT purpose FROM ${SV.MARKER_TABLE}`);
      if (after.rows.length === 1 && /synthetic validation/i.test(after.rows[0].purpose)) {
        ok('and the original marker survived both attempts unchanged');
      } else {
        bad('the marker did not survive intact', JSON.stringify(after.rows));
      }
    }

    // Half-written markers, refused by CHECK constraints rather than by the gate.
    {
      const q = await inDatabase(async (qq) => { await baseShape(qq, { withMarker: false }); });
      await SV.migrateMarker(q);
      const attempts = [
        ['a blank purpose', { purpose: '' }],
        ['a short nonce', { nonce: 'abcd' }],
        ['a non-hex nonce', { nonce: 'z'.repeat(SV.NONCE_BYTES * 2) }],
        ['a blank project id', { projectId: '' }],
        ['a blank environment id', { environmentId: '' }],
      ];
      let refused = 0;
      for (const [label, over] of attempts) {
        try {
          await SV.installMarker(q, { projectId: PINS.projectId, environmentId: ENV_ID,
            databaseServiceId: DB_SERVICE_ID, nonce: NONCE, ...over });
          bad(`a marker with ${label} was accepted`);
        } catch (e) {
          if (/violates check constraint|invalid input/i.test(e.message)) refused += 1;
          else bad(`a marker with ${label} failed for the wrong reason`, e.message);
        }
      }
      if (refused === attempts.length) {
        ok(`all ${attempts.length} half-written markers are refused by named CHECK constraints — a `
          + 'marker whose purpose can be blank is a marker whose purpose means nothing');
      }
      // CONTROL: a well-formed marker is accepted on the same table, so the five refusals are the
      // constraints and not a broken table.
      try {
        await SV.installMarker(q, { projectId: PINS.projectId, environmentId: ENV_ID,
          databaseServiceId: DB_SERVICE_ID, nonce: NONCE });
        ok('CONTROL: a well-formed marker is accepted on that same table');
      } catch (e) {
        bad('the control marker was refused, so the five refusals prove nothing', e.message);
      }
    }

    // ══ 4. THE ACCEPTED SHAPE — the control for everything that follows ═══════
    head('4. the accepted shape (every negative case below is this, with one thing changed)');

    const acceptedShape = async () => inDatabase(async (qq) => { await baseShape(qq); });
    {
      const q = await acceptedShape();
      const r = await gate(q);
      if (r.verdict === SV.VERDICT.SYNTHETIC_VALIDATION) {
        ok(`the gate accepts — ${r.agreed.length} independent conditions agree`);
        for (const a of r.agreed) note(a);
      } else {
        bad('the accepted shape was refused, so every negative case below is meaningless',
          `${r.verdict}: ${r.detail} — ${r.disagreed.join(' | ')}`);
      }
    }

    // ══ 5. ONE THING CHANGED AT A TIME ════════════════════════════════════════
    head('5. each of the six conditions, broken on its own');

    const oneChange = [
      ['the environment id Railway reports', { infra: { environmentId: 'env-some-other-environment' } },
        /environment id does not agree/],
      ['the project id Railway reports', { infra: { projectId: PINS.refuseProjectId } },
        /project id does not agree/],
      ['the database service Railway reports', { infra: { databaseServiceId: 'svc-something-else' } },
        /service id does not agree/],
      ['the credential in use', { credential: 'postgresql://other:REPLACE_ME@some-other-host.invalid:5432/railway' },
        /credential in use is NOT/],
      ['the credential Railway reports', { infra: { databaseUrlDigest: SV.credentialDigest('x') } },
        /credential in use is NOT/],
      ['the environment nonce', { infra: { environmentNonce: crypto.randomBytes(32).toString('hex') } },
        /nonce in the marker is not/],
      ['a missing nonce', { infra: { environmentNonce: null } }, /reported no environment nonce/],
      ['a missing credential', { credential: null }, /credential in use was not supplied/],
      ['no Railway facts at all', { infra: null }, /was not fetched/],
      ['an unprovisioned environment pin', { pins: { environmentId: null } },
        /no verified infrastructure ids pinned/],
      ['an unprovisioned service pin', { pins: { databaseServiceId: null } },
        /no verified infrastructure ids pinned/],
    ];
    for (const [label, over, expect] of oneChange) {
      const q = await acceptedShape();
      const r = await gate(q, over);
      const said = [r.detail, ...r.disagreed].join(' | ');
      if (r.verdict !== SV.VERDICT.SYNTHETIC_VALIDATION && expect.test(said)) {
        ok(`changing ${label} refuses, and names that condition`);
      } else {
        bad(`changing ${label} did not refuse for the stated reason`, `${r.verdict}: ${said}`);
      }
    }

    // Marker copying, stated as its own case because it is the attack the design is built against:
    // the marker is a byte-perfect copy of a real one, and the database it now sits in is reached by
    // a different credential.
    {
      const q = await acceptedShape();
      const r = await gate(q, { credential: 'postgresql://sv:REPLACE_ME@a-different-database.invalid:5432/railway' });
      if (r.verdict === SV.VERDICT.REFUSED
          && r.disagreed.some((d) => /credential in use is NOT/.test(d))) {
        ok('MARKER COPYING: an exact copy of a valid marker, in a database reached by a different '
          + 'credential, is refused — the marker travels with a dump and the credential does not');
      } else {
        bad('a copied marker in another database was not refused', `${r.verdict}: ${r.detail}`);
      }
    }

    // ══ 6. THE SYNTHETIC-DATA RULES ═══════════════════════════════════════════
    head('6. synthetic data: every record declared, nothing imported');

    const dataCases = [
      ['a user at a non-reserved domain',
        `INSERT INTO users (id, email) VALUES ('sv-x','someone@example.com')`,
        /not at a reserved domain/],
      ['a user at the company\'s real domain',
        `INSERT INTO users (id, email) VALUES ('sv-y','naren@abiozen.com')`,
        /not at a reserved domain/],
      ['a company not marked synthetic',
        `INSERT INTO companies (id, is_synthetic) VALUES ('co-abiozen', FALSE)`,
        /not marked synthetic/],
      ['a company whose synthetic flag is null',
        `INSERT INTO companies (id, is_synthetic) VALUES ('co-null', NULL)`,
        /not marked synthetic/],
      ['one order', `INSERT INTO orders (id) VALUES ('o-1')`, /must hold nothing/],
      ['one logged email', `INSERT INTO email_log (id) VALUES ('e-1')`, /must hold nothing/],
      ['one outreach send', `INSERT INTO outreach_sends (id) VALUES ('s-1')`, /must hold nothing/],
      ['one supplier record', `INSERT INTO suppliers (id) VALUES ('sup-1')`, /must hold nothing/],
    ];
    for (const [label, sql, expect] of dataCases) {
      const q = await inDatabase(async (qq) => { await baseShape(qq); await qq(sql); });
      const r = await gate(q);
      const said = [r.detail, ...r.disagreed].join(' | ');
      if (r.verdict === SV.VERDICT.REFUSED && expect.test(said)) ok(`${label} refuses the database`);
      else bad(`${label} did not refuse for the stated reason`, `${r.verdict}: ${said}`);
    }

    // An undeclared row in a table that is neither configuration nor operational: the
    // "reject unclassified or imported records" rule, which a domain check cannot reach.
    {
      const q = await inDatabase(async (qq) => {
        await baseShape(qq);
        await qq(`CREATE TABLE quarterly_plans (id TEXT PRIMARY KEY, label TEXT)`);
        await qq(`INSERT INTO quarterly_plans (id, label) VALUES ('qp-imported','from somewhere')`);
      });
      const r = await gate(q);
      if (r.verdict === SV.VERDICT.REFUSED
          && r.disagreed.some((d) => /neither declared fixtures nor declared configuration/.test(d))) {
        ok('UNEXPECTED TABLE: rows in a table that is neither a declared fixture holder nor declared '
          + 'configuration are unclassified, and unclassified refuses');
      } else {
        bad('an unclassified table did not refuse', `${r.verdict}: ${r.disagreed.join(' | ')}`);
      }
    }

    // An address appearing in a configuration list that promised it held none. The configuration
    // allowlist is the one place this design trusts the chain, so it is checked at runtime.
    {
      const q = await inDatabase(async (qq) => {
        await baseShape(qq);
        await qq(`CREATE TABLE integrations (id TEXT PRIMARY KEY, name TEXT, type TEXT, status TEXT)`);
        await qq(`INSERT INTO integrations (id, name) VALUES ('i-1','contact: ops@realvendor.com')`);
      });
      const r = await gate(q);
      if (r.verdict === SV.VERDICT.REFUSED
          && r.disagreed.some((d) => /configuration column\(s\) now contain an address/.test(d))) {
        ok('a declared configuration list that acquires an address refuses — the allowlist is '
          + 'checked at runtime, not trusted from a comment');
      } else {
        bad('an address in a configuration list did not refuse', r.disagreed.join(' | '));
      }
    }

    // ══ 7. UNREADABLE SCHEMA, AND INCOMPLETE MIGRATION ════════════════════════
    head('7. unreadable schema and incomplete migration are refusals, not permission');

    {
      const q = await acceptedShape();
      const throwing = (sql, params) => {
        if (/pg_tables/.test(sql)) throw new Error('permission denied for relation pg_tables');
        return q(sql, params);
      };
      const r = await gate(throwing);
      if (r.verdict === SV.VERDICT.CANNOT_TELL) {
        ok('a schema that cannot be read is cannot_tell — nothing is concluded, which is a refusal');
      } else {
        bad('an unreadable schema did not produce cannot_tell', `${r.verdict}: ${r.detail}`);
      }
    }
    {
      // The marker table exists but the tables the synthetic rules judge do not: a migration that
      // stopped halfway.
      const q = await inDatabase(async (qq) => {
        await require('../src/lib/autonomy').migrateAutonomy(qq);
        await SV.migrateMarker(qq);
        await SV.installMarker(qq, { projectId: PINS.projectId, environmentId: ENV_ID,
          databaseServiceId: DB_SERVICE_ID, nonce: NONCE });
      });
      const r = await gate(q);
      if (r.verdict === SV.VERDICT.CANNOT_TELL || r.verdict === SV.VERDICT.REFUSED) {
        ok(`an incomplete migration is refused (${r.verdict}) rather than read as a clean, empty `
          + 'validation database');
      } else {
        bad('an incomplete migration was accepted', `${r.verdict}: ${r.detail}`);
      }
    }

    // ══ 8. IDEMPOTENCE ════════════════════════════════════════════════════════
    head('8. the marker migration is idempotent and the marker survives it');

    {
      const q = await acceptedShape();
      await SV.migrateMarker(q);
      await SV.migrateMarker(q);
      const rows = await q(`SELECT environment_nonce FROM ${SV.MARKER_TABLE}`);
      const r = await gate(q);
      const trig = await q(
        `SELECT COUNT(*)::int AS n FROM pg_trigger
          WHERE tgrelid = '${SV.MARKER_TABLE}'::regclass AND NOT tgisinternal`);
      if (rows.rows.length === 1 && rows.rows[0].environment_nonce === NONCE
          && r.verdict === SV.VERDICT.SYNTHETIC_VALIDATION && trig.rows[0].n === 1) {
        ok('three applications leave one marker row, one immutability trigger, and an accepted gate');
      } else {
        bad('re-applying the marker migration changed something',
          `rows=${rows.rows.length} triggers=${trig.rows[0].n} verdict=${r.verdict}`);
      }
    }

    // ══ 9. AUTHORIZED ENTRYPOINTS ═════════════════════════════════════════════
    head('9. only declared entrypoints may accept the verdict');

    {
      const q = await acceptedShape();
      const good = await SV.assertSyntheticValidationDatabase(q, {
        log: () => {}, entrypoint: ENTRY, pins: PINNED, infra: INFRA, credential: CREDENTIAL });
      const bogus = await SV.assertSyntheticValidationDatabase(q, {
        log: () => {}, entrypoint: 'scripts/something-else.js',
        pins: PINNED, infra: INFRA, credential: CREDENTIAL });
      const none = await SV.assertSyntheticValidationDatabase(q, {
        log: () => {}, pins: PINNED, infra: INFRA, credential: CREDENTIAL });
      if (good.ok && !bogus.ok && !none.ok) {
        ok(`a declared entrypoint is accepted; an undeclared one and a missing one are both refused `
          + `(${SV.AUTHORIZED_ENTRYPOINTS.length} entrypoints declared)`);
      } else {
        bad('the entrypoint gate does not discriminate',
          `declared=${good.ok} undeclared=${bogus.ok} missing=${none.ok}`);
      }
      // And the entrypoints named must exist, or the list is decoration. Scripts not yet written are
      // reported, not failed — this check runs before they are committed.
      const missing = SV.AUTHORIZED_ENTRYPOINTS
        .filter((e) => !fs.existsSync(path.join(ROOT, e)));
      if (!missing.length) ok('every declared entrypoint exists in the repository');
      else note(`${missing.length} declared entrypoint(s) not yet written: ${missing.join(', ')}`);
    }

    // ══ 10. NO PRODUCTION CREDENTIALS, NO DEPLOYMENT TRIGGERS ═════════════════
    head('10. no production credentials and no production deployment trigger');

    {
      // The negative pin has to be RIGHT, because a wrong one fails open. This is the test the
      // comment in sv-pins.js refers to: the first draft of that value had an invented tail.
      const usage = fs.readFileSync(path.join(ROOT, 'scripts/railway-dev-usage-report.js'), 'utf8');
      const m = usage.match(/PRODUCTION_PROJECT\s*=\s*'([0-9a-f-]+)'/);
      if (m && m[1] === PINS.refuseProjectId) {
        ok('the production project id pinned negatively in sv-pins.js is the same value '
          + 'railway-dev-usage-report.js refuses — two files, one id, asserted equal');
      } else {
        bad('the negatively pinned production project id does not match the usage report\'s',
          m ? 'the two files disagree' : 'the usage report\'s constant could not be found');
      }
      if (PINS.projectId !== PINS.refuseProjectId) {
        ok('and the development project id is not the production one');
      } else {
        bad('the development and production project ids are the same value');
      }

      // No module in this design may read a Railway token, and none may name a production host.
      for (const f of ['scripts/lib/sv-identity.js', 'scripts/lib/sv-fixtures.js',
        'scripts/lib/sv-pins.js']) {
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
          .replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
        const sins = [];
        if (/RAILWAY_TOKEN|RAILWAY_API_TOKEN/.test(src)) sins.push('reads a Railway token');
        if (/process\.env/.test(src)) sins.push('reads process.env');
        if (/playbookos-production|up\.railway\.app/.test(src)) sins.push('names a production host');
        if (!sins.length) {
          ok(`${path.basename(f)} reads no token, no environment variable and names no production `
            + 'host — the Railway facts arrive as an argument, which is what makes them testable');
        } else {
          bad(`${path.basename(f)} ${sins.join(' and ')}`);
        }
      }
    }

    // ══ 11. NO TRANSPORT ══════════════════════════════════════════════════════
    head('11. none of these modules can send anything');

    {
      for (const f of ['scripts/lib/sv-identity.js', 'scripts/lib/sv-fixtures.js']) {
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
          .replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
        const sins = [];
        for (const [re, what] of [
          [/require\(['"][^'"]*mailer/, 'requires the mailer'],
          [/require\(['"][^'"]*whatsapp/, 'requires WhatsApp'],
          [/\bfetch\s*\(|require\(['"]https?['"]\)|axios/, 'makes an HTTP request'],
          [/sendEmail|sendMail|sendWhatsApp/, 'calls a send function'],
        ]) if (re.test(src)) sins.push(what);
        if (!sins.length) ok(`${path.basename(f)} has no transport of any kind`);
        else bad(`${path.basename(f)} ${sins.join(' and ')}`);
      }
    }

    // ══ 12. SANITIZE REFUSES WITHOUT THE PROVISIONING CONFIRMATION ════════════
    head('12. sanitize() cannot be reached by accident');

    {
      const q = await acceptedShape();
      let refused = null;
      try { await FIX.sanitize(q, {}); } catch (e) { refused = e.message; }
      if (refused && /explicit provisioning confirmation/.test(refused)) {
        ok('sanitize() refuses without the explicit provisioning confirmation — it deletes from '
          + 'users and companies, and must not be reachable by a require-and-call');
      } else {
        bad('sanitize() ran without confirmation', refused || 'it returned normally');
      }
      // CONTROL: with the confirmation it runs, and on this clean shape it removes nothing.
      const rep = await FIX.sanitize(q, { confirmed: 'synthetic-validation-provisioning' });
      const removed = rep.removed.reduce((s, r) => s + r.count, 0);
      if (removed === 0 && !rep.refusals.length) {
        ok('CONTROL: with the confirmation it runs, and on an already-clean database it removes '
          + 'nothing — so the refusal above was the guard, not a broken function');
      } else {
        bad('sanitize removed rows from an already-clean database',
          `${removed} row(s): ${rep.removed.map((r) => r.table).join(', ')}`);
      }
      const still = await gate(q);
      if (still.verdict === SV.VERDICT.SYNTHETIC_VALIDATION) {
        ok('and the database is still accepted afterwards — sanitize does not remove fixtures');
      } else {
        bad('sanitize broke an accepted database', `${still.verdict}: ${still.disagreed.join(' | ')}`);
      }
    }

    // ══ 13. CLASSIFICATION WITHDRAWN DURING EXECUTION ═════════════════════════
    head('13. synthetic classification withdrawn mid-execution');

    {
      const q = await acceptedShape();
      const before = await gate(q);
      await q(`UPDATE companies SET is_synthetic = FALSE WHERE id = 'sv-co-northwind'`);
      const during = await gate(q);
      await q(`UPDATE companies SET is_synthetic = TRUE WHERE id = 'sv-co-northwind'`);
      const after = await gate(q);
      if (before.verdict === SV.VERDICT.SYNTHETIC_VALIDATION
          && during.verdict === SV.VERDICT.REFUSED
          && after.verdict === SV.VERDICT.SYNTHETIC_VALIDATION) {
        ok('withdrawing a company\'s synthetic classification refuses the environment at the next '
          + 'check, and restoring it restores acceptance — the gate is evaluated continuously, not '
          + 'remembered from provisioning');
      } else {
        bad('the gate did not follow the classification',
          `before=${before.verdict} during=${during.verdict} after=${after.verdict}`);
      }
    }

    // ══ 13b. THE ARTIFACT GATE ════════════════════════════════════════════════
    head('13b. a schema artifact is accepted only if it is still the one that was verified');

    {
      const ART = require('./lib/sv-artifact');
      const DECL = { declaredConfigurationTables: FIX.RETAINED_CONFIGURATION.map((c) => c.table) };
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-art-'));
      const build = (over = {}) => {
        const d = fs.mkdtempSync(path.join(tmp, 'a-'));
        const schema = over.schema !== undefined ? over.schema : 'CREATE TABLE t (id TEXT);\n';
        const config = over.config !== undefined ? over.config
          : JSON.stringify({ integrations: [{ id: 'i-1', name: 'Something' }] });
        fs.writeFileSync(path.join(d, 'schema.sql'), schema);
        fs.writeFileSync(path.join(d, 'configuration.json'), config);
        const m = {
          builtAt: new Date().toISOString(), builtFromCommit: 'deadbee', tables: 1,
          schemaSha256: ART.sha256(path.join(d, 'schema.sql')),
          configurationSha256: ART.sha256(path.join(d, 'configuration.json')),
          verified: true,
          ...(over.manifest || {}),
        };
        fs.writeFileSync(path.join(d, 'MANIFEST.json'), JSON.stringify(m));
        if (over.after) over.after(d);
        return d;
      };

      // POSITIVE CONTROL FIRST. The nine refusals below mean nothing without it: a verifier that
      // refuses everything passes every negative case and is useless — the same trap §4 caught for
      // the identity gate on this file's first run.
      const good = ART.verifyArtifact(build(), DECL);
      if (good.ok) ok('CONTROL: a well-formed artifact is accepted');
      else bad('the control artifact was refused, so every case below is meaningless', good.reason);

      const cases = [
        ['no directory at all', () => ART.verifyArtifact(null, DECL), /no artifact directory/],
        ['a missing schema.sql',
          () => ART.verifyArtifact(build({ after: (d) => fs.rmSync(path.join(d, 'schema.sql')) }), DECL),
          /incomplete: schema\.sql is missing/],
        ['a missing manifest',
          () => ART.verifyArtifact(build({ after: (d) => fs.rmSync(path.join(d, 'MANIFEST.json')) }), DECL),
          /incomplete: MANIFEST\.json is missing/],
        ['an unparseable manifest',
          () => ART.verifyArtifact(build({ after: (d) => fs.writeFileSync(path.join(d, 'MANIFEST.json'), '{nope') }), DECL),
          /manifest could not be parsed/],
        ['a manifest that says the build FAILED',
          () => ART.verifyArtifact(build({ manifest: { verified: false } }), DECL),
          /says it is NOT verified/],
        ['a manifest with no digest',
          () => ART.verifyArtifact(build({ manifest: { schemaSha256: null } }), DECL),
          /records no schemaSha256/],
        ['schema.sql edited after verification',
          () => ART.verifyArtifact(build({ after: (d) => fs.appendFileSync(path.join(d, 'schema.sql'), 'DROP TABLE t;\n') }), DECL),
          /schema\.sql does not match the digest/],
        ['configuration.json edited after verification',
          () => ART.verifyArtifact(build({ after: (d) => fs.appendFileSync(path.join(d, 'configuration.json'), ' ') }), DECL),
          /configuration\.json does not match the digest/],
        ['an undeclared configuration table',
          () => ART.verifyArtifact(build({ config: JSON.stringify({ orders: [{ id: 'o-1' }] }) }), DECL),
          /undeclared table\(s\): orders/],
      ];
      for (const [label, run, expect] of cases) {
        const r = run();
        if (!r.ok && expect.test(r.reason || '')) ok(`${label} is refused, and named`);
        else bad(`${label} was not refused for the stated reason`, r.ok ? 'ACCEPTED' : r.reason);
      }

      // ── THE CASE THE OWNER NAMED ───────────────────────────────────────────
      //
      // Owner directive 2026-11-29 (third), point 2: *"A rewritten artifact and rewritten manifest
      // must not be accepted merely because their digests agree."*
      //
      // I reported this hole in my own gate and the directive closed it. Here is the attack, twice:
      // rewrite `schema.sql`, recompute its digest, write that into `MANIFEST.json`. The artifact is
      // then perfectly self-consistent — and must still be refused, because a COMMITTED approval
      // record holds the digests of the bytes somebody actually reviewed.
      const rewrite = (d) => {
        fs.writeFileSync(path.join(d, 'schema.sql'), 'CREATE TABLE u (id TEXT);\nDROP TABLE t;\n');
        const m = JSON.parse(fs.readFileSync(path.join(d, 'MANIFEST.json'), 'utf8'));
        m.schemaSha256 = ART.sha256(path.join(d, 'schema.sql'));
        fs.writeFileSync(path.join(d, 'MANIFEST.json'), JSON.stringify(m));
      };

      // Without an approval record, self-consistency IS all there is — stated so the contrast is
      // on the record rather than implied.
      const selfOnly = build({ after: rewrite });
      const c1 = ART.verifyArtifact(selfOnly, DECL);
      if (c1.ok) {
        note('a rewritten artifact with a rewritten manifest passes the manifest-only check — '
          + 'which is why the manifest alone was never enough');
      } else {
        bad('the manifest-only check refused a self-consistent artifact', c1.reason);
      }

      // With one, it is refused. POSITIVE CONTROL FIRST: the artifact the record was written for
      // is accepted, so the refusal below is the record disagreeing and not the check being broken.
      const honest = build();
      const record = {
        schemaSha256: ART.sha256(path.join(honest, 'schema.sql')),
        configurationSha256: ART.sha256(path.join(honest, 'configuration.json')),
        builtFromCommit: 'deadbee',
      };
      const good2 = ART.verifyArtifact(honest,
        { ...DECL, approval: record, requireApproval: true });
      if (good2.ok) ok('CONTROL: the artifact the committed record approves is accepted');
      else bad('the approved artifact was refused, so the refusal below proves nothing', good2.reason);

      const tampered = build({ after: rewrite });
      const c2 = ART.verifyArtifact(tampered,
        { ...DECL, approval: record, requireApproval: true });
      if (!c2.ok && /COMMITTED approval record/.test(c2.reason || '')) {
        ok('a rewritten artifact with a rewritten manifest is REFUSED against the committed '
          + 'approval record — self-consistency is not approval, and changing the record is a '
          + 'commit rather than a file write');
      } else {
        bad('a self-consistent rewrite was accepted against the approval record',
          c2.ok ? 'ACCEPTED' : c2.reason);
      }

      // And a missing record is a refusal, not a downgrade to the weaker check.
      const noRec = ART.verifyArtifact(build(), { ...DECL, requireApproval: true });
      if (!noRec.ok && /no approval record was supplied/.test(noRec.reason || '')) {
        ok('a missing approval record refuses outright rather than falling back to the '
          + 'manifest-only check');
      } else {
        bad('a missing approval record did not refuse', noRec.ok ? 'ACCEPTED' : noRec.reason);
      }

      // A record that approves a DIFFERENT commit than the artifact claims.
      const wrongCommit = ART.verifyArtifact(honest,
        { ...DECL, approval: { ...record, builtFromCommit: 'f00dfeed' }, requireApproval: true });
      if (!wrongCommit.ok && /approves an artifact built from/.test(wrongCommit.reason || '')) {
        ok('a record approving a different commit than the artifact claims is refused');
      } else {
        bad('a provenance mismatch was accepted', wrongCommit.ok ? 'ACCEPTED' : wrongCommit.reason);
      }

      // ── AND THE RECORD MUST NAME A COMMIT THAT EXISTS ─────────────────────
      //
      // `readApproval` is the other half of "reviewed source commit": a record naming a commit
      // nobody has ever seen approves nothing. The git lookup is injected so this needs no
      // repository of its own.
      //
      // ── WHY THE FIXTURE CARRIES A `.git` DIRECTORY ───────────────────────
      //
      // `readApproval` separates two refusals that must never be confused: "there is no history to
      // look in" (tolerable only for a deployed tree anchored before upload) and "I looked, and
      // that commit is not there" (the forged-record case, which nothing may tolerate). It tells
      // them apart by whether `.git` is present, NOT by the lookup's error — because an injected
      // exec that throws for everything throws for the repository probe too.
      //
      // This case asserts the SECOND refusal, so the fixture must look like a repository. Without
      // the directory below the throwing exec landed in the first branch, and the check reported
      // the forged-record boundary broken when the boundary was intact and the fixture was wrong.
      {
        const fixtures = fs.mkdtempSync(path.join(tmp, 'g-'));
        fs.mkdirSync(path.join(fixtures, 'docs/office'), { recursive: true });
        fs.mkdirSync(path.join(fixtures, '.git'), { recursive: true });
        const write = (obj) => fs.writeFileSync(
          path.join(fixtures, ART.APPROVAL_PATH), JSON.stringify(obj));

        write({ ...record });
        const real = ART.readApproval(fixtures, { exec: () => '' });
        if (real.ok) ok('CONTROL: a record whose commit resolves is accepted');
        else bad('a resolvable commit was refused', real.reason);

        const ghost = ART.readApproval(fixtures,
          { exec: () => { throw new Error('fatal: Not a valid object name'); } });
        if (!ghost.ok && /not a commit in this repository/.test(ghost.reason || '')) {
          ok('a record naming a commit that is not in this repository is refused');
        } else {
          bad('a record naming a nonexistent commit was accepted', ghost.ok ? 'ACCEPTED' : ghost.reason);
        }

        // ── THE DEPLOYED CASE, BOTH WAYS ─────────────────────────────────
        //
        // An uploaded tree carries no git history, which is why `sv-provision.js` passes
        // `allowUnverifiedCommit` — and why that flag has to be the ONLY thing that reaches this
        // branch. Asserted in both directions, because a flag that is accepted everywhere and a
        // flag that is accepted nowhere both look like "it works" from one side.
        {
          const noRepo = fs.mkdtempSync(path.join(tmp, 'n-'));
          fs.mkdirSync(path.join(noRepo, 'docs/office'), { recursive: true });
          fs.writeFileSync(path.join(noRepo, ART.APPROVAL_PATH), JSON.stringify(record));
          const thrower = () => { throw new Error('fatal: not a git repository'); };

          const strict = ART.readApproval(noRepo, { exec: thrower });
          if (!strict.ok && /no git repository/.test(strict.reason || '')) {
            ok('a tree with no git history is refused by default, and says so by name');
          } else {
            bad('a tree with no git history was accepted without the flag',
              strict.ok ? 'ACCEPTED' : strict.reason);
          }

          // ── THE FLAG ALONE MUST NOT BE A BYPASS ────────────────────────
          //
          // Owner point 2, 2026-11-29: *"The allowUnverifiedCommit option must not become a
          // production or synthetic-validation runtime bypass. Where Git history is unavailable in
          // the deployed artifact, require independently trusted build provenance."*
          //
          // The provenance is two service variables — outside the upload, so a rewritten tarball
          // cannot rewrite them. Every way of failing to supply them is asserted, because an
          // attestation that is skipped when absent is not an attestation, and this repository has
          // shipped that exact defect twice: a monitor pin that passed on a missing field, and this
          // flag standing in for a check nobody could perform.
          const bare = ART.readApproval(noRepo, { exec: thrower, allowUnverifiedCommit: true });
          if (!bare.ok && /trusted provenance is required/.test(bare.reason || '')) {
            ok('allowUnverifiedCommit WITHOUT out-of-tree provenance is refused — the flag is not '
              + 'a bypass on its own');
          } else {
            bad('allowUnverifiedCommit was accepted with no attestation at all',
              bare.ok ? 'ACCEPTED' : bare.reason);
          }

          const attest = {
            measuredArtifact: 'a'.repeat(64),
            expectedArtifact: 'a'.repeat(64),
            commit: record.builtFromCommit,
          };

          const drifted = ART.readApproval(noRepo, { exec: thrower, allowUnverifiedCommit: true,
            attestation: { ...attest, measuredArtifact: 'b'.repeat(64) } });
          if (!drifted.ok && /is not the digest recorded/.test(drifted.reason || '')) {
            ok('a measured digest that disagrees with the platform\'s record is refused — this is '
              + 'the rewritten-upload case, and the tree cannot change the record');
          } else {
            bad('a rewritten tree was accepted', drifted.ok ? 'ACCEPTED' : drifted.reason);
          }

          const mislabelled = ART.readApproval(noRepo, { exec: thrower, allowUnverifiedCommit: true,
            attestation: { ...attest, commit: 'f'.repeat(40) } });
          if (!mislabelled.ok && /is labelled/.test(mislabelled.reason || '')) {
            ok('a deployed commit label that disagrees with the approval record is refused');
          } else {
            bad('a mislabelled deployment was accepted',
              mislabelled.ok ? 'ACCEPTED' : mislabelled.reason);
          }

          const deployed = ART.readApproval(noRepo,
            { exec: thrower, allowUnverifiedCommit: true, attestation: attest });
          if (deployed.ok && deployed.commitVerified === false && deployed.attested === true) {
            ok('CONTROL: the deployed path is accepted when the out-of-tree attestation agrees, and '
              + 'reports commitVerified=false with attested=true rather than claiming a '
              + 'verification it did not do');
          } else {
            bad('the attested deployed path was refused',
              deployed.reason || `commitVerified=${deployed.commitVerified} attested=${deployed.attested}`);
          }

          // The one place the attestation may be waived is the PRE-UPLOAD path, where the real
          // commit check is enforced instead and is strictly stronger. Asserted so that waiver
          // cannot quietly widen.
          const waived = ART.readApproval(noRepo,
            { exec: thrower, allowUnverifiedCommit: true, requireAttestation: false });
          if (waived.ok && waived.attested === false) {
            ok('requireAttestation:false still reports attested=false, so a waived check can never '
              + 'be read as a passed one');
          } else {
            bad('the waiver misreports its own strength', JSON.stringify(waived).slice(0, 160));
          }

          // And the flag must NOT rescue the forged-record case: repository present, commit absent.
          fs.mkdirSync(path.join(noRepo, '.git'), { recursive: true });
          const forgedWithFlag = ART.readApproval(noRepo,
            { exec: thrower, allowUnverifiedCommit: true });
          if (!forgedWithFlag.ok && /not a commit in this repository/.test(forgedWithFlag.reason || '')) {
            ok('allowUnverifiedCommit does not rescue a record naming a commit the repository '
              + 'does not have — the flag tolerates absent history, never a forged record');
          } else {
            bad('allowUnverifiedCommit accepted a forged record',
              forgedWithFlag.ok ? 'ACCEPTED' : forgedWithFlag.reason);
          }
        }

        fs.rmSync(path.join(fixtures, ART.APPROVAL_PATH));
        const absent = ART.readApproval(fixtures, { exec: () => '' });
        if (!absent.ok && /does not exist/.test(absent.reason || '')) {
          ok('and an absent approval record is refused by name');
        } else {
          bad('an absent approval record was accepted');
        }
      }

      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // ══ 14. THE FULL CHAIN, ONCE ══════════════════════════════════════════════
    head('14. the real migration chain: refused before sanitizing, accepted after');

    {
      await admin.query(`CREATE DATABASE svchain`);
      const childOut = (() => {
        try {
          return execFileSync(process.execPath, [__filename, '--chain-child'], {
            env: {
              PATH: process.env.PATH,
              NODE_ENV: 'test',
              DATABASE_URL: url.replace('/postgres?', '/svchain?'),
              JWT_SECRET: 'sv-identity-check',
              ADMIN_EMAIL: 'sv-bootstrap@synthetic-validation.invalid',
              ADMIN_PASSWORD: `a-${crypto.randomBytes(16).toString('hex')}`,
              WORKER_SECRET_SEAL_KEY: crypto.randomBytes(32).toString('hex'),
              SV_TEST_ENV_ID: ENV_ID,
              SV_TEST_SERVICE_ID: DB_SERVICE_ID,
              SV_TEST_NONCE: NONCE,
              SV_TEST_CREDENTIAL: CREDENTIAL,
            },
            encoding: 'utf8',
            maxBuffer: 64 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
        } catch (e) {
          return `{"error":${JSON.stringify(String((e.stderr || e.message || '').slice(-600)))}}`;
        }
      })();
      const line = childOut.trim().split('\n').filter((l) => l.startsWith('{')).pop();
      let res = {};
      try { res = JSON.parse(line || '{}'); } catch { res = { error: 'the child produced no result' }; }

      if (res.error) {
        bad('the full-chain case did not run', res.error);
      } else {
        if (res.beforeVerdict === SV.VERDICT.REFUSED && res.beforeUnclassified > 0) {
          ok(`the migrated-but-unsanitized database is REFUSED — ${res.beforeUnclassified} table(s) `
            + 'hold rows the chain created that are neither declared fixtures nor declared '
            + 'configuration. This is the real incomplete-provisioning case, and the reason a '
            + 'reserved-domain rule alone was not enough.');
        } else {
          bad('the migrated-but-unsanitized database was not refused as unclassified',
            `${res.beforeVerdict}: ${res.beforeDisagreed}`);
        }
        const expectSanitized = ['users', 'companies', 'targets', 'milestones', 'partners'];
        const got = (res.sanitized || []).map((s) => s.table);
        const miss = expectSanitized.filter((t) => !got.includes(t));
        if (!miss.length) {
          ok(`sanitize removed the chain's real-world rows from all ${got.length} tables it names, `
            + `including the real company, the real revenue plan and the named employee `
            + `(${res.sanitizedRows} rows)`);
        } else {
          bad(`sanitize did not touch ${miss.join(', ')}`, `it reported: ${got.join(', ')}`);
        }
        if (res.afterVerdict === SV.VERDICT.SYNTHETIC_VALIDATION) {
          ok(`after sanitizing, installing the marker and loading the declared fixtures, the gate `
            + `ACCEPTS the real migrated schema — ${res.afterTables} tables, ${res.afterAgreed} `
            + 'conditions agreeing');
        } else {
          bad('the real migrated and provisioned schema was not accepted',
            `${res.afterVerdict}: ${res.afterDisagreed}`);
        }
        if (res.isolation === 'ok') {
          ok('one synthetic company cannot assign work to the other\'s employee — refused '
            + '`not_a_member` at the scoped accessor, with a same-company positive control that '
            + 'lands first');
          if (res.isolationNote) note(res.isolationNote);
        } else if (res.isolation) {
          bad('cross-company isolation did not hold on the real schema', res.isolation);
        }
      }
    }

    // ── VERDICT ──────────────────────────────────────────────────────────────
    for (const p of pools) await p.end().catch(() => {});
    await admin.end().catch(() => {});
    console.log(`\n  ${fail ? 'BOUNDARY BROKEN' : 'EVERY BOUNDARY HOLDS'} — ${pass} passed, `
      + `${fail} failed\n`);
    process.exit(fail ? 1 : 0);
  })().catch((e) => {
    console.error(`\n  the check itself failed: ${e && e.stack ? e.stack : e}\n`);
    process.exit(1);
  }).finally(() => { try { stopTemp(); } catch { /* best effort */ } });
}
