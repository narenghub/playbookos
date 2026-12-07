// ── A THROWAWAY POSTGRES CLUSTER WITH TLS ────────────────────────────────────
//
// src/lib/db.js will not talk to a database without TLS, so a harness that drives the REAL application
// code (server.js, migrate.js, the db module) needs a cluster that speaks it. Search path and initdb
// flags come from pg-cluster.js, the one place they are allowed to live (pg-harness-discipline.test.js).
//
//   const c = startTlsCluster(port)  →  { url, ca } | null (null = no server binaries: caller exits 3)
//   stopTlsCluster()
'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const { pgBin, INITDB_FLAGS } = require('./pg-cluster');

let temp = null;
function startTlsCluster(port, prefix = 'tls-cluster-') {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync(`/var/tmp/${prefix}`);
  const asPostgres = process.getuid && process.getuid() === 0;
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd],
    { stdio: 'pipe' });
  try {
    execFileSync('openssl', ['req', '-new', '-x509', '-days', '1', '-nodes', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', `${base}/server.key`, '-out', `${base}/server.crt`],
    { stdio: 'pipe' });
    fs.chmodSync(`${base}/server.key`, 0o600);
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o "-k ${base} -p ${port} -c listen_addresses=localhost -c ssl=on -c ssl_cert_file=${base}/server.crt -c ssl_key_file=${base}/server.key" start -w`);
  } catch (e) { return null; }
  temp = { base, dir, asPostgres };
  return { url: `postgresql://postgres@localhost:${port}/postgres`, ca: `${base}/server.crt` };
}
function stopTlsCluster() {
  if (!temp) return;
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { stdio: 'pipe' });
  } catch (_) { /* best effort */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch (_) { /* best effort */ }
  temp = null;
}

module.exports = { startTlsCluster, stopTlsCluster };
