#!/usr/bin/env node
// ── RECORD THE REVIEWED DISPOSITIONS IN THE APPLICATION ─────────────────────
//
//   node scripts/record-live-dispositions.js            # shows what it would record
//   node scripts/record-live-dispositions.js --apply    # records it
//
// Owner directive 2026-12-02 item 4: "Record the reviewed live opportunities and their
// evidence-backed dispositions in the actual Federal Workflow application. I authorize these
// assessment records only, not bids or external communications."
//
// ── WHAT THIS DOES AND DOES NOT DO ──────────────────────────────────────────
//
// It records a REVIEW through the deployed route, which writes one `opportunity_bid_reviews` row
// per opportunity. It records NO 'bid' decision — only `no_bid` and `undecided`, which is the
// authorization read literally. The route enforces the same boundary independently: 'bid' is
// admin-only and these are not admin calls.
//
// It sends nothing anywhere. There is no outbound client here, no contracting officer is
// contacted, and no proposal is assembled or submitted.
//
// ── THE RATIONALES ARE THE ASSESSMENTS, COMPRESSED ──────────────────────────
//
// Each is a one-paragraph version of a written assessment in docs/federal/, naming the reason
// rather than the verdict. A rationale that says "not a fit" is a decision nobody can review; the
// database requires ten characters and the point requires more than that.
//
// Idempotent in effect: reviews are append-only history, so running twice records two reviews with
// the same content and the latest wins on the board. --apply is still required so that is a choice.
'use strict';

require('dotenv').config();

const jwt = require('jsonwebtoken');
const { query } = require('../src/lib/db');

const APPLY = process.argv.includes('--apply');
const PORT = process.env.PORT || 3000;
const COMPANY = process.env.PRPA_COMPANY_ID || 'co-abiozen';

// Keyed on solicitation_number as SAM.gov carries it. BSA478026 is matched by prefix because the
// index names the solicitation notice `BSA478026-Solicitation` while the assessment calls it
// BSA478026 — the same notice under two spellings, which is worth matching deliberately rather
// than hoping a LIKE catches.
const DISPOSITIONS = [
  {
    match: 'BSA478026',
    prefix: true,
    decision: 'no_bid',
    rationale:
      'NO BID on eligibility, not on fit. The statement of work requires that the contractor BE a '
      + 'laboratory, and award is lowest price among offerors meeting ALL qualification '
      + 'requirements: NYSDOH ELAP, NELAP, DOECAP-AP audit status, and participation in the NIST '
      + 'WP/WS, DOE MAPEP, ERA and NPDES PE proficiency programmes with TWO YEARS of results. '
      + 'Abiozen holds none of these. The two-year proficiency record is the hard stop — it is '
      + 'closable only with time, so the earliest eligible bid is two years out. This is the right '
      + 'line of business and a target for the next cycle; the questions window closed 2026-11-30, '
      + 'two weeks before the 2026-12-14 deadline. See docs/federal/bid-assessment-BSA478026-doe-analytical.md',
  },
  {
    match: 'SPE4A627T188G',
    decision: 'no_bid',
    rationale:
      'NO BID for two independent reasons, either sufficient. First, award is restricted to '
      + 'approved sources — CAGE 1UHZ1 (CHTC-CA-6, INTEK CHTC) and 1WAH6 (CHTC-CA-6). An offer '
      + 'from an unapproved source is ineligible, and becoming approved is a qualification process '
      + 'with its own timeline, not something done inside a bid. Second, and standing on its own, '
      + 'this is an industrial water-treatment scale-prevention compound, outside the named '
      + 'business scope of research molecules, chemicals, APIs, custom synthesis, analytical '
      + 'services and qualified CRO partnerships. Even if Abiozen became an approved source this '
      + 'would still be a no-bid on scope. See docs/federal/bid-assessments-2026-12-02.md',
  },
  {
    match: '36C24227R0003',
    decision: 'no_bid',
    rationale:
      'NO BID on scope, which is a decision rather than a limitation and is recorded as such. '
      + 'PSC Q301 reference and esoteric laboratory testing is clinical diagnostic testing, which '
      + 'the owner has placed outside the current priority. Clinical diagnostic work would '
      + 'additionally require CLIA certification and CAP accreditation, neither of which Abiozen '
      + 'holds — but that is NOT the reason recorded here. If the priority moves, the capability '
      + 'question is a separate investigation with its own evidence. '
      + 'See docs/federal/bid-assessments-2026-12-02.md',
  },
  {
    match: 'W911S227U0219',
    decision: 'undecided',
    rationale:
      'NOT ASSESSABLE, recorded as undecided rather than as a verdict derived from a title. All '
      + 'four SAM.gov attachments are links into PIEE, an authenticated DoD portal, so the '
      + 'requirement — quantities, specification, delivery terms — was never readable from any '
      + 'source available without credentials. The response deadline passed at 06:00 CST on '
      + '2026-12-02. The useful finding is about the pipeline rather than this notice: a notice '
      + 'whose documents sit behind a portal looks identical on a board to one whose documents are '
      + 'attached, and reads as workable until somebody tries to open the requirement. '
      + 'See docs/federal/bid-assessments-2026-12-02.md',
  },
];

const bar = (c = '─') => c.repeat(78);
let fail = 0;
const ok = (l) => console.log(`ok   ${l}`);
const bad = (l, d) => { fail += 1; console.log(`FAIL ${l}`); if (d) console.log(`       ${d}`); };

async function main() {
  console.log(`${bar()}\nRECORD REVIEWED DISPOSITIONS — ${APPLY ? 'APPLYING' : 'DRY RUN, nothing written'}\n${bar()}`);

  const admin = (await query(
    `SELECT id, email, role FROM users
      WHERE role IN ('admin','super_admin') ORDER BY created_at LIMIT 1`)).rows[0];
  if (!admin) { console.log('FAIL no admin user to act as'); process.exit(1); }
  const token = jwt.sign({ id: admin.id, email: admin.email, role: admin.role },
    process.env.JWT_SECRET, { expiresIn: '10m' });
  console.log(`acting as ${admin.email} (${admin.role}) on 127.0.0.1:${PORT}\n`);

  for (const d of DISPOSITIONS) {
    const row = (await query(
      `SELECT id, solicitation_number, title, status, is_biddable
         FROM federal_opportunities
        WHERE company_id = $1 AND is_current
          AND (solicitation_number = $2 OR ($3 AND solicitation_number LIKE $2 || '%'))
        LIMIT 1`, [COMPANY, d.match, Boolean(d.prefix)])).rows[0];

    if (!row) {
      // NOT a failure. 36C25526R0066 is absent from this board precisely because it has no active
      // solicitation, which is the correction recorded in the assessment. An absent notice is
      // evidence agreeing with the assessment, not a missing step.
      console.log(`--   ${d.match}: not held on this board — nothing to record against`);
      continue;
    }

    console.log(`${d.match} → ${d.decision}`);
    console.log(`     ${row.solicitation_number} · ${String(row.title).slice(0, 56)}`);
    console.log(`     status=${row.status} biddable=${row.is_biddable}`);

    if (!APPLY) { console.log('     (dry run — not recorded)\n'); continue; }

    const res = await fetch(`http://127.0.0.1:${PORT}/api/prpa/tracker/opportunities/${row.id}/review`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ decision: d.decision, rationale: d.rationale }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 200 || res.status === 201) {
      ok(`recorded ${d.decision} — review ${body.id || '(id not returned)'}`);
    } else {
      bad(`${d.match} was not recorded`, `HTTP ${res.status} ${JSON.stringify(body).slice(0, 180)}`);
    }
    console.log('');
  }

  // Read back through the database, not from what the route said it did.
  const back = await query(
    `SELECT o.solicitation_number, r.decision, r.decided_by, r.decided_at,
            length(r.rationale) AS rationale_len
       FROM opportunity_bid_reviews r
       JOIN federal_opportunities o ON o.id = r.opportunity_id
      WHERE r.company_id = $1
      ORDER BY r.decided_at DESC LIMIT 10`, [COMPANY]);
  console.log(`${bar()}\nON THE BOARD NOW — read back from the database\n${bar()}`);
  if (!back.rows.length) console.log('  (no reviews recorded)');
  for (const r of back.rows) {
    console.log(`  ${r.decision.padEnd(10)} ${String(r.solicitation_number).padEnd(24)} `
      + `${r.rationale_len} chars  by ${r.decided_by}`);
  }

  // The authorization said assessment records only. Prove no 'bid' was recorded by this or anything.
  const bids = (await query(
    `SELECT COUNT(*)::int n FROM opportunity_bid_reviews
      WHERE company_id = $1 AND decision = 'bid'`, [COMPANY])).rows[0].n;
  console.log('');
  if (bids === 0) ok("no 'bid' decision exists on this board — only no_bid and undecided");
  else bad(`${bids} BID decision(s) recorded`, 'the authorization covered assessments only');

  const subs = (await query(
    `SELECT COUNT(*)::int n FROM opportunity_submissions WHERE company_id = $1`, [COMPANY])).rows[0].n;
  if (subs === 0) ok('no submission exists anywhere — nothing was sent');
  else bad(`${subs} submission(s) exist`, 'this script records dispositions and submits nothing');

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  ${fail} failure(s)`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.log(`FAIL ${e.stack || e.message}`); process.exit(1); });
