#!/usr/bin/env node
//
// DOES THE APPLICATION READ A `users` COLUMN THE MIGRATION CHAIN NEVER CREATES?
//
// Found by capturing operational evidence: `GET /api/users` returned
//   500 {"error":"column u.invited_products does not exist"}
// on a database built by `src/lib/migrate-all.js` from empty. `invited_products` is read at
// src/api/routes.js:248 and :258 and selected by the /users route, and **no DDL anywhere in
// src/lib/ creates it**.
//
// WHY PRODUCTION DOES NOT SHOW THIS. Production's database already has the column — this repo has
// no numbered migration scheme, and `provision-if-empty.js` no-ops on any database that already
// has a `companies` table. So the column was added to production outside the chain, and the chain
// was never taught about it. Production works; a NEW environment does not. That makes it a blocker
// for staging commissioning specifically, which is the one place a database gets built from empty.
//
// WHY THIS CHECK IS A GATE STEP AND NOT A ONE-OFF FIX. One missing column is a bug. A column that
// the application reads and the schema never creates is a CLASS, and the only way to know whether
// there are others is to compare the two lists rather than fix the one that happened to 500 today.
// So this asserts the whole set: every `u.<column>` the API selects must exist on the built table.
//
// It takes the built schema from information_schema, not from parsing DDL strings — a parse of the
// DDL would agree with the DDL by construction, which is precisely the kind of self-confirming
// measurement this project keeps finding.

'use strict';

const fs = require('fs');
const path = require('path');
const { query } = require('../src/lib/db');

let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);

// Columns referenced with an alias that is NOT the users table. `u.` is the users alias throughout
// src/api/routes.js; anything else is another table and must not be collected.
const USERS_ALIAS = /\bu\.([a-z_][a-z0-9_]*)/g;

async function main() {
  console.log('\nUSERS COLUMN DRIFT — what the API selects vs what the schema builds');

  const built = await query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'users'
      ORDER BY column_name`);
  const have = new Set(built.rows.map((r) => r.column_name));
  if (!have.size) { bad('no `users` table in this database — the migration chain did not run'); return 1; }
  ok(`the built \`users\` table has ${have.size} columns`);

  // Every file that aliases users as `u`. routes.js is the one that 500'd; the others are included
  // because a drifted column in a less-travelled route is harder to find, not less broken.
  const files = ['src/api/routes.js'];
  for (const extra of ['src/api/prpa.routes.js', 'src/api/office.routes.js']) {
    if (fs.existsSync(path.join(__dirname, '..', extra))) files.push(extra);
  }

  // ⚠️ COLLECT ONLY FROM SQL THAT ACTUALLY ALIASES users AS u.
  //
  // My first version filtered line by line on whether the line "looked like SQL" — commas, a
  // comparison, a keyword. It reported three missing columns, and two of them were
  // `src/api/routes.js:6391`:
  //
  //     const u = prpaViews.capabilitiesUsable(ctx.companyId, asOf);
  //     query(u.text, u.values), query(x.text, x.values)
  //
  // `u` there is a pg query OBJECT, and `u.text` / `u.values` are JS property reads. The line has
  // commas, so it passed as "SQL-ish", and the check invented two columns that were never claimed
  // to exist. A check that reports drift which is not there teaches the reader to discount it, so
  // the method is fixed rather than the two names deny-listed.
  //
  // A users-alias column reference can only occur inside SQL that aliases users as u. So the scan
  // is scoped to template literals matching /users\s+u\b/ — which is where that alias is
  // established — and nothing outside one is read at all.
  const referenced = new Map(); // column -> first "file:line"
  for (const rel of files) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    // Every backtick-delimited template literal. Escaped backticks are not used in these SQL
    // blocks; if one appears later this split would merge two literals, which can only make the
    // scan broader, never narrower — and a broader scan here produces a false positive that the
    // reader sees, not a silent miss.
    const parts = src.split('`');
    let offset = 0;
    for (let k = 0; k < parts.length; k += 1) {
      const chunk = parts[k];
      const isLiteral = k % 2 === 1; // odd chunks sit between backticks
      if (isLiteral && /\busers\s+u\b/i.test(chunk)) {
        let m;
        USERS_ALIAS.lastIndex = 0;
        while ((m = USERS_ALIAS.exec(chunk)) !== null) {
          if (!referenced.has(m[1])) {
            const line = src.slice(0, offset + m.index).split('\n').length;
            referenced.set(m[1], `${rel}:${line}`);
          }
        }
      }
      offset += chunk.length + 1; // +1 for the backtick consumed by the split
    }
  }
  ok(`the API references ${referenced.size} distinct \`u.<column>\` names across ${files.length} file(s)`);

  const missing = [...referenced.entries()].filter(([c]) => !have.has(c));
  if (!missing.length) {
    ok('every column the API selects from `users` exists on the built table');
  } else {
    bad(`${missing.length} column(s) are selected by the API and created by no DDL`,
      missing.map(([c, where]) => `${c}  (first referenced at ${where})`).join('\n          '));
  }

  // The specific one that 500'd, asserted by name so a regression is unambiguous rather than
  // folded into a count.
  have.has('invited_products')
    ? ok('`invited_products` exists — the GET /api/users 500 is fixed')
    : bad('`invited_products` does not exist on the built `users` table',
      'GET /api/users selects it, so that endpoint 500s on every freshly provisioned database. '
      + 'Production has the column because it was added outside the migration chain.');

  console.log(`\n${pass + fail} assertions: ${pass} passed · ${fail} failed`);
  if (fail) {
    note('A column the application reads must be created by the chain that builds the database, '
      + 'not by hand on one host. Otherwise production and every new environment disagree, and the '
      + 'disagreement is only discovered by a 500.');
  }
  return fail ? 1 : 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error(`\n  FAIL  the check itself failed: ${e.stack}`);
  process.exit(1);
});
