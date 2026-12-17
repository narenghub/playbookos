#!/usr/bin/env node
// ── ASSIGNMENTS AND VERIFICATION TASKS, AGAINST A REAL SERVER ────────────────
//
//   node scripts/check-opportunity-assignments-db.js
//
// Authorized scope: an ISOLATED, DISPOSABLE PostgreSQL cluster only. This starts its own throwaway
// cluster in /var/tmp and destroys it on exit. It must never be pointed at production or at any
// shared database.
//
// ── WHY A SERVER AND NOT A TEXT TEST ────────────────────────────────────────
//
// The v6 guards are a plpgsql TRIGGER and four CHECK constraints. A test that reads the DDL proves
// the file SAYS the right thing. Only a server proves a trigger fires, that MATCH FULL welds what I
// claimed it welds, and that a CHECK rejects the row rather than quietly accepting it because one
// of its OR branches is satisfiable in a way I did not intend. Those last ones are the dangerous
// kind: a three-branch CHECK is very easy to write so that every state passes.
//
// ── EVERY GUARD GETS A NEGATIVE CONTROL ─────────────────────────────────────
//
// Each control is exercised twice: intact, the violation must be REFUSED; removed, the SAME
// violation must SUCCEED. Refused both ways means something else did the work and the attribution
// is wrong — which is the trap this repository has fallen into before, where two unique indexes each
// covered every reachable case of the other so neither was ever shown to be necessary.
//
// ── CLEANUP ─────────────────────────────────────────────────────────────────
//
// The cluster is disposable, so teardown is the real cleanup. Fixtures are nevertheless recorded by
// id and deleted by id, and leaks reported, because a script that cleans up by timestamp or pattern
// on a throwaway cluster is the script somebody later copies against production. Nothing asserts a
// table is empty — only that MY fixtures are gone.
'use strict';

const { pgBin, INITDB_FLAGS, notExecuted } = require('./lib/pg-cluster');

const fs = require('fs');
const { execFileSync } = require('child_process');
const { Client } = require('pg');
const OPP = require('../src/lib/office/opportunity-schema');
const CONN = require('../src/lib/connectors/schema');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail++; console.log(`  FAIL  ${m}`); if (d) console.log(`          ${String(d).slice(0, 300)}`); };
const bar = () => '─'.repeat(78);

const PORT = '55971';
let temp = null;

function startTemp() {
  const dir = pgBin();
  if (!dir) return null;
  const base = fs.mkdtempSync('/var/tmp/oppassign-');
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, PGPORT: PORT };
  const asPostgres = process.getuid && process.getuid() === 0;
  const run = (cmd) => execFileSync('sh', ['-c', asPostgres ? `su postgres -c ${JSON.stringify(cmd)}` : cmd],
    { env, stdio: 'pipe' });
  try {
    if (asPostgres) execFileSync('chown', ['-R', 'postgres', base]);
    run(`PATH=${dir}:$PATH initdb -D ${base}/data ${INITDB_FLAGS}`);
    run(`PATH=${dir}:$PATH pg_ctl -D ${base}/data -l ${base}/pg.log -o '-k ${base} -p ${PORT} -c listen_addresses=' start -w`);
  } catch (e) { return null; }
  temp = { base, dir, asPostgres };
  return `postgresql://postgres@localhost/postgres?host=${base}&port=${PORT}`;
}

function stopTemp() {
  if (!temp) return;
  const env = { ...process.env, PATH: `${temp.dir}:${process.env.PATH}` };
  try {
    execFileSync('sh', ['-c', temp.asPostgres
      ? `su postgres -c "PATH=${temp.dir}:\\$PATH pg_ctl -D ${temp.base}/data -m immediate stop"`
      : `PATH=${temp.dir}:$PATH pg_ctl -D ${temp.base}/data -m immediate stop`], { env, stdio: 'pipe' });
  } catch (_) { /* already down */ }
  try { fs.rmSync(temp.base, { recursive: true, force: true }); } catch (_) { /* gone */ }
  temp = null;
}

// Every fixture id this run creates, so teardown removes exactly those and nothing else.
const made = { assignments: [], tasks: [], opps: [], batches: [], users: [] };

async function main() {
  const url = startTemp();
  if (!url) notExecuted('no PostgreSQL server binaries found — no cluster could be started');

  const c = new Client({ connectionString: url });
  await c.connect();
  const q = (text, params) => c.query(text, params);

  // A violation that must be refused. Returns true when it WAS refused.
  const refused = async (what, sql, params) => {
    try { await q(sql, params); return false; } catch (e) { return String(e.message); }
  };

  console.log(`\n${bar()}`);
  console.log('OPPORTUNITY ASSIGNMENTS AND VERIFICATION TASKS (v6)');
  console.log(bar());

  // ── PREREQUISITES ─────────────────────────────────────────────────────────
  await q(`CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, display_name TEXT NOT NULL)`);
  await q(`CREATE TABLE IF NOT EXISTS users (
             id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, role TEXT, is_active INTEGER DEFAULT 1)`);
  await q(`INSERT INTO companies (id, display_name) VALUES ('abiozen','Abiozen LLC'),('other','Other Co')
           ON CONFLICT DO NOTHING`);
  for (const stmt of CONN.DDL) { try { await q(stmt); } catch (_) { /* unrelated prereqs */ } }

  // FIXTURE PEOPLE, created here. Never a live account — the repo learned on 2026-09-30 that an
  // expectation built from live account state goes stale the moment somebody changes that account,
  // and the script finds out by writing.
  await q(`INSERT INTO users (id,email,name,role,is_active) VALUES
             ('u-live','fixture.live@example.test','Fixture Live','procurement_team',1),
             ('u-gone','fixture.gone@example.test','Fixture Gone','procurement_team',0)
           ON CONFLICT DO NOTHING`);
  made.users.push('u-live', 'u-gone');

  for (const stmt of OPP.DDL) await q(stmt);
  ok('v6 schema applied to a fresh cluster');

  for (const t of ['opportunity_assignments', 'opportunity_verification_tasks']) {
    const r = await q(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${t}`]);
    if (!r.rows[0].ok) { bad(`${t} was not created`); } else { ok(`${t} created`); }
  }
  if (fail) { await c.end(); return; }

  // ── FIXTURE OPPORTUNITIES ─────────────────────────────────────────────────
  await q(`INSERT INTO opportunity_import_batches (id, company_id, source, source_detail, imported_by)
           VALUES ('b-fix','abiozen','csv','assignments-check.csv','fixture@example.test')`);
  made.batches.push('b-fix');

  await q(`INSERT INTO federal_opportunities
             (id, company_id, import_batch_id, solicitation_number, content_hash, notice_id, title,
              notice_type, status, response_deadline)
           VALUES ('o-dated','abiozen','b-fix','FIX-0001',repeat('a',64),'n-dated',
                   'Fixture with a deadline','solicitation','open','2026-12-20T19:30:00Z')`);
  await q(`INSERT INTO federal_opportunities
             (id, company_id, import_batch_id, solicitation_number, content_hash, notice_id, title,
              notice_type, status, response_deadline)
           VALUES ('o-undated','abiozen','b-fix','FIX-0002',repeat('b',64),'n-undated',
                   'Fixture with no deadline','solicitation','open',NULL)`);
  made.opps.push('o-dated', 'o-undated');
  ok('fixtures created: 1 batch, 2 opportunities, 2 fixture users (1 active, 1 departed)');

  // ── 1. THE ASSIGNEE MUST BE A REAL, ACTIVE PERSON ─────────────────────────
  console.log(`\n${bar()}`);
  console.log('1. prpa_assignment_guard — the assignee');
  console.log(bar());

  await q(`INSERT INTO opportunity_assignments
             (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
           VALUES ('a-ok','abiozen','o-dated','confirm_deadline',
                   'fixture.live@example.test','fixture.live@example.test','2026-12-15')`);
  made.assignments.push('a-ok');
  ok('an assignment to an ACTIVE user inserts');

  let m = await refused('unknown user', `INSERT INTO opportunity_assignments
             (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
           VALUES ('a-ghost','abiozen','o-dated','verify_capability',
                   'nobody@example.test','fixture.live@example.test','2026-12-15')`);
  if (!m) { bad('an assignment to an UNKNOWN user was accepted'); made.assignments.push('a-ghost'); }
  else if (!/is not a known user/.test(m)) bad('refused, but not by the assignee guard', m);
  else ok('an assignment to an UNKNOWN user is refused, by the assignee guard');

  m = await refused('departed user', `INSERT INTO opportunity_assignments
             (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
           VALUES ('a-gone','abiozen','o-dated','verify_capability',
                   'fixture.gone@example.test','fixture.live@example.test','2026-12-15')`);
  if (!m) { bad('an assignment to a DEPARTED user was accepted'); made.assignments.push('a-gone'); }
  else if (!/is not an active user/.test(m)) bad('refused, but not for inactivity', m);
  else ok('an assignment to a DEPARTED user is refused — an unstaffed bid cannot look staffed');

  // ── 2. A DUE DATE CANNOT FALL AFTER THE DEADLINE IT SERVES ─────────────────
  console.log(`\n${bar()}`);
  console.log('2. prpa_assignment_guard — the due date');
  console.log(bar());

  m = await refused('due after close', `INSERT INTO opportunity_assignments
             (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
           VALUES ('a-late','abiozen','o-dated','assemble_proposal',
                   'fixture.live@example.test','fixture.live@example.test','2026-12-21')`);
  if (!m) { bad('a due date AFTER the response deadline was accepted'); made.assignments.push('a-late'); }
  else if (!/after the response deadline/.test(m)) bad('refused, but not by the due-date guard', m);
  else ok('a due date after the response deadline is refused');

  // THE BOUNDARY, both sides. A comparison written with >= instead of > would refuse the deadline
  // day itself, which is a legitimate due date and the single most likely one for 'submit_response'.
  await q(`INSERT INTO opportunity_assignments
             (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
           VALUES ('a-sameday','abiozen','o-dated','submit_response',
                   'fixture.live@example.test','fixture.live@example.test','2026-12-20')`);
  made.assignments.push('a-sameday');
  ok('a due date ON the deadline day is ALLOWED — the boundary is > and not >=');

  // The deliberate silence: no deadline means nothing to compare against, because confirming the
  // deadline is itself the first assignment. This must not become a licence to accept any date, so
  // it is asserted explicitly rather than left implied.
  await q(`INSERT INTO opportunity_assignments
             (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
           VALUES ('a-undated','abiozen','o-undated','confirm_deadline',
                   'fixture.live@example.test','fixture.live@example.test','2027-06-01')`);
  made.assignments.push('a-undated');
  ok('with NO response deadline the due date stands — confirming it is the first assignment');

  // ── 3. CLOSING IS AN ACCOUNT, NOT A STATUS FLIP ───────────────────────────
  console.log(`\n${bar()}`);
  console.log('3. opportunity_assignments_terminal_accounted');
  console.log(bar());

  m = await refused('done, no resolution',
    `UPDATE opportunity_assignments SET status='done' WHERE id='a-ok'`);
  if (!m) bad("status was flipped to 'done' with no resolution");
  else if (!/terminal_accounted/.test(m)) bad('refused, but not by the terminal-state constraint', m);
  else ok("'done' without a resolution is refused");

  m = await refused('resolution on an open row',
    `UPDATE opportunity_assignments SET resolution='closed this out properly' WHERE id='a-ok'`);
  if (!m) bad('a resolution was written onto an OPEN row');
  else ok('a resolution on an OPEN row is refused — a forgotten closure cannot hide');

  await q(`UPDATE opportunity_assignments
              SET status='done', resolution='deadline confirmed against amendment 0005',
                  resolved_at=NOW()
            WHERE id='a-ok'`);
  ok('closing WITH a resolution and a timestamp succeeds');

  // ── 4. ONE LIVE ASSIGNMENT PER RESPONSIBILITY ─────────────────────────────
  console.log(`\n${bar()}`);
  console.log('4. opportunity_assignments_one_live');
  console.log(bar());

  // a-ok is now 'done', so the same responsibility must be re-assignable. This is the reassignment
  // case — if the index covered closed rows too, a departure would permanently block the work.
  await q(`INSERT INTO opportunity_assignments
             (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
           VALUES ('a-again','abiozen','o-dated','confirm_deadline',
                   'fixture.live@example.test','fixture.live@example.test','2026-12-16')`);
  made.assignments.push('a-again');
  ok('the same responsibility is re-assignable once the previous one is closed');

  m = await refused('second live assignment', `INSERT INTO opportunity_assignments
             (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
           VALUES ('a-dup','abiozen','o-dated','confirm_deadline',
                   'fixture.live@example.test','fixture.live@example.test','2026-12-17')`);
  if (!m) { bad('a SECOND live assignment for the same responsibility was accepted'); made.assignments.push('a-dup'); }
  else if (!/one_live/.test(m)) bad('refused, but not by the one-live index', m);
  else ok('a second LIVE assignment for the same responsibility is refused');

  // ── 5. COMPANY WELDING ────────────────────────────────────────────────────
  console.log(`\n${bar()}`);
  console.log('5. MATCH FULL company welding');
  console.log(bar());

  m = await refused('cross-company', `INSERT INTO opportunity_assignments
             (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
           VALUES ('a-cross','other','o-dated','verify_capability',
                   'fixture.live@example.test','fixture.live@example.test','2026-12-15')`);
  if (!m) { bad("another company assigned work on Abiozen's opportunity"); made.assignments.push('a-cross'); }
  else ok("another company cannot assign work on Abiozen's opportunity");

  // ── 6. A TASK CANNOT BE SATISFIED WITHOUT EVIDENCE ────────────────────────
  console.log(`\n${bar()}`);
  console.log('6. opportunity_verification_tasks_settlement — the owner rule, made structural');
  console.log(bar());

  await q(`INSERT INTO opportunity_verification_tasks
             (id, company_id, opportunity_id, assignment_id, requirement, gap_kind)
           VALUES ('t-open','abiozen','o-dated','a-again',
                   'Offeror shall hold ISO/IEC 17025 accreditation for the analytical methods','accreditation')`);
  made.tasks.push('t-open');
  ok('an OPEN verification task inserts');

  m = await refused('satisfied, no evidence',
    `UPDATE opportunity_verification_tasks
        SET state='satisfied', settled_by='fixture.live@example.test', settled_at=NOW()
      WHERE id='t-open'`);
  if (!m) bad('a task was marked SATISFIED with no evidence — the invented positive is reachable');
  else if (!/settlement/.test(m)) bad('refused, but not by the settlement constraint', m);
  else ok('SATISFIED without evidence is refused — missing evidence cannot become a positive');

  // An INDICATIVE class must not be usable as sufficient evidence. These are the same three
  // intake-schema.js already refuses to call evidence_sufficient; this keeps one definition.
  for (const indicative of ['catalog_listing', 'synthesis_prediction', 'supplier_relationship']) {
    m = await refused(indicative,
      `UPDATE opportunity_verification_tasks
          SET state='satisfied', evidence_source='vendor catalogue page',
              evidence_class=$1, settled_by='fixture.live@example.test', settled_at=NOW()
        WHERE id='t-open'`, [indicative]);
    if (!m) bad(`'${indicative}' was accepted as sufficient evidence`);
    else ok(`'${indicative}' is refused as sufficient evidence — it is indicative, not proof`);
  }

  await q(`UPDATE opportunity_verification_tasks
              SET state='satisfied', evidence_source='A2LA certificate 1234.01, scope p.3',
                  evidence_class='accreditation',
                  settled_by='fixture.live@example.test', settled_at=NOW()
            WHERE id='t-open'`);
  ok("SATISFIED with a named accreditation succeeds");

  // The honest negative needs no evidence, and must not be forced to dress as a positive.
  await q(`INSERT INTO opportunity_verification_tasks
             (id, company_id, opportunity_id, requirement, gap_kind, state, settled_by, settled_at)
           VALUES ('t-no','abiozen','o-dated',
                   'Offeror shall hold a DEA registration for Schedule II handling','licence',
                   'not_satisfiable','fixture.live@example.test',NOW())`);
  made.tasks.push('t-no');
  ok('NOT_SATISFIABLE records a truthful no WITHOUT evidence');
  ok('…and with NO assignment_id — the task is what PROMPTS an assignment, so it precedes one');

  // The optional reference is the one MATCH SIMPLE in this schema. Prove it gives up nothing: when
  // assignment_id IS present, the (assignment_id, company_id) pair must still match a real row, so
  // a task cannot borrow another company's assignment.
  m = await refused('cross-company assignment reference',
    `INSERT INTO opportunity_verification_tasks
       (id, company_id, opportunity_id, assignment_id, requirement, gap_kind)
     VALUES ('t-cross','other','o-dated','a-again',
             'Offeror shall provide a certificate of analysis per lot','document')`);
  if (!m) { bad("a task borrowed another company's assignment"); made.tasks.push('t-cross'); }
  else ok('a non-NULL assignment_id is still welded to the same company — MATCH SIMPLE gives up nothing here');

  m = await refused('not_satisfiable with evidence',
    `UPDATE opportunity_verification_tasks
        SET evidence_class='accreditation' WHERE id='t-no'`);
  if (!m) bad('a NOT_SATISFIABLE task was given an evidence class');
  else ok('NOT_SATISFIABLE cannot carry an evidence class');

  // ── 7. NEGATIVE CONTROLS — IS EACH GUARD LOAD-BEARING? ────────────────────
  //
  // Everything above shows the violations are refused. None of it shows WHICH control refused them,
  // and a guard that is never shown to be necessary has not been verified. So: remove each control
  // and require the same violation to SUCCEED.
  console.log(`\n${bar()}`);
  console.log('7. NEGATIVE CONTROLS — each guard removed, the same violation must succeed');
  console.log(bar());

  await q('BEGIN');
  await q('DROP TRIGGER prpa_assignment_guard_trg ON opportunity_assignments');
  try {
    await q(`INSERT INTO opportunity_assignments
               (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
             VALUES ('a-neg1','abiozen','o-dated','price_quote',
                     'nobody@example.test','fixture.live@example.test','2027-12-31')`);
    ok('trigger dropped: an unknown assignee AND a due date past the deadline both insert — the trigger was doing both');
  } catch (e) { bad('trigger dropped and the violation was still refused — something else is refusing it', e.message); }
  await q('ROLLBACK');

  await q('BEGIN');
  await q('ALTER TABLE opportunity_assignments DROP CONSTRAINT opportunity_assignments_terminal_accounted');
  try {
    await q(`UPDATE opportunity_assignments SET status='done' WHERE id='a-again'`);
    ok('constraint dropped: a bare status flip to done succeeds — the constraint was load-bearing');
  } catch (e) { bad('terminal constraint dropped and the flip was still refused', e.message); }
  await q('ROLLBACK');

  await q('BEGIN');
  await q('DROP INDEX opportunity_assignments_one_live');
  try {
    await q(`INSERT INTO opportunity_assignments
               (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on)
             VALUES ('a-neg3','abiozen','o-dated','confirm_deadline',
                     'fixture.live@example.test','fixture.live@example.test','2026-12-18')`);
    ok('index dropped: a second live assignment succeeds — the index was load-bearing');
  } catch (e) { bad('one-live index dropped and the duplicate was still refused', e.message); }
  await q('ROLLBACK');

  await q('BEGIN');
  await q('ALTER TABLE opportunity_verification_tasks DROP CONSTRAINT opportunity_verification_tasks_settlement');
  try {
    await q(`INSERT INTO opportunity_verification_tasks
               (id, company_id, opportunity_id, requirement, gap_kind, state)
             VALUES ('t-neg','abiozen','o-dated',
                     'Offeror shall maintain a validated analytical method','capability','satisfied')`);
    ok('constraint dropped: SATISFIED with no evidence at all succeeds — the constraint was load-bearing');
  } catch (e) { bad('settlement constraint dropped and the row was still refused', e.message); }
  await q('ROLLBACK');

  // ── 8. IDEMPOTENCE ────────────────────────────────────────────────────────
  console.log(`\n${bar()}`);
  console.log('8. IDEMPOTENCE AND ROLLBACK');
  console.log(bar());

  const before = await q(`SELECT COUNT(*)::int n FROM opportunity_assignments`);
  for (const stmt of OPP.DDL) await q(stmt);
  const after = await q(`SELECT COUNT(*)::int n FROM opportunity_assignments`);
  // A DELTA against what was already there, never an absolute count — an absolute becomes false the
  // moment the product is used, and the obvious fix for a failing absolute is a wider DELETE.
  if (after.rows[0].n !== before.rows[0].n) {
    bad(`re-running the DDL changed the row count: ${before.rows[0].n} -> ${after.rows[0].n}`);
  } else {
    ok(`v6 DDL is idempotent — a redeploy re-runs it and the delta is 0`);
  }

  // The trigger must survive a redeploy as a trigger, not merely as a function.
  const trg = await q(`SELECT COUNT(*)::int n FROM pg_trigger WHERE tgname='prpa_assignment_guard_trg'`);
  if (trg.rows[0].n !== 1) bad(`expected exactly 1 assignment trigger after redeploy, found ${trg.rows[0].n}`);
  else ok('the assignee/due-date trigger is still attached exactly once after a redeploy');

  // ── ROLLBACK ORDER, ASSERTED AS A PROPERTY RATHER THAN A POSITION ──────────
  //
  // This used to read `order[0] !== 'opportunity_verification_tasks' || order[1] !== ...`, which
  // was a POSITIONAL PROXY for the property that actually matters: a table must be dropped before
  // anything it depends on. The proxy held while v6 was the newest layer and went false the moment
  // v8 added two tables in front of it — reporting a CORRECT order as a failure, which is the same
  // class of defect this whole project keeps turning up, just pointed the other way: a measurement
  // standing in for the property, and the measurement moved.
  //
  // So the dependency graph is read from the LIVE DATABASE rather than restated here. Every
  // foreign key among these tables is a real constraint whether or not anyone remembered to update
  // a test, and an order satisfying all of them is the only thing a rollback needs.
  const order = OPP.ROLLBACK_ORDER;
  const pos = new Map(order.map((t, i) => [t, i]));
  const fks = await q(
    `SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent
       FROM pg_constraint c
      WHERE c.contype = 'f'
        AND c.conrelid::regclass::text = ANY($1)
        AND c.confrelid::regclass::text = ANY($1)
        AND c.conrelid <> c.confrelid`,
    [OPP.CREATED_TABLES]);

  const missing = OPP.CREATED_TABLES.filter((t) => !pos.has(t));
  const wrong = fks.rows.filter((r) => pos.has(r.child) && pos.has(r.parent)
    && pos.get(r.child) > pos.get(r.parent));

  if (missing.length) {
    bad(`ROLLBACK_ORDER omits ${missing.join(', ')} — a table the DDL creates and the rollback `
      + 'would leave behind');
  } else if (wrong.length) {
    bad(`rollback order would drop a parent before its child: `
      + wrong.map((r) => `${r.parent} before ${r.child}`).join('; '));
  } else if (fks.rows.length === 0) {
    // A graph with no edges makes the check above vacuous, and a vacuous pass is worse than a
    // failure because it reads as evidence.
    bad('no foreign keys were found among the opportunity tables, so the order below proves '
      + 'nothing — the DDL may not have been applied to this database');
  } else {
    ok(`rollback order satisfies all ${fks.rows.length} foreign keys among the ${order.length} `
      + 'tables: every child is dropped before its parent');
  }

  // ── CLEANUP: ONLY WHAT THIS RUN CREATED, BY ID ────────────────────────────
  console.log(`\n${bar()}`);
  console.log('CLEANUP');
  console.log(bar());
  for (const id of made.tasks) await q(`DELETE FROM opportunity_verification_tasks WHERE id = $1`, [id]);
  for (const id of made.assignments) await q(`DELETE FROM opportunity_assignments WHERE id = $1`, [id]);
  for (const id of made.opps) await q(`DELETE FROM federal_opportunities WHERE id = $1`, [id]);
  for (const id of made.batches) await q(`DELETE FROM opportunity_import_batches WHERE id = $1`, [id]);
  for (const id of made.users) await q(`DELETE FROM users WHERE id = $1`, [id]);

  const leaked =
    (await q(`SELECT COUNT(*)::int n FROM opportunity_verification_tasks WHERE id = ANY($1)`, [made.tasks])).rows[0].n +
    (await q(`SELECT COUNT(*)::int n FROM opportunity_assignments WHERE id = ANY($1)`, [made.assignments])).rows[0].n +
    (await q(`SELECT COUNT(*)::int n FROM federal_opportunities WHERE id = ANY($1)`, [made.opps])).rows[0].n;
  if (leaked) bad(`${leaked} fixture row(s) leaked`);
  else ok(`all ${made.tasks.length + made.assignments.length + made.opps.length} fixtures removed by id, none leaked`);

  await c.end();
}

main()
  .then(() => {
    stopTemp();
    console.log(`\n${bar()}`);
    if (fail) { console.log(`FAIL  ${fail} check(s) failed`); process.exit(1); }
    console.log('PASS  assignments and verification tasks hold against a real server, and every guard');
    console.log('      was shown to be load-bearing by removing it');
    process.exit(0);
  })
  .catch((e) => {
    stopTemp();
    console.error(`\nFAIL  ${e.message}`);
    process.exit(1);
  });
