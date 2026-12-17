#!/usr/bin/env node
'use strict';
// ── ONE PERSON, TWO USER ROWS — RECONCILED WITHOUT LOSING HISTORY ────────────
//
//   node scripts/reconcile-duplicate-employee.js                      # report only, writes nothing
//   node scripts/reconcile-duplicate-employee.js --email a@b.com      # inspect one person
//   node scripts/reconcile-duplicate-employee.js --keep <id> --supersede <id> --apply
//
// Read-only unless --apply. THE VERDICT IS THE EXIT CODE.
//
// Owner directive 2026-12-04: "Raj/Uraj Janapurkar is one procurement employee. Prepare
// duplicate-record reconciliation without losing historical data." And 2026-12-05: "without losing
// historical assignments or audit records."
//
// ── WHY THIS DOES NOT DELETE A ROW, WHICH IS THE WHOLE DESIGN ────────────────
//
// Measured against the live schema, not assumed. The federal tables record WHO DID SOMETHING as
// plain text, with NO foreign key back to users — sixteen such columns across nine tables:
//
//   federal_opportunities.deadline_confirmed_by      opportunity_proposals.assembled_by
//   federal_opportunities.superseded_by              opportunity_proposals.approved_by
//   opportunity_assessments.assessed_by              opportunity_submissions.submitted_by
//   opportunity_assignments.assigned_by              opportunity_submissions.outcome_recorded_by
//   opportunity_assignments.assigned_to              opportunity_verification_tasks.settled_by
//   opportunity_assignments.acknowledged_by          opportunity_bid_reviews.decided_by
//   opportunity_assignments.escalated_to             opportunity_duplicate_candidates.resolved_by
//   opportunity_import_batches.imported_by           opportunity_audit_events.actor
//
// Two consequences follow, and they decide the whole approach:
//
//   1. DELETING the duplicate users row raises NO error and cascades NOTHING. Every one of those
//      text columns keeps the old id and silently stops resolving. The history is not deleted — it
//      becomes unreadable, which is worse, because nothing reports it.
//
//   2. opportunity_audit_events is APPEND-ONLY, enforced by a trigger. Its actor strings CANNOT be
//      rewritten, by anyone, ever. So a merge physically cannot repoint audit history.
//
// Therefore the old id must stay RESOLVABLE FOREVER, which means the row stays. Reconciliation is:
//
//   · KEEP both rows. The superseded one is marked inactive so no new work can route to it, and
//     its name is annotated so a human reading an old record sees immediately what happened.
//   · REPOINT only LIVE, MUTABLE state — open assignments, which are work still to be done.
//   · TOUCH NOTHING SETTLED. A resolved assignment, a recorded assessment, an assembled proposal, a
//     submission, an audit event: all keep the actor they were created with, and all stay readable
//     because the row they name still exists.
//
// That is the difference between reconciling an identity and rewriting a record.

const { query } = require('../src/lib/db');

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const APPLY = args.includes('--apply');
const EMAIL = flag('--email');
const KEEP = flag('--keep');
const SUPERSEDE = flag('--supersede');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);
const h = (t) => console.log(`\n${'─'.repeat(78)}\n${t}\n${'─'.repeat(78)}`);

// Every column that names an actor. Used for REPORTING against both ids; only the live-state
// subset below is ever written.
const ACTOR_COLUMNS = [
  ['federal_opportunities', 'deadline_confirmed_by'], ['federal_opportunities', 'superseded_by'],
  ['opportunity_assessments', 'assessed_by'],
  ['opportunity_assignments', 'assigned_by'], ['opportunity_assignments', 'assigned_to'],
  ['opportunity_assignments', 'acknowledged_by'], ['opportunity_assignments', 'escalated_to'],
  ['opportunity_import_batches', 'imported_by'],
  ['opportunity_proposals', 'assembled_by'], ['opportunity_proposals', 'approved_by'],
  ['opportunity_submissions', 'submitted_by'], ['opportunity_submissions', 'outcome_recorded_by'],
  ['opportunity_verification_tasks', 'settled_by'],
  ['opportunity_bid_reviews', 'decided_by'],
  ['opportunity_duplicate_candidates', 'resolved_by'],
];

// THE ONLY THING THIS SCRIPT EVER WRITES: who is responsible for work NOT YET DONE.
// Scoped by status, so a settled assignment is out of reach by construction rather than by care.
const LIVE_ASSIGNMENT_STATUSES = ['open', 'blocked'];

const exists = async (t) => (await query(
  "SELECT to_regclass('public.' || $1) IS NOT NULL AS p", [t])).rows[0].p;

(async () => {
  try {
    // ── 1. FIND DUPLICATES BY THE ONLY THING THAT IDENTIFIES A PERSON ───────
    h('1. DUPLICATE EMPLOYEE RECORDS');
    const dupes = (await query(
      `SELECT lower(email) AS email, count(*)::int AS n,
              array_agg(id ORDER BY created_at NULLS LAST, id) AS ids,
              array_agg(name ORDER BY created_at NULLS LAST, id) AS names,
              array_agg(role ORDER BY created_at NULLS LAST, id) AS roles,
              array_agg(coalesce(is_active,0) ORDER BY created_at NULLS LAST, id) AS actives
         FROM users
        WHERE ($1::text IS NULL OR lower(email) = lower($1))
        GROUP BY lower(email) HAVING count(*) > 1
        ORDER BY 1`, [EMAIL])).rows;

    if (!dupes.length) {
      ok(EMAIL ? `no duplicate user rows for ${EMAIL}` : 'no duplicate user rows by email');
    } else {
      for (const d of dupes) {
        note(`${d.email} — ${d.n} rows`);
        for (let i = 0; i < d.ids.length; i += 1) {
          console.log(`        ${d.ids[i]}  role=${d.roles[i]}  active=${d.actives[i]}  name=${JSON.stringify(d.names[i])}`);
        }
      }
      // ── THE INVENTORY THAT DECIDES WHICH ID SURVIVES ──────────────────────
      //
      // Owner directive 2026-12-05 item 4: "Prepare a read-only inventory of Uraj's two records,
      // their roles, activity and assignment counts so I can select the surviving identity."
      //
      // Section 2 below already counts rows per id — but ONLY once --keep and --supersede are
      // supplied, which is backwards for the decision being made here: you cannot choose the
      // surviving id from a report that requires you to have already chosen it. So the counts are
      // printed per duplicate row, unconditionally, before any decision is asked for.
      //
      // Read-only. No flag enables a write in this block, and --apply does not reach it.
      for (const d of dupes) {
        h(`INVENTORY — ${d.email}`);
        for (const id of d.ids) {
          const u = (await query(
            `SELECT id, email, name, role, coalesce(is_active,0) AS is_active,
                    created_at, last_login
               FROM users WHERE id = $1`, [id])).rows[0];
          if (!u) { bad(`no users row with id ${id}`); continue; }

          // ⚠️ THE COLUMN IS `last_login`, NOT `last_login_at`. This block was first written with
          // `last_login_at` — a column that does not exist (src/lib/db.js:545 adds `last_login`) —
          // and the query threw on the first row. It was caught by running it against a real
          // Postgres, which is the only thing that could have caught it: the name is plausible, the
          // surrounding columns are real, and no amount of re-reading the file would have shown it.
          // The same mistake delivered as an owner-run command would have failed against production.
          //
          // ACTIVITY, not a guess at it. `last_login` is the only evidence in this table that a
          // person has USED an account; `created_at` distinguishes the original row from the later
          // one. Both printed raw — "more recent" is a judgement for the reader, because the newer
          // row is not automatically the real one.
          const iso = (t) => (t ? new Date(t).toISOString() : null);
          console.log(`\n  ${u.id}`);
          console.log(`    name          ${JSON.stringify(u.name)}`);
          console.log(`    role          ${u.role}`);
          console.log(`    is_active     ${u.is_active}${u.is_active ? '' : '   (cannot log in — authMiddleware refuses an inactive account)'}`);
          console.log(`    created_at    ${iso(u.created_at) || '(null)'}`);
          console.log(`    last_login    ${iso(u.last_login) || '(never logged in)'}`);

          // Assignment counts split by whether the work is still LIVE. That split is the one that
          // matters: live assignments are what reconciliation repoints; settled ones are history
          // and stay exactly as they are.
          let live = 0; let settled = 0;
          if (await exists('opportunity_assignments')) {
            const r = (await query(
              `SELECT count(*) FILTER (WHERE status = ANY($2))::int AS live,
                      count(*) FILTER (WHERE NOT (status = ANY($2)))::int AS settled
                 FROM opportunity_assignments WHERE assigned_to = $1`,
              [id, LIVE_ASSIGNMENT_STATUSES])).rows[0];
            live = r.live; settled = r.settled;
          }
          console.log(`    assignments   ${live} live (open/blocked), ${settled} settled`);

          // Every other actor column, so a row that looks idle by assignment count but carries real
          // history is visible. A row naming audit events especially must not be discarded lightly:
          // opportunity_audit_events is append-only and its actor strings cannot be repointed by
          // anyone, which is why the row has to stay resolvable forever.
          const appears = [];
          for (const [t, c] of [...ACTOR_COLUMNS, ['opportunity_audit_events', 'actor']]) {
            if (!(await exists(t))) continue;
            const n = (await query(`SELECT count(*)::int n FROM ${t} WHERE ${c} = $1`, [id])).rows[0].n;
            if (n) appears.push(`${t}.${c}=${n}`);
          }
          console.log(`    also named in ${appears.length ? appears.join(', ') : '(no other record names this id)'}`);
        }
        console.log('\n  Neither row is deleted by reconciliation, so this is a choice about which'
          + '\n  identity NEW work routes to — not about which history to keep.');
      }

      // A duplicate is a finding to act on, not a failure of this script.
      note(`${dupes.length} duplicate email(s). Re-run with --keep <id> --supersede <id> --apply.`);
    }

    // Same person entered under DIFFERENT emails cannot be found by email. Reported as a limit of
    // the method rather than left to look like a clean result.
    // ⚠️ The earlier wording here said "under the SAME email", which the schema makes impossible:
    // `users_email_key` is a CASE-SENSITIVE unique index, so two rows can never hold byte-identical
    // addresses. What this detector actually finds — because it groups by `lower(email)` — is a
    // CASE or whitespace variant, which is the realistic way one person gets entered twice. Stated
    // correctly because it tells the reader what to search for: a case-insensitive lookup. An
    // owner running `WHERE email = '…'` would find one row and conclude there is no duplicate.
    note('NOTE: this finds one person entered twice under addresses that differ only in CASE or '
      + 'whitespace (a byte-identical repeat is impossible — users.email is uniquely indexed). The '
      + 'same person under two genuinely different addresses is not detectable from the users table '
      + 'and needs a human to name the pair.');

    // ── 2. WHERE EACH ID APPEARS, SO NOTHING IS MERGED BLIND ────────────────
    if (KEEP && SUPERSEDE) {
      h('2. EVERY RECORD THAT NAMES EITHER ID');
      if (KEEP === SUPERSEDE) { bad('--keep and --supersede are the same id'); throw new Error('stop'); }
      for (const id of [KEEP, SUPERSEDE]) {
        const u = (await query('SELECT id, email, name, role, is_active FROM users WHERE id = $1', [id])).rows[0];
        if (!u) { bad(`no users row with id ${id}`); throw new Error('stop'); }
        console.log(`     ${id}  ${u.email}  role=${u.role}  active=${u.is_active}`);
      }
      let liveOnSuperseded = 0;
      let settledOnSuperseded = 0;
      for (const [t, c] of ACTOR_COLUMNS) {
        if (!(await exists(t))) continue;
        const n = (await query(`SELECT count(*)::int n FROM ${t} WHERE ${c} = $1`, [SUPERSEDE])).rows[0].n;
        if (n) { console.log(`     ${t}.${c}: ${n} row(s) name the superseded id`); settledOnSuperseded += n; }
      }
      if (await exists('opportunity_assignments')) {
        liveOnSuperseded = (await query(
          `SELECT count(*)::int n FROM opportunity_assignments
            WHERE assigned_to = $1 AND status = ANY($2)`, [SUPERSEDE, LIVE_ASSIGNMENT_STATUSES])).rows[0].n;
      }
      // audit events are reported and NEVER touched.
      let auditRows = 0;
      if (await exists('opportunity_audit_events')) {
        const col = (await query(
          "SELECT column_name FROM information_schema.columns WHERE table_name='opportunity_audit_events' AND column_name IN ('actor','actor_id','performed_by') LIMIT 1")).rows[0];
        if (col) {
          auditRows = (await query(
            `SELECT count(*)::int n FROM opportunity_audit_events WHERE ${col.column_name} = $1`, [SUPERSEDE])).rows[0].n;
        }
      }
      console.log(`     → ${liveOnSuperseded} LIVE assignment(s) would be repointed`);
      console.log(`     → ${settledOnSuperseded - liveOnSuperseded} settled/other record(s) left exactly as they are`);
      console.log(`     → ${auditRows} audit event(s) left untouched — append-only forbids rewriting them`);

      // ── 3. APPLY, IN ONE TRANSACTION, WITH ASSERTIONS ─────────────────────
      h(APPLY ? '3. APPLYING' : '3. WOULD APPLY (dry run — nothing written)');
      if (!APPLY) {
        note('Re-run with --apply to perform exactly the two writes above.');
      } else {
        await query('BEGIN');
        try {
          const moved = (await query(
            `UPDATE opportunity_assignments SET assigned_to = $1
              WHERE assigned_to = $2 AND status = ANY($3) RETURNING id`,
            [KEEP, SUPERSEDE, LIVE_ASSIGNMENT_STATUSES])).rows.length;
          if (moved !== liveOnSuperseded) {
            throw new Error(`expected to repoint ${liveOnSuperseded} live assignment(s), repointed ${moved}`);
          }
          // The superseded row STAYS. Deactivated so nothing new routes to it, and annotated so a
          // human reading an old record understands immediately.
          const sup = (await query(
            `UPDATE users
                SET is_active = 0,
                    name = CASE WHEN name LIKE '%(duplicate of %' THEN name
                                ELSE name || ' (duplicate of ' || $1 || ' — retained so historical records stay readable)' END
              WHERE id = $2 RETURNING id, is_active`, [KEEP, SUPERSEDE])).rows;
          if (sup.length !== 1 || sup[0].is_active !== 0) throw new Error('the superseded row was not deactivated');

          const stillThere = (await query('SELECT count(*)::int n FROM users WHERE id = $1', [SUPERSEDE])).rows[0].n;
          if (stillThere !== 1) throw new Error('the superseded row must still EXIST — history names it');
          const leftLive = (await query(
            `SELECT count(*)::int n FROM opportunity_assignments
              WHERE assigned_to = $1 AND status = ANY($2)`, [SUPERSEDE, LIVE_ASSIGNMENT_STATUSES])).rows[0].n;
          if (leftLive !== 0) throw new Error(`${leftLive} live assignment(s) still point at the superseded id`);

          await query('COMMIT');
          ok(`${moved} live assignment(s) repointed to ${KEEP}`);
          ok(`${SUPERSEDE} retained and deactivated — every historical record that names it still resolves`);
        } catch (e) {
          await query('ROLLBACK');
          bad('reconciliation rolled back', e.message.slice(0, 160));
        }
      }
    } else if (dupes.length) {
      note('Pass --keep and --supersede to see exactly what a merge would touch.');
    }

    // ── 4. FEDERAL WORK IS ABIOZEN'S, AND NOBODY ELSE'S ─────────────────────
    h('4. FEDERAL CONTRACTING IS EXCLUSIVELY ABIOZEN LLC');
    if (await exists('federal_opportunities')) {
      const byCompany = (await query(
        `SELECT c.id, c.display_name, count(f.id)::int AS n
           FROM companies c LEFT JOIN federal_opportunities f ON f.company_id = c.id
          GROUP BY c.id, c.display_name HAVING count(f.id) > 0 ORDER BY 3 DESC`)).rows;
      if (!byCompany.length) {
        note('no federal opportunities on record in this database');
      } else {
        for (const r of byCompany) console.log(`     ${r.display_name} (${r.id}): ${r.n} opportunit(ies)`);
        const foreign = byCompany.filter((r) => !/abiozen/i.test(r.display_name) && !/abiozen/i.test(r.id));
        foreign.length === 0
          ? ok('every federal opportunity belongs to an ABIOZEN company scope')
          : bad(`${foreign.length} company scope(s) hold federal work and are not ABIOZEN`,
            foreign.map((r) => `${r.display_name} (${r.id}): ${r.n}`).join('; '));
        const adifice = byCompany.filter((r) => /adifice/i.test(r.display_name) || /adifice/i.test(r.id));
        adifice.length === 0
          ? ok('no Adifice scope holds federal work — Adifice remains excluded from federal contracting')
          : bad(`Adifice holds federal work: ${adifice.map((r) => r.display_name).join(', ')}`);
      }
    } else note('federal_opportunities is absent from this database');
  } catch (e) {
    if (e.message !== 'stop') bad('the reconciliation threw', e.message.slice(0, 160));
  }

  console.log('');
  console.log(`  ${fail} failure(s)${APPLY ? '' : ' — nothing was written'}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('unhandled', e); process.exit(1); });
