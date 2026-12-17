#!/usr/bin/env node
// ── THE AUTHORIZATION BOUNDARY, EXERCISED OVER REAL HTTP ────────────────────
//
//   DATABASE_URL=... APP_PORT=3399 node scripts/check-auth-boundary-db.js ; echo $?
//
// Exit: 0 every assertion held · 1 one failed · 3 not executed
//
// ── WHAT THIS IS FOR, AND WHAT IT REFUSES TO COUNT AS EVIDENCE ──────────────
//
// Owner directive 2026-12-05 item 6: "Do not treat a temporary write-role user as proof of tenant
// isolation. Verify the actual authorization boundary, cross-company refusals, employee permissions,
// session expiration and revocation."
//
// That instruction is the whole design of this file. Creating one restricted user and watching a
// page render proves that ONE identity can read ONE thing. It says nothing about whether a DIFFERENT
// identity is refused, which is the property. So every assertion here is a REFUSAL or a transition,
// and each is made with a real token against a listening server — not by calling a predicate.
//
// Cross-company refusal is NOT re-proved here: scripts/check-office-isolation-db.js already does it
// properly, by removing each mechanism, showing the leak, and restoring it by content hash. This
// covers the part nothing covered — revocation, role re-read, and session expiry.
//
// ── THE RULES ───────────────────────────────────────────────────────────────
//
//   1  Fixtures are created with ids this script generates, and removed by those ids in a finally.
//      Never by pattern, never by recency, never "WHERE email LIKE".
//   2  It REFUSES to run against a production host by name.
//   3  A precondition that cannot be met is NOT EXECUTED (3), never a pass.

'use strict';

const jwt = require('jsonwebtoken');
const { query } = require('../src/lib/db');

const PORT = process.env.APP_PORT || process.env.PORT || 3399;
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = process.env.JWT_SECRET;

let pass = 0;
let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.error(`  FAIL  ${m}${d ? `\n        ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);

// A production host must never see this script: it writes users.
const PROD = [/railway\.internal/i, /rlwy\.net/i, /one\.playnexa\.ai/i, /playbookos-production/i];
function assertNotProd(url) {
  for (const re of PROD) {
    if (re.test(url)) {
      console.error(`REFUSED: DATABASE_URL matches ${re} — this script creates users and will not `
        + 'run against production.');
      process.exit(3);
    }
  }
}

const token = (payload, opts = {}) => jwt.sign(payload, SECRET, { expiresIn: '7d', ...opts });

async function get(path, tok) {
  const r = await fetch(`${BASE}${path}`, {
    headers: tok ? { Authorization: `Bearer ${tok}` } : {},
  });
  return { status: r.status };
}

(async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('NOT EXECUTED  DATABASE_URL is not set, so no user fixture can be created.');
    process.exit(3);
  }
  assertNotProd(url);
  if (!SECRET) {
    console.error('NOT EXECUTED  JWT_SECRET is not set, so no token can be minted that the server '
      + 'would accept. A test that mints tokens the server rejects for the WRONG reason is worse '
      + 'than no test.');
    process.exit(3);
  }

  // The server must already be listening. Checking first means a missing server is NOT EXECUTED
  // rather than a wall of failed assertions blamed on authorization.
  try {
    const h = await fetch(`${BASE}/health`, { signal: AbortSignal.timeout(4000) });
    if (!h.ok) throw new Error(`/health answered ${h.status}`);
  } catch (e) {
    console.error(`NOT EXECUTED  no server answering ${BASE}/health (${e.message}). `
      + 'Start one, or run this through scripts/check-auth-boundary.sh.');
    process.exit(3);
  }

  console.log('──────────────────────────────────────────────────────────────────────────────');
  console.log('AUTHORIZATION BOUNDARY — revocation, role re-read, session expiry');
  console.log('──────────────────────────────────────────────────────────────────────────────\n');

  // A protected staff route. /api/auth/me is the cheapest thing that requires a valid identity.
  const PROTECTED = '/api/auth/me';
  const made = [];

  try {
    // ── anonymous ────────────────────────────────────────────────────────────
    const anon = await get(PROTECTED);
    anon.status === 401
      ? ok(`an anonymous request to ${PROTECTED} is refused (401)`)
      : bad(`anonymous got ${anon.status}, expected 401`);

    // ── a fixture employee ───────────────────────────────────────────────────
    const id = `authchk-${Date.now().toString(36)}`;
    const email = `${id}@authcheck.test`;
    await query(
      `INSERT INTO users (id, email, name, role, is_active, password_hash)
       VALUES ($1, $2, 'Auth Boundary Fixture', 'procurement_team', 1, 'x')`,
      [id, email],
    );
    made.push(id);
    ok(`fixture employee ${id} created, role procurement_team, is_active true`);

    const tok = token({ id, email, role: 'procurement_team' });

    const live = await get(PROTECTED, tok);
    live.status === 200
      ? ok('a valid token for an ACTIVE employee is accepted (200)')
      : bad(`an active employee got ${live.status}, expected 200`,
        'every refusal below would be meaningless if the accept case did not work');

    // ── REVOCATION, which is the one that matters ────────────────────────────
    //
    // There is no token denylist and no token-version claim. core.js signs for 7 days, so the
    // question is whether a revoked employee's EXISTING token keeps working. authMiddleware
    // re-reads `role, is_active` per request (core.js:50), which is the mechanism — this asserts
    // the mechanism actually bites, using the SAME token that just succeeded.
    await query('UPDATE users SET is_active = 0 WHERE id = $1', [id]);
    const revoked = await get(PROTECTED, tok);
    [401, 403].includes(revoked.status)
      ? ok(`after is_active=0 the SAME unexpired token is refused (${revoked.status}) — `
        + 'revocation does not wait for the 7-day expiry')
      : bad(`a revoked employee's existing token still got ${revoked.status}`,
        'This is the finding that matters: with no denylist, is_active is the ONLY revocation '
        + 'mechanism. If it does not bite per request, a dismissed employee keeps access for days.');

    // ── and it is reversible, so the check is not just "everything 401s" ─────
    await query('UPDATE users SET is_active = 1 WHERE id = $1', [id]);
    const restored = await get(PROTECTED, tok);
    restored.status === 200
      ? ok('re-activating restores access with the same token — the refusal tracked is_active, '
        + 'not some unrelated failure')
      : bad(`re-activated employee got ${restored.status}, expected 200`,
        'without this, the revocation assertion above could be passing for the wrong reason');

    // ── ROLE IS READ FROM THE DATABASE, NOT FROM THE TOKEN ───────────────────
    //
    // The 2026-09-29 incident was a stale session: product_shadow_log recorded 178 requests
    // carrying `role: admin` from a token minted before the role changed. The documented fix is
    // that authMiddleware re-reads the role per request, so the database wins.
    //
    // Tested in BOTH directions, because one direction can pass for the wrong reason. A refusal
    // alone could mean the route is simply broken; a grant alone could mean the gate is absent.
    //
    // /api/approvals is `authMiddleware, adminOnly` with no body and no company resolution, so the
    // ONLY thing standing in the way is the role. (/api/federal/opportunities, which an earlier
    // version of this used, does not exist — it returned 404 and proved nothing. A test aimed at a
    // route that is not there is indistinguishable from a passing one.)
    const ADMIN_ONLY = '/api/approvals';

    // (a) the token LIES upward: it claims super_admin while the row says procurement_team.
    const lieUp = token({ id, email, role: 'super_admin' });
    const denied = await get(ADMIN_ONLY, lieUp);
    [401, 403].includes(denied.status)
      ? ok(`a token CLAIMING super_admin over a procurement_team row is refused on ${ADMIN_ONLY} `
        + `(${denied.status}) — a forged role claim buys nothing`)
      : bad(`a forged super_admin claim got ${denied.status} on ${ADMIN_ONLY}`,
        'This is the 2026-09-29 stale-session defect exactly. If it passes, anyone holding any '
        + 'valid token can self-promote.');

    // (b) and the token LIES downward: the row is promoted to admin while the token still claims
    // procurement_team. If the database is really the authority, the SAME low-claim token now
    // works — which also proves the refusal in (a) was the role and not a broken route.
    await query("UPDATE users SET role = 'admin' WHERE id = $1", [id]);
    const granted = await get(ADMIN_ONLY, tok);          // tok claims procurement_team
    granted.status === 200
      ? ok('after promoting the ROW to admin, a token still claiming procurement_team is accepted '
        + '— the database is the authority in both directions, and (a) was the role, not a 404')
      : bad(`a promoted row with a low-claim token got ${granted.status}, expected 200`,
        'Without this the refusal above is unfalsifiable: a route that refuses everyone looks '
        + 'identical to a route that enforces roles correctly.');
    await query("UPDATE users SET role = 'procurement_team' WHERE id = $1", [id]);

    // ── SESSION EXPIRY ──────────────────────────────────────────────────────
    const expired = token({ id, email, role: 'procurement_team' }, { expiresIn: '-1s' });
    const exp = await get(PROTECTED, expired);
    exp.status === 401
      ? ok('an EXPIRED token is refused (401) — the 7-day window is enforced, not decorative')
      : bad(`an expired token got ${exp.status}, expected 401`);

    // ── A TOKEN THIS SERVER DID NOT SIGN ────────────────────────────────────
    const forged = jwt.sign({ id, email, role: 'super_admin' }, `${SECRET}-wrong`, { expiresIn: '7d' });
    const fg = await get(PROTECTED, forged);
    fg.status === 401
      ? ok('a token signed with a different secret is refused (401)')
      : bad(`a wrong-secret token got ${fg.status}, expected 401`);

    // ── AN IDENTITY THAT DOES NOT EXIST ─────────────────────────────────────
    const ghost = token({ id: 'authchk-nonexistent', email: 'ghost@authcheck.test', role: 'super_admin' });
    const gh = await get(PROTECTED, ghost);
    [401, 403].includes(gh.status)
      ? ok(`a well-signed token for a user id that does not exist is refused (${gh.status})`)
      : bad(`a token for a nonexistent user got ${gh.status}`,
        'A signature proves the token was minted here. It does not prove the person still exists.');

    // ── WHAT THIS CANNOT TEST, SAID OUT LOUD ────────────────────────────────
    //
    // core.js:59 logs "role lookup FAILED … falling back to the token's claims" and proceeds on the
    // JWT's role when the database read throws. That is a deliberate availability choice and it is
    // also a fail-OPEN: during a database outage, a revoked employee's unexpired token would be
    // honoured with whatever role it was minted with. Breaking the database mid-request from here
    // would prove nothing about production, so this is reported as a code finding rather than
    // dressed up as a test.
    note('NOT TESTED, and a real exposure: core.js:59 falls back to the TOKEN\'S role claims when '
      + 'the per-request role lookup throws. During a DB outage a revoked token is honoured with '
      + 'its baked-in role. Fail-open by design — worth an owner decision, not a silent default.');
  } catch (e) {
    bad(`the boundary check threw: ${e.message}`);
  } finally {
    // By explicit id. Only what this run created.
    for (const id of made) {
      try { await query('DELETE FROM users WHERE id = $1', [id]); } catch { /* reported below */ }
    }
    const left = made.length
      ? (await query('SELECT COUNT(*)::int n FROM users WHERE id = ANY($1)', [made])).rows[0].n
      : 0;
    left === 0
      ? ok(`cleanup: all ${made.length} fixture employee(s) removed by id`)
      : bad(`${left} fixture employee row(s) remain`, 'they were created by this run and must go');
  }

  console.log('\n──────────────────────────────────────────────────────────────────────────────');
  console.log(`  ${pass} assertion(s) passed · ${fail} failed`);
  if (fail) {
    console.log('\nFAIL  the authorization boundary did not hold as designed.');
    process.exit(1);
  }
  console.log('\nPASS  revocation bites per request, permissions come from the database, expired and '
    + 'wrong-secret tokens are refused.');
  process.exit(0);
}()).catch((e) => { console.error(`NOT EXECUTED  ${e.stack || e.message}`); process.exit(3); });
