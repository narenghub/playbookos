#!/usr/bin/env node
// ── RECORD BUFFALO GROVE AS PLANNED — NOT OPERATIONAL, NOT ACCREDITED ───────
//
//   node scripts/record-buffalo-grove-laboratory.js            # plan only, writes nothing
//   DATABASE_URL=… node scripts/record-buffalo-grove-laboratory.js --apply
//
// Writes three rows to `verified_capabilities` with `verification_status = 'planned'`, so the
// board stops reporting these capabilities as ABSENT and starts reporting them as IN PROGRESS,
// NOT YET USABLE. That is the whole purpose: "being built, not yet accredited" and "does not and
// will not exist" are different answers, and before eligibility became a profile the engine could
// only give the second.
//
// ── WHAT THIS CANNOT DO, BY CONSTRUCTION ────────────────────────────────────
//
// It cannot make anything count as held. `verified_capabilities` carries a CHECK constraint that
// makes `verification_status = 'verified'` unreachable without an evidence source, a verifier, a
// verified_at date, an approval id and a valid_from — so a planned row cannot be promoted by
// editing one column, and this script never sets any of those fields. `credentialProfile()` counts
// only verified rows inside their validity window, so every row written here resolves as NOT HELD.
//
// The consequence, which is the point: the two sequencing solicitations stay PARTNER_REQUIRED and
// no federal proposal can assert a laboratory capability from this. When the laboratory is
// genuinely accredited, somebody with the authority records the evidence and the approval, the
// status becomes 'verified', and the notices it unblocks stop being barred with no code change.
//
// ── PENDING THE OWNER'S CONFIRMATION ────────────────────────────────────────
//
// ISO 17025 is recorded as a PROPOSED accreditation target, because that is how it was described —
// proposed, pending confirmation. The notes field says so in those words rather than implying a
// commitment. If the target turns out to be something else (ISO 9001 scope extension, CLIA, a
// state environmental certification), change the code and the note; nothing downstream depends on
// the particular string except the capability bars, which name `iso_17025` only where a notice
// names it.

'use strict';

const COMPANY_ID = process.env.PRPA_COMPANY_ID || 'abiozen';
const ENTITY = 'Abiozen LLC';

// `code` is what the capability bars in opportunity-relevance.js look for. `on_site_laboratory`
// and `sequencing_laboratory` are the two that currently block real notices; `iso_17025` is the
// accreditation that would sit on top of the facility once it exists.
const ROWS = Object.freeze([
  {
    id: 'cap-buffalo-grove-lab',
    kind: 'capability',
    code: 'on_site_laboratory',
    name: 'Buffalo Grove QC and analytical laboratory',
    notes: 'IN DEVELOPMENT at 1333 Barclay Blvd, Suite 1333, Buffalo Grove, IL 60089. Recorded as '
      + 'planned so the board reports it as in progress rather than absent. NOT operational and '
      + 'NOT accredited. No federal proposal may assert laboratory capability from this row.',
  },
  {
    id: 'cap-buffalo-grove-iso17025',
    kind: 'accreditation',
    code: 'iso_17025',
    name: 'ISO/IEC 17025 (proposed target for the Buffalo Grove laboratory)',
    notes: 'PROPOSED ACCREDITATION TARGET, PENDING OWNER CONFIRMATION. Not applied for, not '
      + 'granted, not held. Recorded so that the capability it would satisfy is visible as a '
      + 'planned route rather than a permanent gap. Abiozen currently holds ISO 9001 and ISO/IEC '
      + '27001; the partner manufacturer holds ISO 17025 under its own entity, which is recorded '
      + 'separately and cannot be bid on by Abiozen.',
  },
  {
    id: 'cap-buffalo-grove-sequencing',
    kind: 'capability',
    code: 'sequencing_laboratory',
    name: 'Sequencing laboratory capability',
    notes: 'NOT PLANNED AS PART OF BUFFALO GROVE on current information, and recorded only because '
      + 'two live solicitations (NIEHS 75N98027Q00090 and USGS 140G0226Q0047) are blocked on it, '
      + 'so the gap should be visible rather than silent. A QC and analytical laboratory is not a '
      + 'genomics facility: the USGS requirement is an operating Element AVITI and the NIEHS '
      + 'requirement is high-throughput Sanger plus whole-plasmid sequencing at 2,000-3,000 '
      + 'samples per month. If sequencing is not intended, delete this row rather than leaving a '
      + 'planned capability nobody intends to build.',
    optional: true,
  },
]);

function plan() {
  console.log('── PLAN — nothing is written without --apply ──────────────────────────────\n');
  console.log(`company_id         ${COMPANY_ID}`);
  console.log(`responsible_entity ${ENTITY}\n`);
  for (const r of ROWS) {
    console.log(`  ${r.code}`);
    console.log(`    id                  ${r.id}`);
    console.log(`    kind                ${r.kind}`);
    console.log(`    name                ${r.name}`);
    console.log('    verification_status planned');
    console.log('    evidence_source     (none — a planned capability has no evidence)');
    console.log('    verified_at/by      (none)');
    console.log('    approval_id         (none)');
    console.log('    valid_from/to       (none — it is not valid for anything yet)');
    if (r.optional) console.log('    NOTE                optional; delete if sequencing is not intended');
    console.log('');
  }
  console.log('Effect on the board: these capabilities stop reporting as ABSENT and start');
  console.log('reporting as IN PROGRESS, NOT YET USABLE. Nothing becomes biddable, no bar is');
  console.log('lifted, and credentialProfile() still resolves every one of them as NOT HELD,');
  console.log('because it counts only verified rows inside their validity window.\n');
}

async function apply() {
  const { Client } = require('pg');
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('--apply needs DATABASE_URL. Refusing to guess a connection.');
    process.exit(2);
  }
  const c = new Client({ connectionString: url });
  await c.connect();
  try {
    let wrote = 0;
    for (const r of ROWS) {
      // verification_status is pinned to 'planned' HERE, not taken from the row, so no future edit
      // to the table above can promote one of these by changing a field.
      const res = await c.query(
        `INSERT INTO verified_capabilities
           (id, company_id, kind, code, name, responsible_entity, verification_status, notes)
         VALUES ($1,$2,$3,$4,$5,$6,'planned',$7)
         ON CONFLICT (id) DO UPDATE
           SET name = EXCLUDED.name, notes = EXCLUDED.notes
           -- verification_status is deliberately NOT in the SET list: re-running this script
           -- must never be able to change a status somebody else has since advanced.
         RETURNING id, verification_status`,
        [r.id, COMPANY_ID, r.kind, r.code, r.name, ENTITY, r.notes]);
      const row = res.rows[0];
      if (row.verification_status !== 'planned') {
        console.log(`  kept  ${r.code} — already recorded as ${row.verification_status}, not touched`);
      } else {
        console.log(`  ok    ${r.code} recorded as planned`);
        wrote += 1;
      }
    }
    console.log(`\n${wrote} row(s) written as planned. Nothing is held, nothing is accredited,`);
    console.log('and no bar has been lifted.');
  } finally {
    await c.end();
  }
}

(async () => {
  plan();
  if (process.argv.includes('--apply')) await apply();
  else console.log('Run again with --apply and DATABASE_URL to write these rows.');
})().catch((e) => { console.error(`FAILED ${e.message}`); process.exit(1); });
