// ── THE AUTHORIZED-ENTRYPOINT LIST, CHECKED IN BOTH DIRECTIONS ──────────────
//
// Decision 3, 2026-11-29: *"Only explicitly authorized synthetic-validation entrypoints may accept
// the new verdict."* A list is only a control while it matches the code, and a list can fail in two
// opposite ways:
//
//   • it names a file that does not exist — a pre-authorization, which is permission granted to
//     something nobody has read, and the thing this repository has been bitten by before;
//   • a file calls the gate and is NOT named — which fails closed, so it is the safe direction,
//     but it fails at RUN time on a deployed service rather than here.
//
// Both are mechanical, so both are asserted. Neither is a judgement call and neither should be
// left to a reviewer noticing.

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SV = require('./lib/sv-identity');
const LEX = require('./js-lex.js');

test('1. every authorized entrypoint is a file that exists', () => {
  assert.ok(SV.AUTHORIZED_ENTRYPOINTS.length >= 4, 'the list is suspiciously short');
  for (const rel of SV.AUTHORIZED_ENTRYPOINTS) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)),
      `${rel} is authorized to accept the synthetic-validation verdict and does not exist. `
      + 'Authorization for a file nobody has written is permission granted in advance.');
  }
});

test('2. no authorized entrypoint borrows another authorized file\'s name', () => {
  // The gate is passed an `entrypoint` string by the caller, and that string is the only thing it
  // checks. A file passing ANOTHER authorized file's name would be acting under authorization that
  // was granted to different code, which is the one thing the string must not allow.
  //
  // Passing a name that is NOT authorized is a different matter and is allowed here: that is how a
  // negative control proves the gate refuses an unlisted entrypoint, and
  // `check-synthetic-validation-identity-db.js` does exactly that on purpose. Forbidding it would
  // have deleted a positive-control test rather than found a defect.
  const authorized = new Set(SV.AUTHORIZED_ENTRYPOINTS);
  for (const rel of SV.AUTHORIZED_ENTRYPOINTS) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const code = LEX.blankCommentsOnly(src);
    const entrypoints = [...code.matchAll(/entrypoint:\s*(?:ENTRY|'([^']+)'|"([^"]+)")/g)]
      .map((m) => m[1] || m[2] || null);
    if (!entrypoints.length) continue;        // a file that does not call the gate directly
    const declared = (code.match(/ENTRY\s*=\s*'([^']+)'/) || [])[1] || null;
    for (const e of entrypoints) {
      const name = e === null ? declared : e;
      if (name === null || name === rel) continue;
      assert.equal(authorized.has(name), false,
        `${rel} passes the entrypoint string "${name}", which is another AUTHORIZED file. That `
        + 'borrows authorization granted to different code. Passing an unlisted name is fine — '
        + 'that is a negative control.');
    }
  }
});

test('3. no unlisted file calls assertSyntheticValidationDatabase', () => {
  // Fails closed at run time, which is why this is the cheaper place to find it: on a deployed
  // service the symptom is a refusal nobody expected, several minutes after a build.
  const listed = new Set(SV.AUTHORIZED_ENTRYPOINTS);
  const offenders = [];
  for (const dir of ['scripts', path.join('scripts', 'lib'), 'src']) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        if (!e.name.endsWith('.js')) continue;
        const rel = path.relative(ROOT, p);
        if (rel === 'scripts/lib/sv-identity.js' || rel.endsWith('.test.js')) continue;
        const code = LEX.blankCommentsOnly(fs.readFileSync(p, 'utf8'));
        if (/assertSyntheticValidationDatabase\s*\(/.test(code) && !listed.has(rel)) {
          offenders.push(rel);
        }
      }
    };
    walk(abs);
  }
  assert.deepEqual(offenders, [],
    `these files call the synthetic-validation gate and are not authorized to accept its verdict: `
    + `${offenders.join(', ')}. They will refuse at run time on a deployed service.`);
});

test('4. production is pinned NEGATIVELY and is not the pinned project', () => {
  // A negative pin that is wrong fails OPEN, which is the worst way for a safeguard to be wrong.
  const PINS = require('./lib/sv-pins');
  assert.match(PINS.refuseProjectId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(PINS.projectId, PINS.refuseProjectId);
  assert.notEqual(PINS.projectId, PINS.gatedProjectId,
    'the synthetic-validation project must not be the gated development project');
});
