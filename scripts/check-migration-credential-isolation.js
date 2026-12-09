#!/usr/bin/env node
'use strict';
// ── CAN THE APPLICATION RUNTIME REACH THE MIGRATOR'S CREDENTIAL? ─────────────
//
//   node scripts/check-migration-credential-isolation.js ; echo $?
//
// Exit: 0 the application cannot reach it from code · 1 it can · 3 not executed
//
// Owner directive 2026-12-04: *"Ensure the release workflow cannot access privileged migration
// credentials through the application runtime."*
//
// ── THE PROPERTY SPLITS IN TWO, AND ONLY ONE HALF IS CODE ───────────────────
//
// 1. CODE. No module the application loads may read MIGRATION_DATABASE_URL. The migrator's
//    credential owns the schema; the application runs with no DDL by design (ENG-003). A single
//    `process.env.MIGRATION_DATABASE_URL` anywhere under src/ or in server.js would hand the
//    running web process the ability to alter or drop the schema it serves.
//
// 2. ENVIRONMENT. The variable must not be PRESENT in the application process's environment at
//    all. Code that never reads it is not the same as a process that cannot read it: anything
//    executing inside that container — an injection, a debug endpoint, `railway ssh` — reads
//    process.env directly and does not care what the repository does.
//
// This script proves (1) and CANNOT prove (2), because (2) is a fact about Railway variable
// placement rather than about this tree. It says so explicitly rather than passing and letting a
// reader assume both halves were checked. Half a property reported as the whole one is the defect
// class this repository keeps paying for.
//
// ── WHY STATIC, AND WHY A PLANTED CONTROL ───────────────────────────────────
//
// A runtime check cannot establish this: the application would have to be started, and a module
// that reads the variable only on some code path would not be observed. So the question is asked of
// the source. A scanner that finds nothing is indistinguishable from a scanner that is broken, so
// the last section plants a violation in a copy of the tree and FAILS if the scanner misses it.
//
// Comments are stripped before scanning. src/lib/migrate-all.js:108 mentions the variable in prose
// describing how scripts/migrate.js works; counting that would make the check permanently red for
// documentation, and a check that cries wolf gets disabled. A mention inside a string literal is
// still counted — that direction is the safe one.

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const NEEDLE = 'MIGRATION_DATABASE_URL';
const EXIT_NOT_EXECUTED = 3;

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${d}`); };
const note = (m) => console.log(`  note  ${m}`);

// Strip // line comments and /* */ blocks. Deliberately simple: it does not understand strings, so
// a `//` inside a URL literal would truncate that line. That loses coverage rather than inventing
// it, and the planted control below is what proves the scanner still bites.
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/\/\/.*$/, ''))
    .join('\n');
}

function jsFilesUnder(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      jsFilesUnder(p, out);
    } else if (e.isFile() && e.name.endsWith('.js') && !e.name.endsWith('.test.js')) {
      out.push(p);
    }
  }
  return out;
}

// Every file the APPLICATION loads: server.js plus src/. scripts/ is excluded on purpose — that is
// where the migrator lives, and scripts/migrate.js reading this variable is the design, not a leak.
function applicationFiles(root) {
  const files = jsFilesUnder(path.join(root, 'src'));
  const server = path.join(root, 'server.js');
  if (fs.existsSync(server)) files.push(server);
  return files;
}

function violations(root) {
  const hits = [];
  for (const f of applicationFiles(root)) {
    let src;
    try { src = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
    if (!src.includes(NEEDLE)) continue;                 // cheap reject before stripping
    const lines = stripComments(src).split('\n');
    lines.forEach((line, i) => {
      if (line.includes(NEEDLE)) {
        hits.push({ file: path.relative(root, f), line: i + 1, text: line.trim().slice(0, 120) });
      }
    });
  }
  return hits;
}

console.log('MIGRATION CREDENTIAL ISOLATION');

// ── 1. THE APPLICATION'S OWN CODE ────────────────────────────────────────────
const appFiles = applicationFiles(ROOT);
if (appFiles.length < 50) {
  console.error(`  only ${appFiles.length} application file(s) found under src/ — this is not the`);
  console.error('  repository root, so a clean result would mean nothing.');
  process.exit(EXIT_NOT_EXECUTED);
}
ok(`${appFiles.length} application file(s) scanned (src/ + server.js; scripts/ excluded by design)`);

const found = violations(ROOT);
if (found.length) {
  bad(`${found.length} application file(s) read ${NEEDLE}`,
    found.map((h) => `${h.file}:${h.line}  ${h.text}`).join('\n          '));
  console.log('          The application runs with no DDL by design (ENG-003). A module that can');
  console.log('          read the migrator credential can alter the schema it serves.');
} else {
  ok(`no application module reads ${NEEDLE}`);
}

// ── 2. THE POOL IS BUILT FROM THE APPLICATION'S OWN URL ──────────────────────
//
// Narrower and more direct than the sweep: whatever else the tree does, the connection the
// application actually opens must come from DATABASE_URL.
const dbPath = path.join(ROOT, 'src', 'lib', 'db.js');
if (!fs.existsSync(dbPath)) {
  bad('src/lib/db.js is missing', 'the application connection could not be located');
} else {
  const db = stripComments(fs.readFileSync(dbPath, 'utf8'));
  const poolFromAppUrl = /connectionString:\s*process\.env\.DATABASE_URL/.test(db);
  const poolFromMigUrl = db.includes(NEEDLE);
  poolFromAppUrl
    ? ok('src/lib/db.js builds its pool from DATABASE_URL')
    : bad('src/lib/db.js does not build its pool from process.env.DATABASE_URL',
      'the application connection could not be confirmed');
  poolFromMigUrl
    ? bad(`src/lib/db.js mentions ${NEEDLE} in code`, 'the application pool must never see it')
    : ok(`src/lib/db.js never mentions ${NEEDLE}`);
}

// ── 3. THE APPLICATION SERVICE RUNS NO PRIVILEGED PRE-DEPLOY ─────────────────
//
// Owner directive 2026-12-04 item 1: *"remove the privileged application pre-deploy command."*
//
// railway.json's preDeployCommand runs on the APPLICATION service, with the APPLICATION's
// variables, on every deploy — including deploys that are not releases, such as the env-var
// redeploy during a credential rotation. It carried
// `node scripts/migrate-inquiry-direction-check.js --apply`, which is DDL: ALTER TABLE … DROP
// CONSTRAINT / ADD CONSTRAINT.
//
// Three reasons it is gone rather than merely unused:
//
//   1. IT IS ALREADY IN THE CHAIN. src/lib/db.js:1021-1023 widens the same constraint inside
//      migrateSchemas(), which is SCHEMA_STEPS[2] with required: true.
//      scripts/check-inquiry-constraint-in-chain.js proves it on a database that starts with
//      production's narrow constraint and real rows — including the negative control, without
//      which "the insert succeeded afterwards" would be equally true of a dropped CHECK.
//   2. BOOT ALREADY FAILS CLOSED WITHOUT IT. src/lib/schema-ready.js REQUIRED_CHECK_VALUES holds
//      ['inquiry_messages', 'inquiry_messages_direction_check', 'outbound_pending'], so an
//      unwidened constraint stops the server starting rather than producing a runtime violation
//      on the first drafted buyer letter.
//   3. UNDER ENG-003 IT WOULD BREAK EVERY DEPLOY. The restricted application role will not own
//      inquiry_messages, so the script would correctly refuse — "not a member of the owner, ALTER
//      TABLE requires ownership" — and a failing preDeployCommand blocks the deploy. The
//      privileged pre-deploy is not just redundant; it is incompatible with the role separation
//      it would have to run under.
//
// So this asserts the absence. A removal with nothing watching it comes back.
// Railway configuration moved from Config as Code (railway.json) to Infrastructure as Code
// (.railway/railway.ts) on 2026-12-09. Both are inspected: the IaC file is what Railway reads now,
// and a railway.json that comes back must not reintroduce the pre-deploy either. Having NEITHER is a
// failure, not a skip — "skipped" was how this assertion would have gone quiet on the migration.
const DDL = /migrate|ALTER\s+TABLE|CREATE\s+TABLE|--apply/i;
function preDeployFindings(root) {
  const out = { files: 0, commands: [], errors: [] };
  const json = path.join(root, 'railway.json');
  if (fs.existsSync(json)) {
    out.files += 1;
    try {
      const cfg = JSON.parse(fs.readFileSync(json, 'utf8'));
      const pre = cfg.deploy && cfg.deploy.preDeployCommand;
      for (const c of pre == null ? [] : (Array.isArray(pre) ? pre : [pre])) out.commands.push({ file: 'railway.json', cmd: String(c) });
    } catch (e) { out.errors.push(`railway.json does not parse: ${e.message}`); }
  }
  const ts = path.join(root, '.railway', 'railway.ts');
  if (fs.existsSync(ts)) {
    out.files += 1;
    // Comments stripped, so prose about pre-deploys is not a declaration. Any key whose name says
    // pre-deploy is collected with the rest of its line: the DSL's exact field name is not
    // documented, so the match is on the name, not on one spelling of it.
    const src = fs.readFileSync(ts, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    const re = /["']?pre[-_]?deploy\w*["']?\s*:\s*([^\n]*)/gi;
    let m;
    while ((m = re.exec(src))) out.commands.push({ file: '.railway/railway.ts', cmd: m[1].trim() });
  }
  return out;
}
{
  const f = preDeployFindings(ROOT);
  for (const e of f.errors) bad(e);
  if (!f.files) {
    bad('neither .railway/railway.ts nor railway.json exists', 'the pre-deploy assertion has nothing to inspect');
  } else if (!f.commands.length) {
    ok('the Railway configuration declares no pre-deploy command on the application service');
  } else {
    const ddl = f.commands.filter((c) => DDL.test(c.cmd));
    ddl.length
      ? bad(`the Railway configuration runs ${ddl.length} privileged pre-deploy command(s) on the application service`,
        `${ddl.map((c) => `${c.file}: ${c.cmd}`).join(' | ')}\n          Migrations belong in the release path (scripts/release.sh → `
        + 'release-migrate.js) under MIGRATION_DATABASE_URL, not on every deploy under the '
        + "application's own credential.")
      : ok(`the Railway configuration's ${f.commands.length} pre-deploy command(s) apply no schema changes`);
  }
}

// ── 4. THE SCANNER BITES — PLANTED VIOLATION ─────────────────────────────────
//
// A clean sweep and a broken sweep look identical. So: a copy of the tree with one line added,
// scanned by the same function. If this does not go red, section 1 proved nothing.
let tmp = null;
try {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'credisol-'));
  const planted = path.join(tmp, 'src', 'lib');
  fs.mkdirSync(planted, { recursive: true });
  // 50+ files so the section-1 floor is met in the copy too, one of which is the violation.
  for (let i = 0; i < 60; i += 1) {
    fs.writeFileSync(path.join(planted, `filler${i}.js`), 'module.exports = {};\n');
  }
  fs.writeFileSync(path.join(planted, 'leak.js'),
    `const u = process.env.${NEEDLE};\nmodule.exports = { u };\n`);
  // And a comment-only mention, which must NOT be counted — the real tree has one of these.
  fs.writeFileSync(path.join(planted, 'prose.js'),
    `// scripts/migrate.js assigns ${NEEDLE} before requiring db\nmodule.exports = {};\n`);

  const control = violations(tmp);
  const leaked = control.filter((h) => h.file.endsWith('leak.js'));
  const prose = control.filter((h) => h.file.endsWith('prose.js'));
  leaked.length === 1
    ? ok('planted control: the scanner catches a real read')
    : bad(`planted control: the scanner MISSED it (${leaked.length} hit(s))`,
      'section 1 cannot be trusted — a clean result would be meaningless');
  prose.length === 0
    ? ok('planted control: a comment-only mention is NOT counted')
    : bad('planted control: a comment was counted as a read',
      'the check would be permanently red for documentation and would get disabled');
  // The pre-deploy check bites too: a copy with the removed DDL pre-deploy put back.
  fs.mkdirSync(path.join(tmp, '.railway'), { recursive: true });
  fs.writeFileSync(path.join(tmp, '.railway', 'railway.ts'),
    '// preDeployCommand: prose only, not a declaration\nservice("x", {\n  preDeployCommand: "node scripts/migrate-inquiry-direction-check.js --apply",\n});\n');
  const pd = preDeployFindings(tmp).commands.filter((c) => DDL.test(c.cmd));
  pd.length === 1
    ? ok('planted control: a privileged pre-deploy in .railway/railway.ts is caught (and its comment is not)')
    : bad(`planted control: the pre-deploy check found ${pd.length} privileged command(s), expected 1`,
      'the Railway configuration assertion cannot be trusted');
} catch (e) {
  bad('the planted control could not run', e.message);
} finally {
  if (tmp) { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* best effort */ } }
}

// ── 5. THE HALF THIS CANNOT PROVE, STATED ────────────────────────────────────
console.log('');
note('WHAT THIS DOES NOT ESTABLISH — the environment half.');
note(`  Code that never reads ${NEEDLE} is not a process that cannot read it. If the variable`);
note('  is set on the application service, the web process holds the migrator credential in');
note('  process.env regardless of this result, and anything running inside that container reads');
note('  it directly.');
note('  Measured on production 2026-12-04: MIGRATION_DATABASE_URL and DATABASE_URL are');
note('  byte-identical and both the postgres superuser, so there is no separation to protect');
note('  yet — and once ENG-003 lands there will be. At that point the variable belongs ONLY in');
note('  the migration job\'s environment, never on the application service.');
note('  That is a Railway variable-placement fact, not a repository fact. It is an owner action');
note('  and it is listed in the production release sequence.');

console.log('');
console.log(fail
  ? `  ${fail} failure(s) — the application can reach the migrator credential from code.`
  : '  The application cannot reach the migrator credential from code.');
process.exit(fail ? 1 : 0);
