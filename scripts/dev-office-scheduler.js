#!/usr/bin/env node
// ── THE DEVELOPMENT OFFICE SCHEDULER ────────────────────────────────────────
//
//   M7_5_DEV_CONFIRM=yes PLAYNEXA_WORKER_ENV=development NODE_ENV=development \
//   OFFICE_INITIATOR_ENABLED=true OFFICE_MONITOR_ENABLED=true \
//   DATABASE_URL=<isolated dev> node scripts/dev-office-scheduler.js
//
//   exit 2 = refused before registering anything · otherwise it runs until stopped
//
// Owner directive 2026-11-28: *"Implement and deploy a dedicated development scheduler entrypoint
// that reuses the actual product scheduler and office execution mechanisms. Do not duplicate the
// office orchestration logic or substitute a test driver."*
//
// ── IT REGISTERS NOTHING OF ITS OWN ─────────────────────────────────────────
//
// The whole of the schedule is `registerOfficeSchedule()` from `src/lib/office/scheduler.js`, which
// is the same function `server.js` calls, with the same cron expressions, the same `withAlerts`
// kill-switch wrapper and the same office modules underneath. There is no second definition of the
// office schedule and no tick driver here: this file is a BOOT GUARD and nothing else. Everything
// below the guard is one call.
//
// ── WHY server.js COULD NOT SIMPLY BE RUN INSTEAD ───────────────────────────
//
// Measured, not preferred. `src/lib/schema-ready.js` fails closed on boot and requires 13 tables;
// the isolated development database has exactly ONE of them (`companies`). The other twelve —
// `users`, `activity_logs`, `notifications`, `outreach`, six `opportunity_*` tables,
// `verified_capabilities`, `inquiry_messages` — are production business tables whose ABSENCE is that
// environment's isolation property, and the directive forbids creating them to make the general
// server boot. `server.js` would exit non-zero with the migrate command, which is it behaving
// correctly.
//
// ── NO INBOUND LISTENER, DELIBERATELY ───────────────────────────────────────
//
// A scheduler needs no port, and a port on a service that holds the development database URL is
// surface for nothing. Liveness is published the way the design already publishes it:
// `office_scheduler_heartbeats`, written by the advancement tick on EVERY firing including a
// skipped or stopped one, which is what lets `office/monitor.js` tell a quiet office from a dead
// one. That is a better liveness signal than a 200 from a health route, because it is written by
// the thing whose liveness is in question.

'use strict';

const refuse = (msg, extra) => {
  process.stderr.write(`REFUSED  ${msg}\n`);
  if (extra) process.stderr.write(`         ${extra}\n`);
  process.exit(2);
};

const ok = (m) => console.log(`  ok    ${m}`);
const note = (m) => console.log(`  --    ${m}`);

// ── 1. THE MARKERS THAT MAKE THIS A DELIBERATE ACT ─────────────────────────
if (String(process.env.M7_5_DEV_CONFIRM) !== 'yes') {
  refuse("M7_5_DEV_CONFIRM must be 'yes'.",
    'Starting an autonomous office is not something a stray invocation should be able to do.');
}
if (String(process.env.PLAYNEXA_WORKER_ENV) !== 'development') {
  refuse("PLAYNEXA_WORKER_ENV must be 'development'.");
}
if (String(process.env.NODE_ENV) === 'production') {
  refuse('NODE_ENV=production. This is the DEVELOPMENT office scheduler.');
}
if (String(process.env.M7_DEV_API) === 'yes') {
  refuse('M7_DEV_API=yes marks the worker API service.',
    'The scheduler is a different service; running both in one process would make one of them '
    + 'impossible to stop without stopping the other.');
}
if (!process.env.DATABASE_URL) refuse('DATABASE_URL is not set.');

// ── 2. NO PROVIDER CREDENTIALS MAY BE PRESENT ──────────────────────────────
//
// Owner: *"Keep real provider calls, outbound communications, financial transactions and paid AI
// execution prohibited."* The STOP controls already refuse those paths, and this is the second,
// cheaper line: a credential that is not in the environment cannot be spent by a bug in a path
// nobody reviewed. Refusing at boot also means the posture is a fact about the service rather than
// a claim in a document.
const FORBIDDEN_CREDENTIALS = [
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'RESEND_API_KEY',
  'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'APOLLO_API_KEY',
  'LINKEDIN_ACCESS_TOKEN', 'GOOGLE_REFRESH_TOKEN', 'STRIPE_SECRET_KEY',
];
const present = FORBIDDEN_CREDENTIALS.filter((k) => String(process.env[k] || '').trim() !== '');
if (present.length) {
  refuse(`${present.length} provider credential(s) are set on this service: ${present.join(', ')}.`,
    'A development scheduler must not be able to make a real provider call, send a real message or '
    + 'spend a paid AI call. Remove them from this service rather than relying on a STOP alone.');
}

(async () => {
  const { query } = require('../src/lib/db');

  // ── WHAT CODE IS THIS PROCESS ACTUALLY RUNNING? ──────────────────────────
  //
  // Owner: *"Strengthen deployed-commit verification by comparing the running artifact's digest
  // with the independently generated expected digest. An environment variable containing a commit
  // SHA alone is not proof of deployed code identity."*
  //
  // So the process digests its own files at boot and prints both the digest and the SHA it was
  // LABELLED with. The label comes from a variable somebody set by hand — these services deploy by
  // upload, so the platform does not inject it — and the digest is computed from what is on disk.
  // Comparing them is the operator's job, and now they are in the same line of the same log.
  //
  // Computed in-process rather than by a separate one-off job on purpose: a digest taken in another
  // container proves the ARCHIVE was faithful, not that THIS process is running it.
  {
    const { execFileSync } = require('node:child_process');
    let digest = '(not computed)';
    try {
      const out = execFileSync(process.execPath,
        [require('node:path').join(__dirname, 'artifact-digest.js'), '--json'],
        { encoding: 'utf8', timeout: 30000 });
      const parsed = JSON.parse(out);
      digest = `${parsed.digest} (${parsed.files} files)`;
    } catch (e) {
      // Not fatal: a scheduler that refuses to run because it could not hash itself would be an
      // outage caused by its own evidence gathering.
      digest = `(digest failed: ${String(e.message).slice(0, 80)})`;
    }
    console.log(`  --    labelled commit  ${process.env.RAILWAY_GIT_COMMIT_SHA || '(unset)'}`);
    console.log(`  --    artifact digest  ${digest}`);
    console.log('  --    the label is asserted by hand; the digest is measured from disk. Compare '
      + 'the digest with one generated from that commit.');
  }

  // ── 3. THE DATABASE, IDENTIFIED BY CONTENT ───────────────────────────────
  const DBID = require('./lib/db-identity');
  const verdict = await DBID.identifyDatabase(query);
  if (verdict.verdict !== 'development') {
    refuse(`the database is ${verdict.verdict}, not development: ${verdict.detail}`,
      (verdict.findings || []).join('; '));
  }
  ok(`database identified as DEVELOPMENT — ${verdict.detail}`);

  // ── 4. THE SCHEMA THE CYCLE ACTUALLY NEEDS ───────────────────────────────
  //
  // DERIVED from the kernel's own declaration rather than hand-listed, so it cannot drift: the
  // office schema module names its tables, and the four other subsystems the demonstration exercises
  // name theirs. A missing table is reported BY NAME — the owner's requirement is to "identify any
  // remaining schema incompatibility explicitly", and a boot that half-works and fails six phases
  // later is the opposite of that.
  const REQUIRED = [
    ...require('../src/lib/office/schema').KERNEL_TABLES,
    'agent_runs', 'agent_run_events',            // runs, and the durable event trail
    'companies',                                 // the isolation boundary
    'worker_tasks', 'worker_results',            // cloud-worker execution
    'office_scheduler_heartbeats',               // liveness, which is how this process is observed
    'autonomy_stops',                            // containment
    // Organizational memory (owner directive 2026-11-28 §2). Taken from the module's own export
    // rather than spelled, so the two cannot disagree.
    //
    // Listed because leaving it out was a real gap in this guard: the cycle writes memory through
    // office/memory.remember partway through a phase, so a missing table would have surfaced as a
    // failure mid-cycle rather than as a named refusal at boot — which is precisely what this
    // check exists to prevent, and what the directive means by identifying a schema
    // incompatibility explicitly.
    ...require('../src/lib/office/memory').MEMORY_TABLES,
  ];
  const have = new Set((await query(
    `SELECT tablename FROM pg_tables WHERE schemaname = current_schema()`))
    .rows.map((r) => String(r.tablename).toLowerCase()));
  const missing = [...new Set(REQUIRED)].filter((t) => !have.has(t));
  if (missing.length) {
    refuse(`${missing.length} table(s) the office cycle needs are absent: ${missing.join(', ')}.`,
      'Run scripts/m7-dev-migrate.js against this database first.');
  }
  ok(`all ${new Set(REQUIRED).size} tables the cycle needs are present`);

  // Memory and reporting are MODULES rather than tables of their own; asserting they load here
  // means a missing dependency is a refusal at boot instead of a failure mid-phase.
  for (const m of ['./memory', './decomposition', './delegation', './cycle', './monitor',
    './initiator', './recovery', './command-center', './execute']) {
    try { require(`../src/lib/office/${m.slice(2)}`); } catch (e) {
      refuse(`src/lib/office/${m.slice(2)} does not load: ${e.message}`);
    }
  }
  ok('every office module the cycle uses loads');

  // ── 5. EVERYTHING THIS OFFICE COULD ACT ON MUST BE SYNTHETIC ─────────────
  //
  // Owner: *"Verify that all objectives, employee fixtures and input data are synthetic."* Checked
  // against the DATABASE, not against how the fixtures were created: an objective is permitted only
  // if its company is marked `is_synthetic`. A non-synthetic objective is a refusal, not a warning,
  // because the scheduler is about to start acting on whatever it finds.
  // Through the kernel accessor rather than inline SQL. `objectives` is a kernel table and the
  // scope discipline applies to every caller — including a development-only guard, and including a
  // script. `check-office-scope-discipline.js` caught both of these queries the first time it ran
  // against this file, which is the check doing its job.
  const { activeCount, nonSynthetic } = await require('../src/lib/office/scope')
    .bootstrapActiveObjectiveSyntheticAudit({ query });
  if (nonSynthetic.length) {
    refuse(`${nonSynthetic.length} active objective(s) do not belong to a synthetic company: `
      + `${nonSynthetic.map((r) => `${r.id}→${r.company_id || 'no company'}`).join(', ')}.`,
      'This scheduler may only act on synthetic data.');
  }
  ok(`${activeCount} active objective(s), every one of them owned by a synthetic company`);

  // ── 6. THE CONTAINMENT POSTURE, REPORTED AND NOT CHANGED ─────────────────
  //
  // This process does not resume anything. Containment changes are a separate, recorded act — see
  // docs/office/dev-scheduler-containment-2026-11-28.md — and a scheduler that quietly cleared its
  // own STOPs would make the whole control decorative. What it does is SAY which of its four crons
  // are halted, so "the office did nothing" is never a mystery.
  // ── THE SAME QUESTION withAlerts ASKS, AND NOT A SIMILAR ONE ─────────────
  //
  // The first version asked `checkStopped({ workflow: wf }, { consequential: false })` and reported
  // all four crons PERMITTED. Eight seconds later the running tick logged
  // `[STOPPED_BY_POLICY] office-cycle-advance`, because `withAlerts` asks
  // `checkStopped(scopesForCron(name), { consequential: true })` — the cron's full static scopes,
  // as a consequential caller. A workflow stop does not halt a non-consequential read, so the
  // posture report was truthful about a question nobody runs and wrong about the one that decides.
  //
  // It was caught only because the runtime contradicted it in the same log. A boot banner that
  // confidently reports the opposite of what will happen is worse than no banner, so this now
  // mirrors the real call exactly.
  const autonomy = require('../src/lib/autonomy');
  const { OFFICE_CRONS } = require('../src/lib/office/scheduler');
  for (const wf of OFFICE_CRONS) {
    let stopped = null;
    try {
      stopped = await autonomy.checkStopped(
        autonomy.scopesForCron(wf), { consequential: true });
    } catch (e) {
      refuse(`the kill state for ${wf} is unreadable (${e.message}).`,
        'Refusing rather than starting a scheduler whose containment cannot be read.');
    }
    if (stopped) note(`${wf} is STOPPED by ${stopped.scope_type}`
      + `${stopped.scope_key ? `:${stopped.scope_key}` : ''} — it will fire and do nothing`);
    else ok(`${wf} is permitted`);
  }

  const totalStops = (await query(
    `SELECT COUNT(*)::int n FROM autonomy_stops WHERE scope_type = 'workflow'`)).rows[0].n;
  note(`${totalStops} workflow stop(s) in this database — unrelated crons stay halted`);

  // ── 7. THE SCHEDULE. ONE CALL, SHARED WITH server.js ────────────────────
  const { registerOfficeSchedule } = require('../src/lib/office/scheduler');
  const out = registerOfficeSchedule({});

  console.log('');
  console.log(`  REGISTERED  ${out.registered.join(', ') || '(none)'}`);
  if (out.skipped.length) console.log(`  NOT REGISTERED  ${out.skipped.join(', ')}`);
  console.log('');
  console.log('  The development office scheduler is running. It opens no inbound port; liveness is');
  console.log('  in office_scheduler_heartbeats, written on every advancement tick including a');
  console.log('  skipped or stopped one.');

  // Keep the process alive explicitly. node-cron holds a timer, so this is belt and braces — and it
  // means a future change that registers nothing exits instead of idling forever while appearing
  // to work.
  if (!out.registered.length) {
    refuse('no office cron was registered, so this process would idle while appearing to run.',
      'Set OFFICE_INITIATOR_ENABLED=true (and OFFICE_MONITOR_ENABLED=true for the monitor).');
  }

  const shutdown = (sig) => {
    console.log(`[SCHED] ${sig} — stopping`);
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.stack ? e.stack : e}\n`);
  process.exit(2);
});
