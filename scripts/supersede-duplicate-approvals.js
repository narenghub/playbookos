#!/usr/bin/env node
// ── TAKE REPEATS OUT OF THE WORK QUEUE WITHOUT LOSING ONE ROW ────────────────
//
//   node scripts/supersede-duplicate-approvals.js                      report only; prints a digest
//   node scripts/supersede-duplicate-approvals.js --apply <digest> --by <person>
//   node scripts/supersede-duplicate-approvals.js --restore <batch> --by <person>
//
// Founder, 23 Dec 2026: "remove duplication from the active work queue without destroying audit
// history." For each subject (src/lib/approval-subject.js) the NEWEST pending item stays; older repeats
// become 'superseded' and name the item that replaced them. Nothing is deleted, approved or rejected,
// and a row whose subject is unknown is not touched. The digest ties --apply to the rows reported: if
// the queue changed in between, it refuses.
'use strict';

const crypto = require('crypto');
const { subjectKey } = require('../src/lib/approval-subject');

async function plan(q) {
  const rows = (await q(`SELECT id, agent_name, action_type, action_payload, created_at FROM approval_queue
     WHERE status='pending' ORDER BY created_at::timestamptz DESC, id`)).rows;
  const keep = new Map(); const repeats = []; let unknown = 0;
  for (const r of rows) {
    let p = null;
    try { p = JSON.parse(r.action_payload); } catch { /* unknown subject */ }
    const key = subjectKey(r.action_type, p);
    if (!key) { unknown += 1; continue; }
    const k = `${r.action_type}|${key}`;
    if (keep.has(k)) repeats.push({ id: r.id, by: keep.get(k).id, group: `${r.agent_name} / ${r.action_type}` });
    else keep.set(k, { id: r.id, key });
  }
  const digest = crypto.createHash('sha256').update(JSON.stringify([[...keep.values()], repeats])).digest('hex').slice(0, 16);
  return { pending: rows.length, keep: [...keep.values()], repeats, unknown, digest };
}

/** `tx(fn)` runs fn(q) in one transaction. */
async function apply(tx, digest, by) {
  if (!by) throw new Error('--by <person> is required');
  return tx(async (q) => {
    await q('LOCK TABLE approval_queue IN SHARE ROW EXCLUSIVE MODE');
    const p = await plan(q);
    if (p.digest !== digest) throw new Error(`the queue changed: digest is now ${p.digest}. Review the report again`);
    const batch = `dedupe-${digest}`;
    const old = await q(`UPDATE approval_queue a SET status='superseded', superseded_by=x.by, reviewed_by=$3, reviewed_at=NOW(), notes=$4
       FROM (SELECT UNNEST($1::text[]) id, UNNEST($2::text[]) by) x WHERE a.id=x.id AND a.status='pending'`,
    [p.repeats.map((r) => r.id), p.repeats.map((r) => r.by), by, `${batch}: repeat of a newer pending item`]);
    if (old.rowCount !== p.repeats.length) throw new Error(`expected ${p.repeats.length} rows, matched ${old.rowCount}`);
    await q(`UPDATE approval_queue a SET subject_key=x.key FROM (SELECT UNNEST($1::text[]) id, UNNEST($2::text[]) key) x WHERE a.id=x.id`,
      [p.keep.map((k) => k.id), p.keep.map((k) => k.key)]);
    return { batch, superseded: old.rowCount, pending: p.pending - old.rowCount };
  });
}

async function restore(tx, batch, by) {
  if (!by) throw new Error('--by <person> is required');
  return tx(async (q) => (await q(`UPDATE approval_queue SET status='pending', superseded_by=NULL, reviewed_by=NULL, reviewed_at=NULL,
      notes=$2 WHERE status='superseded' AND LEFT(notes, LENGTH($1)+1)=$1||':'`, [batch, `restored from ${batch} by ${by}`])).rowCount);
}

async function main() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const tx = async (fn) => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn((s, v) => c.query(s, v)); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  };
  try {
    if (arg('--apply')) console.log(await apply(tx, arg('--apply'), arg('--by')));
    else if (arg('--restore')) console.log(`${await restore(tx, arg('--restore'), arg('--by'))} restored`);
    else {
      const p = await plan((s, v) => pool.query(s, v));
      const by = {};
      for (const r of p.repeats) by[r.group] = (by[r.group] || 0) + 1;
      console.log(`${p.pending} pending; ${p.repeats.length} are repeats; ${p.keep.length} subjects stay; ${p.unknown} have no known subject and are left alone`);
      for (const [k, n] of Object.entries(by)) console.log(`  ${k}: ${n} repeats`);
      console.log(`digest ${p.digest}\nNothing was changed.`);
    }
  } finally { await pool.end(); }
}

module.exports = { plan, apply, restore };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
