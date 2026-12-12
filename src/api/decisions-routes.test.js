// ── THE DECISION QUEUE'S SURFACE ─────────────────────────────────────────────
//
//   node --test src/api/decisions-routes.test.js
//
// Two things about this router must stay true, and neither is visible from reading one file.
//
//   1. IT IS READ-ONLY. The queue aggregates decisions that sit behind the approval gate, the
//      global email HOLD and three capability STOPs. Those guards live on the execution paths. A
//      write route here would be a second door into them, and release() — the one narrow path from
//      an approved row to an external action — is narrow on purpose.
//
//   2. ITS NAV ENTRY AND ITS ROUTE AGREE. The route is adminOnly because it crosses tiers by
//      construction. The sidebar is built from a separate list in public/index.html, and nothing
//      but a check connects the two: a nav entry drawn for a role the route refuses is a button
//      whose only outcome is a 403.
//
// The route assertions inspect the Express router's own stack rather than the file's text. Five
// source-scanning tests in this repository have passed while matching the wrong line; a router's
// stack cannot be matched wrongly.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'preflight';

const router = require('./decisions.routes');

// The admin-only gate as it actually sits in passesPageReads: the page list, where the check is,
// and where the admin short-circuit is. Read from the function body because that is where it lives.
function navAdminGate() {
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
  const fn = html.slice(html.indexOf('function passesPageReads(pageId, role, tiers) {'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  const m = body.match(/if \(\[([^\]]*)\]\.indexOf\(pageId\) !== -1\) return role === 'admin'/);
  return {
    pages: m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [],
    at: m ? body.indexOf(m[0]) : -1,
    shortCircuit: body.indexOf("role === 'admin' || role === 'super_admin') return true"),
  };
}

function layers() {
  return router.stack.filter((l) => l.route).map((l) => ({
    path: l.route.path,
    methods: Object.keys(l.route.methods).filter((m) => l.route.methods[m]),
    handlers: l.route.stack.map((h) => h.name),
  }));
}

// The router declared exactly one route until the commercial worklist (directive §3) joined it. It
// is a SIBLING, not an addition of a different kind: /decisions answers "what needs a decision from
// a human" and /worklist answers "what commercial work does a person owe, and on which customer",
// and both are read-only views over the same company context. They share this file because they
// need the same resolveCompany — the one that REFUSES when two active companies exist instead of
// defaulting to a slug — and a copied resolver is how one surface starts guessing while the other
// refuses.
//
// So the pin is kept as a pin: the EXACT set, not "one or more", and every property asserted below
// is now asserted for EVERY route rather than for layers()[0]. A guard that only ever examined the
// first route would have let the second one carry no authMiddleware at all.
const EXPECTED_ROUTES = [
  { path: '/decisions', methods: ['get'] },
  { path: '/worklist', methods: ['get'] },
  { path: '/worklist/assign', methods: ['post'] },
  { path: '/worklist/appointments', methods: ['post'] },
  // The workforce directory: one view and one write, on the same path. GET and POST on one path is
  // not a view growing a write — it is a resource — so /workforce is NOT in READ_PATHS below, and
  // the verb-purity assertion that protects /decisions and /worklist is unchanged.
  { path: '/workforce', methods: ['get'] },
  { path: '/workforce', methods: ['post'] },
  // The assignment lifecycle. These two are the ONLY routes on this router a non-admin may reach,
  // and they are writes scoped to rows that already name the caller — see the comment above them.
  // §2's employee surface. Four routes a non-admin MEMBER may reach, each narrowed at the
  // database: own assignments only, own appointments only, and a progress write whose owner
  // predicate lives in the UPDATE. Listed in REGISTRATION order, like the rest of this pin, so
  // that adding a fifth is a visible decision rather than a diff nobody reads.
  { path: '/my-worklist', methods: ['get'] },
  { path: '/worklist/progress', methods: ['post'] },
  { path: '/my-appointments', methods: ['get'] },
  { path: '/my-appointments', methods: ['post'] },
  { path: '/worklist/acknowledge', methods: ['post'] },
  { path: '/worklist/complete', methods: ['post'] },
  { path: '/workforce/report', methods: ['get'] },
];

// The two READS. These must stay verb-pure: /decisions and /worklist are views, and the whole
// reason this file pins them is that a view which quietly grows a write is a view no longer.
const READ_PATHS = ['/decisions', '/worklist'];

// The self-scoped writes. They deliberately do NOT carry adminOnly, so they are excluded from the
// assertion that every write shares the admin chain — and given their own test below, which pins
// the thing that actually protects them: the owner constraint.
const SELF_SCOPED = ['/worklist/acknowledge', '/worklist/complete', '/worklist/progress',
  '/my-worklist', '/my-appointments'];

test('the router declares exactly the routes it is pinned to', () => {
  const ls = layers();
  assert.deepStrictEqual(
    ls.map((l) => ({ path: l.path, methods: l.methods })),
    EXPECTED_ROUTES,
    `route set changed, found: ${ls.map((l) => `${l.methods.join('/')} ${l.path}`).join(', ')}`);
});

test('the two views accept NO write verb — that protection is not weakened by the writes', () => {
  // This router used to be read-only, and the pin said so. Ownership and appointments needed a way
  // in, so two POSTs now exist — but the assertion that mattered was never "no POST in this file",
  // it was "you cannot act through the view". That is what is kept here, narrowed to the views
  // rather than deleted because the file changed shape.
  const ls = layers().filter((l) => READ_PATHS.includes(l.path));
  assert.strictEqual(ls.length, READ_PATHS.length, 'a view disappeared from the router');
  for (const l of ls) {
    assert.deepStrictEqual(l.methods, ['get'], `${l.path} is not a plain GET`);
    for (const m of ['post', 'put', 'patch', 'delete']) {
      assert.ok(!l.methods.includes(m),
        `${l.path} accepts ${m.toUpperCase()}. This queue is a view: every decision is made on the `
        + `page named in \`where\`, behind that page's own guards.`);
    }
  }
});

test('the two writes are POST-only, and carry the same guards as the views', () => {
  // A write that skipped resolveCompany would act on a company nobody resolved, which is the one
  // mistake the resolver exists to prevent — so they are asserted to the same standard, not a
  // lower one because they are newer.
  // /workforce carries a GET as well, so it is filtered out here rather than being asserted
  // POST-only — its guards are checked by the assertion that every layer shares the same chain.
  const writes = layers().filter((l) => !READ_PATHS.includes(l.path) && l.path !== '/workforce'
    && l.path !== '/workforce/report' && !SELF_SCOPED.includes(l.path));
  assert.strictEqual(writes.length, 2);
  for (const l of writes) {
    assert.deepStrictEqual(l.methods, ['post'], `${l.path} accepts more than POST`);
    const h = l.handlers;
    assert.ok(h.includes('authMiddleware'), `${l.path}: no authMiddleware`);
    assert.ok(h.includes('adminOnly'), `${l.path}: no adminOnly`);
    assert.ok(h.includes('resolveCompany'), `${l.path}: the company is not resolved`);
    assert.ok(h.indexOf('authMiddleware') < h.indexOf('adminOnly'), `${l.path}: guard order`);
  }
});

test('the assigner is taken from the session, never from the request body', () => {
  // An audit trail whose author can be set by the caller is not an audit trail.
  const src = fs.readFileSync(path.join(__dirname, 'decisions.routes.js'), 'utf8');
  const fn = src.slice(src.indexOf("router.post('/worklist/assign'"));
  const body = fn.slice(0, fn.indexOf('\n});'));
  assert.match(body, /assignedBy: req\.user\./, 'assignedBy does not come from the session');
  assert.ok(!/assigned_by:\s*(b|body|req\.body)\./.test(body), 'assigned_by is read off the request');
});

test('the chain carries authMiddleware and adminOnly, in that order', () => {
  // adminOnly reads req.user, which authMiddleware sets. Listed explicitly on the chain, because
  // server.js mounts authMiddleware NOWHERE globally — a comment claiming otherwise is what hid a
  // total outage of the PRPA router for the life of that feature.
  // EVERY route, not layers()[0]. The worklist is the most disclosing read on this platform —
  // named customers, their email addresses, enquiry values, quotation totals, order amounts — and
  // a guard that inspected only the first route would have been satisfied by /decisions while
  // /worklist carried nothing at all.
  // NARROWED, VISIBLY, AND NOT DELETED. Two routes — acknowledge and complete — are deliberately
  // reachable by a non-admin, because an employee ticking their own work is the point of them. So
  // adminOnly is asserted for EVERY OTHER route, and authMiddleware + resolveCompany are still
  // asserted for ALL of them, including those two: the thing being relaxed is "which role", never
  // "is anybody authenticated" and never "was the company resolved".
  //
  // What protects the two instead is the owner constraint, which is a WHERE clause rather than a
  // check — pinned by its own test below, and proved against real Postgres (another employee's row
  // provably does not move) in scripts/check-research-ownership-db.js. If that constraint is ever
  // removed, this relaxation becomes a hole, which is why the two live in one named list.
  for (const l of layers()) {
    const h = l.handlers;
    assert.ok(h.includes('authMiddleware'), `${l.path}: authMiddleware is not on the chain: ${h.join(' → ')}`);
    assert.ok(h.includes('resolveCompany'),
      `${l.path}: the company is not resolved, so a company-welded query would run unscoped`);
    if (SELF_SCOPED.includes(l.path)) continue;
    assert.ok(h.includes('adminOnly'), `${l.path}: adminOnly is not on the chain: ${h.join(' → ')}`);
    assert.ok(h.indexOf('authMiddleware') < h.indexOf('adminOnly'),
      `${l.path}: adminOnly runs before authMiddleware, so req.user would be undefined`);
  }
});

test('the company is resolved by the kernel, never from the request and never by default', () => {
  // Two different mistakes are guarded here.
  //
  // A company_id read off the request would let one staff account read another company's held
  // actions by changing a parameter. A SLUG DEFAULT would be worse in a quieter way: there is no
  // user-to-company mapping in this system, so resolveCompanyForReadSession REFUSES when two active
  // companies exist rather than showing a person a tenant that may not be theirs. A default answers
  // that question by guessing, and goes on guessing silently on the day a second company appears.
  // The first version of this file had the slug default, copied from prpa.routes.js.
  const src = fs.readFileSync(path.join(__dirname, 'decisions.routes.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function resolveCompany'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.ok(!/req\.(query|body|params)\s*(\.|\[)\s*['"]?company/i.test(body),
    'resolveCompany reads a company identifier off the request');
  assert.match(body, /resolveCompanyForReadSession/,
    'the company is not resolved through the kernel read-session resolver');
  assert.ok(!/PRPA_COMPANY_SLUG|FROM companies/.test(body),
    'resolveCompany resolves the company itself — by slug or by its own query — instead of '
    + 'deferring to the resolver that refuses an ambiguous tenancy');
});

test('the kernel accessor is what reaches office_approvals', () => {
  // Every predicate on a kernel table lives in src/lib/office/scope.js. The route injects the
  // accessor; neither this file nor decision-sources.js may name the table.
  const route = fs.readFileSync(path.join(__dirname, 'decisions.routes.js'), 'utf8');
  const sources = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'office', 'decision-sources.js'), 'utf8');
  assert.match(route, /listPendingApprovals:\s*SCOPE\.listPendingApprovals/,
    'the route does not inject the kernel accessor');
  for (const [name, src] of [['decisions.routes.js', route], ['decision-sources.js', sources]]) {
    assert.ok(!/FROM\s+office_approvals/i.test(src), `${name} names a kernel table in SQL`);
  }
});

test('the nav entry and the route agree on who may see this page', () => {
  // The nav is built from NAV_ADMIN_ONLY in public/index.html; the route is gated by adminOnly
  // here. If either changes alone, a role is shown a button that 403s — or, worse, the route is
  // widened and the nav keeps the page hidden, so the widening is invisible.
  const gate = navAdminGate();
  assert.ok(gate.pages.includes('decisions'),
    `'decisions' is not in the admin-only gate inside passesPageReads (${gate.pages.join(', ') || 'empty'}), `
    + 'so the sidebar would draw it for a director while the route answers 403');

  assert.ok(layers()[0].handlers.includes('adminOnly'),
    'the nav hides this page from non-admins but the route no longer requires an admin');
});

test('the admin-only gate is checked BEFORE the admin short-circuit', () => {
  // passesPageReads returns true for admins near the top. A narrowing check placed after that
  // still works for admins and silently does nothing for everybody else — the whole population it
  // exists to narrow.
  const gate = navAdminGate();
  assert.ok(gate.at !== -1, 'the admin-only gate is not inside passesPageReads');
  assert.ok(gate.at < gate.shortCircuit,
    'the admin-only gate runs after the admin short-circuit, so it narrows nothing');
});

test('the gate lives INSIDE passesPageReads, not beside it', () => {
  // It was a module-level `const NAV_ADMIN_ONLY` first. Five harnesses sandbox the nav by grabbing
  // a hand-written list of declarations out of index.html, and every one of them threw
  // ReferenceError — as would the next one written. Inside the function body it travels with the
  // function all of them already grab.
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
  assert.ok(!/^\s*const NAV_ADMIN_ONLY\b/m.test(html),
    'the gate is a module-level declaration again, which every nav harness has to be taught about '
    + 'separately — put the list inside passesPageReads');
});

test('the page function is reachable from an inline onclick', () => {
  // Annex B hoists a plain `function` out of a block but NOT an `async function`. Every handler
  // this page wires into markup must be on `window`, or the click throws ReferenceError and does
  // nothing visible — which is how production rendered an empty SPA on 2026-09-30.
  const html = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');
  for (const name of ['decisionsPage', 'dqKind', 'dqGo', 'dqEsc']) {
    assert.match(html, new RegExp(`window\\.${name}\\s*=`),
      `${name} is used from markup but is not assigned to window`);
  }
  assert.match(html, /pages\['decisions'\]\s*=\s*window\.decisionsPage/,
    "pages['decisions'] is not attached, so navigate('decisions') would find nothing");
});

// ── THE SELF-SCOPED WRITES ──────────────────────────────────────────────────

test('the employee surface is authenticated and company-scoped, but NOT adminOnly', () => {
  // Widened from the original two writes rather than deleted, because what it protects is
  // unchanged: these are the routes a non-admin can reach, so each must still carry
  // authentication and a company scope, and none may quietly acquire adminOnly (which would
  // silently lock every employee out of their own worklist).
  //
  // The POST-only claim is gone and that is deliberate: two of these are reads. The verb purity
  // that mattered — a VIEW must not grow a write — is asserted over READ_PATHS above, and
  // /my-appointments is a resource with both verbs, like /workforce.
  const ls = layers().filter((l) => SELF_SCOPED.includes(l.path));
  const paths = new Set(ls.map((l) => l.path));
  assert.strictEqual(paths.size, SELF_SCOPED.length,
    `every self-scoped route must exist; found ${[...paths].join(', ')}`);
  for (const l of ls) {
    const names = l.handlers;
    assert.ok(names.includes('authMiddleware'), `${l.path} must require authentication`);
    assert.ok(names.includes('resolveCompany'), `${l.path} must be company-scoped`);
    assert.ok(!names.includes('adminOnly'),
      `${l.path} is deliberately reachable by a non-admin — if this starts failing, the owner `
      + 'constraint below is what was protecting it');
  }
});

test('a non-admin is constrained to their OWN rows; an admin is not', () => {
  // This is the authorization. It is a WHERE clause rather than a check, so the test reads the
  // source for the ternary that decides it — the behaviour itself is proved against real Postgres
  // in scripts/check-research-ownership-db.js, where another employee's row provably does not move.
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, 'decisions.routes.js'), 'utf8');
  const ackBlock = src.slice(src.indexOf("router.post('/worklist/acknowledge'"),
    src.indexOf("router.post('/worklist/complete'"));
  assert.match(ackBlock, /ownerUserId:\s*isAdmin\(req\)\s*\?\s*null\s*:\s*req\.user\.id/,
    'a non-admin must be constrained to their own user id');
  const completeBlock = src.slice(src.indexOf("router.post('/worklist/complete'"));
  assert.match(completeBlock, /ownerUserId:\s*isAdmin\(req\)\s*\?\s*null\s*:\s*req\.user\.id/,
    'completion must be constrained the same way');
  // And the actor is never taken from the body.
  assert.ok(!/acknowledgedBy:\s*body\./.test(ackBlock) && !/completedBy:\s*body\./.test(completeBlock),
    'who acted must come from the session, never the request body');
});

test('the workforce report is a view OF employees, so it stays adminOnly', () => {
  const l = layers().find((x) => x.path === '/workforce/report');
  assert.ok(l, '/workforce/report must exist');
  const names = l.handlers;
  for (const guard of ['authMiddleware', 'adminOnly', 'resolveCompany']) {
    assert.ok(names.includes(guard), `/workforce/report must carry ${guard}`);
  }
});

// ── §2: THE EMPLOYEE SURFACE, AND WHERE ITS AUTHORIZATION LIVES ─────────────
//
// "Validate authorization at the database and API boundaries, not merely through UI visibility."
// These assertions read the source for the predicates, because a predicate is the authorization;
// the BEHAVIOUR is proved against real Postgres in scripts/check-research-ownership-db.js, where
// a revoked member provably cannot move a row and another employee's assignment provably does not
// appear. A test that only drove the UI would pass with every guard deleted.

const ROUTE_SRC = require('node:fs').readFileSync(
  require('node:path').join(__dirname, 'decisions.routes.js'), 'utf8');

function blockOf(start) {
  const i = ROUTE_SRC.indexOf(start);
  assert.ok(i > 0, `${start} is not in the router`);
  return ROUTE_SRC.slice(i, i + 3000);
}

test('every employee route checks membership before it reads or writes anything', () => {
  for (const start of ["router.get('/my-worklist'", "router.post('/worklist/progress'",
    "router.get('/my-appointments'", "router.post('/my-appointments'",
    "router.post('/worklist/acknowledge'", "router.post('/worklist/complete'"]) {
    const b = blockOf(start);
    const gate = b.indexOf('memberOr403');
    assert.ok(gate > 0, `${start} does not check workforce membership at all`);
    // Before the try, so it cannot be reached by an error path.
    assert.ok(gate < b.indexOf('try {'), `${start} checks membership after it starts working`);
  }
});

test('membership is read per request and an unreadable directory denies', () => {
  const b = blockOf('async function memberOr403');
  assert.match(b, /SCOPE\.activeWorkforceMember\(req\.ctx, req\.user\.id/,
    'membership must be read for the session user, not taken from the request');
  assert.match(b, /membership_unreadable/,
    'an unreadable directory must deny; absence of an error is not presence of a membership');
  // The GUARD, not the string. `membership_revoked` stays in the source as dead code when the
  // branch is disabled, so matching the code alone passes with revocation deleted.
  assert.match(b, /if \(m\.revoked\) \{/, 'a revoked member must be refused by a live branch');
  assert.match(b, /membership_revoked/, 'and the refusal must say which refusal it is');
  assert.ok(b.indexOf('isAdmin(req)') < b.indexOf('activeWorkforceMember'),
    'the admin bypass is deliberate and must be the first thing, not a fallback after a failed read');
});

test('the progress write constrains a non-admin to their own assignment', () => {
  const b = blockOf("router.post('/worklist/progress'");
  assert.match(b, /ownerUserId: isAdmin\(req\) \? null : req\.user\.id/,
    'without this ternary the owner predicate is never passed and any member could record '
    + "progress on anybody's assignment");
  assert.ok(!/ownerUserId: *\(?req\.body/.test(b), 'the owner must never come from the body');
});

test('my-worklist serializes only the caller\'s own assignment keys', () => {
  const b = blockOf("router.get('/my-worklist'");
  assert.match(b, /listAssignmentsForOwner\(req\.ctx, \{ ownerUserId: req\.user\.id \}/,
    'the owner scope must come from the session');
  // On `it.id`, which IS the item_key buildWorklist itself joins ownership on. An earlier version
  // filtered on `it.key` — a field no worklist item has — so nothing matched and every employee's
  // page was empty while this assertion passed. Pinned to the field, not just to "a filter exists".
  assert.match(b, /\.filter\(\(it\) => byKey\.has\(it\.id\)\)/,
    'the full worklist is built for item detail, so the response MUST be filtered to owned item ids');
  // No parameter by which a caller could widen the scope.
  for (const p of ['req.query.owner', 'req.query.user', 'req.query.company', 'req.query.scope']) {
    assert.ok(!b.includes(p), `${p} would let an employee widen their own scope`);
  }
});

test('an employee appointment takes its owner from the session and its status from a constant', () => {
  const b = blockOf("router.post('/my-appointments'");
  assert.match(b, /ownsLiveAssignment\(req\.ctx, \{ ownerUserId: req\.user\.id, itemKey \}/,
    'an appointment must belong to work the caller actually holds');
  // Calling the check is not using it. Without this the result can be computed and ignored.
  assert.match(b, /if \(!owns && !isAdmin\(req\)\) \{/,
    'the ownership result must gate creation, not merely be computed');
  // The exact line, with nothing after it. `req.user.id` also appears inside
  // `(req.body||{}).owner_user_id || req.user.id`, so matching the identifier alone passes with a
  // body-supplied owner taking precedence.
  assert.match(b, /\n {6}ownerUserId: req\.user\.id,\n/,
    "the owner must be the session user with no fallback, or this puts appointments on other "
    + "people's calendars");
  assert.match(b, /status: 'proposed',/,
    'status must be a constant: an employee cannot mark a meeting confirmed on the customer\'s behalf');
  assert.ok(!/status: *\(?req\.body|owner_user_id: *\(?req\.body/.test(b),
    'neither owner nor status may come from the body');
});

test('the employee reads do not reach the company-wide appointment book', () => {
  const b = blockOf("router.get('/my-appointments'");
  assert.match(b, /listAppointmentsForOwner/, 'must use the owner-scoped accessor');
  assert.ok(!b.includes('listOpenAppointments'),
    'listOpenAppointments returns the whole company book — filtering it afterwards is the leak');
});
