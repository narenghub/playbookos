#!/usr/bin/env node
// ── READ-ONLY: ownership records written under the weaker Directive 004 rule (Founder Directive 007 §2) ──
//
//   railway ssh --service playbookos 'node /app/scripts/verify-estatenex-ownership-legacy.js'
//
// Directive 006 §5: a recorded owner is verified only through a reviewed ownership verification. Rows
// marked verified before that rule (a deed reference alone) are kept, not rewritten — this lists how many
// there are, by property id only (no names), so a person can re-verify them through the new workflow.
//
// exit 0 = no legacy verified owners · 1 = some exist (listed) · 2 = EstateNex schema not present here
// Writes nothing.
'use strict';
const { query } = require('../src/lib/db');

(async () => {
  const has = (await query(`SELECT to_regclass('public.estatenex_ownership_records') IS NOT NULL AS a,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='estatenex_ownership_records' AND column_name='verification_id') AS b`)).rows[0];
  if (!has.a) { console.log('EstateNex ownership records do not exist in this database — nothing to review.'); process.exit(2); }
  if (!has.b) { console.log('The readiness migration (verification_id) is not applied here — apply it, then re-run.'); process.exit(2); }
  const rows = (await query(`SELECT property_id, COUNT(*)::int n FROM estatenex_ownership_records
      WHERE role='recorded_owner' AND verification_status='verified' AND verification_id IS NULL GROUP BY property_id ORDER BY property_id`)).rows;
  const total = (await query(`SELECT COUNT(*)::int n FROM estatenex_ownership_records WHERE role='recorded_owner' AND verification_status='verified'`)).rows[0].n;
  console.log(`verified recorded-owner rows: ${total}; written without a reviewed verification: ${rows.reduce((s, r) => s + r.n, 0)}`);
  for (const r of rows) console.log(`  property ${r.property_id}: ${r.n} row(s) — re-verify from the uploaded deed`);
  process.exit(rows.length ? 1 : 0);
})().catch((e) => { console.error(`FAILED: ${e.message}`); process.exit(3); });
