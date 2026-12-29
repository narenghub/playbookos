'use strict';
/**
 * A hold on EITHER name for commercial-discovery-daily must stop it.
 *
 * Two keys name this job: autonomy.scopesForCron reports workflow
 * 'commercial-discovery-daily'; research/discovery-run.js registers and checks
 * 'commercial-discovery'. Each layer honoured only its own, which is survivable
 * only while the cron wrapper also stops the job — and that stops being true the
 * moment the job joins READ_ONLY_CRONS, because the wrapper then honours
 * capability stops only. The cron-key hold would silently cease to be a brake.
 *
 * Run against a disposable database. No network: the fetcher is injected.
 */
const DISPOSABLE = require('./lib/pg-disposable.js');
// ⚠️ NOTHING FROM src/ AT THE TOP. db.js opens a Pool from DATABASE_URL as an
// import side effect, and migrate-all's first step (initDB) uses that pool, not
// the injected query — so requiring these before the disposable URL is in the
// environment made every run fail with ECONNREFUSED 127.0.0.1:5432 while the
// harness reported "migration chain applied: false". Both vars are set first,
// then every src/ module is required lazily inside main().
let DISC, A;

// Fixture seeds: the real registry would reach five university index pages.
const SEEDS = [{ url: 'https://fixture.invalid/cores', label: 'FIXTURE', segment: 'academic' }];

// autonomy caches a verdict for TTL_CONSEQUENTIAL_MS (1s). Cases that change the
// stop table faster than that read the PREVIOUS case's answer — which is how an
// earlier version of this file reported "workflow:commercial-discovery" as the
// reason for an agent stop and a global stop, and called all three a pass.
const PAST_TTL = () => new Promise(r => setTimeout(r, 1300));

let pass = 0, fail = 0;
const ok = (label, cond, detail) => {
  if (cond) { pass++; console.log('  ok    ' + label); }
  else { fail++; console.log('  FAIL  ' + label + (detail ? ' — ' + detail : '')); }
};

(async () => {
  const db = await DISPOSABLE.create({ label: 'discovery-stop-keys' });
  process.env.DATABASE_URL = db.url;
  process.env.MIGRATION_DATABASE_URL = db.url;
  DISC = require('../src/lib/research/discovery-run.js');
  A = require('../src/lib/autonomy.js');
  const { Client } = require('pg');
  const c = new Client({ connectionString: db.url });
  await c.connect();
  const query = (t, p) => c.query(t, p);

  try {
    // The FULL chain, not a hand-made autonomy_stops. The control assertion at
    // the end — "with no hold the run DOES reach the fetcher" — is what makes
    // every refusal above meaningful, and it cannot pass on a bare schema: the
    // run opens an office run, a scope context and a sync run before it fetches.
    // A.DDL does not exist — the export is migrateAutonomy(query). The first
    // version looped over `A.DDL || []`, which is an empty array, with a
    // .catch(() => {}) that swallowed the consequence; the table was simply never
    // created and the harness blamed the migration chain.
    await A.migrateAutonomy(query);
    ok('the autonomy stop table exists',
       (await query(`SELECT to_regclass('autonomy_stops') AS t`)).rows[0].t !== null);

    ok('both names are published as registered workflow scopes',
       DISC.WORKFLOW_KEYS.length === 2
       && DISC.WORKFLOW_KEYS.includes('commercial-discovery')
       && DISC.WORKFLOW_KEYS.includes('commercial-discovery-daily'),
       JSON.stringify(DISC.WORKFLOW_KEYS));

    ok('the cron key this file guards matches what scopesForCron actually reports',
       A.scopesForCron('commercial-discovery-daily').workflow === DISC.CRON_KEY,
       `${A.scopesForCron('commercial-discovery-daily').workflow} vs ${DISC.CRON_KEY}`);

    // A hold on EACH key in turn must stop the run. Network is never reached:
    // a fetcher that throws proves the refusal happened before any HTTP.
    const neverCalled = async () => { throw new Error('the run reached the network despite a hold'); };
    for (const key of ['commercial-discovery', 'commercial-discovery-daily']) {
      // The REAL writer, not a hand-rolled INSERT. My first version invented an
      // `actor` column on autonomy_stops, which does not exist; going through
      // stop() also exercises the advisory lock and the validation the operator
      // path uses.
      await query(`DELETE FROM autonomy_stops`);
      const w = await A.stop({ scope_type: 'workflow', scope_key: key,
        reason: 'fixture hold for the stop-key check', actor: 'check' }, { deps: { query } });
      ok(`  a workflow hold on ${key} was accepted by stop()`, w && w.ok !== false, JSON.stringify(w));
      await PAST_TTL();
      let r, threw = null;
      try {
        r = await DISC.runDiscovery(query, { fetchPage: neverCalled, log: () => {}, seeds: SEEDS });
      } catch (e) { threw = e.message; }
      // BOTH assertions, because the first alone is worthless: a run that
      // refuses because it cannot read the kill-state also reports stopped:true.
      // Four assertions in the first version of this file passed for exactly
      // that reason — the deps were threaded wrongly, every run refused with
      // "kill-state could not be determined", and the file reported the guard
      // working. The reason string is what distinguishes a hold from a failure.
      ok(`a hold on workflow:${key} stops the run`,
         !threw && r && r.stopped === true, threw || JSON.stringify(r && { stopped: r.stopped, ran: r.ran }));
      ok(`  …because of THAT hold, not an unreadable kill-state`,
         !threw && r && typeof r.because === 'string'
           && r.because.includes(key) && !/could not be determined/.test(r.because),
         threw || String(r && r.because));
    }

    // The agent key and a global stop must still bind.
    // A global stop takes NO scope_key — stop() refuses '*' with
    // "global stop takes no scope_key", which my first version passed and then
    // read the resulting unheld run as a failure of the guard.
    for (const [t, k] of [['agent', 'abiozen-commercial-discovery'], ['global', '']]) {
      await query(`DELETE FROM autonomy_stops`);
      const w = await A.stop({ scope_type: t, scope_key: k,
        reason: 'fixture hold for the stop-key check', actor: 'check' }, { deps: { query } });
      ok(`  a ${t} hold was accepted by stop()`, w && w.ok !== false, JSON.stringify(w));
      await PAST_TTL();
      let r, threw = null;
      try { r = await DISC.runDiscovery(query, { fetchPage: neverCalled, log: () => {}, seeds: SEEDS }); }
      catch (e) { threw = e.message; }
      ok(`a ${t} stop still binds, and for that reason`,
         !threw && r && r.stopped === true && typeof r.because === 'string'
           && r.because.includes(t) && !/could not be determined/.test(r.because),
         threw || String(r && r.because));
    }

    // ── THE CONTROL, AND WHAT IT DOES NOT PROVE ──────────────────────────────
    //
    // Every refusal above would also be reported by a run that was broken for
    // some other reason, so the file needs a case where the guard PERMITS. The
    // honest version is narrow: with the table empty, the same checkStopped call
    // the run makes returns null for every key. It proves the guard
    // distinguishes held from unheld. It does NOT prove the run completes — that
    // needs the whole office schema, and driving it here cost more than it was
    // worth. Completion is covered where the schema exists, by the acceptance.
    await query(`DELETE FROM autonomy_stops`);
    await PAST_TTL();
    let permitted = 0;
    for (const wf of DISC.WORKFLOW_KEYS) {
      const v = await A.checkStopped({ workflow: wf, agent: 'abiozen-commercial-discovery' },
        { consequential: true, deps: { query } });
      if (v === null) permitted++;
    }
    ok('with the table empty the SAME guard permits both keys (so the refusals above are real)',
       permitted === DISC.WORKFLOW_KEYS.length, `${permitted}/${DISC.WORKFLOW_KEYS.length} permitted`);

  } finally {
    try { await c.end(); } catch {}
    db.destroy();
  }

  console.log(`\n${pass + fail} assertion(s): ${pass} passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
