#!/usr/bin/env node
// ── REPAIR THE MIGRATION LEDGER (schema_migrations) ──────────────────────────
//
//   node scripts/repair-migration-ledger.js            # --check: read-only report, the default
//   node scripts/repair-migration-ledger.js --apply    # additive repair, then verify
//   echo $?                                            # 0 = ledger healthy, 1 = not
//
// Owner-approved 5 Dec 2026. Production's schema_migrations predates the migrator and lacks `ms`
// (and possibly detail / first_applied_at / run_count), so every ledger write warned and the record
// of what ran was lost. The repair is `ensureLedger` from src/lib/migrate-all.js and nothing else:
//   - ALTER TABLE … ADD COLUMN IF NOT EXISTS (nullable or defaulted): no-op when already present;
//   - first_applied_at backfilled from applied_at, only where it is NULL;
//   - no other table is read or written. The full migrator (and its seed steps) is NOT run.
// After the repair it writes ONE ledger row recording itself, which is also the proof that a ledger
// write now succeeds. It does all of this in one transaction: any failure rolls everything back.
'use strict';
const { ensureLedger, recordInLedger } = require('../src/lib/migrate-all');

const REQUIRED = ['version', 'applied_at', 'applied_by', 'ms', 'detail', 'first_applied_at', 'run_count'];
const VERSION = '2026-12-05.ledger-repair';

async function columns(q) {
  const r = await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'schema_migrations'`);
  return r.rows.map((x) => x.column_name);
}

async function main(argv = process.argv.slice(2), deps = {}) {
  const apply = argv.includes('--apply');
  const { Client } = require('pg');
  const url = deps.url || process.env.DATABASE_URL;
  if (!url) { console.log('DATABASE_URL is not set'); return 1; }
  const c = new Client({ connectionString: url, ssl: /railway\.internal|localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false } });
  await c.connect();
  const q = (s, p) => c.query(s, p);
  try {
    const before = await columns(q);
    const rowsBefore = before.length ? (await q('SELECT count(*)::int n FROM schema_migrations')).rows[0].n : 0;
    const missing = REQUIRED.filter((x) => !before.includes(x));
    console.log(`before: ${before.length ? before.join(', ') : '(table absent)'}; ${rowsBefore} row(s); missing: ${missing.join(', ') || 'none'}`);
    if (!apply) return missing.length ? 1 : 0;

    await q('BEGIN');
    try {
      await ensureLedger(q);
      const after = await columns(q);
      const still = REQUIRED.filter((x) => !after.includes(x));
      if (still.length) throw new Error(`still missing after repair: ${still.join(', ')}`);
      const rec = await recordInLedger(q, { version: VERSION, ms: 0, detail: `ledger repair: added ${missing.join(', ') || 'nothing (already complete)'}` });
      if (!rec.ok) throw new Error(`ledger write still fails: ${rec.error}`);
      const rowsAfter = (await q('SELECT count(*)::int n FROM schema_migrations')).rows[0].n;
      // Only our own row may be new; nothing else was touched.
      const expected = rowsBefore + (before.length && (await q('SELECT run_count FROM schema_migrations WHERE version = $1', [VERSION])).rows[0].run_count > 1 ? 0 : 1);
      if (rowsAfter !== expected) throw new Error(`row count ${rowsAfter}, expected ${expected}`);
      await q('COMMIT');
      console.log(`after: ${after.join(', ')}; ${rowsAfter} row(s); ledger write OK (${VERSION})`);
      return 0;
    } catch (e) {
      await q('ROLLBACK');
      console.log(`repair rolled back: ${e.message}`);
      return 1;
    }
  } finally {
    await c.end();
  }
}

if (require.main === module) main().then((code) => process.exit(code), (e) => { console.log(`failed: ${e.message}`); process.exit(1); });
module.exports = { main, REQUIRED, VERSION };
