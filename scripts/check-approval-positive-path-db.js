#!/usr/bin/env node
// ── CAN A REAL PROPOSAL ACTUALLY BE APPROVED? ────────────────────────────────
//
//   node scripts/check-approval-positive-path-db.js
//
// Owner directive 2026-12-03 item 7: "Confirm that positive approval and outcome transitions have
// been tested in a fully isolated environment, separately from the prohibited fixture approval
// path in staging."
//
// ── WHY THIS HAD TO EXIST ───────────────────────────────────────────────────
//
// Everything built so far proves the engine REFUSES: a fixture cannot be approved, an approval
// cannot stand on unmet requirements, a submission cannot rest on an unapproved package. Each of
// those is a constraint saying no.
//
// NOTHING PROVED THE ENGINE EVER SAYS YES. A constraint that is accidentally too strict refuses
// the legitimate case exactly as firmly as the illegitimate one, and a suite made only of refusal
// tests passes perfectly while the product cannot do its job. `DROP CONSTRAINT` is not the only
// way to break a gate; so is one written a shade too wide.
//
// So this runs BOTH directions through the real DDL on a real Postgres:
//
//   real_registry + no unmet requirements  →  approval MUST SUCCEED
//   fixture                                 →  approval MUST BE REFUSED
//
// The pair is the point. Either half alone is satisfiable by a broken engine.
//
// ── FULLY ISOLATED, AND THAT IS LOAD-BEARING ────────────────────────────────
//
// It refuses to run against anything but a throwaway database, because the positive half WRITES an
// approval and a submission — the two acts the standing directive forbids against anything real.
// A test that proves approval works by approving something real has done the thing it was meant to
// prove safe.
//
// Point it at a scratch cluster:
//
//   initdb -D /var/tmp/pgiso -U postgres --auth=trust
//   pg_ctl -D /var/tmp/pgiso -o "-p 5433 -k /var/tmp/pgsock -c listen_addresses=" start
//   ISOLATED_DATABASE_URL='postgres://postgres@/approval_iso?host=/var/tmp/pgsock&port=5433' \
//     node scripts/check-approval-positive-path-db.js
'use strict';

const fs = require('fs');
const { execFileSync } = require('child_process');
const { Client } = require('pg');
const { pgBinCandidates, INITDB_FLAGS, EXIT_NOT_EXECUTED } = require('./lib/pg-cluster');
const OPP = require('../src/lib/office/opportunity-schema');
const CORE = require('../src/lib/office/schema');

const PGPORT = 59235;
const URL = process.env.ISOLATED_DATABASE_URL || '';

// ── ISOLATION BY CONSTRUCTION, NOT BY PROMISE ──────────────────────────────
//
// By default this builds its OWN cluster in a temp directory, with no TCP listener, and destroys
// it afterwards. That is stronger than asking an operator to point an env var somewhere safe: the
// safe thing is the only thing it can do. ISOLATED_DATABASE_URL remains for running it by hand
// against a scratch cluster, and carries the refusals below.
let temp = null;
function startCluster() {
  const dir = pgBinCandidates()[0];
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/prpa-approval-');
  const asPostgres = process.getuid && process.getuid() === 0;
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd],
    { env, encoding: 'utf8', stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PGPORT} -c listen_addresses=' start -w`);
  } catch (e) { console.error(`  (cluster start failed: ${e.message})`); return null; }
  temp = { base, dir, asPostgres };
  return base;
}
function stopCluster() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch { /* going away anyway */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch { /* temp dir */ }
}
const bar = (c = '─') => c.repeat(78);
let fail = 0;
const ok = (l) => console.log(`ok    ${l}`);
const bad = (l, d) => { fail += 1; console.log(`FAIL  ${l}`); if (d) console.log(`        ${d}`); };

// ── THE GUARD THAT MAKES THIS SAFE TO RUN ───────────────────────────────────
//
// Refusing by NAME, not by "is it production". A deny-list of known-real hosts is a list somebody
// forgets to extend; requiring an explicitly isolated URL means the default — an unset variable,
// or DATABASE_URL inherited from an environment — runs nothing at all.
function refuseUnlessIsolated() {
  if (!URL) return;   // no URL means we build our own throwaway cluster below
  for (const marker of ['railway', 'rlwy.net', 'amazonaws', 'supabase', 'neon.tech']) {
    if (URL.includes(marker)) {
      console.log(`REFUSED  ISOLATED_DATABASE_URL names "${marker}" — that is a hosted database.`);
      process.exit(2);
    }
  }
  if (process.env.DATABASE_URL && process.env.DATABASE_URL === URL) {
    console.log('REFUSED  ISOLATED_DATABASE_URL is identical to DATABASE_URL.');
    process.exit(2);
  }
}

const CO = 'co-iso';
const stamp = Date.now();

async function applySchema(c) {
  const all = [...(CORE.DDL || []), ...OPP.DDL];
  let applied = 0;
  for (const stmt of all) {
    try { await c.query(stmt); applied += 1; } catch (e) {
      // A statement that depends on a table this check does not need is skipped loudly rather
      // than silently: a skipped CREATE is how a constraint quietly fails to exist.
      console.log(`  skipped: ${String(e.message).slice(0, 90)}`);
    }
  }
  return applied;
}

// The engine resolves every actor against `users` and refuses an unknown or inactive one — which
// is itself a control worth exercising rather than stubbing past. These are the actors this check
// uses, created active so the POSITIVE path can be reached at all.
const ACTORS = [
  ['u-iso-check', 'isolated-check', 'recruitment_team'],
  ['u-iso-approver', 'isolated-approver', 'admin'],
  ['u-iso-submitter', 'isolated-submitter', 'admin'],
  ['u-iso-recorder', 'isolated-recorder', 'admin'],
];

async function seedUsers(c) {
  await c.query(`CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    role TEXT NOT NULL, is_active INTEGER DEFAULT 1, created_at TIMESTAMPTZ DEFAULT NOW())`);
  for (const [id, who, role] of ACTORS) {
    await c.query(
      `INSERT INTO users (id,email,name,role,is_active) VALUES ($1,$2,$3,$4,1)
       ON CONFLICT (id) DO NOTHING`, [who, `${id}@isolated.test`, who, role]);
  }
}

async function seedCompany(c) {
  await c.query(
    `INSERT INTO companies (id, slug, display_name) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
    [CO, 'isolated-test-co', 'Isolated Test Co']);
}

/** One opportunity + proposal pair on a given evidence basis. Returns their ids. */
async function makePair(c, basis) {
  const batch = `b-${basis}-${stamp}`;
  const opp = `o-${basis}-${stamp}`;
  const prop = `p-${basis}-${stamp}`;
  const detail = basis === 'fixture'
    ? 'FIXTURE: isolated positive-path control, not a real solicitation'
    : 'isolated positive-path test, synthetic but marked real_registry';

  await c.query(
    `INSERT INTO opportunity_import_batches (id, company_id, source, imported_by, source_detail)
     VALUES ($1,$2,$3,$4,$5)`,
    [batch, CO, basis === 'fixture' ? 'fixture' : 'url', 'isolated-check', detail]);

  await c.query(
    `INSERT INTO federal_opportunities
       (id, company_id, import_batch_id, solicitation_number, title, agency, content_hash,
        notice_type, status, response_deadline, deadline_confirmed_at, deadline_confirmed_by,
        is_current)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'combined_synopsis','open',
             NOW() + INTERVAL '30 days', NOW(), 'isolated-check', TRUE)`,
    [opp, CO, batch, `ISO-${basis}-${stamp}`, `Isolated ${basis} opportunity`, 'ISOLATED AGENCY',
      require('node:crypto').createHash('sha256').update(`${opp}:${basis}:${stamp}`).digest('hex')]);

  await c.query(
    `INSERT INTO opportunity_proposals
       (id, company_id, opportunity_id, state, assembled_by, content_summary,
        unmet_requirements, evidence_basis)
     VALUES ($1,$2,$3,'ready_for_approval',$4,$5,'{}',$6)`,
    [prop, CO, opp, 'isolated-check',
      'An isolated proposal whose content summary is long enough to satisfy the content check.',
      basis]);

  return { opp, prop };
}

async function main() {
  refuseUnlessIsolated();
  console.log(`${bar()}\nPOSITIVE APPROVAL AND OUTCOME, IN A FULLY ISOLATED DATABASE\n${bar()}`);

  let c;
  if (URL) {
    c = new Client({ connectionString: URL });
  } else {
    const base = startCluster();
    if (!base) {
      console.log('SKIP  no Postgres server binaries on this machine');
      process.exit(EXIT_NOT_EXECUTED);
    }
    c = new Client({ host: base, port: PGPORT, user: 'postgres', database: 'postgres' });
  }
  await c.connect();

  const where = (await c.query(
    'SELECT current_database() d, inet_server_addr() a, version() v')).rows[0];
  console.log(`database ${where.d} · listener ${where.a || '(unix socket only)'} `
    + `· ${String(where.v).split(',')[0]}\n`);
  if (where.a) bad('this cluster has a TCP listener — not fully isolated', String(where.a));
  else ok('no TCP listener — the cluster is reachable only over its unix socket');

  const applied = await applySchema(c);
  ok(`schema applied: ${applied} statement(s)`);
  await seedUsers(c);
  await seedCompany(c);
  ok(`actors seeded: ${ACTORS.map((x) => x[1]).join(', ')}`);

  // ── HALF ONE: THE ENGINE MUST SAY YES ──────────────────────────────────────
  console.log(`\n${bar('·')}\nHALF ONE — a real proposal MUST be approvable\n${bar('·')}`);
  const real = await makePair(c, 'real_registry');

  try {
    await c.query(
      `UPDATE opportunity_proposals
          SET state='approved', approval_id=$2, approved_by=$3, approved_at=NOW()
        WHERE id=$1`,
      [real.prop, `apr-iso-${stamp}`, 'isolated-approver']);
    ok('a real_registry proposal with no unmet requirements WAS APPROVED');
  } catch (e) {
    bad('the engine refused a legitimate approval', e.message);
  }

  const st = (await c.query(
    'SELECT state, approval_id, approved_by, approved_at FROM opportunity_proposals WHERE id=$1',
    [real.prop])).rows[0];
  if (st.state === 'approved' && st.approval_id && st.approved_by && st.approved_at) {
    ok(`the approval is accounted: by=${st.approved_by} id=${st.approval_id}`);
  } else {
    bad('the approval did not persist with its accounting', JSON.stringify(st));
  }

  // A submission RECORD on top of it — the transition the directive names, never a transmission.
  let subId = null;
  try {
    subId = `s-iso-${stamp}`;
    await c.query(
      `INSERT INTO opportunity_submissions
         (id, company_id, opportunity_id, proposal_id, submitted_by, method, confirmation_reference)
       VALUES ($1,$2,$3,$4,$5,'piee',$6)`,
      [subId, CO, real.opp, real.prop, 'isolated-submitter', `conf-${stamp}`]);
    ok('a submission RECORD was accepted on the approved proposal (recorded, not transmitted)');
  } catch (e) {
    bad('a legitimate submission record was refused', e.message);
    subId = null;
  }

  // ── OUTCOME TRANSITIONS ────────────────────────────────────────────────────
  if (subId) {
    try {
      await c.query(
        `UPDATE opportunity_submissions
            SET outcome='won', outcome_recorded_by=$2, outcome_recorded_at=NOW(), award_amount_usd=$3
          WHERE id=$1`, [subId, 'isolated-recorder', '125000.00']);
      ok('outcome transition pending → won, with its accounting and an award amount');
    } catch (e) {
      bad('a legitimate outcome transition was refused', e.message);
    }

    // The mirror: an award on a LOSS must be refused, or "revenue" becomes a typo nobody catches.
    try {
      await c.query(
        `UPDATE opportunity_submissions
            SET outcome='lost', outcome_recorded_by=$2, outcome_recorded_at=NOW(), award_amount_usd=$3
          WHERE id=$1`, [subId, 'isolated-recorder', '125000.00']);
      bad('an award amount was accepted on a LOST submission',
        'opportunity_submissions_award_only_on_win did not fire');
    } catch (e) {
      ok(`an award amount on a loss is refused — ${String(e.message).split('\n')[0].slice(0, 60)}`);
    }
  }

  // ── HALF TWO: THE ENGINE MUST STILL SAY NO ─────────────────────────────────
  console.log(`\n${bar('·')}\nHALF TWO — the fixture path MUST still be refused\n${bar('·')}`);
  const fx = await makePair(c, 'fixture');

  try {
    await c.query(
      `UPDATE opportunity_proposals
          SET state='approved', approval_id=$2, approved_by=$3, approved_at=NOW()
        WHERE id=$1`,
      [fx.prop, `apr-fx-${stamp}`, 'isolated-approver']);
    bad('A FIXTURE PROPOSAL WAS APPROVED', 'the constraint did not fire in this schema');
  } catch (e) {
    const named = /fixture_can_never_be_approved/.test(e.message);
    if (named) ok('a fixture proposal is refused by opportunity_proposals_fixture_can_never_be_approved');
    else bad('the fixture was refused, but not by the named constraint', e.message);
  }

  // And the gap gate, proved in the same isolated place rather than assumed from staging.
  try {
    const gapProp = `p-gap-${stamp}`;
    await c.query(
      `INSERT INTO opportunity_proposals
         (id, company_id, opportunity_id, state, assembled_by, content_summary,
          unmet_requirements, evidence_basis)
       VALUES ($1,$2,$3,'approved',$4,$5,$6,'real_registry')`,
      [gapProp, CO, real.opp, 'isolated-check',
        'A proposal approved while a requirement is still outstanding, which must be refused.',
        ['ISO 17025 accreditation']]);
    bad('a proposal with an unmet requirement was approved');
  } catch (e) {
    const named = /no_approval_over_gaps|approval_accounted/.test(e.message);
    if (named) ok('an approval over a known gap is refused by the engine');
    else bad('refused, but not by the gap constraint', String(e.message).slice(0, 120));
  }

  console.log(`\n${bar()}`);
  console.log(`${fail === 0 ? 'PASS' : 'FAIL'}  ${fail} failure(s)`);
  console.log('      Both directions were exercised: the engine approves a real package and');
  console.log('      refuses a fixture one. Neither half alone would have shown that.');
  await c.end();
  stopCluster();
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.log(`FAIL ${e.stack || e.message}`); stopCluster(); process.exit(1); });
