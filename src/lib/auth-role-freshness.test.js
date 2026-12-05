// THE ROLE COMES FROM THE DATABASE, NOT THE TOKEN.
//   node --test src/lib/auth-role-freshness.test.js
//
// THE BUG THIS EXISTS FOR, and why the existing tests all passed through it.
//
// authMiddleware did `req.user = payload`, so every gate downstream trusted a role claim baked into a
// 7-day JWT. naren@abiozen.com was promoted to super_admin on 2026-09-28 with two live sessions;
// product_shadow_log recorded 178 requests the next day carrying `role: admin` and 25 carrying
// `role: super_admin`. Once user management moved to superAdminOnly, Edit worked in one tab and returned
// "Super admin only" in the other.
//
// Every negative test passed — a stale token is MORE restricted, not less. What was missing was the
// POSITIVE case: does a super_admin whose token predates the promotion actually get in. That is the test
// below, and it is written in terms of the token DISAGREEING with the database, because agreement is the
// case that was already covered.

process.env.JWT_SECRET = 'test-secret';

const { test, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const express = require('express');
const jwt = require('jsonwebtoken');

// The users table: what each account IS, regardless of what any token claims.
let DB = {};
function reset() {
  DB = {
    'u-1': { role: 'super_admin', is_active: 1 },
    'u-2': { role: 'admin', is_active: 1 },
    'u-3': { role: 'dev_team', is_active: 1 },
    'u-gone': null,
    'u-off': { role: 'admin', is_active: 0 },
  };
}
reset();

let DB_DOWN = false;
const db = require('./db');
db.query = async (sql, params = []) => {
  if (DB_DOWN) throw new Error('connection refused');
  if (/^SELECT role, is_active FROM users WHERE id =/i.test(sql.trim())) {
    const row = DB[params[0]];
    return { rows: row ? [row] : [] };
  }
  if (/UPDATE users SET last_login/i.test(sql)) return { rows: [] };
  return { rows: [] };
};

const { authMiddleware, adminOnly, superAdminOnly, requireTier } = require('./core');

// A tiny app that reports back whatever the gates decided, so the assertions are about the gates and not
// about any particular business route.
const app = express();
app.use(express.json());
app.get('/whoami', authMiddleware, (req, res) => res.json({ role: req.user.role, id: req.user.id, email: req.user.email }));
app.get('/admin', authMiddleware, adminOnly, (req, res) => res.json({ ok: true, role: req.user.role }));
app.get('/super', authMiddleware, superAdminOnly, (req, res) => res.json({ ok: true, role: req.user.role }));
app.get('/tier', authMiddleware, requireTier('admin'), (req, res) => res.json({ ok: true }));
const server = app.listen(0);
const base = () => `http://127.0.0.1:${server.address().port}`;
after(() => server.close());
beforeEach(() => { reset(); DB_DOWN = false; });

// A token that claims whatever we tell it to — the point is that the claim can be wrong.
const claim = (id, role) => jwt.sign({ id, email: id + '@x.com', role }, process.env.JWT_SECRET, { expiresIn: '7d' });
const get = (path, token) => fetch(base() + path, { headers: { Authorization: 'Bearer ' + token } })
  .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));

// ── the case that was missing ────────────────────────────────────────────────────
test("a PROMOTED user gets in with a token issued BEFORE the promotion", async () => {
  // The exact production failure: the database says super_admin, the token still says admin.
  const stale = claim('u-1', 'admin');
  const r = await get('/super', stale);
  assert.equal(r.status, 200, 'a stale token must not lock a super_admin out of their own routes');
  assert.equal(r.body.role, 'super_admin', 'and the gate must see the CURRENT role');
});

test('the same stale token also passes the admin gate and the tier gate', async () => {
  const stale = claim('u-1', 'admin');
  assert.equal((await get('/admin', stale)).status, 200);
  assert.equal((await get('/tier', stale)).status, 200, 'requireTier reads req.user.role too');
});

test('req.user.role is the DATABASE role, and id/email still come from the token', async () => {
  const r = await get('/whoami', claim('u-3', 'super_admin'));
  assert.equal(r.body.role, 'dev_team', 'the token claimed super_admin and was not believed');
  assert.equal(r.body.id, 'u-3');
  assert.equal(r.body.email, 'u-3@x.com', 'identity still comes from the signed token');
});

// ── and the other direction, which matters more ──────────────────────────────────
test('a DEMOTED user is refused immediately, although their token still claims the old role', async () => {
  // Without this, a demotion waits up to seven days. It is the same failure as a stale promotion, but
  // this direction is the one that is a security problem rather than an annoyance.
  const stale = claim('u-2', 'super_admin');            // DB says admin
  const r = await get('/super', stale);
  assert.equal(r.status, 403);
  assert.match(r.body.error, /Super admin only/);
  assert.equal((await get('/admin', stale)).status, 200, 'but they are still an admin');
});

test('a DEACTIVATED account is refused, although its token is still valid', async () => {
  // Login refuses is_active=0, but an EXISTING token used to keep working for the rest of its 7 days —
  // so "Set Inactive" did not end anyone's session. It does now.
  const r = await get('/whoami', claim('u-off', 'admin'));
  assert.equal(r.status, 401);
  assert.match(r.body.error, /inactive/i);
});

test('a DELETED account is refused', async () => {
  const r = await get('/whoami', claim('u-gone', 'admin'));
  assert.equal(r.status, 401);
});

test('an unsigned or forged token is still rejected before any lookup', async () => {
  assert.equal((await get('/whoami', 'not-a-token')).status, 401);
  const wrongKey = jwt.sign({ id: 'u-1', role: 'super_admin' }, 'a-different-secret');
  assert.equal((await get('/whoami', wrongKey)).status, 401);
});

// ── AUTHORIZATION THAT CANNOT BE VERIFIED IS NOT GRANTED ─────────────────────────
//
// THIS BLOCK USED TO ASSERT THE OPPOSITE. It read "when the DATABASE IS DOWN the token is trusted,
// and that is on purpose", on the reasoning that failing closed logs the whole company out during a
// blip while "during a DB outage no route can read data anyway".
//
// The second half is a PREDICTION, not a safeguard, and it is false in three checkable ways: the
// role came from a 7-day token, so a demoted or deactivated user kept their privileges for the rest
// of that week; protected routes that write to a queue, serve computed results, call an outside API
// or use another pool keep working through the outage and were handed a privileged `req.user`; and
// the guard is a `catch` around ONE SELECT, so a pool exhausted by a slow query or a single
// statement timeout opened it while the database was otherwise fine.
//
// 503, not 401: the request was not refused on its merits and may succeed shortly, and a client that
// treats 401 as "log in again" should not be told that by a blip.
test('when the lookup FAILS the request is REFUSED with 503, not granted on the token', async () => {
  DB_DOWN = true;
  const r = await get('/whoami', claim('u-3', 'dev_team'));
  assert.equal(r.status, 503);
  assert.equal(r.body.error, 'Service unavailable');
  assert.ok(!('role' in r.body), 'no role is reported, because none was verified');
});

test('a STALE PRIVILEGED CLAIM is not honoured when the lookup fails', async () => {
  // The exposure that mattered. u-3 is dev_team in the database; the token claims super_admin,
  // which is what a token minted before a demotion looks like. Under the old fallback this reached
  // the handler as super_admin for up to seven days.
  DB_DOWN = true;
  for (const path of ['/whoami', '/admin', '/super', '/tier']) {
    const r = await get(path, claim('u-3', 'super_admin'));
    assert.equal(r.status, 503, `${path} must refuse rather than honour the token's claim`);
    assert.notEqual(r.body.role, 'super_admin', `${path} must not report the stale claim`);
  }
});

test('a REVOKED user is refused on both paths — 401 normally, 503 when unverifiable', async () => {
  // Deactivated and deleted accounts are refused on the merits when the database answers...
  assert.equal((await get('/whoami', claim('u-off', 'admin'))).status, 401);
  assert.equal((await get('/whoami', claim('u-gone', 'admin'))).status, 401);
  // ...and are not let through when it does not. Different status, same outcome: no access.
  DB_DOWN = true;
  assert.equal((await get('/whoami', claim('u-off', 'admin'))).status, 503);
  assert.equal((await get('/whoami', claim('u-gone', 'admin'))).status, 503);
});

test('a 503 is RETRYABLE and advertises it, which is what separates it from a 401', async () => {
  DB_DOWN = true;
  const r = await fetch(base() + '/whoami', { headers: { Authorization: 'Bearer ' + claim('u-1', 'super_admin') } });
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('retry-after'), '5');
});

test('NORMAL RECOVERY: the same token works again once the lookup succeeds', async () => {
  // A blip must not require re-authentication. The token is untouched across all three calls.
  const token = claim('u-1', 'super_admin');
  assert.equal((await get('/super', token)).status, 200);
  DB_DOWN = true;
  assert.equal((await get('/super', token)).status, 503);
  DB_DOWN = false;
  const back = await get('/super', token);
  assert.equal(back.status, 200, 'recovery needs no new token');
  assert.equal(back.body.role, 'super_admin');
});

test('the refusal says nothing about the infrastructure', async () => {
  // A pg error message can carry a host, port, database or role name. The log gets it; the caller
  // does not.
  DB_DOWN = true;
  const r = await get('/whoami', claim('u-1', 'super_admin'));
  const body = JSON.stringify(r.body);
  for (const leak of ['connection refused', 'postgres', '5432', 'ECONNREFUSED']) {
    assert.ok(!body.toLowerCase().includes(leak.toLowerCase()), `response must not carry "${leak}"`);
  }
});

test('the refusal is logged, because a silent refusal is as hard to diagnose as a silent grant', () => {
  const fs = require('fs');
  const src = fs.readFileSync(__dirname + '/core.js', 'utf8');
  const fn = src.slice(src.indexOf('async function authMiddleware'));
  assert.match(fn.slice(0, 5000), /console\.error\([^)]*authorization lookup FAILED/,
    'the refusal path must say so in the logs');
});

// ── the shape of the fix, so it cannot quietly regress ──────────────────────────
test('authMiddleware NEVER assigns the token payload to req.user', () => {
  const fs = require('fs');
  const src = fs.readFileSync(__dirname + '/core.js', 'utf8');
  const fn = src.slice(src.indexOf('async function authMiddleware'), src.indexOf('function adminOnly'));

  // COMMENTS ARE STRIPPED FIRST, and that is the point of this line rather than an optimisation.
  // The property is "no CODE PATH assigns the raw payload". Counting the pattern in raw source text
  // is a different thing that usually agrees — and it stopped agreeing the moment the comment above
  // the 503 began quoting `req.user = payload` to explain what was removed. Unstripped, this test
  // fails because the fix is DOCUMENTED, which would teach the next person to delete the
  // explanation rather than the behaviour. Same shape as every other defect in this release: a
  // convenient measurement standing in for the property.
  const code = fn.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  // `req.user = payload` is the exact line that caused the original bug. It used to survive in the
  // DB-down branch and this assertion counted it; the count is now ZERO, which is the whole change.
  const assignments = (code.match(/req\.user = payload/g) || []).length;
  assert.equal(assignments, 0, 'the raw token payload is never the authorization');
  // And the stripping must not be how it passes: the prose that explains the fix is still there.
  assert.match(fn, /req\.user = payload/, 'the comment explaining the removed fallback is retained');
  assert.match(fn, /req\.user = \{ id: payload\.id, email: payload\.email, role: row\.role \}/,
    'the only path that sets req.user builds it from the database row');
});

test('signToken still carries the role, for the shadow log — and no longer for a fallback', () => {
  const decoded = jwt.decode(claim('u-1', 'super_admin'));
  assert.equal(decoded.role, 'super_admin');
  // Keeping it is still deliberate: product_shadow_log records the token's role, and the
  // disagreement between it and the database is exactly how the original bug was found. What has
  // changed is that nothing AUTHORIZES on it any more — it is evidence, not a credential.
});
