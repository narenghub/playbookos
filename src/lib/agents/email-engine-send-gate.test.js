// node --test src/lib/agents/email-engine-send-gate.test.js
//
// P0, 2026-12-13: Apollo sequences reached Apollo without consulting the sending gate, and
// approving a campaign published it in the same request. Apollo then emails the enrolled contacts
// on its own schedule. These tests hold the road shut:
//
//   1. no Apollo write is made unless email-gate allows it — not one request;
//   2. the REAL gate refuses an Apollo send that has no released approval, even with no stop in force;
//   3. approving a campaign's content does not publish it;
//   4. no other file in src/ may call Apollo's sending endpoints.
'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test';
const EE = require('./email-engine');
const { assertSendAllowed } = require('../email-gate');

const PAYLOAD = { name: 'X — S1 — Week of 2026-12-14 — Test A/B', emailer_steps: [{ position: 1, wait_days: 0, subject: 's', body_html: '<p>b</p>' }] };

function countingFetch() {
  const calls = [];
  const fn = async (url, opts) => { calls.push({ url, method: (opts && opts.method) || 'GET' }); return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }; };
  fn.calls = calls;
  return fn;
}

// The real email-gate, with its two external reads stubbed: no stop in force, and no approval.
const realGateNoStopNoApproval = {
  autonomy: { checkStopped: async () => null, recordRefusal: () => {} },
  scope: { verifyReleasedApprovalForDigest: async () => ({ ok: false, reason: 'no_approval', detail: 'none presented' }) },
};

test('publish: a refusing gate means Apollo is never called', async () => {
  const f = countingFetch();
  const r = await EE.publishSequenceToApollo(PAYLOAD, 'key', { fetchFn: f, deps: { gate: async () => ({ allowed: false, reason: 'STOPPED_BY_POLICY: global' }) } });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.refused, true);
  assert.strictEqual(f.calls.length, 0, 'no request may reach Apollo');
});

test('publish: the REAL gate refuses with no stop in force, because the audience is external and unapproved', async () => {
  const f = countingFetch();
  const r = await EE.publishSequenceToApollo(PAYLOAD, 'key', { fetchFn: f, deps: { gateDeps: realGateNoStopNoApproval } });
  assert.strictEqual(r.refused, true, JSON.stringify(r));
  assert.match(r.detail, /EXTERNAL_WITHOUT_APPROVAL/);
  assert.strictEqual(f.calls.length, 0);
});

test('publish: the REAL gate honours a stop on the apollo-sequence workflow', async () => {
  const f = countingFetch();
  const seen = [];
  const r = await EE.publishSequenceToApollo(PAYLOAD, 'key', { fetchFn: f, deps: { gateDeps: {
    ...realGateNoStopNoApproval,
    autonomy: { recordRefusal: () => {}, checkStopped: async (scope) => { seen.push(scope); return scope.workflow === 'apollo-sequence' ? { scope_type: 'workflow', scope_key: 'apollo-sequence', reason: 'hold' } : null; } },
  } } });
  assert.strictEqual(r.refused, true);
  assert.match(r.detail, /STOPPED_BY_POLICY: workflow:apollo-sequence/);
  assert.strictEqual(seen[0].capability, 'email.send');
  assert.strictEqual(f.calls.length, 0);
});

test('publish: the gate is asked about an external send on the apollo-sequence workflow', async () => {
  let asked = null;
  await EE.publishSequenceToApollo(PAYLOAD, 'key', { fetchFn: countingFetch(), deps: { gate: async (a) => { asked = a; return { allowed: false, reason: 'x' }; } } });
  assert.strictEqual(asked.capability, 'email.send');
  assert.strictEqual(asked.workflow, EE.APOLLO_WORKFLOW);
  assert.ok(asked.to.includes(EE.APOLLO_AUDIENCE));
});

test('publish: a gate that throws is a refusal, not a send', async () => {
  const f = countingFetch();
  const r = await EE.publishSequenceToApollo(PAYLOAD, 'key', { fetchFn: f, deps: { gate: async () => { throw new Error('db down'); } } });
  assert.strictEqual(r.refused, true);
  assert.strictEqual(f.calls.length, 0);
});

test('publish: only an ALLOWING gate lets the first Apollo request through', async () => {
  const f = countingFetch();
  await EE.publishSequenceToApollo(PAYLOAD, 'key', { fetchFn: f, deps: { gate: async () => ({ allowed: true }) } });
  assert.ok(f.calls.length > 0, 'the control is not vacuous: an allowed send does call Apollo');
});

test('enrollment: a refusing gate means no Apollo request at all', async () => {
  process.env.APOLLO_CONTACTS_S1 = 'c1,c2';
  const label = Object.keys(EE.SEGMENT_APOLLO_LABEL).find((k) => EE.SEGMENT_APOLLO_LABEL[k] === 'S1');
  const f = countingFetch();
  const r = await EE.addSequenceContacts('seq1', label, 'key', f, { deps: { gateDeps: realGateNoStopNoApproval } });
  assert.strictEqual(r.refused, true, JSON.stringify(r));
  assert.strictEqual(r.added, 0);
  assert.strictEqual(f.calls.length, 0);
});

test('the real gate itself: an unparseable audience is external and needs an approval', async () => {
  const r = await assertSendAllowed({ capability: 'email.send', workflow: 'apollo-sequence', to: [EE.APOLLO_AUDIENCE] }, realGateNoStopNoApproval);
  assert.strictEqual(r.allowed, false);
});

const ROOT = path.join(__dirname, '..', '..', '..');
const ROUTES = fs.readFileSync(path.join(ROOT, 'src/api/routes.js'), 'utf8');
function blockOf(src, start) {
  const i = src.indexOf(start);
  assert.ok(i >= 0, `not found: ${start}`);
  const j = src.indexOf('\nrouter.', i + start.length);
  return src.slice(i, j < 0 ? undefined : j);
}

test('approving a campaign does not publish it', () => {
  const b = blockOf(ROUTES, "router.put('/email-engine/campaigns/:id'");
  assert.ok(!/publishCampaignRow\s*\(|publishSequenceToApollo\s*\(|addSequenceContacts\s*\(/.test(b),
    'the approval route must not call any Apollo publish or enrollment function');
});

test('no file in src/ calls an Apollo sending endpoint except email-engine.js, and there the gate comes first', () => {
  const SEND = /add_contact_ids|['"`]\/emailer_steps|['"`]\/emailer_campaigns['"`]|emailer_templates|\/emailer_campaigns\/\$\{[^}]+\}\/(approve|activate)|\/sequences\/[^'"`]*\/(activate|approve)/;
  const offenders = [];
  const walk = (d) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); const st = fs.statSync(p); if (st.isDirectory()) { if (n !== 'node_modules') walk(p); } else if (n.endsWith('.js') && !n.endsWith('.test.js')) { if (SEND.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(ROOT, p)); } } };
  walk(path.join(ROOT, 'src'));
  assert.deepStrictEqual(offenders, ['src/lib/agents/email-engine.js'], `Apollo sending endpoints found in: ${offenders.join(', ')}`);

  const src = fs.readFileSync(path.join(ROOT, 'src/lib/agents/email-engine.js'), 'utf8');
  for (const fn of ['async function publishSequenceToApollo(', 'async function addSequenceContacts(']) {
    const start = src.indexOf(fn);
    const body = src.slice(start, src.indexOf('\n}\n', start));
    const gate = body.indexOf('authorizeApolloSend(');
    const firstCall = body.search(/fetchFn\(|await call\(|inFlightByDomain\(/);
    assert.ok(gate > 0, `${fn} must call authorizeApolloSend`);
    assert.ok(firstCall < 0 || gate < firstCall, `${fn}: the gate must come before the first Apollo request`);
  }
});

// ── THE SCHEDULED ROAD ──────────────────────────────────────────────────────
// The reorder agent runs from cron (Wed 10:00 and Sun 20:00 Chicago) and creates Apollo sequences
// with no person pressing anything. It calls publishSequenceToApollo with NO deps, so the real gate
// is consulted for real — and here there is no database, which is the "authorization cannot be
// determined" case. That must refuse, and Apollo must not be called.
test('scheduled reorder agent: with authorization undeterminable, no Apollo request is made', async () => {
  const savedKey = process.env.APOLLO_API_KEY;
  const savedDb = process.env.DATABASE_URL;
  const savedFetch = global.fetch;
  const calls = [];
  process.env.APOLLO_API_KEY = 'test-key-not-real';
  process.env.DATABASE_URL = 'postgres://nobody:nothing@127.0.0.1:1/none';
  global.fetch = async (url) => { calls.push(String(url)); return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }; };
  try {
    const { createReorderSequenceInApollo } = require('./reorder-agent');
    const r = await createReorderSequenceInApollo(
      { contact_name: 'A', company_name: 'B' },
      { molecule_name: 'M', email_subject: 's', email_body: 'b' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.refused, true, JSON.stringify(r));
    assert.deepStrictEqual(calls.filter((u) => u.includes('apollo.io')), [], 'Apollo must not be called');
  } finally {
    global.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.APOLLO_API_KEY; else process.env.APOLLO_API_KEY = savedKey;
    if (savedDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedDb;
  }
});
