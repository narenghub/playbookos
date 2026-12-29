'use strict';
/**
 * The bootstrap script, exercised against a disposable database.
 *
 * It exists because the supported surface (POST /api/workforce) is gated by the
 * resolver it would configure — with two companies and zero memberships, the
 * page that grants membership refuses for want of membership. This is the only
 * way out of that loop, so it has to be the careful kind of script.
 *
 * NOTHING HERE TOUCHES PRODUCTION. Disposable database, synthetic users.
 */
const DISPOSABLE = require('./lib/pg-disposable.js');
const { execFileSync } = require('node:child_process');

let pass = 0, fail = 0;
const ok = (label, cond, detail) => {
  if (cond) { pass++; console.log('  ok    ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (detail ? ' — ' + detail : '')); }
};

(async () => {
  const db = await DISPOSABLE.create({ label: 'workforce-seed' });
  const env = { ...process.env,
    DATABASE_URL: db.url, MIGRATION_DATABASE_URL: db.url,
    ADMIN_EMAIL: 'fixture-admin@fixture.invalid',
    ADMIN_PASSWORD: require('node:crypto').randomBytes(24).toString('hex'),
    JWT_SECRET: process.env.JWT_SECRET || require('node:crypto').randomBytes(32).toString('hex') };

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, max: 4 });
  const query = (t, p) => pool.query(t, p);
  const uuid = () => require('node:crypto').randomUUID();

  const run = (args) => {
    try {
      const out = execFileSync(process.execPath, ['scripts/seed-workforce-member.js', ...args],
        { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { code: 0, out };
    } catch (e) {
      return { code: e.status === undefined ? -1 : e.status, out: (e.stdout || '') + (e.stderr || '') };
    }
  };

  // Reads go through scope.js's own accessor, never raw SQL.
  // check-office-scope-discipline.js flags a kernel-table READ outside scope.js,
  // not only a write, and it refused my first version for seven of them. The
  // accessor returns active and added_by, which is everything asserted here.
  const SCOPE = require('../src/lib/office/scope.js');
  const ctxA = () => Object.freeze({ companyId: CO_A, objectiveId: null, source: 'fixture' });
  const listA = (includeInactive = true) => SCOPE.listWorkforce(ctxA(), { includeInactive }, { query });

  const CO_A = uuid(), CO_B = uuid();
  const A1 = uuid(), A2 = uuid(), INACTIVE = uuid();

  try {
    process.env.DATABASE_URL = db.url; process.env.MIGRATION_DATABASE_URL = db.url;
    Object.assign(process.env, { ADMIN_EMAIL: env.ADMIN_EMAIL, ADMIN_PASSWORD: env.ADMIN_PASSWORD, JWT_SECRET: env.JWT_SECRET });
    const mig = await require('../src/lib/migrate-all').runAll(query, { seeds: false, log: () => {} });
    ok('migration chain applies', mig && mig.ok, JSON.stringify((mig && mig.failed || []).slice(0, 2)));

    await query(`UPDATE companies SET status = 'archived' WHERE status = 'active'`);
    await query(`INSERT INTO companies (id, slug, display_name, status) VALUES
      ($1,'alpha','Alpha','active'), ($2,'beta','Beta','archived')`, [CO_A, CO_B]);
    // users: name NOT NULL, and activity is is_active INTEGER — there is no status column.
    await query(`INSERT INTO users (id, email, name, password_hash, role, is_active) VALUES
      ($1,'a1@fixture.invalid','A One','x','admin',1),
      ($2,'a2@fixture.invalid','A Two','x','admin',1),
      ($3,'off@fixture.invalid','Off Boarded','x','admin',0)`, [A1, A2, INACTIVE]);
    ok('fixtures: one active company, one archived, three users', true);

    // ── REFUSALS. Each must exit non-zero and write nothing.
    const refusals = [
      ['no arguments at all', []],
      ['no --company', ['--users', 'a1@fixture.invalid', '--actor', 'me@fixture.invalid']],
      ['no --users', ['--company', 'alpha', '--actor', 'me@fixture.invalid']],
      ['NO --actor: an unattributed grant', ['--company', 'alpha', '--users', 'a1@fixture.invalid']],
      ['an unknown company slug', ['--company', 'nope', '--users', 'a1@fixture.invalid', '--actor', 'me@fixture.invalid']],
      ['an ARCHIVED company', ['--company', 'beta', '--users', 'a1@fixture.invalid', '--actor', 'me@fixture.invalid']],
      ['a user that does not exist', ['--company', 'alpha', '--users', 'ghost@fixture.invalid', '--actor', 'me@fixture.invalid']],
      ['an INACTIVE user', ['--company', 'alpha', '--users', 'off@fixture.invalid', '--actor', 'me@fixture.invalid']],
      ['duplicate users in one call', ['--company', 'alpha', '--users', 'a1@fixture.invalid,a1@fixture.invalid', '--actor', 'me@fixture.invalid']],
    ];
    for (const [label, args] of refusals) {
      const r = run([...args, '--apply']);
      const n = (await listA()).length;
      ok(`REFUSES ${label}`, r.code !== 0 && /REFUSED/.test(r.out), `exit ${r.code}`);
      ok(`  …and wrote nothing (${n} rows)`, n === 0, `${n} rows present`);
    }

    // ── PLAN IS THE DEFAULT
    const plan = run(['--company', 'alpha', '--users', 'a1@fixture.invalid,a2@fixture.invalid', '--actor', 'me@fixture.invalid']);
    ok('PLAN exits 0 and prints the exact rows', plan.code === 0 && /2 row\(s\) would change/.test(plan.out), plan.out.slice(-160));
    ok('  …and writes NOTHING without --apply', (await listA()).length === 0);
    ok('  …and logs no secret', !/password|hash|token|JWT/i.test(plan.out));

    // ── APPLY
    const applied = run(['--company', 'alpha', '--users', 'a1@fixture.invalid,a2@fixture.invalid', '--actor', 'me@fixture.invalid', '--apply']);
    ok('APPLY exits 0', applied.code === 0, applied.out.slice(-200));
    const rows = await listA();
    ok('two membership rows exist, both active', rows.length === 2 && rows.every(r => r.active === true), JSON.stringify(rows.length));
    ok('the human actor is recorded on each row',
       rows.every(r => r.added_by === 'me@fixture.invalid'), JSON.stringify(rows.map(r => r.added_by)));
    // Scoped to the THREE fixture users. My first version counted every user with
    // role <> 'admin' across the database, which the migration chain's own seeded
    // accounts make non-zero — the assertion failed while the script was correct.
    ok('no role and no activity flag was changed on the fixture users',
       (await query(
         `SELECT count(*)::int n FROM users
           WHERE id = ANY($1) AND (role <> 'admin' OR id = $2 AND is_active <> 0
                                   OR id <> $2 AND is_active <> 1)`,
         [[A1, A2, INACTIVE], INACTIVE])).rows[0].n === 0);

    // ── IDEMPOTENT
    const again = run(['--company', 'alpha', '--users', 'a1@fixture.invalid,a2@fixture.invalid', '--actor', 'me@fixture.invalid', '--apply']);
    ok('a second --apply reports no change', again.code === 0 && /Nothing to do/.test(again.out), again.out.slice(-140));
    ok('  …and row count is still 2', (await listA()).length === 2);

    // ── the resolver now resolves for these two, and only these two
    const CTX = require('../src/lib/office/context.js');
    await query(`UPDATE companies SET status='active' WHERE id=$1`, [CO_B]);   // two active again
    const r1 = await CTX.resolveCompanyForReadSession({ userId: A1 }, { query });
    ok('resolver: granted admin resolves to the granted company', r1.companyId === CO_A, JSON.stringify(r1));
    let denied = null;
    try { await CTX.resolveCompanyForReadSession({ userId: INACTIVE }, { query }); }
    catch (e) { denied = e.name; }
    ok('resolver: an ungranted user is still refused', denied === 'NoCompanyContext', String(denied));

    // ── REVOKE
    const rev = run(['--company', 'alpha', '--users', 'a2@fixture.invalid', '--actor', 'me@fixture.invalid', '--revoke', '--apply']);
    ok('REVOKE exits 0', rev.code === 0, rev.out.slice(-160));
    {
      const all = await listA(true), live = await listA(false);
      const a2row = all.find(r => r.user_id === A2);
      ok('  …sets active = FALSE, it does not delete the row',
         !!a2row && a2row.active === false && all.length === 2 && live.length === 1,
         `all=${all.length} live=${live.length}`);
    }
    let after = null;
    try { await CTX.resolveCompanyForReadSession({ userId: A2 }, { query }); }
    catch (e) { after = e.name; }
    ok('  …and the revoked admin is refused on the NEXT read', after === 'NoCompanyContext', String(after));
    ok('  …while the other admin still resolves',
       (await CTX.resolveCompanyForReadSession({ userId: A1 }, { query })).companyId === CO_A);
  } finally {
    try { await pool.end(); } catch {}
    db.destroy();
  }

  console.log(`\n${pass + fail} assertion(s): ${pass} passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
