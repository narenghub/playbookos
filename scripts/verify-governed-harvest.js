#!/usr/bin/env node
// ── IS THE SCHEDULED HARVEST GOVERNED? ───────────────────────────────────────
//
//   railway ssh --service playbookos 'node /app/scripts/verify-governed-harvest.js'
//
// --service IS NOT OPTIONAL — the linked service in this project is Postgres, where there is no
// node and no /app, and the error reads like a broken deploy. In the Railway WEB console `node`
// is not on PATH at all; use the absolute interpreter there:
//
//   /mise/installs/node/22.23.5/bin/node /app/scripts/verify-governed-harvest.js
//
// Owner directive 2026-12-02 item 10: "demonstrate a naturally scheduled governed harvest after
// the final deployed build."
//
// ── THIS SCRIPT IS READ-ONLY. IT WRITES NOTHING AND IT STARTS NOTHING ────────
//
// No INSERT, no UPDATE, no DELETE, and above all it does NOT run a harvest. That restraint is the
// whole point: triggering one by hand would prove the code path and would NOT prove the claim,
// which is that the harvest THE SCHEDULE starts is governed. A verification that causes the thing
// it is verifying has measured itself.
//
// It therefore also does not need the cleanup discipline the live verify-* scripts carry, because
// it creates no fixtures to clean up.
//
// ── WHY A SCRIPT RATHER THAN A PASTED QUERY ──────────────────────────────────
//
// Three of the four findings this script checks were ones I first got wrong by reading a number
// without its neighbour: `records_seen = 0` next to an import batch of 191, an empty budget table
// next to a deploy clock, a ninety-day uptime that belonged to the host. The checks below pair
// each number with the one that interprets it, so the pairing cannot be forgotten under time
// pressure at 3am.
'use strict';

require('dotenv').config();
const { query } = require('../src/lib/db');
// Not String(d).slice(0, 10). Postgres hands back Date objects, and that yields "Wed Dec 03",
// which compares against an ISO day by weekday name. iso-day.js documents two real defects from
// exactly this; the preflight guard caught a third one in the first draft of THIS file, where the
// budget lookup below would have matched nothing and reported the control broken while it worked.
const { isoDay } = require('../src/lib/office/iso-day');

const SOURCE = 'sam_sgs';
const bar = (c = '─') => c.repeat(78);
const iso = (d) => (d ? new Date(d).toISOString() : 'null');

let fail = 0;
let warn = 0;
const ok = (l) => console.log(`ok    ${l}`);
const bad = (l, d) => { fail += 1; console.log(`FAIL  ${l}`); if (d) console.log(`        ${d}`); };
const note = (l) => { warn += 1; console.log(`note  ${l}`); };

async function main() {
  console.log(`${bar()}\nIS THE SCHEDULED HARVEST GOVERNED?  (read-only)\n${bar()}`);
  console.log(`now ${new Date().toISOString()}\n`);

  // ── 1. THE RESERVATION LEDGER ───────────────────────────────────────────────
  // The control is preventive: allowance is reserved BEFORE each attempt. So for any run that
  // happened after the control shipped, a row must exist for that UTC day.
  const budget = (await query(
    `SELECT source_key, utc_day, reserved, ceiling, first_reserved_at, last_reserved_at
       FROM source_call_budget WHERE source_key = $1
      ORDER BY utc_day DESC LIMIT 3`, [SOURCE])).rows;

  console.log('── source_call_budget ──');
  if (!budget.length) {
    console.log('  (no rows)');
  } else {
    for (const b of budget) {
      console.log(`  ${isoDay(b.utc_day)}  reserved=${b.reserved}  ceiling=${b.ceiling}`
        + `  first=${iso(b.first_reserved_at)}  last=${iso(b.last_reserved_at)}`);
    }
  }

  // ── 2. RUNS SINCE THE RESERVATION SHIPPED ──────────────────────────────────
  // Hard-coded because it is a historical fact, not a setting: the commit that made accounting
  // preventive went live at this instant. A run before it CANNOT have reserved and is not
  // evidence of a defect; a run after it MUST have.
  const CONTROL_LIVE = new Date('2026-12-03T00:53:00Z');

  const runs = (await query(
    `SELECT id, status, started_at, finished_at, calls_made, call_ceiling,
            records_seen, records_upserted, high_water_mark
       FROM source_sync_runs WHERE source_key = $1
      ORDER BY started_at DESC LIMIT 8`, [SOURCE])).rows;

  console.log('\n── source_sync_runs ──');
  for (const r of runs) {
    const era = new Date(r.started_at) >= CONTROL_LIVE ? 'governed-era' : 'pre-control';
    console.log(`  ${iso(r.started_at)}  ${String(r.status).padEnd(10)} calls=${r.calls_made}/${r.call_ceiling}`
      + `  seen=${r.records_seen}  upserted=${r.records_upserted}  [${era}]`);
  }

  const governed = runs.filter((r) => new Date(r.started_at) >= CONTROL_LIVE);

  console.log(`\n${bar()}\nVERDICT\n${bar()}`);

  if (!governed.length) {
    note(`no ${SOURCE} run has started since the reservation control went live at `
      + `${CONTROL_LIVE.toISOString()}`);
    console.log('        The schedule is 20 0,3,6,9,12,15,18,21 * * * — wait for the next fire.');
    console.log('        DO NOT run a harvest by hand to make this pass: a forced run proves the');
    console.log('        code path, not that the SCHEDULE produces a governed harvest.');
  }

  for (const r of governed) {
    const day = isoDay(r.started_at);
    const row = budget.find((b) => isoDay(b.utc_day) === day);

    if (!row) {
      bad(`the run at ${iso(r.started_at)} has NO source_call_budget row for ${day}`,
        'it started after the control shipped, so allowance should have been reserved before '
        + 'its first request — this is the control failing to engage');
      continue;
    }
    ok(`the run at ${iso(r.started_at)} has a budget row for ${day}: reserved=${row.reserved}`);

    // Reservation is taken BEFORE the attempt, so it must equal or LEAD the charge, never trail
    // it. Trailing would mean a request was made that nothing reserved — the exact hole item 6
    // exists to close.
    if (row.reserved < r.calls_made) {
      bad(`reserved (${row.reserved}) TRAILS calls_made (${r.calls_made}) for ${day}`,
        'a request was made that no reservation covered');
    } else {
      ok(`reserved ${row.reserved} >= calls_made ${r.calls_made} — nothing went unreserved`);
    }

    if (row.ceiling != null && row.reserved > row.ceiling) {
      bad(`reserved ${row.reserved} exceeds ceiling ${row.ceiling} for ${day}`);
    }
  }

  // ── 3. records_seen READ BESIDE ITS IMPORT BATCH, NEVER ALONE ──────────────
  //
  // THE TRAP THIS EXISTS TO DISARM. On 2026-12-03 I read `calls_made=25, records_seen=0` and began
  // writing up "25 requests returning nothing". The import batch for the same minute said
  // rows=191: the harvest fetched 191 notices and accepted none because all were already held.
  // closeSyncRecord takes no stats and never writes records_seen, so the column sits at its
  // DEFAULT 0 while the batch carries the truth. Reading either number alone gives a wrong answer.
  const batches = (await query(
    `SELECT imported_at, row_count, accepted_count, rejected_count
       FROM opportunity_import_batches WHERE source = 'url'
      ORDER BY imported_at DESC LIMIT 4`)).rows;

  console.log('\n── what the harvest actually FETCHED (import batches) ──');
  for (const b of batches) {
    console.log(`  ${iso(b.imported_at)}  fetched=${b.row_count}  accepted=${b.accepted_count}`
      + `  rejected=${b.rejected_count}`);
  }

  const zeroSeen = runs.filter((r) => r.records_seen === 0 && r.calls_made > 1);
  if (zeroSeen.length) {
    note(`${zeroSeen.length} run(s) report records_seen=0 despite making calls`);
    console.log('        This is a KNOWN REPORTING GAP, not a dead harvest: closeSyncRecord never');
    console.log('        writes records_seen. Judge productivity from the import batch above —');
    console.log('        fetched>0 with accepted=0 means "nothing new", which is healthy.');
  }

  // ── 4. WATCH TYPES ──────────────────────────────────────────────────────────
  const types = (await query(
    `SELECT notice_type, count(*)::int c FROM federal_opportunities
      WHERE is_current GROUP BY 1 ORDER BY 2 DESC`)).rows;
  console.log('\n── current opportunities by notice_type ──');
  for (const t of types) console.log(`  ${String(t.notice_type).padEnd(20)} ${t.c}`);

  const watch = types.filter((t) => ['presolicitation', 'sources_sought'].includes(t.notice_type));
  if (watch.length) {
    ok(`watch-list notice types are being ingested: ${watch.map((w) => `${w.notice_type}=${w.c}`).join(', ')}`);
  } else {
    note('no presolicitation or sources_sought rows yet');
    console.log('        Expected until a harvest runs under the build carrying WATCH_TYPES, and');
    console.log('        it also depends on SAM publishing any in the window. Absence here is not');
    console.log('        by itself a defect.');
  }

  // ── 5. ABANDONED RUNS ───────────────────────────────────────────────────────
  const stuck = (await query(
    `SELECT id, started_at FROM source_sync_runs
      WHERE status = 'running' AND started_at < NOW() - INTERVAL '1 hour'`)).rows;
  if (stuck.length) {
    note(`${stuck.length} run(s) stuck in 'running' for over an hour`);
    for (const s of stuck) console.log(`        ${iso(s.started_at)}  ${s.id}`);
    console.log("        dayBudget SUMs source_sync_runs, so an abandoned run's charged calls");
    console.log('        count against the day indefinitely. Negligible at one call each.');
  }

  console.log(`\n${bar()}`);
  console.log(`${fail === 0 ? 'PASS' : 'FAIL'}  ${fail} failure(s), ${warn} note(s)`);
  if (fail === 0 && !governed.length) {
    console.log('      NOTE: passing with no governed-era run means nothing has been PROVEN yet.');
    console.log('      Item 10 is satisfied only when a scheduled run appears above with a');
    console.log('      matching budget row.');
  }
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.log(`FAIL ${e.stack || e.message}`); process.exit(1); });
