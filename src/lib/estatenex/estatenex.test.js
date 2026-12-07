'use strict';
// ── ESTATENEX: the access model and the plan's gates, pinned ─────────────────
//
// Each assertion here was checked by breaking the thing it tests and watching it go red:
// removing the wildcard, giving estatenex_team a sales tier, adding the tier to a director,
// dropping an approval flag, mounting a path outside /estatenex.

const test = require('node:test');
const assert = require('node:assert/strict');

const { classifyRoute, PRODUCTS, GRANTABLE } = require('../products/route-map');
const { BUILT_IN_ROLES, isExternalRole } = require('../roles');
const { TEMPLATES: templates } = require('../permissions/templates');
const { FEATURES } = require('../permissions/registry');
const plan = require('./plan');

test('estatenex is a grantable product and its routes are classified to it', () => {
  assert.ok(PRODUCTS.includes('estatenex'));
  assert.ok(GRANTABLE.includes('estatenex'));
  for (const m of ['GET', 'POST', 'PUT', 'DELETE']) {
    assert.equal(classifyRoute(m, '/api/estatenex/overview'), 'estatenex', `${m} not classified`);
  }
});

test('every path the EstateNex router mounts is under /estatenex', () => {
  const router = require('../../api/estatenex.routes');
  const paths = router.stack.filter(l => l.route).map(l => l.route.path);
  assert.ok(paths.length > 0, 'the router mounts nothing');
  const stray = paths.filter(p => !String(p).startsWith('/estatenex/'));
  assert.deepEqual(stray, [], 'paths outside /estatenex escape the product boundary wildcard');
});

test('every EstateNex route checks the grant itself, independent of PRODUCT_BOUNDARY_MODE', () => {
  const router = require('../../api/estatenex.routes');
  for (const l of router.stack.filter(x => x.route)) {
    const names = l.route.stack.map(h => h.name);
    assert.ok(names.includes('requireEstateNexGrant'), `${l.route.path} does not check the EstateNex grant`);
    assert.ok(names.indexOf('requireEstateNexGrant') < names.length - 1, 'the grant check must run before the handler');
  }
});

// Writes are an explicit, reviewed list. A new write route must be added here on purpose — and none of
// them may contact an owner, bid, sign, buy or move money (Directive 002 §12).
const REVIEWED_WRITES = [
  'post /estatenex/imports/auctions', 'post /estatenex/imports/report',
  'post /estatenex/sources/:key/access-review', 'post /estatenex/sources/:key/collection',
  'post /estatenex/sources/il_lake_sheriff_sales/run', 'post /estatenex/parcel-matches',
  'post /estatenex/research-tasks', 'put /estatenex/research-tasks/:id',
  // Founder Directive 004
  'post /estatenex/offer-analyses', 'post /estatenex/early-acquisition/run', 'post /estatenex/drafts/lint',
  'post /estatenex/properties/:id/ownership', 'post /estatenex/parties', 'post /estatenex/contacts',
  'post /estatenex/suppressions', 'post /estatenex/outreach-log',
];

test('contact records (personal information) are super admin only — not admin, not the team', () => {
  const { TEMPLATES } = require('../permissions/templates');
  const contactKeys = ['estatenex.parties.create', 'estatenex.contacts.list', 'estatenex.contacts.create',
    'estatenex.suppressions.create', 'estatenex.outreach_log.create'];
  for (const k of contactKeys) {
    assert.ok(TEMPLATES.super_admin.grants.includes(k), `super_admin lacks ${k}`);
    assert.ok(!TEMPLATES.admin.grants.includes(k), `admin must not hold ${k}`);
    assert.ok(!TEMPLATES.estatenex_team.grants.includes(k), `team must not hold ${k}`);
  }
  // and the route itself refuses anyone but super_admin, whatever the templates say
  const router = require('../../api/estatenex.routes');
  const layer = router.stack.find((l) => l.route && l.route.path === '/estatenex/parties/:id/contacts');
  const gateFn = layer.route.stack.map((s) => s.handle).find((h) => h.name === 'contactsGate');
  assert.ok(gateFn, 'contactsGate missing from the contacts route');
  let status = 0; const res = { status(c) { status = c; return this; }, json() { return this; } };
  gateFn({ user: { role: 'admin' } }, res, () => { status = 200; });
  assert.equal(status, 403);
  gateFn({ user: { role: 'super_admin' } }, res, () => { status = 200; });
  assert.equal(status, 200);
});

test('no EstateNex read route outside the contacts routes selects from the contacts table', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../api/estatenex.routes.js'), 'utf8');
  const blocks = src.split(/\nrouter\./).slice(1);
  for (const b of blocks) {
    if (/contactsGate/.test(b.split('\n')[0])) continue;
    assert.ok(!/FROM estatenex_contacts c WHERE c\.party_id/.test(b), `a non-restricted route reads contact values: ${b.split('\n')[0]}`);
    assert.ok(!/c\.value/.test(b), `a non-restricted route selects contact values: ${b.split('\n')[0]}`);
  }
});
test('the EstateNex router writes only through the reviewed list', () => {
  const router = require('../../api/estatenex.routes');
  const writes = router.stack.filter(l => l.route)
    .flatMap(l => Object.keys(l.route.methods).filter(m => m !== 'get').map(m => `${m} ${l.route.path}`));
  assert.deepEqual(writes.sort(), [...REVIEWED_WRITES].sort());
});

test('the EstateNex team role cannot reach any EstateNex write feature', () => {
  const { TEMPLATES } = require('../permissions/templates');
  const { FEATURES } = require('../permissions/registry');
  const byKey = Object.fromEntries(FEATURES.map(f => [f.key, f]));
  const writes = TEMPLATES.estatenex_team.grants.filter(k => k.startsWith('estatenex.') && byKey[k].surface === 'api_route' && !/^GET /.test(byKey[k].ref));
  assert.deepEqual(writes, []);
  assert.equal(require('../roles').getRoleTier('estatenex_team', 'estatenex'), 'r');
});

test('estatenex_team is staff, holds EstateNex read-only, and nothing from Abiozen', () => {
  const def = BUILT_IN_ROLES.estatenex_team;
  assert.ok(def, 'role missing');
  assert.equal(isExternalRole('estatenex_team'), false, 'EstateNex staff are employees, not partners');
  assert.deepEqual(def.tiers, { self: 'rw', estatenex: 'r' });
});

test('only admin and super_admin hold the estatenex tier besides the EstateNex team', () => {
  const holders = Object.keys(BUILT_IN_ROLES).filter(r => BUILT_IN_ROLES[r].tiers && BUILT_IN_ROLES[r].tiers.estatenex);
  assert.deepEqual(holders.sort(), ['admin', 'estatenex_team', 'super_admin']);
});

test('the estatenex_team template grants no other product and no EstateNex write', () => {
  const grants = templates.estatenex_team.grants;
  const foreign = grants.filter(k => /^(revenue|procurement|intelligence|growth|sitenex|golfnex|team)\./.test(k)
    || ['admin.users.list', 'admin.roles.list', 'admin.targets.list'].includes(k));
  assert.deepEqual(foreign, []);
  const byKey = Object.fromEntries(FEATURES.map(f => [f.key, f]));
  for (const k of grants) assert.ok(byKey[k], `template grants unregistered feature ${k}`);
  const enWrites = grants.filter(k => k.startsWith('estatenex.') && byKey[k].surface === 'api_route'
    && !/^GET /.test(byKey[k].ref));
  assert.deepEqual(enWrites, []);
});

test('binding lifecycle steps are human-approval gates', () => {
  const gated = plan.LIFECYCLE.filter(s => s.approval).map(s => s.key);
  assert.deepEqual(gated, ['outreach_approved', 'offer_approved', 'closing_approved']);
  assert.equal(plan.LIFECYCLE[0].key, 'discovered');
  assert.equal(plan.LIFECYCLE[plan.LIFECYCLE.length - 1].key, 'closed');
});

test('the overview labels itself as targets and keeps the human-only list', () => {
  const o = plan.overview();
  assert.equal(o.internal_only, true);
  assert.match(o.basis, /not measured results/);
  assert.ok(o.human_only.some(h => /money/i.test(h)));
  assert.ok(o.human_only.some(h => /contract/i.test(h)));
  for (const r of o.roadmap) assert.ok(plan.ROADMAP_STATUSES.includes(r.status), `bad status ${r.status}`);
  assert.equal(o.workflow.length, 6);
});
