#!/usr/bin/env node
// Real Postgres, real migrations: named records are corrected only if unchanged, with old values logged,
// and a batch can be undone.  Exit 0 = passed. Exit 3 = could not execute, NOT a pass.
'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55472;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-correct-');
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
  if (!base) { console.log('  --    no Postgres binaries here; this check did NOT execute'); process.exit(EXIT_NOT_EXECUTED); }
  const url = `postgresql://postgres@localhost/postgres?host=${base}&port=${PGPORT}&sslmode=disable`;
  Object.assign(process.env, { DATABASE_URL: url, MIGRATION_DATABASE_URL: url, NODE_ENV: 'test', ADMIN_EMAIL: 'correct@example.invalid',
    ADMIN_PASSWORD: `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`, JWT_SECRET: 'REPLACE_ME-check-only' });
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (s, v) => client.query(s, v);
  const check = (c, m, x) => (c ? ok(m) : bad(`${m} :: ${JSON.stringify(x)}`));
  const mig = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
  if (!(mig && mig.ok)) { bad('migration chain failed'); stopCluster(); process.exit(1); }
  const S = require('./correct-commercial-records');
  const tx = async (fn) => { await q('BEGIN'); try { const r = await fn(q); await q('COMMIT'); return r; } catch (e) { await q('ROLLBACK'); throw e; } };
  for (const c of S.CORRECTIONS) {
    const cols = Object.keys(c.from);
    await q(`INSERT INTO ${c.table} (id, ${cols.join(', ')}) VALUES ($1, ${cols.map((_, n) => `$${n + 2}`).join(', ')})`, [c.id, ...cols.map((k) => c.from[k])]);
  }
  await q(`INSERT INTO inquiries (id, buyer_company, status) VALUES ('bystander','Someone Else','closed')`);
  const st = async () => Object.fromEntries((await q(`SELECT id, buyer_company a, status b, NULL::int g FROM inquiries UNION ALL
     SELECT id, contact_email, contact_name, gmp_certified FROM suppliers ORDER BY 1`)).rows.map((r) => [r.id, [r.a, r.b, r.g].join('|')]));
  const logs = async () => (await q(`SELECT * FROM agent_activity_log WHERE agent_name='record-correction'`)).rows;
  const refused = async (name, p) => p.then(() => bad(`${name}: accepted`), () => ok(`${name} is refused`));
  const id = (k) => S.CORRECTIONS.find((c) => c.key === k).id;

  const before = await st();
  const p = await S.plan(q, S.CORRECTIONS);
  check(p.items.every((c) => !c.problems.length) && JSON.stringify(await st()) === JSON.stringify(before), 'the report changes nothing', p);
  await refused('a wrong digest', S.apply(tx, S.CORRECTIONS, 'wrong', 'a.person'));
  await refused('no named person', S.apply(tx, S.CORRECTIONS, p.digest, null));
  await refused('an unknown correction', (async () => S.select('nobody'))());
  check((await logs()).length === 0, 'a refused run leaves no log row');

  await q(`UPDATE inquiries SET status='quote_sent' WHERE id=$1`, [id('metrochem-enquiry')]);
  await refused('a row that changed since', S.apply(tx, S.CORRECTIONS, (await S.plan(q, S.CORRECTIONS)).digest, 'a.person'));
  check((await st())[id('angstrom')] === before[id('angstrom')], 'one stale row stops all of them');
  await q(`UPDATE inquiries SET status='kyb_pending' WHERE id=$1`, [id('metrochem-enquiry')]);

  const three = S.select('angstrom,metrochem-enquiry,metrochem-supplier');
  const r = await S.apply(tx, three, (await S.plan(q, three)).digest, 'a.person');
  const a = await st();
  check(r.corrected === 3 && a[id('angstrom')].endsWith('|human_requested|') && a[id('metrochem-enquiry')].endsWith('|closed|')
    && a[id('metrochem-supplier')] === 'ramesh.vadada@metroapi.com|Ramesh Vadada|0', 'the three approved records are corrected', a);
  check(a[id('synapse-company')] === before[id('synapse-company')] && a.bystander === before.bystander, 'an unselected record and a bystander are untouched');
  const l = await logs();
  check(l.length === 3 && l.every((x) => x.approved_by === 'a.person' && JSON.parse(x.output_summary).old && JSON.parse(x.output_summary).new), 'each has a log row with the person, old and new values', l);
  await refused('a second run', S.apply(tx, three, (await S.plan(q, three)).digest, 'a.person'));

  await q(`UPDATE inquiries SET status='quote_sent' WHERE id=$1`, [id('angstrom')]);
  await refused('undoing a record someone has since moved on', S.restore(tx, r.batch, 'a.person'));
  await q(`UPDATE inquiries SET status='human_requested' WHERE id=$1`, [id('angstrom')]);
  check(await S.restore(tx, r.batch, 'a.person') === 3 && JSON.stringify(await st()) === JSON.stringify(before), 'the batch can be undone exactly');
  check((await logs()).length === 6, 'the undo is logged too; nothing is removed from the log');
  await refused('a second undo', S.restore(tx, r.batch, 'a.person'));
  const outbox = (await q(`SELECT COUNT(*)::int n FROM inquiry_messages`)).rows[0].n;
  check(outbox === 0, 'no message was written to any buyer');

  await client.end();
  try { await require('../src/lib/db').pool.end(); } catch { /* best effort */ }
  stopCluster();
  console.log(fail ? `\n${fail} FAILED` : '\nPASS');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); stopCluster(); process.exit(1); });
