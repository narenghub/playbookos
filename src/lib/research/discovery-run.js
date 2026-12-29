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

// ── ITS OWN WORKFLOW, BECAUSE THE OWNER MUST BE ABLE TO STOP ONE WITHOUT THE OTHER ──
//
// This was `demand-pipeline`, and the comment here claimed that reusing it meant a demand-pipeline
// stop would halt this worker too. BOTH HALVES WERE WRONG.
//
// Wrong on the mechanism: withAlerts checks `scopesForCron(name)`, which sets workflow to the CRON
// NAME — `commercial-discovery-daily` — and never consults the workflow a runner declares on its
// run record. So a demand-pipeline stop never reached this worker, and the "reuse makes it
// stoppable" claim was unverified.
//
// Wrong on the intent: the owner's directive of 2026-12-13 requires external communication STOPPED
// and internal discovery PERMITTED at the same time. demand-pipeline is one of the three authorized
// external-communication stops (outreach-release.js declares that same workflow at the transport
// boundary), so sharing the key would have meant the stop that holds outreach also described
// discovery. Even where it did not halt it, the run record would have said the two were one thing.
//
// Separated: external communication keeps `demand-pipeline`, discovery gets its own key, and each
// is independently stoppable. Proven by execution in check-discovery-run-db.js, not by reading this.
const WORKFLOW = 'commercial-discovery';

// ── THE AGENT NAME HAS TO BE DECLARED TO BE STOPPABLE ───────────────────────
//
// autonomy.validate() refuses a stop whose scope_key is outside the registered vocabulary, on the
// grounds that it "matches nothing, so this stop would protect nothing". An unregistered agent name
// is therefore not a smaller stop — it is a stop the owner cannot create at all. The workflow above
// would still catch this worker, but only together with everything else on demand-pipeline.
//
// registerScopes runs as a side effect of requiring this module, which is why the cron requires it
// by path at firing time and the checker requires it before asserting a stop can be stored.
// Every workflow key that names this job anywhere. CRON_KEY is what
// autonomy.scopesForCron reports for the scheduled entry; WORKFLOW is what this
// module has always registered. Both are published so a hold placed on either
// name is visible as a registered scope and is honoured by the check below.
const CRON_KEY = 'commercial-discovery-daily';
const WORKFLOW_KEYS = Object.freeze([WORKFLOW, CRON_KEY]);

require('../autonomy').registerScopes({
  workflows: WORKFLOW_KEYS.slice(),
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
  const deps = { query, ...(opts.deps || {}) };
  // `seeds` stays injectable for the checker, which must drive fixture pages rather than the real
  // registry. When it is not injected the registry decides — see the resolution after the context
  // is known, because the registry is per-tenant and there is no tenant until the run opens.
  const injectedSeeds = opts.seeds || null;

  const RUNS = require('../office/run');
  const SCOPE = require('../office/scope');
  const S = require('../connectors/sync-run');

  const stats = { pagesRead: 0, callsCharged: 0, requirementFound: 0, useFound: 0,
    candidatesNew: 0, candidatesUpdated: 0, fetchFailures: 0 };

  // ── THE KILL SWITCH, HERE AND NOT ONLY IN THE CRON WRAPPER ───────────────
  //
  // withAlerts checks stops for every scheduled firing, and that was the only gate this worker had.
  // It is not enough, for a reason the Run Now action makes immediate: an authenticated manual run
  // does not pass through the scheduler, so a stop the owner had pulled would have been bypassed by
  // the very button that exists to prove the worker runs.
  //
  // consequential: TRUE, deliberately, and the alternative was measured. matchStop's first line is
  // `if (!consequential && t !== 'capability') continue` — under a read-only check ONLY a capability
  // stop matches, so a stop naming workflow=commercial-discovery would be silently ignored and the
  // owner could not stop discovery by name at all. A gate that cannot be aimed is not a gate.
  //
  // The cost is that a GLOBAL stop halts discovery too. That is the behaviour every other cron
  // already has, and cron-alerts.js records the complaint it caused — a global stop halting
  // read-only harvesting "along with everything else". The answer there is the environment control,
  // CRON_MODE=discovery_only, which this job is registered for; it is not to make this check
  // unaimable.
  const AUTONOMY = deps.autonomy || require('../autonomy');
  {
    // ── TWO NAMES FOR ONE JOB, AND ONLY ONE OF THEM WAS CHECKED HERE ─────────
    //
    // autonomy.scopesForCron('commercial-discovery-daily') reports
    // workflow 'commercial-discovery-daily'. This module registers and checks
    // workflow 'commercial-discovery'. Same job, two keys, and each layer saw
    // only its own: a hold placed on the cron key was honoured by the cron
    // wrapper, a hold on the registered key only here. registerScopes publishes
    // the SHORT key, so an operator reading the registered scopes would place a
    // hold on the name this file uses and reasonably believe it was the brake.
    //
    // That is survivable only while the cron wrapper also stops the job. The
    // moment this job joins READ_ONLY_CRONS the wrapper goes consequential:false
    // and honours capability stops ONLY — so the cron-key hold silently stops
    // being a brake, and nobody would find out by reading either file alone.
    //
    // Both keys are therefore checked here. This can only ever REFUSE more, never
    // less, so it is safe to land before any decision about exempting this job.
    let blocked = null;
    for (const wf of WORKFLOW_KEYS) {
      blocked = await AUTONOMY.checkStopped(
        { workflow: wf, agent: AGENT }, { consequential: true, deps });
      if (blocked) break;
    }
    if (blocked) {
      const because = `STOPPED_BY_POLICY: ${blocked.scope_type}`
        + `${blocked.scope_key ? `:${blocked.scope_key}` : ''} — ${blocked.reason}`;
      log(`  ${because}`);
      try { AUTONOMY.recordRefusal({ stop: blocked, what: 'research/discovery-run' }); } catch (_) { /* refusal logging is best-effort */ }
      return { ok: true, ran: false, stopped: true, because, stats };
    }
  }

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

  // ── 1b. WHICH SOURCES ─────────────────────────────────────────────────────
  //
  // From the registry, not from a constant: owner directive 2026-12-13 item 4 requires the source
  // list to be expandable across universities, pharma, biotech, CROs and research institutes
  // without a release. Ordered oldest-read-first so a sweep ROTATES rather than re-reading the same
  // index every firing — with five sources and a twelve-page budget that hardly matters, and with
  // fifty it is the difference between covering the registry and covering its first page.
  const SOURCES = require('./discovery-sources');
  let sourceRows = [];
  if (!injectedSeeds) {
    sourceRows = await SOURCES.activeSources(ctx.companyId, query);
    if (!sourceRows.length) {
      // Said rather than silently read-nothing. An empty registry is a configuration state with a
      // remedy, and a worker that reports "nothing to do" for it is indistinguishable from one
      // whose pipeline is simply full.
      const because = 'the discovery source registry has no active sources for this company';
      log(`  refused: ${because}`);
      return { ok: true, ran: false, because, stats };
    }
  }
  const seeds = injectedSeeds || sourceRows.map((r) => r.url);
  const sourceIdByUrl = new Map(sourceRows.map((r) => [r.url, r.id]));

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
      const links = DISC.candidateFacilityLinks(page.html, seed);
      for (const link of links) {
        if (!queue.some((x) => x.url === link)) queue.push({ url: link, page: null });
      }
      const sid = sourceIdByUrl.get(seed);
      if (sid) await SOURCES.markRead(ctx.companyId, sid, links.length, query);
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
  WORKFLOW_KEYS, CRON_KEY,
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
