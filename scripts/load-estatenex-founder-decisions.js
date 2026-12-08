#!/usr/bin/env node
// ── Load outstanding founder decisions into the action center (Founder Directive 010 §8) ──
//
//   node scripts/load-estatenex-founder-decisions.js /path/to/decisions.json [--dry-run]
//
// decisions.json: [{ "category", "action_key", "scope", "title", "detail", "priority" }, ...]. Kept outside
// the repository. Requests are recorded as made by 'agent:estatenex-drafts', so the founder can decide them.
// A decision already recorded for the same category + action + scope — pending, approved or declined — is
// reported and left alone: nothing is asked twice. Requests only; it cannot decide anything.
// exit 0 = loaded (or nothing to do) · 1 = refused or failed
'use strict';
const fs = require('fs');
const REQUESTER = 'agent:estatenex-drafts';

(async () => {
  const [file, flag] = process.argv.slice(2);
  if (!file) { console.log('usage: load-estatenex-founder-decisions.js decisions.json [--dry-run]'); process.exit(1); }
  const items = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(items) || !items.length) { console.log('no decisions in file'); process.exit(1); }
  const { withTransaction } = require('../src/lib/db');
  const FD = require('../src/lib/estatenex/founder-decisions');
  const added = []; const recorded = [];
  await withTransaction(async (c) => {
    await c.query(`SELECT set_config('estatenex.actor', $1, true)`, [REQUESTER]);
    const q = (sql, p) => c.query(sql, p);
    for (const d of items) {
      const r = await FD.request(q, { ...d, by: REQUESTER });
      (r.already_recorded ? recorded : added).push(`${d.category} ${d.action_key} — ${r.decision.status}`);
    }
    if (flag === '--dry-run') throw Object.assign(new Error('dry run'), { dry: true });
  }).catch((e) => { if (!e.dry) throw e; });
  for (const a of added) console.log(`  ${flag === '--dry-run' ? 'would ask' : 'asked'}   ${a}`);
  for (const a of recorded) console.log(`  already  ${a}`);
  console.log(`${added.length} new, ${recorded.length} already recorded`);
  process.exit(0);
})().catch((e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
