#!/usr/bin/env node
// ── ANCHOR THE ARTIFACT BEFORE IT LEAVES THE REPOSITORY ─────────────────────
//
//   node scripts/sv-verify-upload.js --artifact <dir>
//     exit 0 = anchored; this artifact may be staged for upload
//          1 = it may not
//
// Owner directive 2026-11-29 (third), point 2: *"Bind the schema and configuration artifact digests
// to the reviewed source commit through an independently trusted approval record."*
//
// ── WHY THIS EXISTS, AND WHAT IT LEARNED THE HARD WAY ───────────────────────
//
// `sv-provision.js` runs INSIDE the synthetic-validation project, because that database is on
// project-private DNS and nothing outside the project can reach it. It gets there as an uploaded
// tarball — and on 2026-11-30 the first such run refused itself:
//
//     REFUSED  the approval record names commit 66e6c3c5236d, which is not a commit in this
//              repository. A record naming a commit nobody has seen approves nothing.
//
// The refusal was correct and the diagnosis was mine to make: the upload has no `.git`, so there
// was no history to look in. Fixing that by shipping `.git` would have been the wrong fix, because
// it misses the real point — INSIDE THAT CONTAINER THE APPROVAL RECORD IS NOT ANCHORED AT ALL. It
// is one more uploaded file, editable by whoever assembled the upload, exactly like the artifact
// and its manifest. "Committed" is a property of a repository, and there is no repository there.
//
// So the anchoring happens HERE, where the repository is real, before anything is staged. The
// deployed run still re-computes the digests against the record it carries — which catches drift
// in transit — and it prints plainly that the commit itself was not verified there. A check that
// silently downgrades is worse than one that is absent.
//
// Read-only. Touches no database, no network, and nothing in the artifact.

'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ART = require('./lib/sv-artifact');
const FIX = require('./lib/sv-fixtures');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const arg = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const ARTIFACT = arg('artifact');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 300)}`); };
const note = (m) => console.log(`  --    ${m}`);

console.log('\n  ANCHORING THE ARTIFACT TO A REVIEWED COMMIT (before upload)\n');

if (!ARTIFACT) {
  console.error('  usage: node scripts/sv-verify-upload.js --artifact <dir>\n');
  process.exit(1);
}

// ── 1. THE RECORD, WITH THE COMMIT CHECK ENFORCED ──────────────────────────
//
// `allowUnverifiedCommit` is deliberately NOT passed. This is the one place the commit must be
// real, and the whole value of the deployed run's tolerance depends on this check being strict.
const appr = ART.readApproval(ROOT);
if (!appr.ok) {
  bad('the approval record is not usable', appr.reason);
} else {
  ok(`the approval record names commit ${String(appr.approval.builtFromCommit).slice(0, 7)}, and `
    + 'that commit is in this repository');
  if (appr.commitVerified !== true) bad('…but the commit was not actually verified', appr);
}

// ── 2. THE ARTIFACT MATCHES IT ─────────────────────────────────────────────
if (appr.ok) {
  const v = ART.verifyArtifact(ARTIFACT, {
    declaredConfigurationTables: FIX.RETAINED_CONFIGURATION.map((c) => c.table),
    approval: appr.approval,
    requireApproval: true,
  });
  if (v.ok) {
    ok('the artifact\'s digests match the committed record, re-computed rather than read from its '
      + 'own manifest');
    note(`${v.manifest.tables} tables, built ${String(v.manifest.builtAt).slice(0, 19)}Z`);
  } else {
    bad('the artifact does not match the committed record', v.reason);
  }
}

// ── 3. THE RECORD IS COMMITTED, NOT MERELY PRESENT ─────────────────────────
//
// A record sitting unstaged in the working tree is not committed, and a reviewer looking at the
// commit would not see it. `git diff --quiet HEAD -- <path>` is the question: does the file on disk
// match what HEAD holds?
try {
  execFileSync('git', ['diff', '--quiet', 'HEAD', '--', ART.APPROVAL_PATH],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  ok(`${ART.APPROVAL_PATH} is committed and matches HEAD — a record that differs from the commit `
    + 'is a record nobody reviewed');
} catch {
  bad(`${ART.APPROVAL_PATH} differs from HEAD or is untracked`,
    'commit it first; the point of the record is that changing it takes a commit and a diff');
}

// ── 4. THE WORKING TREE IS THE COMMIT ──────────────────────────────────────
//
// Not fatal: a dirty tree is normal during development, and the digests are what bind the
// artifact. But an upload taken from a dirty tree is not the commit it claims to be, and that is
// worth saying out loud rather than discovering later.
try {
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' })
    .trim().split('\n').filter(Boolean);
  if (!dirty.length) {
    ok('the working tree is clean, so the upload is exactly this commit');
  } else {
    note(`${dirty.length} uncommitted change(s) in the working tree — the upload will carry them, `
      + 'so it is NOT byte-for-byte the commit the record names:');
    for (const d of dirty.slice(0, 8)) note(`    ${d}`);
  }
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  note(`HEAD is ${head.slice(0, 7)}`);
} catch (e) {
  bad('the working tree state could not be read', String(e.message).slice(0, 160));
}

console.log(`\n  ${fail ? 'NOT ANCHORED' : 'ANCHORED'} — ${fail} failure(s)\n`);
if (!fail) {
  console.log('  This artifact may be staged for upload. The deployed run re-checks the digests');
  console.log('  against the record it carries and reports that it could not verify the commit');
  console.log('  itself, which is true and is why this step exists.\n');
}
process.exit(fail ? 1 : 0);
