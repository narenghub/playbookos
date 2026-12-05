#!/usr/bin/env node
// ── WHAT IS TRACKED IN THIS REPOSITORY, AND WHAT MUST NEVER BE ───────────────
//
//   node scripts/check-repo-artifacts.js            # the real check
//   node scripts/check-repo-artifacts.js --self-test # prove it can go red
//   echo $?                                          # 0 clean · 1 refused · 3 not executed
//
// ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
//
// On 2026-12-05 a `node_modules` SYMLINK was committed to a release candidate, pointing at
// /tmp/claude-0/rca-build/node_modules — a path that existed only on the machine that built it.
// All 121 preflight checks passed over it, because on that machine the target resolved. On Railway
// it would have been a dangling symlink at the repository root named node_modules, shadowing the
// real install.
//
// Two things let it in, and both are fixed here rather than remembered:
//
//   1. `.gitignore` said `node_modules/`. A TRAILING SLASH MATCHES A DIRECTORY. The thing added was
//      a symlink of that name, which the pattern does not cover, so it was never ignored.
//
//   2. Nothing asserted anything about the shape of the tree. Every other gate in preflight asks
//      whether the CODE is correct. None asked what the repository CONTAINS.
//
// The class is broader than that one mistake: a tracked absolute path, a vendored dependency tree, a
// credential file. Each is invisible to a test suite and each breaks somewhere other than where it
// was introduced. So this reads the git index — not the working tree, which is where the earlier
// fix was applied while the index still held the symlink, and nothing was looking at the index.
//
// ── THE THREE RULES IT OBEYS ────────────────────────────────────────────────
//
//   1  Its verdict is its exit status. Nothing here is parsed out of stdout.
//   2  It reads `git ls-files`, i.e. the INDEX. A clean working tree proves nothing about what a
//      push would carry.
//   3  It can go red. `--self-test` builds each violation in a scratch repository and asserts this
//      checker refuses it, because a checker nobody has seen fail is a checker nobody has tested.

'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

let pass = 0;
let fail = 0;
const ok = (m) => { pass++; console.log(`  ok    ${m}`); };
const bad = (m, why) => { fail++; console.log(`  FAIL  ${m}`); if (why) console.log(`        ${why}`); };

function git(args, cwd = ROOT) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

// ── THE RULES ───────────────────────────────────────────────────────────────

// Directory names that must never appear as a tracked path segment. A vendored dependency tree is
// the whole class: it is enormous, it is platform-specific, and it shadows the real install.
const FORBIDDEN_SEGMENTS = ['node_modules', '.venv', 'venv', '__pycache__', 'bower_components'];

// Credential-shaped filenames. `.env.example` and `.env.sample` are deliberately allowed — a
// template with no values is how you document what must be set.
const CREDENTIAL_NAMES = [
  /^\.env$/, /^\.env\.(?!example$|sample$|template$)[A-Za-z0-9_.-]+$/,
  /^id_rsa$/, /^id_dsa$/, /^id_ecdsa$/, /^id_ed25519$/,
  /^\.npmrc$/, /^\.pgpass$/, /^\.netrc$/, /^credentials\.json$/,
  /^service-account.*\.json$/, /^.*\.pem$/, /^.*\.p12$/, /^.*\.pfx$/, /^.*\.keystore$/,
];

// Absolute-path prefixes that are machine-specific. A tracked symlink to any of these resolves only
// where it was made. /usr and /bin are deliberately absent: a shebang or a documented system path is
// not the defect, a build-host path is.
const SANDBOX_PREFIXES = ['/tmp/', '/private/tmp/', '/var/folders/', '/home/', '/Users/', '/root/'];

/**
 * Check one repository. Returns a list of violation strings; empty means clean.
 * `report` is injectable so --self-test can assert silently.
 */
function inspect(cwd, report = () => {}) {
  const v = [];

  // ── 1. tracked paths in a forbidden directory ────────────────────────────
  const files = git(['ls-files', '-z'], cwd).split('\0').filter(Boolean);
  for (const f of files) {
    const seg = f.split('/').find((s) => FORBIDDEN_SEGMENTS.includes(s));
    if (seg) v.push(`tracked path inside ${seg}/: ${f}`);
  }

  // ── 2. tracked symlinks, and where they point ────────────────────────────
  // Mode 120000 is a symlink. The blob's CONTENT is the target, so this reads the target out of the
  // index without touching the filesystem — which matters, because the working tree can be correct
  // while the index is not. That is exactly how the original defect survived its own fix.
  const entries = git(['ls-files', '-s', '-z'], cwd).split('\0').filter(Boolean);
  for (const line of entries) {
    const m = /^(\d{6}) ([0-9a-f]{40}) \d+\t(.*)$/.exec(line);
    if (!m) continue;
    const [, mode, sha, file] = m;
    if (mode !== '120000') continue;
    const target = git(['cat-file', '-p', sha], cwd).trim();
    if (path.isAbsolute(target)) {
      const sandboxy = SANDBOX_PREFIXES.some((p) => target.startsWith(p));
      v.push(`tracked symlink ${file} -> ${target} (absolute${sandboxy ? ', build-host path' : ''})`);
    } else if (target.split('/').some((s) => FORBIDDEN_SEGMENTS.includes(s))) {
      v.push(`tracked symlink ${file} -> ${target} (into a forbidden directory)`);
    } else {
      report(`tracked symlink ${file} -> ${target} is relative and inside the repo`);
    }
  }

  // ── 3. credential-shaped tracked files ───────────────────────────────────
  for (const f of files) {
    const base = path.basename(f);
    if (CREDENTIAL_NAMES.some((re) => re.test(base))) v.push(`credential-shaped tracked file: ${f}`);
  }

  // ── 4. the .gitignore hole that let it in ────────────────────────────────
  // `node_modules/` ignores a directory and NOT a symlink of the same name. This asserts the rule
  // is slash-free, so the next symlink is ignored rather than committed. Checked by asking git,
  // not by reading the file: `check-ignore` is the thing that actually decides.
  let ignoresSymlink = false;
  try {
    execFileSync('git', ['check-ignore', '-q', 'node_modules'], { cwd });
    ignoresSymlink = true;
  } catch { ignoresSymlink = false; }
  if (!ignoresSymlink) {
    v.push('git does not ignore a path named `node_modules` — a trailing slash in .gitignore '
      + 'matches only a directory, so a symlink of that name can still be committed');
  }

  return v;
}

// ── SELF-TEST: build each violation and assert this checker refuses it ──────

function selfTest() {
  console.log('── self-test: each violation is constructed, and must be refused\n');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-artifacts-selftest-'));
  const cases = [
    ['a clean repo is accepted', (d) => {
      fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules\n');
      fs.writeFileSync(path.join(d, 'index.js'), '// fine\n');
      git(['add', '-A'], d);
    }, false],
    ['a node_modules symlink to a build-host path is refused', (d) => {
      fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules\n');
      fs.symlinkSync('/tmp/somewhere-else/node_modules', path.join(d, 'node_modules'));
      git(['add', '-f', 'node_modules', '.gitignore'], d);
    }, true],
    ['a tracked file inside node_modules/ is refused', (d) => {
      fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules\n');
      fs.mkdirSync(path.join(d, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(d, 'node_modules', 'pkg', 'index.js'), 'x\n');
      git(['add', '-f', 'node_modules', '.gitignore'], d);
    }, true],
    ['a tracked .env is refused', (d) => {
      fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules\n');
      fs.writeFileSync(path.join(d, '.env'), 'SECRET=hunter2\n');
      git(['add', '-f', '.env', '.gitignore'], d);
    }, true],
    ['a tracked .env.example is NOT refused', (d) => {
      fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules\n');
      fs.writeFileSync(path.join(d, '.env.example'), 'SECRET=\n');
      git(['add', '-A'], d);
    }, false],
    ['a trailing-slash node_modules/ rule is refused as the hole it is', (d) => {
      fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules/\n');
      fs.writeFileSync(path.join(d, 'index.js'), '// fine\n');
      git(['add', '-A'], d);
    }, true],
    ['a relative in-repo symlink is accepted', (d) => {
      fs.writeFileSync(path.join(d, '.gitignore'), 'node_modules\n');
      fs.mkdirSync(path.join(d, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(d, 'docs', 'real.md'), 'hi\n');
      fs.symlinkSync('docs/real.md', path.join(d, 'link.md'));
      git(['add', '-A'], d);
    }, false],
  ];

  for (const [name, build, shouldRefuse] of cases) {
    const d = fs.mkdtempSync(path.join(tmp, 'case-'));
    git(['init', '-q', '--initial-branch=main'], d);
    git(['config', 'user.email', 'selftest@example.invalid'], d);
    git(['config', 'user.name', 'selftest'], d);
    build(d);
    const v = inspect(d);
    const refused = v.length > 0;
    refused === shouldRefuse
      ? ok(`${name}${refused ? ` — ${v[0].slice(0, 70)}` : ''}`)
      : bad(name, shouldRefuse
        ? 'this checker ACCEPTED a violation it must refuse'
        : `this checker refused a clean case: ${v.join('; ')}`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ── MAIN ────────────────────────────────────────────────────────────────────

(function main() {
  const selfTestMode = process.argv.includes('--self-test');
  console.log('──────────────────────────────────────────────────────────────────────────────');
  console.log(selfTestMode ? 'REPOSITORY ARTIFACTS — SELF-TEST' : 'REPOSITORY ARTIFACTS');
  console.log('──────────────────────────────────────────────────────────────────────────────\n');

  try { git(['rev-parse', '--git-dir']); } catch {
    console.log('NOT EXECUTED  not a git repository, so there is no index to inspect.');
    process.exit(3);
  }

  if (selfTestMode) {
    selfTest();
  } else {
    const notes = [];
    const v = inspect(ROOT, (m) => notes.push(m));
    for (const n of notes) console.log(`  --    ${n}`);
    if (v.length === 0) {
      ok('no tracked vendored dependency tree, no tracked symlink outside the repo, no '
        + 'credential-shaped tracked file, and a path named node_modules is ignored');
    } else {
      for (const one of v) {
        bad(one, 'this would be carried by a push and would resolve only where it was made');
      }
    }
  }

  console.log('\n──────────────────────────────────────────────────────────────────────────────');
  console.log(`  ${pass} assertion(s) passed · ${fail} failed`);
  if (fail) {
    console.log('\nFAIL  the repository contains something a push must not carry.');
    process.exit(1);
  }
  console.log(selfTestMode
    ? '\nPASS  this checker refuses every violation it is meant to refuse, and accepts the clean cases.'
    : '\nPASS  the tracked tree holds nothing machine-specific, vendored or credential-shaped.');
  process.exit(0);
}());
