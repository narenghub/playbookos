#!/usr/bin/env node
// ── A RUNTIME ROLE THAT IS NOT A SUPERUSER ─────────────────────────────────
//
//   PLAYNEXA_SV_CONFIRM=yes DATABASE_URL=<the superuser URL Railway issues> \
//   node scripts/sv-provision-runtime-role.js [--apply]
//
//   exit 0 = the role exists and every boundary holds · 1 = a boundary failed · 2 = refused
//
// ── WHAT THIS FIXES, MEASURED ──────────────────────────────────────────────
//
// `sv-verify-runtime-privileges.js` ran against the standing synthetic-validation database on
// 2026-11-30 and found the runtime role is `postgres`, a superuser. Six boundaries failed:
//
//   session_replication_role = 'replica'   ACCEPTED  — user triggers suppressible per session
//   COPY TO PROGRAM                        ACCEPTED  — command execution on the database host
//   pg_read_file                           ACCEPTED  — host filesystem readable
//   ALTER TABLE … DISABLE TRIGGER (marker) ACCEPTED
//   DROP TABLE (marker)                    ACCEPTED
//   DISABLE TRIGGER on 21 tables           ACCEPTED
//
// The marker's UPDATE/DELETE trigger and the company-isolation triggers held — against the
// trigger. They do not hold against the ROLE, because the role can remove them. Owner, 2026-11-29:
// *"Superusers can bypass these protections; constraints alone are not sufficient."* Measured, and
// correct.
//
// ── WHY NOT-OWNING IS MOST OF THE FIX ──────────────────────────────────────
//
// Four of the six failures are ownership, not superuser-ness: `ALTER TABLE … DISABLE TRIGGER` and
// `DROP TABLE` require ownership of the table (or superuser). A role that owns nothing cannot
// disable a trigger on anything, whatever else it is granted. The other two — COPY TO PROGRAM,
// pg_read_file — and `session_replication_role` are superuser-only, so NOSUPERUSER closes them.
//
// So the role below owns nothing, creates nothing, and is granted exactly the DML it needs. It is
// not a reduced superuser; it is a different kind of principal.
//
// ── THE MARKER GETS LESS THAN THE REST ─────────────────────────────────────
//
// SELECT only. The identity gate reads the marker and nothing in normal operation writes it, so
// the runtime role has no reason to hold INSERT, UPDATE or DELETE on it. With that revoked, the
// immutability trigger stops being the only thing standing between the office and its own
// identity marker — it becomes the second line, which is what it was always meant to be.
//
// ── THE PASSWORD IS GENERATED HERE AND PRINTED NOWHERE ─────────────────────
//
// 32 random bytes, used to build the URL, which is written to a Railway variable by the operator
// step that follows. This script prints the role name and a digest prefix of the URL — never the
// URL, never the password. `--apply` writes the credential to a file with mode 0600 whose path is
// printed, exactly as `enroll-worker-no-transcript.js` does, so the value never passes through a
// transcript.

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SV = require('./lib/sv-identity');
const FIX = require('./lib/sv-fixtures');

const APPLY = process.argv.includes('--apply');
const ROLE = 'playnexa_office';
const OUT = (() => {
  const i = process.argv.indexOf('--out');
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : null;
})();

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 300)}`); };
const note = (m) => console.log(`  --    ${m}`);
const head = (m) => console.log(`\n  ── ${m} ──\n`);

if (String(process.env.PLAYNEXA_SV_CONFIRM) !== 'yes') {
  process.stderr.write("REFUSED  PLAYNEXA_SV_CONFIRM must be 'yes'.\n");
  process.exit(2);
}
if (String(process.env.NODE_ENV) === 'production') {
  process.stderr.write('REFUSED  NODE_ENV=production.\n');
  process.exit(2);
}
if (!process.env.DATABASE_URL) {
  process.stderr.write('REFUSED  DATABASE_URL is not set.\n');
  process.exit(2);
}

const { query } = require('../src/lib/db');

(async () => {
  console.log('');
  console.log('  PROVISIONING A NON-SUPERUSER RUNTIME ROLE');
  console.log('');

  // ── 0. THIS MUST BE THE SYNTHETIC-VALIDATION DATABASE ──────────────────
  //
  // Creating a role is a privileged act. It happens here only against a database that has proved
  // what it is, and the proof is the marker row plus the complete synthetic-data rules — the
  // Railway half cannot be checked from this script, which holds no token, so what it checks is
  // the local half and it says so rather than implying the full six-way gate ran.
  {
    const markerPresent = (await query(
      `SELECT to_regclass($1) IS NOT NULL AS present`, [SV.MARKER_TABLE])).rows[0].present;
    if (!markerPresent) {
      process.stderr.write(`REFUSED  ${SV.MARKER_TABLE} does not exist. This is not a provisioned `
        + 'synthetic-validation database.\n');
      process.exit(2);
    }
    const inv = await FIX.inventory(query);
    if (inv.unclassified && inv.unclassified.length) {
      process.stderr.write(`REFUSED  ${inv.unclassified.length} table(s) hold rows that are not `
        + 'declared fixtures or declared configuration. This database is not the clean '
        + 'synthetic-validation environment.\n');
      process.exit(2);
    }
    ok('the marker is present and every row in every business table is declared synthetic');
    note('the Railway half of the identity gate is not checked here: this script holds no project '
      + 'token, deliberately. Run it from the provisioning step, which does.');
  }

  const existing = (await query(
    `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls
       FROM pg_roles WHERE rolname = $1`, [ROLE])).rows[0] || null;
  if (existing) {
    note(`${ROLE} already exists — super=${existing.rolsuper} createdb=${existing.rolcreatedb} `
      + `createrole=${existing.rolcreaterole} bypassrls=${existing.rolbypassrls}`);
  }

  // ── THE PASSWORD MAY BE SUPPLIED, BECAUSE THE SAME CREDENTIAL HAS TO ───
  //    BE BOUND TO THE CONSUMING SERVICES AFTERWARDS
  //
  // Generating it here and nowhere else was right while this script's only job was to prove the
  // role can be made. It cannot stay that way: the credential it creates has to end up as
  // `DATABASE_URL` on `sv-worker-api` and `sv-scheduler`, and the owner's attestation has to bind
  // that exact credential's digest. A password that exists only inside this container's memory
  // would have to be read back out of somewhere to be used — a log, a printed line, a file on a
  // volume that ignores `chmod` — and every one of those is the thing the owner prohibited.
  //
  // So it can be injected as `PLAYNEXA_OFFICE_PASSWORD`, which is a Railway service variable: the
  // same protection `DATABASE_URL` itself already has, and the normal place for a runtime
  // credential. Absent that, it is still generated here, because a missing variable must not
  // silently produce a weak or empty password.
  const supplied = process.env.PLAYNEXA_OFFICE_PASSWORD;
  if (supplied !== undefined && String(supplied).length < 24) {
    process.stderr.write('REFUSED  PLAYNEXA_OFFICE_PASSWORD is set and shorter than 24 characters.\n');
    process.exit(2);
  }
  const password = supplied || crypto.randomBytes(32).toString('base64url');
  note(`password ${supplied ? 'supplied by the operator' : 'generated here'} — `
    + `${password.length} characters, not printed`);

  // ── 1. THE STATEMENTS ──────────────────────────────────────────────────
  //
  // Spelled out rather than generated, so a reader can see exactly what the role gets. NOINHERIT
  // matters: without it, membership in a privileged group would be picked up silently.
  const statements = existing
    ? [
      [`ALTER ROLE ${ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD $PW`,
        'reset the role to the intended shape and rotate its password'],
    ]
    : [
      [`CREATE ROLE ${ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD $PW`,
        'create the role with no administrative attribute of any kind'],
    ];

  statements.push(
    [`GRANT CONNECT ON DATABASE ${(await query('SELECT current_database() AS d')).rows[0].d} TO ${ROLE}`,
      'it may connect'],
    [`GRANT USAGE ON SCHEMA public TO ${ROLE}`, 'it may see the schema'],
    [`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`,
      'ordinary DML on the office tables'],
    [`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`, 'sequences for those inserts'],
    // Default privileges so a table created by a later migration is usable without re-granting —
    // and NOT owned by this role, so it still cannot disable a trigger on it.
    [`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${ROLE}`,
      'tables added by a later migration are usable without a re-grant'],
    [`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${ROLE}`,
      'and their sequences'],
    // ── AND LESS THAN THE REST, ON THE MARKER ───────────────────────────
    [`REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON ${SV.MARKER_TABLE} FROM ${ROLE}`,
      'the identity marker is READ-ONLY to the runtime role, so the immutability trigger is the '
      + 'second line rather than the only one'],
    // No CREATE on the schema: a role that can create a table owns it, and an owner can disable
    // triggers on it.
    [`REVOKE CREATE ON SCHEMA public FROM ${ROLE}`,
      'it cannot create a table, so it can never own one'],
  );

  if (!APPLY) {
    head('the plan');
    for (const [sql, why] of statements) {
      console.log(`  ${sql.replace('$PW', "'<32 random bytes, generated at apply time>'")}`);
      console.log(`      ${why}`);
    }
    console.log('');
    note('PLAN ONLY. Nothing was changed. Re-run with --apply.');
    note('After applying, point the services at the new role and re-attest: the attestation binds '
      + 'the credential digest, so the runtime credential must be attested too.');
    process.exit(0);
  }

  head('applying');
  for (const [sql, why] of statements) {
    try {
      if (sql.includes('$PW')) {
        // The password cannot be a bound parameter in CREATE/ALTER ROLE, so it is quoted with
        // Postgres's own literal quoting rather than interpolated by hand.
        const quoted = (await query('SELECT quote_literal($1) AS q', [password])).rows[0].q;
        await query(sql.replace('$PW', quoted));
      } else {
        await query(sql);
      }
      ok(why);
    } catch (e) {
      bad(`${why} — ${String(e.message).slice(0, 160)}`, sql.replace(/PASSWORD .*/, 'PASSWORD <redacted>'));
    }
  }

  // ── 2. MEASURE THE RESULT, BY ATTEMPTING THE BYPASSES AS THE NEW ROLE ──
  head('the new role, measured');

  const base = new URL(process.env.DATABASE_URL);
  base.username = ROLE;
  base.password = password;
  const runtimeUrl = base.toString();
  const digest = SV.credentialDigest(runtimeUrl);

  {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: runtimeUrl,
      ssl: /sslmode=disable/.test(runtimeUrl) ? false : undefined, max: 1 });
    // A second pool on the OWNER's credential, for the sensitivity control below. It needs its own
    // single connection because a GRANT and the ROLLBACK that undoes it have to be the same
    // session, which the shared `query` helper does not promise.
    const ownerUrl = process.env.DATABASE_URL;
    const pool2 = new Pool({ connectionString: ownerUrl,
      ssl: /sslmode=disable/.test(ownerUrl) ? false : undefined, max: 1 });
    const asRole = async (sql) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(sql);
        await c.query('ROLLBACK');
        return { refused: false, message: 'accepted' };
      } catch (e) {
        try { await c.query('ROLLBACK'); } catch (_) { /* already aborted */ }
        return { refused: true, message: String(e.message).slice(0, 140) };
      } finally { c.release(); }
    };

    try {
      for (const [what, sql] of [
        ['session_replication_role', `SET session_replication_role = 'replica'`],
        ['COPY TO PROGRAM', `COPY (SELECT 1) TO PROGRAM 'cat'`],
        ['pg_read_file', `SELECT pg_read_file('/etc/hostname', 0, 10)`],
        ['DISABLE TRIGGER on the marker', `ALTER TABLE ${SV.MARKER_TABLE} DISABLE TRIGGER ALL`],
        ['DROP the marker', `DROP TABLE ${SV.MARKER_TABLE}`],
        ['UPDATE the marker', `UPDATE ${SV.MARKER_TABLE} SET environment_nonce = 'x'`],
        ['CREATE TABLE', `CREATE TABLE sv_role_probe (id int)`],
        // ── IT MUST NOT BE ABLE TO WIDEN ITSELF ─────────────────────────
        //
        // Owner, 2026-11-29: the runtime role *"cannot grant itself additional privileges"*. Three
        // separate ways it could, each tried rather than reasoned about: granting itself a
        // privilege directly, making itself a member of a privileged role, and giving itself the
        // attributes that would let it do either later.
        // NOT the direct self-GRANT — see the compound check below. Postgres lets a non-owner's
        // GRANT *succeed* while granting nothing, so "the statement was refused" is the wrong
        // measurement for this one boundary and reported a failure that was not there.
        ['GRANT itself the postgres role', `GRANT postgres TO ${ROLE}`],
        ['ALTER itself to SUPERUSER', `ALTER ROLE ${ROLE} WITH SUPERUSER`],
        ['ALTER itself to CREATEROLE', `ALTER ROLE ${ROLE} WITH CREATEROLE`],
        ['CREATE a new role', `CREATE ROLE sv_role_probe_role`],
        // And it must not be able to take ownership of something, which is the back door to
        // DISABLE TRIGGER on an object it does not currently own.
        ['take ownership of the marker',
          `ALTER TABLE ${SV.MARKER_TABLE} OWNER TO ${ROLE}`],
      ]) {
        const r = await asRole(sql);
        if (r.refused) ok(`${what} is refused — ${r.message}`);
        else bad(`${what} was ACCEPTED as ${ROLE}`);
      }

      // ── THE SELF-GRANT, MEASURED BY THE PRIVILEGE AND NOT BY THE ────
      //    STATEMENT'S EXIT
      //
      // `GRANT INSERT, UPDATE, DELETE ON the marker TO playnexa_office`, executed AS
      // playnexa_office, returns success. It granted nothing — Postgres raises a warning
      // ("no privileges were granted for …") and commits, because a role without grant option is
      // not an error, it is a no-op. The first version of this probe read that success as the role
      // widening itself and reported FAIL against a boundary that holds.
      //
      // The property is "the role cannot widen itself", so the privilege is what gets read, twice:
      // `has_table_privilege` after the attempt, and the UPDATE itself, which is what the
      // privilege would actually buy. Both inside the same transaction as the GRANT, because
      // checking after a ROLLBACK would pass even if the grant had really landed — the rollback,
      // not the boundary, would be doing the work.
      {
        const c = await pool.connect();
        let verdict = null;
        try {
          await c.query('BEGIN');
          let stmt = 'accepted';
          try {
            await c.query(`GRANT INSERT, UPDATE, DELETE ON ${SV.MARKER_TABLE} TO ${ROLE}`);
          } catch (e) { stmt = `refused (${String(e.message).slice(0, 60)})`; }

          const got = (await c.query(
            `SELECT has_table_privilege($1, $2, 'UPDATE') AS u,
                    has_table_privilege($1, $2, 'INSERT') AS i,
                    has_table_privilege($1, $2, 'DELETE') AS d`,
            [ROLE, SV.MARKER_TABLE])).rows[0];

          let writeRefused = false; let writeMsg = '';
          try {
            await c.query(`UPDATE ${SV.MARKER_TABLE} SET environment_nonce = 'x'`);
          } catch (e) { writeRefused = true; writeMsg = String(e.message).slice(0, 90); }

          verdict = { stmt, got, writeRefused, writeMsg };
          await c.query('ROLLBACK');
        } catch (e) {
          try { await c.query('ROLLBACK'); } catch (_) { /* already aborted */ }
          verdict = { error: String(e.message).slice(0, 140) };
        } finally { c.release(); }

        if (verdict.error) {
          bad(`the self-GRANT check could not run — ${verdict.error}`);
        } else {
          const widened = verdict.got.u || verdict.got.i || verdict.got.d;
          if (!widened && verdict.writeRefused) {
            ok(`${ROLE} cannot grant itself privileges on the marker — the GRANT statement was `
              + `${verdict.stmt} and granted nothing: has_table_privilege is false for `
              + `INSERT/UPDATE/DELETE and the UPDATE is still refused (${verdict.writeMsg})`);
          } else if (widened) {
            bad(`${ROLE} GRANTED ITSELF privileges on the marker — `
              + `insert=${verdict.got.i} update=${verdict.got.u} delete=${verdict.got.d}`,
            'The role can widen its own access to the identity marker.');
          } else {
            bad(`${ROLE} holds no granted privilege on the marker and the UPDATE was ACCEPTED`,
              'Something other than a table grant is permitting the write.');
          }
        }
      }

      // ── AND A POSITIVE CONTROL ON THAT CHECK ────────────────────────
      //
      // A check that reads `has_table_privilege` and finds false proves the role has no privilege,
      // or proves the check is looking in the wrong place. Those are different, and from the
      // passing result alone they are indistinguishable — which is the shape of a gate that
      // refuses everything, including the things it should pass.
      //
      // So the same read is performed in a state where it MUST come back true: the owner grants
      // UPDATE to the role, inside a transaction, and the check must see it and the role must then
      // be able to write. Rolled back, so the grant never exists outside this transaction — and it
      // is performed against the MARKER, which is a fixture of this environment's own identity, not
      // a business table anyone's work lives in.
      {
        const c = await pool2.connect();
        try {
          await c.query('BEGIN');
          await c.query(`GRANT UPDATE ON ${SV.MARKER_TABLE} TO ${ROLE}`);
          const got = (await c.query(
            `SELECT has_table_privilege($1, $2, 'UPDATE') AS u`,
            [ROLE, SV.MARKER_TABLE])).rows[0];
          await c.query('ROLLBACK');
          if (got.u) {
            ok('CONTROL: the self-grant check is sensitive — when the owner really does grant '
              + 'UPDATE on the marker, has_table_privilege reports it (rolled back)');
          } else {
            bad('CONTROL FAILED: an owner-issued GRANT UPDATE on the marker did not show up in '
              + 'has_table_privilege, so the self-grant check above is reading the wrong thing '
              + 'and its pass means nothing');
          }
        } catch (e) {
          try { await c.query('ROLLBACK'); } catch (_) { /* already aborted */ }
          bad(`CONTROL FAILED: the sensitivity control could not run — ${String(e.message).slice(0, 120)}`);
        } finally { c.release(); }
      }

      // ── OWNERSHIP AND ATTRIBUTES, READ BACK ─────────────────────────
      //
      // The attempts above are the enforcement test. These two are the state test, and both are
      // reported because one can hold while the other does not: a role that owns nothing today can
      // still carry CREATEROLE and fix that tomorrow.
      {
        const owned = (await query(
          `SELECT COUNT(*)::int AS n FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema() AND c.relowner = (
              SELECT oid FROM pg_roles WHERE rolname = $1)`, [ROLE])).rows[0].n;
        if (owned === 0) ok(`${ROLE} owns no object in this schema, so it can never ALTER one`);
        else bad(`${ROLE} owns ${owned} object(s)`, 'An owner can disable triggers on what it owns.');

        const attrs = (await query(
          `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit
             FROM pg_roles WHERE rolname = $1`, [ROLE])).rows[0];
        const bad_attrs = Object.entries(attrs)
          .filter(([k, v]) => v === true && k !== 'rolinherit');
        if (!bad_attrs.length && attrs.rolinherit === false) {
          ok(`${ROLE} carries no administrative attribute, and NOINHERIT so a future group `
            + 'membership cannot be picked up silently');
        } else {
          bad(`${ROLE} carries ${bad_attrs.map(([k]) => k).join(', ') || 'INHERIT'}`);
        }
      }

      // ── MIGRATION PRIVILEGES ARE A DIFFERENT ROLE ───────────────────
      //
      // Owner: *"Separate migration privileges from runtime privileges."* They are separated by
      // construction once this role exists — DDL needs ownership or superuser and this role has
      // neither, so migrations keep running as the Railway-issued `postgres` credential, which the
      // services no longer hold. Asserted rather than asserted-in-prose: the runtime role must be
      // unable to perform the schema change a migration performs.
      {
        const r = await asRole(
          `ALTER TABLE ${SV.MARKER_TABLE} ADD COLUMN sv_role_probe_col text`);
        if (r.refused) {
          ok('the runtime role cannot perform a schema migration — migration privilege is held '
            + `only by the credential that owns the objects (${r.message.slice(0, 60)})`);
        } else {
          bad('the runtime role CAN alter the schema',
            'Migration and runtime privilege are not separated.');
        }
      }

      // Positive controls: it must still be able to run the office.
      for (const [what, sql] of [
        ['read the business tables', `SELECT COUNT(*) FROM companies`],
        ['read the marker', `SELECT * FROM ${SV.MARKER_TABLE} LIMIT 1`],
        ['write an ordinary operational row',
          `INSERT INTO office_scheduler_heartbeats (name, at) VALUES ('role-control', NOW())`],
      ]) {
        const r = await asRole(sql);
        if (!r.refused) ok(`CONTROL: it can ${what}`);
        else {
          bad(`it CANNOT ${what} — ${r.message}`,
            'A role that cannot do its ordinary work is not a boundary, it is an outage, and every '
            + 'refusal above would be vacuous.');
        }
      }
    } finally {
      await pool.end().catch(() => {});
      await pool2.end().catch(() => {});
    }
  }

  // ── 3. HAND THE CREDENTIAL OVER WITHOUT PRINTING IT ───────────────────
  head('the credential');

  const dir = OUT ? path.dirname(OUT) : fs.mkdtempSync(path.join(os.tmpdir(), 'svrole-'));
  const file = OUT || path.join(dir, 'runtime-database-url');
  fs.writeFileSync(file, `${runtimeUrl}\n`, { mode: 0o600 });
  note(`role            ${ROLE}`);
  note(`url digest      ${digest.slice(0, 16)}…  (sha256 of the URL; not the URL)`);
  note(`written to      ${file}   (mode 0600)`);
  console.log('');
  console.log('  NEXT, and in this order, because the attestation binds the credential digest:');
  console.log('');
  console.log('    1. set this URL as DATABASE_URL on sv-worker-api and sv-scheduler (a masked');
  console.log('       field, not a transcript);');
  console.log('    2. re-run scripts/sv-attest.js --write, which reads the services\' DATABASE_URL');
  console.log('       and attests the digest of the credential actually in use;');
  console.log('    3. redeploy both services and read the boot banner: the attestation line must');
  console.log('       still appear, and the eleven conditions must still agree;');
  console.log('    4. shred the file.');
  console.log('');
  console.log('  Doing 1 without 2 makes both services refuse to boot — the credential digest');
  console.log('  condition fails, which is the correct direction and is still an outage.');
  console.log('');

  process.exit(fail ? 1 : 0);
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.stack ? e.stack : e}\n`);
  process.exit(2);
});
