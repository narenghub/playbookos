'use strict';

// ── AN INJECTED CLOCK FOR TESTS THAT RUN ON FROZEN REAL-WORLD RECORDS ────────
//
// prpa-e2e-demo.js runs on a SAM.gov snapshot harvested 2026-11-06, and acceptance-federal-chain.js
// on a real DIBBS notice whose response deadline is 2026-12-11. Both passed when written and both
// went red on 2026-12-11, because the application measures deadlines against the wall clock — as
// it must in production — and the calendar moved past the records. The application was right; the
// tests were measuring today's date.
//
// This module moves the PROCESS clock, not the application's logic. Production code is unchanged
// and keeps reading `Date.now()` / `new Date()`. A test sets the instant at which its records are
// meant to be judged, and the clock then advances in real time from there, so timeouts, elapsed
// times and ordering behave normally.
//
// Two ways in:
//   · in-process:   const clock = require('./lib/test-clock'); clock.install('2026-11-07T15:00:00Z')
//   · child process: node -r ./scripts/lib/test-clock.js server.js   with TEST_CLOCK_AT set
//
// It REFUSES to install anywhere that looks like a deployed environment. A clock that lies is a
// tool for a scratch database and nothing else.
//
// What it does not move: the database server's NOW(). Nothing in the deadline logic reads it; the
// deadline checks are in JavaScript (federal-workflow.routes.js, office/board.js).

const RealDate = Date;
let offsetMs = 0;
let installed = false;

function refuseIfDeployed() {
  const deployed = process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_GIT_COMMIT_SHA
    || process.env.RAILWAY_PROJECT_ID || process.env.NODE_ENV === 'production';
  if (deployed) {
    throw new Error('test-clock: refusing to install in a deployed or production environment');
  }
}

function parseInstant(iso) {
  const t = RealDate.parse(iso);
  if (!Number.isFinite(t)) throw new Error(`test-clock: not an instant: ${iso}`);
  return t;
}

class ClockDate extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(RealDate.now() + offsetMs);
    else super(...args);
  }

  static now() { return RealDate.now() + offsetMs; }
}

/** Freeze "now" at `iso`, advancing in real time from there. */
function install(iso) {
  refuseIfDeployed();
  offsetMs = parseInstant(iso) - RealDate.now();
  if (!installed) {
    globalThis.Date = ClockDate;
    installed = true;
  }
  return new ClockDate();
}

/** Move an installed clock to another instant (boundary checks). */
function set(iso) {
  if (!installed) throw new Error('test-clock: set() before install()');
  offsetMs = parseInstant(iso) - RealDate.now();
  return new ClockDate();
}

function restore() {
  globalThis.Date = RealDate;
  offsetMs = 0;
  installed = false;
}

// Preloaded with `node -r`: install from the environment, or do nothing.
if (process.env.TEST_CLOCK_AT) install(process.env.TEST_CLOCK_AT);

module.exports = { install, set, restore, RealDate };
