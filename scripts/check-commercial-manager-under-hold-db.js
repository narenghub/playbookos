#!/usr/bin/env node
// ── THE COMMERCIAL MANAGER WORKS BY ITSELF WHILE EXTERNAL COMMUNICATION IS ON HOLD ──────
//
//   node scripts/check-commercial-manager-under-hold-db.js;  echo $?
//
// Reproduces production on 2026-12-23 against real Postgres and the real migrations: the founder's
// company HOLD in force and two active companies. In that state every shift had been refused since
// 2026-12-19. Here the scheduled job is fired exactly as the scheduler fires it, with the real kill
// switch, and must: work Abiozen's waiting buyers, transmit nothing, repeat nothing, leave the HOLD in
// place, and stop when it is told to.
//
// Buyers here are synthetic and the database is disposable. This proves the mechanism, not a sale.
// Exit 0 = every assertion passed. Exit 3 = could not execute (no Postgres binaries), NOT a pass.

'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55463;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-hold-');
  const asPostgres = process.getuid && process.getuid() === 0;
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd],
    { env, encoding: 'utf8', stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (e) { console.error(`  (cluster start failed: ${e.message})`); return null; }
  temp = { base, dir, asPostgres };
  return base;
}
function stopCluster() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch { /* going away anyway */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch { /* temp dir */ }
}

async function main() {
  const base = startCluster();
  if (!base) {
    console.log('  --    no Postgres binaries here; this check did NOT execute');
    process.exit(EXIT_NOT_EXECUTED);
  }

  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  process.env.DATABASE_URL = url;
  process.env.MIGRATION_DATABASE_URL = url;
  process.env.ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'chain-check@localhost.invalid';
  process.env.ADMIN_PASSWORD = process.env.ADMIN_PASSWORD
    || `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`;
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'REPLACE_ME-chain-check-only';

  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (sql, params) => client.query(sql, params);

  const res = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
  if (res && res.ok) ok(`the migration chain applies to an empty database`);
  else { bad(`migration chain failed: ${JSON.stringify((res && res.failed) || res)}`); stopCluster(); process.exit(1); }

  const autonomy = require('../src/lib/autonomy');
  const { withAlerts } = require('../src/lib/cron-alerts');
  const { resolveCompanyForAgent, assignAgentToCompany } = require('../src/lib/office/financial-ownership');
  const CM = require('../src/lib/office/commercial-manager');
  const JOB = 'abiozen-commercial-manager-shift';
  const abiozen = (await q(`SELECT id FROM companies WHERE slug = 'abiozen'`)).rows[0].id;

  // Any attempt to reach the network is recorded and refused, whatever library makes it.
  const attempts = [];
  for (const m of ['http', 'https']) {
    const real = require(m);
    real.request = (o) => { attempts.push(`${m} ${(o && (o.host || o.hostname)) || o}`); throw new Error('network refused in this check'); };
  }
  global.fetch = async (u) => { attempts.push(`fetch ${u}`); throw new Error('network refused in this check'); };

  await q(`INSERT INTO companies (id, slug, display_name, status) VALUES ('co-second', 'second', 'Second Co', 'active')`);
  await q(`INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by)
           VALUES ('company', 'abiozen', 'External commercial communication on HOLD', 'founder@localhost.invalid')`);
  for (const [who, mol, days] of [['Buyer One', '2-Aminothiophenol', 5], ['Buyer Two', 'Cinitapride', 2]]) {
    await q(`INSERT INTO inquiries (id, buyer_name, buyer_company, molecule_name, status, created_at)
             VALUES (gen_random_uuid()::text, $1, $1, $2, 'new', NOW() - ($3 || ' days')::interval)`, [who, mol, String(days)]);
  }

  let last = null;
  const fire = async () => {
    last = null;
    await withAlerts(JOB, async () => {
      const co = await resolveCompanyForAgent(CM.AGENT, { query: q });
      last = co.refusal ? { worked: false, refusal: co.refusal }
        : await CM.runShift({ companyId: co.companyId, assessedBy: CM.AGENT, deps: { query: q } });
    })();
    return last;
  };
  const claims = async () => (await q(`SELECT subject_type, subject_id, purpose, state, company_id FROM office_work_claims
    WHERE subject_id IN (SELECT id::text FROM inquiries) OR subject_type ILIKE '%inquir%' ORDER BY 2`)).rows;

  const unmapped = await fire();
  if (unmapped && unmapped.refusal === 'ambiguous_company') ok('unmapped, with two companies active, it refuses rather than guessing');
  else bad(`unmapped shift: ${JSON.stringify(unmapped)}`);

  await assignAgentToCompany(Object.freeze({ companyId: abiozen }), { agentName: CM.AGENT, assignedBy: 'check' }, { query: q });
  const r = await fire();
  if (r && r.worked && r.company_id === abiozen) ok('mapped, it works a full shift for Abiozen with the communication HOLD in force');
  else bad(`shift: ${JSON.stringify(r).slice(0, 400)}`);
  if (r && !r.unit_faults) ok('no unit of the shift faulted'); else bad(`unit faults: ${JSON.stringify(r && r.unit_faults)}`);
  const c1 = await claims();
  if (c1.length === 2 && c1.every((c) => c.state === 'done' && c.company_id === abiozen)) ok('both waiting buyers were claimed, ranked and settled with a finding');
  else bad(`claims: ${JSON.stringify(c1)}; inquiries unit: ${JSON.stringify(r && r.inquiries)}`);
  if (r && r.inquiries) console.log(`        ${JSON.stringify(r.inquiries).slice(0, 420)}`);

  await fire();
  const c2 = await claims();
  if (c2.length === c1.length) ok('a second firing repeats no work'); else bad(`second firing: ${c1.length} -> ${c2.length} claims`);
  if (attempts.length === 0) ok('nothing attempted to reach the network'); else bad(`network attempts: ${attempts.join(', ')}`);

  const held = await autonomy.checkStopped({ company: 'abiozen', capability: 'email.send' },
    { consequential: true, deps: { query: q, now: () => Date.now() + 1e9 } });
  if (held && held.scope_type === 'company') ok('the HOLD still refuses sending'); else bad(`sending is not held: ${JSON.stringify(held)}`);

  await q(`INSERT INTO autonomy_stops (scope_type, scope_key, reason, set_by) VALUES ('agent', $1, 'operator stop', 'op')`, [CM.AGENT]);
  await new Promise((done) => { setTimeout(done, 6000); }); // past the snapshot TTL, as a real stop would be
  const stopped = await fire();
  if (stopped && stopped.refusal === 'stopped') ok('a stop naming this employee ends its next shift'); else bad(`agent stop ignored: ${JSON.stringify(stopped).slice(0, 200)}`);

  await client.end();
  stopCluster();
  console.log(fail ? `\n${fail} FAILED` : '\nPASS  autonomous under HOLD: works, transmits nothing, repeats nothing, and can be stopped');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); stopCluster(); process.exit(1); });
