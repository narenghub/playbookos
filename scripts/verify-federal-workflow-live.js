// ── THE FEDERAL WORKFLOW, THROUGH THE DEPLOYED HTTP ROUTES, SELF-CLEANING ───
//
// Owner directive 2026-12-02 item 9:
//
//   "Demonstrate the complete integrated workflow through the staging interface using a live
//    opportunity and the clearly labeled successful bid fixture. Prove that fixture records cannot
//    enter live business workflows."
//
// Run:  railway ssh --service playbookos 'node /app/scripts/verify-federal-workflow-live.js'
//
// `--service playbookos` IS NOT OPTIONAL. The CLI's linked service here is Postgres, so a bare
// `railway ssh` opens a shell in the database container — no node, no /app — and the error reads as
// a broken deploy.
//
// ── WHY THIS RATHER THAN A BROWSER CLICK-THROUGH ────────────────────────────
//
// It exercises the SAME routes the dashboard calls, from inside the deployed container, against the
// real database. What it cannot see is whether a button is wired to the right one — so it is the
// half of item 9 that can be done without handling the owner's password, and the page render is
// verified separately by scripts/check-spa-parse.js --url against the deployed HTML.
//
// The token is minted server-side from the process's own secret, for a user row that already
// exists. No password is handled and no credential leaves the container.
//
// ── THE RULES THIS SCRIPT RUNS UNDER (CLAUDE.md) ────────────────────────────
//
//   · It may only touch rows IT created, by explicit id. Recorded as inserted, deleted as exactly
//     those. This covers WRITES as much as deletes: every workflow write below lands on a fixture
//     this script made, never on a real opportunity.
//   · It never asserts a table is empty. Counts are compared as DELTAS against a baseline taken
//     first, because an absolute becomes false the moment the product is used — and the obvious fix
//     for a failing absolute is a wider DELETE.
//   · "It will be refused anyway" is a prediction, not a safeguard. The refusals below are asserted
//     against a fixture precisely so the one run where a guard does not fire cannot mutate anything
//     real.
//   · The verdict is the EXIT CODE. The report is diagnostics.

'use strict';

const jwt = require('jsonwebtoken');
const { query } = require('../src/lib/db');

const PORT = process.env.PORT || 3000;
const SUFFIX = `${Date.now().toString(36)}`;

let fail = 0;
// Recorded as created, removed as exactly these. Children before parents.
const made = {
  submissions: [], proposals: [], tasks: [], assignments: [], assessments: [],
  opportunities: [], batches: [],
};

const ok = (l) => console.log(`  ok    ${l}`);
const bad = (l, d) => { fail += 1; console.log(`  FAIL  ${l}${d ? `\n          ${d}` : ''}`); };
const check = (l, actual, expected) => {
  if (JSON.stringify(actual) === JSON.stringify(expected)) ok(l);
  else bad(l, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
};
const bar = () => '─'.repeat(78);
const h = (t) => { console.log(`\n${bar()}\n${t}\n${bar()}`); };

(async () => {
  let token = null;
  try {
    const admin = (await query(
      `SELECT id, email, role FROM users
        WHERE role IN ('super_admin','admin') AND is_active = 1
        ORDER BY role, id LIMIT 1`)).rows[0];
    if (!admin) throw new Error('no active admin or super_admin user exists to act as');
    token = jwt.sign({ id: admin.id, email: admin.email, role: admin.role },
      process.env.JWT_SECRET, { expiresIn: '10m' });
    console.log(`acting as ${admin.email} (${admin.role}) on 127.0.0.1:${PORT}`);

    const hit = async (method, path, body) => {
      const r = await fetch(`http://127.0.0.1:${PORT}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let json = {};
      try { json = JSON.parse(text); } catch { /* keep the raw for the report */ }
      return { status: r.status, body: json, raw: text.slice(0, 200) };
    };

    // ── 0a. IS THE SCHEMA THIS SCRIPT NEEDS ACTUALLY HERE? ──────────────────
    //
    // The v8 tables are not in schema-ready's REQUIRED_TABLES — deliberately, because a /health
    // 503 on an unmigrated database would fail Railway's healthcheck and roll back the very deploy
    // carrying the migration. The cost is that this script can meet a missing table, and the
    // difference between "the workflow is broken" and "the migration has not been applied" is the
    // whole diagnosis. Checked FIRST, so the answer is a sentence rather than a Postgres error from
    // forty lines in.
    h('0a. SCHEMA PRECONDITION');
    const need = ['federal_opportunities', 'opportunity_assessments', 'opportunity_assignments',
      'opportunity_verification_tasks', 'opportunity_proposals', 'opportunity_submissions'];
    const present = (await query(
      `SELECT t AS name, to_regclass('public.' || t) IS NOT NULL AS ok
         FROM unnest($1::text[]) AS t`, [need])).rows;
    const absent = present.filter((r) => !r.ok).map((r) => r.name);
    if (absent.length === 0) {
      ok(`all ${need.length} tables this script needs are present`);
    } else {
      bad(`${absent.length} table(s) this script needs are ABSENT: ${absent.join(', ')}`,
        'The migration has not been applied to this database. Stages 6 and 8 cannot run.\n'
        + '          Apply it with:  node /app/scripts/migrate.js --no-seeds\n'
        + '          This is an unapplied migration, NOT a broken workflow.');
      console.log('\n  Stopping here rather than reporting nine unrelated failures.');
      throw new Error(`schema precondition failed: ${absent.join(', ')} absent`);
    }

    // ── 0. BASELINE, BEFORE ANYTHING IS CREATED ─────────────────────────────
    h('0. BASELINE — deltas, never absolutes');
    const baseline = (await query(
      `SELECT (SELECT COUNT(*)::int FROM federal_opportunities)    AS opps,
              (SELECT COUNT(*)::int FROM opportunity_proposals)    AS props,
              (SELECT COUNT(*)::int FROM opportunity_submissions)  AS subs,
              (SELECT COUNT(*)::int FROM opportunity_assignments)  AS asgs`)).rows[0];
    console.log(`     opportunities=${baseline.opps} proposals=${baseline.props} `
      + `submissions=${baseline.subs} assignments=${baseline.asgs}`);

    // ── 1. AUTHENTICATION IS NOT DECORATION ─────────────────────────────────
    h('1. THE ROUTES REFUSE AN ANONYMOUS CALLER');
    for (const p of ['/api/federal/pipeline', '/api/federal/assignments',
      '/api/federal/capabilities', '/api/federal/verification-tasks']) {
      const r = await fetch(`http://127.0.0.1:${PORT}${p}`);
      if (r.status === 401 || r.status === 403) ok(`${p} refuses anonymously (${r.status})`);
      else bad(`${p} must refuse an anonymous caller`, `got ${r.status}`);
    }
    // A 500 here would mean the route exists and threw, which is how an entire router stayed
    // broken for the life of a feature while looking mounted.
    const anonPost = await fetch(`http://127.0.0.1:${PORT}/api/federal/assignments`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    if (anonPost.status === 401 || anonPost.status === 403) {
      ok(`a write refuses anonymously too (${anonPost.status})`);
    } else bad('an anonymous write must refuse', `got ${anonPost.status}`);

    // ── 2. A LIVE OPPORTUNITY, READ ONLY ────────────────────────────────────
    h('2. A LIVE OPPORTUNITY — read, never written');
    const pipeline = await hit('GET', '/api/federal/pipeline');
    check('the pipeline board loads', pipeline.status, 200);
    const rows = (pipeline.body && pipeline.body.opportunities) || [];
    console.log(`     ${rows.length} opportunity row(s), stages: `
      + `${JSON.stringify(pipeline.body.counts || {})}`);
    if (rows.length) ok('the board is populated from real harvested notices');
    else bad('the board returned no opportunities', 'nothing to demonstrate against');

    const live = rows.find((r) => !r.is_fixture);
    if (live) {
      const one = await hit('GET',
        `/api/federal/opportunities/${encodeURIComponent(live.id)}/pipeline`);
      check(`a live notice's pipeline loads (${live.solicitation_number || live.id})`, one.status, 200);
      const st = (one.body && one.body.stage) || {};
      console.log(`     stage=${st.stage} · next=${st.next_action} · `
        + `open gaps=${one.body.open_verification_tasks}`);
      if (st.stage) ok('its stage is DERIVED on the server, with a reason attached');
      else bad('a live notice has no derived stage');
      // The gate is reported without being acted on. Reading a gate must never move anything.
      const g = (one.body && one.body.gates && one.body.gates.assemble) || {};
      console.log(`     assemble gate: ok=${g.ok}${g.because ? ` — ${g.because}` : ''}`);
      ok('the assemble gate is reported for the live notice; NOTHING was written to it');
    } else {
      bad('no live (non-fixture) opportunity on the board', 'cannot demonstrate the read path');
    }

    // ── 3. THE FIXTURE, CLEARLY LABELLED ────────────────────────────────────
    h('3. A CLEARLY LABELLED FIXTURE — every write below lands here');
    const companyId = (await query(
      `SELECT id FROM companies WHERE status = 'active' ORDER BY created_at, id LIMIT 1`)).rows[0].id;

    // ── THE SQL BELOW IS THE SHAPE demo-fixture-bid.js PROVED, NOT A RE-DERIVATION ──
    //
    // My first version of this script invented four of these: `batch_id` (it is
    // `import_batch_id`), `hash` (it is `content_hash`), `source='manual_csv'` (the CHECK allows
    // csv | url | fixture) and `verdict='qualified_with_gaps'` (the CHECK allows QUALIFIED |
    // NOT_QUALIFIED | NEEDS_REVIEW). Every one would have failed against the real database, on
    // staging, one constraint violation at a time.
    const batchId = `fx-live-batch-${SUFFIX}`;
    await query(
      `INSERT INTO opportunity_import_batches
         (id, company_id, source, imported_by, source_detail, row_count, accepted_count)
       VALUES ($1,$2,'fixture','verify-federal-workflow-live.js',$3,1,1)`,
      [batchId, companyId,
        `FIXTURE: item 9 workflow demonstration ${SUFFIX}. Not a live import, not a real solicitation.`]);
    made.batches.push(batchId);

    const oppId = `fx-live-opp-${SUFFIX}`;
    const contentHash = require('crypto').createHash('sha256')
      .update(`item9-demonstration-${SUFFIX}`).digest('hex');
    await query(
      `INSERT INTO federal_opportunities
         (id, company_id, import_batch_id, solicitation_number, title, agency, naics_code, psc_code,
          content_hash, notice_type, response_deadline, deadline_has_time, deadline_confirmed_at,
          deadline_confirmed_by, posted_date, description, status, source_url)
       -- psc_code must match ^[0-9A-Z]{4}$. My first version passed 'A' and the database
       -- refused the whole fixture: the constraint was right and the fixture was wrong, which
       -- is the third time a hand-written fixture in this repo has been corrected by a CHECK
       -- rather than by a reader. 6505 is Drugs and Biologicals, a real code of the right shape.
       -- deadline_confirmed_at IS DELIBERATELY NULL, and this is the load-bearing line.
       -- is_biddable is a GENERATED column requiring a confirmed deadline, so leaving it unset
       -- means THE DATABASE keeps this fixture off the biddable board — the same mechanism that
       -- keeps presolicitations off it. That matters because the fixture CANNOT BE DELETED
       -- afterwards: once any audit event names it, the append-only trigger forbids removing the
       -- audit rows and their FK is ON DELETE RESTRICT, so the opportunity is permanently
       -- resident. A resident fixture must therefore be unbiddable by construction, not by label.
       -- canAssemble needs an unexpired deadline, not a confirmed one, so the workflow still runs.
       VALUES ($1,$2,$3,$4,$5,'FIXTURE AGENCY (not a real buyer)','541380','6505',$6,
               'combined_synopsis', NOW() + INTERVAL '30 days', true, NULL,
               NULL, CURRENT_DATE - 1, $7, 'open',
               'https://example.invalid/fixture')`,
      [oppId, companyId, batchId, `FIXTURE-${SUFFIX}`,
        'FIXTURE — item 9 workflow demonstration (NOT A REAL SOLICITATION)',
        contentHash,
        'Fixture notice created by verify-federal-workflow-live.js for the item 9 demonstration.']);
    made.opportunities.push(oppId);
    ok(`fixture opportunity ${oppId} created, labelled FIXTURE in its title AND its batch`);

    // The assessment carries the FIXTURE evidence basis. This is the field every gate below reads,
    // and the reason a fixture can run the workflow without being able to finish it.
    const assessId = `fx-live-asmt-${SUFFIX}`;
    await query(
      `INSERT INTO opportunity_assessments
         (id, company_id, opportunity_id, assessed_by, verdict, business_lines, reasons,
          missing_requirements, evidence_capability_ids, evidence_basis, notes)
       VALUES ($1,$2,$3,'verify-federal-workflow-live.js','NEEDS_REVIEW',
               ARRAY['molecule_commerce'],
               ARRAY['Fixture assessment for the item 9 demonstration.'],
               ARRAY[]::TEXT[], ARRAY[]::TEXT[], 'fixture',
               'FIXTURE DEMONSTRATION — simulated evidence only.')`,
      [assessId, companyId, oppId]);
    made.assessments.push(assessId);
    ok('assessed on the FIXTURE evidence basis — the field every gate below reads');

    const onBoard = await hit('GET', '/api/federal/pipeline');
    const mine = (onBoard.body.opportunities || []).find((r) => r.id === oppId);
    if (mine && mine.is_fixture === true) {
      ok('the board LABELS it as a fixture on its own row — not inferred by the reader');
    } else bad('the fixture is not labelled on the board', JSON.stringify(mine || null));

    // ── 4. ASSIGNMENT → ACKNOWLEDGE → RESOLVE ───────────────────────────────
    h('4. DURABLE ASSIGNMENT, ACKNOWLEDGMENT AND COMPLETION (item 4)');
    const me = (await query(
      `SELECT id FROM users WHERE role IN ('super_admin','admin') AND is_active = 1
        ORDER BY role, id LIMIT 1`)).rows[0].id;

    const asg = await hit('POST', '/api/federal/assignments', {
      opportunity_id: oppId, assigned_to: me,
      // One of the seven values opportunity_assignments_responsibility permits. My first version
      // sent a free-text sentence and the database refused it — the constraint was right.
      responsibility: 'confirm_deadline',
      due_on: new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10),
    });
    check('an assignment is created', asg.status, 201);
    if (asg.body && asg.body.assignment) {
      made.assignments.push(asg.body.assignment.id);
      ok(`assignment ${asg.body.assignment.id} — named person, dated`);
    } else bad('no assignment returned', asg.raw);

    const asgId = asg.body && asg.body.assignment && asg.body.assignment.id;
    if (asgId) {
      const noRes = await hit('POST', `/api/federal/assignments/${asgId}/resolve`,
        { status: 'done' });
      if (noRes.status === 409) {
        ok(`"done" with no account of what was found is REFUSED (${noRes.body.code})`);
      } else bad('a resolution must be required', `got ${noRes.status} ${noRes.raw}`);

      const ack = await hit('POST', `/api/federal/assignments/${asgId}/acknowledge`);
      check('the assignee acknowledges', ack.status, 200);
      const ack2 = await hit('POST', `/api/federal/assignments/${asgId}/acknowledge`);
      if (ack2.status === 409) ok('a second acknowledgment is refused — it happened once');
      else bad('acknowledgment must be idempotent-by-refusal', `got ${ack2.status}`);

      const res = await hit('POST', `/api/federal/assignments/${asgId}/resolve`, {
        status: 'done', resolution: 'Fixture requirement confirmed for the demonstration.',
      });
      check('resolved, with an account', res.status, 200);
    }

    // ── 5. A GAP BLOCKS ASSEMBLY ────────────────────────────────────────────
    h('5. AN OPEN VERIFICATION GAP BLOCKS ASSEMBLY (item 4)');
    // No `raised_by` column exists — my first version invented one. gap_kind must be one the
    // CHECK allows; 'accreditation' is what demo-fixture-bid.js uses for this same gap.
    const taskId = `fx-live-vtask-${SUFFIX}`;
    await query(
      `INSERT INTO opportunity_verification_tasks
         (id, company_id, opportunity_id, requirement, gap_kind, state)
       VALUES ($1,$2,$3,$4,'accreditation','open')`,
      [taskId, companyId, oppId,
        'ISO/IEC 17025 accreditation is referenced by this fixture notice; none is on record.']);
    made.tasks.push(taskId);
    ok('a gap was raised — missing evidence becomes a task, never an invented positive');

    const blocked = await hit('POST', `/api/federal/opportunities/${oppId}/proposals`, {
      content_summary: 'A proposal that should not be assemblable while a gap is open.',
    });
    if (blocked.status === 409 && blocked.body.code === 'OPEN_GAPS') {
      ok('assembly is REFUSED while a gap is open — "we raised a task" and "we proceeded '
        + 'anyway" are not the same state');
    } else bad('an open gap must block assembly', `got ${blocked.status} ${blocked.raw}`);

    const noEvidence = await hit('POST', `/api/federal/verification-tasks/${taskId}/settle`,
      { state: 'satisfied' });
    if (noEvidence.status === 400) {
      ok('a gap cannot be marked satisfied without naming its evidence');
    } else bad('satisfied requires evidence_source', `got ${noEvidence.status}`);

    const settled = await hit('POST', `/api/federal/verification-tasks/${taskId}/settle`, {
      state: 'not_satisfiable',
      evidence_source: 'Abiozen holds no ISO/IEC 17025 accreditation (fixture demonstration).',
    });
    check('the gap is settled as NOT SATISFIABLE — a finding, not a failure to report',
      settled.status, 200);

    // ── 6. ASSEMBLY, THEN THE WALL ──────────────────────────────────────────
    h('6. THE FIXTURE CAN BE ASSEMBLED AND CAN NEVER BE APPROVED (item 9)');
    const prop = await hit('POST', `/api/federal/opportunities/${oppId}/proposals`, {
      content_summary: 'Fixture proposal assembled for the item 9 demonstration. Not an offer.',
      unmet_requirements: [],
      ready_for_approval: true,
    });
    check('the proposal assembles once nothing is outstanding', prop.status, 201);
    const propId = prop.body && prop.body.proposal && prop.body.proposal.id;
    if (propId) {
      made.proposals.push(propId);
      check('and it carries the FIXTURE basis, taken from the assessment and NOT from the request',
        prop.body.proposal.evidence_basis, 'fixture');
    } else bad('no proposal returned', prop.raw);

    if (propId) {
      const appr = await hit('POST', `/api/federal/proposals/${propId}/approve`,
        { resolution: 'Attempting to approve a fixture, which must be impossible.' });
      if (appr.status === 409 && appr.body.code === 'FIXTURE') {
        ok('APPROVAL IS REFUSED BECAUSE THE BASIS IS A FIXTURE — a demonstration may run the '
          + 'whole workflow and may not produce an authorization');
      } else {
        bad('A FIXTURE WAS APPROVABLE — this is the item 9 guarantee',
          `got ${appr.status} ${appr.raw}`);
      }

      // THE DATABASE, NOT THE SCREEN. The route refused above. Now go around the route entirely and
      // confirm the engine refuses the same thing — because a rule that lives only in a handler is
      // a rule a second writer skips.
      let dbRefused = null;
      try {
        await query(
          `UPDATE opportunity_proposals SET state = 'approved', approved_by = 'direct-sql',
                  approved_at = NOW(), approval_id = 'appr-bypass'
            WHERE id = $1 AND company_id = $2`, [propId, companyId]);
      } catch (e) { dbRefused = e; }
      if (dbRefused && dbRefused.constraint === 'opportunity_proposals_fixture_can_never_be_approved') {
        ok(`direct SQL is refused by ${dbRefused.constraint} — the guarantee is in the engine`);
      } else if (dbRefused) {
        bad('refused, but by the wrong control', `${dbRefused.code}/${dbRefused.constraint}`);
      } else {
        bad('DIRECT SQL APPROVED A FIXTURE', 'the constraint is missing or not load-bearing');
      }

      // And a submission cannot be recorded either, since there is no approved proposal.
      const sub = await hit('POST', `/api/federal/opportunities/${oppId}/submissions`,
        { proposal_id: propId, method: 'sam_gov_portal' });
      if (sub.status === 409 && ['FIXTURE', 'NOT_APPROVED'].includes(sub.body.code)) {
        ok(`a submission cannot be recorded against it (${sub.body.code})`);
      } else bad('a fixture must not reach a submission record', `got ${sub.status} ${sub.raw}`);
    }

    // ── 7. NOTHING THAT SUBMITS ─────────────────────────────────────────────
    h('7. NOTHING IN THIS SYSTEM SUBMITS A BID');
    const BID = require('../src/lib/office/bid-workflow');
    const offenders = Object.keys(BID).filter((n) => /^(submit|send|transmit|post)[A-Z]?/.test(n));
    check('bid-workflow exports no name that reads as a transmission', offenders, []);
    const routeSrc = require('fs').readFileSync(
      require('path').join(__dirname, '..', 'src', 'api', 'federal-workflow.routes.js'), 'utf8');
    if (!/\bfetch\(|axios|http\.request|https\.request/.test(routeSrc)) {
      ok('the workflow routes file contains no outbound HTTP client at all');
    } else bad('the workflow routes can make an outbound request', 'that is a submission path');

    // ── 8. THE DELTAS ──────────────────────────────────────────────────────
    h('8. WHAT THIS RUN ADDED — deltas against the baseline');
    const during = (await query(
      `SELECT (SELECT COUNT(*)::int FROM federal_opportunities)    AS opps,
              (SELECT COUNT(*)::int FROM opportunity_proposals)    AS props,
              (SELECT COUNT(*)::int FROM opportunity_submissions)  AS subs,
              (SELECT COUNT(*)::int FROM opportunity_assignments)  AS asgs`)).rows[0];
    check('exactly one opportunity added', during.opps - baseline.opps, 1);
    check('exactly one proposal added', during.props - baseline.props, 1);
    check('NO submission was created anywhere', during.subs - baseline.subs, 0);
    check('exactly one assignment added', during.asgs - baseline.asgs, 1);
  } catch (e) {
    bad('harness aborted', e && e.message);
    if (e && e.stack) console.log(e.stack.split('\n').slice(1, 4).join('\n'));
  } finally {
    // ── CLEANUP: ONLY WHAT THIS RUN CREATED, BY ID ─────────────────────────
    h('CLEANUP — by explicit id, children first');
    try {
      for (const id of made.submissions) await query('DELETE FROM opportunity_submissions WHERE id = $1', [id]);
      for (const id of made.proposals) await query('DELETE FROM opportunity_proposals WHERE id = $1', [id]);
      for (const id of made.tasks) await query('DELETE FROM opportunity_verification_tasks WHERE id = $1', [id]);
      for (const id of made.assignments) await query('DELETE FROM opportunity_assignments WHERE id = $1', [id]);
      for (const id of made.assessments) await query('DELETE FROM opportunity_assessments WHERE id = $1', [id]);
      // ── THE AUDIT TRAIL AND THE OPPORTUNITY STAY, AND THAT IS CORRECT ──────
      //
      // The first version of this deleted the audit events so the opportunity could follow them.
      // The database refused: `opportunity_audit_events is append-only: an audit event may not be
      // altered or deleted`. The trigger was right and the cleanup was wrong.
      //
      // Which leaves a real consequence rather than a tidy one. Audit rows reference the
      // opportunity ON DELETE RESTRICT and cannot themselves be removed, so ONCE A DEMONSTRATION
      // HAS BEEN AUDITED ITS FIXTURE IS PERMANENTLY RESIDENT. Two properties were in tension and
      // only one of them can be preserved: an audit trail that can be erased to tidy up is not an
      // audit trail.
      //
      // So the fixture stays, and is made HARMLESS BY CONSTRUCTION rather than by removal — it is
      // created with no confirmed deadline, so the generated column is_biddable is false and the
      // database keeps it off the biddable board. That is asserted below, because "it is labelled"
      // is a weaker guarantee than "the database will not let it count".
      const retained = (await query(
        `SELECT COUNT(*)::int AS n,
                COUNT(*) FILTER (WHERE is_biddable)::int AS biddable
           FROM federal_opportunities WHERE id = ANY($1)`, [made.opportunities])).rows[0];
      if (retained.biddable === 0) {
        ok(`the ${retained.n} fixture opportunity row(s) are retained with their audit trail, `
          + 'and NONE is biddable — is_biddable is generated, so this is the database refusing');
      } else {
        bad('A RETAINED FIXTURE IS ON THE BIDDABLE BOARD',
          `${retained.biddable} of ${retained.n} — a demonstration has entered the live pipeline`);
      }

      // And prove the append-only guarantee rather than assuming it, since this run depends on it.
      try {
        await query('DELETE FROM opportunity_audit_events WHERE opportunity_id = ANY($1)',
          [made.opportunities]);
        bad('the audit trail was deletable', 'append-only is not being enforced');
      } catch (e) {
        if (/append-only/i.test(e.message)) ok('the audit trail refuses deletion — append-only holds');
        else bad('the audit delete failed for the wrong reason', e.message);
      }

      // Assert MY FIXTURES ARE GONE, for everything that CAN go. Never that a table is empty —
      // that is a statement which becomes false the moment the product is used, and when it starts
      // failing the obvious fix is to widen the DELETE.
      const leaks = (await query(
        `SELECT (SELECT COUNT(*)::int FROM opportunity_proposals WHERE id = ANY($1))   AS props,
                (SELECT COUNT(*)::int FROM opportunity_assignments WHERE id = ANY($2)) AS asgs,
                (SELECT COUNT(*)::int FROM opportunity_submissions WHERE id = ANY($3)) AS subs`,
        [made.proposals, made.assignments, made.submissions])).rows[0];
      const total = leaks.props + leaks.asgs + leaks.subs;
      if (total === 0) {
        ok('every removable fixture row was removed by id, none leaked');
      } else bad('fixtures leaked', JSON.stringify(leaks));
    } catch (e) {
      bad('cleanup failed', e && e.message);
    }

    console.log(`\n${bar()}`);
    if (fail === 0) {
      console.log('PASS  the federal workflow runs end to end through the deployed routes, and a');
      console.log('      labelled fixture can never be approved or submitted — refused by the');
      console.log('      route AND by the database.');
    } else {
      console.log(`FAIL  ${fail} check(s) failed`);
    }
    process.exit(fail === 0 ? 0 : 1);
  }
})();
