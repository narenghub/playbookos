#!/usr/bin/env node
// ── A VERIFICATION SCRIPT DELETES WHAT IT CREATED, BY ID, AND NOTHING ELSE ──
//
//   node scripts/check-verification-cleanup-safety.js;  echo $?
//
// ── THE INCIDENT THIS PREVENTS, IN THIS REPOSITORY'S OWN WORDS ──────────────
//
// From CLAUDE.md: the cleanup in these scripts is *"the most dangerous code in the repo, because it
// is the part nobody reads."* They run against PRODUCTION.
//
// On 2026-09-30 `verify-outreach-ui-live.js` cleaned up with:
//
//     DELETE FROM sitenex_deals WHERE created_at > NOW() - INTERVAL '10 minutes'
//
// — which deletes a deal somebody just closed. *"Nothing of value was lost only because no real
// deals existed yet."* It also silently swept a leak in a sibling script, so one bug hid the other
// for as long as both were wrong.
//
// The rule written down in response: **a verification script may only touch rows it created, by
// explicit id. Never by timestamp, never by pattern, never by "recent".**
//
// ── WHY THAT RULE NEEDED A CHECK AND NOT JUST A PARAGRAPH ───────────────────
//
// Every live script in this repository currently FOLLOWS it — each DELETE carries `id = $1` with a
// `LIKE 'verify-%'` as a second, narrowing condition rather than as the selector. That is the rule
// obeyed correctly, by discipline.
//
// Discipline is not a guard. The `railway ssh --service` trap was written down in eight documents
// and was still wrong in 254 commands. A rule with no check is a rule that holds until the first
// person who has not read the paragraph, and the failure mode here is deleting a customer's data
// from production.
//
// ── WHAT IS REQUIRED ───────────────────────────────────────────────────────
//
//   A DELETE in a script that can reach production must be scoped by an explicit identifier —
//   `id = $N`, `id = ANY($N)`, or an equivalent `<something>_id = $N`. A time window or a bare
//   pattern may NARROW a delete; it may never be the only thing scoping it.
//
// ── WHAT THIS DOES NOT CLAIM ───────────────────────────────────────────────
//
// It does not check that the id was one the script created — that is not decidable from the text,
// and claiming it would be the kind of guard that reads as protection and delivers nothing. It
// checks the property that is decidable, which is the one the incident turned on: whether anything
// other than an identifier is doing the scoping.
//
// It also leaves the repository's second rule — *"never assert a table is empty"* — to review. A
// COUNT with no id filter is not reliably distinguishable from a legitimate census, and a checker
// with false positives on prose-like SQL would get switched off.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'scripts');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, fix) => { console.log(`  FAIL  ${m}`); if (fix) console.log(`        → ${fix}`); fail += 1; };

// A DELETE and everything up to the end of its statement. Template literals in this repository put
// the SQL on several lines, so the match runs to a backtick, a semicolon or a closing paren.
const DELETES = /DELETE\s+FROM\s+([a-z_][a-z0-9_]*)([\s\S]*?)(?=`|;|\)\s*,|\)\s*\))/gi;

// An explicit identifier predicate: `id = $1`, `user_id = $2`, `id = ANY($1)`, `id IN ($1`.
//
// The column must be `id` or end in `_id`, and both halves of that are deliberate. An earlier
// version wrote `[a-z_]*\bid`, which needs a word boundary before "id" — so it matched a bare `id`
// and MISSED `user_id`, flagging `DELETE FROM user_products WHERE user_id = $1` as unscoped when a
// foreign key to the fixture row is exactly the prescribed scoping. Dropping the boundary entirely
// would be worse in the other direction: `paid = $1` and `void = $1` both end in "id" and would
// read as identifier predicates, which is how a delete scoped by a BOOLEAN would pass.
// A LITERAL id counts too. `verify-ledger-migration-safety.js` inserts a fixture row with the
// hardcoded id 'legacy-shape' and deletes exactly that row two lines later — the rule followed
// precisely, with a constant instead of a captured variable. The placeholder-versus-literal
// distinction is about INJECTION, not about scoping, and a hardcoded fixture id has no injection
// surface. Requiring $N would have flagged correct code and taught the next reader to ignore this.
const BY_ID = /\b(id|[a-z_]+_id)\s*(=|IN)\s*(ANY\s*\()?\s*(\$\d+|'[^']+'|"[^"]+")/i;

// Scoping that must never stand alone.
const BY_TIME = /\b(created_at|updated_at|at|received_at|started_at)\s*[<>]=?\s*(NOW\(\)|CURRENT_|'|\$)/i;
const BY_INTERVAL = /INTERVAL\s*'/i;

/**
 * Unsafe deletes in `text`. Exported shape so the controls drive the same function as the scan — a
 * control that exercises a reimplementation proves nothing about the checker.
 */
function findUnsafeDeletes(text, rel) {
  const out = [];
  let m;
  DELETES.lastIndex = 0;
  while ((m = DELETES.exec(text)) !== null) {
    const table = m[1];
    const rest = m[2] || '';
    const line = text.slice(0, m.index).split('\n').length;
    if (BY_ID.test(rest)) continue;                 // scoped by an identifier — compliant
    const why = BY_INTERVAL.test(rest) || BY_TIME.test(rest)
      ? 'scoped by a TIME WINDOW with no identifier — this is the 2026-09-30 shape exactly'
      : /WHERE/i.test(rest)
        ? 'scoped by something other than an identifier'
        : 'NO WHERE CLAUSE AT ALL — this deletes the table';
    out.push({ rel, line, table, why, sql: `DELETE FROM ${table}${rest}`.replace(/\s+/g, ' ').slice(0, 110) });
  }
  return out;
}

// Scripts that can reach production: the live verifiers and anything whose name says it acts on a
// deployed database. Disposable-cluster checkers build their own database and may truncate it.
const files = fs.readdirSync(DIR)
  .filter((f) => /\.(js|mjs)$/.test(f))
  .filter((f) => /^verify-/.test(f) || /-live\.(js|mjs)$/.test(f))
  .filter((f) => f !== 'check-verification-cleanup-safety.js');

const findings = [];
for (const f of files) {
  let text;
  try { text = fs.readFileSync(path.join(DIR, f), 'utf8'); } catch { continue; }
  if (!/DELETE\s+FROM/i.test(text)) continue;
  findings.push(...findUnsafeDeletes(text, path.join('scripts', f)));
}

if (findings.length) {
  for (const v of findings.slice(0, 20)) {
    bad(`${v.rel}:${v.line} — ${v.why}`, `record each id as you insert it and delete exactly those: `
      + `DELETE FROM ${v.table} WHERE id = ANY($1)`);
    console.log(`        ${v.sql}`);
  }
  if (findings.length > 20) console.log(`  FAIL  …and ${findings.length - 20} more`);
} else {
  ok(`every DELETE in a production-reaching verification script is scoped by an explicit id `
    + `(${files.length} script(s) scanned)`);
}

// ── NEGATIVE CONTROLS ───────────────────────────────────────────────────────
{
  // THE REAL INCIDENT SQL. If this is not caught, the checker is decoration.
  const incident = findUnsafeDeletes(
    "await query(`DELETE FROM sitenex_deals WHERE created_at > NOW() - INTERVAL '10 minutes'`);", 'control');
  if (incident.length === 1 && /TIME WINDOW/.test(incident[0].why)) {
    ok('negative control: the actual 2026-09-30 statement IS caught, and named as that shape');
  } else bad('negative control failed: the statement that caused the incident would pass');

  const naked = findUnsafeDeletes('await query(`DELETE FROM prospects`);', 'control');
  if (naked.length === 1 && /NO WHERE CLAUSE/.test(naked[0].why)) {
    ok('negative control: a DELETE with no WHERE at all IS caught');
  } else bad('negative control failed: an unqualified DELETE passed');

  const byPattern = findUnsafeDeletes(
    "await query(`DELETE FROM users WHERE email LIKE 'verify-%'`);", 'control');
  if (byPattern.length === 1) ok('negative control: a delete scoped only by PATTERN IS caught');
  else bad('negative control failed: a pattern-only delete passed');

  // And the compliant forms must NOT be flagged, or the cheapest route to green is deleting the
  // cleanup — which leaks fixtures into production instead, trading one failure for another.
  const byId = findUnsafeDeletes(
    'await query(`DELETE FROM sitenex_deals WHERE id = ANY($1)`, [dealIds]);', 'control');
  if (byId.length === 0) ok('negative control: delete-by-id-array is NOT flagged');
  else bad('negative control failed: the prescribed form was flagged');

  // The real shape in this repository: an id predicate AND a narrowing pattern.
  const both = findUnsafeDeletes(
    "await query(`DELETE FROM users WHERE id=$1 AND email LIKE 'verify-os-%'`, [id]);", 'control');
  if (both.length === 0) {
    ok('negative control: an id predicate WITH a narrowing pattern is NOT flagged — belt and braces is fine');
  } else bad('negative control failed: the belt-and-braces form was flagged');

  // A FOREIGN KEY to the fixture row is scoping, and the first version of BY_ID missed it.
  const fk = findUnsafeDeletes(
    'await query(`DELETE FROM user_products WHERE user_id=$1`, [id]);', 'control');
  if (fk.length === 0) ok('negative control: a *_id foreign key predicate is NOT flagged');
  else bad('negative control failed: a foreign-key-scoped delete was flagged as unscoped');

  // But a boolean that merely ENDS in "id" is not an identifier, and must not read as one.
  const boolish = findUnsafeDeletes(
    'await query(`DELETE FROM invoices WHERE paid = $1`, [true]);', 'control');
  if (boolish.length === 1) ok('negative control: `paid = $1` is NOT accepted as an identifier');
  else bad('negative control failed: a boolean column ending in "id" passed as an id predicate');

  // A hardcoded fixture id is still an id.
  const literal = findUnsafeDeletes(
    "await q(`DELETE FROM email_log WHERE id = 'legacy-shape'`);", 'control');
  if (literal.length === 0) ok('negative control: a LITERAL fixture id is NOT flagged');
  else bad('negative control failed: a literal fixture id was treated as unscoped');

  // A time window is allowed when it only narrows an id-scoped delete.
  const narrowing = findUnsafeDeletes(
    'await query(`DELETE FROM runs WHERE id = $1 AND created_at > NOW() - INTERVAL \'1 hour\'`, [id]);', 'control');
  if (narrowing.length === 0) ok('negative control: a time window that only NARROWS an id delete is allowed');
  else bad('negative control failed: a narrowing time window was treated as the selector');
}

if (fail) { console.log(`\nFAIL  ${fail} problem(s)`); process.exit(1); }
console.log('\nPASS  no production-reaching verification script can delete a row it did not name');
process.exit(0);
