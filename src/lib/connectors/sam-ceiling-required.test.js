// node --test src/lib/connectors/sam-ceiling-required.test.js
//
// ── A COUNTED BUDGET IS NOT A BOUNDED ONE ───────────────────────────────────
//
// Owner directive 2026-12-05 item 7: "Verify the live SAM budget configuration before enabling
// discovery. Require a finite ceiling and preserve the harvest pause until activation is
// authorized."
//
// The harvest read `if (ceiling != null && today.reserved >= ceiling)` and, on the NULL branch,
// logged "no published ceiling — metered, uncapped" and carried on. The sentence was accurate,
// which is exactly what made it a defect: metering records what was spent, a ceiling decides
// whether to spend it, and every control below that line — per-request reservation, cross-harvest
// contention on one row, fail-closed accounting — arbitrated each call against a limit that did
// not exist.
//
// The project's recurring defect, once more: A MEASUREMENT STANDING IN FOR THE PROPERTY. A budget
// that is COUNTED stood in for a budget that is BOUNDED.
//
// These tests exercise the refusals. A refusal nobody runs is an assumption about control flow —
// the fail-open in core.js survived 83 passing assertions on exactly that basis.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

const { runHarvestAndImport, SOURCE_KEY } = require('./sam-sgs-job');

/**
 * Deps that get as far as the ceiling check and no further.
 *
 * The network is deliberately a throwing function rather than a fake feed: if a refusal ever stops
 * refusing, the test fails with "the harvest reached the network", which names the actual problem.
 * A fake feed would let the run continue and the assertion would be about some later symptom.
 */
function depsWithCeiling(daily_call_ceiling, { reserved = 0 } = {}) {
  const seen = { getConnector: 0, reservedToday: 0, beginSync: 0, fetched: 0 };
  return {
    seen,
    deps: {
      beginObjectiveRun: async () => ({ duplicate: false, runId: 'run-fixture', context: { runId: 'run-fixture', companyId: 'co-fixture' } }),
      runs: { cronIntentKey: () => 'intent-fixture' },
      sync: {
        async getConnector(k) { seen.getConnector += 1; assert.equal(k, SOURCE_KEY); return daily_call_ceiling === 'NO_ROW' ? null : { source_key: k, daily_call_ceiling }; },
        async reservedToday() { seen.reservedToday += 1; return { reserved }; },
        async beginSync() { seen.beginSync += 1; return { syncId: 'sync-fixture' }; },
        async reserveCalls() { return { ok: true }; },
        async chargeCalls() {},
        async completeSync() {},
        async failSync() {},
      },
      fetchImpl: async () => { seen.fetched += 1; throw new Error('the harvest reached the network'); },
    },
  };
}

const run = async (deps) => runHarvestAndImport(async () => ({ rows: [] }), { log: () => {}, deps });

// ── NULL: the case that used to proceed ─────────────────────────────────────

test('a NULL daily_call_ceiling REFUSES — it is not a licence to harvest uncapped', async () => {
  const { deps, seen } = depsWithCeiling(null);
  const r = await run(deps);

  assert.equal(r.ok, false, 'the harvest reported success with no ceiling configured');
  assert.match(String(r.refusedBecause || r.error), /no finite daily call ceiling/i);
  assert.equal(seen.fetched, 0, 'the harvest called SAM.gov with no ceiling to enforce');
});

test('the NULL refusal says what to set, and does not invent a number', async () => {
  const lines = [];
  const { deps } = depsWithCeiling(null);
  await runHarvestAndImport(async () => ({ rows: [] }), { log: (s) => lines.push(s), deps });
  const out = lines.join('\n');

  assert.match(out, /daily_call_ceiling/, 'the refusal does not name the column to set');
  assert.match(out, /REFUSING TO HARVEST/);
  // The SAM.gov documentation publishes no numeric limit for any role, so a default would be a
  // guess that becomes indistinguishable from a measured limit the moment it lands in the column.
  assert.doesNotMatch(out, /defaulting to|assuming a ceiling of|using \d+ as/i,
    'the refusal invents a ceiling instead of requiring one');
});

// ── the shapes that are not a ceiling either ────────────────────────────────

for (const bad of [0, -1, 1.5, '900', Number.NaN, Number.POSITIVE_INFINITY]) {
  test(`a daily_call_ceiling of ${JSON.stringify(bad)} REFUSES`, async () => {
    const { deps, seen } = depsWithCeiling(bad);
    const r = await run(deps);

    assert.equal(r.ok, false, `${JSON.stringify(bad)} was accepted as a ceiling`);
    assert.equal(seen.fetched, 0, 'the harvest reached the network');
  });
}

test("'900' as a string is refused, not coerced — a ceiling read as text is not a measured one", async () => {
  // pg returns NUMERIC as a string. If this column is ever NUMERIC rather than INTEGER, the
  // comparison `today.reserved >= '900'` would still work by coercion and the refusal would
  // silently stop firing. Refusing the string makes that a visible failure instead.
  const { deps } = depsWithCeiling('900');
  const r = await run(deps);
  assert.equal(r.ok, false);
  assert.match(String(r.refusedBecause || r.error), /positive integer/i);
});

// ── and the ceiling still does its original job ─────────────────────────────

test('a spent finite ceiling still refuses, with the figures', async () => {
  const { deps, seen } = depsWithCeiling(900, { reserved: 900 });
  const r = await run(deps);

  assert.equal(r.ok, false);
  assert.match(String(r.refusedBecause || r.error), /call budget is spent|already reserved/i);
  assert.equal(seen.fetched, 0);
});

test('a finite ceiling with room left does NOT refuse at this gate', async () => {
  // The control must not have become a blanket refusal. This run is expected to fail LATER, at the
  // network — which is the proof that the ceiling check passed it through.
  const { deps, seen } = depsWithCeiling(900, { reserved: 10 });
  await run(deps).catch(() => {});

  assert.equal(seen.reservedToday, 1, 'the budget was never read');
  assert.ok(seen.beginSync >= 1 || seen.fetched >= 1,
    'a ceiling with 890 calls remaining refused anyway — the gate is now a blanket refusal');
});

// ── the activation default, asserted against server.js as source ────────────
//
// The scheduling decision happens at module scope in server.js, inside a cron registration that
// cannot be imported without starting the application. So this is a source assertion, and it is
// written to fail on the specific thing that was wrong rather than on the presence of a string.

test('the harvest schedules only on an EXPLICIT activation, not on the absence of a pause', () => {
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', '..', '..', 'server.js'), 'utf8');

  assert.match(src, /SAM_HARVEST_ACTIVATED\s*=\s*process\.env\.SAM_HARVEST_ACTIVATED\s*===\s*'1'/,
    'there is no explicit activation variable');
  assert.match(src, /else if \(!SAM_HARVEST_ACTIVATED\)/,
    'an unset activation does not take its own branch, so it falls through to scheduling');

  // The defect in one line: `if (PAUSED) {...} else { schedule() }` means every way of LOSING the
  // pause variable — a new environment from a template, a rollback past the guard, a tidy-up —
  // resumes harvesting with nothing in the log to say so.
  const bare = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(bare, /if \(SAM_HARVEST_PAUSED\) \{[\s\S]{0,400}?\} else \{\s*console\.log\('\[CRON\] SAM\.gov harvest ACTIVE/,
    'the pause is still opt-in: unset means scheduled');

  // And the override survives, so an operator can stop a running harvest without having to find
  // and unset the activation variable under pressure.
  assert.match(bare, /SAM_HARVEST_PAUSED/, 'the pause override was removed');
});
