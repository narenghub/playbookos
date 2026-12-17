#!/usr/bin/env node
// ── EVERY `railway ssh` IN THIS REPOSITORY NAMES ITS SERVICE ────────────────
//
//   node scripts/check-railway-ssh-commands.js;  echo $?
//
// ── WHY THIS EXISTS, MEASURED ───────────────────────────────────────────────
//
// `--service` IS NOT OPTIONAL. The CLI's linked service in this project is **Postgres**, so a bare
// `railway ssh` opens a shell in the DATABASE container — where there is no `node` and no `/app`.
// The error is `node: command not found`, which reads as a broken deploy and is nothing of the kind.
// On 2026-11-10 that cost a round of debugging before the PATH (/usr/lib/postgresql/18/bin, no
// /app) gave it away.
//
// That trap was WRITTEN DOWN in eight separate documents, in prose, as a warning. It was still
// present in **254 copy-pasteable commands across 152 files** on 2026-12-14 — including
// `docs/deploy/RELEASE.md`'s own migration step and three commands in
// `docs/security/rotation-order.md`, the procedure for rotating exposed credentials. A warning in
// prose next to a wrong command loses to the wrong command, every time, because the command is what
// gets pasted.
//
// So the warning is now a CHECK. This is the same move the budget, harvest and send-gate commits
// made: a guard that reads as protection and delivers nothing is the defect class this repository
// keeps correcting, and a documented caveat nobody can execute against is exactly that.
//
// ── WHAT IS REQUIRED, AND WHY EACH PART ────────────────────────────────────
//
//   1. `--service <name>` — without it the command lands in the wrong container.
//   2. An ABSOLUTE script path (`/app/scripts/...`) — the `verify-*` scripts resolve
//      `require('../src/lib/...')` relative to THEMSELVES, and the remote cwd is not guaranteed.
//
// ── WHAT THIS DELIBERATELY DOES NOT FLAG ───────────────────────────────────
//
// PROSE ABOUT the trap. Eight documents explain it in sentences like "a bare `railway ssh` opens a
// shell in the database container" — that is the explanation, and flagging it would pressure the
// next person to DELETE the warning to get the check green. A check that makes someone remove
// documentation is worse than no check.
//
// The rule is therefore narrow and mechanical: a `railway ssh` followed by a QUOTED COMMAND is an
// invocation and must be correct. A `railway ssh` mentioned in a sentence is prose and is left
// alone. The negative controls at the bottom prove both halves.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SEARCH = ['docs', 'scripts', 'src', 'public'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'coverage', 'dist']);

// An INVOCATION: `railway ssh`, optional flags, WHITESPACE, then a quoted command. The quote is
// what separates a command somebody will paste from a sentence somebody will read.
//
// THE REQUIRED WHITESPACE IS LOAD-BEARING, and the first version of this regex did not have it.
// Markdown prose writes the trap as `` `railway ssh` `` — an inline code span whose CLOSING backtick
// sits immediately after `ssh`. Without the `\s`, that closing backtick reads as an opening quote,
// the following sentence reads as the command, and the next backtick closes it: every document
// explaining this trap gets flagged, and the cheapest route to a green check becomes deleting the
// warning. A real invocation always has a space before its quote; an inline code span never does.
const INVOCATION = /railway\s+ssh\b([^\n'"`]*\s)(['"`])([^'"`\n]*)\2/g;

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, fix) => { console.log(`  FAIL  ${m}`); if (fix) console.log(`        → ${fix}`); fail += 1; };

function walk(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|mjs|sh|md|json|txt)$/.test(e.name)) out.push(p);
  }
  return out;
}

/**
 * Every railway-ssh invocation in `text`, with what is wrong with it.
 * Exported shape so the negative controls below drive the same function the scan does — a control
 * that tests a reimplementation proves nothing about the checker.
 */
function findViolations(text, rel) {
  const out = [];
  let m;
  INVOCATION.lastIndex = 0;
  while ((m = INVOCATION.exec(text)) !== null) {
    const flags = m[1] || '';
    const command = m[3] || '';
    const line = text.slice(0, m.index).split('\n').length;

    // ── IS THIS LINE A STEP, OR A SENTENCE? ─────────────────────────────────
    //
    // A quoted command is not enough on its own. Two places in this repository RECORD THE INCIDENT
    // in prose — "`railway ssh 'pg_dump …'` returned `command not found` on 2026-11-06" — which is
    // a sentence about the exact failure this checker exists to prevent. Flagging those would mean
    // the cheapest way to green is deleting the incident record, and the incident record is the
    // reason anybody believes the rule.
    //
    // An executable step has the command at the START of its line, once comment markers and
    // indentation are stripped. A sentence has words in front of it. That is mechanical, and it
    // separates the two cases without guessing at intent.
    const rawLine = text.split('\n')[line - 1] || '';
    const stripped = rawLine.replace(/^\s*(\/\/+|#+|\*)?\s*/, '');
    if (!/^`?railway\s+ssh\b/.test(stripped)) continue;
    if (!/--service\s+\S/.test(flags)) {
      out.push({ rel, line, why: 'no --service, so this lands in the Postgres container', command });
      continue;
    }
    // Only a `node <script>` invocation needs the absolute path; `psql`, `env`, `ls` and the rest
    // are unaffected by where the script tree is.
    const node = command.match(/\bnode\s+(\S+)/);
    if (node && !node[1].startsWith('/')) {
      out.push({ rel, line, why: `relative script path '${node[1]}' — the remote cwd is not guaranteed`, command });
    }
  }
  return out;
}

const files = SEARCH.flatMap((d) => walk(path.join(ROOT, d), []));
const violations = [];
for (const f of files) {
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
  if (!text.includes('railway ssh')) continue;
  // THIS FILE IS EXEMPT FROM ITSELF, and only this file. Its negative controls are deliberately
  // malformed invocations — that is what makes them controls — so scanning itself would report its
  // own fixtures as findings and there would be no way to be green except to delete the proof that
  // the checker works. Exactly one exemption, named, rather than a pattern others can grow into.
  if (path.relative(ROOT, f) === path.join('scripts', 'check-railway-ssh-commands.js')) continue;
  violations.push(...findViolations(text, path.relative(ROOT, f)));
}

if (violations.length) {
  for (const v of violations.slice(0, 25)) {
    bad(`${v.rel}:${v.line} — ${v.why}`, `railway ssh --service playbookos 'node /app/scripts/<name>.js'`);
  }
  if (violations.length > 25) console.log(`  FAIL  …and ${violations.length - 25} more`);
} else {
  ok(`every railway-ssh invocation names a service and uses an absolute script path (${files.length} files scanned)`);
}

// ── NEGATIVE CONTROLS ───────────────────────────────────────────────────────
//
// A checker that cannot fail is worse than no checker, and a checker that flags the documentation
// explaining the trap would get the documentation deleted. Both halves are proven here against the
// real function rather than asserted in a comment.
{
  const caught = findViolations("railway ssh 'node scripts/migrate.js'", 'control');
  if (caught.length === 1 && /no --service/.test(caught[0].why)) {
    ok('negative control: a bare `railway ssh` with a quoted command IS caught');
  } else bad('negative control failed: a bare invocation was not caught');

  const rel = findViolations("railway ssh --service playbookos 'node scripts/migrate.js'", 'control');
  if (rel.length === 1 && /relative script path/.test(rel[0].why)) {
    ok('negative control: a relative script path IS caught even with --service');
  } else bad('negative control failed: a relative script path was not caught');

  const good = findViolations("railway ssh --service playbookos 'node /app/scripts/migrate.js'", 'control');
  if (good.length === 0) ok('negative control: a correct invocation is NOT flagged');
  else bad('negative control failed: a correct invocation was flagged');

  // THE IMPORTANT ONE. The prose that warns about this trap must stay flaggable-free, or the cheapest
  // way to a green check becomes deleting the warning.
  const prose = findViolations(
    'The linked service is Postgres, so a bare `railway ssh` opens a shell in the database container '
    + '— no `node`, no `/app`, and the error reads as a broken deploy.', 'control');
  if (prose.length === 0) {
    ok('negative control: PROSE explaining the trap is not flagged — the warning can stay');
  } else bad('negative control failed: the documentation explaining this trap would have to be deleted');

  // THE SECOND IMPORTANT ONE. Two places record the 2026-11-06 incident in a sentence. A checker
  // that flags those trades an incident record for a green tick.
  const incident = findViolations(
    "available — `railway ssh 'pg_dump …'` returned `command not found` on 2026-11-06.", 'control');
  if (incident.length === 0) {
    ok('negative control: a SENTENCE recording the incident is not flagged — the record can stay');
  } else bad('negative control failed: the incident record would have to be deleted to pass');

  // But a step is still a step, even inside a comment with a trailing note.
  const step = findViolations("//   railway ssh 'node scripts/x.js'    # dry run", 'control');
  if (step.length === 1) ok('negative control: a commented STEP is still checked');
  else bad('negative control failed: a commented step escaped the check');

  // And a non-node command needs no absolute path.
  const psql = findViolations("railway ssh --service Postgres 'psql -c \\\\l'", 'control');
  if (psql.length === 0) ok('negative control: a non-node command is not forced to an absolute path');
  else bad('negative control failed: a psql invocation was flagged for a path it does not use');
}

if (fail) { console.log(`\nFAIL  ${fail} problem(s)`); process.exit(1); }
console.log('\nPASS  no railway-ssh command in this repository can land in the wrong container');
process.exit(0);
