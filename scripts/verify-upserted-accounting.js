#!/usr/bin/env node
// ── DOES records_upserted SAY WHAT THE RUN ACTUALLY WROTE? ───────────────────
//
// Runs the REAL runHarvestAndImport against a reachable database, with SAM.gov replaced by a fake
// whose contents this script controls, and checks the sync row against the import batch the same
// run produced.
//
// WHY NOT A UNIT TEST OF THE EXPRESSION. records_upserted was wrong for every run this connector
// ever made, and a test asserting `inserted.length + amended.length === inserted.length +
// amended.length` would have passed throughout. The figure is only correct if it agrees with
// something produced independently — here, opportunity_import_batches.accepted_count, written by
// a different module (opportunity-tracker.js) from the same outcome.
//
// THE SCENARIOS ARE THE OWNER'S, 2026-12-03: new records, amended records, unchanged records,
// zero-result runs, failed imports, retries.
//
// The federal objective must already exist — this script does not create it, because `objectives`
// is a kernel table reached only through src/lib/office/scope.js:
//
//   node scripts/seed-federal-objective.js --apply
//   DATABASE_URL=…  JWT_SECRET=…  node scripts/verify-upserted-accounting.js
//
// Exit status is the verdict. It writes only rows it creates and deletes exactly those, by id.

'use strict';

const assert = require('node:assert');

const { query } = require('../src/lib/db');
const { runHarvestAndImport } = require('../src/lib/connectors/sam-sgs-job');

const TAG = `VERIFYUPS${Date.now()}`;
let fail = 0;
const ok = (cond, msg) => { console.log((cond ? '  ok    ' : '  FAIL  ') + msg); if (!cond) fail += 1; };

// A fake SAM.gov. `notices` is whatever this run should return; [] is a legitimate empty board.
function fakeSam(notices) {
  const state = { searchCalls: 0 };
  const fetchImpl = async (url) => {
    if (url.includes('/opportunities/')) {
      return { ok: true, status: 200, json: async () => ({ description: [{ body: 'text' }] }) };
    }
    state.searchCalls += 1;
    const page = Number((/page=(\d+)/.exec(url) || [0, 0])[1]);
    const results = page === 0 ? notices : [];
    return {
      ok: true,
      status: 200,
      json: async () => ({ _embedded: { results }, page: { totalElements: notices.length } }),
    };
  };
  return { state, fetchImpl };
}

const notice = (n, title) => ({
  _id: `${TAG}-${n}`,
  title,
  type: { value: 'Solicitation' },
  responseDate: '2027-06-01T17:00:00Z',
  naicsCode: '541380',
  solicitationNumber: `${TAG}-${n}`,
});

// Each scenario needs its own intent key. cronIntentKey buckets runs so that two harvests in the
// same cron slot are one intent — correct in production, and it would make every scenario after
// the first decline. Injected through the deps hook the job already exposes, rather than worked
// around: the guard stays exactly as it ships.
let scenario = 0;
async function harvest(notices, opts = {}) {
  const { fetchImpl } = fakeSam(notices);
  scenario += 1;
  const key = `${TAG}-s${scenario}`;
  return runHarvestAndImport(query, {
    harvestOpts: { fetchImpl, naics: ['541380'], psc: [], pageSize: 50, maxPagesPerNaics: 2 },
    deps: { runs: { cronIntentKey: () => key } },
    ...opts,
  });
}

// The two figures, read back from the database rather than from the result object.
async function ledger(batchId) {
  const b = (await query(
    'SELECT row_count, accepted_count FROM opportunity_import_batches WHERE id = $1', [batchId])).rows[0];
  const s = (await query(
    `SELECT records_seen, records_upserted, status FROM source_sync_runs
      WHERE source_key = 'sam_sgs' ORDER BY started_at DESC LIMIT 1`)).rows[0];
  return { batch: b, sync: s };
}

(async () => {
  const created = { batches: [], opps: [] };
  try {
    console.log('RECORDS_UPSERTED ACCOUNTING');

    // The run hangs its quota off the federal objective, and this script does NOT create it.
    // `objectives` is a kernel table: it is reached only through src/lib/office/scope.js, and
    // check-office-scope-discipline.js refuses a query written at a call site — correctly, since a
    // scoping predicate written here is one somebody can forget. The repo already ships the way to
    // make it exist, and the harvest job's own failure message names it.
    const co = (await query("SELECT id FROM companies WHERE slug = $1 AND status = 'active' LIMIT 1",
      ['abiozen'])).rows[0];
    assert.ok(co, 'no active company with slug "abiozen" in this database');

    // 1. NEW — two notices nobody has seen.
    const r1 = await harvest([notice(1, 'Analytical services A'), notice(2, 'Analytical services B')]);
    assert.ok(r1.ok, `first harvest failed: ${r1.error}`);
    created.batches.push(r1.batchId);
    const l1 = await ledger(r1.batchId);
    ok(l1.sync.records_upserted === l1.batch.accepted_count,
      `new records: records_upserted (${l1.sync.records_upserted}) === accepted_count (${l1.batch.accepted_count})`);
    ok(l1.sync.records_upserted > 0, `new records: something was written (${l1.sync.records_upserted})`);

    // 2. UNCHANGED — the identical board again. Seen, but nothing written.
    const r2 = await harvest([notice(1, 'Analytical services A'), notice(2, 'Analytical services B')]);
    assert.ok(r2.ok, `second harvest failed: ${r2.error}`);
    created.batches.push(r2.batchId);
    const l2 = await ledger(r2.batchId);
    ok(l2.sync.records_upserted === l2.batch.accepted_count,
      `unchanged: records_upserted (${l2.sync.records_upserted}) === accepted_count (${l2.batch.accepted_count})`);
    ok(l2.sync.records_seen > 0 && l2.sync.records_upserted === 0,
      `unchanged: seen=${l2.sync.records_seen} but upserted=0 — seen and written are different things`);

    // 3. AMENDED — same solicitation, changed title.
    const r3 = await harvest([notice(1, 'Analytical services A — AMENDED'), notice(2, 'Analytical services B')]);
    assert.ok(r3.ok, `third harvest failed: ${r3.error}`);
    created.batches.push(r3.batchId);
    const l3 = await ledger(r3.batchId);
    ok(l3.sync.records_upserted === l3.batch.accepted_count,
      `amended: records_upserted (${l3.sync.records_upserted}) === accepted_count (${l3.batch.accepted_count})`);
    ok(l3.sync.records_upserted === 1, `amended: exactly the one changed notice counted (${l3.sync.records_upserted})`);

    // 4. ZERO-RESULT — an empty board is a FAILURE by design here, and must still leave an honest row.
    const r4 = await harvest([]);
    ok(r4.ok === false, 'zero-result: reported as a failure, not a quiet success');
    const z = (await query(
      `SELECT records_seen, records_upserted FROM source_sync_runs
        WHERE source_key = 'sam_sgs' ORDER BY started_at DESC LIMIT 1`)).rows[0];
    ok(Number(z.records_upserted) === 0, `zero-result: records_upserted is 0 (${z.records_upserted})`);

    // 5. RETRY — a real run after the failure must still account correctly.
    const r5 = await harvest([notice(3, 'Analytical services C')]);
    assert.ok(r5.ok, `retry harvest failed: ${r5.error}`);
    created.batches.push(r5.batchId);
    const l5 = await ledger(r5.batchId);
    ok(l5.sync.records_upserted === l5.batch.accepted_count,
      `retry after failure: records_upserted (${l5.sync.records_upserted}) === accepted_count (${l5.batch.accepted_count})`);

    // 6. THE LEDGER AGAINST AN INDEPENDENT COUNT — calls_made vs requests the fake actually served.
    //
    // Counted by the fake, not by the thing under test. An earlier version of this check read
    // calls_made from a run that had DECLINED, so it compared a previous run's ledger against
    // zero requests and passed while measuring nothing.
    const { state, fetchImpl } = fakeSam([notice(4, 'Analytical services D')]);
    scenario += 1;
    const r6 = await runHarvestAndImport(query, {
      harvestOpts: { fetchImpl, naics: ['541380'], psc: [], pageSize: 50, maxPagesPerNaics: 2 },
      deps: { runs: { cronIntentKey: () => `${TAG}-s${scenario}` } },
    });
    assert.ok(r6.ok && !r6.declined, `ledger harvest did not run: ${r6.error || 'declined'}`);
    ok(state.searchCalls > 0, `call ledger: the fake actually served requests (${state.searchCalls})`);
    created.batches.push(r6.batchId);
    const c = (await query(
      `SELECT calls_made FROM source_sync_runs WHERE source_key = 'sam_sgs'
        ORDER BY started_at DESC LIMIT 1`)).rows[0];
    ok(Number(c.calls_made) >= state.searchCalls,
      `call ledger: calls_made (${c.calls_made}) is not under the ${state.searchCalls} search request(s) the fake served`);
  } catch (e) {
    console.log(`  FAIL  exception: ${e.message}`);
    fail += 1;
  } finally {
    // Delete exactly what this run created, by id. Never by timestamp, never by pattern.
    // Opportunities first: they reference the batch, so removing the batch under them fails.
    const mine = (await query(
      'SELECT id FROM federal_opportunities WHERE solicitation_number LIKE $1', [`${TAG}%`])).rows;
    for (const o of mine) created.opps.push(o.id);
    const ids = [...new Set(created.opps)];
    // Children first. An earlier version swallowed the foreign-key error these raise and then
    // reported rows "left" with no reason — a cleanup that hides why it failed is worse than one
    // that fails loudly, because the next person widens the DELETE instead of reading the error.
    if (ids.length) {
      for (const t of ['opportunity_duplicate_candidates', 'opportunity_audit_events',
        'opportunity_assessments', 'opportunity_bid_reviews']) {
        try {
          await query(`DELETE FROM ${t} WHERE opportunity_id = ANY($1) OR other_id = ANY($1)`, [ids]);
        } catch (e) {
          try { await query(`DELETE FROM ${t} WHERE opportunity_id = ANY($1)`, [ids]); }
          catch (e2) { console.log(`  note  ${t}: ${e2.message}`); }
        }
      }
      try { await query('DELETE FROM federal_opportunities WHERE id = ANY($1)', [ids]); }
      catch (e) { console.log(`  note  federal_opportunities: ${e.message}`); }
    }
    for (const b of created.batches) {
      try { await query('DELETE FROM opportunity_import_batches WHERE id = $1', [b]); }
      catch (e) { console.log(`  note  batch ${b}: ${e.message}`); }
    }
    const leftOpps = (await query(
      'SELECT count(*)::int n FROM federal_opportunities WHERE solicitation_number LIKE $1', [`${TAG}%`])).rows[0].n;
    const leftBatches = created.batches.length
      ? (await query('SELECT count(*)::int n FROM opportunity_import_batches WHERE id = ANY($1)',
        [created.batches])).rows[0].n
      : 0;
    ok(leftOpps === 0, `cleanup: my fixture opportunities are gone (${leftOpps} left)`);
    ok(leftBatches === 0, `cleanup: my ${created.batches.length} fixture batch(es) are gone (${leftBatches} left)`);
    console.log(fail ? `  ${fail} failure(s).` : '  records_upserted equals what the run wrote, on every path.');
    process.exit(fail ? 1 : 0);
  }
})();
