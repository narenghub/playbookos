#!/usr/bin/env node
// ── CROSS-PRODUCT ISOLATION, ON A REAL SERVER, IN BOTH BOUNDARY MODES ─────────
//
//   node scripts/check-product-isolation-db.js     exit 0 = isolation holds · 1 = it does not · 3 = not executed
//
// Founder Directive 001 §2 asks, before EstateNex ships: do users without an EstateNex grant stay out
// of EstateNex, do EstateNex staff stay out of every other product, and what would switching
// PRODUCT_BOUNDARY_MODE to 'enforce' do to the products already running. Those are claims about the
// running application — middleware order, the route map, the tier gates and the data scoping all
// interacting — so this drives the REAL server.js against a REAL, fully migrated database, once per
// mode, with fixture accounts it creates itself.
//
// WHAT IT ASSERTS
//   enforce   1. nobody reaches a product route for a product they do not hold (super_admin excepted)
//   both      2. EstateNex: holder 200; holder-of-role-without-grant 403; admin without grant 403;
//                every non-EstateNex role 403 — IN SHADOW TOO, because the router checks the grant
//             3. EstateNex staff reach no other product's route
//             4. product-scoped DATA (notifications) never shows a product the caller does not hold
//   shadow    5. the EstateNex tier gate alone still refuses every non-EstateNex role
//   both      6. IMPACT: every request that is 2xx in shadow and 403 in enforce is a caller who does
//                NOT hold that product. A flip for a HOLDER would mean enforce breaks legitimate work.
//
// It also PRINTS the shadow-mode leaks (2xx without the product) — those are the gaps that exist in
// production for as long as production runs in shadow.
//
// Nothing here touches anything but the throwaway cluster it starts and deletes.
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { pgBin, INITDB_FLAGS, notExecuted } = require('./lib/pg-cluster');

const ROOT = path.join(__dirname, '..');
const PG_PORT = 55991;
const APP_PORT = 39991;
const JWT_SECRET = 'isolation-check-only';

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };

// ── cluster, with TLS, because the application refuses to talk to a database without it ───────────
let temp = null;
function startCluster() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/isolation-');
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
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o "-k ${base} -p ${PG_PORT} -c listen_addresses=localhost -c ssl=on -c ssl_cert_file=${base}/server.crt -c ssl_key_file=${base}/server.key" start -w`);
  } catch (e) { return null; }
  temp = { base, dir, asPostgres };
  return { url: `postgresql://postgres@localhost:${PG_PORT}/postgres`, ca: `${base}/server.crt` };
}
function stopCluster() {
  if (!temp) return;
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { stdio: 'pipe' });
  } catch (_) { /* best effort */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch (_) { /* best effort */ }
}

// ── fixtures: who, what they hold ─────────────────────────────────────────────
const ALL_BUT_ESTATENEX = ['abiozen', 'golfnex', 'favly', 'linkabl', 'aros', 'sitenex', 'internal'];
const FIXTURES = [
  { key: 'super',        role: 'super_admin',    products: [] },               // bypass by role
  { key: 'admin_no_en',  role: 'admin',          products: ALL_BUT_ESTATENEX }, // today's admins after deploy
  { key: 'sales',        role: 'sales_team',     products: ['abiozen', 'internal'] },
  { key: 'seo_golf',     role: 'seo_specialist', products: ['golfnex', 'internal'] },
  { key: 'en',           role: 'estatenex_team', products: ['estatenex'] },
  { key: 'en_no_grant',  role: 'estatenex_team', products: [] },
];

// ── probes: one representative route per product, plus internal and shared ─
const PROBES = [
  { key: 'estatenex', path: '/api/estatenex/overview',      product: 'estatenex' },
  { key: 'sitenex',   path: '/api/sitenex/deals',           product: 'sitenex' },
  { key: 'abiozen',   path: '/api/orders',                  product: 'abiozen' },
  { key: 'golfnex',   path: '/api/content',                 product: 'golfnex' },
  { key: 'favly',     path: '/api/prospects?product=favly', product: 'favly' },
  { key: 'aros',      path: '/api/aros/establishments',     product: 'aros' },
  { key: 'internal',  path: '/api/users',                   product: 'internal' },
  { key: 'targets',   path: '/api/targets',                 product: 'internal' },
];

function get(pathname, token) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: APP_PORT, path: pathname,
      headers: token ? { Authorization: `Bearer ${token}` } : {} }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.setTimeout(15000, () => { req.destroy(); resolve({ status: 0, body: 'timeout' }); });
  });
}

async function startApp(env, mode) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT, env: { ...env, PRODUCT_BOUNDARY_MODE: mode, PORT: String(APP_PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const h = await get('/health');
    if (h.status === 200) return { child, log: () => log };
  }
  child.kill('SIGKILL');
  throw new Error(`server did not come up in ${mode} mode:\n${log.slice(-1500)}`);
}
function stopApp(app) {
  return new Promise((resolve) => { app.child.once('exit', resolve); app.child.kill('SIGTERM');
    setTimeout(() => { try { app.child.kill('SIGKILL'); } catch (_) {} resolve(); }, 4000); });
}

async function sweep(tokens) {
  const out = {};
  for (const f of FIXTURES) {
    out[f.key] = {};
    for (const p of PROBES) out[f.key][p.key] = (await get(p.path, tokens[f.key])).status;
  }
  return out;
}

const holds = (f, product) => f.role === 'super_admin' || f.products.includes(product);
const is2xx = (s) => s >= 200 && s < 300;

function printMatrix(title, m) {
  console.log(`\n  ${title}`);
  console.log('  ' + 'fixture'.padEnd(14) + PROBES.map((p) => p.key.padStart(10)).join(''));
  for (const f of FIXTURES) {
    console.log('  ' + f.key.padEnd(14) + PROBES.map((p) => String(m[f.key][p.key]).padStart(10)).join(''));
  }
  console.log('');
}

async function main() {
  const db = startCluster();
  if (!db) notExecuted('no Postgres server available — the isolation check needs a real cluster');

  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET,
    ADMIN_EMAIL: 'isolation-admin@example.invalid', ADMIN_PASSWORD: 'Isolation-Only-91',
    NODE_ENV: 'test', RESEND_API_KEY: '', ANTHROPIC_API_KEY: '' };
  delete env.MIGRATION_DATABASE_URL;
  delete env.PERMISSIONS_ENFORCE_ROLES;

  try {
    execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, stdio: 'pipe' });
    ok('fresh database migrated by the real runner');
    // users.invited_products is created by a script that is NOT in the migrate-all chain (tracked as a
    // separate infrastructure issue). Production ran it by hand, so the harness does the same — without
    // it GET /api/users 500s here and the 'internal' probe would measure a missing column, not a boundary.
    execFileSync(process.execPath, ['scripts/migrate-invite-products.js'], { cwd: ROOT, env, stdio: 'pipe' });
    ok('users.invited_products applied by hand, as production did');
  } catch (e) {
    bad(`migration failed: ${String(e.stdout || '').slice(-600)}`);
    return;
  }

  process.env.DATABASE_URL = db.url;
  process.env.DATABASE_CA_CERT_FILE = db.ca;
  const dbm = require('../src/lib/db');
  const { query } = dbm;
  const jwt = require('jsonwebtoken');

  // A fresh database is backfilled with every product for the seeded users. Our fixtures are created
  // AFTER that, so they hold exactly what is listed — nothing more.
  const tokens = {};
  for (const f of FIXTURES) {
    const id = `fx-isolation-${f.key}`;
    await query(`INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,$4,1)`,
      [id, `${id}@example.invalid`, `FX ${f.key}`, f.role]);
    for (const p of f.products) await query(`INSERT INTO user_products (user_id, product) VALUES ($1,$2)`, [id, p]);
    tokens[f.key] = jwt.sign({ id, email: `${id}@example.invalid`, role: f.role }, JWT_SECRET, { expiresIn: '10m' });
  }
  // Product-scoped data: one notification per product, so a leak is visible as a title.
  await query(`INSERT INTO notifications (product, kind, severity, title) VALUES
    ('abiozen','run_complete','info','FX-NOTE-abiozen'),
    ('estatenex','run_complete','info','FX-NOTE-estatenex'),
    ('sitenex','run_complete','info','FX-NOTE-sitenex')`);
  ok(`${FIXTURES.length} fixture accounts and 3 product-scoped notifications created`);
  try { if (dbm.pool && dbm.pool.end) await dbm.pool.end(); else if (dbm.close) await dbm.close(); } catch (_) {}

  const matrices = {};
  const notes = {};
  for (const mode of ['shadow', 'enforce']) {
    const app = await startApp(env, mode);
    try {
      matrices[mode] = await sweep(tokens);
      notes[mode] = {};
      for (const k of ['super', 'admin_no_en']) {
        const r = await get('/api/notifications', tokens[k]);
        let titles = [];
        try { titles = (JSON.parse(r.body).items || []).map((n) => n.title); } catch (_) {}
        notes[mode][k] = { status: r.status, titles: titles.filter((t) => /^FX-NOTE-/.test(t)).sort() };
      }
      const anon = await get('/api/estatenex/overview');
      if (anon.status === 401) ok(`${mode}: anonymous → 401 on EstateNex`);
      else bad(`${mode}: anonymous got ${anon.status} on EstateNex`);
    } finally { await stopApp(app); }
    printMatrix(`${mode.toUpperCase()} — HTTP status per fixture × route`, matrices[mode]);
  }

  const E = matrices.enforce, S = matrices.shadow;

  // 1. enforce: nobody reaches a product they do not hold
  const enforceLeaks = [];
  for (const f of FIXTURES) for (const p of PROBES) {
    if (!holds(f, p.product) && is2xx(E[f.key][p.key])) enforceLeaks.push(`${f.key} → ${p.key} (${E[f.key][p.key]})`);
  }
  if (!enforceLeaks.length) ok('enforce: no fixture reaches a product it does not hold');
  else bad(`enforce: reached without the product: ${enforceLeaks.join(', ')}`);

  // 2. EstateNex specifics — in BOTH modes. The EstateNex router checks the grant itself, so its
  //    isolation must not depend on the global PRODUCT_BOUNDARY_MODE (Founder Directive 001 §2–3).
  const expectEn = { super: 200, admin_no_en: 403, sales: 403, seo_golf: 403, en: 200, en_no_grant: 403 };
  for (const mode of ['shadow', 'enforce']) {
    for (const [k, want] of Object.entries(expectEn)) {
      const got = matrices[mode][k].estatenex;
      if (got === want) ok(`${mode}: ${k} → EstateNex ${want}`);
      else bad(`${mode}: ${k} → EstateNex ${got}, expected ${want}`);
    }
  }

  // 3. EstateNex staff reach nothing else
  for (const k of ['en', 'en_no_grant']) {
    const reached = PROBES.filter((p) => p.key !== 'estatenex' && is2xx(E[k][p.key])).map((p) => p.key);
    if (!reached.length) ok(`enforce: ${k} reaches no other product or internal route`);
    else bad(`enforce: ${k} reached ${reached.join(', ')}`);
  }

  // 4. notifications are scoped by product held
  const n = notes.enforce;
  if (n.super.status === 200 && n.super.titles.length === 3) ok('enforce: super_admin sees all three product notifications');
  else bad(`enforce: super_admin notifications ${n.super.status} ${n.super.titles.join(',')}`);
  if (n.admin_no_en.status === 200 && !n.admin_no_en.titles.includes('FX-NOTE-estatenex')
      && n.admin_no_en.titles.includes('FX-NOTE-abiozen')) {
    ok('enforce: an admin without EstateNex sees Abiozen notifications but NOT EstateNex ones');
  } else bad(`enforce: admin_no_en notifications ${n.admin_no_en.status} ${n.admin_no_en.titles.join(',')}`);

  // 5. shadow: the tier gate alone keeps every non-EstateNex role out of EstateNex
  for (const k of ['sales', 'seo_golf']) {
    if (S[k].estatenex === 403) ok(`shadow: ${k} refused EstateNex by the tier gate alone`);
    else bad(`shadow: ${k} → EstateNex ${S[k].estatenex}`);
  }

  // 6. impact of enforce: every flip is a non-holder
  const flips = [];
  for (const f of FIXTURES) for (const p of PROBES) {
    if (is2xx(S[f.key][p.key]) && E[f.key][p.key] === 403) flips.push({ f, p });
  }
  const holderFlips = flips.filter(({ f, p }) => holds(f, p.product));
  if (!holderFlips.length) ok(`impact: ${flips.length} request(s) change from 2xx to 403 under enforce — every one a caller WITHOUT the product`);
  else bad(`impact: enforce would break legitimate access: ${holderFlips.map(({ f, p }) => `${f.key}→${p.key}`).join(', ')}`);
  for (const { f, p } of flips) console.log(`          shadow-mode gap closed by enforce: ${f.key} (${f.role}) → ${p.path}`);

  const shadowLeaks = [];
  for (const f of FIXTURES) for (const p of PROBES) {
    if (!holds(f, p.product) && is2xx(S[f.key][p.key])) shadowLeaks.push(`${f.key}→${p.key}`);
  }
  console.log(`\n  shadow-mode leaks (2xx without the product): ${shadowLeaks.length ? shadowLeaks.join(', ') : 'none'}`);
}

main()
  .catch((e) => { bad(`harness error: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`); })
  .finally(() => {
    stopCluster();
    console.log(fail ? `\nFAIL — ${fail} isolation check(s) failed` : '\nPASS — product isolation holds');
    process.exit(fail ? 1 : 0);
  });
