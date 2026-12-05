// Answers authMiddleware's AUTHORIZATION LOOKUP inside a test's fake `db.query`.
//
// ── WHY THIS EXISTS, AND IT IS NOT CONVENIENCE ───────────────────────────────────
//
// `authMiddleware` used to FAIL OPEN: when `SELECT role, is_active FROM users WHERE id = $1` threw,
// it fell back to `req.user = payload` — the role claim baked into a seven-day JWT.
//
// Most route tests mock `db.query` with a dispatch over SQL shapes that ends in
// `throw new Error('unexpected SQL in fake: ' + sql)`, and none of them handled that SELECT. So the
// lookup threw on every single request, the middleware fell back, and the tests passed.
//
// WHICH MEANS THOSE TESTS WERE NOT TESTING WHAT THEY SAID THEY WERE. A test named
// "GET /content without intelligence tier (sales_team) → 403" was asserting that a gate refuses a
// role taken FROM THE TOKEN. The database role — the thing the middleware was rewritten in
// 2026-09-28 to read, after a stale token made the same button work in one tab and 403 in another —
// was never consulted in those files at all. The fail-open was holding up the suite, and nothing
// said so, because a test that passes for the wrong reason looks exactly like a test that passes.
//
// Closing the fail-open surfaced all of it at once. The fix is for the fakes to answer the question
// the middleware actually asks, and that is all this module does.
//
// ── USAGE ────────────────────────────────────────────────────────────────────────
//
//   const { answerAuthSql, roleFromIdSuffix } = require('../lib/auth-test-helpers');
//
//   db.query = async (sql, params = []) => {
//     const auth = answerAuthSql(sql, params, roleFromIdSuffix);
//     if (auth) return auth;
//     ... the test's own SQL shapes ...
//     throw new Error('unexpected SQL in fake: ' + sql);
//   };
//
// Put it FIRST. A fake that reaches its own dispatch before answering the auth lookup is a fake that
// can still throw on it, which is the state this module exists to end.

// The exact two statements authMiddleware issues. Anchored, so a fake does not accidentally answer
// some other query about `users` that a test meant to assert on.
const AUTH_LOOKUP = /^SELECT\s+role,\s*is_active\s+FROM\s+users\s+WHERE\s+id\s*=\s*\$1/i;
const LAST_LOGIN = /^UPDATE\s+users\s+SET\s+last_login/i;

/**
 * Resolver for the widespread `id: 'u-' + role` convention — `u-sales_team` is a sales_team user.
 *
 * It returns `is_active: 1` as a NUMBER, not `true`, because that is what this schema stores
 * (`users.is_active` is an INTEGER) and `authMiddleware` accepts either. A fake that returns `true`
 * where the database returns `1` is a fake that can pass a test the database would fail.
 */
function roleFromIdSuffix(id) {
  if (typeof id !== 'string' || !id.startsWith('u-')) return null;
  return { role: id.slice(2), is_active: 1 };
}

/**
 * Build a resolver from an explicit map: `{ 'u-1': { role: 'admin', is_active: 1 } }`.
 * A missing key resolves to no row, which `authMiddleware` treats as a deleted account (401) —
 * the same answer the database would give.
 */
function usersMap(map) {
  return (id) => (Object.prototype.hasOwnProperty.call(map, id) ? map[id] : null);
}

/**
 * If `sql` is one of authMiddleware's own statements, answer it. Otherwise return `null` so the
 * caller's dispatch continues.
 *
 * `resolve` is a function `(id) => row | null`, or a plain map (wrapped with `usersMap`).
 * Returning `null` from the resolver means "no such user", which is a 401 — distinct from throwing,
 * which is now a 503. Tests that want the unverifiable case should make `db.query` itself throw,
 * not make the resolver return null.
 */
function answerAuthSql(sql, params = [], resolve = roleFromIdSuffix) {
  const text = String(sql || '').trim();

  // Fire-and-forget in authMiddleware; its result is never read, but an unanswered one throws.
  if (LAST_LOGIN.test(text)) return { rows: [] };

  if (!AUTH_LOOKUP.test(text)) return null;

  const fn = typeof resolve === 'function' ? resolve : usersMap(resolve || {});
  const row = fn(params[0]);
  return { rows: row ? [row] : [] };
}

module.exports = { answerAuthSql, roleFromIdSuffix, usersMap, AUTH_LOOKUP, LAST_LOGIN };
