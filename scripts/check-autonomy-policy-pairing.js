#!/usr/bin/env node
// ── THE AUTHORIZATION AND ITS RECHECK MUST TRAVEL TOGETHER ───────────────────
//
//   scripts/check-autonomy-policy-pairing.js  → exit 0 = every caller that takes policy
//                                               authorization also rechecks it before release
//
// ── WHAT THIS CHECK IS FOR ───────────────────────────────────────────────────
//
// Directive 2026-12-09 §2: "Recheck policy validity and applicable limits immediately before
// consequential execution."
//
// `autonomy-policy.revalidateForRelease()` implements that recheck. But a function that exists and
// is not called satisfies nothing, and the gap it closes is invisible in testing: approval and
// execution are separated in time, so a policy revoked in that gap only matters on the one run
// where somebody revoked it. That is precisely the shape of failure this repository keeps paying
// for — the approve-then-send ordering found in `orchestrator.js:364-368`, and the departed
// signatory that `release()`'s own check exists because of.
//
// So the pairing is enforced here rather than remembered: a module that calls
// `considerForAutoApproval` and does not also call `revalidateForRelease` fails the build.
//
// ── WHAT IT IS NOT ───────────────────────────────────────────────────────────
//
// It is STATIC and it is weaker than the thing it approximates. It proves the recheck is PRESENT
// in the same module, not that it is called on the right approval, in the right order, or that its
// verdict is honoured. It cannot see indirection through a helper in another file. It is a floor:
// it makes "I forgot entirely" impossible, which is the common failure, and leaves "I called it
// wrongly" to review and to the unit tests.
//
// Wiring the recheck inside `release()` itself would make it structural and this check
// unnecessary. That change belongs to the owner of the shared approval path; until then, this.
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const SCAN_DIRS = ['src', 'scripts'];

const AUTHORIZE = 'considerForAutoApproval';
const RECHECK = 'revalidateForRelease';

// A CALL, not a mention. The first version matched the bare name, and the first file it flagged was
// the route test asserting that the founder surface does NOT call it — a true positive by the rule
// and a false one in substance. Requiring the open parenthesis is both more precise and more
// honest about what the check claims: that the authorization is INVOKED without its recheck.
const callsIt = (code, name) => new RegExp(`${name}\\s*\\(`).test(code);

// The module that DEFINES both, and its own tests, are not callers.
const EXEMPT = new Set([
  path.join('src', 'lib', 'office', 'autonomy-policy.js'),
  path.join('src', 'lib', 'office', 'autonomy-policy.test.js'),
  path.join('scripts', 'check-autonomy-policy-pairing.js'),
]);

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => {
  fail++; console.log(`  FAIL  ${m}`);
  if (d) console.log(String(d).split('\n').map((l) => `          ${l}`).join('\n'));
};

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// Comments are stripped before matching, so a module that only MENTIONS the authorization in prose
// is not treated as a caller — and, symmetrically, a module that satisfies the pairing with a
// commented-out recheck does not get credit for it.
function code(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^\s*\/\/.*$/gm, ' ')
    .replace(/([^:])\/\/.*$/gm, '$1');
}

function violations(files, rootDir) {
  const out = [];
  for (const abs of files) {
    const rel = path.relative(rootDir, abs);
    if (EXEMPT.has(rel)) continue;
    const c = code(fs.readFileSync(abs, 'utf8'));
    if (!callsIt(c, AUTHORIZE)) continue;
    if (!callsIt(c, RECHECK)) out.push(rel);
  }
  return out;
}

// ── the real scan ────────────────────────────────────────────────────────────

const files = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)));

if (!files.length) {
  // A mis-rooted walk produces a confident green on a repository full of violations.
  bad('scanned zero files — the walk is broken and this check would pass vacuously');
} else {
  ok(`scanned ${files.length} files across ${SCAN_DIRS.join(', ')}`);
}

// The thing being checked must itself exist. If `revalidateForRelease` were renamed or removed,
// every caller would trivially "pass" by containing neither name.
let api;
try {
  api = require('../src/lib/office/autonomy-policy');
} catch (e) {
  api = null;
  bad('could not load src/lib/office/autonomy-policy.js', e.message);
}
if (api) {
  for (const fn of [AUTHORIZE, RECHECK]) {
    if (typeof api[fn] === 'function') ok(`${fn}() is exported, so the pairing names something real`);
    else bad(`${fn}() is not exported — this check would pass vacuously against every caller`);
  }
}

const v = violations(files, ROOT);
if (!v.length) {
  ok(`every caller of ${AUTHORIZE}() also calls ${RECHECK}()`);
} else {
  bad(`${v.length} module(s) take policy authorization without rechecking it before release`,
    `${v.join('\n')}\n\n`
    + `§2 requires the recheck "immediately before consequential execution". Call\n`
    + `  const chk = await policy.${RECHECK}(ctx, { approvalId });\n`
    + `  if (!chk.valid) { /* do not release */ }\n`
    + `directly before approval.release(), in the same module.`);
}

// ── negative controls ────────────────────────────────────────────────────────
//
// Five guards in this repository have been found passing while testing nothing. A check with no
// negative control cannot distinguish "nothing is wrong" from "I am looking in the wrong place".

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-pairing-'));
try {
  const mk = (rel, body) => {
    const p = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };

  const planted = mk(path.join('src', 'planted-violation.js'),
    `const p = require('./lib/office/autonomy-policy');\nasync function go(ctx, id) {\n`
    + `  await p.${AUTHORIZE}(ctx, { approvalId: id });\n  return approval.release(ctx, { approvalId: id });\n}\n`);
  const paired = mk(path.join('src', 'planted-paired.js'),
    `const p = require('./lib/office/autonomy-policy');\nasync function go(ctx, id) {\n`
    + `  await p.${AUTHORIZE}(ctx, { approvalId: id });\n`
    + `  const chk = await p.${RECHECK}(ctx, { approvalId: id });\n  if (!chk.valid) return null;\n`
    + `  return approval.release(ctx, { approvalId: id });\n}\n`);
  const unrelated = mk(path.join('src', 'planted-unrelated.js'), 'module.exports = { x: 1 };\n');
  const prose = mk(path.join('src', 'planted-prose.js'),
    `// This module does not use ${AUTHORIZE} and needs no ${RECHECK}.\nmodule.exports = {};\n`);
  const commented = mk(path.join('src', 'planted-commented-recheck.js'),
    `const p = require('./lib/office/autonomy-policy');\nasync function go(ctx, id) {\n`
    + `  await p.${AUTHORIZE}(ctx, { approvalId: id });\n  // await p.${RECHECK}(ctx, { approvalId: id });\n}\n`);

  const planted_v = violations([planted], tmp);
  if (planted_v.length === 1) ok('negative control: a planted unpaired caller IS detected');
  else bad('negative control FAILED: a planted unpaired caller was not detected');

  if (!violations([paired], tmp).length) ok('negative control: a correctly paired caller is NOT flagged');
  else bad('negative control FAILED: a correctly paired caller was flagged');

  if (!violations([unrelated, prose], tmp).length) {
    ok('negative control: unrelated code and prose mentioning the names do NOT trip it');
  } else {
    bad('negative control FAILED: unrelated code or prose was flagged');
  }

  if (violations([commented], tmp).length === 1) {
    ok('negative control: a COMMENTED-OUT recheck does not satisfy the pairing');
  } else {
    bad('negative control FAILED: a commented-out recheck was accepted as present');
  }

  // The control that caught this check's own first version: a file that NAMES the authorization
  // without calling it — a test asserting it is absent, for instance — is not a caller.
  const mention = mk(path.join('src', 'planted-mention-only.js'),
    `const assert = require('node:assert');\n`
    + `assert.doesNotMatch(SRC, /${AUTHORIZE}/, 'this surface must not auto-approve');\n`
    + `const names = ['${AUTHORIZE}', '${RECHECK}'];\nmodule.exports = { names };\n`);
  if (!violations([mention], tmp).length) {
    ok('negative control: naming the authorization without calling it is NOT a caller');
  } else {
    bad('negative control FAILED: a mention was treated as a call');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('');
if (fail) {
  console.log(`FAIL  ${fail} pairing assertion(s) failed`);
  process.exit(1);
}
console.log('PASS  policy authorization is paired with its pre-release recheck');
process.exit(0);
