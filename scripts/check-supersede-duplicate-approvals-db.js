#!/usr/bin/env node
// Real Postgres, real migrations: repeats leave the queue, every row survives, the writer stops making
// new ones, and a batch can be undone.  Exit 0 = passed. Exit 3 = could not execute, NOT a pass.
'use strict';

const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const { execFileSync } = require('child_process');
const fs = require('fs');

const PGPORT = 55468;
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { console.log(`  FAIL  ${m}`); fail += 1; };

let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-dedupe-');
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
  Object.assign(process.env, { DATABASE_URL: url, MIGRATION_DATABASE_URL: url, NODE_ENV: 'test', ADMIN_EMAIL: 'dedupe@example.invalid',
    ADMIN_PASSWORD: `REPLACE_ME-disposable-${Math.random().toString(36).slice(2)}`, JWT_SECRET: 'REPLACE_ME-check-only' });
  const { Client } = require('pg');
  const client = new Client({ connectionString: url });
  await client.connect();
  const q = (s, v) => client.query(s, v);
  const check = (c, m, x) => (c ? ok(m) : bad(`${m} :: ${JSON.stringify(x)}`));
  const mig = await require('../src/lib/migrate-all').runAll(q, { seeds: false, log: () => {} });
  if (!(mig && mig.ok)) { bad('migration chain failed'); stopCluster(); process.exit(1); }
  const S = require('./supersede-duplicate-approvals');
  const { enqueueApproval } = require('../src/lib/agent-core');
  const tx = async (fn) => { await q('BEGIN'); try { const r = await fn(q); await q('COMMIT'); return r; } catch (e) { await q('ROLLBACK'); throw e; } };
  const add = (id, type, payload, day) => q(`INSERT INTO approval_queue (id, agent_name, action_type, action_payload, status, created_at)
     VALUES ($1,'a',$2,$3,'pending',$4)`, [id, type, JSON.stringify(payload), `2026-12-0${day} 00:00:00+00`]);
  await add('old', 'source_molecule', { molecule: '4-Fluoroacetophenone' }, 1);
  await add('mid', 'source_molecule', { molecule_name: '4-fluoroacetophenone ' }, 2);
  await add('new', 'source_molecule', { molecule: '4-FLUOROACETOPHENONE' }, 3);
  await add('other', 'source_molecule', { molecule: '2-Bromopyridine' }, 1);
  await add('nameless1', 'source_molecule', { task: 'x' }, 1);
  await add('nameless2', 'source_molecule', { task: 'x' }, 2);
  await q(`INSERT INTO approval_queue (id, agent_name, action_type, action_payload, status) VALUES ('done','a','source_molecule','{"molecule":"2-Bromopyridine"}','approved')`);
  const st = async () => Object.fromEntries((await q('SELECT id, status, superseded_by FROM approval_queue')).rows.map((r) => [r.id, r]));

  const p = await S.plan(q);
  check(p.pending === 6 && p.repeats.length === 2 && p.unknown === 2, 'the report counts repeats and leaves unknown subjects alone', p);
  check((await st()).old.status === 'pending', 'reporting changes nothing');
  await S.apply(tx, 'wrong', 'x').then(() => bad('a wrong digest was accepted'), () => ok('a digest that does not match the queue is refused'));
  const r = await S.apply(tx, p.digest, 'a.person');
  const a = await st();
  check(a.new.status === 'pending' && a.old.status === 'superseded' && a.mid.superseded_by === 'new' && a.other.status === 'pending' && a.done.status === 'approved', 'the newest stays and each repeat names it', a);
  check(Object.keys(a).length === 7, 'no row was deleted');
  const again = await enqueueApproval({ agent_name: 'b', action_type: 'source_molecule', action_payload: { molecule: '4-fluoroacetophenone' } });
  check(again === 'new' && Object.keys(await st()).length === 7, 'an agent proposing it again gets the waiting item, not a new row', again);
  await enqueueApproval({ agent_name: 'b', action_type: 'source_molecule', action_payload: { task: 'x' } });
  check(Object.keys(await st()).length === 8, 'an unknown subject is still queued: silence would lose it');
  const n = await S.restore(tx, r.batch, 'a.person');
  check(n === 2 && (await st()).old.status === 'pending', 'the batch can be restored', n);
  const w = await require('../src/lib/worker/audit').record({ endpoint: 'check', outcome: 'DENIED' }, { query: q });
  check(w.written, 'the worker API audit table exists after the migration chain (issue 56)', w);

  await client.end();
  try { await require('../src/lib/db').pool.end(); } catch { /* best effort */ }
  stopCluster();
  console.log(fail ? `\n${fail} FAILED` : '\nPASS');
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); stopCluster(); process.exit(1); });
