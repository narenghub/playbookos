// ── THE OFFICE SCHEDULE, IN ONE PLACE AND WITH TWO CALLERS ───────────────────
//
// Owner directive 2026-11-28: *"Implement and deploy a dedicated development scheduler entrypoint
// that reuses the actual product scheduler and office execution mechanisms. Do not duplicate the
// office orchestration logic or substitute a test driver. Prefer registering only the reviewed
// autonomous-office initiation, advancement, recovery and monitoring workflows rather than loading
// every production cron."*
//
// ── WHY THIS WAS EXTRACTED RATHER THAN COPIED ────────────────────────────────
//
// These four registrations lived inline in `server.js`. The development project cannot run
// `server.js` at all, and that is a measured fact rather than a preference: `src/lib/schema-ready.js`
// fails closed on boot, it requires 13 tables, and the isolated development database has exactly
// ONE of them (`companies`). The other twelve — `users`, `activity_logs`, `notifications`,
// `outreach`, six `opportunity_*` tables, `verified_capabilities`, `inquiry_messages` — are
// production business tables whose ABSENCE is the development environment's isolation property, and
// the directive forbids creating them merely to make the general server boot.
//
// So the development scheduler needs these four crons without the other forty-one. Copying them
// into a development entrypoint would have produced a second definition of the office schedule,
// which is what "do not duplicate the office orchestration logic" rules out — and the copy would
// have drifted from the original on the first change to either.
//
// One definition, two callers: `server.js` and `scripts/dev-office-scheduler.js`.
//
// ── WHAT MOVED, AND WHAT DID NOT ─────────────────────────────────────────────
//
// The bodies are the ones that were in `server.js`, unchanged, comments included — they record why
// each guard exists and several of them were written after the guard they describe was found
// missing. Three things are injected rather than referenced, so a caller can supply its own and a
// test can capture output: `cron`, `env`, and the two log functions.
//
// The office ORCHESTRATION is not here and never was. It lives in `./initiator`, `./cycle`,
// `./monitor` and `./recovery`; this file is the SCHEDULE, which is the distinction B3.16 drew
// after one cron tried to be both.
//
// ── THE SCANNER HAD TO LEARN ABOUT THIS FILE ─────────────────────────────────
//
// `scripts/check-cron-timezone-intent.js` reads `server.js` AS TEXT and checks each
// `cron.schedule(` against the wall-clock claim in the comment above it. Moving four registrations
// out of that file would have left the scanner passing with nothing to say about them — a check
// that measures the wrong text and reports success, which is the defect class this repo keeps
// paying for. That scanner now reads this file too.

'use strict';

/**
 * Registers the four reviewed autonomous-office crons: scheduled initiation, continuous
 * advancement, deduplicated monitoring and the stale-run reaper.
 *
 * Returns which ones were registered and which were left off by their flag, so a caller can
 * ASSERT the posture it asked for rather than trusting a log line.
 *
 * @param {object} deps
 * @param {object} [deps.cron]        node-cron, or a stand-in with the same `schedule` signature
 * @param {Function} [deps.withAlerts] the kill-switch + alert wrapper every cron in this app uses
 * @param {object} [deps.env]         defaults to process.env
 * @param {Function} [deps.log]       defaults to console.log
 * @param {Function} [deps.warn]      defaults to console.warn
 */
function registerOfficeSchedule({
  cron = require('node-cron'),
  withAlerts = require('../cron-alerts').withAlerts,
  env = process.env,
  log = console.log,
  warn = console.warn,
} = {}) {
  const registered = [];
  const skipped = [];
  const note = (name, on) => (on ? registered : skipped).push(name);

  // ── §6: THE SCHEDULED OBJECTIVE INITIATOR ───────────────────────────────────
  //
  // The piece that makes the autonomous office RUN. B3.10 proved the fifteen-step cycle executes;
  // the checker that drove it was the scheduler. This is the schedule.
  //
  // ── INERT BY DEFAULT, AND NOT BECAUSE NOTHING IS ELIGIBLE ──────────────────
  //
  // `OFFICE_INITIATOR_ENABLED` must be exactly 'true' or this registers no cron at all. It is
  // tempting to skip the flag: no production objective is currently active, supervised AND funded —
  // obj-abiozen-first-governed-rfq has no budget — so the initiator would start nothing anyway.
  //
  // CLAUDE.md names that reasoning for what it is: *"'It will be refused anyway' is a prediction,
  // not a safeguard."* The one run where the prediction is wrong is the run nobody is expecting, and
  // here being wrong means autonomous work starting unattended in production. So the default is off,
  // turning it on is a deliberate act, and B6.8's rule — activate only specifically approved
  // workflows — is satisfied by configuration rather than by the state of a table.
  //
  // Pinned to America/Chicago (B7.23): eight crons fired five to six hours early and drifted with
  // DST because their schedules were UTC while their names and intent were local.
  // ── TWO SCHEDULES, BECAUSE THEY ARE TWO DIFFERENT JOBS (B3.16) ─────────────
  //
  // The first version of this registered ONE weekday 06:00 cron that initiated due objectives and
  // then advanced every live run by ONE PHASE. Both halves were right on their own and the
  // combination was wrong: `advanceCycle` does one phase per invocation by design, so a cycle needing
  // six phases would have taken SIX WEEKDAYS to finish. What `check-unattended-cycle-db.js` verified
  // was the ENGINE — and it verified it by invoking successive ticks itself, which is exactly the
  // driver the requirement says must not be needed. The owner caught this; I had reported the engine
  // as though it were the schedule.
  //
  //   INITIATION follows the BUSINESS schedule. Starting an autonomous run is a business act: one
  //   per objective per business day, weekday mornings, in Chicago.
  //
  //   ADVANCEMENT is CONTINUOUS. A run that already exists is already authorized, and the work it is
  //   waiting on — a worker finishing a task, a result arriving — does not keep office hours. So
  //   advancement ticks every `OFFICE_CYCLE_TICK_SECONDS`, every day, overnight and at weekends.
  //   Whether a particular objective MAY proceed is still decided per phase by the gates inside the
  //   cycle (STOP, budget, tier, membership), not by the clock.
  //
  // Both are behind the same OFFICE_INITIATOR_ENABLED flag and both are registered in CRON_SCOPES, so
  // either can be stopped by name independently.
  const OFFICE_TICK_SECONDS = (() => {
    // Configurable, and CLAMPED, because this is the one cron that fires more often than any other:
    // the floor keeps a typo from turning it into a busy loop against Postgres, and the ceiling keeps
    // it from silently becoming a schedule nobody would call continuous. The owner's recommendation
    // was 30–60s; the default sits in that range.
    const raw = Number.parseInt(env.OFFICE_CYCLE_TICK_SECONDS || '45', 10);
    if (!Number.isFinite(raw)) return 45;
    return Math.min(300, Math.max(15, raw));
  })();

  // ── WHY THE STEP OPERATOR IS ASSEMBLED AND NOT WRITTEN ─────────────────────
  //
  // A cron step is spelled star-then-slash, and writing those two characters next to each other in this
  // file broke THREE unrelated tests. `src/lib/sitenex/intake-mount.test.js` reads server.js, strips
  // comments with a regex, and asserts the ORDER of the router mounts — a property no runtime
  // assertion can see. Line 199's prose contains `/intake/*`, so that naive stripper treats the `/*`
  // inside it as the start of a block comment and runs to the next block-comment CLOSE it finds.
  // Mine was the next one, 250 lines later, so stripping blanked everything between — including the
  // intake mount, and
  // the test reported *"server.js no longer contains the intake mount"*. The mount had not moved.
  // Assembling the operator keeps the sequence out of the source; the alternative was loosening a
  // test that protects a complete authentication bypass, which is not a trade worth making for two
  // characters of convenience.
  const STEP = `${'*'}${'/'}`;
  const OFFICE_TICK_EXPR = OFFICE_TICK_SECONDS < 60
    ? `${STEP}${OFFICE_TICK_SECONDS} * * * * *`          // six fields: seconds
    : `${STEP}${Math.round(OFFICE_TICK_SECONDS / 60)} * * * *`;

  // How many runs one tick will advance. A bound, not a guess: it is what makes the database load of
  // this cron a function of the schedule rather than of how many objectives happen to be live.
  const OFFICE_TICK_MAX_RUNS = Math.max(1, Number.parseInt(
    env.OFFICE_CYCLE_MAX_RUNS_PER_TICK || '10', 10) || 10);

  if (String(env.OFFICE_INITIATOR_ENABLED) === 'true') {
    cron.schedule('0 6 * * 1-5', withAlerts('office-scheduled-initiation', async () => {
      const { initiateDueObjectives } = require('./initiator');
      const r = await initiateDueObjectives({});
      log(`[CRON] office initiation — business day ${r.businessDay}: `
        + `${r.initiated.length} started, ${r.duplicates.length} duplicate, `
        + `${r.refused.length} refused, ${r.skipped.length} not eligible `
        + `(of ${r.considered} considered)`);
      // Refusals are printed individually. A refusal is a STOP or an unreadable kill state — an
      // operational fact somebody needs to see — whereas a skip is an objective that is simply not
      // ready, and there will routinely be many.
      for (const x of r.refused) {
        warn(`[CRON] office initiation REFUSED ${x.objectiveId}: ${x.reason} — ${x.detail}`);
      }
      // NOTE: this cron no longer advances anything. A newly initiated run is picked up by the
      // advancement tick below, within OFFICE_CYCLE_TICK_SECONDS.
    }), { timezone: 'America/Chicago' });

    // ── THE CONTINUOUS ADVANCEMENT TICK ──────────────────────────────────────
    //
    // No timezone: it has no local-time intent, which is the condition
    // `scripts/check-cron-timezone-intent.js` enforces.
    let officeTickBusy = false;
    cron.schedule(OFFICE_TICK_EXPR, withAlerts('office-cycle-advance', async () => {
      // OVERLAP GUARD, in-process. node-cron will fire again while the previous invocation is still
      // awaiting, and at a 15-second floor that is a real possibility. Two concurrent ticks are
      // already SAFE — the phase is derived from rows and every effect is arbitrated by a unique
      // index, which `check-unattended-cycle-db.js` measures — but safe is not the same as free:
      // without this they would pile up against the database. A skipped tick is logged, because a
      // tick that silently never runs is the failure this guard could otherwise hide.
      // ── THE HEARTBEAT COMES FIRST, AND A SKIPPED TICK STILL BEATS ────────────
      //
      // B4.5's monitor cannot notice SILENCE without a durable record of noise, and the record has to
      // mean "this cron fired", not "this cron did work". A tick skipped because the previous one is
      // still running is a LIVE scheduler; a tick held by a STOP is a live scheduler; a tick with no
      // runs to advance is a live scheduler. Writing the heartbeat only on the path that advances
      // something would make a quiet, healthy office indistinguishable from a dead one — which is the
      // exact failure the monitor exists to catch, reproduced inside its own evidence.
      //
      // Best-effort by design: a heartbeat that cannot be written must not stop the tick from
      // advancing real work. The monitor reports an unreadable heartbeat as a finding of its own.
      const beat = (detail) => require('./scope')
        .touchSchedulerHeartbeat('office-cycle-advance', { detail })
        .catch((e) => warn(`[CRON] office-cycle-advance heartbeat not written: ${e.message}`));

      if (officeTickBusy) {
        await beat('skipped: previous tick still running');
        warn('[CRON] office-cycle-advance SKIPPED — previous tick still running');
        return;
      }
      await beat('firing');
      officeTickBusy = true;
      const startedAt = Date.now();
      try {
        const autonomy = require('../autonomy');
        const CYCLE = require('./cycle');
        const INIT = require('./initiator');

        // Haltable by name, as a CONSEQUENTIAL caller: advancing a cycle is what leads to delegation,
        // execution and every downstream effect. An unreadable kill state fails closed — the tick
        // does nothing and says so, rather than proceeding on the assumption that silence means go.
        //
        // SECOND LINE, NOT THE FIRST. `withAlerts` already checks the kill switch for every cron
        // before the body runs, using this cron's STATIC scopes from CRON_SCOPES — company and
        // agent — and logs `[STOPPED_BY_POLICY]`. So a global, company, agent or workflow stop never
        // reaches this code at all. What this adds is the CAPABILITY scope `office.advance`, which
        // the static map does not name, and a reading of the switch at the moment of acting rather
        // than at the moment of firing. Saying so here because a guard that looks load-bearing and
        // is not is worse than no guard: the next person would test this one and believe they had
        // covered the stop.
        let stopped = null;
        try {
          stopped = await autonomy.checkStopped(
            { capability: 'office.advance', company: null,
              workflow: 'office-cycle-advance', agent: 'office-initiator' },
            { consequential: true });
        } catch (e) {
          warn(`[CRON] office-cycle-advance HELD — kill state unreadable (${e.message})`);
          return;
        }
        if (stopped) {
          log(`[CRON] office-cycle-advance STOPPED by ${stopped.scope_type}`
            + `${stopped.scope_key ? `:${stopped.scope_key}` : ''} — ${stopped.reason}`);
          return;
        }

        const live = (await require('../db').query(
          `SELECT run_id, objective_id FROM agent_runs
            WHERE workflow = $1 AND state IN ('CREATED','RUNNING')
            ORDER BY created_at
            LIMIT $2`, [INIT.WORKFLOW, OFFICE_TICK_MAX_RUNS])).rows;
        if (!live.length) return;          // the quiet case, and it must stay quiet: this runs often

        let advanced = 0;
        for (const run of live) {
          try {
            const a = await CYCLE.advanceCycle({ runId: run.run_id }, {});
            advanced++;
            log(`[CRON] cycle ${run.run_id} ${a.phase} → ${a.next}`
              + `${a.ok ? '' : ` (not ok: ${JSON.stringify(a.refusal || a.reason || a.outcomeError)})`}`);

            // ── THE SIMULATED EMPLOYEE, CALLED FROM HERE AND NOT FROM THE CYCLE ──
            //
            // A synthetic company has no people in it, so without something answering, the
            // lifecycle stops at AWAIT_EMPLOYEE for ever and the stages the owner asked to see —
            // acknowledgment, completion, evidence-based evaluation — are never reached.
            //
            // It is called by the SCHEDULER rather than by the cycle, and that placement is the
            // whole point. If `cycle.js` completed its own employee tasks, the phase that weighs
            // the completion evidence would be weighing evidence it had just written, and the
            // lifecycle claim would be unfalsifiable. Here the simulator is what it says it is: an
            // outside actor taking its turn on the same tick as everything else.
            //
            // It refuses unless the company is marked synthetic IN THE DATABASE, so this call is
            // inert in a real company whatever the environment says. See synthetic-employee.js.
            if (a.phase === CYCLE.PHASE.AWAIT_EMPLOYEE || a.next === CYCLE.PHASE.AWAIT_EMPLOYEE) {
              try {
                const SIM = require('./synthetic-employee');
                const CTX = require('./context');
                const sctx = await CTX.resolveObjectiveContext({ objectiveId: run.objective_id });
                const s = await SIM.respond(sctx, { taskId: CYCLE.employeeTaskId(run.run_id) }, {});
                if (s.ok) {
                  log(`[CRON] cycle ${run.run_id} simulated employee ${s.stage}`);
                } else {
                  // Reported, never swallowed: a refusal here is why a demonstration would stall,
                  // and a silent one looks exactly like a patient wait.
                  log(`[CRON] cycle ${run.run_id} simulated employee declined: `
                    + `${s.refused} — ${s.detail}`);
                }
              } catch (e) {
                warn(`[CRON] cycle ${run.run_id} simulated employee errored: ${e.message}`);
              }
            }
          } catch (e) {
            // One objective's failure must not stop the sweep; they are independent.
            warn(`[CRON] cycle ${run.run_id} failed to advance: ${e.message}`);
          }
        }
        // MEASURED, not assumed: the owner's condition on the tick interval was "subject to measured
        // database load", and this line is the measurement an operator reads to set it.
        log(`[CRON] office-cycle-advance — ${advanced}/${live.length} run(s) advanced in `
          + `${Date.now() - startedAt}ms (tick ${OFFICE_TICK_SECONDS}s, cap ${OFFICE_TICK_MAX_RUNS})`);
      } finally {
        officeTickBusy = false;
      }
    }));

    log(`[CRON] office-scheduled-initiation registered (weekdays 06:00 America/Chicago) · `
      + `office-cycle-advance registered (${OFFICE_TICK_EXPR})`);
  } else {
    log('[CRON] office-scheduled-initiation and office-cycle-advance NOT registered '
      + '(set OFFICE_INITIATOR_ENABLED=true to enable)');
  }

  // ── B4.5: DEDUPLICATED OPERATIONAL MONITORING, AND IT SENDS NOTHING ──────────
  //
  // Owner's Priority 3 of 2026-11-25: *"implement deduplicated monitoring with NO external
  // notifications until separately authorized"*. `office/monitor.js` requires no transport at all, so
  // there is nothing here to notify with — what the sweep does is WRITE what it found to
  // `office_monitor_alerts`, deduplicated by a derived primary key, where the Command Center and an
  // operator read it.
  //
  // It has its OWN enable flag rather than riding on `OFFICE_INITIATOR_ENABLED`, because the two are
  // different decisions: an operator may well want to watch an office that is switched off. It is off
  // by default, like everything else in this release posture.
  //
  // Every five minutes, which is the bound B4.5 states for noticing silence. Haltable by name: it is
  // in CRON_SCOPES, so `withAlerts` refuses it on a stop before the body runs.
  if (env.OFFICE_MONITOR_ENABLED === 'true') {
    cron.schedule('*/5 * * * *', withAlerts('office-monitor', async () => {
      const MON = require('./monitor');
      const CTXMOD = require('./context');
      const { query } = require('../db');
      const deps = { query };

      // One sweep per company that has an active objective, and the company comes from the OBJECTIVE
      // — never from a list this file keeps. A monitor that chose its own companies would be the
      // second answer to "which company is this for" that the kernel exists to prevent.
      // THROUGH THE ACCESSOR, NOT INLINE. `objectives` is a kernel table and this file lives in
      // src/lib/office/, where check-office-scope-discipline.js enforces that kernel SQL appears
      // only in scope.js. The query read exactly like this in server.js, which the discipline does
      // not reach, and it failed the moment the code moved here — the check working, not a
      // nuisance. The fix is the accessor; exempting a second module is how a discipline ends.
      const objectives = await require('./scope').bootstrapCompaniesWithActiveObjectives(deps);
      if (!objectives.length) { log('[CRON] office-monitor — no active objectives'); return; }

      for (const o of objectives) {
        try {
          const ctx = await CTXMOD.resolveObjectiveContext({ objectiveId: o.id }, deps);
          const r = await MON.sweep(ctx, {}, deps);
          log(`[CRON] office-monitor ${o.company_id} — `
            + `${r.counts.critical} critical, ${r.counts.warning} warning, ${r.counts.info} info; `
            + `${r.filed.length} filed, ${r.resolved.length} resolved`
            + `${r.errors.length ? ` (${r.errors.length} NOT filed)` : ''}`);
        } catch (e) {
          warn(`[CRON] office-monitor ${o.company_id} failed: ${e.message}`);
        }
      }
    }));
    log('[CRON] office-monitor registered (every 5 minutes, writes alerts, sends nothing)');
  } else {
    log('[CRON] office-monitor NOT registered (set OFFICE_MONITOR_ENABLED=true to enable)');
  }

  // ── K4 ACTIVATION: THE STALE-RUN REAPER ──────────────────────────────────────
  //
  // Authorized after the production measurement showed non-terminal=0, eligible=0, known_unknown=0 —
  // so activation modifies no existing run. It recovers FUTURE kernel runs only.
  //
  // WHY THIS SHAPE, AND NOT A NEW SCHEDULER:
  //   • node-cron + withAlerts is the existing mechanism all 37 crons use, so the reaper inherits the
  //     kill-switch chokepoint (fail-closed on an unreadable kill state) and the alert-on-throw path.
  //     `workflow=quarter-hourly-office-recovery` is registered in CRON_SCOPES, so an operator can
  //     stop the reaper by name and K8 accepts that key.
  //   • instrumentedRun gives it DURABLE EXECUTION EVIDENCE for free: a run row, RUN_CREATED, a
  //     terminal state. A recovery mechanism with no record of its own firings would be the one
  //     autonomous actor nobody could audit.
  //   • OVERLAP IS PREVENTED TWICE. instrumentedRun derives a per-slot intent key, and
  //     uq_agent_runs_one_active declines a second concurrent reaper outright; and even if two did
  //     run, recoverRun's arbitrated UPDATE means exactly one can own any given recovery. Belt and
  //     braces, because duplicate escalation is the failure that would make the exception queue
  //     untrustworthy.
  //   • ACTING MODE IS EXPLICIT. reap() defaults to dryRun:true as a library and is called here with
  //     dryRun:false deliberately. The default is not relied upon in either direction.
  //   • excludeRunId is its OWN run id, so the reaper cannot appear in its own candidate list and
  //     abandon itself mid-sweep.
  //
  // CADENCE, AND WHY IT DOES NOT DEFINE STALENESS. Every 15 minutes, offset to :07 so it does not
  // land with the hour-boundary crowd. The shortest declared ceiling is 15 minutes
  // (objective-review), so a stale run is noticed within about one ceiling of exceeding it. The
  // cadence only bounds DETECTION LATENCY — eligibility is decided solely by the run's own declared
  // ceiling, so running more or less often can never make a fresh run stale.
  cron.schedule('7,22,37,52 * * * *', withAlerts('quarter-hourly-office-recovery', async (firedAt) => {
    const { instrumentedRun } = require('../run-ledger');
    const recovery = require('./recovery');

    const out = await instrumentedRun(
      {
        workflow: 'quarter-hourly-office-recovery',
        product: 'internal',          // platform-level: recovery belongs to no one business
        trigger: 'cron',
        triggerDetail: '7,22,37,52 * * * * (UTC)',
        firedAt,
      },
      async ({ runId }) => {
        // dryRun:false is stated, never defaulted. excludeRunId keeps the sweep off its own run.
        const r = await recovery.reap({ dryRun: false, limit: 200, excludeRunId: runId });
        if (r.recovered) {
          log(`[CRON] office recovery: ${r.recovered} run(s) recovered, ${r.skipped} skipped `
            + `of ${r.inspected} inspected`);
          for (const x of r.results.filter((y) => y.recovered)) {
            log(`[CRON] office recovery: ${x.run_id} -> ABANDONED (${x.classification}`
              + `${x.exception_id ? `, exception ${x.exception_id}` : ''})`);
          }
        }
        return r;
      },
    );

    if (out.ran === false && out.reason !== 'duplicate_intent' && out.reason !== 'stopped_by_policy') {
      // A recovery mechanism that silently stops recovering is worse than not having one, because
      // the deadlock it exists to clear returns unannounced.
      const { sendCronAlert } = require('../cron-alerts');
      await sendCronAlert('quarter-hourly-office-recovery (did not run)',
        new Error(`reaper did not execute: ${out.reason}${out.error ? ` — ${out.error}` : ''}`));
    }
  }));
  note('office-scheduled-initiation', String(env.OFFICE_INITIATOR_ENABLED) === 'true');
  note('office-cycle-advance', String(env.OFFICE_INITIATOR_ENABLED) === 'true');
  note('office-monitor', String(env.OFFICE_MONITOR_ENABLED) === 'true');
  // The reaper has no flag: it is registered unconditionally, exactly as it was in server.js. K4's
  // activation note explains why — a recovery mechanism that is off by default is one nobody
  // notices is off until a run is already stuck.
  note('quarter-hourly-office-recovery', true);

  return { registered, skipped };
}

module.exports = { registerOfficeSchedule, OFFICE_CRONS: Object.freeze([
  'office-scheduled-initiation', 'office-cycle-advance', 'office-monitor',
  'quarter-hourly-office-recovery',
]) };
