// HEARTBEATS, MISSED EXECUTIONS AND ALERT-DELIVERY MONITORING (requirements C13).
//
// withAlerts already alerts when a job FAILS. Nothing alerted when a job did not run at all — a
// crashed scheduler, a process that never started its crons, a deploy that dropped a schedule —
// and nothing noticed when the alert email itself failed to send. This module closes both:
//
//   register(name, expr, tz)  every cron.schedule call records the job's schedule (server.js wraps
//                             node-cron once); no job has to opt in
//   beat(name, phase, ok)     withAlerts records start and finish of every run, durably
//   watchdog()                for each registered job, the most recent slot its schedule says should
//                             have fired (plus a grace period) must have a recorded start at or after
//                             it; otherwise one alert per missed slot. It also reports the alert
//                             channel: no recipient configured, or a delivery failure in the last 24 h.
//
// Never throws to a caller. Heartbeat writes are best-effort: a database outage must not stop the
// jobs it is observing (the kill switch, not this, is the fail-closed control).
'use strict';

const DDL = `
CREATE TABLE IF NOT EXISTS job_heartbeats (
  name               TEXT PRIMARY KEY,
  schedule           TEXT,
  tz                 TEXT,
  last_started_at    TIMESTAMPTZ,
  last_finished_at   TIMESTAMPTZ,
  last_ok            BOOLEAN,
  last_missed_slot   TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS alert_deliveries (
  id      BIGSERIAL PRIMARY KEY,
  at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  subject TEXT NOT NULL,
  ok      BOOLEAN NOT NULL,
  error   TEXT
);
CREATE INDEX IF NOT EXISTS alert_deliveries_at ON alert_deliveries (at);
`;

const registry = new Map();             // name -> { expr, tz }
const GRACE_MS = 5 * 60 * 1000;

function register(name, expr, tz = null) { if (name) registry.set(name, { expr, tz: tz || null }); }

// ── a small cron matcher: five fields; *, lists, ranges, steps ────────────────────────────────
function field(spec, min, max) {
  const out = new Set();
  for (const part of String(spec).split(',')) {
    const [range, stepS] = part.split('/');
    const step = stepS ? Number(stepS) : 1;
    let lo = min, hi = max;
    if (range !== '*') { const [a, b] = range.split('-').map(Number); lo = a; hi = Number.isFinite(b) ? b : (stepS ? max : a); }
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}
function parse(expr) {
  const [m, h, dom, mon, dow] = String(expr).trim().split(/\s+/);
  return { m: field(m, 0, 59), h: field(h, 0, 23), dom: field(dom, 1, 31), mon: field(mon, 1, 12),
    dow: new Set([...field(dow, 0, 7)].map((d) => d % 7)), domStar: dom === '*', dowStar: dow === '*' };
}
function localParts(d, tz) {
  if (!tz) return { m: d.getUTCMinutes(), h: d.getUTCHours(), dom: d.getUTCDate(), mon: d.getUTCMonth() + 1, dow: d.getUTCDay() };
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', minute: 'numeric', hour: 'numeric', day: 'numeric', month: 'numeric', weekday: 'short' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return { m: +p.minute, h: +p.hour, dom: +p.day, mon: +p.month, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) };
}
function matches(c, x) {
  if (!c.m.has(x.m) || !c.h.has(x.h) || !c.mon.has(x.mon)) return false;
  // Standard cron: when both day fields are restricted, either may match.
  if (!c.domStar && !c.dowStar) return c.dom.has(x.dom) || c.dow.has(x.dow);
  return c.dom.has(x.dom) && c.dow.has(x.dow);
}
/** The most recent minute at or before `at` that the schedule fires on (searching back 8 days). */
function previousFire(expr, tz, at) {
  const c = parse(expr);
  const t = new Date(Math.floor(at.getTime() / 60000) * 60000);
  for (let i = 0; i < 8 * 24 * 60; i++) {
    if (matches(c, localParts(t, tz))) return new Date(t);
    t.setTime(t.getTime() - 60000);
  }
  return null;
}

// ── durable records ─────────────────────────────────────────────────────────────────────────────
function q(deps) { return (deps && deps.query) || require('./db').query; }

async function beat(name, phase, ok = null, deps = {}) {
  try {
    const r = registry.get(name) || {};
    if (phase === 'start') {
      await q(deps)(`INSERT INTO job_heartbeats (name, schedule, tz, last_started_at, updated_at) VALUES ($1, $2, $3, NOW(), NOW())
        ON CONFLICT (name) DO UPDATE SET last_started_at = NOW(), schedule = EXCLUDED.schedule, tz = EXCLUDED.tz, updated_at = NOW()`,
      [name, r.expr || null, r.tz || null]);
    } else {
      await q(deps)(`UPDATE job_heartbeats SET last_finished_at = NOW(), last_ok = $2, updated_at = NOW() WHERE name = $1`, [name, !!ok]);
    }
  } catch (e) { console.warn(`[HEARTBEAT] ${name} ${phase} not recorded: ${e.message}`); }
}

async function recordDelivery(subject, ok, error = null, deps = {}) {
  try { await q(deps)(`INSERT INTO alert_deliveries (subject, ok, error) VALUES ($1, $2, $3)`, [String(subject).slice(0, 200), !!ok, error ? String(error).slice(0, 500) : null]); }
  catch (e) { console.warn(`[HEARTBEAT] alert delivery not recorded: ${e.message}`); }
}

/**
 * Check every registered job. Returns { missed: [...], channel: {...} } and alerts once per missed
 * slot. `alert(name, err)` defaults to sendCronAlert; `now` is injectable for tests.
 */
async function watchdog({ now = new Date(), alert, env = process.env } = {}, deps = {}) {
  const out = { checked: 0, missed: [], channel: { recipient: !!(env.ALERT_EMAIL || env.ADMIN_EMAIL), failures24h: null } };
  try {
    const rows = new Map((await q(deps)(`SELECT name, last_started_at, last_missed_slot FROM job_heartbeats`)).rows.map((r) => [r.name, r]));
    for (const [name, { expr, tz }] of registry) {
      if (name === 'heartbeat-watchdog') continue;
      out.checked += 1;
      const due = previousFire(expr, tz, new Date(now.getTime() - GRACE_MS));
      if (!due) continue;
      const row = rows.get(name);
      const started = row && row.last_started_at ? new Date(row.last_started_at) : null;
      if (started && started.getTime() >= due.getTime() - 60000) continue;           // ran for that slot
      if (row && row.last_missed_slot && new Date(row.last_missed_slot).getTime() === due.getTime()) continue; // already alerted
      out.missed.push({ name, slot: due.toISOString(), last_started: started ? started.toISOString() : null });
      await q(deps)(`INSERT INTO job_heartbeats (name, schedule, tz, last_missed_slot) VALUES ($1, $2, $3, $4)
        ON CONFLICT (name) DO UPDATE SET last_missed_slot = $4, updated_at = NOW()`, [name, expr, tz, due]);
    }
    out.channel.failures24h = (await q(deps)(`SELECT count(*)::int n FROM alert_deliveries WHERE NOT ok AND at > NOW() - INTERVAL '24 hours'`)).rows[0].n;
  } catch (e) {
    out.error = e.message;
  }
  const send = alert || require('./cron-alerts').sendCronAlert;
  for (const m of out.missed) {
    try { await send(`${m.name} (MISSED — no run for the ${m.slot} slot)`, new Error(`Scheduled job did not start. Last start: ${m.last_started || 'never recorded'}.`)); }
    catch (e) { console.error(`[WATCHDOG] alert for missed ${m.name} failed: ${e.message}`); }
  }
  if (!out.channel.recipient || out.channel.failures24h) {
    // The alert channel itself is degraded: say so where an operator will see it even if email is down.
    console.error(`[WATCHDOG] ALERT CHANNEL DEGRADED — recipient configured: ${out.channel.recipient}; failed deliveries (24h): ${out.channel.failures24h}`);
  }
  if (out.error) console.error(`[WATCHDOG] could not read heartbeats: ${out.error}`);
  return out;
}

/** Wrap node-cron so every schedule is registered, with no change at the 42 call sites. */
function monitoredCron(cron) {
  return { ...cron, schedule(expr, fn, opts = {}) { register(fn && fn.cronName, expr, opts.timezone); return cron.schedule(expr, fn, opts); } };
}

function _reset() { registry.clear(); }

module.exports = { DDL, register, beat, recordDelivery, watchdog, monitoredCron, previousFire, parse, registry, _reset };
