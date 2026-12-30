#!/usr/bin/env node
/*
 * check-commercial-upgrade-db.js — the additive columns must land on a database
 * that already holds supplier and RFQ rows, without touching any of them.
 *
 *   node scripts/check-commercial-upgrade-db.js;  echo $?
 *
 * A fresh-database test proves the DDL parses. It does not prove the upgrade is
 * safe, because on a fresh database there is nothing to damage. Production has
 * 50 supplier rows and real RFQ responses, so this file builds those tables in
 * their OLD shape BY HAND, inserts representative legacy rows, and only then
 * runs the real migration chain over them.
 *
 * What it must show: every pre-existing supplier reads 'unverified' with no
 * evidence (never silently promoted), every legacy price survives untouched in
 * price_per_kg and gains nothing in the new columns, a legacy-shaped INSERT
 * still works, the chain is idempotent, and the seed cannot relabel a row it
 * did not write.
 *
 * Exit: 0 all passed · 1 a failure · 3 nothing executed (NOT a pass).
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');
const crypto = require('node:crypto');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'commercial-upgrade' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = crypto.randomBytes(24).toString('hex');
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);

  const S1 = 'sup-legacy-1', S2 = 'sup-legacy-2';
  const R1 = 'rfq-legacy-1', P1 = 'rsp-legacy-1';

  try {
    // ── 1. the OLD shape, by hand ──────────────────────────────────────────
    await query(`
      CREATE TABLE suppliers (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, country TEXT,
        region TEXT CHECK (region IN ('apac','india','china','europe','us')),
        contact_email TEXT, contact_name TEXT, website TEXT, specialties TEXT,
        reliability_score INTEGER DEFAULT 50 CHECK (reliability_score BETWEEN 0 AND 100),
        avg_response_days REAL DEFAULT 3, gmp_certified INTEGER DEFAULT 0,
        total_orders INTEGER DEFAULT 0,
        created_at TEXT DEFAULT NOW(), updated_at TEXT DEFAULT NOW()
      );
      CREATE TABLE rfq_requests (
        id TEXT PRIMARY KEY, molecule_name TEXT NOT NULL, cas_number TEXT,
        target_quantity TEXT, target_purity TEXT, gmp_required INTEGER DEFAULT 0,
        week_start TEXT, status TEXT DEFAULT 'pending',
        priority TEXT DEFAULT 'medium', assigned_to_user_id TEXT, approval_id TEXT,
        created_at TEXT DEFAULT NOW(), UNIQUE(week_start, molecule_name)
      );
      CREATE TABLE rfq_responses (
        id TEXT PRIMARY KEY, rfq_id TEXT NOT NULL, supplier_id TEXT, supplier_name TEXT,
        price_per_kg REAL, currency TEXT DEFAULT 'USD', lead_time_days INTEGER,
        available_quantity TEXT, purity_offered TEXT, gmp_status TEXT,
        coa_available INTEGER DEFAULT 0, sample_available INTEGER DEFAULT 0,
        min_order_qty TEXT, response_email TEXT, raw_response TEXT,
        score INTEGER, recommended INTEGER DEFAULT 0, created_at TEXT DEFAULT NOW()
      );`);

    const before = (await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name='suppliers' AND column_name LIKE 'provenance%'`)).rows;
    ok(before.length === 0, 'the new columns are ABSENT before the upgrade — this is a real old shape');

    await query(
      `INSERT INTO suppliers (id, name, country, region, contact_email, reliability_score, gmp_certified)
       VALUES ($1,'Legacy Supplier One','IN','india','one@legacy.invalid',77,1),
              ($2,'Legacy Supplier Two','CN','china','two@legacy.invalid',62,0)`,
      [S1, S2]);
    await query(
      `INSERT INTO rfq_requests (id, molecule_name, target_quantity) VALUES ($1,'Legacy Molecule','5 kg')`,
      [R1]);
    await query(
      `INSERT INTO rfq_responses (id, rfq_id, supplier_id, supplier_name, price_per_kg,
                                  currency, lead_time_days, purity_offered, score)
       VALUES ($1,$2,$3,'Legacy Supplier One',1899.75,'EUR',28,'99.5%',81)`,
      [P1, R1, S1]);

    // ── 2. the real chain, over populated tables ───────────────────────────
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, 'the shipped migration chain applies to a POPULATED database');

    const after = (await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name='suppliers' AND column_name LIKE 'provenance%'
        ORDER BY column_name`)).rows.map(r => r.column_name);
    ok(after.length === 4, `all four provenance columns were added (${after.join(', ')})`);

    // ── 3. existing rows are untouched, and NOT promoted ───────────────────
    const sups = (await query(
      `SELECT id, name, reliability_score, gmp_certified, provenance,
              provenance_evidence, provenance_set_by, provenance_set_at
         FROM suppliers ORDER BY id`)).rows;
    ok(sups.length === 2, 'both pre-existing suppliers are still there');
    ok(sups.every(s => s.provenance === 'unverified'),
      'every pre-existing supplier reads UNVERIFIED — the upgrade vouches for nobody');
    ok(sups.every(s => s.provenance_evidence === null
                    && s.provenance_set_by === null
                    && s.provenance_set_at === null),
      'and carries no evidence, no voucher and no timestamp');
    ok(sups[0].reliability_score === 77 && sups[0].gmp_certified === 1,
      'their existing values are unchanged');
    ok(sups[1].name === 'Legacy Supplier Two', 'including names');

    const resp = (await query(
      `SELECT price_per_kg, currency, lead_time_days, purity_offered, score,
              price_amount_minor, price_currency, price_basis, price_pack_size,
              incoterm, quote_valid_until, quote_evidence
         FROM rfq_responses WHERE id=$1`, [P1])).rows[0];
    ok(Number(resp.price_per_kg) === 1899.75, 'the legacy float price survives in price_per_kg');
    ok(resp.currency === 'EUR' && resp.lead_time_days === 28 && resp.purity_offered === '99.5%'
       && resp.score === 81, 'and every other legacy field with it');
    ok(resp.price_amount_minor === null && resp.price_currency === null
       && resp.price_basis === null && resp.price_pack_size === null
       && resp.incoterm === null && resp.quote_valid_until === null
       && resp.quote_evidence === null,
      'the legacy row gains NOTHING in the new columns — an old response is not retroactively a quote');

    // ── 4. legacy writers keep working ─────────────────────────────────────
    const legacyInsert = await query(
      `INSERT INTO rfq_responses (id, rfq_id, supplier_id, supplier_name, price_per_kg, currency)
       VALUES ($1,$2,$3,'Legacy Supplier Two',2100.00,'USD')`,
      ['rsp-legacy-2', R1, S2]).then(() => true, () => false);
    ok(legacyInsert, 'a legacy-shaped INSERT that knows nothing of the new columns still works');

    // ── 5. the database enforces the new vocabularies ──────────────────────
    const badProv = await query(
      `UPDATE suppliers SET provenance='made_up' WHERE id=$1`, [S1]).then(() => false, () => true);
    ok(badProv, 'the database refuses an off-list provenance');

    const badBasis = await query(
      `UPDATE rfq_responses SET price_basis='per_gram' WHERE id=$1`, [P1]).then(() => false, () => true);
    ok(badBasis, 'the database refuses an off-list price basis');

    const goodBasis = await query(
      `UPDATE rfq_responses SET price_basis='per_g' WHERE id=$1`, [P1]).then(() => true, () => false);
    ok(goodBasis, "and accepts 'per_g'");

    const nullBasis = await query(
      `UPDATE rfq_responses SET price_basis=NULL WHERE id=$1`, [P1]).then(() => true, () => false);
    ok(nullBasis, 'NULL is still allowed — not every response is priced');

    // ── 6. idempotency ─────────────────────────────────────────────────────
    const mig2 = await runAll(query, { seeds: false, log: () => {} });
    ok(mig2 && mig2.ok, 'the chain runs a SECOND time without error');

    const sups2 = (await query(`SELECT provenance FROM suppliers ORDER BY id`)).rows;
    ok(sups2.every(s => s.provenance === 'unverified'),
      'and the second run changes no data');

    const dupes = (await query(
      `SELECT COUNT(*)::int c FROM pg_constraint WHERE conname='suppliers_provenance_check'`)).rows[0].c;
    ok(dupes === 1, 'the CHECK constraint was not added twice');

    // ── 7. the seed cannot relabel a row it did not write ──────────────────
    const { seedSupplierDatabase } = require('../src/lib/agents/procurement-agent');
    const seeded = await seedSupplierDatabase();
    ok(seeded && seeded.seeded === 0 && seeded.skipped >= 2,
      `the seed writes NOTHING to a populated table (seeded=${seeded.seeded}, skipped=${seeded.skipped}) `
      + '— this early return is the protection that stops it relabelling real rows');

    const stillUnverified = (await query(
      `SELECT COUNT(*)::int c FROM suppliers WHERE provenance <> 'unverified'`)).rows[0].c;
    ok(stillUnverified === 0, 'and no pre-existing row was relabelled as seed');

    // On an EMPTY table the seed does mark its own rows.
    await query('DELETE FROM rfq_responses');
    await query('DELETE FROM suppliers');
    const seeded2 = await seedSupplierDatabase();
    ok(seeded2 && seeded2.seeded > 0, `on an empty table the seed writes rows (${seeded2.seeded})`);

    const marks = (await query(
      `SELECT provenance, COUNT(*)::int c FROM suppliers GROUP BY provenance`)).rows;
    ok(marks.length === 1 && marks[0].provenance === 'seed',
      'and marks every one of them as seed — invented rows say so');

    const seedEvidence = (await query(
      `SELECT COUNT(*)::int c FROM suppliers WHERE provenance_evidence IS NOT NULL`)).rows[0].c;
    ok(seedEvidence === 0, 'with NO evidence attached to any of them — there is none to attach');

  } finally {
    await pool.end();
    cluster.destroy();
  }

  console.log(`\n  ${pass} assertion(s) passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
