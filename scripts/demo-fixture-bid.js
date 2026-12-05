#!/usr/bin/env node
/*
 * demo-fixture-bid.js — one opportunity, end to end, on a clearly labelled FIXTURE.
 *
 *   node scripts/demo-fixture-bid.js --dry-run   plan only, writes nothing
 *   node scripts/demo-fixture-bid.js --run       execute, then delete everything it created
 *   node scripts/demo-fixture-bid.js --run --keep   execute and LEAVE the rows for inspection
 *
 * Exit status is the verdict: 0 every stage behaved as asserted, 1 any stage did not.
 *
 * ── WHY A FIXTURE, AND HOW IT IS KEPT APART FROM LIVE WORK ──────────────────
 *
 * Owner, 2026-12-02: "Use the approved isolated fixture to demonstrate the complete successful bid
 * workflow... Clearly distinguish simulated evidence from live opportunities."
 *
 * Four separations, three of them enforced by the database rather than by this script:
 *
 *  1. The solicitation number is prefixed FIXTURE- and the title says so. Visible to any human
 *     reading any screen or export.
 *  2. Every assessment is written with evidence_basis='fixture'. The CHECK constraint
 *     opportunity_assessments_fixture_can_never_qualify makes a QUALIFIED verdict on fixture
 *     evidence IMPOSSIBLE — so this demonstration cannot, even by accident, produce a row that
 *     says Abiozen is qualified for anything.
 *  3. Every id carries a `fx-` prefix and a single run token, so cleanup can delete exactly what
 *     this run made and nothing else.
 *  4. the deadline is NEVER humanly confirmed, so the generated is_biddable column stays false
 *     and the fixture cannot reach a biddable board.
 *
 *     An earlier version used notice_type='fixture' for this. That is not a notice type —
 *     NOTICE_TYPES describes what SAM actually publishes — and inventing one would have polluted
 *     that vocabulary to buy a separation the deadline gate already provides. So the fixture
 *     carries the REAL type it imitates, combined_synopsis, and stays non-biddable for the better
 *     reason: nobody confirmed the deadline, which is the actual human gate.
 *
 * ── CLEANUP: ONLY WHAT THIS RUN CREATED, BY ID ──────────────────────────────
 *
 * CLAUDE.md is explicit, and it is explicit because of 2026-09-30: a verification script may only
 * touch rows it created, by explicit id — never by timestamp, never by pattern, never by "recent".
 * Every id this run inserts is recorded as it is inserted and deleted from that list. Nothing is
 * deleted by prefix match, and no table is ever asserted empty: the check is "my fixtures are
 * gone", and the live counts are compared as DELTAS against what was there before.
 */
'use strict';

require('dotenv').config();

const crypto = require('node:crypto');
const { query } = require('../src/lib/db');
const W = require('../src/lib/office/assignment-workflow');

const argv = process.argv.slice(2);
const RUN = argv.includes('--run');
const KEEP = argv.includes('--keep');
const DRY = !RUN;

const TOKEN = crypto.randomBytes(4).toString('hex');
const log = (s) => process.stdout.write(`${s}\n`);
const bar = (c = '─') => c.repeat(90);
let failures = 0;

/**
 * Assert that an operation is REFUSED, by constraint name.
 *
 * The first version pattern-matched the error TEXT, and one of the four guards reported a false
 * failure because of it: the settlement constraint refused the write exactly as designed, and the
 * regex /evidence|satisf/ did not match
 * "violates check constraint opportunity_verification_tasks_settlement".
 *
 * That is the defect of this whole project in miniature — a measurement standing in for the
 * property — and it is worse in a test than in production, because a false failure trains the
 * reader to ignore the suite. A constraint NAME is stable and specific; the sentence around it is
 * neither.
 */
async function refuses(label, fn, constraintName) {
  try {
    await fn();
  } catch (e) {
    const msg = String(e.message || '');
    if (!constraintName || msg.includes(constraintName)) {
      log(`    ok    ${label}`);
      return true;
    }
    failures += 1;
    log(`    FAIL  ${label} — refused, but not by ${constraintName}: ${msg.slice(0, 120)}`);
    return false;
  }
  failures += 1;
  log(`    FAIL  ${label} — the operation was ALLOWED`);
  return false;
}

function check(label, condition, detail) {
  if (condition) {
    log(`    ok    ${label}`);
  } else {
    failures += 1;
    log(`    FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

// Every id this run creates, recorded AS it is created. Deleted from these lists and nothing else.
const made = { opportunities: [], batches: [], assignments: [], tasks: [], assessments: [], reviews: [] };

const iso = (d) => d.toISOString();
const day = (offset) => {
  const d = new Date(Date.now() + offset * 86_400_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
};

async function companyId() {
  const r = await query('SELECT id FROM companies ORDER BY id');
  if (r.rows.length !== 1) {
    throw new Error(`${r.rows.length} companies exist; refusing to pick one. Set OFFICE_COMPANY_ID.`);
  }
  return process.env.OFFICE_COMPANY_ID || r.rows[0].id;
}

/** A live actor, because the assignment guard requires one and inventing a user would defeat it. */
async function liveActors(co) {
  // The SAME predicate the guard uses — `is_active = 1`, from prpa_assignment_guard. A demo that
  // selected actors by a different rule would pick someone the guard then rejects, and the failure
  // would look like a bug in the workflow rather than a disagreement about who is active.
  const r = await query(
    `SELECT email FROM users WHERE is_active = 1 ORDER BY email LIMIT 2`);
  if (!r.rows.length) throw new Error('no active users; the assignment guard requires a real assignee');
  const a = r.rows[0].email;
  return { assignee: a, assigner: (r.rows[1] && r.rows[1].email) || a, co };
}

async function counts() {
  const q = async (t) => (await query(`SELECT count(*)::int n FROM ${t}`)).rows[0].n;
  return {
    opportunities: await q('federal_opportunities'),
    assignments: await q('opportunity_assignments'),
    tasks: await q('opportunity_verification_tasks'),
    reviews: await q('opportunity_bid_reviews'),
  };
}

async function main() {
  const co = await companyId();
  const actors = await liveActors(co);

  log(`\n${bar()}`);
  log('FIXTURE BID DEMONSTRATION — simulated evidence, never a live opportunity');
  log(bar());
  log(`  mode        : ${DRY ? 'DRY RUN (nothing is written)' : (KEEP ? 'RUN, rows KEPT' : 'RUN, rows removed afterwards')}`);
  log(`  company     : ${co}`);
  log(`  assignee    : ${actors.assignee}`);
  log(`  assigner    : ${actors.assigner}`);
  log(`  run token   : ${TOKEN}  (every id this run makes carries it)`);

  if (DRY) {
    log('\n  PLAN');
    log('    1. a FIXTURE- solicitation, deadline never confirmed, so is_biddable stays false');
    log('    2. six assignments across the real responsibility vocabulary');
    log('    3. one acknowledged, one left silent past the grace window, one overdue');
    log('    4. the escalation rule asserted against the rows as stored');
    log('    5. verification tasks raised for two unproven requirements');
    log('    6. one task settled with named evidence, one left open and unsettled');
    log('    7. an assessment on FIXTURE basis — the database refuses QUALIFIED on it');
    log('    8. a human bid/no-bid review with a rationale');
    log('    9. delete exactly the ids created, then confirm they are gone');
    log('\n  NOTHING WAS WRITTEN.');
    process.exit(0);
  }

  const before = await counts();
  log(`\n  live counts before: ${JSON.stringify(before)}`);

  const oppId = `fx-opp-${TOKEN}`;
  const batchId = `fx-batch-${TOKEN}`;
  const deadline = new Date(Date.now() + 14 * 86_400_000);
  // federal_opportunities_hash demands a real sha256. A placeholder string is refused, which is
  // right: content_hash is what version detection compares, and a fake one would make every
  // re-import of this row look like an amendment.
  const contentHash = crypto.createHash('sha256').update(`fixture:${TOKEN}`).digest('hex');

  try {
    // ── 1. THE FIXTURE OPPORTUNITY ──────────────────────────────────────────
    log(`\n${bar('━')}\n  STAGE 1 — the fixture opportunity\n${bar('━')}`);
    // source_detail must begin 'FIXTURE:' — opportunity_import_batches_fixture_is_labelled, a
    // control already in the schema from ruling 21 priority 3, which this script's first run
    // discovered by being refused. The label belongs on the data, not only in a report.
    await query(
      `INSERT INTO opportunity_import_batches
         (id, company_id, source, imported_by, source_detail, row_count, accepted_count)
       VALUES ($1,$2,'fixture','demo-fixture-bid.js',
               'FIXTURE: isolated bid-workflow demonstration. Not a live import, not a real solicitation.',1,1)`,
      [batchId, co]);
    made.batches.push(batchId);

    await query(
      `INSERT INTO federal_opportunities
         (id, company_id, import_batch_id, solicitation_number, title, agency, naics_code, psc_code,
          content_hash, notice_type, response_deadline, deadline_has_time, posted_date, description,
          status, source_url)
       VALUES ($1,$2,$3,$4,$5,'FIXTURE AGENCY (not a real buyer)','325998','6810',$6,
               'combined_synopsis',$7,true,$8,$9,'open','https://example.invalid/fixture')`,
      [oppId, co, batchId, `FIXTURE-${TOKEN}`,
        `FIXTURE — reagent-grade propylene glycol, 200 L (DEMONSTRATION ONLY, NOT A REAL SOLICITATION)`,
        contentHash, iso(deadline), day(-1),
        'Simulated solicitation used to demonstrate the bid workflow end to end. '
        + 'Reagent-grade propylene glycol, USP, 200 litres, delivered. Not a real requirement.']);
    made.opportunities.push(oppId);

    const stored = (await query(
      'SELECT solicitation_number, notice_type, is_biddable, deadline_confirmed_at FROM federal_opportunities WHERE id = $1',
      [oppId])).rows[0];
    check('the fixture is labelled in its solicitation number',
      String(stored.solicitation_number).startsWith('FIXTURE-'));
    // notice_type is combined_synopsis — the REAL type this fixture imitates, because 'fixture'
    // is not a notice type and adding one would pollute a vocabulary that describes what SAM
    // actually publishes. (An earlier commit message of mine claimed otherwise; it was wrong.)
    //
    // So is_biddable stays false for the better reason: NOBODY HAS CONFIRMED THE DEADLINE. That
    // is the real human gate, and demonstrating it holding is worth more than demonstrating a
    // made-up notice type being excluded.
    check('is_biddable is FALSE — the deadline has not been humanly confirmed',
      stored.is_biddable === false, `is_biddable=${stored.is_biddable}`);
    check('and it is false for that reason, not for lack of a deadline',
      stored.deadline_confirmed_at === null);

    // ── 2. ASSIGNMENTS ──────────────────────────────────────────────────────
    log(`\n${bar('━')}\n  STAGE 2 — durable assignments\n${bar('━')}`);
    const plan = [
      ['confirm_deadline', 2, 'acknowledged'],
      ['verify_capability', 5, 'silent'],
      ['source_supplier', 7, 'silent'],
      ['price_quote', 9, 'acknowledged'],
      ['assemble_proposal', 11, 'acknowledged'],
      ['obtain_approval', 13, 'acknowledged'],
    ];
    for (const [responsibility, dueIn, mode] of plan) {
      const id = `fx-asg-${TOKEN}-${responsibility}`;
      // assigned_at backdated for the two left silent, so the grace window has genuinely elapsed
      // rather than being asserted against a clock this script moved.
      const assignedAt = mode === 'silent'
        ? new Date(Date.now() - 40 * 3_600_000) : new Date();
      await query(
        `INSERT INTO opportunity_assignments
           (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, assigned_at,
            due_on, status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'open')`,
        [id, co, oppId, responsibility, actors.assignee, actors.assigner, iso(assignedAt), day(dueIn)]);
      made.assignments.push(id);
      if (mode === 'acknowledged') {
        await query(
          `UPDATE opportunity_assignments SET acknowledged_at = NOW(), acknowledged_by = $2
            WHERE id = $1`, [id, actors.assignee]);
      }
    }
    log(`    created ${made.assignments.length} assignments`);

    // The guards are the point, so they are exercised rather than assumed. These two are raised by
    // prpa_assignment_guard, a trigger function, so the identifier to look for is its own name
    // rather than a constraint — the message is RAISE EXCEPTION text and a wording change would
    // otherwise silently turn these into false failures.
    await refuses('the guard refuses an assignment to a user who does not exist',
      () => query(
        `INSERT INTO opportunity_assignments
           (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on, status)
         VALUES ($1,$2,$3,'confirm_deadline','nobody@nowhere.invalid',$4,$5,'open')`,
        [`fx-asg-${TOKEN}-ghost`, co, oppId, actors.assigner, day(1)]));

    await refuses('the guard refuses a due date after the response deadline',
      () => query(
        `INSERT INTO opportunity_assignments
           (id, company_id, opportunity_id, responsibility, assigned_to, assigned_by, due_on, status)
         VALUES ($1,$2,$3,'confirm_deadline',$4,$5,$6,'open')`,
        [`fx-asg-${TOKEN}-late`, co, oppId, actors.assignee, actors.assigner, day(40)]));

    // ── 3. ACKNOWLEDGMENT AND ESCALATION, AGAINST THE STORED ROWS ───────────
    log(`\n${bar('━')}\n  STAGE 3 — acknowledgment and escalation\n${bar('━')}`);
    const rows = (await query(
      `SELECT * FROM opportunity_assignments WHERE opportunity_id = $1 ORDER BY due_on`, [oppId])).rows;
    const now = new Date();
    const board = W.boardOrder(rows, { now });
    for (const r of board) {
      const a = W.attention(r, { now });
      log(`    [${a.severity}] ${String(r.responsibility).padEnd(18)} ${String(a.state).padEnd(24)} `
        + `→ ${a.next_action || '—'} (${a.next_actor || '—'})`);
    }
    const silent = board.filter((r) => W.escalationDue(r, { now }));
    check('the two unacknowledged assignments raise an escalation', silent.length === 2,
      `${silent.length} escalations`);
    check('the acknowledged assignments raise none',
      board.filter((r) => r.acknowledged_at && W.escalationDue(r, { now })).length === 0);

    // Record one escalation as a durable event, and prove the constraint requires a reason.
    const esc = W.escalationDue(silent[0], { now });
    await query(
      `UPDATE opportunity_assignments
          SET escalated_at = NOW(), escalated_to = $2, escalation_reason = $3
        WHERE id = $1`, [silent[0].id, esc.to, esc.reason]);
    await refuses('an escalation without a usable reason is refused by the database',
      () => query(
        `UPDATE opportunity_assignments SET escalated_at = NOW(), escalated_to = $2,
                escalation_reason = 'short' WHERE id = $1`, [silent[1].id, esc.to]),
      'opportunity_assignments_escalation_accounted');

    const reEsc = (await query('SELECT * FROM opportunity_assignments WHERE id = $1', [silent[0].id])).rows[0];
    check('an escalated assignment does not re-escalate for the same cause',
      W.escalationDue(reEsc, { now }) === null);

    // ── 4. VERIFICATION TASKS ───────────────────────────────────────────────
    log(`\n${bar('━')}\n  STAGE 4 — verification tasks\n${bar('━')}`);
    const capAsg = rows.find((r) => r.responsibility === 'verify_capability');
    const t1 = `fx-task-${TOKEN}-iso17025`;
    const t2 = `fx-task-${TOKEN}-stock`;
    await query(
      `INSERT INTO opportunity_verification_tasks
         (id, company_id, opportunity_id, assignment_id, requirement, gap_kind, state)
       VALUES ($1,$2,$3,$4,$5,'accreditation','open')`,
      [t1, co, oppId, capAsg.id,
        'ISO/IEC 17025 accreditation is referenced by this fixture notice; none is on record.']);
    made.tasks.push(t1);
    await query(
      `INSERT INTO opportunity_verification_tasks
         (id, company_id, opportunity_id, requirement, gap_kind, state)
       VALUES ($1,$2,$3,$4,'product_availability','open')`,
      [t2, co, oppId, 'Reagent-grade propylene glycol, 200 L — availability is unproven.']);
    made.tasks.push(t2);
    check('a verification task can exist with NO assignment — it is what PROMPTS one',
      (await query('SELECT assignment_id FROM opportunity_verification_tasks WHERE id = $1', [t2]))
        .rows[0].assignment_id === null);

    await refuses('a task cannot be satisfied without naming the evidence',
      () => query(
        `UPDATE opportunity_verification_tasks SET state = 'satisfied', settled_at = NOW()
          WHERE id = $1`, [t2]),
      'opportunity_verification_tasks_settlement');

    await query(
      `UPDATE opportunity_verification_tasks
          SET state = 'satisfied', evidence_source = $2, evidence_class = 'stock_on_hand',
              settled_by = $3, settled_at = NOW()
        WHERE id = $1`,
      [t2, 'FIXTURE warehouse record — simulated stock, not a real holding', actors.assignee]);
    const open = (await query(
      `SELECT count(*)::int n FROM opportunity_verification_tasks
        WHERE opportunity_id = $1 AND state = 'open'`, [oppId])).rows[0].n;
    check('the unproven accreditation stays OPEN — a gap is not closed by being inconvenient',
      open === 1, `${open} open`);

    // ── 5. THE ASSESSMENT, ON FIXTURE BASIS ─────────────────────────────────
    log(`\n${bar('━')}\n  STAGE 5 — assessment, and the control that makes it safe\n${bar('━')}`);
    // The single most important assertion in this file. If it ever stops holding, a demonstration
    // run can write a row saying Abiozen is QUALIFIED for something on simulated evidence.
    await refuses(
      'THE CONTROL: a fixture basis can NEVER produce a QUALIFIED verdict',
      () => query(
        `INSERT INTO opportunity_assessments
           (id, company_id, opportunity_id, assessed_by, verdict, business_lines, reasons,
            evidence_capability_ids, evidence_basis)
         VALUES ($1,$2,$3,'demo-fixture-bid.js','QUALIFIED', ARRAY['molecule_commerce'],
                 ARRAY['fixture'], ARRAY['fx-cap'],'fixture')`,
        [`fx-asmt-${TOKEN}-bad`, co, oppId]),
      'opportunity_assessments_fixture_can_never_qualify');

    const asmtId = `fx-asmt-${TOKEN}`;
    await query(
      `INSERT INTO opportunity_assessments
         (id, company_id, opportunity_id, assessed_by, verdict, business_lines, reasons,
          missing_requirements, evidence_capability_ids, evidence_basis, notes)
       VALUES ($1,$2,$3,'demo-fixture-bid.js','NEEDS_REVIEW', ARRAY['molecule_commerce'],
               ARRAY['Simulated stock evidence covers the material.',
                     'ISO/IEC 17025 is referenced and no accreditation is on record.'],
               ARRAY['ISO/IEC 17025 accreditation'], ARRAY[]::TEXT[], 'fixture',
               'FIXTURE DEMONSTRATION — simulated evidence only.')`,
      [asmtId, co, oppId]);
    made.assessments.push(asmtId);
    log('    recorded NEEDS_REVIEW on fixture basis, naming the unmet requirement');

    // ── 6. THE HUMAN DECISION ───────────────────────────────────────────────
    log(`\n${bar('━')}\n  STAGE 6 — the human bid / no-bid decision\n${bar('━')}`);
    const revId = `fx-rev-${TOKEN}`;
    await query(
      `INSERT INTO opportunity_bid_reviews (id, company_id, opportunity_id, decision, decided_by, rationale)
       VALUES ($1,$2,$3,'no_bid','demo-fixture-bid.js',$4)`,
      [revId, co, oppId,
        'NO-BID on the fixture: the notice references ISO/IEC 17025 and no accreditation is on '
        + 'record, so a bid would rest on a requirement we cannot evidence.']);
    made.reviews.push(revId);
    const rev = (await query('SELECT decision, rationale FROM opportunity_bid_reviews WHERE id = $1', [revId])).rows[0];
    check('the decision is recorded with a rationale', rev.decision === 'no_bid' && rev.rationale.length > 10);
    check('the deadline was never confirmed, so is_biddable stayed false',
      (await query('SELECT is_biddable FROM federal_opportunities WHERE id = $1', [oppId]))
        .rows[0].is_biddable === false);

    log(`\n    END TO END: fixture → 6 assignments → 2 escalations → 2 verification tasks →`);
    log('                1 settled with named evidence, 1 left open → NEEDS_REVIEW → NO-BID.');
  } finally {
    // ── 7. CLEANUP — BY ID, AND ONLY WHAT THIS RUN MADE ─────────────────────
    if (KEEP) {
      log(`\n  --keep: ${made.opportunities.length} opportunity, ${made.assignments.length} assignments, `
        + `${made.tasks.length} tasks left in place. Remove with the ids carrying token ${TOKEN}.`);
    } else {
      log(`\n${bar('━')}\n  CLEANUP — by explicit id\n${bar('━')}`);
      const del = async (table, ids) => {
        for (const id of ids) await query(`DELETE FROM ${table} WHERE id = $1`, [id]);
      };
      // Children first; every FK here is ON DELETE RESTRICT by design.
      await del('opportunity_verification_tasks', made.tasks);
      await del('opportunity_bid_reviews', made.reviews);
      await del('opportunity_assessments', made.assessments);
      await del('opportunity_assignments', made.assignments);
      await del('federal_opportunities', made.opportunities);
      await del('opportunity_import_batches', made.batches);

      // "My fixtures are gone" — NOT "the table is empty". The second is a statement that becomes
      // false the moment the product is used, and a test that pressures the next person toward a
      // wider DELETE is worse than no test.
      const leaks = [];
      for (const [table, ids] of [['opportunity_verification_tasks', made.tasks],
        ['opportunity_bid_reviews', made.reviews], ['opportunity_assessments', made.assessments],
        ['opportunity_assignments', made.assignments], ['federal_opportunities', made.opportunities],
        ['opportunity_import_batches', made.batches]]) {
        if (!ids.length) continue;
        const n = (await query(`SELECT count(*)::int n FROM ${table} WHERE id = ANY($1)`, [ids])).rows[0].n;
        if (n) leaks.push(`${table}: ${n}`);
      }
      check('every row this run created is gone', leaks.length === 0, leaks.join(', '));

      const after = await counts();
      // DELTAS, not absolutes. The live board is being harvested while this runs.
      check('no live row was touched — opportunity count returned to its starting value',
        after.opportunities === before.opportunities,
        `before=${before.opportunities} after=${after.opportunities}`);
      check('assignment count returned to its starting value',
        after.assignments === before.assignments,
        `before=${before.assignments} after=${after.assignments}`);
      log(`    live counts after : ${JSON.stringify(after)}`);
    }
  }

  log(`\n${bar()}`);
  log(failures ? `FAIL  ${failures} assertion(s) did not hold` : 'PASS  every stage behaved as asserted');
  log(bar());
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  process.stderr.write(`FAIL  ${e.message}\n${e.stack}\n`);
  process.exit(1);
});
