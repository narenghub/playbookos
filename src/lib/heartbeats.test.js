'use strict';
// node --test src/lib/heartbeats.test.js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const H = require('./heartbeats');

test('previousFire: quarter-hour UTC schedule', () => {
  const f = H.previousFire('3,18,33,48 * * * *', null, new Date('2026-12-05T02:40:30Z'));
  assert.equal(f.toISOString(), '2026-12-05T02:33:00.000Z');
});

test('previousFire: Chicago weekday 9:00 resolves across DST-free December (UTC-6)', () => {
  // Saturday 5 Dec 10:00 Chicago -> the previous weekday 9:00 is Friday 4 Dec 09:00 CST = 15:00Z.
  const f = H.previousFire('0 9 * * 1-5', 'America/Chicago', new Date('2026-12-05T16:00:00Z'));
  assert.equal(f.toISOString(), '2026-12-04T15:00:00.000Z');
});

test('previousFire: weekly Monday job looks back across days', () => {
  const f = H.previousFire('0 8 * * 1', null, new Date('2026-12-05T02:00:00Z'));   // Sat
  assert.equal(f.toISOString(), '2026-11-30T08:00:00.000Z');
});

function fakeDb(rows = {}) {
  const hb = new Map(Object.entries(rows));
  const deliveries = [];
  return {
    hb, deliveries,
    query: async (sql, p) => {
      if (/SELECT name, last_started_at/.test(sql)) return { rows: [...hb.entries()].map(([name, r]) => ({ name, ...r })) };
      if (/INSERT INTO job_heartbeats \(name, schedule, tz, last_missed_slot\)/.test(sql)) { hb.set(p[0], { ...(hb.get(p[0]) || {}), last_missed_slot: p[3] }); return { rows: [] }; }
      if (/FROM alert_deliveries/.test(sql)) return { rows: [{ n: deliveries.filter((d) => !d.ok).length }] };
      if (/INSERT INTO alert_deliveries/.test(sql)) { deliveries.push({ subject: p[0], ok: p[1] }); return { rows: [] }; }
      return { rows: [], rowCount: 1 };
    },
  };
}

test('MISSED RUN: a job that never started for its slot alerts once, not every watchdog pass', async () => {
  H._reset();
  H.register('inquiry-triage-15m', '3,18,33,48 * * * *');
  const db = fakeDb({ 'inquiry-triage-15m': { last_started_at: new Date('2026-12-05T01:48:02Z') } });
  const sent = [];
  const alert = async (name) => sent.push(name);
  const now = new Date('2026-12-05T02:41:00Z');                 // slots 02:03, 02:18, 02:33 all missed
  const r1 = await H.watchdog({ now, alert, env: { ALERT_EMAIL: 'x@y' } }, db);
  assert.equal(r1.missed.length, 1);
  assert.match(sent[0], /MISSED/);
  const r2 = await H.watchdog({ now, alert, env: { ALERT_EMAIL: 'x@y' } }, db);
  assert.equal(r2.missed.length, 0, 'same slot is not alerted twice');
  assert.equal(sent.length, 1);
});

test('NO FALSE ALARM: a job that started for its slot is fine; the grace period covers a slow start', async () => {
  H._reset();
  H.register('inquiry-triage-15m', '3,18,33,48 * * * *');
  const db = fakeDb({ 'inquiry-triage-15m': { last_started_at: new Date('2026-12-05T02:33:04Z') } });
  const r = await H.watchdog({ now: new Date('2026-12-05T02:41:00Z'), alert: async () => { throw new Error('no'); }, env: { ALERT_EMAIL: 'x' } }, db);
  assert.equal(r.missed.length, 0);
  const r2 = await H.watchdog({ now: new Date('2026-12-05T02:36:00Z'), alert: async () => { throw new Error('no'); }, env: { ALERT_EMAIL: 'x' } },
    fakeDb({ 'inquiry-triage-15m': { last_started_at: new Date('2026-12-05T02:18:05Z') } }));
  assert.equal(r2.missed.length, 0, '02:33 slot is still inside the 5-minute grace at 02:36');
});

test('A JOB WITH NO RECORD AT ALL is missed (never started since deploy)', async () => {
  H._reset();
  H.register('hourly-send-reconciliation', '41 * * * *');
  const r = await H.watchdog({ now: new Date('2026-12-05T03:00:00Z'), alert: async () => {}, env: { ALERT_EMAIL: 'x' } }, fakeDb({}));
  assert.equal(r.missed.length, 1);
});

test('ALERT CHANNEL: no recipient, or a failed delivery in 24h, is reported degraded', async () => {
  H._reset();
  const db = fakeDb({});
  db.deliveries.push({ ok: false });
  const r = await H.watchdog({ now: new Date(), alert: async () => {}, env: {} }, db);
  assert.equal(r.channel.recipient, false);
  assert.equal(r.channel.failures24h, 1);
});

test('withAlerts records start AND finish heartbeats, including for a failing job', async () => {
  const { withAlerts } = require('./cron-alerts');
  const beats = [];
  const deps = {
    heartbeats: { beat: async (n, ph, ok) => beats.push(`${n}:${ph}:${ok}`) },
    autonomy: { checkStopped: async () => null, recordRefusal: () => {} },
  };
  await withAlerts('job-a', async () => {}, deps)();
  const prev = process.env.ALERT_EMAIL; delete process.env.ALERT_EMAIL; delete process.env.ADMIN_EMAIL;
  await withAlerts('job-b', async () => { throw new Error('boom'); }, deps)();
  if (prev) process.env.ALERT_EMAIL = prev;
  assert.deepEqual(beats, ['job-a:start:undefined', 'job-a:finish:true', 'job-b:start:undefined', 'job-b:finish:false']);
});

test('withAlerts records a start even when the kill switch stops the job (a stop is not a missed run)', async () => {
  const { withAlerts } = require('./cron-alerts');
  const beats = [];
  const deps = {
    heartbeats: { beat: async (n, ph) => beats.push(`${n}:${ph}`) },
    autonomy: { checkStopped: async () => ({ scope_type: 'workflow', reason: 'operator stop' }), recordRefusal: () => {} },
  };
  let ran = false;
  await withAlerts('job-c', async () => { ran = true; }, deps)();
  assert.equal(ran, false);
  assert.deepEqual(beats, ['job-c:start']);
});

test('monitoredCron registers every schedule with its timezone, without touching call sites', () => {
  H._reset();
  const scheduled = [];
  const cron = H.monitoredCron({ schedule: (e, f, o) => scheduled.push([e, o]) });
  const fn = async () => {}; fn.cronName = 'daily-9cst-x';
  cron.schedule('0 9 * * *', fn, { timezone: 'America/Chicago' });
  assert.deepEqual(H.registry.get('daily-9cst-x'), { expr: '0 9 * * *', tz: 'America/Chicago' });
  assert.equal(scheduled.length, 1);
});
