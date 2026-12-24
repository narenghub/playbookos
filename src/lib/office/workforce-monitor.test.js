'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { workforce, render, AGENT_JOBS } = require('./workforce-monitor');
const { EXPECTED_INTERVAL_MINUTES } = require('../workflow-health');

const ctx = Object.freeze({ companyId: 'co-1' });
const now = Date.parse('2026-12-23T18:00:00Z');
const world = (health, n = 0) => async (sql) => ({ rows: /workflow_health/.test(sql) ? health : /FROM payments/.test(sql) ? [] : [{ n }] });

test('every job named here is a job the scheduler knows', () => {
  for (const j of Object.values(AGENT_JOBS).flat()) assert.ok(EXPECTED_INTERVAL_MINUTES[j], j);
});
test('a stopped agent reads as stopped, with the reason, and never as healthy', async () => {
  const w = await workforce(ctx, { now, query: world([
    { workflow: 'inquiry-triage-15m', last_outcome: 'stopped', last_detail: 'company:abiozen on hold', last_success_at: '2026-12-21T19:00:00Z' },
    { workflow: 'hourly-45-inquiry-poll', last_outcome: 'success', last_success_at: '2026-12-23T17:45:00Z' }]) });
  const a = w.agents.find((x) => x.agent === 'Inquiry');
  assert.equal(a.state, 'partly working');
  assert.match(render(w), /inquiry-triage-15m: stopped \(company:abiozen on hold\)/);
  assert.equal(w.agents.find((x) => x.agent === 'Finance').state, 'not working');
});
test('a job past twice its cadence is late', async () => {
  const w = await workforce(ctx, { now, query: world([{ workflow: 'hourly-45-inquiry-poll', last_outcome: 'success', last_success_at: '2026-12-23T15:45:00Z' }]) });
  assert.equal(w.agents.find((x) => x.agent === 'Inquiry').jobs[1].state, 'late');
});
test('an unreadable figure is never a zero, and no conversion is invented', async () => {
  const w = await workforce(ctx, { now, query: async () => { throw Object.assign(new Error('down'), { code: 'X' }); } });
  assert.equal(w.commercial.cash_collected_usd.state, 'unreadable');
  assert.equal(w.commercial.contribution_profit_usd.state, 'unreadable');
  assert.match(render(w), /UNKNOWN/);
  const z = await workforce(ctx, { now, query: world([]) });
  assert.equal(z.commercial.conversion_pct.state, 'none');
  assert.equal(z.commercial.contribution_profit_usd.value, 0);
});
