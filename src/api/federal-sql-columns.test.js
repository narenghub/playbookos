// node --test src/api/federal-sql-columns.test.js
//
// ── A COLUMN SELECTED FROM A TABLE THAT HAS NOT GOT IT ──────────────────────
//
// On 2026-12-02 the deployed `/api/federal/pipeline` returned HTTP 500. The query selected
// `source_detail` from `federal_opportunities`; that column lives on
// `opportunity_import_batches`. Postgres answered `column "source_detail" does not exist` and
// the route's catch turned it into a 500.
//
// NOTHING CAUGHT IT. tsc has no opinion about a SQL string. eslint has no opinion. The route
// reachability test proves the page calls the route. The UI-agreement test proves the dropdowns
// match the module constants. The full suite — 3,013 subtests — passed. The first thing that
// disagreed was a database, on a deployed build, with a 500.
//
// That is the defining property of this defect class: IT IS RUNTIME-ONLY. Compiling is not
// verification for a query; the only check that means anything is whether the columns named
// exist on the table named.
//
// So this parses the SELECT statements out of the federal route files and checks every
// qualified column against the schema modules' own DDL. It is deliberately conservative —
// it only judges what it can resolve unambiguously, because a scanner that guesses produces
// false positives, and a scanner with false positives gets deleted by whoever it obstructs.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const OPP = require('../lib/office/opportunity-schema');
const AUDIT = require('../lib/office/opportunity-audit-schema');

// ── WHAT THE SCHEMA DECLARES ────────────────────────────────────────────────

const uncomment = (s) => s.replace(/--[^\n]*/g, '');

function topLevelParts(body) {
  const parts = []; let depth = 0; let cur = '';
  for (const ch of body) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

/** table -> Set(column). Parsed from the DDL so it cannot drift from the schema. */
function declaredColumns() {
  const out = new Map();
  for (const mod of [OPP, AUDIT]) {
    for (const raw of mod.DDL) {
      const stmt = uncomment(raw);
      const m = stmt.match(/CREATE TABLE IF NOT EXISTS\s+(\w+)\s*\(([\s\S]*)\)\s*;?\s*$/i);
      if (!m) continue;
      const cols = new Set();
      for (const part of topLevelParts(m[2])) {
        const first = part.trim().match(/^(\w+)/);
        if (!first) continue;
        const n = first[1];
        if (/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE|LIKE)$/i.test(n)) continue;
        cols.add(n);
      }
      out.set(m[1], cols);
    }
  }
  return out;
}

const SCHEMA = declaredColumns();

// ── WHAT THE ROUTES ASK FOR ─────────────────────────────────────────────────

const ROUTE_FILES = ['federal-workflow.routes.js', 'prpa.routes.js']
  .map((f) => path.join(__dirname, f))
  .filter((f) => fs.existsSync(f));

/**
 * Every `FROM <table> <alias>` / `JOIN <table> <alias>` in one SQL string.
 * Returns alias -> table, including the table's own name as an alias of itself.
 */
function aliasesIn(sql) {
  const map = new Map();
  const re = /\b(?:FROM|JOIN)\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?/gi;
  let m;
  while ((m = re.exec(sql)) !== null) {
    const table = m[1];
    const alias = m[2];
    const KEYWORD = /^(ON|WHERE|GROUP|ORDER|LIMIT|LEFT|RIGHT|INNER|OUTER|JOIN|SET|VALUES|RETURNING|AND|OR|AS|USING)$/i;
    map.set(table, table);
    if (alias && !KEYWORD.test(alias)) map.set(alias, table);
  }
  return map;
}

/** Template literals that look like SQL, from one source file. */
function sqlLiterals(src) {
  const out = [];
  const re = /`([^`]*?(?:SELECT|INSERT|UPDATE|DELETE)[^`]*?)`/gis;
  let m;
  while ((m = re.exec(src)) !== null) out.push(m[1]);
  return out;
}

test('every QUALIFIED column in a federal route exists on the table it is qualified with', () => {
  // Qualified only — `b.source_detail`, `o.title`. An unqualified column in a multi-table query
  // cannot be attributed without resolving the whole FROM list, and guessing is how a scanner
  // earns its reputation for crying wolf. The defect that prompted this was unqualified, and the
  // fix made it qualified; the single-table rule below is what catches the unqualified form.
  const problems = [];
  for (const file of ROUTE_FILES) {
    const src = fs.readFileSync(file, 'utf8');
    for (const sql of sqlLiterals(src)) {
      const alias = aliasesIn(sql);
      for (const m of sql.matchAll(/\b([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\b/gi)) {
        const [, a, col] = m;
        const table = alias.get(a);
        if (!table) continue;                 // not an alias we resolved
        const cols = SCHEMA.get(table);
        if (!cols) continue;                  // table outside the schema modules we parse
        if (!cols.has(col)) {
          problems.push(`${path.basename(file)}: ${table}.${col} — ${table} has no such column`);
        }
      }
    }
  }
  assert.deepStrictEqual(problems, [],
    'these columns do not exist on the table they are read from:\n' + problems.join('\n'));
});

test('A SINGLE-TABLE SELECT ASKS ONLY FOR COLUMNS THAT TABLE HAS', () => {
  // THE ONE THAT WOULD HAVE CAUGHT THE 500. When a query reads from exactly one known table,
  // every bare column in its SELECT list must belong to that table. No ambiguity, no guessing.
  const problems = [];
  for (const file of ROUTE_FILES) {
    const src = fs.readFileSync(file, 'utf8');
    for (const sql of sqlLiterals(src)) {
      const tables = [...new Set([...aliasesIn(sql).values()])];
      if (tables.length !== 1) continue;        // joins are the qualified test's job
      const cols = SCHEMA.get(tables[0]);
      if (!cols) continue;
      const sel = sql.match(/SELECT\s+([\s\S]*?)\s+FROM\b/i);
      if (!sel || /\*/.test(sel[1])) continue;  // SELECT * asks for nothing by name
      for (const part of sel[1].split(',')) {
        const t = part.trim();
        // Skip expressions, functions, casts, aliases and literals — only bare identifiers.
        if (!/^[a-z_][a-z0-9_]*$/i.test(t)) continue;
        if (/^(DISTINCT|COUNT|SUM|MIN|MAX|NOW|TRUE|FALSE|NULL)$/i.test(t)) continue;
        if (!cols.has(t)) {
          problems.push(`${path.basename(file)}: SELECT ${t} FROM ${tables[0]} — no such column`);
        }
      }
    }
  }
  assert.deepStrictEqual(problems, [],
    'these single-table SELECTs name columns the table has not got:\n' + problems.join('\n'));
});

test('the scanner can see the defect it was written for — a negative control', () => {
  // Planted SQL, not repository SQL. A scanner only ever run against a clean tree is a scanner
  // nobody has seen say no, and this one exists precisely because everything else said yes.
  const planted = 'SELECT id, title, source_detail FROM federal_opportunities WHERE company_id = $1';
  const tables = [...new Set([...aliasesIn(planted).values()])];
  assert.deepStrictEqual(tables, ['federal_opportunities']);
  const cols = SCHEMA.get('federal_opportunities');
  assert.ok(cols, 'the schema no longer declares federal_opportunities');
  assert.ok(!cols.has('source_detail'),
    'source_detail now exists on federal_opportunities — if that is deliberate, this control is stale');
  assert.ok(cols.has('title'), 'and the scanner still recognises a column that DOES exist');

  // The join form must resolve the alias to the right table.
  const joined = `SELECT o.title, b.source_detail FROM federal_opportunities o
                  LEFT JOIN opportunity_import_batches b ON b.id = o.import_batch_id`;
  const alias = aliasesIn(joined);
  assert.strictEqual(alias.get('o'), 'federal_opportunities');
  assert.strictEqual(alias.get('b'), 'opportunity_import_batches');
  assert.ok(SCHEMA.get('opportunity_import_batches').has('source_detail'),
    'source_detail must exist where the fixed query now reads it from');
});
