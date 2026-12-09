// ── CAN THE FOUNDER'S POLICY SURFACE BE REACHED, OR MISUSED? ─────────────────
//
//   node --test src/api/autonomy-policies-routes.test.js
//
// This router can enact autonomy. The questions worth asking are therefore not "does it return
// JSON" but: can anything here be reached without an authenticated admin, can a state change be
// made with no recorded reason, and does it quietly invent a second approval or transport.
//
// What these tests DO NOT establish: runtime behaviour against a database. The router takes its
// `query` from `../lib/db` at module scope, so the handlers cannot be driven offline past their
// first database call. Every assertion below is either structural or exercises a path that
// returns BEFORE touching the database — and that limit is stated rather than implied, because a
// suite that looks behavioural and is not is worse than one that admits its scope.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'preflight';

const ROUTES = require('./autonomy-policies.routes');
const SRC = fs.readFileSync(path.join(__dirname, 'autonomy-policies.routes.js'), 'utf8');
const SERVER = fs.readFileSync(path.join(__dirname, '..', '..', 'server.js'), 'utf8');

// Every route the router exposes, with the names of the middleware in front of its handler.
function layers() {
  return (ROUTES.stack || [])
    .filter((l) => l.route)
    .map((l) => ({
      path: l.route.path,
      methods: Object.keys(l.route.methods).filter((m) => l.route.methods[m]),
      names: l.route.stack.map((s) => s.name),
      handler: l.route.stack[l.route.stack.length - 1].handle,
    }));
}

test('the router actually exposes routes — otherwise every assertion below is vacuous', () => {
  const l = layers();
  assert.ok(l.length >= 7, `expected the review/enact/pause/resume/revoke/halt surface, got ${l.length}`);
});

test('EVERY route requires an authenticated session AND an admin role', () => {
  // A surface that can enact autonomy must not be reachable by anyone else, and `adminOnly` reads
  // req.user.role — so it is not a substitute for authMiddleware, it depends on it.
  for (const r of layers()) {
    assert.ok(r.names.includes('authMiddleware'), `${r.methods} ${r.path} is missing authMiddleware`);
    assert.ok(r.names.includes('adminOnly'), `${r.methods} ${r.path} is missing adminOnly`);
    assert.equal(r.names[0], 'authMiddleware', `${r.path} must authenticate before anything else`);
  }
});

test('the four state-changing verbs and the halt are POST, and the reviews are GET', () => {
  const byPath = {};
  for (const r of layers()) byPath[r.path] = r.methods;
  for (const p of ['/autonomy/policies', '/autonomy/policies/:id']) {
    assert.deepEqual(byPath[p], ['get'], `${p} must be read-only`);
  }
  for (const p of ['/autonomy/policies/:id/enact', '/autonomy/policies/:id/pause',
    '/autonomy/policies/:id/resume', '/autonomy/policies/:id/revoke',
    '/autonomy/halt', '/autonomy/release-halt']) {
    assert.deepEqual(byPath[p], ['post'], `${p} changes state and must be POST`);
  }
});

// ── a reason is required, proven by driving the handler ─────────────────────
//
// These four paths return before any database call, so they can be exercised for real rather than
// asserted by reading the source.
function drive(path_, body) {
  const r = layers().find((l) => l.path === path_);
  assert.ok(r, `no route ${path_}`);
  let code = 200; let payload = null;
  const res = { status(c) { code = c; return this; }, json(p) { payload = p; return this; } };
  return Promise.resolve(r.handler({ params: { id: 'pol-x' }, body, user: { id: 'u-1', role: 'admin' } }, res))
    .then(() => ({ code, payload }));
}

for (const verb of ['pause', 'resume', 'revoke']) {
  test(`${verb} REFUSES a missing or token reason`, async () => {
    for (const body of [undefined, {}, { reason: '' }, { reason: 'because' }, { reason: '   x   ' }]) {
      const { code, payload } = await drive(`/autonomy/policies/:id/${verb}`, body);
      assert.equal(code, 400, `${verb} accepted reason ${JSON.stringify(body)}`);
      assert.match(payload.error, /reason/i);
    }
  });
}

test('halting autonomy REFUSES a missing or token reason', async () => {
  for (const body of [undefined, {}, { reason: 'x' }]) {
    const { code, payload } = await drive('/autonomy/halt', body);
    assert.equal(code, 400, 'a halt with no accountable reason is not an audit trail');
    assert.match(payload.error, /reason/i);
  }
});

test('lifting a halt also REFUSES a missing reason', async () => {
  const { code } = await drive('/autonomy/release-halt', { reason: 'x' });
  assert.equal(code, 400, 'resuming autonomy is at least as consequential as halting it');
});

// ── it must not become a second authority ───────────────────────────────────

test('it APPROVES nothing: no route decides an approval', () => {
  // The one approval authority is approvals.routes.js. If this surface ever called decideApproval
  // it would be a second door onto the same decision.
  assert.doesNotMatch(SRC, /decideApproval/,
    'this router must spend the approval authority, never exercise it');
  assert.doesNotMatch(SRC, /considerForAutoApproval/,
    'auto-approval is an agent path, not a founder-interface path');
});

test('it SENDS nothing: no transport is reachable from here', () => {
  for (const forbidden of ['mailer', 'sendEmail', 'whatsapp', 'resend', 'release(']) {
    assert.ok(!SRC.includes(forbidden), `the policy surface must not reference ${forbidden}`);
  }
});

test('the halt uses the EXISTING kill switch, not a new mechanism', () => {
  assert.match(SRC, /require\('\.\.\/lib\/autonomy'\)/, 'the halt must write the existing kill switch');
  assert.match(SRC, /autonomy\.stop\(/);
  assert.match(SRC, /autonomy\.resume\(/);
  // Stops are additive with no ALLOW row type, so a halt cannot be narrowed by a policy. A second
  // table here would have broken that property silently.
  assert.doesNotMatch(SRC, /CREATE TABLE/i, 'the founder surface owns no storage of its own');
});

test('a refused stop is reported as refused, not as success', () => {
  // autonomy.stop() returns { ok: false, error } on a validation refusal rather than throwing.
  // Reporting `halted: true` off that object would tell the founder autonomy was halted when it
  // was not — the one lie this surface must never tell.
  const halts = SRC.split('router.post(').filter((s) => s.startsWith("'/autonomy/halt'") || s.startsWith("'/autonomy/release-halt'"));
  assert.equal(halts.length, 2, 'expected both halt routes');
  for (const h of halts) {
    assert.match(h, /r\.ok === false/, 'a halt route must check ok === false before claiming success');
  }
});

test('unknown kill state is reported as unknown, never as "not halted"', () => {
  const fn = SRC.slice(SRC.indexOf('async function haltState'));
  assert.match(fn.slice(0, fn.indexOf('\n}')), /policy_decisions_halted: null/,
    'a failed read of the stop table must not render as false');
});

test('the router is mounted, and after the approvals route', () => {
  // Mounted, or none of this is reachable — the class of bug that left /client/join unreachable
  // behind a guard for a day.
  const mine = SERVER.indexOf("require('./src/api/autonomy-policies.routes')");
  const approvals = SERVER.indexOf("require('./src/api/approvals.routes')");
  assert.ok(mine > 0, 'server.js does not mount the policy surface');
  assert.ok(approvals > 0 && approvals < mine,
    'the approvals authority should be mounted before the surface that spends it');
});

// ── the page that makes this reachable without a command line ───────────────

const HTML = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

test('the SPA registers the page and puts it in the nav', () => {
  // Phase B §2: "The founder should not need to execute command-line scripts for routine policy
  // management." An API with no page still means curl.
  assert.match(HTML, /pages\['autonomy'\] = window\.autonomyPage;/,
    'the page must be attached AFTER the pages literal — a function declaration inside that object '
    + 'literal is a syntax error that kills the whole app');
  assert.match(HTML, /\{id:'autonomy', label:'Operating Policies'/, 'the page must be reachable from the nav');
  // Registered AFTER the literal closes, which is the ordering CLAUDE.md requires.
  assert.ok(HTML.indexOf("pages['autonomy']") > HTML.indexOf("pages['spend']"));
});

test('EVERY onclick handler on that page is window-scoped', () => {
  // Annex B hoists a plain function declaration out of a block but NOT an async one, so a
  // block-scoped async handler throws ReferenceError on click and does nothing visible — a failure
  // with no error on screen and none in the server log.
  const handlers = [...HTML.matchAll(/onclick="window\.(autonomy[A-Za-z]*)\(/g)].map((m) => m[1]);
  assert.ok(handlers.length >= 3, `expected the enact/pause/halt handlers, found ${handlers.length}`);
  for (const h of new Set(handlers)) {
    const assigned = new RegExp(`window\\.${h} = (async )?function ${h}\\(`).test(HTML);
    assert.ok(assigned, `window.${h} is called from an onclick but never assigned as window.${h} = function ${h}`);
  }
});

test('a failed read must not render as "no policies are active"', () => {
  // The most dangerous possible misreading of this screen: an empty list that actually means the
  // tables are not migrated, shown as "nothing is authorized".
  assert.match(HTML, /This is NOT the same as "no policies are active\."/);
  assert.match(HTML, /Treat this as unknown, not as running\./,
    'an unreadable kill state must render as unknown, never as running');
});

test('readiness explains WHY a policy cannot be enacted, rather than only that it cannot', () => {
  // "cannot enact" with no reason is how an operator ends up looking for the wrong thing.
  for (const code of ['no_enactment_approval', 'approved_terms_differ', 'ready_to_enact',
    'terms_digest_mismatch', 'expired', 'enactor_inactive']) {
    assert.ok(SRC.includes(code), `readiness must be able to report ${code}`);
  }
});
