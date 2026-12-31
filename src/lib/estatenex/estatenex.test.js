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
// Directive 005 §8: contact work can be delegated by a revocable, logged GRANT, so the team template
// carries the contact write features — and the route refuses anyone without an active read_write
// grant (makeContactsGate). These, and only these, are the team's write features.
const GRANT_GATED_CONTACT_WRITES = ['estatenex.parties.create', 'estatenex.contacts.create',
  'estatenex.suppressions.create', 'estatenex.outreach_log.create'];
const REVIEWED_WRITES = [
  'post /estatenex/imports/auctions', 'post /estatenex/imports/report', 'post /estatenex/imports/lis-pendens', 'post /estatenex/imports/listings', 'post /estatenex/imports/case-events', 'post /estatenex/imports/parcel-facts', 'post /estatenex/properties/:id/comparable-sales',
  'post /estatenex/sources/:key/access-review', 'post /estatenex/sources/:key/collection',
  'post /estatenex/sources/il_lake_sheriff_sales/run', 'post /estatenex/parcel-matches',
  'post /estatenex/research-tasks', 'put /estatenex/research-tasks/:id',
  // Founder Directive 004
  'post /estatenex/offer-analyses', 'post /estatenex/early-acquisition/run', 'post /estatenex/drafts/lint',
  'post /estatenex/properties/:id/ownership', 'post /estatenex/parties', 'post /estatenex/contacts',
  'post /estatenex/suppressions', 'post /estatenex/outreach-log',
  // Founder Directive 005
  'post /estatenex/contact-access', 'post /estatenex/contact-access/:id/revoke', 'post /estatenex/pilot/research',
  // Founder Directive 006
  'post /estatenex/properties/:id/documents', 'post /estatenex/properties/:id/ownership-verifications', 'post /estatenex/comp-reviews',
  'post /estatenex/properties/:id/valuation-reviews', 'post /estatenex/properties/:id/renovation-scopes', 'post /estatenex/scoring-config',
  'post /estatenex/daily-cycle/run',
  // Founder Directive 007
  'post /estatenex/agencies/:id/status', 'post /estatenex/agencies/:id/correspondence', 'post /estatenex/correspondence/:id/approve',
  'post /estatenex/correspondence/:id/record-sent', 'post /estatenex/correspondence/:id/withdraw', 'post /estatenex/partners',
  'post /estatenex/partners/:id/status',
  // Founder Directive 010 §8 — records decisions only; sends, opens, signs and pays nothing
  'post /estatenex/founder-decisions', 'post /estatenex/founder-decisions/:id/decide', 'post /estatenex/founder-decisions/:id/withdraw',
  // Product Completion Directive, 14 Dec 2026 — underwriting (B4) and the deal pipeline (B1). Records only:
  // nothing here contacts a seller, signs, bids, pays or commits money.
  'post /estatenex/underwriting/preview', 'post /estatenex/properties/:id/underwriting',
  'post /estatenex/deals', 'put /estatenex/deals/:id/terms', 'post /estatenex/deals/:id/transition', 'post /estatenex/deals/:id/approvals',
  'post /estatenex/approvals/:id/decide', 'post /estatenex/deals/:id/milestones', 'post /estatenex/deals/:id/milestones/:tid/complete',
  'post /estatenex/deals/:id/seller-responses', 'post /estatenex/legal-entities', 'post /estatenex/legal-entities/:id/activate',
  'post /estatenex/deals/:id/compliance-reviews',
  // Final End-to-End Development Authorization, 14 Dec 2026 — B1.1, B2, B3, B5, B6, B7 and the duplicate merge.
  'post /estatenex/deals/:id/auction', 'post /estatenex/auction-acquisitions/:id/approve', 'post /estatenex/auction-acquisitions/:id/submitted',
  'post /estatenex/auction-acquisitions/:id/outcome', 'post /estatenex/auction-acquisitions/:id/deposit', 'post /estatenex/auction-acquisitions/:id/confirmation',
  'post /estatenex/auction-acquisitions/:id/deed', 'post /estatenex/partner-assignments', 'post /estatenex/partner-assignments/:id/decide',
  'post /estatenex/partner-assignments/:id/status', 'post /estatenex/research-tasks/:id/submit', 'post /estatenex/research-tasks/:id/review',
  // Founder P0, 30 Dec 2026 — restores a parked task only after its property is revalidated; never changes status.
  'post /estatenex/research-tasks/:id/revalidate',
  'post /estatenex/holdings/:id/renovation', 'post /estatenex/renovation/:id/lines', 'post /estatenex/renovation/:id/approve-budget',
  'post /estatenex/renovation/:id/status', 'post /estatenex/renovation/:id/events', 'post /estatenex/renovation/:id/change-orders',
  'post /estatenex/change-orders/:id/decide', 'post /estatenex/ledger', 'post /estatenex/ledger/:id/reverse', 'post /estatenex/holdings/:id/disposition',
  'post /estatenex/dispositions/:id/list-price', 'post /estatenex/dispositions/:id/approve-list-price', 'post /estatenex/dispositions/:id/listed',
  'post /estatenex/dispositions/:id/offers', 'post /estatenex/buyer-offers/:id/decide', 'post /estatenex/buyer-offers/:id/fell-through',
  'post /estatenex/dispositions/:id/close', 'post /estatenex/properties/:id/merge-into',
];

test('contact access is decided by an active grant, not by role; every access and refusal is logged', async () => {
  const { makeContactsGate } = require('../../api/estatenex.routes');
  const run = async ({ role, method = 'GET', path = '/estatenex/parties/:id/contacts', grant = null, failRead = false }) => {
    const logged = [];
    const q = async (sql, p) => {
      if (/FROM estatenex_contact_access_grants/.test(sql)) { if (failRead) throw new Error('db down'); return { rows: grant ? [grant] : [] }; }
      if (/INSERT INTO estatenex_contact_access_log/.test(sql)) { logged.push(p[3]); return { rows: [] }; }
      throw new Error(`unexpected ${sql}`);
    };
    let status = 200; let passed = false;
    const res = { status(c) { status = c; return this; }, json() { return this; } };
    await makeContactsGate(q)({ method, route: { path }, params: { id: '7' }, body: {}, user: { id: 'u1', role } }, res, () => { passed = true; });
    return { status: passed ? 200 : status, logged };
  };
  assert.deepEqual(await run({ role: 'super_admin' }), { status: 200, logged: ['list_contacts'] });
  assert.deepEqual(await run({ role: 'admin' }), { status: 403, logged: ['denied'] }, 'admin without a grant is refused');
  assert.deepEqual(await run({ role: 'estatenex_team' }), { status: 403, logged: ['denied'] });
  assert.deepEqual(await run({ role: 'estatenex_team', grant: { id: 3, scope: 'read' } }), { status: 200, logged: ['list_contacts'] });
  assert.deepEqual(await run({ role: 'estatenex_team', grant: { id: 3, scope: 'read' }, method: 'POST', path: '/estatenex/contacts' }), { status: 403, logged: ['denied'] }, 'read grant cannot write');
  assert.deepEqual(await run({ role: 'estatenex_team', grant: { id: 4, scope: 'read_write' }, method: 'POST', path: '/estatenex/contacts' }), { status: 200, logged: ['create_contact'] });
  assert.equal((await run({ role: 'estatenex_team', failRead: true })).status, 403, 'fails closed');
});

test('the grant query only accepts unrevoked, unexpired grants', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../api/estatenex.routes.js'), 'utf8');
  assert.match(src, /WHERE user_id = \$1 AND revoked_at IS NULL AND expires_at > NOW\(\)/);
});

test('approval decisions and entity activation are the super admin\'s; deal writes are administrator writes', () => {
  const router = require('../../api/estatenex.routes');
  const names = (p, m) => { const l = router.stack.find((x) => x.route && x.route.path === p && x.route.methods[m]); return l.route.stack.map((s) => s.handle.name); };
  for (const [p, m] of [['/estatenex/approvals/:id/decide', 'post'], ['/estatenex/legal-entities/:id/activate', 'post'], ['/estatenex/deals/:id/compliance-reviews', 'post'],
    ['/estatenex/auction-acquisitions/:id/approve', 'post'], ['/estatenex/partner-assignments/:id/decide', 'post'], ['/estatenex/renovation/:id/approve-budget', 'post'],
    ['/estatenex/change-orders/:id/decide', 'post'], ['/estatenex/dispositions/:id/approve-list-price', 'post'], ['/estatenex/buyer-offers/:id/decide', 'post']])
    assert.ok(names(p, m).includes('founderOnly'), `${m} ${p} is not super-admin only`);
  for (const [p, m] of [['/estatenex/deals', 'post'], ['/estatenex/deals/:id/terms', 'put'], ['/estatenex/deals/:id/transition', 'post'],
    ['/estatenex/deals/:id/approvals', 'post'], ['/estatenex/deals/:id/milestones', 'post'], ['/estatenex/deals/:id/milestones/:tid/complete', 'post'],
    ['/estatenex/deals/:id/seller-responses', 'post'], ['/estatenex/properties/:id/underwriting', 'post'], ['/estatenex/legal-entities', 'post']]) {
    const n = names(p, m);
    assert.ok(n.includes('requireEstateNexGrant'), `${m} ${p} lacks the EstateNex grant check`);
    assert.ok(!n.includes('operationalWriter'), `${m} ${p} must not be an associate write`);
  }
});

test('contact routes use the grant chain; grant management is super admin only', () => {
  const router = require('../../api/estatenex.routes');
  const names = (p, m) => { const l = router.stack.find((x) => x.route && x.route.path === p && x.route.methods[m]); return l.route.stack.map((s) => s.handle.name); };
  for (const [p, m] of [['/estatenex/parties/:id/contacts', 'get'], ['/estatenex/parties', 'post'], ['/estatenex/contacts', 'post'], ['/estatenex/suppressions', 'post'], ['/estatenex/outreach-log', 'post']])
    assert.ok(names(p, m).includes('contactsGate'), `${m} ${p} lacks the contact grant gate`);
  for (const [p, m] of [['/estatenex/contact-access', 'get'], ['/estatenex/contact-access', 'post'], ['/estatenex/contact-access/:id/revoke', 'post']])
    assert.ok(names(p, m).includes('superAdminOnly'), `${m} ${p} is not super-admin only`);
});

test('no EstateNex read route outside the contacts routes selects from the contacts table', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../api/estatenex.routes.js'), 'utf8');
  const blocks = src.split(/\nrouter\./).slice(1);
  for (const b of blocks) {
    if (/contactsGate|contactGateChain/.test(b.split('\n')[0])) continue;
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

// The associate's operational writes (founder approval, 9 Dec 2026). Exactly these, scoped in the router to
// properties with an open task assigned to them; associate-workspace.test.js proves the scoping.
// 14 Dec 2026: the seventh — submitting their own assigned task or deal milestone, with evidence, for someone else's review.
const OPERATIONAL_WRITES = ['estatenex.research_tasks.create', 'estatenex.research_tasks.update', 'estatenex.research_tasks.submit', 'estatenex.documents.upload',
  'estatenex.ownership_verifications.create', 'estatenex.comp_reviews.create', 'estatenex.correspondence.create',
  'estatenex.correspondence.record_sent'];

test('the EstateNex team role reaches only the grant-gated contact writes and the approved operational writes', () => {
  const { TEMPLATES } = require('../permissions/templates');
  const { FEATURES } = require('../permissions/registry');
  const byKey = Object.fromEntries(FEATURES.map(f => [f.key, f]));
  const writes = TEMPLATES.estatenex_team.grants.filter(k => k.startsWith('estatenex.') && byKey[k].surface === 'api_route' && !/^GET /.test(byKey[k].ref));
  assert.deepEqual(writes.sort(), [...GRANT_GATED_CONTACT_WRITES, ...OPERATIONAL_WRITES].sort(), 'the team may write only grant-gated contact records and the approved operational writes');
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

test('the estatenex_team template grants no other product, no founder decisions and no unapproved EstateNex write', () => {
  const grants = templates.estatenex_team.grants;
  const foreign = grants.filter(k => /^(revenue|procurement|intelligence|growth|sitenex|golfnex|team)\./.test(k)
    || ['admin.users.list', 'admin.roles.list', 'admin.targets.list'].includes(k));
  assert.deepEqual(foreign, []);
  const byKey = Object.fromEntries(FEATURES.map(f => [f.key, f]));
  for (const k of grants) assert.ok(byKey[k], `template grants unregistered feature ${k}`);
  const enWrites = grants.filter(k => k.startsWith('estatenex.') && byKey[k].surface === 'api_route'
    && !/^GET /.test(byKey[k].ref) && !GRANT_GATED_CONTACT_WRITES.includes(k) && !OPERATIONAL_WRITES.includes(k));
  assert.deepEqual(enWrites, []);
  assert.deepEqual(grants.filter((k) => k.startsWith('estatenex.founder_decisions.')), [], 'founder decisions are not the associate\'s');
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
