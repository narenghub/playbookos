#!/usr/bin/env node
// ── NO CALLER MAY INHERIT A CEILING THE FOUNDER DID NOT SET ─────────────────
//
//   node scripts/check-budget-ceiling-wiring.js
//
// Owner directive 2026-12-09 §3: "Total Cloud Office AI and tool expenditure of $20 per day... The
// $20 budget is an aggregate pilot budget, not $20 per employee or per policy." And §4: "Do not
// report the $20 ceiling as enforced until actual invocation coverage and budget accounting are
// demonstrated."
//
// budget.js carries two numbers. DAILY_CAP_USD is the MECHANISM's default at $100, asserted at
// $100 by check-office-governed-ai-db.js, so it is a deliberate platform figure. PILOT_AGGREGATE_USD
// is the FOUNDER's figure at $20. They are not the same number, and the difference is only visible
// at a call site: an enforcement call that omits capUsd silently takes $100.
//
// That is exactly what office/ai.js did — on the single path every governed AI call goes through.
// The ceiling was not wrong in the mechanism; it was never asked for at the one place that mattered.
// A grep for "20" anywhere would have found the policy file and reported health.
//
// So this asserts the wiring, in three parts:
//
//   1. every enforcement call in src/ states its cap
//   2. aggregateCeilingUsd CLAMPS rather than defaults — asking for more yields the aggregate
//   3. the policy configuration's declared caps do not EXCEED the aggregate
//
// Exit status is the verdict.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');

// The functions that take a daily dollar ceiling. `assess` is included: it is read-only, but its
// returned capUsd is what surfaces on a dashboard, and a dashboard reporting a $100 ceiling while
// the founder set $20 is the misreport §4 forbids.
const ENFORCERS = ['enforceHierarchy', 'enforce', 'assess', 'consequentialReleaseGate'];

function jsFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) jsFiles(p, out);
    else if (e.name.endsWith('.js') && !e.name.endsWith('.test.js')) out.push(p);
  }
  return out;
}

const strip = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

const findings = [];
let callsChecked = 0;

// ── 1. EVERY ENFORCEMENT CALL STATES ITS CAP ────────────────────────────────
for (const file of jsFiles(SRC)) {
  const rel = path.relative(ROOT, file);
  // budget.js defines these; it is the mechanism and sets its own defaults.
  if (rel === path.join('src', 'lib', 'office', 'budget.js')) continue;
  const code = strip(fs.readFileSync(file, 'utf8'));

  for (const fn of ENFORCERS) {
    // TWO CALL FORMS, AND THE FIRST VERSION OF THIS ONLY MATCHED ONE. It required an identifier
    // named `budget` before the dot, so it found approval.js and ai.js and reported "2 call sites
    // checked" — while missing autonomy-policy.js, which calls
    // `require('./budget').assess(...)`. The one file whose ceiling this directive is about was
    // invisible to the check written to police it. A guard that counts what it can see and prints
    // a pass is the defect this whole release has been spent removing, so both forms are matched.
    const re = new RegExp(
      `(?:\\b(?:budget|BUDGET)|require\\(\\s*['"][^'"]*budget['"]\\s*\\))\\s*\\.\\s*${fn}\\s*\\(`,
      'g');
    let m;
    while ((m = re.exec(code)) !== null) {
      callsChecked += 1;
      // Take the next 600 characters of the call; capUsd, if stated, is in the options object.
      const window = code.slice(m.index, m.index + 600);
      // Cut the window at the first line that is clearly past the call, so a LATER call's capUsd
      // cannot satisfy an earlier call that omitted it.
      const end = window.indexOf('\n  }, deps');
      const callText = end >= 0 ? window.slice(0, end) : window;
      if (!/capUsd/.test(callText)) {
        const line = code.slice(0, m.index).split('\n').length;
        findings.push(`${rel}:${line} calls budget.${fn}() without stating capUsd — it will inherit `
          + 'the $100 mechanism default, not the founder\'s aggregate');
      }
    }
  }
}

// ── 2. THE CLAMP MUST CLAMP ─────────────────────────────────────────────────
const budget = require('../src/lib/office/budget');
const AGG = budget.PILOT_AGGREGATE_USD;

if (!(typeof AGG === 'number' && Number.isFinite(AGG) && AGG > 0)) {
  findings.push(`PILOT_AGGREGATE_USD is not a usable figure: ${AGG}`);
} else {
  const cases = [
    [undefined, AGG, 'omitting a cap must yield the aggregate, not the mechanism default'],
    [AGG * 10, AGG, 'asking for more than the aggregate must yield the aggregate'],
    [AGG, AGG, 'asking for exactly the aggregate must yield it'],
    [AGG / 4, AGG / 4, 'a policy may be MORE restrictive than the aggregate'],
    [-1, AGG, 'a negative figure must not buy a larger allowance than a well-formed one'],
    ['not a number', AGG, 'an unreadable figure must fall to the aggregate'],
    [null, AGG, 'null must fall to the aggregate'],
  ];
  for (const [input, want, why] of cases) {
    const got = budget.aggregateCeilingUsd(input);
    if (got !== want) findings.push(`aggregateCeilingUsd(${JSON.stringify(input)}) = ${got}, want ${want} — ${why}`);
  }
  if (budget.DAILY_CAP_USD <= AGG) {
    // Not a failure in itself, but it would make part 1 of this check meaningless, and a reader
    // should know the two numbers have converged rather than assume this check still bites.
    console.log(`  note: DAILY_CAP_USD (${budget.DAILY_CAP_USD}) is no longer above the aggregate `
      + `(${AGG}); part 1 of this check now guards nothing. Re-read it before trusting it.`);
  }
}

// ── 3. NO POLICY DECLARES MORE THAN THE AGGREGATE ───────────────────────────
try {
  const cfg = require('../data/autonomy-policies-initial.json');
  const list = Array.isArray(cfg) ? cfg : (cfg.policies || []);
  for (const p of list) {
    const declared = p && p.terms && p.terms.bounds && p.terms.bounds.max_ai_spend_usd_per_day;
    if (declared === undefined) continue;
    if (Number(declared) > AGG) {
      findings.push(`policy ${p.key || p.id} declares max_ai_spend_usd_per_day ${declared}, above the `
        + `$${AGG} aggregate. It is clamped at runtime, but a configuration that states a figure it `
        + 'cannot have is a configuration that will be read as permission');
    }
  }
} catch (e) {
  findings.push(`the policy configuration could not be read, so its caps could not be cleared: ${e.message}`);
}

// ── THE CHECK MUST BE ABLE TO FAIL ──────────────────────────────────────────
//
// Part 1 passes trivially if the regex matches nothing. There are known call sites, so a zero count
// means the scan is broken and the result is meaningless.
if (callsChecked < 2) {
  console.log(`\nFAIL  only ${callsChecked} enforcement call(s) were found in src/. The scan is not `
    + 'reading the code; this proved NOTHING.\n');
  process.exit(1);
}

console.log(`  checked ${callsChecked} enforcement call site(s) in src/; aggregate is $${AGG}/day`);

if (findings.length) {
  console.log(`\nFAIL  ${findings.length} finding(s):`);
  for (const f of findings) console.log(`   ✗ ${f}`);
  console.log('');
  process.exit(1);
}

console.log('\nPASS  every enforcement call states its ceiling, the clamp cannot be raised by a');
console.log(`      caller, and no policy declares more than the $${AGG}/day aggregate.\n`);
process.exit(0);
