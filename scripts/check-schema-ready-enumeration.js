#!/usr/bin/env node
'use strict';

// Every table a migration creates must be a DECISION in schema-ready.js: either required at boot,
// or deliberately not.
//
// WHY THIS EXISTS. src/lib/schema-ready.js carries, in its own words and in capitals, the lesson
// from 2026-12-02: "The gate was not missing. THE LIST WAS." Two v6 tables were committed, tested
// against a real Postgres, proven idempotent, and deployed — and never reached staging's database,
// because boot reported "schema check: ready" about a list that did not name them. The note ends by
// identifying the root cause precisely: "an enumeration maintained by hand lags the schema every
// time somebody adds a table without opening this file."
//
// On 2026-12-14 that happened again, to the same list, in the money path — five commercial tables
// (invoices, payments, commercial_fulfillments, agent_company_assignments,
// financial_reconciliation_tasks) created by schema steps 76 and 77, absent from the list, with a
// gate at 163/163 and a staging /health answering 200 schema:"ready". A note describing a defect is
// not a control against it. This is the control.
//
// WHAT IT DOES NOT DO. It does not demand that every table be required at boot — schema-ready.js
// opens by excluding "a table used by one optional agent", and that exclusion is correct. It
// demands only that the exclusion be WRITTEN DOWN. Silence stops being an answer; a new table
// either joins REQUIRED_TABLES or joins NOT_REQUIRED_TABLES with the others, and a reviewer can
// see which was chosen.
//
// WHERE IT APPLIES. src/lib/office/ only — the office kernel and the commercial schema, which is
// the surface this project owns and where both omissions landed. Repo-wide the same scan finds 191
// tables, and a 170-name allowlist is a blob no reviewer reads, which would make this check
// ceremony rather than control. Extending it across the rest of the schema is worth doing and
// belongs to the engineering-maintenance project, with the per-module list reviewed by whoever
// owns those tables.
//
// Exit status is the verdict.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MIGRATE_ALL = path.join(ROOT, 'src', 'lib', 'migrate-all.js');
const SCHEMA_READY = path.join(ROOT, 'src', 'lib', 'schema-ready.js');

let failures = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { failures += 1; console.log(`  FAIL  ${m}`); };

// ── 1. which modules the schema steps run ────────────────────────────────────
//
// Read from migrate-all.js rather than by requiring it: requiring pulls in a database client and
// every migration module, and a checker that needs the application to load is a checker that stops
// working the day one of those modules grows a side effect at import time.
const migrateSrc = fs.readFileSync(MIGRATE_ALL, 'utf8');
const stepsStart = migrateSrc.indexOf('const SCHEMA_STEPS = [');
if (stepsStart < 0) {
  bad('migrate-all.js has no SCHEMA_STEPS array — this checker cannot find the migration steps');
  process.exit(1);
}
// SEED_STEPS create no tables; stop at whichever declaration follows.
const stepsEnd = (() => {
  const after = migrateSrc.slice(stepsStart);
  const m = after.search(/\nconst (SEED_STEPS|LEDGER_DDL)\b/);
  return m < 0 ? migrateSrc.length : stepsStart + m;
})();
const stepsSrc = migrateSrc.slice(stepsStart, stepsEnd);

// `require('./office/commercial-records')` → src/lib/office/commercial-records.js
const modulePaths = new Set();
let stepRequires = 0;
for (const m of stepsSrc.matchAll(/require\('(\.[^']+)'\)/g)) {
  stepRequires += 1;
  const p = path.resolve(path.dirname(MIGRATE_ALL), m[1]);
  const file = p.endsWith('.js') ? p : `${p}.js`;
  if (!fs.existsSync(file)) { bad(`a schema step requires '${m[1]}', which resolves to no file`); continue; }
  // Scoped to the office/commercial schema — see WHERE IT APPLIES above.
  if (/[\\/]lib[\\/]office[\\/]/.test(file)) modulePaths.add(file);
}
if (stepRequires < 10) {
  bad(`only ${stepRequires} module requires found in SCHEMA_STEPS — the step parser has stopped `
    + 'working, and a parser that finds nothing reports no missing tables');
} else if (modulePaths.size < 5) {
  bad(`${stepRequires} steps parsed but only ${modulePaths.size} resolve into src/lib/office — the `
    + 'scope filter has stopped matching');
} else {
  ok(`${modulePaths.size} office schema modules resolved from SCHEMA_STEPS (of ${stepRequires} steps)`);
}

// ── 2. the tables they create ────────────────────────────────────────────────
const created = new Map(); // table -> module basename
for (const file of modulePaths) {
  const src = fs.readFileSync(file, 'utf8');
  // The name must be followed by "(" — prose in these files says things like "CREATE TABLE is
  // idempotent", and a scan that reads "is" as a table name reports a missing table that does not
  // exist, which trains a reader to ignore this check.
  for (const m of src.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([a-z_][a-z0-9_]*)\s*\(/gi)) {
    const t = m[1].toLowerCase();
    // A temp/scratch table inside a migration is not application schema.
    if (/^(tmp_|temp_)/.test(t)) continue;
    if (!created.has(t)) created.set(t, path.basename(file));
  }
}
if (created.size === 0) {
  bad('no CREATE TABLE statements found in any office migration module — the scan is broken');
} else {
  ok(`${created.size} tables created across those modules`);
}

// ── 3. both lists, read as source ────────────────────────────────────────────
function frozenList(src, name) {
  const i = src.indexOf(`const ${name} = Object.freeze([`);
  if (i < 0) return null;
  const close = src.indexOf(']);', i);
  if (close < 0) return null;
  const body = src.slice(i, close);
  return new Set([...body.matchAll(/'([a-z_][a-z0-9_]*)'/g)].map((m) => m[1]));
}
const readySrc = fs.readFileSync(SCHEMA_READY, 'utf8');
const required = frozenList(readySrc, 'REQUIRED_TABLES');
const notRequired = frozenList(readySrc, 'NOT_REQUIRED_TABLES');

if (!required) bad('schema-ready.js has no REQUIRED_TABLES frozen array');
else ok(`REQUIRED_TABLES names ${required.size} tables`);
if (!notRequired) {
  bad('schema-ready.js has no NOT_REQUIRED_TABLES frozen array — without it there is nowhere to '
    + 'record a deliberate exclusion, so every unlisted table reads as an oversight');
} else {
  ok(`NOT_REQUIRED_TABLES names ${notRequired.size} deliberate exclusions`);
}

// ── 4. the verdict ───────────────────────────────────────────────────────────
if (required && notRequired) {
  const undecided = [...created.keys()]
    .filter((t) => !required.has(t) && !notRequired.has(t))
    .sort();
  if (undecided.length === 0) {
    ok('every created table is either required at boot or explicitly excluded');
  } else {
    for (const t of undecided) {
      bad(`${t} (created in ${created.get(t)}) appears in NEITHER list — decide: add it to `
        + 'REQUIRED_TABLES if the application cannot serve without it, or to NOT_REQUIRED_TABLES '
        + 'with the reason');
    }
  }

  // A table in both lists is a contradiction, and the required one would win silently.
  const both = [...required].filter((t) => notRequired.has(t)).sort();
  if (both.length === 0) ok('no table is in both lists');
  else for (const t of both) bad(`${t} is in BOTH lists — one of them is wrong`);

  // A stale or misspelled name in the exclusion list is the quiet failure mode of an allowlist: it
  // looks like a decision, and the table it was meant to cover is back to being unlisted. Checked
  // against NOT_REQUIRED_TABLES only — REQUIRED_TABLES legitimately names tables created outside
  // src/lib/office (users, notifications, federal_*), and flagging those would be this check
  // misreading its own boundary.
  const stale = [...notRequired].filter((t) => !created.has(t)).sort();
  if (stale.length === 0) {
    ok('every excluded name is a table an office migration actually creates');
  } else {
    for (const t of stale) {
      bad(`NOT_REQUIRED_TABLES names ${t}, which no office migration step creates — the name is `
        + 'misspelled or the table is gone, and either way it excludes nothing');
    }
  }
}

console.log(failures === 0
  ? '\nPASS  the office schema\'s boot readiness is a decision about every table, not a hand-kept sample.'
  : `\nFAIL  ${failures} problem(s) with the boot readiness enumeration.`);
process.exit(failures === 0 ? 0 : 1);
