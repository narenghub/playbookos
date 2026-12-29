#!/usr/bin/env node
// ── ADD NAMED PEOPLE TO ONE COMPANY'S WORKFORCE DIRECTORY ────────────────────
//
//   node scripts/seed-workforce-member.js --company abiozen --users a@x,b@x --actor you@x
//   node scripts/seed-workforce-member.js --company abiozen --users a@x,b@x --actor you@x --apply
//   echo $?
//
// WHY THIS EXISTS. resolveCompanyForReadSession refuses above one active company unless the person
// has an active office_workforce membership. The supported surface for adding one is
// POST /api/workforce — which is gated by that same resolver. With two companies and zero
// memberships the page that grants membership refuses for want of membership, and no route accepts
// an explicit companyId. That loop is only broken from outside the request path.
//
// ── WHAT IT WILL NOT DO ──────────────────────────────────────────────────────
//
//   · It does not create, modify, re-role or activate any row in `users`. Identities are READ. A
//     lookup that does not find exactly one active match is a REFUSAL, not something to fix here.
//   · It grants no role and expands no privilege. office_workforce says WHICH TENANT a person
//     belongs to; what they may do there is still their role plus adminOnly on each route.
//   · It writes through SCOPE.upsertWorkforceMember, never raw SQL — every office_workforce write
//     belongs in scope.js so there is one place to audit (check-office-scope-discipline.js).
//   · It logs no password, no hash, no token. Emails and user ids only.
//   · It refuses to invent an actor. --actor is a human who is accountable for this grant;
//     a machine-minted or defaulted value would make the audit trail a decoration.
//
// PLAN IS THE DEFAULT. Without --apply it reads, prints the exact rows it would write, and exits 0
// having written nothing. Re-running --apply is idempotent: upsertWorkforceMember updates the one
// row per person per company, so a second run changes nothing and reports so.
//
// REVOKE: node scripts/seed-workforce-member.js --company <slug> --users <ids> --actor <you> --revoke --apply
// which sets active = FALSE through the same accessor. Revocation takes effect on the next read —
// resolveCompanyForReadSession filters on active = TRUE.
'use strict';

const SCOPE = require('../src/lib/office/scope.js');
const { query } = require('../src/lib/db.js');

function arg(name) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 ? process.argv[i + 1] : null;
}
const has = (name) => process.argv.includes('--' + name);

const FAIL = (msg) => { console.error('REFUSED: ' + msg); process.exit(1); };

(async () => {
  const slug = (arg('company') || '').trim();
  const users = (arg('users') || '').split(',').map(s => s.trim()).filter(Boolean);
  const actor = (arg('actor') || '').trim();
  let actorId = null, actorEmail = null;
  const apply = has('apply');
  const revoke = has('revoke');

  if (!slug) FAIL('--company <slug> is required. This script never guesses a tenant.');
  if (!users.length) FAIL('--users <id,id> is required. There is no wildcard and no "all admins".');
  if (!actor) FAIL('--actor <your id> is required: a membership grant with no record of who made it is not a record.');
  if (new Set(users).size !== users.length) FAIL('--users contains duplicates; list each person once.');

  // ── ROLES THAT MAY HOLD A MEMBERSHIP, AND MAY GRANT ONE ────────────────────
  //
  // office_workforce decides which tenant's review queue a person sees, and the
  // queue holds approvals for outbound commercial mail. A membership is
  // therefore not a neutral directory entry, and the first version of this
  // script read `role` only to print it.
  const ELIGIBLE = new Set(['admin', 'super_admin']);

  // ── the ACTOR is verified, not taken on the word of the flag ───────────────
  //
  // --actor was any string. It is written to added_by as the accountable human,
  // so an unverified value makes the audit trail decorative: a typo, a departed
  // colleague or an invented name would all have been recorded as the authority
  // for the grant. It is NOT an authenticated session and this script does not
  // pretend otherwise — it proves the named person exists, is active and holds a
  // role that could have granted this, and records exactly that name.
  {
    const a = await query(
      `SELECT id, email, role, COALESCE(is_active, 1) AS is_active FROM users
        WHERE id = $1 OR lower(email) = $2`, [actor, actor.toLowerCase()]);
    if (a.rows.length === 0) FAIL(`--actor '${actor}' matches no user; the accountable human must be a real identity`);
    if (a.rows.length > 1) FAIL(`--actor '${actor}' matches ${a.rows.length} users; pass the exact id`);
    const who = a.rows[0];
    if (Number(who.is_active) !== 1) FAIL(`--actor '${actor}' is not an active user`);
    if (!ELIGIBLE.has(who.role)) {
      FAIL(`--actor '${actor}' holds role '${who.role}'; only ${[...ELIGIBLE].join(' or ')} may grant a membership`);
    }
    // added_by records the RESOLVED user id, not the string typed on the command
    // line: an email can be changed later, and then the audit trail points at a
    // name that no longer identifies anybody.
    actorId = who.id;
    actorEmail = who.email;
  }

  // ── the company: exactly one, active, by slug
  const co = await query(`SELECT id, slug, display_name, status FROM companies WHERE slug = $1`, [slug]);
  if (co.rows.length === 0) FAIL(`no company has slug '${slug}'`);
  if (co.rows.length > 1) FAIL(`slug '${slug}' matches ${co.rows.length} companies`);
  const company = co.rows[0];
  if (company.status !== 'active') FAIL(`company '${slug}' is ${company.status}, not active`);

  // ── the people: each must already exist and be active. Read only.
  const found = await query(
    // is_active INTEGER, not a `status` column — users has no status. My first
    // version read COALESCE(status,'active') and would have failed on every run.
    `SELECT id, email, role, COALESCE(is_active, 1) AS is_active FROM users
      WHERE id = ANY($1) OR lower(email) = ANY($2)`,
    [users, users.map(u => u.toLowerCase())]);

  const resolved = [];
  for (const u of users) {
    const hits = found.rows.filter(r => r.id === u || String(r.email).toLowerCase() === u.toLowerCase());
    if (hits.length === 0) FAIL(`'${u}' matches no user. Identities are read here, never created.`);
    if (hits.length > 1) FAIL(`'${u}' matches ${hits.length} users; pass the exact user id`);
    const row = hits[0];
    if (Number(row.is_active) !== 1) FAIL(`user '${u}' is not active (is_active=${row.is_active})`);
    if (!ELIGIBLE.has(row.role)) {
      FAIL(`user '${u}' holds role '${row.role}'; a workforce membership is only for ${[...ELIGIBLE].join(' or ')}`);
    }
    resolved.push(row);
  }

  // ── what is already true, so a re-run can report "no change" honestly
  // Through the accessor, not raw SQL: check-office-scope-discipline.js flags a
  // kernel-table read anywhere outside scope.js, and it refused this script twice.
  const ctx = Object.freeze({ companyId: company.id, objectiveId: null, source: 'seed_workforce' });
  const existing = await SCOPE.listWorkforce(ctx, { includeInactive: true }, { query });
  const wanted = new Set(resolved.map(r => r.id));
  const current = new Map(existing.filter(r => wanted.has(r.user_id)).map(r => [r.user_id, r.active]));

  // ── ALREADY A MEMBER OF ANOTHER ACTIVE TENANT ──────────────────────────────
  //
  // resolveCompanyForReadSession refuses a person who is an active member of two
  // companies — correctly, since nothing can say which queue they meant. Granting
  // a second membership therefore does not widen their access, it REVOKES it by
  // making it ambiguous: the person silently loses the queue they had. Refuse
  // rather than hand someone a grant whose effect is the opposite of its name.
  if (!revoke) {
    // Through SCOPE.activeCompanyIdsForUser — the accessor added for the
    // resolver, which answers exactly this question and already filters to active
    // memberships of active companies. My first version joined office_workforce
    // directly and check-office-scope-discipline.js refused it, for the eighth
    // time in this session.
    const clash = [];
    for (const r of resolved) {
      const ids = await SCOPE.activeCompanyIdsForUser(r.id, { query });
      for (const id of ids) if (id !== company.id) clash.push({ user_id: r.id, company_id: id });
    }
    if (clash.length) {
      const list = clash.map(c => `${c.user_id} already in company ${c.company_id}`).join('; ');
      FAIL(`refusing: ${list}. A second active membership makes the read session AMBIGUOUS and the `
        + 'person loses the queue they have. Revoke the other membership first.');
    }
  }

  const wantActive = !revoke;
  const plan = resolved.map(r => ({
    user_id: r.id, email: r.email, role: r.role,
    from: current.has(r.id) ? (current.get(r.id) ? 'active' : 'inactive') : 'absent',
    to: wantActive ? 'active' : 'inactive',
  }));
  const changes = plan.filter(p => p.from !== p.to);

  console.log(`company : ${company.display_name} (${company.slug}) ${company.id}`);
  console.log(`actor   : ${actorEmail} (${actorId})`);
  console.log(`action  : ${revoke ? 'REVOKE membership' : 'GRANT membership'}`);
  console.log(`\nexact rows (${plan.length}):`);
  for (const p of plan) {
    console.log(`  ${p.from === p.to ? '= ' : '→ '}${p.user_id}  ${p.email}  role=${p.role}  ${p.from} -> ${p.to}`);
  }
  console.log(`\n${changes.length} row(s) would change, ${plan.length - changes.length} already correct.`);

  if (!apply) {
    console.log('\nPLAN ONLY. Nothing was written. Re-run with --apply to write.');
    process.exit(0);
  }
  if (!changes.length) {
    console.log('\nNothing to do: every row is already as requested.');
    process.exit(0);
  }

  // ── one transaction. A half-applied pair is worse than none: two reviewers in one tenant is the
  // point, and granting one of them leaves an approval nobody can counter-sign.
  const { connect } = require('../src/lib/db.js');
  const client = await connect();
  try {
    await client.query('BEGIN');
    const tq = (t, p) => client.query(t, p);
    // ── CONCURRENT CONFLICTING CHANGES ────────────────────────────────────────
    //
    // Two operators running this at once, or one running it while somebody uses
    // POST /api/workforce, interleaved freely: the plan was computed before BEGIN,
    // so each would overwrite the other's decision and the second would report
    // success for a state it never saw. Serialize per company and RE-READ, so a
    // change that landed in between is noticed rather than clobbered.
    await tq(`SELECT pg_advisory_xact_lock(hashtext($1))`, ['office_workforce:' + company.id]);
    {
      const fresh = await SCOPE.listWorkforce(ctx, { includeInactive: true }, { query: tq });
      const now = new Map(fresh.filter(r => wanted.has(r.user_id)).map(r => [r.user_id, r.active]));
      for (const r of resolved) {
        const was = current.has(r.id) ? current.get(r.id) : null;
        const is = now.has(r.id) ? now.get(r.id) : null;
        if (was !== is) {
          throw new Error(`'${r.id}' changed between plan and apply (${was} -> ${is}); re-run the plan`);
        }
      }
    }
    for (const r of resolved) {
      await SCOPE.upsertWorkforceMember(ctx, {
        userId: r.id, displayName: r.email, active: wantActive, upsertedBy: actorId,
      }, { query: tq });
    }
    // Verify INSIDE the transaction, before commit: the write must be exactly what was planned.
    const all = await SCOPE.listWorkforce(ctx, { includeInactive: true }, { query: tq });
    const after = all.filter(r => wanted.has(r.user_id));
    if (after.length !== resolved.length) {
      throw new Error(`expected ${resolved.length} rows, found ${after.length}`);
    }
    const wrong = after.filter(r => r.active !== wantActive);
    if (wrong.length) throw new Error(`${wrong.length} row(s) did not reach active=${wantActive}`);
    await client.query('COMMIT');
    console.log(`\nAPPLIED. ${after.length} membership row(s) now active=${wantActive}.`);
    console.log('Revoke with the same command plus --revoke --apply.');
    process.exit(0);
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    console.error('ROLLED BACK: ' + e.message);
    process.exit(1);
  } finally {
    client.release();
  }
})().catch(e => { console.error('REFUSED: ' + e.message); process.exit(1); });
