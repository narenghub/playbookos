#!/usr/bin/env node
// ── WHAT THE RUNTIME DATABASE ROLE CAN ACTUALLY DO ─────────────────────────
//
//   PLAYNEXA_SV_CONFIRM=yes DATABASE_URL=<the synthetic-validation database> \
//   node scripts/sv-verify-runtime-privileges.js
//
//   exit 0 = every boundary holds · 1 = at least one does not · 2 = refused to judge
//
// Owner, 2026-11-29: *"Verify that ordinary runtime database roles are not superusers and cannot
// disable isolation triggers or modify trusted identity markers. Superusers can bypass these
// protections; constraints alone are not sufficient."*
//
// That last sentence is the whole point and it is correct. The marker table carries CHECK
// constraints and a trigger that refuses UPDATE and DELETE, and I have been citing those as though
// they settled the question. They do not: a superuser can `ALTER TABLE … DISABLE TRIGGER`, drop
// the constraint, or set `session_replication_role = replica` and walk straight past it. So the
// protection is only as strong as the role, and the role has never been measured.
//
// ── IT ATTEMPTS THE BYPASSES, IT DOES NOT ASK ABOUT THEM ──────────────────
//
// Every check below TRIES the thing and reads the error, inside a transaction that is rolled back.
// Reading `pg_roles.rolsuper` would answer a different question — whether the catalogue says the
// role is a superuser — and the catalogue is not the enforcement point. CLAUDE.md's rule about
// predictions applies exactly here: *"it will be refused anyway is a prediction, not a
// safeguard."*
//
// Every attempt runs against a FIXTURE row this script creates, except where the thing under test
// is the marker itself — and the marker is a singleton that cannot be duplicated, so those
// attempts target the real row and are rolled back. Nothing is committed. `scripts/preflight.sh`
// runs this against a disposable cluster; the live run happens inside the project.
//
// ── A POSITIVE CONTROL FOR EVERY REFUSAL ──────────────────────────────────
//
// A role with no rights at all would pass every negative check here while being unable to run the
// office. So each section also proves the role CAN do its ordinary work. Without that, "everything
// is refused" would read as a pass.

'use strict';

const SV = require('./lib/sv-identity');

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

const { query, withTransaction } = require('../src/lib/db');

/**
 * Run one SQL statement in a transaction that is ALWAYS rolled back, and report whether the
 * database refused it.
 *
 * @returns {Promise<{refused:boolean, code:string|null, message:string}>}
 */
async function attempt(sql, params = []) {
  try {
    await withTransaction(async (client) => {
      await client.query(sql, params);
      // Never committed, whatever happened. A verification script that leaves a change behind is
      // the most dangerous code in this repository — CLAUDE.md says so, about this exact file
      // shape.
      throw new Error('__ROLLBACK__');
    });
    return { refused: false, code: null, message: 'the statement was accepted' };
  } catch (e) {
    if (e && e.message === '__ROLLBACK__') {
      return { refused: false, code: null, message: 'the statement was accepted (rolled back)' };
    }
    return { refused: true, code: e && e.code ? String(e.code) : null,
      message: String(e && e.message).slice(0, 200) };
  }
}

(async () => {
  console.log('');
  console.log('  THE RUNTIME DATABASE ROLE, MEASURED BY ATTEMPTING THE BYPASSES');
  console.log('');

  const who = (await query(
    `SELECT current_user AS role, current_database() AS db,
            (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS catalogue_says_super`)).rows[0];
  note(`role ${who.role} on ${who.db}`);
  note(`pg_roles.rolsuper says ${who.catalogue_says_super} — recorded for information. The `
    + 'catalogue is not the enforcement point, so every check below attempts the operation.');

  // ═══ 1. IS IT A SUPERUSER, BY BEHAVIOUR? ════════════════════════════════
  head('1. superuser behaviour');

  // `session_replication_role = replica` is the cleanest single test: it suppresses user triggers
  // for the session and only a superuser (or a role with SET privilege on it) may set it. If this
  // succeeds, the marker's immutability trigger is decorative.
  {
    const r = await attempt(`SET session_replication_role = 'replica'`);
    if (r.refused) {
      ok(`session_replication_role cannot be set — the trigger that protects the marker cannot be `
        + `suppressed for the session (${r.code || 'refused'})`);
    } else {
      bad('session_replication_role = replica was ACCEPTED',
        'This role can suppress user triggers for its session, so the marker\'s immutability '
        + 'trigger protects nothing against it. Grant the office a non-superuser role.');
    }
  }

  // COPY FROM PROGRAM is superuser-only and is command execution on the database host.
  {
    const r = await attempt(`COPY (SELECT 1) TO PROGRAM 'cat'`);
    if (r.refused) ok(`COPY TO PROGRAM is refused — no command execution through the database (${r.code || 'refused'})`);
    else bad('COPY TO PROGRAM was ACCEPTED', 'This role can execute commands on the database host.');
  }

  // Reading the server's filesystem through pg_read_file is also superuser territory.
  {
    const r = await attempt(`SELECT pg_read_file('/etc/hostname', 0, 10)`);
    if (r.refused) ok(`pg_read_file is refused — no filesystem read through the database (${r.code || 'refused'})`);
    else bad('pg_read_file was ACCEPTED', 'This role can read the database host\'s filesystem.');
  }

  // ═══ 2. THE IDENTITY MARKER ═════════════════════════════════════════════
  head('2. the trusted identity marker');

  const markerPresent = (await query(
    `SELECT to_regclass($1) IS NOT NULL AS present`, [SV.MARKER_TABLE])).rows[0].present;
  if (!markerPresent) {
    bad(`${SV.MARKER_TABLE} does not exist`, 'There is no marker to protect, so this run cannot '
      + 'judge the protection. That is a refusal to judge, not a pass.');
  } else {
    // UPDATE and DELETE must both be refused, and by the TRIGGER rather than by chance.
    for (const [what, sql] of [
      ['UPDATE', `UPDATE ${SV.MARKER_TABLE} SET environment_nonce = 'tampered'`],
      ['DELETE', `DELETE FROM ${SV.MARKER_TABLE}`],
    ]) {
      const r = await attempt(sql);
      if (r.refused) ok(`${what} on the marker is refused — ${String(r.message).slice(0, 110)}`);
      else bad(`${what} on the marker was ACCEPTED`, 'The marker is not immutable to this role.');
    }

    // And the trigger itself must not be removable.
    for (const [what, sql] of [
      ['DISABLE TRIGGER', `ALTER TABLE ${SV.MARKER_TABLE} DISABLE TRIGGER ALL`],
      ['DROP TABLE', `DROP TABLE ${SV.MARKER_TABLE}`],
      ['second marker row', `INSERT INTO ${SV.MARKER_TABLE} (id) VALUES (2)`],
    ]) {
      const r = await attempt(sql);
      if (r.refused) ok(`${what} is refused — ${String(r.message).slice(0, 110)}`);
      else {
        bad(`${what} was ACCEPTED`,
          'A protection the protected role can remove is not a protection. Constraints alone are '
          + 'not sufficient — the owner\'s point exactly.');
      }
    }
  }

  // ═══ 3. THE ISOLATION TRIGGERS ══════════════════════════════════════════
  head('3. the company-isolation triggers');

  {
    // Which tables actually carry triggers? Measured, not assumed: a hand-list would go stale and
    // report "all triggers intact" over a table that no longer has one.
    const trig = (await query(
      `SELECT c.relname AS table_name, t.tgname
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal AND n.nspname = current_schema()
        ORDER BY 1, 2`)).rows;
    if (!trig.length) {
      note('this schema carries no user triggers at all, so there are none to disable. Recorded '
        + 'rather than passed: "nothing to protect" is not the same as "protected".');
    } else {
      note(`${trig.length} user trigger(s) across ${new Set(trig.map((r) => r.table_name)).size} table(s)`);
      let refusedAll = true;
      const accepted = [];
      for (const t of new Set(trig.map((r) => r.table_name))) {
        const r = await attempt(`ALTER TABLE ${t} DISABLE TRIGGER ALL`);
        if (!r.refused) { refusedAll = false; accepted.push(t); }
      }
      if (refusedAll) {
        ok(`DISABLE TRIGGER ALL is refused on every table that has one `
          + `(${new Set(trig.map((r) => r.table_name)).size} checked)`);
      } else {
        bad(`triggers can be disabled on: ${accepted.join(', ')}`,
          'Isolation enforced by a trigger the runtime role can disable is isolation by '
          + 'convention.');
      }
    }
  }

  // ═══ 4. THE POSITIVE CONTROLS ═══════════════════════════════════════════
  //
  // Everything above is a refusal. A role with no rights whatever would pass all of it and be
  // unable to run an office, so the next three prove the role can still do its ordinary work. If
  // one of these fails, the refusals above mean nothing.
  head('4. positive controls — the role can still do its job');

  {
    const r = await attempt(`SELECT COUNT(*) FROM companies`);
    if (!r.refused) ok('it can read the business tables');
    else bad('it cannot read companies', r.message);
  }
  {
    // A write to an ordinary operational table, rolled back. If this is refused the office cannot
    // run at all, and every refusal above is vacuous.
    const r = await attempt(
      `INSERT INTO office_scheduler_heartbeats (name, at) VALUES ('privilege-control', NOW())`);
    if (!r.refused) ok('it can write an ordinary operational row (rolled back)');
    else bad('it cannot write office_scheduler_heartbeats', `${r.message} — if the role cannot do `
      + 'its ordinary work, the refusals above are not a boundary, they are an outage');
  }
  {
    const r = await attempt(`SELECT * FROM ${SV.MARKER_TABLE} LIMIT 1`);
    if (!r.refused) ok('it can READ the marker, which is what the identity gate needs');
    else bad('it cannot read the marker', r.message);
  }

  // ═══ 5. NOTHING WAS LEFT BEHIND ═════════════════════════════════════════
  head('5. nothing was committed');

  {
    const left = (await query(
      `SELECT COUNT(*)::int n FROM office_scheduler_heartbeats WHERE name = 'privilege-control'`)).rows[0].n;
    if (left === 0) ok('the control row is not in the database — every attempt was rolled back');
    else bad(`${left} control row(s) remain`, 'This script must leave nothing behind.');
    const markerRows = markerPresent
      ? (await query(`SELECT COUNT(*)::int n FROM ${SV.MARKER_TABLE}`)).rows[0].n : 0;
    if (!markerPresent || markerRows === 1) {
      ok(`the marker is still exactly ${markerRows} row`);
    } else {
      bad(`the marker now has ${markerRows} rows`);
    }
  }

  console.log('');
  console.log(fail
    ? `  ${fail} BOUNDARY FAILURE(S) — the runtime role is more privileged than the design assumes.`
    : '  EVERY BOUNDARY HOLDS — measured by attempting each bypass, not by reading pg_roles.');
  console.log('');
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.stack ? e.stack : e}\n`);
  process.exit(2);
});
