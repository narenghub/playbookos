// ── A ZERO MUST NEVER STAND IN FOR "WE NEVER BUILT IT" ──────────────────────
//
//   node --test src/lib/office/briefing.test.js
//
// Owner directive 2026-12-09 §7, and the reason this module exists at all: the founder has been
// handed numbers all week that described code rather than business. The property under test is not
// that the briefing counts correctly — it is that four different situations stay distinguishable:
//
//   counted      the table exists, the query ran, this is what is in it
//   absent       there is no such table; the capability does not exist
//   unreadable   the table exists and the query failed; the number is unknown
//   not surfaced deliberately not read here
//
// "No orders" and "we never built orders" are the same zero and completely different facts to
// somebody deciding whether to activate production. Every test below is about keeping them apart.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

const B = require('./briefing');

const CTX = Object.freeze({ companyId: 'co-1' });

const pgError = (code) => { const e = new Error(`pg ${code}`); e.code = code; return e; };

// ── THE CLASSIFIER ──────────────────────────────────────────────────────────

test('a missing table is ABSENT, never zero', async () => {
  const r = await B.count(async () => { throw pgError('42P01'); }, 'SELECT 1');
  assert.equal(r.state, 'absent');
  assert.equal(r.value, undefined, 'an absent capability must carry no number at all');
  assert.match(r.detail, /does not exist yet/);
});

test('a missing column is ABSENT and says which', async () => {
  const e = pgError('42703');
  e.message = 'column "revenue" does not exist';
  const r = await B.count(async () => { throw e; }, 'SELECT 1');
  assert.equal(r.state, 'absent');
  assert.match(r.detail, /revenue/);
});

test('any other failure is UNREADABLE, never zero and never absent', async () => {
  for (const err of [new Error('connection terminated'), pgError('57014'), pgError('42501')]) {
    const r = await B.count(async () => { throw err; }, 'SELECT 1');
    assert.equal(r.state, 'unreadable', `${err.code || 'no code'} must be unreadable`);
    assert.equal(r.value, undefined);
  }
});

test('a query that returns nothing countable is UNREADABLE, not zero', async () => {
  for (const rows of [[], [{}], [{ n: null }], [{ n: 'not a number' }]]) {
    const r = await B.count(async () => ({ rows }), 'SELECT 1');
    assert.equal(r.state, 'unreadable', `${JSON.stringify(rows)} must not read as 0`);
  }
});

test('a real zero IS a zero', async () => {
  const r = await B.count(async () => ({ rows: [{ n: 0 }] }), 'SELECT 1');
  assert.equal(r.state, 'counted');
  assert.equal(r.value, 0, 'an empty table is a measured fact and must be reported as one');
});

// ── THE ENVIRONMENT IS READ, NOT GUESSED ────────────────────────────────────

test('the environment label never guesses production', () => {
  const unknown = B.environmentLabel({});
  assert.equal(unknown.name, 'unknown');
  assert.equal(unknown.on_platform, false);
  assert.ok(!/production/i.test(JSON.stringify(unknown)),
    'a briefing that cannot read its environment must not imply production');

  assert.equal(B.environmentLabel({ RAILWAY_ENVIRONMENT_NAME: 'staging' }).name, 'staging');
  assert.equal(B.environmentLabel({ RAILWAY_ENVIRONMENT_NAME: 'production' }).name, 'production');
  assert.equal(B.environmentLabel({ RAILWAY_ENVIRONMENT: 'staging' }).name, 'staging');
});

// ── THE RENDERING ───────────────────────────────────────────────────────────

test('the rendering spells out absent and unknown rather than printing a number', () => {
  const text = B.renderBriefing({
    ok: true, generated_at: 'now', environment: { name: 'staging', on_platform: true },
    employees_operated: 1, employees: [],
    tasks: { completed: { state: 'counted', value: 3 }, completed_today: { state: 'counted', value: 3 }, in_progress: { state: 'counted', value: 0 }, needs_resolution: { state: 'counted', value: 0 } },
    business: {
      orders: { state: 'absent', detail: 'no such table — this capability does not exist yet' },
      revenue_usd: { state: 'absent', detail: 'lives in ABIOZEN commerce' },
      campaigns_prepared: { state: 'unreadable', detail: 'connection terminated' },
      prospects_worked: { state: 'counted', value: 0 },
    },
    expenditure: { aggregate_ceiling_usd: 20, measured_today_usd: 0 },
    needs_founder: { open_exceptions: { state: 'counted', value: 0 }, pending_approvals: { state: 'counted', value: 2 }, unresolved_work: { state: 'counted', value: 0 } },
  });
  assert.match(text, /orders\s+NOT BUILT/);
  assert.match(text, /revenue\s+NOT BUILT/);
  assert.match(text, /campaigns prepared\s+UNKNOWN/);
  assert.match(text, /prospects worked\s+0/, 'a measured zero still shows as 0');
  assert.ok(!/orders\s+0/.test(text), 'an absent capability must never render as 0');
});

test('an unreadable environment is flagged in the rendering', () => {
  const text = B.renderBriefing({
    ok: true, generated_at: 'now', environment: { name: 'unknown', on_platform: false },
    employees_operated: 0, employees: [], tasks: {}, business: {},
    expenditure: { aggregate_ceiling_usd: 20 },
    needs_founder: {},
  });
  assert.match(text, /environment could not be read/);
});

// ── ASSEMBLY ────────────────────────────────────────────────────────────────

test('buildBriefing refuses without a query rather than throwing', async () => {
  const r = await B.buildBriefing(CTX, { deps: {} });
  assert.equal(r.ok, false);
  assert.equal(r.refusal, 'no_query');
});

test('a database that fails every query produces a briefing of UNKNOWNS, not of zeros', async () => {
  const deps = { query: async () => { throw new Error('the database is gone'); } };
  const r = await B.buildBriefing(CTX, { deps });
  assert.equal(r.ok, true, 'the briefing itself must still render — that is how the outage is seen');
  const flat = JSON.stringify(r);
  assert.ok(/unreadable/.test(flat), 'a total outage must be visible as unreadable');
  assert.equal(r.tasks.completed.state, 'unreadable');
  assert.equal(r.tasks.completed.value, undefined, 'no number may be invented for an unknown');
});

test('the briefing names its data class and its environment up front', async () => {
  const deps = { query: async () => ({ rows: [{ n: 0 }] }) };
  const r = await B.buildBriefing(CTX, { deps, env: { RAILWAY_ENVIRONMENT_NAME: 'staging' } });
  assert.equal(r.environment.name, 'staging');
  assert.match(r.data_class, /actual/);
  assert.match(r.data_class, /nothing here is a fixture/);
});

test('prospects discovered and revenue are reported ABSENT, because neither is recorded anywhere', async () => {
  const deps = { query: async () => ({ rows: [{ n: 0 }] }) };
  const r = await B.buildBriefing(CTX, { deps });
  assert.equal(r.business.prospects_discovered.state, 'absent');
  assert.equal(r.business.revenue_usd.state, 'absent');
  assert.equal(r.business.qualified_leads.state, 'absent');
  // And the thing that IS recorded is counted, so the absences above are not a blanket excuse.
  assert.equal(r.business.prospects_worked.state, 'counted');
});

// ── K1: NO KERNEL TABLE IN THIS MODULE'S SQL ────────────────────────────────
//
// check-office-scope-discipline.js enforces this across the repository. Asserting it here too
// names the property at the place it would be broken, and costs nothing.
test('the briefing reaches kernel tables only through the accessor', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, 'briefing.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  for (const t of ['objectives', 'office_cost_ledger', 'office_approvals', 'office_exceptions', 'office_outcomes']) {
    assert.ok(!new RegExp(`(FROM|JOIN|INTO|UPDATE)\\s+${t}\\b`, 'i').test(code),
      `${t} is a kernel table and must be reached through office/scope.js, not named in SQL here`);
  }
  assert.match(code, /scope\.spendToday/, 'spend must come from the accessor');
  assert.match(code, /scope\.listOpenExceptions/, 'exceptions must come from the accessor');
});
