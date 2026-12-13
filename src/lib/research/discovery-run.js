'use strict';

// ── THE COMMERCIAL WORKER: PUBLIC-SOURCE DISCOVERY, METERED ─────────────────
//
// Owner directive 2026-12-13: "Implement public-source autonomous prospect discovery and
// continuous pipeline replenishment within existing expenditure limits" and "Activate the
// persistent commercial worker independently of Claude Code sessions."
//
// discovery.js decides what qualifies. This file does the I/O, and every line of it that matters
// is about not becoming the thing this repository already has one of.
//
// ── THE HARVEST THIS IS DELIBERATELY NOT ────────────────────────────────────
//
// src/lib/schema-ready.js records what happened the last time a harvest ran unattended here:
// staging performed five SAM.gov harvests at an exact three-hourly cadence and wrote ZERO rows to
// source_sync_runs. Not a missing table, column, constraint or trigger — a missing OBJECTIVE ROW.
// beginObjectiveRun threw on every firing, the job caught it, logged "sync record: NOT OPENED",
// and harvested anyway. sync-run.js states the cost: "the agent_run is what carries the kill
// switch, the cost ledger and the audit trail, so a sync outside a run would be a sync nobody can
// stop." That is what had been running, on a schedule.
//
// So the refusals below are NOT caught. If the run cannot be opened, or the sync cannot be
// recorded, or the connector is not activated, or there is no finite ceiling, this function
// returns without reading a single page. A discovery pass that cannot be accounted for does not
// happen. That is the entire difference between this and the harvest it is modelled on.
//
// ── WHAT IT COSTS ───────────────────────────────────────────────────────────
//
// HTTP requests to public institutional pages and nothing else. No model call, no paid API, no
// credential. "Within existing expenditure limits" is therefore satisfied by construction rather
// than by a budget check — but every request is still reserved against source_call_budget BEFORE
// it is made, because an unmetered reader is the thing that becomes unmetered at scale, and
// because reserveCalls is what makes two concurrent firings contend for one row instead of both
// reading the same total and both believing they fit.

const DISC = require('./discovery');
const CAND = require('./discovery-candidates');

/** The connector row this reads under. Seeded in src/lib/connectors/schema.js. */
const SOURCE_KEY = 'institutional_cores';

/** The objective every firing opens its run against. Seeded by scripts/seed-commercial-objective.js. */
const OBJECTIVE_ID = 'obj-abiozen-commercial-pipeline';

const AGENT = 'abiozen-commercial-discovery';

// Already one of the three scopes the owner authorized, so a `demand-pipeline` stop halts this
// worker too — which is the point of reusing it rather than inventing a fourth.
const WORKFLOW = 'demand-pipeline';

// ── THE AGENT NAME HAS TO BE DECLARED TO BE STOPPABLE ───────────────────────
//
// autonomy.validate() refuses a stop whose scope_key is outside the registered vocabulary, on the
// grounds that it "matches nothing, so this stop would protect nothing". An unregistered agent name
// is therefore not a smaller stop — it is a stop the owner cannot create at all. The workflow above
// would still catch this worker, but only together with everything else on demand-pipeline.
//
// registerScopes runs as a side effect of requiring this module, which is why the cron requires it
// by path at firing time and the checker requires it before asserting a stop can be stored.
require('../autonomy').registerScopes({
  workflows: [WORKFLOW],
  agents: [AGENT],
});

// ── THE DIRECTORY SEEDS ─────────────────────────────────────────────────────
//
// Institutional core-facility INDEX pages. One hop from here reaches the pages that state a
// standards policy; two hops reaches the whole site, and a general crawler is a different thing to
// operate and a different thing to be permitted to operate.
//
// These are indexes, not the fourteen pages already in the hand-built set: re-reading those would
// rediscover what is already known. An index is where pages NOT yet known are listed.
const DIRECTORY_SEEDS = Object.freeze([
  'https://www.med.unc.edu/corefacilities/find-a-core-facility/',
  'https://medresearch.umich.edu/office-research/about-office-research/biomedical-research-core-facilities',
  'https://www.mayo.edu/research/core-resources',
  'https://einsteinmed.edu/research/shared-facilities/cores/',
  'https://icahn.mssm.edu/research/resources/deans-cores',
]);

const UA = 'AbiozenResearchDiscovery/1.0 (+https://abiozen.com; contact naren@abiozen.com)';

/** Default fetcher. Injected in tests, so no test ever reaches the network. */
async function defaultFetchPage(url, { timeoutMs = 15000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: ctl.signal,
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    });
    if (!res.ok) return { ok: false, status: res.status, html: '', text: '' };
    const html = await res.text();
    return { ok: true, status: res.status, html, text: stripHtml(html) };
  } catch (e) {
    return { ok: false, status: 0, html: '', text: '', error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * HTML to readable text, for the detector.
 *
 * script and style go first and whole: their contents are not prose, and a minified bundle
 * mentioning "standards" would be read as a published policy. Entity decoding is deliberately
 * minimal — just the five that change whether a sentence parses.
 */
function stripHtml(html) {
  return String(html || '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // A block boundary is a sentence boundary for polarity scoping: without this, a <li> saying
    // "we provide solvents" and the next <li> saying "users must supply standards" would be read
    // as one sentence and cancel each other.
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|td|br)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&(?:quot|#34);/gi, '"')
    .replace(/&(?:apos|#39);/gi, "'")
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function titleOf(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ''));
  return m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 200) : null;
}

const newId = () => `dc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Record one finding. Idempotent on (company_id, url): a second pass over a page that still states
 * the requirement bumps times_seen rather than filing it twice.
 *
 * A review decision is never overwritten by a re-read. `status` is untouched on conflict — a page
 * a person rejected stays rejected however many times the detector finds it again, which is the
 * difference between a queue and a treadmill.
 */
async function recordCandidate(ctx, query, { url, host, title, basis, evidence, syncId }) {
  const res = await query(
    `INSERT INTO ${CAND.TABLE}
       (id, company_id, url, host, title, basis, evidence, found_by, sync_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (company_id, url) DO UPDATE
        SET last_seen_at = NOW(),
            times_seen   = ${CAND.TABLE}.times_seen + 1,
            evidence     = EXCLUDED.evidence,
            basis        = EXCLUDED.basis,
            title        = COALESCE(EXCLUDED.title, ${CAND.TABLE}.title)
     RETURNING id, (xmax = 0) AS inserted`,
    [newId(), ctx.companyId, url, host, title, basis, evidence, AGENT, syncId || null]);
  const r = res.rows[0];
  return { id: r.id, inserted: r.inserted === true };
}

/**
 * One discovery pass.
 *
 * @param {Function} query
 * @param {{fetchPage?:Function, log?:Function, seeds?:string[], deps?:object}} [opts]
 * @returns {Promise<{ok:boolean, ran:boolean, because:string, stats:object, error?:string}>}
 *   `ran:false` with a `because` is a normal outcome, not a failure: most firings will find the
 *   pipeline deep enough and should say so rather than reading anything.
 */
async function runDiscovery(query, opts = {}) {
  const log = opts.log || (() => {});
  const fetchPage = opts.fetchPage || defaultFetchPage;
  const seeds = opts.seeds || DIRECTORY_SEEDS;
  const deps = { query, ...(opts.deps || {}) };

  const RUNS = require('../office/run');
  const SCOPE = require('../office/scope');
  const S = require('../connectors/sync-run');

  const stats = { pagesRead: 0, callsCharged: 0, requirementFound: 0, useFound: 0,
    candidatesNew: 0, candidatesUpdated: 0, fetchFailures: 0 };

  // ── 1. THE RUN. NOT CAUGHT. ──────────────────────────────────────────────
  //
  // If this throws — and the one thing most likely to make it throw is the objective row being
  // absent, which is exactly what happened to the federal harvests — the pass does not happen and
  // the scheduler is told. It does not log a line and read pages anyway.
  // ── ONE INTENT PER UTC DAY, AND THAT IS NOT A DETAIL ─────────────────────
  //
  // With no intentKey, beginObjectiveRun derives one from runs.objectiveIntentKey, whose slot is a
  // UTC DATE: `office:demand-pipeline:<objective>:2026-12-13`. uq_agent_runs_one_active then
  // declines a second run of the same workflow against the same objective on the same day, which
  // the framework documents as wanted — "two concurrent reviews of one objective are not two
  // intents".
  //
  // The consequence for the schedule is the part worth stating: this was first wired as a
  // twice-daily cron, and the second firing would have declined EVERY DAY while logging a line
  // that reads like a normal outcome. The cron is once daily now. `intentKey` is overridable for a
  // deliberate manual re-run and for the checker, which exercises several passes in one process.
  const begun = await RUNS.beginObjectiveRun({
    objectiveId: OBJECTIVE_ID,
    trigger: 'schedule',
    triggerDetail: 'commercial pipeline replenishment',
    workflow: WORKFLOW,
    agent: AGENT,
    ...(opts.intentKey ? { intentKey: opts.intentKey } : {}),
  }, deps);

  if (begun.duplicate) {
    log('  declined: another firing already owns this intent');
    return { ok: true, ran: false, because: 'another firing already owns this intent', stats };
  }

  const ctx = begun.context;
  if (!ctx || !ctx.companyId) {
    throw new Error('beginObjectiveRun returned no company context, so nothing can be scoped');
  }

  // ── 2. IS THERE ANYTHING TO DO? ──────────────────────────────────────────
  const depth = await SCOPE.pipelineDepth(ctx, deps);
  log(`  pipeline: ${depth.live} owned, ${depth.drafted} drafted, ${depth.undrafted} undrafted`);

  // The budget is read BEFORE the plan so the plan can be bounded by it. An unknown budget is not
  // treated as unlimited: dayBudget throws on an unknown source_key and that refusal stands.
  const budget = await S.dayBudget(ctx, SOURCE_KEY, deps);

  // A finite ceiling is REQUIRED for this source, unlike the public APIs. Theirs is unpublished and
  // therefore honestly NULL; ours is a number we chose, so a NULL here means nobody chose one — and
  // an unbounded page reader is the shape of the problem, not an unknown.
  if (budget.ceiling == null) {
    const because = `${SOURCE_KEY} has no daily_call_ceiling, and a page reader without a finite `
      + 'ceiling is unbounded by construction';
    log(`  refused: ${because}`);
    return { ok: false, ran: false, because, stats, error: 'no_ceiling' };
  }

  const plan = DISC.planDiscovery({
    depth: depth.undrafted,
    remainingCalls: budget.remaining,
    maxPages: opts.maxPages,
  });
  log(`  plan: ${plan.because}`);
  if (!plan.shouldRun) {
    return { ok: true, ran: false, because: plan.because, stats, depth };
  }

  // ── TAKE THE DAY'S ROOM, DO NOT ASK ABOUT IT ─────────────────────────────
  //
  // dayBudget's own header says what it is and is not: "PREVENTIVE ACROSS RUNS and NOT protective
  // WITHIN one", and the number it returns is stale the instant it is returned. Two firings can
  // both read room and both proceed. chargeCalls below arbitrates WITHIN this run; reserveCalls
  // arbitrates the DAY, by taking the allowance in one locked statement rather than reading a
  // total and trusting it.
  //
  // The whole planned budget is reserved up front and an unused reservation is NOT refunded. That
  // under-uses the allowance on a pass that finds less than it planned for, which is the safe
  // direction: the alternative is a refund path that has to run after a crash to be correct.
  const reservation = await S.reserveCalls(ctx, SOURCE_KEY, plan.pageBudget, deps);
  if (!reservation.granted) {
    log(`  refused: ${reservation.because}`);
    return { ok: true, ran: false, because: reservation.because, stats, depth };
  }

  // ── 3. OPEN THE SYNC. ALSO NOT CAUGHT. ───────────────────────────────────
  //
  // beginSync refuses an unactivated connector and refuses manual_assisted outright. Those
  // refusals are the point: a pass that cannot be recorded is a pass that does not run.
  const { syncId } = await S.beginSync(ctx, { sourceKey: SOURCE_KEY, runId: begun.runId }, deps);

  try {
    let budgetLeft = plan.pageBudget;
    const queue = [];

    // ── 4. ONE HOP: INDEXES FIRST, THEN THE FACILITY PAGES THEY LIST ───────
    for (const seed of seeds) {
      if (budgetLeft <= 0) break;
      const charged = await S.chargeCalls(ctx, syncId, 1, deps);
      stats.callsCharged += 1;
      if (!charged.allowed) {
        log(`  ceiling reached before ${seed} — stopping, not retrying`);
        await S.endSyncUnsuccessfully(ctx, syncId,
          { status: 'ceiling_reached', error: `daily call ceiling ${charged.ceiling} reached` }, deps);
        return { ok: false, ran: true, because: 'daily call ceiling reached', stats, depth };
      }
      budgetLeft -= 1;

      const page = await fetchPage(seed);
      stats.pagesRead += 1;
      if (!page.ok) { stats.fetchFailures += 1; log(`  ${seed} → HTTP ${page.status}`); continue; }

      // An index page may itself state a policy. Check it before following it.
      queue.push({ url: seed, page });
      for (const link of DISC.candidateFacilityLinks(page.html, seed)) {
        if (!queue.some((x) => x.url === link)) queue.push({ url: link, page: null });
      }
    }

    // ── 5. READ, DETECT, RECORD ────────────────────────────────────────────
    for (const item of queue) {
      if (budgetLeft <= 0) break;
      let page = item.page;
      if (!page) {
        const charged = await S.chargeCalls(ctx, syncId, 1, deps);
        stats.callsCharged += 1;
        if (!charged.allowed) {
          log('  ceiling reached mid-queue — stopping, not retrying');
          await S.endSyncUnsuccessfully(ctx, syncId,
            { status: 'ceiling_reached', error: `daily call ceiling ${charged.ceiling} reached` }, deps);
          return { ok: false, ran: true, because: 'daily call ceiling reached', stats, depth };
        }
        budgetLeft -= 1;
        page = await fetchPage(item.url);
        stats.pagesRead += 1;
        if (!page.ok) { stats.fetchFailures += 1; continue; }
      }

      const req = DISC.qualifyingSignal(page.text);
      const use = req.matched ? { matched: false } : DISC.standardsUseSignal(page.text);
      if (!req.matched && !use.matched) continue;

      const basis = req.matched ? DISC.BASIS_FOR.requirement : DISC.BASIS_FOR.use;
      const evidence = req.matched ? req.sentence : use.sentence;
      if (req.matched) stats.requirementFound += 1; else stats.useFound += 1;

      let host = null;
      try { host = new URL(item.url).host; } catch (_) { /* a URL we fetched should parse; if not, leave it */ }

      const rec = await recordCandidate(ctx, query, {
        url: item.url, host, title: titleOf(page.html), basis, evidence, syncId,
      });
      if (rec.inserted) stats.candidatesNew += 1; else stats.candidatesUpdated += 1;
      log(`  ${basis}: ${item.url}`);
    }

    await S.recordRunStats(ctx, syncId,
      { recordsSeen: stats.pagesRead, recordsUpserted: stats.candidatesNew + stats.candidatesUpdated },
      deps);
    await S.completeSync(ctx, syncId, {}, deps);

    return {
      ok: true,
      ran: true,
      because: plan.because,
      stats,
      depth,
      // Said plainly in the result because somebody will ask: this path reads pages and files
      // candidates for review. It writes no contact, claims no prospect and sends nothing.
      sent: 0,
    };
  } catch (e) {
    // The sync must be closed even when the pass fails, or recoverStaleRuns has to clean up a row
    // that looks like it is still running.
    await S.endSyncUnsuccessfully(ctx, syncId, { status: 'failed', error: e.message }, deps)
      .catch(() => {});
    throw e;
  }
}

module.exports = {
  runDiscovery,
  recordCandidate,
  stripHtml,
  titleOf,
  SOURCE_KEY,
  OBJECTIVE_ID,
  AGENT,
  WORKFLOW,
  DIRECTORY_SEEDS,
};
