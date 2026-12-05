#!/usr/bin/env node
// ── DOES THE PAUSE ACTUALLY STOP THE SAM HARVEST? ────────────────────────────
//
// Boots server.js TWICE against a reachable database — once with SAM_HARVEST_PAUSED unset and
// once with it set to '1' — and records every cron expression each boot registers.
//
// WHY A BOOT AND NOT A SOURCE READ. The property under test is "the schedule is not registered".
// A test that reads server.js for an `if` proves the source contains an `if`, which is the same
// class of mistake as `source_connectors.activated` standing in for "the harvest does not run" —
// a measurement in place of the property. node-cron is replaced in the require cache before
// server.js loads, so what is recorded is what the process actually asked to schedule.
//
// WHY IT IS NOT IN preflight.sh. It needs a database it can boot against; preflight must run with
// nothing but a checkout. Run it by hand, against a scratch restore or any disposable schema:
//
//   DATABASE_URL=postgresql://…  JWT_SECRET=…  ADMIN_EMAIL=…  node scripts/check-sam-pause-guard.js
//
// Exit status is the verdict. 0 means: the SAM schedule appears ONLY on explicit activation, the
// pause overrides it, Grants.gov survives all three states, and nothing else moves.

'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SAM = '20 0,3,6,9,12,15,18,21 * * *';
const GRANTS = '40 1,7,13,19 * * *';
const ROOT = path.join(__dirname, '..');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sam-pause-'));
const spy = path.join(dir, 'cron-spy.js');
fs.writeFileSync(spy, `'use strict';
const fs = require('fs');
const id = require.resolve('node-cron', { paths: [${JSON.stringify(ROOT)}] });
const real = require(id);
require.cache[id].exports = Object.assign({}, real, {
  schedule(expr) { fs.appendFileSync(process.env.SPY_OUT, expr + '\\n'); return { stop() {}, start() {} }; },
});
`);

// Append as each registration happens, so the result never depends on the process surviving to a
// particular moment — an earlier version of this wrote on a timer and silently recorded nothing.
function boot(label, extraEnv, port) {
  const out = path.join(dir, `${label}.txt`);
  fs.writeFileSync(out, '');
  spawnSync(process.execPath, ['-r', spy, 'server.js'], {
    cwd: ROOT,
    timeout: 25000,
    stdio: 'ignore',
    env: { ...process.env, ...extraEnv, PORT: String(port), SPY_OUT: out },
  });
  return fs.readFileSync(out, 'utf8').split('\n').filter(Boolean);
}

// ── ⚠️ INVERTED 2026-12-05, NOT DELETED ─────────────────────────────────────
//
// This guard asserted `flag unset -> the SAM schedule IS registered`, and it went red on owner
// directive 2026-12-05 item 7: "preserve the harvest pause until activation is authorized."
//
// That sentence could not be satisfied by the old arrangement. The pause was OPT-IN — the harvest
// scheduled itself unless somebody had set SAM_HARVEST_PAUSED=1 — so "paused" was a property of a
// variable being PRESENT rather than of a decision having been taken, and every way of losing that
// variable resumed harvesting silently: a new environment created from a template (Railway's
// variable Generator copies values by default), a rollback past the guard, a tidy-up, a new
// service. The absence of a pause is not an authorization.
//
// So the assertion was inverted and NOT removed, exactly as check-deploy-ordering.js was when the
// pre-deploy command was authorized away. The thing this guard is actually for survives untouched:
// A CHANGE TO ONE SCHEDULE MOVES EXACTLY ONE SCHEDULE. That is the blast-radius property, it is
// what a boot can measure and a source read cannot, and it is asserted three ways below.
//
// Three boots now, because there are three states and the override has to be proved to win:
//
//   nothing set        → NOT scheduled   (activation is required)
//   ACTIVATED=1        → scheduled       (and exactly one registration appears)
//   ACTIVATED=1+PAUSED=1 → NOT scheduled (the stop still works without unsetting the other)
const none = boot('none', { SAM_HARVEST_PAUSED: '', SAM_HARVEST_ACTIVATED: '' }, 39201);
const live = boot('live', { SAM_HARVEST_PAUSED: '', SAM_HARVEST_ACTIVATED: '1' }, 39202);
const paused = boot('paused', { SAM_HARVEST_PAUSED: '1', SAM_HARVEST_ACTIVATED: '1' }, 39203);

let fail = 0;
const ok = (cond, msg) => { console.log((cond ? '  ok    ' : '  FAIL  ') + msg); if (!cond) fail += 1; };

console.log('SAM HARVEST ACTIVATION GUARD');
console.log(`  registrations, nothing set        : ${none.length}`);
console.log(`  registrations, ACTIVATED=1        : ${live.length}`);
console.log(`  registrations, ACTIVATED+PAUSED   : ${paused.length}`);

// The ACTIVATED boot is the one that must be non-empty: it is the only state in which the cron
// section is expected to register the SAM schedule, so an empty result there means the boot never
// got that far rather than that the guard passed.
if (!live.length) {
  console.log('  FAIL  the ACTIVATED boot registered NOTHING — it did not reach the cron section.');
  console.log('        Check the database is reachable and the schema is present.');
  process.exit(1);
}

ok(!none.includes(SAM), 'nothing set        -> the SAM schedule is NOT registered (activation required)');
ok(none.includes(GRANTS), 'nothing set        -> Grants.gov IS registered — only SAM is gated');
ok(live.includes(SAM), 'ACTIVATED=1        -> the SAM schedule IS registered');
ok(live.includes(GRANTS), 'ACTIVATED=1        -> Grants.gov IS STILL registered');
ok(!paused.includes(SAM), 'ACTIVATED+PAUSED   -> the pause still overrides activation');
ok(paused.includes(GRANTS), 'ACTIVATED+PAUSED   -> Grants.gov IS STILL registered');

// THE BLAST RADIUS, which is what this guard has always been for.
ok(live.length - none.length === 1,
  `activation adds exactly ONE registration (${live.length - none.length})`);
ok(live.length - paused.length === 1,
  `the pause removes exactly ONE registration (${live.length - paused.length})`);
const others = live.filter((e) => e !== SAM).sort().join('|');
ok(others === none.slice().sort().join('|'),
  'every other cron is byte-identical between activated and unactivated');
ok(others === paused.slice().sort().join('|'),
  'every other cron is byte-identical between activated and paused');

fs.rmSync(dir, { recursive: true, force: true });
console.log(fail ? `  ${fail} failure(s).`
  : '  Activation is explicit, the pause overrides it, and nothing else moves.');
process.exit(fail ? 1 : 0);
