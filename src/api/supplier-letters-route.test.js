// POST /api/office/mandate/supplier-letters — directive 2026-12-13 §6.
// The route is the Spectrum script's procedure behind an admin session: objective → run →
// prepareSupplierEmail. These assert it PREPARES through that module and nothing else, takes the
// signatory from the session, requires an objective, and never reaches a transport.
'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'preflight';
const R = (p) => require.resolve(path.join(__dirname, p));
const state = { calls: [] };
function install(mod, exports) { require.cache[mod] = { id: mod, filename: mod, loaded: true, exports }; }
install(R('../lib/db'), { query: async () => ({ rows: [] }) });
install(R('../lib/office/run'), { beginObjectiveRun: async (spec) => {
  state.calls.push({ fn: 'beginObjectiveRun', spec });
  if (state.runThrows) throw state.runThrows;
  return state.run || { duplicate: false, runId: 'run-1',
    context: { companyId: 'co-1', objectiveId: spec.objectiveId, runId: 'run-1' } };
} });
install(R('../lib/agents/supplier-email-approval'), { prepareSupplierEmail: async (ctx, spec) => {
  state.calls.push({ fn: 'prepareSupplierEmail', ctx, spec });
  return state.prep || { prepared: true, approvalId: 'ap-1', status: 'pending', transportDigest: 'td' };
} });
const ROUTER = require('./office-mandate.routes');

async function post(body, user = { id: 'u-naren', email: 'naren@abiozen.com', name: 'Naren B', role: 'admin' }) {
  const l = ROUTER.stack.find((x) => x.route && x.route.path === '/office/mandate/supplier-letters' && x.route.methods.post);
  assert.ok(l, 'route exists');
  const chain = l.route.stack.map((s) => s.handle);
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
  await chain[chain.length - 1]({ body, user }, res);
  return { res, gates: chain.length };
}
const GOOD = {
  objective_id: 'obj-abiozen-first-governed-rfq', supplier_name: 'SGS North America',
  to: 'pharma.lincolnshire@example.org', subject: 'Laboratory partnership enquiry — Abiozen LLC',
  body: 'Dear SGS team,\n\nAbiozen LLC is planning an analytical testing service for the research chemicals and APIs it supplies, and would like to understand your capabilities.\n\nNaren B',
};

test('prepares through prepareSupplierEmail with the session user as signatory, and sends nothing', async () => {
  state.calls = []; state.prep = null; state.run = null; state.runThrows = null;
  const { res, gates } = await post(GOOD);
  assert.equal(res.statusCode, 202);
  assert.equal(res.body.sent, false);
  assert.equal(res.body.approval_id, 'ap-1');
  assert.ok(gates >= 3, 'authMiddleware and adminOnly precede the handler');
  const run = state.calls.find((c) => c.fn === 'beginObjectiveRun');
  assert.equal(run.spec.objectiveId, GOOD.objective_id);
  assert.equal(run.spec.workflow, 'supplier-development');
  const p = state.calls.find((c) => c.fn === 'prepareSupplierEmail');
  assert.equal(p.ctx.runId, 'run-1');
  assert.deepEqual(p.spec.signatory, { id: 'u-naren', email: 'naren@abiozen.com', name: 'Naren B' });
  assert.equal(p.spec.to, GOOD.to);
  assert.match(p.spec.html, /<p>Dear SGS team,<\/p>/);
});

test('the signatory and company cannot be supplied by the request', async () => {
  state.calls = [];
  const { res } = await post({ ...GOOD, companyId: 'co-other' });
  assert.equal(res.statusCode, 400);
  assert.equal(state.calls.length, 0);
});

test('an objective is required, and an unusable one is a 409 that prepares nothing', async () => {
  state.calls = [];
  const a = await post({ ...GOOD, objective_id: '' });
  assert.equal(a.res.statusCode, 400);
  state.runThrows = new Error('objective is not active');
  const b = await post(GOOD);
  state.runThrows = null;
  assert.equal(b.res.statusCode, 409);
  assert.ok(!state.calls.some((c) => c.fn === 'prepareSupplierEmail'));
});

test('a malformed recipient or a stub letter is refused before any run', async () => {
  state.calls = [];
  assert.equal((await post({ ...GOOD, to: 'a@b.com, c@d.com' })).res.statusCode, 400);
  assert.equal((await post({ ...GOOD, body: 'short' })).res.statusCode, 400);
  assert.equal(state.calls.length, 0);
});

test('the route holds no transport', () => {
  const src = fs.readFileSync(path.join(__dirname, 'office-mandate.routes.js'), 'utf8');
  const body = src.slice(src.indexOf("router.post('/office/mandate/supplier-letters'"),
    src.indexOf("router.get('/office/mandate',"));
  assert.doesNotMatch(body, /mailer|sendEmail|executeApproved|release\(|email-gate/);
});
