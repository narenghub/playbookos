#!/usr/bin/env node
// ── Load county letter DRAFTS into the approval queue (Founder Directive 007 §3) ──
//
//   node scripts/load-estatenex-correspondence-drafts.js /path/to/drafts.json [--dry-run]
//
// drafts.json: [{ "agency_key": "il_lake_gis", "subject": "...", "body": "..." }, ...]. The file is kept
// outside the repository. Drafts are recorded as written by 'agent:estatenex-drafts', so the founder can
// approve them (nobody approves their own draft). Idempotent: an identical outbound subject for the same
// agency is not inserted twice. Inserts drafts only — it cannot approve, send or record a send.
// exit 0 = loaded (or nothing to do) · 1 = refused or failed
'use strict';
const fs = require('fs');
const DRAFTER = 'agent:estatenex-drafts';

(async () => {
  const [file, flag] = process.argv.slice(2);
  if (!file) { console.log('usage: load-estatenex-correspondence-drafts.js drafts.json [--dry-run]'); process.exit(1); }
  const drafts = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(drafts) || !drafts.length) { console.log('no drafts in file'); process.exit(1); }
  const { query, withTransaction } = require('../src/lib/db');
  let added = 0; let skipped = 0;
  await withTransaction(async (c) => {
    await c.query(`SELECT set_config('estatenex.actor', $1, true)`, [DRAFTER]);
    for (const d of drafts) {
      const rel = (await c.query(`SELECT id FROM estatenex_agency_relationships WHERE key=$1`, [d.agency_key])).rows[0];
      if (!rel) throw new Error(`unknown agency_key ${d.agency_key}`);
      const dup = (await c.query(`SELECT 1 FROM estatenex_correspondence WHERE relationship_id=$1 AND direction='outbound' AND subject=$2 AND status IN ('draft','approved','sent')`, [rel.id, d.subject])).rowCount;
      if (dup) { skipped++; continue; }
      if (flag !== '--dry-run') {
        await c.query(`INSERT INTO estatenex_correspondence (relationship_id, direction, subject, body, status, created_by) VALUES ($1,'outbound',$2,$3,'draft',$4)`, [rel.id, d.subject, d.body, DRAFTER]);
        await c.query(`UPDATE estatenex_agency_relationships SET approval_status='draft_ready', updated_by=$2, updated_at=NOW() WHERE id=$1 AND approval_status='not_contacted'`, [rel.id, DRAFTER]);
      }
      added++;
    }
    if (flag === '--dry-run') throw Object.assign(new Error('dry run'), { dry: true });
  }).catch((e) => { if (!e.dry) throw e; });
  console.log(`${flag === '--dry-run' ? 'would add' : 'added'} ${added} draft(s); ${skipped} already present`);
  process.exit(0);
})().catch((e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
