'use strict';
/**
 * Two active companies, and which one a person may see.
 *
 * resolveCompanyForReadSession refused outright whenever more than one active
 * company existed, with a comment stating that no user-to-company mapping
 * existed "anywhere in this system: not a column on users, not a membership
 * table, nothing". That was STALE. office_workforce is exactly that mapping, and
 * scope.js already uses it as a membership gate. The resolver simply never
 * consulted it, so the production Approvals page refused — and so did
 * POST /api/workforce, the one surface that would have configured membership,
 * because it is gated by the same resolver. A closed loop.
 *
 * What must stay true, and is asserted below: resolution happens ONLY from an
 * explicit recorded membership. No default, no first-row, and an AMBIGUOUS
 * answer is refused as loudly as no answer.
 *
 * Disposable database, synthetic admins, no network, no provider, no spend.
 */
const DISPOSABLE = require('./lib/pg-disposable.js');
let CTX;

let pass = 0, fail = 0;
const ok = (label, cond, detail) => {
  if (cond) { pass++; console.log('  ok    ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (detail ? ' — ' + detail : '')); }
};
const refusal = async (fn) => {
  try { const r = await fn(); return { resolved: r }; }
  catch (e) { return { name: e.name, message: e.message }; }
};

(async () => {
  const db = await DISPOSABLE.create({ label: 'tenant-membership' });
  process.env.DATABASE_URL = db.url;
  process.env.MIGRATION_DATABASE_URL = db.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = require('node:crypto').randomBytes(24).toString('hex');
  process.env.JWT_SECRET = process.env.JWT_SECRET || require('node:crypto').randomBytes(32).toString('hex');
  CTX = require('../src/lib/office/context.js');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, max: 4 });
  const query = (t, p) => pool.query(t, p);
  const deps = { query };
  const uuid = () => require('node:crypto').randomUUID();

  const CO_A = uuid(), CO_B = uuid();
  const ADMIN_A = 'admin-a@fixture.invalid';       // member of A only
  const ADMIN_A2 = 'admin-a2@fixture.invalid';     // member of A only — the second approver
  const ADMIN_B = 'admin-b@fixture.invalid';       // member of B only
  const UNMAPPED = 'nobody@fixture.invalid';       // member of nothing
  const BOTH = 'both@fixture.invalid';             // member of A and B

  // Through scope.js's own writer, NOT raw SQL — check-office-scope-discipline.js
  // flags a kernel-table write anywhere else, including in a harness, and it was
  // right to flag my first version.
  const SCOPE = require('../src/lib/office/scope.js');
  const ctxFor = (companyId) => Object.freeze({ companyId, objectiveId: null, source: 'fixture' });
  const addMember = (companyId, userId, active = true) => SCOPE.upsertWorkforceMember(
    ctxFor(companyId), { userId, displayName: userId, active, upsertedBy: 'fixture' }, { query });

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok('the migration chain applies', mig && mig.ok, JSON.stringify((mig && mig.failed || []).slice(0, 2)));

    // ── ONE active company: unchanged behaviour. This is the single-tenant
    // deployment that works today and must keep working.
    await query(`UPDATE companies SET status = 'archived' WHERE status = 'active'`);
    await query(`INSERT INTO companies (id, slug, display_name, status)
                 VALUES ($1,'alpha','Alpha','active')`, [CO_A]);
    const single = await CTX.resolveCompanyForReadSession({ userId: UNMAPPED }, deps);
    ok('ONE company: resolves for an unmapped user, exactly as before',
       single.companyId === CO_A, JSON.stringify(single));
    ok('  …and the context carries the acting identity',
       single.userId === UNMAPPED && single.source === 'read_session', JSON.stringify(single));
    ok('  …and is frozen', Object.isFrozen(single));

    // ── TWO active companies: the production situation
    await query(`INSERT INTO companies (id, slug, display_name, status)
                 VALUES ($1,'beta','Beta','active')`, [CO_B]);

    const unmapped = await refusal(() => CTX.resolveCompanyForReadSession({ userId: UNMAPPED }, deps));
    ok('TWO companies, no membership: REFUSED, never defaulted',
       unmapped.name === 'NoCompanyContext', JSON.stringify(unmapped).slice(0, 160));
    ok('  …and the refusal says the person is not a member, not "no mapping exists"',
       /not an active member/.test(String(unmapped.message)), String(unmapped.message).slice(0, 120));

    await addMember(CO_A, ADMIN_A);
    await addMember(CO_A, ADMIN_A2);
    await addMember(CO_B, ADMIN_B);

    const a = await CTX.resolveCompanyForReadSession({ userId: ADMIN_A }, deps);
    ok('an A member resolves to A', a.companyId === CO_A, JSON.stringify(a));
    const a2 = await CTX.resolveCompanyForReadSession({ userId: ADMIN_A2 }, deps);
    ok('the SECOND A admin also resolves to A (two reviewers, one tenant)', a2.companyId === CO_A);
    const b = await CTX.resolveCompanyForReadSession({ userId: ADMIN_B }, deps);
    ok('a B member resolves to B — NOT A', b.companyId === CO_B && b.companyId !== a.companyId, JSON.stringify(b));
    ok('the two admins of A share one tenant, and B is a different one',
       a.companyId === a2.companyId && a.companyId !== b.companyId);

    // ── CROSS-TENANT: membership in A never yields B
    const aIds = new Set([a.companyId, a2.companyId]);
    ok('no A member ever resolves to B', !aIds.has(CO_B));

    // ── AMBIGUOUS: refused, not chosen
    await addMember(CO_A, BOTH);
    await addMember(CO_B, BOTH);
    const both = await refusal(() => CTX.resolveCompanyForReadSession({ userId: BOTH }, deps));
    ok('a member of BOTH companies is REFUSED, not given the first row',
       both.name === 'NoCompanyContext', JSON.stringify(both).slice(0, 160));
    ok('  …and the refusal names it as ambiguous',
       /AMBIGUOUS/.test(String(both.message)), String(both.message).slice(0, 120));

    // ── RETIRED membership does not grant access
    await addMember(CO_B, ADMIN_B, false);   // the upsert is how a membership is retired
    const retired = await refusal(() => CTX.resolveCompanyForReadSession({ userId: ADMIN_B }, deps));
    ok('setting active = FALSE removes access immediately',
       retired.name === 'NoCompanyContext', JSON.stringify(retired).slice(0, 160));

    // ── A membership pointing at a ARCHIVED company is not access either
    await addMember(CO_B, 'ghost@fixture.invalid');
    await query(`UPDATE companies SET status = 'archived' WHERE id = $1`, [CO_B]);
    const ghost = await CTX.resolveCompanyForReadSession({ userId: 'ghost@fixture.invalid' }, deps);
    ok('with B archived, only one active company remains, so it resolves to A',
       ghost.companyId === CO_A, JSON.stringify(ghost));

    // ── a userId is still mandatory
    const anon = await refusal(() => CTX.resolveCompanyForReadSession({ userId: null }, deps));
    ok('a read session still requires a userId', anon.name === 'NoCompanyContext', JSON.stringify(anon).slice(0, 120));
  } finally {
    try { await pool.end(); } catch {}
    db.destroy();
  }

  console.log(`\n${pass + fail} assertion(s): ${pass} passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
