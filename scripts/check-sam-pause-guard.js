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
// Exit status is the verdict. 0 means: the SAM schedule disappears, Grants.gov survives, and
// nothing else moves.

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

const off = boot('off', { SAM_HARVEST_PAUSED: '' }, 39201);
const on = boot('on', { SAM_HARVEST_PAUSED: '1' }, 39202);

let fail = 0;
const ok = (cond, msg) => { console.log((cond ? '  ok    ' : '  FAIL  ') + msg); if (!cond) fail += 1; };

console.log('SAM HARVEST PAUSE GUARD');
console.log(`  registrations, flag unset : ${off.length}`);
console.log(`  registrations, flag set   : ${on.length}`);

if (!off.length) {
  console.log('  FAIL  the unpaused boot registered NOTHING — it did not reach the cron section.');
  console.log('        Check the database is reachable and the schema is present.');
  process.exit(1);
}

ok(off.includes(SAM), 'flag unset -> the SAM schedule IS registered');
ok(off.includes(GRANTS), 'flag unset -> Grants.gov IS registered');
ok(!on.includes(SAM), 'flag set   -> the SAM schedule is NOT registered');
ok(on.includes(GRANTS), 'flag set   -> Grants.gov IS STILL registered');
ok(off.length - on.length === 1, `exactly ONE registration removed (${off.length - on.length})`);
ok(off.filter((e) => e !== SAM).sort().join('|') === on.slice().sort().join('|'),
  'every other cron is byte-identical across the two boots');

fs.rmSync(dir, { recursive: true, force: true });
console.log(fail ? `  ${fail} failure(s).` : '  The pause removes the SAM schedule and nothing else.');
process.exit(fail ? 1 : 0);
