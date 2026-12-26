/**
 * autonomy.stop() must stay the ONLY application writer to autonomy_stops.
 *
 * The advisory lock that orders a stop against a reader mid-decision is taken
 * inside stop(). A second write path — a route that inserts directly, a new
 * agent that "just needs to set a stop" — would take no lock and would not be
 * ordered against anything, and nothing about it would look wrong in review.
 *
 * So the property is pinned here rather than trusted: enumerate every mutation
 * of autonomy_stops in src/, and assert the only one is the one inside stop().
 *
 * Scope, stated honestly:
 *  - scripts/ is excluded. Those are checks and a demo, run by hand against
 *    disposable databases; they are not the application.
 *  - A break-glass `INSERT INTO autonomy_stops` typed into a database console
 *    is outside this test by design, and outside the lock by design — the
 *    emergency path must never be blocked by application code. The audit
 *    trigger still records it.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, out); }
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// A line that mutates the table. Comments are stripped first, because this file
// and autonomy.js both DISCUSS `INSERT INTO autonomy_stops` at length.
const MUTATION = /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+autonomy_stops\b/i;

function mutationLines(file) {
  const rel = path.relative(path.join(SRC, '..'), file);
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => {
      const code = line.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
      if (/^\s*\*/.test(line)) return false;          // jsdoc continuation
      return MUTATION.test(code);
    })
    .map(({ line, n }) => `${rel}:${n}  ${line.trim().slice(0, 90)}`);
}

test('autonomy.stop() is the only application writer to autonomy_stops', () => {
  const offenders = [];
  for (const file of walk(SRC)) {
    // The DDL and the writer both live in autonomy.js; that file is the subject,
    // not an offender. Its own mutation is asserted separately below.
    if (path.resolve(file) === path.resolve(path.join(SRC, 'lib', 'autonomy.js'))) continue;
    if (file.endsWith('.test.js')) continue;
    offenders.push(...mutationLines(file));
  }
  assert.deepStrictEqual(offenders, [],
    'these write autonomy_stops without going through autonomy.stop(), so they take no '
    + 'advisory lock and are not ordered against a reader mid-decision:\n  '
    + offenders.join('\n  '));
});

test('the writer inside autonomy.js takes the shared serialisation lock', () => {
  const src = fs.readFileSync(path.join(SRC, 'lib', 'autonomy.js'), 'utf8');

  // Exactly two mutations, with different roles, and the asymmetry is deliberate:
  //
  //   stop()   INSERTs  — TAKES the lock. A reader that proceeds while a stop is
  //                       in force is the failure this whole protocol exists to
  //                       prevent, so the insert must be ordered against readers.
  //
  //   resume() DELETEs  — does NOT take the lock, and does not need to. The
  //                       worst a concurrent resume can do is make a reader
  //                       refuse on a stop that is being lifted: stale, but it
  //                       fails CLOSED. There is no ordering in which a resume
  //                       causes work to happen that a stop should have
  //                       prevented. Locking it would also mean the lift path
  //                       could queue behind a long reader, which is the wrong
  //                       trade for a control whose job is to let work resume.
  //
  // Asserted rather than assumed: if a third mutation appears, or if resume's
  // DELETE moves somewhere that matters, this fails and someone re-reasons.
  const muts = mutationLines(path.join(SRC, 'lib', 'autonomy.js'));
  assert.strictEqual(muts.length, 2,
    `autonomy.js should contain exactly two mutations of autonomy_stops — stop()'s locked INSERT `
    + `and resume()'s unlocked DELETE — found ${muts.length}:\n  ${muts.join('\n  ')}`);
  assert.ok(muts.some(m => /INSERT\s+INTO/i.test(m)), 'one of them must be the insert in stop()');
  assert.ok(muts.some(m => /DELETE\s+FROM/i.test(m)), 'the other must be the delete in resume()');

  // And resume() genuinely is the unlocked one, so the asymmetry above describes
  // the code rather than an intention.
  const resumeFn = src.slice(src.indexOf('async function resume('), src.indexOf('async function listStops('));
  assert.doesNotMatch(resumeFn, /pg_advisory_xact_lock/,
    'resume() taking the lock would let the LIFT path queue behind a long reader; if that changes, '
    + 'the reasoning above needs revisiting, not the assertion');

  // And it is preceded by the lock, inside the same function.
  const fn = src.slice(src.indexOf('async function stop('));
  const lockAt = fn.indexOf('pg_advisory_xact_lock(');
  const insertAt = fn.search(/INSERT\s+INTO\s+autonomy_stops/i);
  assert.ok(lockAt > -1, 'stop() no longer takes pg_advisory_xact_lock — a reader mid-decision is no longer ordered against it');
  assert.ok(insertAt > -1, 'stop() no longer inserts the stop row');
  assert.ok(lockAt < insertAt,
    'the lock must be taken BEFORE the insert and held to commit; taken after, a reader can slip between them');

  // The key is a shared exported constant, not a literal re-typed per call site.
  const { AUTONOMY_STOP_LOCK_KEY } = require('./autonomy');
  assert.strictEqual(typeof AUTONOMY_STOP_LOCK_KEY, 'number',
    'AUTONOMY_STOP_LOCK_KEY must stay exported: two sides writing their own literal is two different locks');
  assert.ok(Number.isInteger(AUTONOMY_STOP_LOCK_KEY) && AUTONOMY_STOP_LOCK_KEY > 0,
    'the advisory key must be a positive integer');
});

test('the supervised reader takes the SHARED side of that same key, and is READ COMMITTED', () => {
  const p = path.join(SRC, 'lib', 'office', 'supervised-inquiry.js');
  const src = fs.readFileSync(p, 'utf8');
  assert.match(src, /pg_advisory_xact_lock_shared\(\$1\)/,
    'the supervised run must take the shared advisory lock, or it is not ordered against stop()');
  assert.match(src, /AUTONOMY_STOP_LOCK_KEY/,
    'and it must use the exported key rather than its own literal');

  // READ COMMITTED is load-bearing and measured: under SERIALIZABLE the snapshot
  // is taken at the lock statement, BEFORE the wait, so a run that waited reads
  // a view the committed stop has already invalidated — proved by switching it
  // and watching the committed-stop test fail with the grant consumed.
  // PINNED, not inherited. A bare BEGIN takes default_transaction_isolation —
  // a database/role setting outside this file — so one ALTER DATABASE would
  // silently make this SERIALIZABLE and reintroduce the stale-snapshot failure
  // with nothing to review. Measured: with a hostile default and a bare BEGIN,
  // the run misses a stop that commits during its wait and consumes the grant.
  assert.match(src, /BEGIN ISOLATION LEVEL READ COMMITTED/,
    'the supervised transaction must pin READ COMMITTED explicitly; inheriting the database default '
    + 'means an ALTER DATABASE can break the stop guarantee with no code change');
  const tx = src.slice(src.indexOf("await client.query('BEGIN"));
  assert.doesNotMatch(tx.slice(0, 260), /BEGIN\s+ISOLATION\s+LEVEL\s+SERIALIZABLE/i,
    'and it must not be SERIALIZABLE: its snapshot would predate the lock wait, so a run that waited '
    + 'would miss the stop that landed during the wait');
  assert.match(src, /SET LOCAL lock_timeout/,
    'the wait must be bounded, or a held exclusive lock hangs a person waiting on their own draft');
});

test('the company-hold exception is reachable ONLY from a claimed grant', () => {
  const p = path.join(SRC, 'lib', 'office', 'supervised-inquiry.js');
  const src = fs.readFileSync(p, 'utf8');

  // claimedGrant is what lets a run past a company hold. If a second call site
  // appears, or one appears before the claim, the exception stops being earned
  // and becomes a flag — which is the whole failure mode this guards.
  const sites = src.split('\n')
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter(({ line }) => /claimedGrant\s*:/.test(line) && !line.startsWith('//') && !line.startsWith('*'));
  assert.strictEqual(sites.length, 1,
    `claimedGrant must be passed from exactly ONE call site, found ${sites.length}:\n  `
    + sites.map(x => `${x.n}: ${x.line}`).join('\n  '));
  assert.match(sites[0].line, /claimedGrant:\s*!!claimed\b/,
    'it must derive from the row the atomic claim RETURNED (!!claimed), never from a literal or a caller argument');

  // And that one site must come after the claim, not before it.
  const claimAt = src.indexOf('claimSupervisedGrant');
  const siteAt = src.indexOf('claimedGrant: !!claimed');
  assert.ok(claimAt > -1 && siteAt > claimAt,
    'the exception must be evaluated AFTER the claim; before it, nothing has been established');

  // The shared primitives stay untouched: a company hold is absolute everywhere else.
  const aut = fs.readFileSync(path.join(SRC, 'lib', 'autonomy.js'), 'utf8');
  assert.doesNotMatch(aut, /claimedGrant|supervised|grant_not_claimable/,
    'autonomy.js must know nothing about grants: matchStop and checkStopped are shared by every '
    + 'caller, and an exception there would exempt the scheduled jobs too');
});
