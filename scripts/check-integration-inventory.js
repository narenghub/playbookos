#!/usr/bin/env node
//
// IS THIS CAPABILITY WIRED, OR DOES IT MERELY EXIST?
//
// Owner directive 2026-12-06 item 2: *"Identify orphaned modules, demo-only callers, disconnected
// schedulers and unused tables."*
//
// WHY A SCRIPT RATHER THAN A SURVEY. Twice in two days a module was found that was correct,
// tested, and called by nothing in the product:
//
//   · `office/requirement-extraction.js` already returned {32, each} and {250, each} for the
//     Microset notice. Its ONLY non-test caller was `scripts/federal-pipeline-demo.js`, so
//     `solicitation_requirements` held zero rows and the feasibility panel reported "no quantities
//     stated in the notice" while the quantities sat on screen directly above it.
//   · `connectors/source-state.js` — my own, written yesterday and honestly labelled unwired.
//
// A prose audit finds those by accident. This finds them on purpose, and keeps finding them.
//
// ── WHAT COUNTS AS A REAL CALLER ────────────────────────────────────────────
//
// A caller is REAL when it sits on a path the product actually executes: `src/api/**` (a route),
// `server.js` (a scheduled job), or another `src/lib/**` module that is itself reachable. It is
// NOT real when the only references are:
//
//   · `*.test.js`            — a test proves behaviour, not that anything uses it
//   · `scripts/*demo*.js`    — a demonstration is a caller nobody in production is
//   · `scripts/verify-*.js`  — same
//   · a comment              — the single largest source of false "callers", and the reason this
//                              script strips comments before counting rather than grepping raw
//
// That last one matters: `grep -rn requirement-extraction src/` returns four hits and THREE are
// prose. A grep-based audit would have called it wired.
//
// ── WHAT THIS DOES NOT DO ───────────────────────────────────────────────────
//
// It does not judge whether a capability is CORRECT, only whether it is connected. A wired module
// that returns wrong answers passes here and fails elsewhere, which is the right division: this
// answers "would anything happen if I deleted it", and nothing more.
//

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

let pass = 0; let fail = 0; let warn = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };
const flag = (m, d) => { warn += 1; console.log(`  WARN  ${m}${d ? `\n          ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);

// ── file walking ────────────────────────────────────────────────────────────

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      walk(p, out);
    } else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

/**
 * Strip line and block comments, and string literals, so a module name inside prose or inside a
 * message never counts as a reference. Crude but conservative in the right direction: it can drop
 * a real reference (producing a false ORPHAN, which a reader will investigate) far more easily
 * than it can invent one (producing a false WIRED, which a reader would believe).
 */
function stripNonCode(src) {
  // ⚠️ COMMENTS ONLY. My first version also blanked string literals — which destroyed the very
  // thing being matched, because a require path IS a string literal:
  //     require('../lib/office/fulfillment-feasibility')  →  require('')
  // Every one of the twelve capabilities came back ORPHANED and server.js came back with zero cron
  // registrations, which is how I knew the detector was wrong rather than the codebase: I had just
  // read prpa.routes.js:49 requiring one of them.
  //
  // The header of this file predicted this exact failure mode — "it can drop a real reference,
  // producing a false ORPHAN" — and I shipped it anyway. Writing the hazard down is not the same
  // as checking for it, which is the same gap as every other defect found this week.
  //
  // Comments are the real false-positive source (three of the four `requirement-extraction`
  // mentions in src/ are prose), and they are still stripped. A module name inside a non-require
  // string is rare and would at worst over-report WIRED for one capability, which a reader can
  // check against the named caller printed beside it.
  // ⚠️ LINE COMMENTS FIRST, AND THE ORDER IS LOAD-BEARING.
  //
  // Stripping block comments first swallowed real code. The first `/*` in
  // `src/api/prpa.routes.js` is INSIDE a line comment:
  //
  //     // ── WHY EVERY PATH HERE IS /prpa/tracker/* AND NOT /prpa/* ──────────
  //
  // so the block stripper read `/prpa/tracker/*` as an opener and consumed everything up to the
  // next `*/`, hundreds of lines later — including a `require('../lib/office/requirement-matching')`
  // I had just added. The check then reported that capability as DEMO-ONLY while its caller sat
  // in the file. Twice now this detector has produced a false ORPHAN; both times the fix was in
  // the detector, and both times I found it by disbelieving the output rather than the code.
  //
  // Removing line comments first means a `/*` inside one is already gone. The `[^:]` guard keeps
  // `http://` from being read as a comment, and a `//` inside a genuine block comment is harmless
  // because the `/*` and `*/` delimiters survive to be matched in the second pass.
  let s = src.split('\n').map((l) => l.replace(/(^|[^:])\/\/.*$/, '$1 ')).join('\n');
  s = s.replace(/\/\*[\s\S]*?\*\//g, ' ');
  return s;
}

const ALL = walk(path.join(ROOT, 'src'))
  .concat(walk(path.join(ROOT, 'scripts')))
  .concat([path.join(ROOT, 'server.js')].filter(fs.existsSync));

const CODE = new Map();   // abs path -> comment-stripped source
for (const f of ALL) {
  try { CODE.set(f, stripNonCode(fs.readFileSync(f, 'utf8'))); } catch (e) { /* unreadable */ }
}

const rel = (f) => path.relative(ROOT, f);
const isTest = (f) => /\.test\.js$/.test(f);
const isDemo = (f) => /scripts\/.*(demo|verify-|capture-|seed-)/.test(rel(f));
const isApp = (f) => {
  const r = rel(f);
  return (r.startsWith('src/') || r === 'server.js') && !isTest(f);
};

/** Who requires this module, split by what kind of caller they are. */
function callersOf(moduleRelPath) {
  const base = path.basename(moduleRelPath, '.js');
  // Match a require of this module by filename, in code only.
  const re = new RegExp(`require\\([^)]*${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]?\\)`);
  const app = []; const tests = []; const demos = [];
  for (const [f, src] of CODE) {
    if (rel(f) === moduleRelPath) continue;
    if (!re.test(src)) continue;
    if (isTest(f)) tests.push(rel(f));
    else if (isDemo(f)) demos.push(rel(f));
    else if (isApp(f)) app.push(rel(f));
    else demos.push(rel(f));
  }
  return { app, tests, demos };
}

/** Does anything write to this table outside tests, migrations and DDL? */
function writersOf(table) {
  const re = new RegExp(`INSERT\\s+INTO\\s+${table}\\b`, 'i');
  const out = [];
  for (const [f, src] of CODE) {
    if (isTest(f)) continue;
    if (/migrate-all|schema\.js|-schema\.js/.test(rel(f))) continue;
    if (re.test(src)) out.push(rel(f));
  }
  return out;
}

// ── the capabilities that matter ────────────────────────────────────────────
//
// Deliberately BOUNDED, as the directive asks. These are the federal-procurement and
// autonomous-office capabilities the Director's workflow depends on — not every module in the
// repo. A capability absent from this list is not thereby blessed; it is out of scope for today.
const CAPABILITIES = [
  {
    name: 'requirement extraction',
    module: 'src/lib/office/requirement-extraction.js',
    table: 'solicitation_requirements',
    why: 'turns notice prose into structured quantities, CAS numbers and certifications',
  },
  {
    name: 'requirement matching',
    module: 'src/lib/office/requirement-matching.js',
    table: 'requirement_matches',
    why: 'decides what we hold against what a solicitation asks for',
  },
  {
    name: 'fulfilment feasibility',
    module: 'src/lib/office/fulfillment-feasibility.js',
    table: null,
    why: 'the verdict the Director reads on every opportunity',
  },
  {
    name: 'six-state source classifier',
    module: 'src/lib/connectors/source-state.js',
    table: null,
    why: 'decides whether a source may be shown as live',
  },
  {
    name: 'feed freshness',
    module: 'src/lib/connectors/feed-freshness.js',
    table: null,
    why: 'fresh/stale against each feed cadence',
  },
  {
    name: 'SAM SGS harvest',
    module: 'src/lib/connectors/sam-sgs-job.js',
    table: 'source_sync_runs',
    why: 'the discovery route itself',
  },
  {
    name: 'procurement agent',
    module: 'src/lib/agents/procurement-agent.js',
    table: null,
    why: 'prepares governed supplier RFQs',
  },
  {
    name: 'supplier RFQ rendering',
    module: 'src/lib/office/procurement-rfq.js',
    table: null,
    why: 'resolves the authorized signatory and renders the letter',
  },
  {
    name: 'landed cost',
    module: 'src/lib/office/landed-cost.js',
    table: null,
    why: 'refuses a margin while any cost component is missing',
  },
  {
    // STAGE 8 of the owner's chain, which did not exist. `commercial-terms` demanded a
    // supplier_quote_ref and then accepted any non-empty string, so the reference named nothing
    // checkable — a required field standing in for the evidence. The table is what the reference
    // now points at, and the inventory tracks BOTH the module and the table because a quotation
    // record nobody writes to is the same defect in a new place.
    name: 'supplier quotation evidence',
    module: 'src/lib/office/quotation-evidence.js',
    table: 'federal_supplier_quotations',
    why: 'a quote reference that names nothing is refused; labelled test evidence cannot approve',
  },
  {
    name: 'capability registry',
    module: 'src/lib/office/capability-registry.js',
    // `verified_capabilities`, not `company_capabilities`. My first list named the latter, which
    // does not exist — so the check reported an unfilled table that was never the table, while a
    // real write path sat in POST /federal/capabilities → REG.propose(). A false UNFILLED is as
    // corrosive as a false ORPHAN: both teach the reader to discount the output.
    table: 'verified_capabilities',
    why: 'what ABIOZEN can actually verifiably do',
  },
  {
    name: 'daily briefing',
    module: 'src/lib/agents/briefing-agent.js',
    table: 'ai_analyses',
    why: 'the management report',
  },
];

console.log('\nINTEGRATION INVENTORY — implementation, caller, persistence');
console.log(`  scanned ${CODE.size} files under src/, scripts/ and server.js\n`);

const orphans = [];
const demoOnly = [];
const unusedTables = [];

for (const cap of CAPABILITIES) {
  const abs = path.join(ROOT, cap.module);
  if (!fs.existsSync(abs)) {
    bad(`${cap.name}: module does not exist`, cap.module);
    continue;
  }
  const c = callersOf(cap.module);
  const where = `${cap.module}`;

  if (c.app.length) {
    ok(`${cap.name}: wired — called from ${c.app.slice(0, 3).join(', ')}`
      + `${c.app.length > 3 ? ` (+${c.app.length - 3})` : ''}`);
  } else if (c.demos.length) {
    demoOnly.push(cap.name);
    bad(`${cap.name}: DEMO-ONLY — no application caller`,
      `${where}\n          only: ${c.demos.join(', ')}`
      + `\n          ${cap.why} — so this capability does not happen in the product`);
  } else if (c.tests.length) {
    orphans.push(cap.name);
    bad(`${cap.name}: ORPHANED — tests only`,
      `${where}\n          only: ${c.tests.join(', ')}`
      + `\n          ${cap.why} — tested, and connected to nothing`);
  } else {
    orphans.push(cap.name);
    bad(`${cap.name}: ORPHANED — nothing references it at all`, where);
  }

  if (cap.table) {
    const w = writersOf(cap.table);
    if (w.length) {
      note(`    ${cap.table}: written by ${w.slice(0, 3).join(', ')}`);
    } else {
      unusedTables.push(cap.table);
      flag(`${cap.name}: table ${cap.table} has NO writer outside tests and migrations`,
        'the schema is there and nothing fills it — which is what "zero rows in production" '
        + 'looks like from the code side');
    }
  }
}

// ── scheduled jobs: registered, and reachable? ──────────────────────────────

console.log('\nSCHEDULERS');
const serverSrc = CODE.get(path.join(ROOT, 'server.js')) || '';
const cronNames = [...serverSrc.matchAll(/withAlerts\(\s*([A-Za-z_$][\w$]*|''|"")/g)].length;
const cronCalls = [...serverSrc.matchAll(/cron\.schedule\(/g)].length;
if (cronCalls > 0) {
  ok(`${cronCalls} cron registration(s) in server.js`);
} else {
  bad('no cron registrations found in server.js');
}
// A job gated behind an env flag is not broken, but it is not running either, and the difference
// between "scheduled" and "would be scheduled if somebody set a variable" is the whole point here.
const gated = [...serverSrc.matchAll(/process\.env\.([A-Z0-9_]+)\s*===\s*''/g)].map((m) => m[1]);
const relevant = [...new Set(gated)].filter((v) => /HARVEST|CRON|SCHED|ACTIVAT/.test(v));
if (relevant.length) {
  note(`    gated by environment: ${relevant.join(', ')} — these decide whether a job is `
    + 'registered at all, so a cleared flag means the schedule silently does not exist');
}

// ── verdict ─────────────────────────────────────────────────────────────────

console.log(`\n${pass + fail} capabilities: ${pass} wired · ${fail} not wired · ${warn} warning(s)`);
if (demoOnly.length) note(`DEMO-ONLY: ${demoOnly.join(', ')}`);
if (orphans.length) note(`ORPHANED:  ${orphans.join(', ')}`);
if (unusedTables.length) note(`UNFILLED TABLES: ${unusedTables.join(', ')}`);

// Exit non-zero on an unwired capability. This is a gate step, so the inventory cannot quietly
// regress — a module that becomes orphaned again fails the build rather than waiting to be noticed
// in a screenshot.
process.exit(fail > 0 ? 1 : 0);
