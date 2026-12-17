#!/usr/bin/env node
// ── ESTATENEX PILOT — DELEGATED CONTACT ACCESS, ON A REAL DATABASE ────────────
//
//   node scripts/check-estatenex-pilot-db.js   exit 0 = every rule holds · 1 = one does not · 3 = not executed
//
// Founder Directive 005 §8: contact access is narrowly scoped, logged, revocable and subject to
// compliance approval. Each attack runs in its own savepoint and must be refused with the expected
// SQLSTATE. Synthetic data only.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m) => { fail++; console.log(`  FAIL  ${m}`); };

async function main() {
  const db = startTlsCluster(55997, 'enpilot-');
  if (!db) notExecuted('no Postgres server available — the pilot check needs a real cluster');
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET: 'enpilot-only',
    ADMIN_EMAIL: 'enpilot@example.invalid', ADMIN_PASSWORD: 'EnPilot-Only-91' };
  delete env.MIGRATION_DATABASE_URL;
  try {
    const out = execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, encoding: 'utf8', stdio: 'pipe' });
    if (/EstateNex pilot \(v1\)/.test(out)) ok('the real migration runner applied the pilot step'); else { bad('pilot step not reported'); return; }
  } catch (e) { bad(`migrate failed: ${String(e.stdout || '').slice(-500)}`); return; }

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: db.url, ssl: { ca: fs.readFileSync(db.ca, 'utf8'), rejectUnauthorized: true } });
  const pilot = require('../src/lib/estatenex/pilot-schema');
  const seeded = (await pool.query(`SELECT COUNT(*)::int n, COUNT(*) FILTER (WHERE collection_enabled)::int e FROM estatenex_sources WHERE key = ANY($1)`,
    [pilot.PILOT_SOURCE_SEED.map((s) => s.key)])).rows[0];
  if (seeded.n === pilot.PILOT_SOURCE_SEED.length && seeded.e === 0) ok(`${seeded.n} Directive 005 sources registered, none enabled`); else bad(`sources ${JSON.stringify(seeded)}`);
  const restricted = (await pool.query(`SELECT access_status FROM estatenex_sources WHERE key='il_lake_treasurer_delinquent_list'`)).rows[0];
  if (restricted && restricted.access_status === 'prohibited') ok('the Lake delinquent tax list is recorded as prohibited (tax-sale use only)'); else bad('delinquent list status');

  const c = await pool.connect();
  await c.query('BEGIN');
  await c.query(`SET LOCAL estatenex.actor = 'fx-actor'`);
  let sp = 0;
  async function expect(label, sqlstate, fn) {
    const name = `sp${++sp}`; await c.query(`SAVEPOINT ${name}`);
    try { await fn(); await c.query(`ROLLBACK TO SAVEPOINT ${name}`); bad(`${label} — was ACCEPTED`); }
    catch (e) {
      await c.query(`ROLLBACK TO SAVEPOINT ${name}`);
      if (e.code === '25P02') bad(`${label} — BROKEN CHECK (25P02)`);
      else if (e.code === sqlstate) ok(`${label} — refused (${sqlstate})`);
      else bad(`${label} — refused for the WRONG reason: ${e.code} ${e.message.slice(0, 140)}`);
    }
  }
  async function allowed(label, fn) {
    const name = `sp${++sp}`; await c.query(`SAVEPOINT ${name}`);
    try { const r = await fn(); await c.query(`RELEASE SAVEPOINT ${name}`); ok(label); return r; }
    catch (e) { await c.query(`ROLLBACK TO SAVEPOINT ${name}`); bad(`${label} — refused: ${e.code} ${e.message.slice(0, 160)}`); return null; }
  }
  const user = (await c.query(`SELECT id FROM users ORDER BY id LIMIT 1`)).rows[0].id;
  const grant = (o = {}) => {
    const r = { user_id: user, scope: 'read', reason: 'Acquisition analyst for the Lake County pilot', compliance_ref: 'FX-COMPLIANCE-1',
      compliance_approved_by: 'fx-counsel', granted_by: 'fx-founder', ...o };
    const k = Object.keys(r);
    const exp = o.expires_sql || "NOW() + INTERVAL '30 days'";
    delete r.expires_sql;
    const keys = Object.keys(r);
    return c.query(`INSERT INTO estatenex_contact_access_grants (${keys.join(',')}, expires_at) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}, ${exp}) RETURNING id`, keys.map((x) => r[x]));
  };
  await expect('a grant the granter approves for compliance themselves', '23514', () => grant({ compliance_approved_by: 'fx-founder' }));
  await expect('a person granting themselves contact access', '23514', () => grant({ granted_by: user }));
  await expect('a grant with no compliance reference', '23514', () => grant({ compliance_ref: ' ' }));
  await expect('a grant with a one-word reason', '23514', () => grant({ reason: 'work' }));
  await expect('a grant longer than 180 days', '23514', () => grant({ expires_sql: "NOW() + INTERVAL '200 days'" }));
  await expect('a grant with an unknown scope', '23514', () => grant({ scope: 'admin' }));
  const g = (await allowed('a narrowly scoped 30-day read grant with a compliance reference', () => grant())).rows[0].id;
  await expect('widening the grant to read_write by editing it', '23514', () => c.query(`UPDATE estatenex_contact_access_grants SET scope='read_write' WHERE id=$1`, [g]));
  await expect('extending the grant by editing its expiry', '23514', () => c.query(`UPDATE estatenex_contact_access_grants SET expires_at = expires_at + INTERVAL '30 days' WHERE id=$1`, [g]));
  await expect('deleting the grant', '23514', () => c.query(`DELETE FROM estatenex_contact_access_grants WHERE id=$1`, [g]));
  await expect('revoking with no reason', '23514', () => c.query(`UPDATE estatenex_contact_access_grants SET revoked_at=NOW(), revoked_by='fx-founder' WHERE id=$1`, [g]));
  await allowed('revoking the grant with a reason', () => c.query(`UPDATE estatenex_contact_access_grants SET revoked_at=NOW(), revoked_by='fx-founder', revoke_reason='pilot ended' WHERE id=$1`, [g]));
  await expect('un-revoking the grant', '23514', () => c.query(`UPDATE estatenex_contact_access_grants SET revoked_at=NULL, revoked_by=NULL, revoke_reason=NULL WHERE id=$1`, [g]));
  const audit = (await c.query(`SELECT COUNT(*)::int n FROM estatenex_audit_log WHERE table_name='estatenex_contact_access_grants' AND actor='fx-actor'`)).rows[0].n;
  if (audit >= 2) ok(`grant and revocation are audited with the actor (${audit} rows)`); else bad(`grant audit rows: ${audit}`);
  await allowed('an access log entry (ids only)', () => c.query(`INSERT INTO estatenex_contact_access_log (user_id, role, grant_id, action, party_id, route) VALUES ($1,'estatenex_team',$2,'list_contacts',1,'GET /estatenex/parties/:id/contacts')`, [user, g]));
  await expect('rewriting the access log', '23514', () => c.query(`UPDATE estatenex_contact_access_log SET action='denied'`));
  await expect('deleting the access log', '23514', () => c.query(`DELETE FROM estatenex_contact_access_log`));
  await expect('an unknown access action', '23514', () => c.query(`INSERT INTO estatenex_contact_access_log (user_id, action, route) VALUES ($1,'export_all','x')`, [user]));

  await c.query('ROLLBACK');
  c.release();
  await pool.end();
}

main()
  .catch((e) => { bad(`harness error: ${e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : e}`); })
  .finally(() => {
    stopTlsCluster();
    console.log(fail ? `\nFAIL — ${fail} rule${fail === 1 ? '' : 's'} did not hold` : '\nPASS — delegated contact access is scoped, approved, revocable and logged');
    process.exit(fail ? 1 : 0);
  });
