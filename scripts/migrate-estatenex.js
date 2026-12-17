#!/usr/bin/env node
// ── ESTATENEX SCHEMA — operator entry point ──────────────────────────────────
//
//   node scripts/migrate-estatenex.js --check      report what exists; writes nothing        exit 0 / 2
//   node scripts/migrate-estatenex.js --apply      apply the versioned schema (idempotent)   exit 0 / 1
//   node scripts/migrate-estatenex.js --rollback --i-understand-this-deletes-estatenex-data
//                                                  drop every EstateNex table, view and function
//
// The normal path is src/lib/migrate-all.js, which applies the same module. This script exists for
// --check and for ROLLBACK, which must never be one flag away: it refuses without the acknowledgement,
// and it refuses if any non-seed row exists unless --even-with-data is also given, so a rollback
// cannot quietly delete collected evidence.
//
// Rollback touches ONLY tables named in the modules' ROLLBACK_ORDER — every one prefixed estatenex_ —
// and removes the early-acquisition module (acquisition-schema.js) before the foundation it builds on.
'use strict';

const schema = require('../src/lib/estatenex/schema');
const acquisition = require('../src/lib/estatenex/acquisition-schema');
const pilot = require('../src/lib/estatenex/pilot-schema');
const readiness = require('../src/lib/estatenex/readiness-schema');
const operations = require('../src/lib/estatenex/operations-schema');
const MODULES = [schema, acquisition, pilot, readiness, operations];                     // apply order; rollback runs it reversed
const ALL_TABLES = MODULES.flatMap((m) => m.CREATED_TABLES);
const SEED_SOURCE_KEYS = [...schema.SOURCE_REGISTRY_SEED, ...acquisition.ACQUISITION_SOURCE_SEED, ...pilot.PILOT_SOURCE_SEED].map((s) => s.key).concat(operations.SEED_SOURCE_KEYS);

const args = new Set(process.argv.slice(2));
const USAGE = `EstateNex schema ${MODULES.map((m) => m.VERSION).join(' + ')}
Usage: node scripts/migrate-estatenex.js --check | --apply | --rollback --i-understand-this-deletes-estatenex-data [--even-with-data]`;

(async () => {
  if (!['--check', '--apply', '--rollback'].some((a) => args.has(a))) { console.log(USAGE); process.exit(0); }
  const { query } = require('../src/lib/db');
  const exists = async (t) => (await query('SELECT to_regclass($1) IS NOT NULL AS ok', [`public.${t}`])).rows[0].ok;

  if (args.has('--check')) {
    const missing = [];
    for (const t of ALL_TABLES) if (!(await exists(t))) missing.push(t);
    console.log(`EstateNex schema ${MODULES.map((m) => m.VERSION).join(' + ')}: ${ALL_TABLES.length - missing.length}/${ALL_TABLES.length} tables present`);
    if (missing.length) console.log(`  missing: ${missing.join(', ')}`);
    for (const o of [...(readiness.REQUIRED_OBJECTS || []), ...(operations.REQUIRED_OBJECTS || [])]) {
      const sql = o.kind === 'column'
        ? `SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name=$2`
        : o.kind === 'constraint'
          ? `SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.' || $1) AND conname = $2`
          : `SELECT 1 FROM pg_trigger WHERE tgrelid = to_regclass('public.' || $1) AND tgname = $2 AND NOT tgisinternal`;
      if (!(await query(sql, [o.table, o.name])).rows.length) missing.push(`${o.kind} ${o.table}.${o.name}`);
    }
    if (missing.length) console.log(`  missing objects: ${missing.filter((m) => m.includes(' ')).join(', ') || 'none'}`);
    else console.log(`  required objects: ${(readiness.REQUIRED_OBJECTS || []).length + (operations.REQUIRED_OBJECTS || []).length} present`);
    process.exit(missing.length ? 2 : 0);
  }

  if (args.has('--apply')) {
    const { applyVersioned } = require('../src/lib/migrate-all');
    for (const m of MODULES) {
      const r = await applyVersioned(query, m);
      console.log(`applied ${r.version}: ${r.statements} statements`);
    }
    process.exit(0);
  }

  // ── rollback ──
  if (!args.has('--i-understand-this-deletes-estatenex-data')) {
    console.log('REFUSED: rollback drops every EstateNex table. Add --i-understand-this-deletes-estatenex-data.');
    process.exit(2);
  }
  // Seed rows are policy the migration wrote; anything else is evidence somebody collected or entered.
  const counts = {};
  for (const t of ALL_TABLES) {
    if (!(await exists(t))) continue;
    let sql = `SELECT COUNT(*)::int n FROM ${t}`;
    if (t === 'estatenex_jurisdiction_gates') sql += ` WHERE decided_by <> '${schema.SEED_ACTOR}'`;
    if (t === 'estatenex_sources') sql += ` WHERE key <> ALL($1)`;
    if (t === 'estatenex_scoring_configs') sql += ` WHERE set_by <> '${readiness.SEED_ACTOR}'`;
    if (t === 'estatenex_jurisdictions') sql += ` WHERE updated_by <> '${readiness.SEED_ACTOR}'`;
    if (t === 'estatenex_agency_relationships') sql += ` WHERE updated_by <> '${readiness.SEED_ACTOR}'`;
    if (t === 'estatenex_audit_log') sql += ` WHERE COALESCE(actor,'') <> ''`;
    const n = (await query(sql, t === 'estatenex_sources' ? [SEED_SOURCE_KEYS] : [])).rows[0].n;
    if (n) counts[t] = n;
  }
  if (Object.keys(counts).length && !args.has('--even-with-data')) {
    console.log('REFUSED: EstateNex holds non-seed data:');
    for (const [t, n] of Object.entries(counts)) console.log(`  ${t}: ${n}`);
    console.log('Export it first. To drop it anyway add --even-with-data.');
    process.exit(2);
  }
  // Newest module first. Operations: its tables, then its columns and rules on older tables.
  for (const t of operations.ROLLBACK_ORDER) { await query(`DROP TABLE IF EXISTS ${t}`); console.log(`  dropped ${t}`); }
  for (const stmt of operations.ROLLBACK_EXTRA_DDL) await query(stmt);
  // Readiness: its column on ownership_records goes before its tables.
  for (const stmt of readiness.ROLLBACK_EXTRA_DDL) await query(stmt);
  for (const t of readiness.ROLLBACK_ORDER) { await query(`DROP TABLE IF EXISTS ${t}`); console.log(`  dropped ${t}`); }
  // The pilot's tables reference users and the acquisition module's world.
  for (const t of pilot.ROLLBACK_ORDER) { await query(`DROP TABLE IF EXISTS ${t}`); console.log(`  dropped ${t}`); }
  for (const stmt of pilot.ROLLBACK_EXTRA_DDL) await query(stmt);
  // Then the acquisition module: its trigger, view and columns sit on foundation tables.
  for (const stmt of acquisition.ROLLBACK_EXTRA_DDL) await query(stmt);
  for (const t of acquisition.ROLLBACK_ORDER) { await query(`DROP TABLE IF EXISTS ${t}`); console.log(`  dropped ${t}`); }
  for (const stmt of ['DROP VIEW IF EXISTS estatenex_property_current_facts']) await query(stmt);
  for (const t of schema.ROLLBACK_ORDER) { await query(`DROP TABLE IF EXISTS ${t}`); console.log(`  dropped ${t}`); }
  for (const stmt of schema.ROLLBACK_EXTRA_DDL) await query(stmt);
  console.log('rolled back');
  process.exit(0);
})().catch((e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
