#!/usr/bin/env node
// VERIFY THE DATABASE AGAINST WHAT THE SCHEMA MODULES ACTUALLY DECLARE.
//
// Not against a list written here. A list written here is a second copy of the schema that drifts
// from the first, and then the verifier agrees with itself while the database disagrees with both.
// Every expectation below is PARSED OUT OF THE MODULE'S OWN DDL, so adding a column, a constraint,
// an index or a trigger to the module automatically adds it to what this demands.
//
// Exit 0 = every declared object is present. Exit 1 = something declared is missing.
// The CLAUDE.md rule applies to this file: the verdict is the exit status, not the report.
'use strict';

const { Pool } = require('pg');

const MODULES = [
  require('../src/lib/office/opportunity-schema'),
  require('../src/lib/office/opportunity-audit-schema'),
];

// ── PARSE WHAT THE MODULES DECLARE ──────────────────────────────────────────

/** Strip `-- …` comments. Prose in a comment is not a declaration, and reading it as one is how
 *  a constraint called "here" appeared in the first version of this file. */
const uncomment = (s) => s.replace(/--[^\n]*/g, '');

/** Split a table body on the commas that separate top-level definitions, ignoring commas inside
 *  parentheses. A line-based split cannot do this: a multi-line CHECK's continuation lines read
 *  as columns named AND, REFERENCES and so on, and the verifier then demands columns that were
 *  never declared and fails against a correct database. */
function topLevelParts(body) {
  const parts = [];
  let depth = 0; let cur = '';
  for (const ch of body) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

/** `CREATE TABLE IF NOT EXISTS x (…)` -> its declared column names, in order, deduplicated. */
function tablesFrom(ddl) {
  const out = new Map();
  for (const raw of ddl) {
    const stmt = uncomment(raw);
    const m = stmt.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*)\)\s*;?\s*$/i);
    if (!m) continue;
    const cols = [];
    for (const part of topLevelParts(m[2])) {
      const def = part.trim();
      if (!def) continue;
      const first = def.match(/^(\w+)/);
      if (!first) continue;
      const name = first[1];
      if (/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE|LIKE)$/i.test(name)) continue;
      if (!cols.includes(name)) cols.push(name);
    }
    out.set(m[1], cols);
  }
  return out;
}

const want = { tables: new Map(), constraints: new Set(), indexes: new Set(), triggers: new Set(), functions: new Set() };

for (const mod of MODULES) {
  for (const [t, cols] of tablesFrom(mod.DDL)) want.tables.set(t, cols);
  for (const raw of mod.DDL) {
    const stmt = uncomment(raw);
    // `DROP CONSTRAINT IF EXISTS x` names a constraint being REMOVED, and its literal next word
    // is IF. Both are excluded: a constraint called IF does not exist, and demanding one is a
    // verifier failing on a database that is correct.
    for (const m of stmt.matchAll(/(?<!DROP )CONSTRAINT\s+(?!IF\b)(\w+)/gi)) want.constraints.add(m[1]);
    for (const m of stmt.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF NOT EXISTS\s+)?(\w+)/gi)) want.indexes.add(m[1]);
    for (const m of stmt.matchAll(/CREATE\s+TRIGGER\s+(\w+)/gi)) want.triggers.add(m[1]);
    for (const m of stmt.matchAll(/CREATE\s+(?:OR REPLACE\s+)?FUNCTION\s+(\w+)/gi)) want.functions.add(m[1]);
  }
}

// `--dry` prints what was parsed and connects to nothing. A verifier whose parser silently
// matched zero objects would report PASS against an empty database, so the parse is checkable
// on its own and the counts below are asserted non-trivial.
if (process.argv.includes('--dry')) {
  console.log('PARSED FROM THE MODULES, nothing read from any database\n');
  console.log('tables      ' + want.tables.size);
  for (const [t, c] of [...want.tables].sort()) console.log(`  ${t} (${c.length} cols) ${c.join(' ')}`);
  console.log('constraints ' + want.constraints.size + '  ' + [...want.constraints].sort().join(' '));
  console.log('indexes     ' + want.indexes.size + '  ' + [...want.indexes].sort().join(' '));
  console.log('triggers    ' + want.triggers.size + '  ' + [...want.triggers].sort().join(' '));
  console.log('functions   ' + want.functions.size + '  ' + [...want.functions].sort().join(' '));
  const thin = want.tables.size < 10 || want.constraints.size < 5 || want.triggers.size < 1;
  console.log('\n' + (thin ? 'FAIL parser found implausibly little' : 'PASS parser is finding objects'));
  process.exit(thin ? 1 : 0);
}

// ── COMPARE AGAINST THE DATABASE ────────────────────────────────────────────

async function main() {
  const cs = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!cs) { console.log('FAIL no database URL in the environment'); process.exit(1); }
  const pool = new Pool({ connectionString: cs });
  const q = (t, v) => pool.query(t, v);
  let fail = 0;
  const say = (ok, line) => { if (!ok) fail += 1; console.log((ok ? 'ok   ' : 'MISS ') + line); };

  console.log('VERSIONS');
  for (const mod of MODULES) console.log('  ' + mod.VERSION);

  console.log('\nTABLES AND COLUMNS');
  for (const [table, cols] of [...want.tables].sort()) {
    const { rows } = await q(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1`, [table]);
    if (!rows.length) { say(false, `${table} (table absent)`); continue; }
    const have = new Set(rows.map((r) => r.column_name));
    const missing = cols.filter((c) => !have.has(c));
    say(missing.length === 0,
      `${table} — ${cols.length} declared column(s)` + (missing.length ? `, MISSING: ${missing.join(', ')}` : ''));
  }

  console.log('\nNAMED CONSTRAINTS');
  for (const name of [...want.constraints].sort()) {
    const { rows } = await q(`SELECT 1 FROM pg_constraint WHERE conname = $1`, [name]);
    say(rows.length > 0, name);
  }

  console.log('\nINDEXES');
  for (const name of [...want.indexes].sort()) {
    const { rows } = await q(`SELECT 1 FROM pg_indexes WHERE schemaname='public' AND indexname = $1`, [name]);
    say(rows.length > 0, name);
  }

  console.log('\nTRIGGERS');
  for (const name of [...want.triggers].sort()) {
    // Counted, not merely found: a trigger attached twice fires twice, and a guard that fires
    // twice is a different guard. The opportunity migrator checks this for its own trigger;
    // this does it for every declared one.
    const { rows } = await q(
      `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = $1 AND NOT tgisinternal`, [name]);
    const n = rows[0].n;
    say(n === 1, `${name} (attached ${n} time(s))`);
  }

  console.log('\nFUNCTIONS');
  for (const name of [...want.functions].sort()) {
    const { rows } = await q(
      `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = $1`, [name]);
    say(rows.length > 0, name);
  }

  console.log('\nGENERATED COLUMNS (the ones that cannot be written by hand)');
  const { rows: gen } = await q(
    `SELECT table_name, column_name, is_generated FROM information_schema.columns
      WHERE table_schema='public' AND is_generated = 'ALWAYS'
        AND table_name LIKE 'opportunity%' OR (table_schema='public' AND is_generated='ALWAYS' AND table_name='federal_opportunities')
      ORDER BY table_name, column_name`);
  for (const r of gen) console.log(`  ${r.table_name}.${r.column_name} GENERATED ALWAYS`);
  if (!gen.length) console.log('  (none)');

  await pool.end();
  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${fail} declared object(s) missing`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.log('FAIL ' + e.message); process.exit(1); });
