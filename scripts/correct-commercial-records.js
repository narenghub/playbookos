#!/usr/bin/env node
// ── CORRECT NAMED COMMERCIAL RECORDS, KEEPING THE OLD VALUES ─────────────────
//
//   node scripts/correct-commercial-records.js                                    report only; prints a digest
//   node scripts/correct-commercial-records.js --only angstrom,metrochem-enquiry  report on some of them
//   node scripts/correct-commercial-records.js --apply <digest> --by <person> [--only ...]
//   node scripts/correct-commercial-records.js --restore <batch> --by <person>
//
// Founder, 23 Dec 2026: "Prepare the Angstrom and Metrochem record corrections for authorized
// execution, preserving the complete audit trail." Each correction names one row by id and the values
// it must still hold; if any differ, nothing is applied. Old and new values go to agent_activity_log in
// the same transaction. It sends nothing: the page's Escalate button emails the buyer, this does not.
'use strict';

const crypto = require('crypto');

const CORRECTIONS = [
  { key: 'angstrom', table: 'inquiries', id: '73e0ff34-426a-4a60-aeb8-c2a14596b8a6',
    from: { buyer_company: 'Angstrom Technologies, Inc.', status: 'closed' }, to: { status: 'human_requested' },
    why: 'Closed automatically after follow-ups; the founder is calling the buyer.' },
  { key: 'metrochem-enquiry', table: 'inquiries', id: '69af8963-1f89-4c27-acdc-5e1a4af058ed',
    from: { buyer_company: 'Metrochem API Pvt Ltd', status: 'kyb_pending' }, to: { status: 'closed' },
    why: 'Metrochem is our supplier, not a buyer.' },
  { key: 'metrochem-supplier', table: 'suppliers', id: '4c5656ba-3bf7-41a3-9624-ea625215fce1',
    from: { name: 'Metrochem API', contact_email: 'sales@metrochemapi.com', contact_name: null, gmp_certified: 1 },
    to: { contact_email: 'ramesh.vadada@metroapi.com', contact_name: 'Ramesh Vadada', gmp_certified: 0 },
    why: 'The contact who writes to us; GMP stays unverified until we hold the certificate.' },
  { key: 'synapse-company', table: 'inquiries', id: 'c840665a-06fa-416f-adfc-ff705007c02e',
    from: { buyer_company: 'for genome pharma' }, to: { buyer_company: 'Synapse Chemicals' },
    why: 'The buyer is Synapse Chemicals; Genome Pharmaceuticals is the end user.' },
];
const COLUMNS = { inquiries: ['buyer_company', 'status'], suppliers: ['name', 'contact_email', 'contact_name', 'gmp_certified'] };

function select(only, list = CORRECTIONS) {
  if (!only) return list;
  const keys = only.split(',').map((k) => k.trim());
  const unknown = keys.filter((k) => !list.some((c) => c.key === k));
  if (unknown.length) throw new Error(`unknown correction: ${unknown.join(', ')}`);
  return list.filter((c) => keys.includes(c.key));
}

async function plan(q, items, lock = '') {
  const out = [];
  for (const c of items) {
    const row = (await q(`SELECT ${COLUMNS[c.table].join(', ')} FROM ${c.table} WHERE id=$1 ${lock}`, [c.id])).rows[0];
    const problems = row ? Object.keys(c.from).filter((k) => row[k] !== c.from[k]).map((k) => `${k} is ${JSON.stringify(row[k])}, expected ${JSON.stringify(c.from[k])}`)
      : ['row not found'];
    out.push({ ...c, problems, old: row ? Object.fromEntries(Object.keys(c.to).map((k) => [k, row[k]])) : null });
  }
  const digest = crypto.createHash('sha256').update(JSON.stringify(out.map((c) => [c.key, c.id, c.old, c.to]))).digest('hex').slice(0, 16);
  return { items: out, digest };
}

async function write(q, { table, id }, values) {
  const cols = Object.keys(values);
  const r = await q(`UPDATE ${table} SET ${cols.map((c, i) => `${c}=$${i + 2}`).join(', ')}, updated_at=NOW() WHERE id=$1`, [id, ...cols.map((c) => values[c])]);
  if (r.rowCount !== 1) throw new Error(`${table} ${id}: expected 1 row, matched ${r.rowCount}`);
}
const log = (q, action, by, why, detail) => q(`INSERT INTO agent_activity_log
    (id, agent_name, action_type, reasoning, output_summary, requires_approval, approved_by, approved_at, created_at)
    VALUES ($1,'record-correction',$2,$3,$4,1,$5,NOW(),NOW())`, [crypto.randomUUID(), action, why, JSON.stringify(detail), by]);

/** `tx(fn)` runs fn(q) in one transaction. */
async function apply(tx, items, digest, by) {
  if (!by) throw new Error('--by <person> is required');
  return tx(async (q) => {
    const p = await plan(q, items, 'FOR UPDATE');
    const bad = p.items.filter((c) => c.problems.length);
    if (bad.length) throw new Error(`refused: ${bad.map((c) => `${c.key}: ${c.problems.join('; ')}`).join(' | ')}`);
    if (p.digest !== digest) throw new Error(`the digest is ${p.digest}, not ${digest}. Review the report again`);
    const batch = `correct-${crypto.randomUUID().slice(0, 8)}`;
    for (const c of p.items) {
      await write(q, c, c.to);
      await log(q, 'record_corrected', by, c.why, { batch, key: c.key, table: c.table, id: c.id, old: c.old, new: c.to });
    }
    return { batch, corrected: p.items.length };
  });
}

async function restore(tx, batch, by) {
  if (!by) throw new Error('--by <person> is required');
  return tx(async (q) => {
    const all = (await q(`SELECT action_type, output_summary FROM agent_activity_log WHERE agent_name='record-correction'`)).rows
      .map((r) => ({ type: r.action_type, ...JSON.parse(r.output_summary) })).filter((d) => d.batch === batch);
    if (!all.length) throw new Error(`no corrections found for ${batch}`);
    if (all.some((d) => d.type === 'record_restored')) throw new Error(`${batch} was already restored`);
    for (const d of all) {
      if (!COLUMNS[d.table]) throw new Error(`unexpected table ${d.table}`);
      const row = (await q(`SELECT ${COLUMNS[d.table].join(', ')} FROM ${d.table} WHERE id=$1 FOR UPDATE`, [d.id])).rows[0];
      const moved = row ? Object.keys(d.new).filter((k) => row[k] !== d.new[k]) : ['row'];
      if (moved.length) throw new Error(`refused: ${d.key} changed since the correction (${moved.join(', ')})`);
      await write(q, d, d.old);
      await log(q, 'record_restored', by, `Undo of ${batch}`, { ...d, type: undefined });
    }
    return all.length;
  });
}

async function main() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
  const items = select(arg('--only'));
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const tx = async (fn) => {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const r = await fn((s, v) => c.query(s, v)); await c.query('COMMIT'); return r; }
    catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  };
  try {
    if (process.argv.includes('--apply')) console.log(await apply(tx, items, arg('--apply'), arg('--by')));
    else if (process.argv.includes('--restore')) console.log(`${await restore(tx, arg('--restore'), arg('--by'))} restored`);
    else {
      const p = await plan((s, v) => pool.query(s, v), items);
      for (const c of p.items) console.log(`${c.key}: ${c.problems.length ? `CANNOT APPLY, ${c.problems.join('; ')}` : `${JSON.stringify(c.old)} -> ${JSON.stringify(c.to)}`}`);
      console.log(`digest ${p.digest}\nNothing was changed.`);
    }
  } finally { await pool.end(); }
}

module.exports = { CORRECTIONS, select, plan, apply, restore };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
