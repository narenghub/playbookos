const { sendOperatorAlert } = require('./mailer');

// ── WHICH SCHEDULED JOBS MAY RUN IN THIS ENVIRONMENT ────────────────────────
//
// Owner directive 2026-12-02 item 8: "Environment-specific scheduler controls that permit
// authorized federal discovery while preventing external communications, financial transactions
// and unauthorized model spending."
//
// WHY HERE. server.js calls cron.schedule() 43 times with no environment check anywhere near it, so
// a container that is merely ONLINE has every job armed. Wrapping 43 call sites is 43 chances to
// miss one. withAlerts is the single wrapper every one of them already passes through, and it is
// already handed the job's NAME, so the decision is made once, by name, here.
//
// WHY OPT-OUT, AND WHY THAT IS NOT LAZINESS. CRON_MODE unset means 'all', so production — where it
// is unset — behaves byte-for-byte as it did before this existed. A gate written the other way
// round, enabled only where a variable says so, silently disables production's entire scheduler the
// first time somebody forgets to set it. That failure is worse than the problem it solves, and
// invisible: a cron that never fires produces no error.
//
// A GLOBAL STOP IS NOT A SUBSTITUTE, and this exists partly because I used one as a substitute. On
// 2026-12-02 I set a global autonomy stop to contain staging. withAlerts treats every cron as
// consequential and a global stop matches every scope, so it halted READ-ONLY SAM.gov discovery
// along with everything else, and the board sat on a single harvest while I reported containment.
// The kill switch answers "may autonomy ACT"; it has no way to say "read, but reach no one". That
// distinction is a property of the environment, so it belongs in an environment control.
const CRON_MODES = Object.freeze(['all', 'discovery_only', 'off']);

// Jobs that READ a public source and write only our own tables. Listed by what they DO — no
// outbound message, no payment, no model call — not by whether halting them is inconvenient.
// Adding a name here is a claim that the job cannot reach anyone, and is reviewable as one.
const DISCOVERY_JOBS = Object.freeze([
  'sam-gov-harvest-3h',
  'grants-gov-harvest-6h',
  // The ABIOZEN AI Commercial Manager's shift. It reads the opportunity board, assesses what nobody
  // has assessed through the existing tracker, and writes office_work_claims and office_work_events
  // — our own tables. It sends nothing, pays nothing and calls no model.
  //
  // THE CLAIM ABOVE IS ENFORCED, NOT ASSERTED, WHICH IS WHY IT BELONGS HERE. The two names above it
  // are reviewed by reading them. This one is checked by
  // scripts/check-commercial-manager-isolation.js, which walks the TRANSITIVE require graph of
  // src/lib/office/commercial-manager.js — 15 files — and fails the build if a transport, a model
  // client or an HTTP client becomes reachable from any of them. Planting the mailer, the Anthropic
  // SDK two hops away, and a bare global fetch each fail it. So "cannot reach anyone" is a property
  // a commit cannot quietly remove.
  //
  // Added because staging runs CRON_MODE=discovery_only, and without this line the shift was
  // SKIPPED_BY_ENVIRONMENT — the employee would never have run there, and a scheduled job that
  // never fires produces no error, which is the failure this file's own header warns about.
  'abiozen-commercial-manager-shift',
  // ── THE ONE JOB HERE THAT IS AN HTTP CLIENT ON PURPOSE ──────────────────
  //
  // Commercial prospect discovery: reads public institutional core-facility pages and files
  // candidates into discovery_candidates for human review. It sends nothing, pays nothing and
  // calls no model.
  //
  // BUT ITS CLAIM IS NARROWER THAN THE ENTRY ABOVE, AND THE DIFFERENCE MATTERS. The Commercial
  // Manager's checker fails a bare `fetch(` outright; this job WOULD fail that rule, because
  // fetching public pages is the entire job. Listing it silently beside a "cannot reach anyone"
  // claim it does not meet is how a whitelist stops meaning what it says.
  //
  // So it has its own checker — scripts/check-discovery-isolation.js — walking the same transitive
  // require graph with the same forbidden vocabulary MINUS the HTTP rules: no mailer, no SES, no
  // Resend, no Twilio, no WhatsApp, no email gate, no model client, no LLM budget. 11 files, and
  // planting a mailer two hops away fails it. The accurate claim is: it reaches PAGES, never PEOPLE.
  //
  // Added because staging runs CRON_MODE=discovery_only. Without this line the worker would have
  // been SKIPPED_BY_ENVIRONMENT there — activated, scheduled, and never once firing, which produces
  // no error and is exactly the failure this file's header warns about.
  'commercial-discovery-daily',
  // ── THE ONE JOB HERE THAT SPENDS MONEY ──────────────────────────────────
  //
  // Clinical Demand Intelligence: reads ClinicalTrials.gov (public, free) and classifies studies
  // into sponsor companies, research institutions, inferred molecules and catalog matches. It is
  // genuinely discovery — it reads a public registry and writes our own tables, and it sends
  // nothing to anyone.
  //
  // BUT UNLIKE THE THREE ABOVE, IT CALLS A MODEL AND THEREFORE COSTS MONEY. The entry above says
  // of the Commercial Manager "it sends nothing, pays nothing and calls no model". That is NOT
  // true of this one, and pretending otherwise by listing it silently alongside the others is how
  // a whitelist stops meaning what it says.
  //
  // It is listed because expenditure is now bounded BEFORE it can run, by two independent limits:
  //
  //   • the aggregate pool in src/lib/llm-budget.js — one shared row per day that every agent
  //     reserves against atomically, so the whole office cannot exceed the founder's figure no
  //     matter how many agents run (LLM_AGGREGATE_DAILY_CAP_USD, staging partition $2)
  //   • the orchestrator's own per-run cost fuse (RESEARCH_INTEL_DAILY_USD_CAP, default $2.00),
  //     which stops mid-run before the next study would cross it
  //
  // and because LLM_BUDGET_ON_ERROR=refuse makes an unreachable budget ledger REFUSE the call
  // rather than proceed unmetered. Remove any of those three and this line should come out with
  // them: the justification for it is the bound, not the job's name.
  'daily-2cst-research-intel',
  // ── THE SECOND JOB HERE THAT SPENDS MONEY, AND IT SPENDS TWO CURRENCIES ──
  //
  // The demand pipeline walks the studies the job above discovered and works them into the
  // commercial chain: sponsor name → Apollo organization → enriched procurement/R&D contacts →
  // a drafted, HELD outreach email. It composes the existing resolve.js and outreach.js
  // functions that already ran behind /research-intelligence/studies/:id/resolve-org — one
  // study per human click. This schedule is the part that was missing, not the capability.
  //
  // It is listed here because it is discovery in the sense this mode means — it reads a public
  // registry's output plus a data vendor and writes our own tables, and it SENDS NOTHING. That
  // last point is structural rather than promised: no module in its graph holds a transport,
  // and no sender reads research_outreach, which is a manual-copy surface by design.
  //
  // AND IT IS BOUNDED BEFORE IT CAN RUN, by three independent limits, because Apollo credits
  // are a separate currency the dollar pool knows nothing about:
  //
  //   • the aggregate pool in src/lib/llm-budget.js — the shared daily row every agent reserves
  //     against atomically (staging partition $2), proven by
  //     scripts/check-llm-aggregate-budget-db.js
  //   • its own per-run model-cost fuse, checked BEFORE each study (DEMAND_PIPELINE_MAX_USD)
  //   • its own Apollo credit fuse (DEMAND_PIPELINE_MAX_CREDITS)
  //
  // with LLM_BUDGET_ON_ERROR=refuse making an unreachable ledger refuse rather than proceed
  // unmetered, and the kill switch consulted as CONSEQUENTIAL between every study so a founder
  // halt stops the next spend rather than being noticed after it.
  //
  // The fuses are not assertions: scripts/check-demand-pipeline-sql.js runs its SQL against the
  // real DDL, and the mutation set behind src/lib/agents/demand-pipeline/index.test.js kills an
  // off-by-one on either fuse. Remove those bounds and this line comes out with them.
  'abiozen-demand-pipeline',
]);

function cronMode(env = process.env) {
  const raw = String(env.CRON_MODE || 'all').toLowerCase().trim();
  // An unrecognised value falls back to the PERMISSIVE default rather than halting everything: a
  // typo in a variable must not be able to stop production's scheduler. Reported loudly instead.
  if (!CRON_MODES.includes(raw)) {
    console.warn(`[CRON_MODE] "${raw}" is not one of ${CRON_MODES.join(', ')} — running ALL jobs. `
      + 'Fix the variable; a typo must not be able to halt a scheduler silently.');
    return 'all';
  }
  return raw;
}

// null when the job may run; a reason string when it may not.
function schedulerBlock(name, env = process.env) {
  const mode = cronMode(env);
  if (mode === 'all') return null;
  if (mode === 'off') return 'CRON_MODE=off — no scheduled job runs in this environment';
  if (DISCOVERY_JOBS.includes(name)) return null;
  return 'CRON_MODE=discovery_only — this environment runs read-only discovery only '
    + `(${DISCOVERY_JOBS.join(', ')})`;
}

// Wraps a cron callback so thrown exceptions trigger an alert email
// to ALERT_EMAIL (fallback ADMIN_EMAIL) and never bubble. Phase 1 only
// catches throws — soft errors logged via try/catch inside the body
// are NOT alerted on.
// `deps` follows the injection pattern already used by src/lib/agents/gate.js: it exists so the
// kill-switch guard can be tested with a spy proving fn() was never REACHED, rather than inferred
// from the absence of output. Production calls pass nothing.
// Crons that only READ. See the long note at the checkStopped call below for why this exists and
// what it does not loosen. Adding a name here is a claim that the job transmits nothing externally
// and spends nothing — audit the job before you make it.
const READ_ONLY_CRONS = new Set([
  // Reads public federal solicitations and writes import batches. Verified: no email path, no model
  // call. src/api/prpa.routes.js
  'sam-gov-harvest-3h',
  // Reads grants.gov and persists sync runs. Verified: no email path, no model call.
  // src/lib/connectors/grants-gov-job.js
  'grants-gov-harvest-6h',
  // The ABIOZEN AI Commercial Manager's shift. It assesses opportunities, ranks waiting buyers and
  // marks follow-ups due, writing only our own tables. Production, 2026-12-23: the company HOLD on
  // external communication refused 8 of 8 shifts in 24 hours, although this employee cannot
  // communicate. The claim is ENFORCED, not asserted: check-commercial-manager-isolation.js walks its
  // transitive require graph and fails the build if a transport, model client or HTTP client becomes
  // reachable. It stays stoppable three ways: a capability stop here, and an agent or workflow stop
  // inside runShift (stopAffecting), which this set does not touch.
  'abiozen-commercial-manager-shift',
]);

// ── JOBS THAT READ AND PREPARE, AND MAY RUN UNDER A COMPANY HOLD ON SENDING ──
//
// Founder, 23 Dec 2026: the external communication hold "applies to sending communications, not
// authorized internal reading, research, classification, ranking, monitoring or preparation."
//
// These are NOT read-only: they call a model, write our records, label mail or queue letters for
// approval. So they are asked as consequential, and a stop on everything, on their agent or on their
// workflow still ends them. The ONE thing they may run through is a COMPANY stop, and only while
// email.send AND whatsapp.send are themselves stopped, so whatever a job tries, nothing leaves. If
// either sending stop is lifted while the company hold stands, these jobs stop with everything else.
const PREPARATION_CRONS = new Set([
  'inquiry-triage-15m',          // labels mail and saves drafts with no recipient; cannot send
  'hourly-45-inquiry-poll',      // reads sales@, records enquiries, queues letters for approval
  'hourly-17-sales-replies',     // reads campaign replies, saves follow-up drafts
  'commercial-discovery-daily',  // reads public pages (check-discovery-isolation.js)
  'daily-2cst-research-intel',   // reads a public registry; daily cost cap applies
  'procurement-preparation-hourly', // reads and ranks; reaches no person, model or site (check-procurement-preparation-isolation.js)
]);
const SENDING = Object.freeze(['email.send', 'whatsapp.send']);

/** The stop that ends this job, or null. Only a company stop may be passed, and only as above. */
async function stopForPreparation(scopes, checkStopped, deps) {
  const { company, ...rest } = scopes;
  const other = await checkStopped(rest, { consequential: true, deps });
  if (other) return other;
  const held = await checkStopped({ company }, { consequential: true, deps });
  if (!held || held.unknown || held.scope_type !== 'company') return held;
  for (const capability of SENDING) {
    const s = await checkStopped({ capability }, { consequential: true, deps });
    if (!s || s.unknown || s.scope_type !== 'capability') return held;
  }
  return null;
}

function withAlerts(name, fn, deps = {}) {
  // ── FORWARD THE ARGUMENTS. ───────────────────────────────────────────────
  //
  // This read `return async () => {` and called `fn()` with nothing. node-cron invokes the wrapper
  // with the MATCHED firing time (task.js: `this._execution(now)`), and that argument died here.
  //
  // On 2026-10-28 the canary therefore received firedAt = undefined, cronIntentKey correctly
  // returned null rather than inventing a slot, and the 08:00 run was recorded with NO intent key
  // — so duplicate-trigger protection was not in force for it. Everything else worked: the cron
  // fired, the ledger recorded it, the sync succeeded. Only the identity was missing.
  //
  // The wrapper must stay transparent: whatever the scheduler passes reaches the body.
  const wrapped = async (...args) => {
    // C13 heartbeat: the scheduler fired. Recorded first, so a deliberate policy stop is not
    // mistaken for a missed run; best-effort, never blocks the job.
    const HB = deps.heartbeats || require('./heartbeats');
    await HB.beat(name, 'start');
    // ── THE KILL SWITCH, AT THE ONE PLACE ALL 37 CRONS PASS THROUGH ──────────
    //
    // Checked before fn() is called, not inside it: the point is that the body never runs. A cron
    // is treated as consequential, so an unreadable kill-state halts it — and that is the right
    // trade, because a cron that cannot read autonomy_stops almost certainly cannot do its own work
    // either, and the alternative is acting blind.
    //
    // STOPPED_BY_POLICY is its own outcome. It must never read as SUCCESS, and it must never read
    // as a generic failure either — a stop is a decision, and an operator scanning logs after
    // pulling the switch needs to see it took effect rather than guess from an absence.
    // ── THE ENVIRONMENT GATE, BEFORE THE KILL SWITCH ────────────────────────
    //
    // First because it is the cheapest and the most certain: it reads one variable, touches no
    // database, and cannot fail closed on an outage. A job refused here never reaches the stop
    // check, which is right — "this environment does not run that job" is settled without asking
    // whether autonomy is permitted.
    //
    // Deliberately NOT an alert. An operator who set CRON_MODE does not need an email every time
    // it takes effect, and the refusal is recorded in health below exactly like a policy stop, so
    // a halted job can never read as a successful one.
    const envBlock = schedulerBlock(name);
    if (envBlock) {
      console.warn(`[SKIPPED_BY_ENVIRONMENT] ${name}: ${envBlock}`);
      await noteHealth(deps, 'recordStopped', name, envBlock);
      return;
    }

    try {
      // Only the DB-touching half is injectable. scopesForCron is a pure lookup over a static map,
      // so taking it from a stub would mean a test could accidentally blank the cron's scopes and
      // still pass — the guard would then be tested against scopes nothing in production uses.
      const { scopesForCron } = require('./autonomy');
      const { checkStopped, recordRefusal } = deps.autonomy || require('./autonomy');
      // ── READ-ONLY CRONS ARE NOT STOPPED BY AN INSTRUCTION ABOUT ACTING ─────
      //
      // This passed `consequential: true` for all 37 crons unconditionally. autonomy.matchStop
      // already draws the distinction the platform needs — "Read-only reasoning is stopped only by
      // a stop on its own capability. Every other scope is an instruction about ACTING, and
      // thinking is not acting" — but no scheduled job ever reached that branch, so the separation
      // existed in one file and was contradicted in another.
      //
      // The consequence, found on 2026-12-21: a company-wide external-communication HOLD placed on
      // 2026-12-13 had also stopped SAM.gov harvesting, Grants.gov harvesting, inbound inquiry
      // triage and reply synchronisation for eight days. None of those transmit anything. So the
      // commercial funnel was empty not because discovery was failing but because discovery had
      // been switched off by a hold aimed at outreach — while the operator's own dashboard reported
      // that discovery was unaffected.
      //
      // A read-only cron REMAINS STOPPABLE, and that is why this is safe: matchStop still honours a
      // `capability`-scoped stop for read-only work, so harvesting can be halted precisely. What it
      // no longer inherits is a hold whose subject is sending.
      //
      // The list is STATIC AND CENTRAL, deliberately. A per-call-site boolean is how every job
      // quietly becomes read-only; one reviewable set is how that stays a decision. Membership is
      // earned by auditing the job: it must neither transmit externally nor spend. Both entries
      // below were verified to contain zero email paths and zero model calls.
      const consequential = !READ_ONLY_CRONS.has(name);
      const blocked = PREPARATION_CRONS.has(name)
        ? await stopForPreparation(scopesForCron(name), checkStopped, deps)
        : await checkStopped(scopesForCron(name), { consequential, deps });
      if (blocked) {
        console.warn(`[STOPPED_BY_POLICY] ${name}: ${blocked.scope_type}`
          + `${blocked.scope_key ? `:${blocked.scope_key}` : ''} — ${blocked.reason}`);
        recordRefusal({ stop: blocked, what: `cron:${name}` });
        // A STOP is its own outcome, neither success nor failure. Recorded as a failure it would
        // raise alarms about a decision somebody made deliberately; recorded as a success it would
        // let a halted platform read as a running one.
        await noteHealth(deps, 'recordStopped', name,
          `${blocked.scope_type}${blocked.scope_key ? `:${blocked.scope_key}` : ''} — ${blocked.reason}`);
        // A DELIBERATE stop is silent by design: the operator pulled the switch and does not need
        // 37 emails telling them so. An UNKNOWN kill-state is the opposite — nobody asked for it,
        // it halts every scheduled job, and without this it would be visible only in Railway logs.
        // A database outage would otherwise turn into exactly the kind of quiet that this codebase
        // has been bitten by all week.
        if (blocked.unknown) {
          try {
            await sendCronAlert(`${name} (HALTED — kill-state unknown)`,
              new Error(`${blocked.reason}. Every cron is halting fail-closed until the kill switch `
                + `can be read again. This is not an operator stop.`));
          } catch (alertErr) {
            console.error(`[ALERT FAIL] ${name}: ${alertErr.message}`);
          }
        }
        return { stopped_by_policy: true, scope: blocked.scope_type, reason: blocked.reason, unknown: !!blocked.unknown };
      }
    } catch (e) {
      // The switch itself is broken, which is not the same as being stopped. Do not silently run as
      // though autonomy were permitted, and do not silently halt the platform either: alert, and
      // halt this run. checkStopped already fails closed on a database problem, so reaching here
      // means a defect in the switch — which is exactly when a human needs telling.
      console.error(`[STOPPED_BY_POLICY] ${name}: kill-switch check itself failed: ${e.message}`);
      try { await sendCronAlert(`${name} (kill-switch check failed)`, e); } catch (_) {}
      return { stopped_by_policy: true, scope: 'global', reason: `kill-switch check failed: ${e.message}` };
    }

    // ── RECORD THAT THE WORK HAPPENED, AT THE POINT ALL 42 CRONS PASS ──────
    //
    // `/health` says the server is up. Nothing said whether any workflow ran, which is why an
    // argument that every cron had been dead for three weeks could not be checked against the
    // platform itself. Recorded here for the same reason the kill switch lives here: a workflow
    // cannot be scheduled without passing through this wrapper, so it cannot escape being observed.
    //
    // TELEMETRY NEVER FAILS THE WORK. A health write that throws must not turn a successful harvest
    // into a failed one — but it is logged loudly, because a monitor that goes dark quietly is the
    // thing being fixed, not a thing to reintroduce.
    await noteHealth(deps, 'recordStart', name);

    try {
      await fn(...args);
      // BOTH channels, and that is not redundancy. `workflow-health` is what the workflow watchdog
      // reads; `heartbeats` (C13) is what the missed-run watchdog reads. Both sides of this merge
      // replaced these same two lines, so keeping either alone would have silently blinded the
      // other watchdog — and that failure shows up as an alert that never arrives, which is the one
      // kind nobody notices. Both are best-effort; neither throws.
      await noteHealth(deps, 'recordSuccess', name);
      await HB.beat(name, 'finish', true);
    } catch (e) {
      await noteHealth(deps, 'recordFailure', name, e && e.message ? e.message : String(e));
      await HB.beat(name, 'finish', false);
      try {
        await sendCronAlert(name, e);
      } catch (alertErr) {
        console.error(`[ALERT FAIL] ${name}: ${alertErr.message}`);
      }
      // ── PRINT THE DETAIL THE ERROR WENT TO THE TROUBLE OF CARRYING ──────
      //
      // Several checkers attach structured diagnostics to the error they throw — sam-sgs.js's
      // `assertShape` attaches `{ keys: Object.keys(payload) }` precisely so that a changed
      // upstream response can be identified from the log. Printing `e.message` alone threw that
      // away, so on 2026-12-18 the SAM.gov harvest failed twice reporting that the response shape
      // had changed while the record of WHAT it changed to — the one fact needed to fix it — was
      // discarded one line from where it had been captured.
      //
      // A diagnostic that is gathered and then dropped is worse than one that was never gathered,
      // because the guard reads as thorough while the next person still has to reproduce the
      // failure by hand against a live third party.
      const detail = e && e.detail;
      console.error(`[CRON FAIL] ${name}:`, e.message,
        detail ? `| detail: ${JSON.stringify(detail).slice(0, 600)}` : '');
    }
  };
  wrapped.cronName = name;           // read by heartbeats.monitoredCron to register the schedule
  return wrapped;
}

/**
 * Write one workflow-health fact, and never let doing so break the cron.
 *
 * The swallow is deliberate and bounded: it catches only the recording, never the work. It logs
 * rather than returning a value, because no caller has anything useful to do with "the telemetry
 * write failed" beyond making it visible.
 */
async function noteHealth(deps, op, name, arg) {
  try {
    const H = deps.workflowHealth || require('./workflow-health');
    const query = deps.query || require('./db').query;
    await H[op](query, name, arg);
  } catch (e) {
    console.error(`[HEALTH FAIL] ${name}: ${op} did not record — ${e.message}`);
  }
}

async function sendCronAlert(cronName, err) {
  const to = process.env.ALERT_EMAIL || process.env.ADMIN_EMAIL;
  if (!to) {
    console.error(`[CRON FAIL] ${cronName}: no ALERT_EMAIL/ADMIN_EMAIL configured, skipping alert email`);
    await require('./heartbeats').recordDelivery(cronName, false, 'no ALERT_EMAIL/ADMIN_EMAIL configured');
    return;
  }
  const errClass = (err && err.constructor && err.constructor.name) || 'Error';
  const errMsg = (err && err.message) || String(err) || 'unknown error';
  const stack = ((err && err.stack) || String(err) || '').slice(0, 2000);
  const startedAt = new Date().toISOString();
  const subject = `[PlaybookOS CRON FAIL] ${cronName} — ${errMsg.slice(0, 80)}`;
  const html = `<div style="font-family:Arial;max-width:680px;color:#333;line-height:1.5">
  <div style="background:#a02020;color:#fff;padding:14px 20px;border-radius:8px 8px 0 0">
    <div style="font-size:12px;opacity:.85">PlaybookOS — cron failure</div>
    <div style="font-size:20px;font-weight:700">${escapeHtml(cronName)}</div>
  </div>
  <div style="padding:20px;border:1px solid #eee;border-top:none;border-radius:0 0 8px 8px">
    <p style="margin:0 0 8px 0"><strong>Time:</strong> ${startedAt} UTC</p>
    <p style="margin:0 0 8px 0"><strong>Error:</strong> <code>${escapeHtml(errClass)}: ${escapeHtml(errMsg)}</code></p>
    <p style="margin:16px 0 6px 0;font-size:12px;color:#666">Stack trace (truncated to 2000 chars):</p>
    <pre style="background:#f4f4f4;padding:10px;font-family:monospace;font-size:11px;white-space:pre-wrap;overflow-x:auto;margin:0">${escapeHtml(stack)}</pre>
    <p style="margin:16px 0 0 0;font-size:11px;color:#888">Check Railway logs for full context.</p>
  </div>
</div>`;
  // ── THE ALERT PATH MUST NOT BE SILENT, AND IT WAS ────
  //
  // This read `await sendEmail({...})` with the result dropped. sendEmail returns FALSE on failure
  // and deliberately does not throw (mailer.js) — so the `catch (alertErr)` in withAlerts never
  // fired for the ordinary case, and a refused alert left a cron failure as nothing but a
  // console.error line in Railway.
  //
  // That is the exact shape mailer.js was written about after 1,113 emails were lost over eight
  // weeks: "every layer did the right local thing (return false, log the row, do not crash the
  // caller) and the aggregate was silence." Here it is worse than anywhere else, because this is
  // the path whose entire job is to break silence. A monitoring system that can fail quietly is a
  // monitoring system that reports healthy.
  //
  // Thrown, not returned, so withAlerts' own catch logs [ALERT FAIL] with the reason. There is
  // nowhere further to escalate — if email is down, the log is the last channel there is — but a
  // named failure in the log can be found, and a dropped boolean cannot.
  // capability 'email.alert' — observability, not autonomy. See the exemption note in mailer.js: a
  // stop on outbound business email must not silence the channel that reports a cron failing.
  // THROUGH THE ALERT INTERFACE, not by asking for the capability. `capability: 'email.alert'` is
  // downgraded for every caller now — the exemption cannot be requested, only reached through
  // sendOperatorAlert, which builds the recipient, subject and body from a fixed template so no
  // caller can put chosen content in front of an operator under a hold.
  let r;
  try {
    r = await sendOperatorAlert({
      type: 'cron_failure',
      fields: { cronName, startedAt, errClass, errMsg, stack },
    });
  } catch (e) {
    await require('./heartbeats').recordDelivery(cronName, false, e.message);
    throw e;
  }
  const ok = r.ok;
  // C13: every delivery outcome is recorded, so the watchdog can report a failing alert channel.
  await require('./heartbeats').recordDelivery(cronName, ok !== false, ok === false ? 'refused by mail provider' : null);
  if (ok === false) {
    throw new Error(`alert email for "${cronName}" was refused by the mail provider — `
      + `the cron failure itself is above this line and reached nobody`);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

module.exports = {
  withAlerts, sendCronAlert,
  // Exported for the tests and for scripts/audit-environment-isolation.js, which must be able to
  // report what this environment's scheduler will actually run rather than infer it from source.
  cronMode, schedulerBlock, CRON_MODES, DISCOVERY_JOBS,
  // Exported so a test can assert WHICH jobs claim read-only status, rather than that some job
  // somewhere does. A set that grows unnoticed is the failure mode this guards against.
  READ_ONLY_CRONS, PREPARATION_CRONS,
};
