// ── THE HARVEST JOB ──────────────────────────────────────────────────────────
//
// One implementation, used by BOTH the cron in server.js and scripts/harvest-sam-gov.js. Keeping
// them on one path is the point: a scheduled job that drifts from the command an operator runs by
// hand is a job nobody can reproduce when it misbehaves at 3am.
//
// Returns a result object rather than printing or exiting, so the caller decides what a failure
// means — an exit code for the CLI, an alert for the cron.

'use strict';

const SGS = require('./sam-sgs');
const OFFICIAL = require('./sam-official');
const FRESH = require('./feed-freshness');
const T = require('../office/opportunity-tracker');

const SOURCE_KEY = 'sam_sgs';
const OBJECTIVE_ID = 'obj-abiozen-federal-contracts';

/**
 * Open a durable record of this harvest, and never let failing to do so stop the harvest.
 *
 * SAM.gov had no row in `source_sync_runs` at all — only grants_gov did — so "when did this source
 * last sync, and did it work?" had no answer for the source that matters most, and any screen
 * reading that table for SAM showed nothing. That is what this fixes.
 *
 * ── WHY A REFUSAL HERE IS TOLERATED, WHEN grants-gov-job TREATS IT AS FATAL ──
 *
 * Because the two mean different things. The grants harvest writes THROUGH sync-run: no sync, no
 * rows, so a refusal must reach the caller. This harvest writes through opportunity-tracker and has
 * done since 2026-11-12; the sync row is a RECORD OF the work, not permission for it. SAM's
 * authorization is the cron and the job's own guards, exactly as before this change.
 *
 * So a database that has not yet been seeded with the sam_sgs connector — any deploy that lands
 * ahead of its migration — keeps harvesting and says loudly that it could not record the run.
 * Stopping federal ingestion in order to gain a log row would be the wrong trade, and a deploy-order
 * landmine in a correction meant to be releasable on its own.
 *
 * ── CORRECTED 2026-12-02: THAT ARGUMENT IS RIGHT ABOUT THE SYNC ROW AND WRONG ABOUT THE RUN ──
 *
 * It was written about a missing CONNECTOR row, where it holds exactly as stated. What actually
 * went missing was the OBJECTIVE, and the two failures are not the same thing wearing different
 * names.
 *
 * Measured on staging: five unattended harvests at a three-hourly cadence, zero rows in
 * source_sync_runs. `obj-abiozen-federal-contracts` does not exist — both federal jobs reference
 * it by literal id and nothing in the repository creates it — so startRun threw every time, this
 * function swallowed it, and the harvest ran.
 *
 * The sync row IS a record of the work, and may be lost without stopping it. THE AGENT RUN IS NOT.
 * sync-run.js states why: "the agent_run is what carries the kill switch, the cost ledger and the
 * audit trail, so a sync outside a run would be a sync nobody can stop." A scheduled job running
 * where no stop can reach it is not a missing log line; it is unsupervised automation, and it had
 * been running on a timer.
 *
 * So the two failures are now separated. A failure to open the agent_run REFUSES — loudly, with
 * the command that fixes it. A failure to open the sync row or charge the call keeps harvesting,
 * exactly as argued above.
 */
async function openSyncRecord(q, { log, deps }) {
  const S = deps.sync || require('./sync-run');
  const startRun = deps.beginObjectiveRun || require('../office/run').beginObjectiveRun;
  const { cronIntentKey } = deps.runs || require('../runs');

  // ── THE ENVELOPE. Not optional, and not a record. ──
  let begun;
  try {
    begun = await startRun({
      objectiveId: OBJECTIVE_ID,
      trigger: 'cron',
      triggerDetail: 'sam-gov-harvest',
      workflow: 'federal-solicitation-harvest',
      agent: 'sam-sgs-connector',
      product: 'abiozen',
      intentKey: cronIntentKey('sam-gov-harvest', new Date()),
    }, deps);
  } catch (e) {
    log('  REFUSING TO HARVEST — the agent_run could not be opened.');
    log(`    ${e.message}`);
    log('    The run carries the kill switch, the cost ledger and the audit trail. Harvesting');
    log('    without one is automation nothing can stop, which is worse than not harvesting.');
    log('    If the objective is missing: node scripts/seed-federal-objective.js --apply');
    return { refused: e.message, refusedBecause: 'agent_run could not be opened' };
  }
  if (begun.duplicate) return { declined: true };

  const ctx = begun.context;

  // ── THE REQUEST METER ─────────────────────────────────────────────────────
  //
  // Owner directive 2026-12-02 item 6: "Do not count a logical harvest as one HTTP request if it
  // makes multiple requests."
  //
  // This used to be `chargeCalls(ctx, syncId, 1)` RIGHT HERE — before a single request had been
  // made, charging a flat 1 for a harvest that then made one request per NAICS/PSC filter per page
  // plus one per description. The verified staging row read `calls=1/900` for a run that had seen
  // 1,714 records across 13 filters.
  //
  // Two things were wrong and only one was the number. Charging BEFORE the work means the charge
  // cannot depend on the work; so the meter travels with the record and is charged at close, where
  // the real count is known. The counter itself lives at the fetch boundary in sam-sgs.js, which is
  // the only place that can be right by construction.
  const meter = { requests: 0 };

  // ── THE RESERVATION, WHICH IS THE GATE ────────────────────────────────────
  //
  // Owner directive 2026-12-02: "Reserve or charge request allowance before each network attempt,
  // including retries and document retrieval. Enforce the shared daily ceiling across concurrent
  // manual and scheduled harvests. Missing or unavailable quota accounting must not silently
  // permit unmetered requests."
  //
  // Three separate things, and the previous version got one of them.
  //
  //   BEFORE EACH ATTEMPT — the charge used to land at close, so a run that overran the day only
  //   said so once it was over, and a run that was killed said nothing at all. This closure is
  //   awaited inside getJson, before the fetch, for search pages and descriptions alike.
  //
  //   ACROSS CONCURRENT HARVESTS — dayBudget SUMs source_sync_runs, and a SUM cannot be gated:
  //   the operator's manual harvest and the three-hourly one both read the same total, both find
  //   room, both proceed. reserveCalls contends for one row in source_call_budget, so the second
  //   one waits and is then judged against the committed number.
  //
  //   NOT SILENTLY UNMETERED — reserveCalls REFUSES when there is no connector row to account
  //   against, and throws if the database cannot be reached. Both end the harvest. That reverses
  //   the old posture here, and reversing it is the point: production has 193 import batches and
  //   0 sync runs precisely because an accounting failure was treated as cosmetic.
  const reserve = async (n = 1) => S.reserveCalls(ctx, SOURCE_KEY, n, deps);

  // A READ, not a reservation, so the common refusal is one line in the log instead of a stack
  // trace from the middle of page three. Deliberately not reserveCalls: a probe that reserved
  // would spend one call per run whether or not the run went on to use it, and a ledger that
  // drifts by one per run is a ledger somebody eventually stops trusting.
  //
  // Being a read, it is stale the moment it returns — which is fine, because it is NOT the gate.
  // The gate is the per-request reservation above, which arbitrates every single attempt.
  try {
    const conn = await S.getConnector(SOURCE_KEY, deps);
    if (!conn) {
      log(`  REFUSING TO HARVEST — no connector row for ${SOURCE_KEY}, so nothing can account `
        + 'for these requests.');
      return { refused: `no connector row for ${SOURCE_KEY}`, refusedBecause: 'request accounting is unavailable' };
    }
    const today = await S.reservedToday(ctx, SOURCE_KEY, deps);
    const ceiling = conn.daily_call_ceiling;

    // ── A FINITE CEILING IS REQUIRED. NULL REFUSES. ───────────────────────────
    //
    // Owner directive 2026-12-05 item 7: "Verify the live SAM budget configuration before enabling
    // discovery. Require a finite ceiling and preserve the harvest pause until activation is
    // authorized."
    //
    // This block used to read `if (ceiling != null && ...)` and then LOG, on the NULL branch,
    // "no published ceiling — metered, uncapped". That sentence was accurate and that is the
    // problem: metering records what was spent, a ceiling decides whether to spend it, and the
    // whole apparatus below — per-request reservation, cross-harvest contention, fail-closed
    // accounting — arbitrates every call against a limit that did not exist. Production reached
    // 193 import batches with 0 sync runs under exactly that arrangement.
    //
    // A measurement standing in for the property again: a budget that is *counted* standing in for
    // a budget that is *bounded*.
    //
    // So: UNKNOWN is now a refusal, not a licence. The value is an operator decision — the
    // SAM.gov documentation publishes no numeric limit for any role, so it cannot be derived and
    // must not be guessed. Set `source_connectors.daily_call_ceiling` deliberately.
    if (ceiling == null) {
      log(`  REFUSING TO HARVEST — ${SOURCE_KEY} has no daily call ceiling, so there is no limit `
        + 'to enforce. Metering records spend; it does not bound it.');
      log('    Set source_connectors.daily_call_ceiling to a finite number chosen on purpose. '
        + 'It is deliberately not defaulted: an invented limit is indistinguishable from a '
        + 'measured one once it is in the column.');
      return {
        refused: `${SOURCE_KEY} has no daily_call_ceiling`,
        refusedBecause: 'no finite daily call ceiling is configured',
      };
    }
    if (!Number.isInteger(ceiling) || ceiling <= 0) {
      log(`  REFUSING TO HARVEST — ${SOURCE_KEY}'s daily call ceiling is ${JSON.stringify(ceiling)}, `
        + 'which is not a positive whole number of calls.');
      return {
        refused: `daily_call_ceiling is ${JSON.stringify(ceiling)}`,
        refusedBecause: 'the configured daily call ceiling is not a positive integer',
      };
    }

    if (today.reserved >= ceiling) {
      log(`  REFUSING TO HARVEST — today's budget for ${SOURCE_KEY} is spent: `
        + `${today.reserved}/${ceiling} reserved (UTC day).`);
      log('    This is the rate limit doing its job, not an outage. The next UTC day resets it.');
      return {
        refused: `${today.reserved}/${ceiling} calls already reserved today`,
        refusedBecause: "today's call budget is spent",
      };
    }
    log(`  budget      : ${today.reserved}/${ceiling} reserved today · `
      + `${ceiling - today.reserved} remaining`);
  } catch (e) {
    // Fail CLOSED. The old comment here argued that a quota check which can take the harvest down
    // is worse than an over-spend. That argument holds for a check; it does not hold for the
    // ledger itself. If nothing can record what we spend, we do not spend it.
    log(`  REFUSING TO HARVEST — request accounting is unavailable: ${e.message}`);
    return { refused: e.message, refusedBecause: 'request accounting is unavailable' };
  }

  // ── THE RECORD. Losing it costs visibility, not control, so it does not stop the work. ──
  //
  // This is now true in a way it was not before. The sync record carries per-run EVIDENCE —
  // calls_made, route, watermark. The GATE lives in source_call_budget, which is keyed on company,
  // source and day and does not need this record to exist. So a harvest that loses its sync row is
  // genuinely still metered, where previously that sentence was aspirational.
  try {
    const { syncId } = await S.beginSync(ctx, { sourceKey: SOURCE_KEY, runId: begun.runId }, deps);
    return { ctx, syncId, S, meter, reserve };
  } catch (e) {
    log(`  sync record: NOT OPENED — ${e.message} (the harvest continues inside its agent_run and `
      + 'remains metered by source_call_budget; it will not appear in source_sync_runs)');
    return { ctx, unrecorded: e.message, meter, reserve };
  }
}

/** Close the record, in whichever direction. Never throws into the caller's result. */
async function closeSyncRecord(rec, { ok, error, log, deps, watermark, route, freshest, q, stats }) {
  if (!rec || !rec.syncId) return;

  // ── WHAT THE RUN SAW IS WRITTEN HERE, BEFORE THE ROW IS CLOSED ────────────
  //
  // It was written NOWHERE until 2026-12-03, so every row this path ever produced reported
  // records_seen = 0 — including a run that had just fetched 191 notices. Recorded on EVERY exit
  // for the same reason the quota is charged on every exit: a failed run's figures are the ones
  // somebody reads when they are trying to work out what went wrong.
  if (stats && rec.S && typeof rec.S.recordRunStats === 'function') {
    try {
      await rec.S.recordRunStats(rec.ctx, rec.syncId, {
        recordsSeen: stats.recordsSeen, recordsUpserted: stats.recordsUpserted,
      }, deps);
    } catch (e) {
      // Never throw into the caller's result: a stats write failing must not turn a successful
      // harvest into a failed one. It is reporting, and the harvest is the work.
      try { log(`  stats not recorded: ${e.message}`); } catch (_) {}
    }
  }

  // ── THE QUOTA IS CHARGED HERE, AND ONLY HERE ──────────────────────────────
  //
  // Every exit from the job funnels through this function — success, harvest failure, missing
  // company, dry run. Charging here rather than at each of them means a FAILED run is charged for
  // what it spent, which matters more than the success case: a run that aborts mid-harvest is
  // usually the one hammering the API, and under the old code it was free. It also means the next
  // exit path somebody adds is charged without having to remember to.
  //
  // Charged BEFORE the row is completed, so whoever reads source_sync_runs sees the count on a
  // closed row rather than a count that arrives after.
  const spent = (rec.meter && rec.meter.requests) || 0;
  if (spent > 0) {
    try {
      const charged = await rec.S.chargeCalls(rec.ctx, rec.syncId, spent, deps);

      // ── AN OVERRUN MUST NOT RECORD ZERO ────────────────────────────────────
      //
      // chargeCalls is ONE arbitrated UPDATE with `calls_made + n <= call_ceiling` in its WHERE
      // clause, and source_sync_runs_calls_check enforces the same thing at the engine. Both are
      // right. But they make the charge ALL OR NOTHING: a run that made 1,000 requests against a
      // 900 ceiling is refused wholesale and records **zero**, which reads as a run that made no
      // requests at all — the most misleading possible row, and worse than the literal 1 this
      // replaced.
      //
      // So the ceiling is filled to its headroom and the TRUE figure is logged. The row then says
      // "this run reached the ceiling", which is true, and the day's budget check refuses the next
      // run. Writing the real 1,000 is not available: the column cannot hold it, and widening the
      // constraint to let it would remove the engine-side guard that C5 proves is load-bearing.
      if (charged && charged.allowed === false) {
        const headroom = Number(charged.remaining) || 0;
        if (headroom > 0) {
          try { await rec.S.chargeCalls(rec.ctx, rec.syncId, headroom, deps); } catch { /* reported below */ }
        }
        log(`  [QUOTA OVERRUN] this run made ${spent} request(s) against a ceiling of `
          + `${charged.ceiling}. ${headroom} charged to reach the ceiling; the remaining `
          + `${spent - headroom} are OVER it and cannot be stored in a column the ceiling bounds.`);
        log('    The daily budget check will refuse the next run. The filter set is wider than '
          + 'this ceiling allows.');
      }
    } catch (e) {
      // The quota ledger failing must not fail the harvest — but it must be loud, because an
      // unrecorded charge is the condition under which a ceiling silently stops meaning anything.
      log(`  [QUOTA FAIL] ${spent} request(s) made and NOT charged: ${e.message}`);
    }
  }

  try {
    if (ok) await rec.S.completeSync(rec.ctx, rec.syncId, { highWaterMark: watermark }, deps);
    else await rec.S.endSyncUnsuccessfully(rec.ctx, rec.syncId, { status: 'failed', error }, deps);
  } catch (e) {
    log(`  sync record: NOT CLOSED — ${e.message}`);
  }

  // ── PROVENANCE AND FRESHNESS, WRITTEN SEPARATELY AND ALLOWED TO FAIL ──────
  //
  // Two of the conditions attached to the activation: record which interface produced the run, and
  // record how fresh the data was. Written with their own UPDATE rather than through completeSync
  // so that sync-run's contract is untouched — it is shared with grants_gov and usaspending, and
  // widening it for one source is how a shared accessor acquires a source-specific parameter.
  //
  // A failure here is swallowed and logged. Telemetry about a harvest must never be able to fail
  // the harvest: the row already records the outcome, and losing the route label is a worse
  // trade than losing the run.
  if (!q || (route === undefined && freshest === undefined)) return;
  try {
    await q(
      `UPDATE source_sync_runs SET route = COALESCE($2, route),
              freshest_record_at = COALESCE($3::timestamptz, freshest_record_at)
        WHERE id = $1`,
      [rec.syncId, route || null, freshest || null]);
  } catch (e) {
    log(`  [PROVENANCE FAIL] route/freshness not recorded: ${e.message}`);
  }
}

const COMPANY_SQL = `SELECT id, slug, display_name AS name
                       FROM companies WHERE slug = $1 AND status = 'active' LIMIT 1`;

/**
 * Harvest active biddable SAM.gov notices and import them.
 *
 * @param {Function} q      the database query function
 * @param {object}   opts   { log, dryRun, harvestOpts }
 * @returns {{ok: boolean, stats: object, outcome?: object, batchId?: string, error?: string}}
 */
async function runHarvestAndImport(q, {
  log = () => {}, dryRun = false, harvestOpts = {}, deps = {},
} = {}) {
  // Opened before the fetch, so a harvest that dies mid-flight leaves a 'running' row somebody can
  // find, rather than no evidence that it was ever attempted.
  const rec = dryRun ? null : await openSyncRecord(q, { log, deps });
  if (rec && rec.declined) {
    log('  declined: another run already owns this intent');
    return { ok: true, stats: { recordsSeen: 0 }, declined: true };
  }
  // ok:false, not ok:true. A refusal is a FAILURE to harvest and must reach the cron alerting as
  // one — reporting it as a successful no-op is how this condition stayed invisible for a day,
  // five scheduled runs and roughly two hundred stored opportunities.
  if (rec && rec.refused) {
    // The reason travels with the refusal. This said "agent_run could not be opened" for EVERY
    // refusal, which was true when that was the only one — and the moment a second refusal
    // reason existed (a spent daily budget) the message would have sent somebody to look at the
    // objective for a quota problem. A wrong diagnosis in an alert costs more than no diagnosis.
    const because = rec.refusedBecause || 'refused';
    return {
      ok: false, refused: true, error: `${because}: ${rec.refused}`,
      stats: { recordsSeen: 0 },
    };
  }

  // WHICH INTERFACE, AND WHY. Decided once and recorded, rather than taken silently. The official
  // API is preferred the moment a key exists; without one the undocumented backend is the only
  // route, and the decision object says so in words that reach the sync row.
  //
  // The key is read here and NEVER passed to the SGS route, which sends no credential at all.
  const routeChoice = OFFICIAL.chooseRoute({
    apiKey: process.env.SAM_API_KEY || null,
    preferOfficial: true,
  });
  log(`  preferred route: ${routeChoice.route} — ${routeChoice.reason}`);

  // ── THE ROUTE THAT RAN, NOT THE ROUTE THAT WAS PREFERRED ─────────────────
  //
  // Found 2026-12-02 by reading a live Refresh Now response that said `route: "official"`, on a day
  // when api.sam.gov had been measured as unreachable from three independent networks.
  //
  // chooseRoute() returns a PREFERENCE. It answers "which interface would we like", and it says
  // 'official' the moment a SAM_API_KEY exists — it never asks whether that interface answers. The
  // fetch below is unconditionally SGS.harvest(). The official route is not attempted here at all.
  //
  // So every run was recording `route: official` into the sync row and onto the board while one
  // hundred percent of the records came from the undocumented SGS backend. A false provenance label,
  // written to the database, in a pipeline whose whole purpose is federal compliance — and it is the
  // same defect class as the rest: a MEASUREMENT (a key is present) standing in for the PROPERTY
  // (that interface produced these rows).
  //
  // ACTUAL_ROUTE is what fetched. When the official route is implemented as a real attempt, this
  // becomes the result of that attempt rather than a constant, and the preference stays beside it so
  // "we wanted official and used SGS" remains sayable.
  const ACTUAL_ROUTE = 'sgs';
  if (routeChoice.route !== ACTUAL_ROUTE) {
    log(`  actual route  : ${ACTUAL_ROUTE} — the official route is not attempted by this job; `
      + 'the preference above is recorded, not performed');
  }

  let rows;
  let stats;
  try {
    ({ rows, stats } = await SGS.harvest({
      log,
      // The governed harvest ingests the watch list as well as the bid board. These notices were
      // already being fetched and discarded as `wrongNoticeType` — `types` is a client-side test,
      // not a query parameter — so this costs no additional request. They stay off the bid board
      // because is_biddable is a generated column that excludes their notice types.
      // Before ...harvestOpts, so a caller can still narrow it.
      types: SGS.HARVEST_TYPES,
      ...harvestOpts,
      // `meter` and `reserve` last, so a caller's harvestOpts cannot replace the counter the
      // evidence rests on — nor, more importantly, hand in a reserve that always says yes.
      meter: (rec && rec.meter) || null,
      reserve: (rec && rec.reserve) || null,
    }));
  } catch (e) {
    await closeSyncRecord(rec, {
      ok: false, error: e.message, log, deps, q, route: ACTUAL_ROUTE, stats,
    });
    throw e;
  }

  // Freshness is measured on the POSTED date of what came back, not on whether the run finished.
  // A run that completes every three hours proves the job is alive and says nothing about whether
  // the feed behind it is still producing — the distinction this project's incidents have all
  // turned on.
  const freshest = FRESH.freshestOf(rows);
  const freshness = FRESH.assessFreshness({
    sourceKey: SOURCE_KEY,
    freshestRecordAt: freshest,
    lastRunAt: new Date(),
    lastRunStatus: 'completed',
  });
  if (freshness.alert) {
    // Raised as a finding on the result, not sent. Nothing here reaches a transport.
    log(`  [FEED FRESHNESS] ${freshness.note}`);
  }

  // ZERO RECORDS SEEN IS A FAILURE, NOT AN EMPTY DAY.
  //
  // Every NAICS code queried here has standing federal activity measured in hundreds of notices.
  // Seeing none of them means the route moved, the response shape changed, or the host started
  // refusing us — all of which produce an empty board that looks exactly like a quiet market.
  // This is the single check that keeps an undocumented dependency honest, and it is the reason
  // this harvester is allowed to exist at all.
  if (stats.recordsSeen === 0) {
    const error = 'harvest saw ZERO records across every NAICS code — the route or its response '
      + `shape has changed. Verify ${SGS.SGS_SEARCH} by hand before trusting the board.`;
    await closeSyncRecord(rec, {
      ok: false, error, log, deps, q, route: ACTUAL_ROUTE, freshest, stats,
    });
    return { ok: false, stats, error, route: ACTUAL_ROUTE, preferred_route: routeChoice, freshness };
  }

  if (dryRun) return { ok: true, stats, dryRun: true, rows, route: ACTUAL_ROUTE, preferred_route: routeChoice, freshness };

  const slug = process.env.PRPA_COMPANY_SLUG || 'abiozen';

  // Descriptions we already hold are CARRIED FORWARD onto the row, not left blank.
  //
  // importRecords computes a content hash that INCLUDES the description. Sending an empty one for
  // a notice whose text we already stored would read as a change, raise a false amendment, and
  // replace the stored text with nothing — losing the very thing this fetch exists to collect.
  // So the stored description is copied onto the row first, and only the genuinely missing ones
  // are fetched. One request per notice is affordable for a backlog once; it is not affordable
  // every three hours forever.
  const have = new Set();
  try {
    const held = await q(
      `SELECT notice_id, description FROM federal_opportunities
        WHERE is_current AND description IS NOT NULL AND btrim(description) <> ''`);
    const byId = new Map(held.rows.map((r) => [r.notice_id, r.description]));
    for (const row of rows) {
      const existing = byId.get(row.NoticeId);
      if (existing) { row.Description = existing; have.add(row.NoticeId); }
    }
  } catch { /* table absent: fetch everything, which is correct on a fresh database */ }

  // Most descriptions arrive with the search result itself. This only chases the few that did not
  // — a notice whose text the index omitted — and skips anything already carrying one.
  const needing = rows.filter((r) => !String(r.Description || '').trim() && !have.has(r.NoticeId));
  log(`  descriptions: ${rows.length - needing.length} present · fetching ${needing.length} missing`);
  stats.descriptions = await SGS.fetchDescriptions(needing, {
    have, log,
    meter: (rec && rec.meter) || null,
    reserve: (rec && rec.reserve) || null,
  });
  log(`    fetched ${stats.descriptions.fetched} · skipped ${stats.descriptions.skipped} `
    + `· none published ${stats.descriptions.empty} · failed ${stats.descriptions.failed}`);
  const c = await q(COMPANY_SQL, [slug]);
  if (!c.rows.length) {
    const error = `no active company with slug "${slug}"`;
    await closeSyncRecord(rec, {
      ok: false, error, log, deps, q, route: ACTUAL_ROUTE, freshest, stats,
    });
    return { ok: false, stats, error };
  }

  const r = await T.importCsv(q, {
    companyId: c.rows[0].id,
    importedBy: 'harvest@playbookos',
    csvText: SGS.toCsv(rows),
    source: 'url',
    sourceDetail: `automated harvest ${new Date().toISOString()} from ${SGS.SGS_SEARCH} `
      + '(SAM.gov web UI backend, no API key, UNDOCUMENTED — see src/lib/connectors/sam-sgs.js)',
  });

  // ── WHAT THE RUN ACTUALLY WROTE ────────────────────────────────────────────
  //
  // closeSyncRecord reads stats.recordsUpserted, and NOTHING ever set it. The 2026-12-03 fix
  // wired records_seen and left this one exactly as the bug it describes: `recordsUpserted`
  // appeared once in this whole connector, at the read site, so it was always undefined,
  // recordRunStats defaulted it to 0, and GREATEST(0, 0) pinned it at zero forever. Measured on
  // staging the same day: the 21:20Z run wrote records_upserted=0 while its own import batch
  // recorded accepted_count=16.
  //
  // THE SAME EXPRESSION AS accepted_count, DELIBERATELY. opportunity-tracker.js sets
  // accepted_count = inserted.length + amended.length, so defining this the same way makes the
  // two columns reconcilable by equality rather than by interpretation. `unchanged` is excluded
  // from both: a notice we already held, re-read and not changed, was seen — which records_seen
  // counts — but nothing was written for it.
  //
  // SET HERE, NOT AT THE CLOSE CALL. The three earlier closeSyncRecord call sites are failure
  // exits taken BEFORE this import runs, and on those paths nothing was written and 0 is the
  // honest figure. Setting it on stats at the one point where an import has actually committed
  // keeps those paths correct without touching them.
  stats.recordsUpserted = r.outcome.inserted.length + r.outcome.amended.length;

  // ── CLOSE WHAT HAS EXPIRED ─────────────────────────────────────────────────
  //
  // A notice arrives open and stays open in our database forever, because status comes from the
  // source and the source stops mentioning a notice once it closes. So a solicitation whose own
  // deadline passed last night still reads `open` this morning — measured 2026-11-09, where the
  // soonest deadline on the board was already in the past.
  //
  // That is not cosmetic. It inflates the pipeline with work nobody can win, and the owner's
  // instruction is explicit: an expired contract is nothing we can act on.
  //
  // Narrow on purpose. Only rows that are current, only ones still marked open, only ones whose
  // deadline is both present and genuinely in the past. A NULL deadline is never swept — unknown
  // is not expired. `awarded` and `cancelled` are left alone: they are more specific than
  // `closed` and this sweep knows nothing that would justify overwriting them.
  stats.expired = 0;
  try {
    const swept = await q(
      `UPDATE federal_opportunities
          SET status = 'closed'
        WHERE is_current
          AND status = 'open'
          AND response_deadline IS NOT NULL
          AND response_deadline < NOW()
        RETURNING solicitation_number`);
    stats.expired = swept.rowCount;
    if (swept.rowCount) {
      log(`  expired: closed ${swept.rowCount} past-deadline solicitation(s)`);
    }
  } catch (e) {
    // A failed sweep must not fail a harvest that otherwise succeeded — the imported rows are
    // still correct and still worth keeping. Reported, never swallowed silently.
    stats.expiredError = e.message;
    log(`  expired: sweep FAILED — ${e.message}`);
  }

  // The watermark is the run date, matching what the grants harvest records. It is not the newest
  // notice date: this source is polled whole rather than walked by date, so "we read everything the
  // index offered at this time" is the only claim the run can honestly make.
  await closeSyncRecord(rec, {
    ok: true, log, deps, q, watermark: new Date().toISOString().slice(0, 10),
    route: ACTUAL_ROUTE, freshest, stats,
  });

  return {
    ok: true,
    stats,
    batchId: r.batchId,
    outcome: r.outcome,
    unmatchedHeaders: r.unmatchedHeaders || [],
    syncRecorded: !!(rec && rec.syncId),
    // Provenance and freshness travel on the result too, so a caller that does not read the
    // database still knows which interface answered and whether the feed is producing.
    route: ACTUAL_ROUTE,
    preferred_route: routeChoice,
    freshness,
    syncUnrecordedReason: (rec && rec.unrecorded) || null,
  };
}

module.exports = { runHarvestAndImport, SOURCE_KEY, OBJECTIVE_ID };
