'use strict';

// The Commercial Manager must keep working while external communication is on HOLD, must still obey a
// stop aimed at IT, and must work the company it is mapped to when a second company is active.
//
// Production, 2026-12-23: its last real shift was 2026-12-19 01:13 UTC. First ambiguous_company, then
// the company HOLD of 2026-12-21, refused every shift since.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const autonomy = require('../autonomy');
const { withAlerts } = require('../cron-alerts');
const { resolveCompanyForAgent } = require('./financial-ownership');
const CM = require('./commercial-manager');

const JOB = 'abiozen-commercial-manager-shift';
const SCOPES = autonomy.scopesForCron(JOB);

// The REAL matchStop decides here; only the table read is replaced.
async function runs(stops) {
  let ran = 0;
  const refused = [];
  await withAlerts(JOB, async () => { ran += 1; }, {
    heartbeats: { beat: async () => {} },
    health: { recordStopped: async () => {}, recordStart: async () => {}, recordSuccess: async () => {}, recordFailure: async () => {} },
    autonomy: {
      checkStopped: async (scopes, { consequential }) => autonomy.matchStop(stops, scopes, consequential),
      recordRefusal: (r) => refused.push(r),
    },
  })();
  return { ran, refused };
}

test('a company hold on external communication does not stop a job that cannot communicate', async () => {
  assert.equal(SCOPES.company, 'abiozen'); // otherwise this passes for the wrong reason
  const r = await runs([{ scope_type: 'company', scope_key: 'abiozen', reason: 'communication HOLD' }]);
  assert.equal(r.ran, 1);
});

test('the same hold still stops every job that drafts, sends or spends', async () => {
  for (const name of ['inquiry-triage-15m', 'hourly-17-sales-replies', 'hourly-45-inquiry-poll',
    'abiozen-demand-pipeline', 'daily-9cst-inquiry-agent']) {
    const stop = autonomy.matchStop([{ scope_type: 'company', scope_key: 'abiozen', reason: 'HOLD' }],
      autonomy.scopesForCron(name), true);
    assert.ok(stop, `${name} must stay held`);
  }
});

test('a stop aimed at this employee, or at everything, still ends the shift', async () => {
  let t = Date.now();
  const ask = async (scope_type, scope_key) => CM.stopAffecting({
    query: async () => ({ rows: [{ scope_type, scope_key, reason: 'operator stop' }] }),
    now: () => (t += 1e9), // past every snapshot TTL, so each case reads its own row
  });
  assert.ok(await ask('agent', CM.AGENT), 'agent stop');
  assert.ok(await ask('workflow', CM.WORKFLOW), 'workflow stop');
  assert.ok(await ask('global', ''), 'global stop');
  assert.equal(await ask('company', 'abiozen'), null, 'a communication hold is not a stop on reading');
  const broken = await CM.stopAffecting({ query: async () => { throw new Error('db down'); }, now: () => (t += 1e9) });
  assert.equal(broken && broken.unknown, true, 'an unreadable kill state refuses the shift');
});

test('with two active companies, the mapping decides; without one it still refuses', async () => {
  const two = async (sql) => (/agent_company_assignments/.test(sql)
    ? { rows: [{ company_id: 'co-a', status: 'active' }] } : { rows: [{ id: 'co-a' }, { id: 'co-b' }] });
  assert.deepEqual(await resolveCompanyForAgent(CM.AGENT, { query: two }),
    { companyId: 'co-a', basis: 'explicit_mapping' });
  const none = async (sql) => (/agent_company_assignments/.test(sql)
    ? { rows: [] } : { rows: [{ id: 'co-a' }, { id: 'co-b' }] });
  assert.equal((await resolveCompanyForAgent(CM.AGENT, { query: none })).refusal, 'ambiguous_company');
});

test('the shift resolves its company through the mapping', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../../server.js'), 'utf8');
  const block = src.slice(src.indexOf(`withAlerts('${JOB}'`)).slice(0, 1600);
  assert.match(block, /resolveCompanyForAgent\(CM\.AGENT, \{ query \}\)/);
  assert.doesNotMatch(block, /= await CM\.resolveSoleCompanyForAgent/);
});
