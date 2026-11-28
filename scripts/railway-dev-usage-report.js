#!/usr/bin/env node
// ── WHAT THE DEVELOPMENT PROJECT IS ACTUALLY COSTING ────────────────────────
//
//   RAILWAY_TOKEN=<project token> node scripts/railway-dev-usage-report.js \
//     [--hours 24] [--budget 10] [--json]
//
//   exit 0 = inside budget · 1 = projected spend exceeds --budget · 2 = refused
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
const ENVIRONMENT = arg('environment', '8853dbfa-8807-4d0a-88e2-c0d44b1f8daa');
const HOURS = Math.max(1, Number.parseInt(arg('hours', '24'), 10) || 24);
const BUDGET = Number.parseFloat(arg('budget', '10')) || 10;
const AS_JSON = argv.includes('--json');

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
  query($id:String!){ project(id:$id){ name services{ edges{ node{ id name } } } } }`;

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

  const end = new Date();
  const start = new Date(end.getTime() - HOURS * 3600 * 1000);
  const m = await graphql({
    query: METRICS_QUERY,
    variables: {
      p: PROJECT, e: ENVIRONMENT,
      s: start.toISOString(), en: end.toISOString(),
    },
  });
  if (m.errors) {
    process.stderr.write(`REFUSED  metrics could not be read: ${JSON.stringify(m.errors).slice(0, 200)}\n`);
    process.exit(2);
  }

  const per = new Map();
  for (const row of m.data.metrics) {
    const sid = (row.tags || {}).serviceId;
    if (!sid || !names.has(sid)) continue;      // deleted services are excluded by name lookup
    const vals = (row.values || []).map((v) => v.value).filter((v) => v !== null && v !== undefined);
    if (!vals.length) continue;
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const rec = per.get(sid) || { service: names.get(sid), cost: 0, parts: {} };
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
    per.set(sid, rec);
  }

  // Ceilings, for contrast. A service with no override reports the PLAN maximum, which is what
  // "uncapped" looks like and is worth naming rather than printing as a number nobody reads.
  for (const [sid, rec] of per) {
    const l = await graphql({ query: LIMITS_QUERY, variables: { e: ENVIRONMENT, s: sid } });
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

  if (AS_JSON) {
    console.log(JSON.stringify({
      project: proj.data.project.name, windowHours: HOURS, budget: BUDGET,
      projectedMonthlyUsd: Number(total.toFixed(2)),
      worstCaseMonthlyUsd: Number(ceilingTotal.toFixed(2)),
      uncapped, services: rows, rates: RATES,
      withinBudget: total <= BUDGET,
    }, null, 2));
  } else {
    console.log(`\n══ ${proj.data.project.name} — usage over the last ${HOURS}h ══\n`);
    for (const r of rows) {
      console.log(`  ${r.service.padEnd(22)} $${r.cost.toFixed(2)}/mo`
        + `${r.limit ? `   cap ${r.limit}${r.capped ? '' : '  ← UNCAPPED (plan maximum)'}` : ''}`);
      for (const [k, v] of Object.entries(r.parts)) {
        console.log(`      ${k.padEnd(20)} ${v.toFixed(4)}`);
      }
    }
    console.log('');
    console.log(`  PROJECTED  $${total.toFixed(2)} / month at this rate   (budget $${BUDGET.toFixed(2)})`);
    console.log(`  WORST CASE $${ceilingTotal.toFixed(2)} / month if every service saturated its cap`);
    if (uncapped.length) {
      console.log(`  UNCAPPED   ${uncapped.join(', ')} — these report the plan maximum, so their`);
      console.log('             worst case is bounded by nothing this project controls');
    }
    console.log('');
    console.log('  A ceiling is not a cost: Railway bills actual usage. The verdict below is on the');
    console.log('  projection, because that is what the invoice will say.');
  }

  if (total > BUDGET) {
    console.error(`\nOVER BUDGET  $${total.toFixed(2)}/month projected against $${BUDGET.toFixed(2)}.`);
    process.exit(1);
  }
  console.log(`\nOK  $${total.toFixed(2)}/month projected, inside the $${BUDGET.toFixed(2)} budget.`);
  process.exit(0);
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.message ? e.message : e}\n`);
  process.exit(2);
});
