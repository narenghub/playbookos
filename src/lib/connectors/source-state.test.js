'use strict';

//
// Owner directive 2026-12-06 item 8: *"Distinguish configured, operational, stale, paused, failed
// and never-executed sources. Do not display LIVE merely because a connector exists."*
//
// The second sentence is the one with teeth, so most of these tests are about what must NOT be
// called operational. `operational` is the only state that permits a live display, and it is
// reachable only through evidence that the source actually returned something.
//

const test = require('node:test');
const assert = require('node:assert/strict');

const { classifySource, wouldMisrepresent, STATES } = require('./source-state');

const base = {
  sourceKey: 'sam_gov', activated: true, dailyCallCeiling: 900, stop: null,
  runs: { total: 0, completed: 0, failed: 0, ceiling_reached: 0, refused: 0, lastSuccessAt: null, lastRunStatus: null },
  freshness: null,
};
const S = (over) => classifySource({ ...base, ...over, runs: { ...base.runs, ...(over.runs || {}) } });

test('every returned state is one of the six the directive names', () => {
  const seen = [
    S({}),
    S({ stop: { scope_type: 'workflow', scope_key: 'discovery', reason: 'held' } }),
    S({ activated: false }),
    S({ runs: { total: 3, failed: 3, lastRunStatus: 'failed' } }),
    S({ runs: { total: 2, completed: 1, lastRunStatus: 'completed', lastSuccessAt: '2026-12-06T00:00:00Z' }, freshness: { status: 'stale', ageHours: 200, cadenceHours: 24 } }),
    S({ runs: { total: 2, completed: 2, lastRunStatus: 'completed', lastSuccessAt: '2026-12-06T00:00:00Z' }, freshness: { status: 'fresh', ageHours: 2, cadenceHours: 24 } }),
    S({ runs: { total: 1, completed: 1, lastRunStatus: 'completed', lastSuccessAt: 'x' }, freshness: { status: 'unknown' } }),
  ];
  for (const c of seen) assert.ok(STATES.includes(c.state), `unexpected state ${c.state}`);
});

// ── the case the directive is aimed at ─────────────────────────────────────

test('a connector row with zero runs is never_executed, and is NOT displayable as live', () => {
  const c = S({});
  assert.equal(c.state, 'never_executed');
  assert.equal(c.displayable, false,
    'this is precisely the shortcut the directive forbids: a row exists, therefore LIVE');
  assert.match(c.because, /NOT ONE run has ever been recorded/);
});

test('runs that never once completed are failed, not operational', () => {
  const c = S({ runs: { total: 5, failed: 5, lastRunStatus: 'failed' } });
  assert.equal(c.state, 'failed');
  assert.equal(c.displayable, false);
  assert.match(c.because, /NOT ONE completed/);
});

test('only operational is displayable as live', () => {
  for (const c of [
    S({}),
    S({ activated: false }),
    S({ runs: { total: 3, failed: 3, lastRunStatus: 'failed' } }),
    S({ runs: { total: 2, completed: 1, lastRunStatus: 'completed', lastSuccessAt: 'x' }, freshness: { status: 'stale', ageHours: 200, cadenceHours: 24 } }),
  ]) {
    assert.equal(c.displayable, false, `${c.state} must not be displayable`);
    assert.ok(wouldMisrepresent(c, true), `showing ${c.state} as live must be caught`);
  }
  const live = S({ runs: { total: 4, completed: 4, lastRunStatus: 'completed', lastSuccessAt: '2026-12-06T12:00:00Z' }, freshness: { status: 'fresh', ageHours: 3, cadenceHours: 24 } });
  assert.equal(live.state, 'operational');
  assert.equal(live.displayable, true);
  assert.equal(wouldMisrepresent(live, true), false);
});

// ── precedence ─────────────────────────────────────────────────────────────

test('a policy stop outranks everything — nothing will run, so that is the answer', () => {
  const c = S({
    stop: { scope_type: 'workflow', scope_key: 'discovery', reason: 'owner decision pending' },
    runs: { total: 9, completed: 1, failed: 8, lastRunStatus: 'failed', lastSuccessAt: 'old' },
    freshness: { status: 'stale', ageHours: 900, cadenceHours: 24 },
  });
  assert.equal(c.state, 'paused');
  // The other conditions are carried, not discarded — a reader can still see the failures.
  assert.equal(c.evidence.runs_failed, 8);
  assert.equal(c.evidence.freshness_status, 'stale');
  assert.match(c.because, /owner decision pending/);
});

test('failure outranks staleness, because staleness is what failure causes', () => {
  const c = S({
    runs: { total: 10, completed: 4, failed: 6, lastRunStatus: 'failed', lastSuccessAt: '2026-11-01T00:00:00Z' },
    freshness: { status: 'stale', ageHours: 800, cadenceHours: 24 },
  });
  assert.equal(c.state, 'failed',
    'reporting the symptom over the cause sends the reader to the wrong question');
});

test('an unactivated connector reads as paused, not as a fault', () => {
  const c = S({ activated: false, runs: { total: 3, completed: 3, lastRunStatus: 'completed', lastSuccessAt: 'x' } });
  assert.equal(c.state, 'paused');
  assert.match(c.because, /not activated/);
  assert.doesNotMatch(c.because, /fail/i);
});

// ── controls are not faults ────────────────────────────────────────────────

test('ceiling_reached and refused are controls working, never reported as failures', () => {
  const c = S({ runs: { total: 6, completed: 0, failed: 0, ceiling_reached: 4, refused: 2, lastRunStatus: 'refused' } });
  assert.equal(c.state, 'paused',
    'a source held entirely by its own budget and guards is being held, not broken');
  // My first version asserted BOTH `match(/held, not broken/)` and `doesNotMatch(/\bbroken\b/)` —
  // which the phrase "held, not broken" can never satisfy at once. The test contradicted itself;
  // the code was right. Asserting the property instead.
  assert.notEqual(c.state, 'failed');
  assert.match(c.because, /held, not broken/);
  assert.equal(c.evidence.runs_failed, 0);
});

test('a mix of real failures and controls still reports failed', () => {
  const c = S({ runs: { total: 6, completed: 0, failed: 1, ceiling_reached: 4, refused: 1, lastRunStatus: 'failed' } });
  assert.equal(c.state, 'failed', 'one genuine failure is not cancelled by four working controls');
});

// ── the floor ──────────────────────────────────────────────────────────────

test('configured is the floor and is explicitly not a synonym for healthy', () => {
  const c = S({
    runs: { total: 2, completed: 1, lastRunStatus: 'completed', lastSuccessAt: 'x' },
    freshness: { status: 'unknown' },
  });
  assert.equal(c.state, 'configured');
  assert.equal(c.displayable, false);
  assert.match(c.because, /NOT a synonym for healthy/);
});

test('an unmetered connector is flagged in evidence even when operational', () => {
  // A NULL ceiling is what makes the SAM harvest refuse to run. Whatever the state, a reader
  // should be able to see that this source has no finite budget configured.
  const c = S({
    dailyCallCeiling: null,
    runs: { total: 3, completed: 3, lastRunStatus: 'completed', lastSuccessAt: 'x' },
    freshness: { status: 'fresh', ageHours: 1, cadenceHours: 24 },
  });
  assert.equal(c.state, 'operational');
  assert.equal(c.evidence.unmetered, true);
  assert.equal(c.evidence.daily_call_ceiling, null);
});

test('classification never throws on a malformed or empty input', () => {
  for (const bad of [undefined, null, {}, { runs: null }, { runs: { total: 'x' } }]) {
    const c = classifySource(bad);
    assert.ok(STATES.includes(c.state));
    assert.equal(typeof c.because, 'string');
  }
});
