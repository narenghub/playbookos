#!/usr/bin/env node
// ── WHAT IS IN THE SYNTHETIC-VALIDATION DATABASE, READ-ONLY ─────────────────
//
//   DATABASE_URL=… node scripts/sv-inventory.js [--json]
//     exit 0 = the environment is identified and every row is accounted for
//          1 = it is not
//          2 = refused before looking
//
// Owner directive 2026-11-29, Decision 2: *"Verify the resulting schema and data inventory after
// migration."* Decision 4: *"reject unclassified or imported records."*
//
// This is the standing answer to "what is in there?", separate from provisioning so it can be run
// at any point during the 72-hour demonstration without the risk of a script that also writes.
// It is a DECLARED entrypoint in sv-identity.js; nothing here writes, and the sanitize function is
// not even required.
//
// ── WHY IT ASKS RAILWAY, AND WHAT IT DOES WHEN IT CANNOT ───────────────────
//
// Five of the six conditions are infrastructure facts, and they are fetched from the Railway API
// for the PINNED ids rather than read from this process's environment. Without a token it cannot
// evaluate them, and it says so and exits 2 — not "the data looks fine", which would be five
// sixths of an answer presented as a whole one.

'use strict';

const https = require('node:https');
const SV = require('./lib/sv-identity');
const FIX = require('./lib/sv-fixtures');
const PINS = require('./lib/sv-pins');

const ENTRY = 'scripts/sv-inventory.js';
const AS_JSON = process.argv.includes('--json');

const die = (code, msg) => { process.stderr.write(`REFUSED  ${msg}\n`); process.exit(code); };

if (!process.env.DATABASE_URL) die(2, 'DATABASE_URL is not set.');
if (!PINS.environmentId || !PINS.databaseServiceId) {
  die(2, 'the synthetic-validation environment is not provisioned: scripts/lib/sv-pins.js has no '
    + 'environment or database service id. Nothing can be compared against.');
}

function gql(query, variables, token) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ query, variables });
    const req = https.request({
      hostname: 'backboard.railway.com', path: '/graphql/v2', method: 'POST',
      headers: { 'Project-Access-Token': token, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload) },
      timeout: 30000,
    }, (res) => {
      let out = '';
      res.on('data', (c) => { out += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(out)); } catch { reject(new Error(out.slice(0, 200))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(payload);
  });
}

/**
 * The five infrastructure facts, for the PINNED ids only.
 *
 * Note what is NOT passed in from anywhere: the environment NAME. The pinned environment inside
 * `playnexa-m7-dev` that holds the gated development database is itself called `production`, which
 * is why every directive since the first has said the name must never decide authorization. This
 * function asks by id and never reads a name for any purpose but printing it.
 */
async function fetchInfra(token) {
  const vars = await gql(
    `query($p:String!,$e:String!,$s:String!){
       variables(projectId:$p, environmentId:$e, serviceId:$s) }`,
    { p: PINS.projectId, e: PINS.environmentId, s: PINS.databaseServiceId }, token);
  if (vars.errors) {
    throw new Error(`the pinned environment's variables could not be read: `
      + `${vars.errors.map((e) => e.message).join('; ').slice(0, 160)}`);
  }
  const v = vars.data.variables || {};
  const url = v.DATABASE_URL || v.DATABASE_PRIVATE_URL || null;
  return {
    projectId: PINS.projectId,
    environmentId: PINS.environmentId,
    databaseServiceId: PINS.databaseServiceId,
    databaseUrlDigest: url ? SV.credentialDigest(url) : null,
    environmentNonce: v[PINS.nonceVariable] || null,
  };
}

(async () => {
  const token = process.env.RAILWAY_TOKEN;
  if (!token) {
    die(2, 'RAILWAY_TOKEN is not set. Five of the six identity conditions are infrastructure facts '
      + 'fetched from the Railway API, and reporting only the sixth would be five sixths of an '
      + 'answer presented as a whole one.');
  }

  let infra;
  try { infra = await fetchInfra(token); } catch (e) { die(2, e.message); }

  const { query } = require('../src/lib/db');
  const id = await SV.assertSyntheticValidationDatabase(query, {
    entrypoint: ENTRY, pins: PINS, infra, credential: process.env.DATABASE_URL,
    log: AS_JSON ? () => {} : console.log,
  });

  const inv = await FIX.inventory(query);

  if (AS_JSON) {
    console.log(JSON.stringify({ verdict: id.verdict, agreed: id.agreed, disagreed: id.disagreed,
      inventory: inv }, null, 2));
  } else {
    console.log(`\n  ── data inventory ──\n`);
    console.log(`  ${inv.populated.length} populated table(s) of the whole schema`);
    for (const p of inv.populated.slice(0, 40)) console.log(`    ${p.table.padEnd(34)} ${p.rows}`);
    if (inv.populated.length > 40) console.log(`    … and ${inv.populated.length - 40} more`);
    for (const r of inv.ruleClassified) {
      console.log(`\n  classified by rule: ${r.rows} row(s) in ${r.table} — ${r.rule}`);
    }
    if (inv.unclassified.length) {
      console.log('\n  UNCLASSIFIED — these refuse the environment:');
      for (const u of inv.unclassified) console.log(`    ${u.table}: ${u.why}`);
    }
    if (inv.notEmpty.length) {
      console.log('\n  TABLES THAT MUST BE EMPTY AND ARE NOT:');
      for (const t of inv.notEmpty) console.log(`    ${t.table}: ${t.rows} row(s)`);
    }
    console.log('');
  }

  process.exit(id.ok && inv.ok ? 0 : 1);
})().catch((e) => {
  process.stderr.write(`REFUSED  ${e && e.message ? e.message : e}\n`);
  process.exit(2);
});
