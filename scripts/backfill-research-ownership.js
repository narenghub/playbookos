#!/usr/bin/env node
// ── BACKFILL: WHO OWNS THE RESEARCH CONTACTS THAT ALREADY EXIST ─────────────
//
//   node scripts/backfill-research-ownership.js            → dry run, writes nothing
//   node scripts/backfill-research-ownership.js --apply     → one transaction, self-verifying
//
//   exit 0 = the decision was made and (with --apply) committed
//   exit 1 = it could not be made safely, or the verification inside the transaction failed
//
// ── THE INSTRUCTION THIS FILE IS ANSWERING ──────────────────────────────────
//
//   "Do not blindly assign existing records to a company. Establish ownership using verified
//    provenance and quarantine ambiguous records until resolved."
//
// So the first question is not "how do I assign these" but "what provenance is actually there".
// The answer, read rather than assumed:
//
//   • research_contacts has no company column and never had one. resolve.js — the only production
//     writer — takes no company parameter at all, so nothing was recorded at write time.
//   • research_outreach.company_id exists only from this change forward; every pre-existing draft
//     is NULL.
//   • There is no run id on any research row, so a row cannot be traced back to the agent_run that
//     created it.
//
// There is therefore NO per-row provenance. The only evidence available is by ELIMINATION: if
// exactly one company has ever done commercial work in this database, every pre-existing research
// contact is that company's, because no other company could have created one.
//
// That is weaker than a recorded origin, and it is recorded AS weaker: every row written here
// carries ownership_basis = 'backfill_sole_company', which the worklist surfaces to a person as
// "ownership inferred during backfill — confirm this is ours". It never becomes indistinguishable
// from a discovery-run claim.
//
// IF THE EVIDENCE IS AMBIGUOUS THIS SCRIPT ASSIGNS NOTHING. Unowned contacts are already
// quarantined by construction — a contact with no research_prospects row reaches no company's
// worklist — so refusing to decide is a safe outcome rather than a stuck one, and the founder
// resolution queue (scope.listUnownedContacts) is what surfaces them.
'use strict';

const APPLY = process.argv.includes('--apply');

let fail = 0;
const ok = (m) => console.log(`  ok    ${m}`);
const bad = (m, d) => {
  fail++; console.log(`  FAIL  ${m}`);
  if (d) console.log(String(d).split('\n').map((l) => `          ${l}`).join('\n'));
};
const note = (m) => console.log(`        ${m}`);

(async () => {
  const { query, withTransaction } = require('../src/lib/db');
  // The prospect table is a kernel table, so this script never names it: scope.js owns the
  // predicate, and check-office-scope-discipline.js is what keeps that true. Adding a WRITING
  // script to that check's exemption list is how a predicate migrates back to call sites.
  const SCOPE = require('../src/lib/office/scope');

  console.log(`\n${APPLY ? 'APPLYING' : 'DRY RUN'} — research ownership backfill\n`);

  // ══ 1. WHAT IS THERE ═══════════════════════════════════════════════════════
  console.log('1. The population\n');

  const counts = (await query(`
    SELECT (SELECT COUNT(*)::int FROM research_contacts)                                AS contacts,
           (SELECT COUNT(*)::int FROM research_contacts WHERE email IS NOT NULL)        AS with_email,
           (SELECT COUNT(*)::int FROM research_outreach)                                AS drafts,
           (SELECT COUNT(*)::int FROM research_outreach WHERE company_id IS NULL)        AS drafts_unowned
  `)).rows[0];
  const unownedNow = await SCOPE.unownedContactIds();
  counts.already_owned = counts.contacts - unownedNow.length;
  note(`contacts: ${counts.contacts} (${counts.with_email} with an address)`);
  note(`drafts: ${counts.drafts} (${counts.drafts_unowned} with no author company)`);
  note(`prospects already owned: ${counts.already_owned}`);

  if (counts.contacts === 0) {
    ok('nothing to backfill — there are no research contacts');
    process.exit(0);
  }

  // ══ 2. IS THERE EXACTLY ONE CANDIDATE? ═════════════════════════════════════
  console.log('\n2. Provenance by elimination\n');

  // TWO INDEPENDENT QUESTIONS, AND THEY HAVE TO AGREE.
  //
  // "Which companies exist and are active" and "which companies have actually run anything" are
  // different facts, and either one alone can mislead: a database can hold a second company that
  // has never done commercial work (so the head-count over-counts), and a company can be archived
  // after doing work (so the run-count names a company that should not receive new inventory).
  // Requiring both to name the same single company is what makes this evidence rather than a guess.
  const active = (await query(
    `SELECT id, display_name FROM companies WHERE status = 'active' ORDER BY id`
  )).rows;
  const worked = (await query(
    `SELECT DISTINCT company_id FROM agent_runs WHERE company_id IS NOT NULL ORDER BY company_id`
  )).rows.map((r) => r.company_id);

  note(`active companies: ${active.length ? active.map((c) => `${c.id} (${c.display_name})`).join(', ') : 'none'}`);
  note(`companies with agent runs: ${worked.length ? worked.join(', ') : 'none'}`);

  if (active.length !== 1) {
    bad(`${active.length} active companies — ownership of existing contacts cannot be established by elimination`);
    note('Every contact stays unowned, which means it reaches no company\'s worklist. They are');
    note('listed by scope.listUnownedContacts for the founder to resolve, and a per-contact');
    note('assignment with ownership_basis = founder_assigned is the way to resolve them.');
    process.exit(1);
  }

  const soleCompany = active[0].id;

  if (worked.length > 1 || (worked.length === 1 && worked[0] !== soleCompany)) {
    bad(`agent runs exist for ${worked.join(', ')}, which is not the single active company ${soleCompany}`);
    note('The two sources of evidence disagree, so nothing is assigned.');
    process.exit(1);
  }

  ok(`exactly one company could have created these rows: ${soleCompany} (${active[0].display_name})`);
  if (!worked.length) {
    note('No agent runs carry a company yet, so the only evidence is that no other company exists.');
    note('That is the weakest admissible basis, and it is what backfill_sole_company records.');
  }

  // ══ 3. WHAT WOULD CHANGE ═══════════════════════════════════════════════════
  console.log('\n3. The decision\n');

  // Only contacts with NO live ownership row, and only drafts with NO author company. Both sets are
  // collected as explicit id lists so the write touches exactly the rows this run decided on —
  // never "everything matching a predicate at write time", which is a different set the moment
  // anything else is running.
  const toOwn = await SCOPE.unownedContactIds();

  const draftsToStamp = (await query(
    `SELECT id FROM research_outreach WHERE company_id IS NULL ORDER BY generated_at ASC`
  )).rows.map((r) => r.id);

  note(`contacts to claim: ${toOwn.length}`);
  note(`drafts to stamp: ${draftsToStamp.length}`);

  // A contact whose organization_id does not resolve is NOT assigned. The worklist joins the
  // directory, so a prospect pointing at a missing organisation would be invisible anyway — and an
  // ownership row for something nobody can read is worse than no row, because it also removes the
  // contact from the founder's resolution queue.
  const orphans = [];
  if (toOwn.length) {
    const orgIds = (await query(
      `SELECT id FROM research_organizations WHERE id = ANY($1)`,
      [toOwn.map((r) => r.organization_id)]
    )).rows.map((r) => r.id);
    const known = new Set(orgIds);
    for (const r of toOwn) if (!known.has(r.organization_id)) orphans.push(r.contact_id);
  }
  const claimable = toOwn.filter((r) => !orphans.includes(r.contact_id));
  if (orphans.length) {
    note(`${orphans.length} contact(s) point at an organisation that does not exist — left unowned`);
    note(`  ${orphans.slice(0, 10).join(', ')}${orphans.length > 10 ? ' …' : ''}`);
  }
  note(`claimable: ${claimable.length}`);

  if (!APPLY) {
    console.log('\nDRY RUN — nothing was written. Re-run with --apply to commit.\n');
    process.exit(0);
  }

  // ══ 4. ONE TRANSACTION, VERIFIED INSIDE IT ═════════════════════════════════
  console.log('\n4. Applying\n');

  let claimedCount = 0;
  try {
    await withTransaction(async (tx) => {
      const txq = { query: (sql, params) => tx.query(sql, params) };

      // THE BASELINE IS TAKEN FIRST, AND THE ASSERTION BELOW IS A DELTA.
      //
      // The first version compared the TOTAL number of backfilled rows against the number this run
      // intended to claim. That is right exactly once: on a second run everything is already owned,
      // `claimable` is 0, the total is still 2, and the script rolled its own transaction back
      // reporting "expected 0, found 2". An absolute count compared against a delta is the mistake
      // CLAUDE.md names — the fix is to compare the change, not the population.
      const before = await SCOPE.countProspectsByBasis(
        { companyId: soleCompany, basis: 'backfill_sole_company' }, txq);

      const res = await SCOPE.backfillProspectOwnership({
        companyId: soleCompany,
        rows: claimable.map((r) => ({ contactId: r.contact_id, organizationId: r.organization_id })),
        establishedBy: 'scripts/backfill-research-ownership.js',
        note: `assigned by elimination: ${soleCompany} was the only active company and no other `
          + 'company could have created this row',
      }, txq);
      claimedCount = res.claimed;
      // Stamped BY ID, not by `WHERE company_id IS NULL` — the predicate would re-evaluate against
      // whatever is NULL at write time, which is a different set if anything else is running.
      for (const id of draftsToStamp) {
        await tx.query(`UPDATE research_outreach SET company_id = $1 WHERE id = $2 AND company_id IS NULL`,
          [soleCompany, id]);
      }

      // THE VERIFICATION HAPPENS INSIDE THE TRANSACTION, so a wrong count rolls the whole thing
      // back rather than being reported after the fact.
      const after = await SCOPE.countProspectsByBasis(
        { companyId: soleCompany, basis: 'backfill_sole_company' }, txq);
      if (after.mine - before.mine !== claimedCount) {
        throw new Error(`claimed ${claimedCount} but the population moved by `
          + `${after.mine - before.mine} (${before.mine} → ${after.mine})`);
      }
      // Nothing was taken from anybody else. With one active company this is trivially zero, which
      // is why it is asserted: it stops being trivially zero the day a second company exists, and
      // this script would then be wrong in a way nobody would look for.
      if (after.others !== 0) throw new Error(`${after.others} prospect row(s) belong to another company`);

      const stillNull = (await tx.query(
        `SELECT COUNT(*)::int AS n FROM research_outreach WHERE id = ANY($1) AND company_id IS NULL`,
        [draftsToStamp.length ? draftsToStamp : ['__none__']]
      )).rows[0].n;
      if (stillNull !== 0) throw new Error(`${stillNull} draft(s) were not stamped`);
    });

    ok(`claimed ${claimedCount} contact(s) for ${soleCompany} with basis backfill_sole_company`
      + (claimedCount < claimable.length
        ? ` (${claimable.length - claimedCount} already had a live owner)` : ''));
    ok(`stamped ${draftsToStamp.length} draft(s) with their author company`);
    if (orphans.length) ok(`${orphans.length} contact(s) left unowned for founder resolution`);
  } catch (e) {
    bad('the transaction rolled back — nothing was written', e.message);
  }

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  research ownership backfill\n`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
