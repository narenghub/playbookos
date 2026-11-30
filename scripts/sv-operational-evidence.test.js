// ── THE EVIDENCE REPORTER WRITES NOTHING, AND SAYS WHAT IT IS NOT ──────────
//
//   node --test scripts/sv-operational-evidence.test.js
//
// Owner, 2026-11-29: *"The SV worker API is not the Command Center UI. Do not report the page as
// operationally deployed… Do not deploy the unrestricted production server merely to expose the
// interface."*
//
// Asserted against the source, because the properties are about what the file CANNOT do and a
// behavioural test cannot demonstrate the absence of a write path. CLAUDE.md's warning applies in
// reverse here: the absence of UPDATE statements is not proof of database-enforced immutability —
// but it IS proof that this script contains no write, which is the claim being made.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'sv-operational-evidence.js');
const LEX = require('./js-lex.js');
const code = LEX.blankCommentsOnly(fs.readFileSync(SCRIPT, 'utf8'));

test('it contains no write of any kind', () => {
  // Comments are blanked first, so the header's discussion of writes cannot satisfy or trip this.
  for (const re of [/\bINSERT\s+INTO\b/i, /\bUPDATE\s+\w+\s+SET\b/i, /\bDELETE\s+FROM\b/i,
    /\bDROP\s+/i, /\bALTER\s+TABLE\b/i, /\bCREATE\s+TABLE\b/i, /\bTRUNCATE\b/i]) {
    assert.doesNotMatch(code, re, `the reporter contains ${re}`);
  }
});

test('it does not require the production server or any provider client', () => {
  // Starting server.js to render a page would register forty-five crons and construct provider
  // clients in the synthetic-validation environment. The whole point is to avoid that.
  for (const re of [/require\(['"][^'"]*\.\.\/server/, /require\(['"][^'"]*mailer/,
    /require\(['"][^'"]*whatsapp/, /require\(['"][^'"]*dispatch/]) {
    assert.doesNotMatch(code, re, `the reporter requires something it must not: ${re}`);
  }
});

test('it reads the same read model the page renders, not a second query set', () => {
  // A reimplementation would drift from the page invisibly, which is how a dashboard and a report
  // come to disagree about whether an office is running.
  assert.match(code, /require\(['"]\.\.\/src\/lib\/office\/command-center['"]\)/);
  assert.match(code, /CC\.snapshot\(/);
});

test('it refuses without the deliberate marker, and refuses NODE_ENV=production', () => {
  const run = (env) => spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    timeout: 30000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env },
  });
  const a = run({ DATABASE_URL: 'postgres://x/y' });
  assert.equal(a.status, 2);
  assert.match(`${a.stdout}${a.stderr}`, /PLAYNEXA_SV_CONFIRM must be 'yes'/);

  const b = run({ PLAYNEXA_SV_CONFIRM: 'yes', NODE_ENV: 'production', DATABASE_URL: 'postgres://x/y' });
  assert.equal(b.status, 2);
  assert.match(`${b.stdout}${b.stderr}`, /NODE_ENV=production/);

  const c = run({ PLAYNEXA_SV_CONFIRM: 'yes' });
  assert.equal(c.status, 2);
  assert.match(`${c.stdout}${c.stderr}`, /DATABASE_URL is not set/);
});

test('it states that it is not the Command Center page', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /NOT the Command Center page/);
  assert.match(src, /server\.js, which this environment/);
});

test('it distinguishes unreadable from empty, in its own words', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  assert.match(src, /Unreadable is reported as unreadable/);
  assert.match(src, /Readable is not the same as healthy/);
  // And an empty section must not be rendered as a pass. The three places that could have
  // converted emptiness into reassurance each say otherwise instead.
  assert.match(src, /an empty section means empty — not well/);
  assert.match(src, /None filed is not the same as/);
  assert.match(src, /none means it has not fired/i);
});

test('every section is wrapped so one failed query cannot blank the report', () => {
  // The failure mode this guards: a report whose first query throws and which then prints nothing,
  // looking exactly like a quiet office.
  const sections = (code.match(/await section\(/g) || []).length;
  assert.ok(sections >= 8, `only ${sections} sections are individually guarded`);
  assert.match(code, /unreadable\.push/);
  assert.match(code, /process\.exit\(unreadable\.length \? 1 : 0\)/);
});

test('it covers every area the owner named', () => {
  const src = fs.readFileSync(SCRIPT, 'utf8');
  for (const area of ['scheduler health', 'runs', 'employee lifecycle',
    'worker availability', 'recovery', 'alerts', 'organizational memory', 'cost']) {
    assert.ok(src.includes(area), `no section for ${area}`);
  }
});
