#!/usr/bin/env node
// ── WHAT THE DEVELOPMENT PROJECT IS ACTUALLY COSTING ────────────────────────
//
//   RAILWAY_TOKEN=<project token> node scripts/railway-dev-usage-report.js \
//     [--hours 24] [--budget 10] [--environment <id>] [--json] [--contain-plan]
//
//   exit 0 = inside budget and below the alert threshold
//        4 = ALERT: at or above 80% of the budget, but not over it
//        1 = projected spend exceeds --budget
//        2 = refused
//
// ── WHAT THIS DOES NOT ENFORCE, SAID FIRST ──────────────────────────────────
//
// Owner directive 2026-11-29, Decision 5: *"Do not claim that resource limits enforce a $10
// spending cap unless verified."*
//
// They do not, and it is not verifiable from here. Three separate facts:
//
//   1. Railway bills ACTUAL USAGE. A per-service CPU/memory limit bounds the worst case; it is not
//      a spending cap, and a service sitting well inside its cap still accrues cost.
//   2. Volume and egress are NOT covered by `serviceInstanceLimits` at all. A runaway disk or a
//      chatty service can raise the bill without touching either limit.
//   3. The only hard stop is the workspace's own usage limit, and reading it needs
//      `projectServiceUsage`, which a PROJECT token is refused for. A token that could read it
//      could also reach production, so this is a limit worth having.
//
// So the containment here is: measured projection, an alert at 80%, a ceiling reported separately,
// and a written response (`--contain-plan`). Nothing in this repository can stop Railway charging
// for usage, and this file says so rather than implying otherwise.
//
// Owner directive 2026-11-28 §6: *"Maintain the approved $10/month development infrastructure
// budget. … Provide project-wide usage monitoring, budget alerts and appropriate resource
// containment without destabilizing the database. Include storage and network costs where
// applicable."*
//
// ── WHY A SCRIPT AND NOT A DASHBOARD SCREENSHOT ─────────────────────────────
//
// A budget is a number somebody has to look at. This turns it into an exit status, so it can be a
// cron, a preflight step, or a line in a 72-hour evidence file — and a number that is read by a
// machine cannot be read optimistically.
//
// ── IT IS SCOPED TO ONE PROJECT, AND CANNOT READ BILLING ───────────────────
//
// It uses the DEVELOPMENT project token, which `projectServiceUsage` — the workspace-level billing
// query — refuses outright. So this computes cost from the project's own metrics and the published
// rates rather than reading an invoice. That is a deliberate limit, not an oversight: a token that
// could read the workspace's billing could also reach production.
//
// Rates, from https://docs.railway.com/reference/pricing/plans (2026-11-28):
//
//   CPU      $20.00 / vCPU / month
//   Memory   $10.00 / GB / month
//   Volume   $ 0.15 / GB / month
//   Egress   $ 0.05 / GB
//
// They are constants here and they will drift. `--rates` prints them so a reader can check them
// against the page rather than trusting this file's comment.
//
// ── WHAT A CEILING IS NOT ───────────────────────────────────────────────────
//
// A per-service limit bounds the worst case; Railway bills ACTUAL usage. Both are reported, and
// the budget verdict is on the actual-rate projection, because that is what the invoice will say.
// Reporting the ceiling as the cost would make a correctly-sized service look like an overrun.

'use strict';

const https = require('node:https');

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const RATES = Object.freeze({
  cpuPerVcpuMonth: 20.0,
  memoryPerGbMonth: 10.0,
  volumePerGbMonth: 0.15,
  egressPerGb: 0.05,
});

if (argv.includes('--rates')) {
  console.log(JSON.stringify(RATES, null, 2));
  console.log('source: https://docs.railway.com/reference/pricing/plans');
  process.exit(0);
}

const PROJECT = arg('project', 'a3d1f2d7-cf15-4feb-a079-e1539eaad77f');
// ── EVERY ENVIRONMENT, NOT ONE ─────────────────────────────────────────────
//
// This used to default to the single gated development environment id, which was right when there
// was one. Decision 1 adds a standing `synthetic-validation` environment to the same project, and a
// report that measures one environment and calls the number "the project" would have understated
// the bill by however much the new one costs — silently, and in the direction that matters.
//
// So the default is now ALL environments, enumerated from the API. `--environment <id>` narrows it
// back to one, and the output always names which were measured.
const ENVIRONMENT = arg('environment', null);
const HOURS = Math.max(1, Number.parseInt(arg('hours', '24'), 10) || 24);
const BUDGET = Number.parseFloat(arg('budget', '10')) || 10;
const AS_JSON = argv.includes('--json');
const CONTAIN_PLAN = argv.includes('--contain-plan');

/** Decision 5: *"Alert at 80% of the monthly target."* */
const ALERT_FRACTION = 0.8;
const EXIT_ALERT = 4;

const TOKEN = process.env.RAILWAY_TOKEN;
if (!TOKEN) {
  process.stderr.write('REFUSED  RAILWAY_TOKEN is not set. Use a PROJECT token scoped to the '
    + 'development project — an account token would also reach production.\n');
  process.exit(2);
}

// ── A PRODUCTION PROJECT ID IS REFUSED OUTRIGHT ────────────────────────────
//
// The token should make this impossible — a project token returns `Not Authorized` for any other
// project. This is the second line, by name, because a refusal that says "not authorized" is
// harder to act on than one that says "that is the production project".
const PRODUCTION_PROJECT = 'c34fcdbe-c59e-4ffc-afde-a0770031b901';
if (PROJECT === PRODUCTION_PROJECT) {
  process.stderr.write('REFUSED  that is the PRODUCTION project (Playbook OS). This report is for '
    + 'the development project only.\n');
  process.exit(2);
}

function graphql(body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request({
      hostname: 'backboard.railway.com',
      path: '/graphql/v2',
      method: 'POST',
      headers: {
        'Project-Access-Token': TOKEN,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
      timeout: 30000,
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(out)); } catch (e) { reject(new Error(`bad response: ${out.slice(0, 200)}`)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.end(payload);
  });
}

const METRICS_QUERY = `
  query($p:String!,$e:String!,$s:DateTime!,$en:DateTime!){
    metrics(projectId:$p, environmentId:$e, startDate:$s, endDate:$en,
            measurements:[MEMORY_USAGE_GB, CPU_USAGE, DISK_USAGE_GB, NETWORK_TX_GB],
            groupBy:[SERVICE_ID], sampleRateSeconds:3600){
      measurement tags{ serviceId } values{ value }
    }
  }`;

const SERVICES_QUERY = `
  query($id:String!){ project(id:$id){ name
    services{ edges{ node{ id name } } }
    environments{ edges{ node{ id name } } } } }`;

const LIMITS_QUERY = `
  query($e:String!,$s:String!){ lim:serviceInstanceLimits(environmentId:$e, serviceId:$s) }`;

(async () => {
  const proj = await graphql({ query: SERVICES_QUERY, variables: { id: PROJECT } });
  if (proj.errors) {
    process.stderr.write(`REFUSED  the project could not be read: ${JSON.stringify(proj.errors).slice(0, 200)}\n`);
    process.exit(2);
  }
  const names = new Map();
  for (const e of proj.data.project.services.edges) names.set(e.node.id, e.node.name);

  const allEnvs = (proj.data.project.environments.edges || []).map((e) => e.node);
  const envs = ENVIRONMENT
    ? allEnvs.filter((e) => e.id === ENVIRONMENT)
    : allEnvs;
  if (!envs.length) {
    process.stderr.write(`REFUSED  no environment matched. The project has: ${
      allEnvs.map((e) => e.name).join(', ')}\n`);
    process.exit(2);
  }

  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3600 * 1000);

  // Keyed by environment AND service: the same service name can exist in two environments, and
  // collapsing them would hide which one is costing money.
  const per = new Map();
  for (const env of envs) {
    const m = await graphql({
      query: METRICS_QUERY,
      variables: {
        p: PROJECT, e: env.id,
        s: start.toISOString(), en: end.toISOString(),
      },
    });
    if (m.errors) {
      process.stderr.write(`REFUSED  metrics for environment ${env.name} could not be read: `
        + `${JSON.stringify(m.errors).slice(0, 200)}\n`);
      process.exit(2);
    }
    for (const row of m.data.metrics) {
      const sid = (row.tags || {}).serviceId;
      if (!sid || !names.has(sid)) continue;    // deleted services are excluded by name lookup
      const vals = (row.values || []).map((v) => v.value)
        .filter((v) => v !== null && v !== undefined);
      if (!vals.length) continue;
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const key = `${env.id}:${sid}`;
      const rec = per.get(key)
        || { service: names.get(sid), environment: env.name, envId: env.id, serviceId: sid,
          cost: 0, parts: {} };
      if (row.measurement === 'CPU_USAGE') {
        rec.parts.cpuVcpuMean = mean;
        rec.cost += mean * RATES.cpuPerVcpuMonth;
      } else if (row.measurement === 'MEMORY_USAGE_GB') {
        rec.parts.memoryGbMean = mean;
        rec.cost += mean * RATES.memoryPerGbMonth;
      } else if (row.measurement === 'DISK_USAGE_GB') {
        rec.parts.diskGbMean = mean;
        rec.cost += mean * RATES.volumePerGbMonth;
      } else if (row.measurement === 'NETWORK_TX_GB') {
        // A VOLUME, not a rate: sum the window and scale to 30 days. Treating egress like a mean
        // would understate a service that transfers in bursts.
        const total = vals.reduce((a, b) => a + b, 0);
        const monthly = total * (24 / HOURS) * 30;
        rec.parts.egressGbPerMonth = monthly;
        rec.cost += monthly * RATES.egressPerGb;
      }
      per.set(key, rec);
    }
  }

  // Ceilings, for contrast. A service with no override reports the PLAN maximum, which is what
  // "uncapped" looks like and is worth naming rather than printing as a number nobody reads.
  //
  // This is Decision 5's *"calculate the actual maximum permitted resource consumption"*: the sum
  // of every service's CPU and memory ceiling. It is an UNDER-estimate of the worst case, because
  // `serviceInstanceLimits` does not bound volume or egress — stated in the output rather than
  // left for a reader to infer from a number that looks complete.
  for (const [, rec] of per) {
    const l = await graphql({
      query: LIMITS_QUERY, variables: { e: rec.envId, s: rec.serviceId } });
    const c = l && l.data && l.data.lim && l.data.lim.containers;
    if (c) {
      const memGb = c.memoryBytes / 1e9;
      rec.ceiling = c.cpu * RATES.cpuPerVcpuMonth + memGb * RATES.memoryPerGbMonth;
      rec.capped = !(c.cpu >= 24 && memGb >= 20);
      rec.limit = `${c.cpu} vCPU / ${Math.round(c.memoryBytes / 1048576)} MiB`;
    }
  }

  const rows = [...per.values()].sort((a, b) => b.cost - a.cost);
  const total = rows.reduce((a, r) => a + r.cost, 0);
  const ceilingTotal = rows.reduce((a, r) => a + (r.ceiling || 0), 0);
  const uncapped = rows.filter((r) => r.capped === false).map((r) => r.service);

  const alertAt = BUDGET * ALERT_FRACTION;
  const state = total > BUDGET ? 'over' : (total >= alertAt ? 'alert' : 'ok');

  // ── THE RESPONSE TO AN OVERRUN, WRITTEN DOWN ─────────────────────────────
  //
  // Decision 5: *"establish a safe response to projected budget overruns"*, and §6 of the previous
  // directive: *"appropriate resource containment WITHOUT DESTABILIZING THE DATABASE."*
  //
  // The response is ORDERED and it is not automatic. A script that tightened limits on a threshold
  // at three in the morning is how a database gets OOM-killed mid-vacuum by its own cost control,
  // and the cheapest service to break is never the one causing the overrun. So this prints the
  // steps and the operator takes them; what is automated is the measurement and the alert.
  const containment = [
    'STOP the scheduler service (sv-scheduler, then m7-dev-scheduler). It initiates cycles, so '
      + 'stopping it halts new work without losing any — the reaper handles the stale run.',
    'STOP the cloud worker(s). They are idle-cheap but burst on execution.',
    'STOP the worker API. Nothing depends on it once the workers are down.',
    'LEAVE POSTGRES RUNNING. It holds the evidence of the run and every fixture; its cost is '
      + 'dominated by disk, which stopping does not reclaim. A database stopped to save $1.70 and '
      + 'restarted badly costs the whole exercise.',
    'Re-run this report with --hours 1 to see whether the projection follows. A projection built '
      + 'from a 24h window lags a spike by hours.',
    'Only then consider tightening serviceInstanceLimitOverride, and never on Postgres below 2x '
      + 'its measured memory maximum.',
  ];

  if (AS_JSON) {
    console.log(JSON.stringify({
      project: proj.data.project.name,
      environmentsMeasured: envs.map((e) => e.name),
      windowHours: HOURS, budget: BUDGET,
      alertThresholdUsd: Number(alertAt.toFixed(2)),
      projectedMonthlyUsd: Number(total.toFixed(2)),
      maxPermittedMonthlyUsd: Number(ceilingTotal.toFixed(2)),
      maxPermittedCovers: 'CPU and memory only — serviceInstanceLimits does not bound volume or '
        + 'egress, so the real worst case is higher',
      enforcesSpendingCap: false,
      billingLimitation: 'a project token is refused projectServiceUsage, so the workspace usage '
        + 'limit — the only hard stop — cannot be read from here',
      uncapped, state, services: rows, rates: RATES,
      withinBudget: total <= BUDGET,
      containmentPlan: containment,
    }, null, 2));
  } else {
    console.log(`\n══ ${proj.data.project.name} — usage over the last ${HOURS}h ══`);
    console.log(`   environments measured: ${envs.map((e) => e.name).join(', ')}\n`);
    let lastEnv = null;
    for (const r of rows) {
      if (r.environment !== lastEnv) { console.log(`  [${r.environment}]`); lastEnv = r.environment; }
      console.log(`  ${r.service.padEnd(22)} $${r.cost.toFixed(2)}/mo`
        + `${r.limit ? `   cap ${r.limit}${r.capped ? '' : '  ← UNCAPPED (plan maximum)'}` : ''}`);
      for (const [k, v] of Object.entries(r.parts)) {
        console.log(`      ${k.padEnd(20)} ${v.toFixed(4)}`);
      }
    }
    console.log('');
    console.log(`  PROJECTED  $${total.toFixed(2)} / month at this rate   (budget $${BUDGET.toFixed(2)}, `
      + `alert at $${alertAt.toFixed(2)})`);
    console.log(`  MAX PERMITTED $${ceilingTotal.toFixed(2)} / month if every service saturated its`);
    console.log('                CPU and memory cap — volume and egress are NOT capped, so the');
    console.log('                true worst case is higher than this number');
    if (uncapped.length) {
      console.log(`  UNCAPPED   ${uncapped.join(', ')} — these report the plan maximum, so their`);
      console.log('             worst case is bounded by nothing this project controls');
    }
    console.log('');
    console.log('  NOTHING HERE ENFORCES A DOLLAR CAP. Railway bills actual usage; the caps bound');
    console.log('  CPU and memory only. The one hard stop is the workspace usage limit, and a');
    console.log('  project token is refused the query that reads it — deliberately, because a token');
    console.log('  that could read it could also reach production.');
  }

  if (CONTAIN_PLAN) {
    console.log('\n  RESPONSE TO A PROJECTED OVERRUN, in order:\n');
    containment.forEach((s, i) => console.log(`   ${i + 1}. ${s}`));
    console.log('\n  Not automated, on purpose: a cost control that mutates infrastructure on a');
    console.log('  threshold is how a database gets stopped at three in the morning to save $1.70.');
  }

  if (state === 'over') {
    console.error(`\nOVER BUDGET  $${total.toFixed(2)}/month projected against $${BUDGET.toFixed(2)}. `
      + 'Run with --contain-plan for the ordered response.');
    process.exit(1);
  }
  if (state === 'alert') {
    console.error(`\nALERT  $${total.toFixed(2)}/month projected — ${
      Math.round((total / BUDGET) * 100)}% of the $${BUDGET.toFixed(2)} budget, at or past the `
      + `${Math.round(ALERT_FRACTION * 100)}% threshold. Not over yet. Run with --contain-plan.`);
    process.exit(EXIT_ALERT);
  }
  console.log(`\nOK  $${total.toFixed(2)}/month projected, ${
    Math.round((total / BUDGET) * 100)}% of the $${BUDGET.toFixed(2)} budget, below the `
    + `${Math.round(ALERT_FRACTION * 100)}% alert threshold.`);
  process.exit(0);
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.message ? e.message : e}\n`);
  process.exit(2);
});
