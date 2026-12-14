// ── status_changed_at: how long a deal has been in its CURRENT stage ───────────
//
// The board wants "days in current stage" and there was no column that could answer it. `updated_at` is
// maintained by trg_sitenex_deals_updated_at on EVERY update, so it answers a different question — "days
// since anyone last touched this" — and a deal whose address was corrected yesterday would have read as
// having just entered its stage. Rendering one as the other is the kind of number that looks like data.
//
// BACKFILL, precisely:
//   • rows where updated_at = created_at have never been updated, so their status is the one they were
//     created with and it has held since created_at. That is a FACT and is backfilled.
//   • any other row cannot be answered. Its status may have changed at any point between the two
//     timestamps, and picking either end is a guess. Those stay NULL and the board says "stage age not
//     recorded" rather than inventing a figure.
//
// From here on the write path maintains it: set on insert by the DEFAULT, and moved by PUT only when the
// status value actually changes — not on every update, which would recreate the problem this fixes.
//
// IDEMPOTENT. Safe to re-run.
//
// Manual rollback:  ALTER TABLE sitenex_deals DROP COLUMN IF EXISTS status_changed_at;
//
// Run:  railway ssh --service playbookos 'node /app/scripts/migrate-sitenex-stage-clock.js'

const { query } = require('../src/lib/db');

(async () => {
  try {
    const existed = (await query(
      `SELECT COUNT(*)::int n FROM information_schema.columns
        WHERE table_name='sitenex_deals' AND column_name='status_changed_at'`)).rows[0].n > 0;

    // ADDED WITHOUT A DEFAULT, THEN THE DEFAULT IS SET SEPARATELY.
    //
    // `ADD COLUMN ... DEFAULT NOW()` FILLS EVERY EXISTING ROW WITH NOW(). The first version of this script
    // did that and then carefully backfilled "only where it is a fact" — a branch that could never run,
    // because nothing was left NULL. Every pre-existing deal came out claiming it had entered its current
    // stage at migration time: a guess wearing the clothes of a measurement, which is the one thing this
    // column exists to avoid.
    //
    // So: add it empty, backfill what is knowable, and only then set the default for future inserts.
    await query(`ALTER TABLE sitenex_deals ADD COLUMN IF NOT EXISTS status_changed_at TIMESTAMPTZ`);

    // ── ONE STATEMENT, because the fix and the evidence are the same row ───────
    //
    // status_changed_at can never be LATER than updated_at — changing a status IS an update — so any row
    // where it is later was filled by the earlier version's column default and the value is fiction.
    //
    // THIS MUST NOT BE TWO STATEMENTS. Clearing the bogus value first fires trg_sitenex_deals_updated_at,
    // which moves updated_at — and `updated_at = created_at`, the only evidence that a row has never been
    // updated and so still holds its creation status, is then destroyed by the very step meant to repair it.
    // That happened: production deal #38 had never been touched, was cleared in one statement, and the
    // backfill in the next could no longer tell. Its stage age is unrecoverable and reads as not recorded.
    //
    // In a single UPDATE the SET expressions see the PRE-update row, so `updated_at = created_at` is still
    // the original comparison while the BEFORE trigger moves updated_at afterwards.
    const repaired = await query(
      `UPDATE sitenex_deals
          SET status_changed_at = CASE WHEN updated_at = created_at THEN created_at ELSE NULL END
        WHERE status_changed_at IS NULL OR status_changed_at > updated_at`);
    console.log(`✅ examined ${repaired.rowCount} row(s) with no usable stage clock`);
    const unknowable = (await query(
      `SELECT COUNT(*)::int n FROM sitenex_deals WHERE status_changed_at IS NULL`)).rows[0].n;
    const filled = (await query(
      `SELECT COUNT(*)::int n FROM sitenex_deals WHERE status_changed_at = created_at`)).rows[0].n;
    console.log(`✅ ${filled} row(s) dated from created_at, which for a never-updated row is a fact`);
    console.log(`${unknowable ? '⚠️ ' : '✅'} ${unknowable} row(s) left NULL — their status may have changed at any `
      + `point between created_at and updated_at, so any value would be a guess`);

    // ── THE DEFAULT, WHICH THE COMMENT ABOVE PROMISED AND THE SCRIPT NEVER SET ──
    //
    // "So: add it empty, backfill what is knowable, and only then set the default for future inserts."
    // The first two happened. The third was never written, and the verification below demands it — so
    // this script threw on EVERY run it has ever had, including on production, where the ADD COLUMN
    // landed before the throw. The column is therefore present there with no default, and every
    // SiteNex deal created since has started with status_changed_at NULL: no stage clock at all, for
    // the column that exists to measure stage age.
    //
    // Found on 2026-11-07 when the script was added to the migrator chain and failed immediately. It
    // had never been in a chain, so nothing ever ran it where anybody read the exit code — the same
    // root cause as ENG-004, one layer further in: a script whose own verification disagreed with its
    // own DDL, and which reported that disagreement to a terminal nobody was watching.
    //
    // Set AFTER the backfill, never on the ADD COLUMN, for the reason given at the top of this file:
    // ADD COLUMN ... DEFAULT NOW() fills every existing row with NOW(), turning a guess into what
    // looks like a measurement.
    await query(`ALTER TABLE sitenex_deals ALTER COLUMN status_changed_at SET DEFAULT NOW()`);
    console.log('✅ DEFAULT NOW() set for future inserts (existing rows untouched)');

    console.log('\nverification:');
    const col = (await query(`SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name='sitenex_deals' AND column_name='status_changed_at'`)).rows[0];
    console.log(`  ${col.data_type}, nullable=${col.is_nullable}, default=${col.column_default}`);
    if (!/timestamp with time zone/.test(col.data_type)) throw new Error('wrong type');
    if (col.is_nullable !== 'YES') throw new Error('must be NULLABLE — "not recorded" has to be expressible');
    if (!/now\(\)/i.test(col.column_default || '')) throw new Error('must DEFAULT NOW() so new rows start their clock');

    // No row may claim a stage age later than its own last update.
    const impossible = (await query(
      `SELECT COUNT(*)::int n FROM sitenex_deals WHERE status_changed_at > updated_at`)).rows[0].n;
    console.log(`  rows with status_changed_at later than updated_at: ${impossible} (must be 0)`);
    if (impossible) throw new Error('a status cannot have changed after the row was last updated');

    const rows = (await query(
      `SELECT id, status, status_changed_at IS NULL AS unknown, created_at, status_changed_at,
              (status_changed_at = created_at) AS from_creation,
              FLOOR(EXTRACT(EPOCH FROM (NOW() - status_changed_at)) / 86400)::int AS days
         FROM sitenex_deals ORDER BY id`)).rows;
    console.log(`  ${rows.length} deal(s):`);
    for (const r of rows) {
      console.log(`    #${r.id} ${r.status} — ${r.unknown ? 'stage age NOT RECORDED'
        : r.days + ' day(s) in stage' + (r.from_creation ? ' (since creation)' : '')}`);
    }

    console.log('\n✅ DONE');
    process.exit(0);
  } catch (e) { console.error('❌', e.message); process.exit(1); }
})();
