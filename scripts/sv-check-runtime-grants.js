#!/usr/bin/env node
// Read-only: can the role this process is connected as perform every operation the cycle needs?
// No writes. has_table_privilege asks the catalogue, so nothing is attempted against real rows.
'use strict';
if (String(process.env.PLAYNEXA_SV_CONFIRM) !== 'yes') { process.stderr.write('REFUSED\n'); process.exit(2); }
const { query } = require('../src/lib/db');
const GUARD = require('./lib/office-boot-guard');

// Every table the cycle writes. The boot guard's list plus `daily_tasks`, which the cycle assigns
// into and which that list does not contain — so a missing grant there would pass boot and fail at
// 06:00 with nobody watching. That is exactly the gap worth probing before a demonstration.
const WRITES = [...GUARD.requiredTables(), 'daily_tasks'];
const NEED = ['SELECT', 'INSERT', 'UPDATE'];

(async () => {
  const who = (await query(`SELECT current_user AS u,
     (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super`)).rows[0];
  console.log('');
  console.log(`  connected as ${who.u} (superuser=${who.super})`);
  console.log('');
  let missing = 0; let absent = 0;
  for (const t of WRITES) {
    const ex = (await query(`SELECT to_regclass($1) IS NOT NULL AS present`, [t])).rows[0].present;
    if (!ex) { console.log(`  ${t.padEnd(30)} TABLE ABSENT`); absent++; continue; }
    const r = (await query(
      `SELECT ${NEED.map((p, i) => `has_table_privilege($1, $${i + 2}) AS p${i}`).join(', ')}`,
      [t, ...NEED.map((p) => p)])).rows[0];
    const lack = NEED.filter((p, i) => r[`p${i}`] !== true);
    if (lack.length) { console.log(`  ${t.padEnd(30)} MISSING ${lack.join(',')}`); missing++; }
    else console.log(`  ${t.padEnd(30)} SELECT INSERT UPDATE`);
  }
  // Sequences: an INSERT into a serial column fails without USAGE, and that failure arrives as a
  // permission error at the moment of the write rather than here.
  const seqs = (await query(
    `SELECT sequencename FROM pg_sequences WHERE schemaname = current_schema()`)).rows;
  const badSeq = [];
  for (const s of seqs) {
    const r = (await query(`SELECT has_sequence_privilege($1, 'USAGE') AS ok`, [s.sequencename])).rows[0];
    if (!r.ok) badSeq.push(s.sequencename);
  }
  console.log('');
  console.log(`  ${seqs.length} sequence(s); ${badSeq.length ? `MISSING USAGE on ${badSeq.join(', ')}` : 'USAGE on all of them'}`);
  console.log('');
  const bad = missing + absent + (badSeq.length ? 1 : 0);
  if (bad) { console.log(`  ${bad} PROBLEM(S) — the cycle would fail at one of these.`); process.exit(1); }
  console.log('  EVERY TABLE AND SEQUENCE THE CYCLE NEEDS IS WRITABLE BY THIS ROLE.');
  process.exit(0);
})().catch((e) => { console.error('FAILED', String(e.message).slice(0, 200)); process.exit(1); });
