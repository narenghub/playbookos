#!/usr/bin/env node
'use strict';
// THE APPROVAL IS BOUND TO THE COMMERCIAL TERMS IT APPROVED — AT THE DATABASE.
//
//   node scripts/with-app-server.js --db-only node scripts/check-commercial-terms-binding-db.js
//   echo $?                                        ← THE VERDICT IS THE EXIT CODE
//
// Owner directive 2026-12-05 item 2. The route-level checks are in the office tests; this proves the
// two CHECK constraints are real SQL that a real Postgres enforces, because a constraint that was
// never applied to a live cluster is a comment.
//
// And it proves the thing that would actually hurt: that the migration does not fail on a
// PRE-EXISTING APPROVED ROW. Every proposal approved before 2026-12-05 has NULL hashes, and a
// constraint written without the `commercial_terms_hash IS NULL` escape would be FALSE for every
// one of them — a migration that passes on an empty database and breaks production on contact.
//
// Touches only rows it creates, by explicit id, and deletes exactly those. It asserts "my fixtures
// are gone", never "the table is empty".

const { query } = require('../src/lib/db');

const STAMP = `ctb-${Date.now()}`;
const made = { companies: [], batches: [], opps: [], proposals: [] };
let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const no = (m, e) => { fail += 1; console.log(`  FAIL  ${m}${e ? ` — ${e}` : ''}`); };

/** Runs a write expected to be REFUSED by a constraint, and names which one. */
async function refused(label, constraint, sql, params) {
  try {
    await query(sql, params);
    no(`${label} — the write SUCCEEDED; ${constraint} did not fire`);
  } catch (e) {
    if (String(e.message || '').includes(constraint)) ok(`${label} (${constraint})`);
    else no(`${label} — refused, but by the wrong thing`, e.message);
  }
}

async function main() {
  console.log(`\nCOMMERCIAL-TERMS BINDING — against a real Postgres\n  fixture stamp: ${STAMP}`);

  // ── the chain, as the deploy runs it ──────────────────────────────────────
  const steps = require('../src/lib/migrate-all');
  await steps.runAll(query, { seeds: false });
  ok('the migration chain applied');

  const cols = (await query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'opportunity_proposals' AND column_name = ANY($1)`,
    [['currency', 'bid_price', 'landed_cost', 'supplier_quote_ref',
      'supplier_quote_verified_at', 'commercial_terms_hash', 'commercial_approved_hash']],
  )).rows.map((r) => r.column_name);
  if (cols.length === 7) ok('all seven commercial columns exist');
  else no(`expected 7 commercial columns, found ${cols.length}: ${cols.join(',')}`);

  // ── fixtures ──────────────────────────────────────────────────────────────
  const coId = `${STAMP}-co`;
  // display_name, not name — see ensureCompany in src/lib/migrate-all.js:552.
  await query(
    `INSERT INTO companies (id, slug, display_name, status) VALUES ($1,$2,$3,'active')`,
    [coId, coId, `${STAMP} Co`]);
  made.companies.push(coId);

  // An opportunity needs an import batch and a content hash. Same fixture shape as
  // scripts/check-approval-positive-path-db.js, so there is one way to build one of these.
  const batchId = `${STAMP}-batch`;
  await query(
    `INSERT INTO opportunity_import_batches (id, company_id, source, imported_by, source_detail)
     VALUES ($1,$2,'fixture','binding-check',$3)`,
    [batchId, coId, 'FIXTURE: commercial-terms binding check']);
  // 'FIXTURE:%' is required by opportunity_import_batches_fixture_is_labelled — a fixture must say
  // so in its own data, not only in a report somebody reads once.
  made.batches.push(batchId);

  const oppId = `${STAMP}-opp`;
  await query(
    `INSERT INTO federal_opportunities
       (id, company_id, import_batch_id, solicitation_number, title, agency, content_hash,
        notice_type, status, response_deadline, deadline_confirmed_at, deadline_confirmed_by,
        is_current)
     VALUES ($1,$2,$3,$4,'Binding fixture','BINDING AGENCY',$5,'combined_synopsis','open',
             NOW() + INTERVAL '30 days', NOW(), 'binding-check', TRUE)`,
    [oppId, coId, batchId, `${STAMP}-sol`,
      require('node:crypto').createHash('sha256').update(`${oppId}:${STAMP}`).digest('hex')]);
  made.opps.push(oppId);

  const mkProposal = async (suffix, state, extra = {}) => {
    const id = `${STAMP}-p-${suffix}`;
    const approved = state === 'approved';
    await query(
      `INSERT INTO opportunity_proposals
         (id, company_id, opportunity_id, state, assembled_by, content_summary, evidence_basis,
          approval_id, approved_by, approved_at, commercial_terms_hash, commercial_approved_hash)
       VALUES ($1,$2,$3,$4,'binding-check',$5,'real_registry',$6,$7,$8,$9,$10)`,
      [id, coId, oppId, state,
        'A content summary long enough to satisfy the twenty character minimum.',
        approved ? `${STAMP}-appr-${suffix}` : null,
        approved ? 'binding-check' : null,
        approved ? new Date() : null,
        extra.terms ?? null, extra.approvedTerms ?? null]);
    made.proposals.push(id);
    return id;
  };

  // ── 1. THE MIGRATION SURVIVES A PRE-EXISTING APPROVED ROW ────────────────
  // This is the shape of every row approved before today: approved, no commercial evidence.
  try {
    await mkProposal('legacy', 'approved');
    ok('an APPROVED proposal with NO commercial terms is accepted — pre-2026-12-05 rows survive');
  } catch (e) {
    no('an approved row with no commercial terms was REFUSED — this migration would break prod', e.message);
  }

  // ── 2. APPROVED + TERMS + MATCHING HASH IS THE BOUND CASE ────────────────
  try {
    await mkProposal('bound', 'approved', { terms: 'aaa', approvedTerms: 'aaa' });
    ok('an approved proposal whose terms match its approved hash is accepted');
  } catch (e) {
    no('the bound case was refused', e.message);
  }

  // ── 3. TERMS THAT MOVED AFTER APPROVAL ARE REFUSED ───────────────────────
  const drift = await mkProposal('drift', 'approved', { terms: 'aaa', approvedTerms: 'aaa' });
  await refused(
    'changing the terms of an approved proposal is refused',
    'opportunity_proposals_commercial_terms_bound',
    `UPDATE opportunity_proposals SET commercial_terms_hash = 'bbb' WHERE id = $1`, [drift]);

  // Approving with terms present but no approved hash captured — the shape a route would produce if
  // it forgot to record the binding.
  await refused(
    'approving with terms present but no approved hash is refused',
    'opportunity_proposals_commercial_terms_bound',
    `INSERT INTO opportunity_proposals
       (id, company_id, opportunity_id, state, assembled_by, content_summary, evidence_basis,
        approval_id, approved_by, approved_at, commercial_terms_hash)
     VALUES ($1,$2,$3,'approved','binding-check',$4,'real_registry',$5,'binding-check',NOW(),'aaa')`,
    [`${STAMP}-p-unbound`, coId, oppId,
      'A content summary long enough to satisfy the twenty character minimum.',
      `${STAMP}-appr-unbound`]);

  // ── 4. AN APPROVED HASH MAY NOT SURVIVE A WITHDRAWAL ─────────────────────
  // Otherwise a stale binding could silently authorize a later re-approval it never saw.
  const toWithdraw = await mkProposal('withdraw', 'approved', { terms: 'aaa', approvedTerms: 'aaa' });
  await refused(
    'an approved hash cannot remain on a withdrawn proposal',
    'opportunity_proposals_approved_hash_only_when_approved',
    `UPDATE opportunity_proposals
        SET state = 'withdrawn', closed_reason = 'withdrawn by the binding check',
            approval_id = NULL, approved_by = NULL, approved_at = NULL
      WHERE id = $1`, [toWithdraw]);

  // The same withdrawal WITH the hash cleared is allowed — the control is the stale binding, not
  // the withdrawal.
  try {
    await query(
      `UPDATE opportunity_proposals
          SET state = 'withdrawn', closed_reason = 'withdrawn by the binding check',
              approval_id = NULL, approved_by = NULL, approved_at = NULL,
              commercial_approved_hash = NULL
        WHERE id = $1`, [toWithdraw]);
    ok('withdrawing WITH the approved hash cleared is allowed');
  } catch (e) {
    no('clearing the hash on withdrawal was refused', e.message);
  }

  // ── 5. THE HASH THE ROUTES WILL COMPUTE IS THE ONE THAT ROUND-TRIPS ──────
  // A binding whose hash changes when the same terms are read back out of Postgres would fail on
  // every second request. NUMERIC comes back as a string and TIMESTAMPTZ as a Date, which is
  // exactly the normalization commercial-terms.js exists to do.
  const CT = require('../src/lib/office/commercial-terms');
  const terms = {
    currency: 'USD',
    bid_price: 1500.5,
    landed_cost: { unit_cost: 100.25, quantity: 10, freight: 200, duties: 0, packaging: 0 },
    supplier_quote_ref: 'Q-ROUNDTRIP-1',
    supplier_quote_verified_at: '2026-12-01T12:00:00.000Z',
  };
  const h = CT.termsHash(terms);
  const rt = `${STAMP}-p-roundtrip`;
  await query(
    `INSERT INTO opportunity_proposals
       (id, company_id, opportunity_id, state, assembled_by, content_summary, evidence_basis,
        currency, bid_price, landed_cost, supplier_quote_ref, supplier_quote_verified_at,
        commercial_terms_hash)
     VALUES ($1,$2,$3,'draft','binding-check',$4,'real_registry',$5,$6,$7,$8,$9,$10)`,
    [rt, coId, oppId, 'A content summary long enough to satisfy the twenty character minimum.',
      terms.currency, terms.bid_price, JSON.stringify(terms.landed_cost),
      terms.supplier_quote_ref, terms.supplier_quote_verified_at, h]);
  made.proposals.push(rt);

  const back = (await query(`SELECT * FROM opportunity_proposals WHERE id = $1`, [rt])).rows[0];
  const rehashed = CT.termsHash(back);
  if (rehashed === h) ok('the hash survives a Postgres round-trip (NUMERIC as string, TIMESTAMPTZ as Date)');
  else no(`the hash did NOT round-trip: stored ${h.slice(0, 12)}…, recomputed ${String(rehashed).slice(0, 12)}…`);

  const bound = CT.approvalStillBound(back);
  if (!bound.ok && bound.reason === 'approved_without_terms') {
    ok('a draft carrying terms with no approved hash reads as unbound, not as bound');
  } else {
    no(`approvalStillBound on an unapproved row returned ${JSON.stringify(bound)}`);
  }
}

async function cleanup() {
  // Only what this run created, by explicit id. Children first.
  for (const id of made.proposals) {
    await query(`DELETE FROM opportunity_proposals WHERE id = $1`, [id]).catch(() => {});
  }
  for (const id of made.opps) {
    await query(`DELETE FROM federal_opportunities WHERE id = $1`, [id]).catch(() => {});
  }
  for (const id of made.batches) {
    await query(`DELETE FROM opportunity_import_batches WHERE id = $1`, [id]).catch(() => {});
  }
  for (const id of made.companies) {
    await query(`DELETE FROM companies WHERE id = $1`, [id]).catch(() => {});
  }
  // "MY fixtures are gone", never "the table is empty" — the latter becomes false the moment the
  // product is used, and the obvious fix for a failing emptiness assertion is a wider DELETE.
  const left = (await query(
    `SELECT COUNT(*)::int n FROM opportunity_proposals WHERE id = ANY($1)`, [made.proposals],
  )).rows[0].n;
  if (left) { fail += 1; console.log(`  FAIL  ${left} fixture proposal(s) leaked`); }
  else ok('every fixture this run created is gone');
}

main()
  .then(cleanup, async (e) => {
    fail += 1;
    console.log(`  FAIL  the check threw — ${e.message}`);
    await cleanup().catch(() => {});
  })
  .then(() => {
    console.log(`\n  ${pass} passed · ${fail} failed`);
    process.exit(fail ? 1 : 0);
  })
  .catch((e) => { console.error(e); process.exit(1); });
