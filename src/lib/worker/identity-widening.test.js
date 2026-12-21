'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const IDENTITY = require('./identity');

// WHY THIS FILE EXISTS
//
// The widening guard in identity.js — the one that decides whether a token may be minted with
// synthetic_only=false or exec:hardware/exec:gui — had NO test of any kind. It shipped with an
// id-only actor lookup while every route in this codebase names its actor by EMAIL
// (`actorOf` = req.user.email || req.user.id). On 2026-12-21 that refused the founder's own
// authorized widening with "naren@abiozen.com is not a user".
//
// That failure shape is worth naming: a field mismatch that refuses, and whose message reads like
// the control working correctly. A guard that fails closed is still wrong if it fails closed for a
// reason that has nothing to do with the thing it guards, and a missing test is why nobody knew.

function fakeDeps(users = []) {
  const calls = [];
  return {
    calls,
    deps: {
      query: async (sql, params) => {
        calls.push({ sql, params });
        if (/FROM users/i.test(sql)) {
          // The fake HONOURS the WHERE clause rather than matching both columns regardless.
          // Without this, these tests pass against the old id-only lookup too — and a test that
          // passes with and without the fix proves nothing. `matchesEmail` is read from the SQL
          // the function actually emitted.
          const needle = String(params[0]).toLowerCase();
          const matchesEmail = /email/i.test(sql);
          return { rows: users.filter((u) => String(u.id).toLowerCase() === needle
            || (matchesEmail && String(u.email || '').toLowerCase() === needle)) };
        }
        if (/INSERT INTO/i.test(sql)) return { rows: [] };
        return { rows: [] };
      },
      now: () => Date.UTC(2026, 11, 21),
    },
  };
}

const ADMIN = { id: 'u-1', email: 'naren@abiozen.com', role: 'super_admin', is_active: true };

// ── THE PRODUCTION DEFECT ──────────────────────────────────────────────────

test('an administrator named by EMAIL can authorize a widened grant', async () => {
  // The exact call the Cloud Office page makes: createdBy is the email, because actorOf returns it.
  const { deps } = fakeDeps([ADMIN]);
  const out = await IDENTITY.createEnrollmentToken(
    { label: 'office-imac', syntheticOnly: false, createdBy: 'naren@abiozen.com' }, deps);
  assert.ok(out && out.token, 'a token must be minted');
});

test('the same administrator named by ID still works, so the fix is additive', async () => {
  const { deps } = fakeDeps([ADMIN]);
  const out = await IDENTITY.createEnrollmentToken(
    { label: 'office-imac', syntheticOnly: false, createdBy: 'u-1' }, deps);
  assert.ok(out && out.token);
});

test('email matching is case-insensitive', async () => {
  const { deps } = fakeDeps([ADMIN]);
  const out = await IDENTITY.createEnrollmentToken(
    { label: 'office-imac', syntheticOnly: false, createdBy: 'Naren@Abiozen.COM' }, deps);
  assert.ok(out && out.token);
});

// ── THE GUARD ITSELF, WHICH MUST STILL REFUSE ──────────────────────────────

test('an unknown actor is still refused', async () => {
  const { deps } = fakeDeps([ADMIN]);
  await assert.rejects(
    () => IDENTITY.createEnrollmentToken(
      { label: 'x', syntheticOnly: false, createdBy: 'nobody@example.com' }, deps),
    /is not a user/);
});

test('an absent actor is still refused', async () => {
  const { deps } = fakeDeps([ADMIN]);
  await assert.rejects(
    () => IDENTITY.createEnrollmentToken({ label: 'x', syntheticOnly: false }, deps),
    /requires createdBy naming an administrator/);
});

test('a deactivated administrator is still refused', async () => {
  const { deps } = fakeDeps([{ ...ADMIN, is_active: false }]);
  await assert.rejects(
    () => IDENTITY.createEnrollmentToken(
      { label: 'x', syntheticOnly: false, createdBy: 'naren@abiozen.com' }, deps),
    /deactivated account/);
});

test('a non-admin role is still refused', async () => {
  const { deps } = fakeDeps([{ ...ADMIN, role: 'analyst' }]);
  await assert.rejects(
    () => IDENTITY.createEnrollmentToken(
      { label: 'x', syntheticOnly: false, createdBy: 'naren@abiozen.com' }, deps),
    /requires admin or super_admin/);
});

test('an ambiguous actor is refused rather than resolved arbitrarily', async () => {
  // Two rows matching one needle would make "who authorized this" unanswerable.
  const { deps } = fakeDeps([ADMIN, { id: 'naren@abiozen.com', email: 'other@x.com', role: 'admin', is_active: true }]);
  await assert.rejects(
    () => IDENTITY.createEnrollmentToken(
      { label: 'x', syntheticOnly: false, createdBy: 'naren@abiozen.com' }, deps),
    /ambiguous/);
});

// ── THE OTHER WIDENING TRIGGERS ────────────────────────────────────────────

test('exec:hardware and exec:gui are widenings too, and take the same path', async () => {
  for (const cap of ['exec:hardware', 'exec:gui']) {
    const { deps } = fakeDeps([ADMIN]);
    // Refused for a non-user...
    await assert.rejects(
      () => IDENTITY.createEnrollmentToken(
        { label: 'x', capabilities: [cap], createdBy: 'nobody@example.com' }, deps),
      /is not a user/, `${cap} must be guarded`);
    // ...and allowed for the administrator, by email.
    const { deps: d2 } = fakeDeps([ADMIN]);
    const out = await IDENTITY.createEnrollmentToken(
      { label: 'x', capabilities: [cap], createdBy: 'naren@abiozen.com' }, d2);
    assert.ok(out && out.token, `${cap} must be mintable by a real admin`);
  }
});

// ── THE CONTROL: A RESTRICTED TOKEN NEEDS NO ADMINISTRATOR ─────────────────

test('a restricted token does not consult the users table at all', async () => {
  const { deps, calls } = fakeDeps([]);
  const out = await IDENTITY.createEnrollmentToken(
    { label: 'office-imac', syntheticOnly: true, createdBy: 'whoever' }, deps);
  assert.ok(out && out.token);
  assert.ok(!calls.some((c) => /FROM users/i.test(c.sql)),
    'the widening guard must not run for a synthetic-only token');
});
