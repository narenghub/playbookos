#!/usr/bin/env node
'use strict';
// THE DUPLICATE-EMPLOYEE INVENTORY REPORTS, AND WRITES NOTHING.
//
//   node scripts/with-app-server.js --db-only node scripts/check-duplicate-inventory-db.js
//   echo $?                                      ← THE VERDICT IS THE EXIT CODE
//
// Owner directive 2026-12-05 item 4 asks for a read-only inventory of two duplicate records so the
// surviving identity can be chosen. This proves the inventory mode (a) runs against a real Postgres,
// (b) reports roles, activity and assignment counts per row, and (c) WRITES NOTHING — verified by
// snapshotting both rows before and after and comparing, not by reading the code and trusting it.
//
// Touches only rows it creates, by explicit id, and asserts "my fixtures are gone" rather than
// "the table is empty".

const { execFileSync } = require('child_process');
const path = require('path');
const { query } = require('../src/lib/db');

const STAMP = `dupinv-${Date.now()}`;
const EMAIL = `${STAMP}@fixture.test`;
const made = { users: [] };
let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const no = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? ` — ${d}` : ''}`); };

const snapshot = async () => (await query(
  `SELECT id, email, name, role, is_active, created_at, last_login
     FROM users WHERE id = ANY($1) ORDER BY id`, [made.users])).rows;

async function main() {
  console.log(`\nDUPLICATE-EMPLOYEE INVENTORY — real Postgres\n  fixture stamp: ${STAMP}`);

  await require('../src/lib/migrate-all').runAll(query, { seeds: false });
  ok('the migration chain applied');

  // ⚠️ HOW A DUPLICATE CAN EXIST AT ALL — measured, and it changed this fixture.
  //
  // The first version of this check inserted the SAME email twice and died on `users_email_key`.
  // There is a UNIQUE constraint on `users.email` and it is CASE-SENSITIVE, while the detector in
  // reconcile-duplicate-employee.js groups by `lower(email)`. So two rows for one person are only
  // reachable as a CASE (or whitespace) variant of the address — which is exactly how somebody
  // gets entered twice by two different hands.
  //
  // Consequences worth stating: `lower(email)` is the correct detector and `email =` is the wrong
  // one, so any owner-facing lookup must be case-insensitive or it will find one row and conclude
  // there is no duplicate.
  //
  // Deliberately asymmetric: the OLDER row is active and has logged in, the NEWER is inactive and
  // never used. That asymmetry is the point — it makes "pick the newer one" the wrong default and
  // the inventory worth reading.
  const older = `${STAMP}-older`;
  const newer = `${STAMP}-newer`;
  await query(
    `INSERT INTO users (id, email, name, role, is_active, created_at, last_login)
     VALUES ($1,$2,'Uraj Fixture','procurement_team',1, NOW() - INTERVAL '90 days', NOW() - INTERVAL '2 days')`,
    [older, EMAIL]);
  made.users.push(older);
  await query(
    `INSERT INTO users (id, email, name, role, is_active, created_at, last_login)
     VALUES ($1,$2,'Raj Fixture','recruitment_team',0, NOW() - INTERVAL '10 days', NULL)`,
    [newer, EMAIL.toUpperCase()]);
  made.users.push(newer);
  ok('two rows seeded as a case variant of one address — the only shape a duplicate can take');

  const before = await snapshot();

  // Run the real script as a subprocess, exactly as an operator would — no flags, so no write path
  // is reachable.
  let out = '';
  try {
    out = execFileSync(process.execPath,
      [path.join(__dirname, 'reconcile-duplicate-employee.js'), '--email', EMAIL],
      { encoding: 'utf8', env: process.env });
    ok('the report ran and exited 0 with a duplicate present (a duplicate is a finding, not a failure)');
  } catch (e) {
    out = `${e.stdout || ''}${e.stderr || ''}`;
    no('the report exited non-zero', `exit ${e.status}`);
  }

  // ── it reports what the decision needs ──────────────────────────────────
  const needs = [
    [`INVENTORY — ${EMAIL}`, 'an inventory section for the duplicated email'],
    ['role          procurement_team', "the older row's role"],
    ['role          recruitment_team', "the newer row's role"],
    ['last_login ', 'activity — last_login'],
    ['(never logged in)', 'activity — a row that has never been used says so'],
    ['created_at    ', 'activity — created_at, which distinguishes original from later'],
    ['assignments   0 live (open/blocked), 0 settled', 'assignment counts, split live vs settled'],
    ['also named in ', 'where else each id appears'],
    ['cannot log in', 'that the inactive row cannot log in at all'],
    ['NEW work routes to', 'that the choice is about routing, not about discarding history'],
  ];
  for (const [needle, what] of needs) {
    if (out.includes(needle)) ok(`reports ${what}`);
    else no(`does not report ${what}`, `missing: ${JSON.stringify(needle)}`);
  }

  // Both ids must appear — an inventory that lists one row cannot settle a choice between two.
  if (out.includes(older) && out.includes(newer)) ok('both ids appear in the inventory');
  else no('the inventory does not name both ids');

  // ── AND IT WROTE NOTHING. Measured, not inferred from the absence of --apply. ──
  const after = await snapshot();
  if (JSON.stringify(before) === JSON.stringify(after)) {
    ok('both users rows are byte-identical after the report — it wrote nothing');
  } else {
    no('the report MUTATED a users row', `before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
  }
}

async function cleanup() {
  for (const id of made.users) {
    await query('DELETE FROM users WHERE id = $1', [id]).catch(() => {});
  }
  const left = (await query(
    'SELECT count(*)::int n FROM users WHERE id = ANY($1)', [made.users])).rows[0].n;
  if (left) { fail += 1; console.log(`  FAIL  ${left} fixture user(s) leaked`); }
  else ok('every fixture this run created is gone');
}

main()
  .then(cleanup, async (e) => {
    fail += 1;
    console.log(`  FAIL  the check threw — ${e.message}`);
    await cleanup().catch(() => {});
  })
  .then(() => {
    console.log(`\n  ${pass} passed · ${fail} failed`);
    process.exit(fail ? 1 : 0);
  })
  .catch((e) => { console.error(e); process.exit(1); });
