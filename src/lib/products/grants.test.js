// `checkGrantChange` — the rule that decides whether a product set may be narrowed.
//   node --test src/lib/products/grants.test.js
//
// ── WHY THIS FILE EXISTS, AND WHY IT DID NOT BEFORE ──────────────────────────────
//
// `checkGrantChange` is the authority behind PUT /api/users/:id/products. It had NO unit test.
// Its last-active-super-admin branch — the guard that stops an account being locked out of the only
// screen that can restore it — was covered by exactly ONE assertion anywhere in the repository: an
// HTTP test in src/api/user-products.test.js.
//
// And that test reached the rule only because AUTHORIZATION HAD FAILED. It deactivated `u-super2`
// and then sent the request as `u-super2`; authMiddleware's role lookup threw in the fake, the
// middleware fell back to the token's claim, and the token carried `super_admin` with no
// `is_active` field in it at all. So the single test protecting this rule ran through a deactivated
// account that the database would have refused.
//
// Closing that fail-open made the HTTP test fail honestly, which is how the gap was found. The rule
// is pure, so this is where its properties belong — no server, no fake database, no token.

const { test } = require('node:test');
const assert = require('node:assert');
const { checkGrantChange } = require('./grants');

const ALL = ['abiozen', 'golfnex', 'favly', 'linkabl', 'aros', 'sitenex', 'internal'];
const superA = { id: 'u-super', email: 'a@x.com', role: 'super_admin' };
const superB = { id: 'u-super2', email: 'b@x.com', role: 'super_admin' };
const admin = { id: 'u-mano', email: 'm@x.com', role: 'admin' };

// ── widening is always allowed, and is not the same question ─────────────────────

test('ADDING products is allowed regardless of role or super-admin count', () => {
  const r = checkGrantChange({
    actor: superA, target: superB, current: ['abiozen'], next: ALL, activeSuperAdmins: 1,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.removed, []);
  assert.ok(r.added.includes('internal'));
});

test('an unchanged set is allowed and removes nothing', () => {
  const r = checkGrantChange({
    actor: superA, target: superB, current: ALL, next: ALL, activeSuperAdmins: 1,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.removed, []);
  assert.deepEqual(r.added, []);
});

// ── the last active super admin ──────────────────────────────────────────────────

test('narrowing a super_admin is REFUSED when only one super admin is active', () => {
  const r = checkGrantChange({
    actor: superA, target: superB, current: ALL, next: ['abiozen'], activeSuperAdmins: 1,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'last_super_admin');
  assert.match(r.error, /only active super admin/);
});

test('the refusal is ACTOR-INDEPENDENT — it protects the target, not the caller', () => {
  // This is the property the old HTTP test was reaching for, and the reason it had to invent
  // another account to send the request from. It is a property of the rule, so it is tested here
  // against every actor rather than by giving a deactivated account a working session.
  for (const actor of [superA, admin, { id: 'u-x', email: 'x@x.com', role: 'partner' }]) {
    const r = checkGrantChange({
      actor, target: superB, current: ALL, next: ['abiozen'], activeSuperAdmins: 1,
    });
    assert.equal(r.ok, false, `actor ${actor.role} must not be able to narrow the last super admin`);
    assert.equal(r.code, 'last_super_admin');
  }
});

test('with TWO active super admins, narrowing one is allowed', () => {
  const r = checkGrantChange({
    actor: superA, target: superB, current: ALL, next: ['abiozen'], activeSuperAdmins: 2,
  });
  assert.equal(r.ok, true);
  assert.ok(r.removed.includes('internal'));
});

test('activeSuperAdmins of 0 is treated as the protected case, not as "nobody to protect"', () => {
  // `<= 1`, so zero counts. A count of zero means the caller could not establish that a second
  // super admin exists, and narrowing on that basis is the irreversible direction.
  const r = checkGrantChange({
    actor: superA, target: superB, current: ALL, next: ['abiozen'], activeSuperAdmins: 0,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'last_super_admin');
});

test('a non-super target is narrowable even with one active super admin', () => {
  const r = checkGrantChange({
    actor: superA, target: admin, current: ALL, next: ['abiozen'], activeSuperAdmins: 1,
  });
  assert.equal(r.ok, true);
  assert.ok(r.removed.length);
});

// ── self-narrowing is checked FIRST, which is why the order matters ──────────────

test('SELF-narrowing is refused with self_narrow, and it OUTRANKS last_super_admin', () => {
  // Both conditions hold here: the actor is the target AND the target is the last active super
  // admin. The order decides which message the user sees, and `self_narrow` is the more useful one
  // because it names the way out ("ask another super admin"). Asserted so a reordering is a
  // deliberate change rather than an accident.
  const r = checkGrantChange({
    actor: superA, target: superA, current: ALL, next: ['abiozen'], activeSuperAdmins: 1,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'self_narrow');
  assert.match(r.error, /cannot remove your own products/);
});

test('self-ADDING is fine — self_narrow fires on removal only', () => {
  const r = checkGrantChange({
    actor: superA, target: superA, current: ['abiozen'], next: ['abiozen', 'golfnex'], activeSuperAdmins: 1,
  });
  assert.equal(r.ok, true);
  assert.deepEqual(r.added, ['golfnex']);
});

// ── unknown products are rejected before any narrowing question ──────────────────

test('an unknown product is refused, and that check precedes the narrowing checks', () => {
  const r = checkGrantChange({
    actor: superA, target: superA, current: ALL, next: ['abiozen', 'not-a-product'], activeSuperAdmins: 1,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'unknown_product');
  assert.match(r.error, /not-a-product/);
});

// ── a note recorded rather than "fixed", because the behaviour is the safe one ───

test('an INACTIVE super_admin target also triggers the rule — message is imprecise, refusal is right', () => {
  // The rule keys on `target.role === 'super_admin'`, not on the target being active. So narrowing
  // an INACTIVE super admin while only one is active is refused, and the message says the target
  // "is the only active super admin" — which is not true of an inactive account.
  //
  // Recorded, not changed. The refusal is the safe direction (an inactive super admin is exactly
  // who you would reactivate to recover from a lockout, and stripping their products first removes
  // the way back), and rewording an operator-facing refusal is not in scope here. If it is ever
  // reworded, this test is where the expectation lives.
  const inactiveSuper = { id: 'u-super2', email: 'b@x.com', role: 'super_admin', is_active: 0 };
  const r = checkGrantChange({
    actor: superA, target: inactiveSuper, current: ALL, next: ['abiozen'], activeSuperAdmins: 1,
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'last_super_admin');
});
