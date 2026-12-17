#!/usr/bin/env node
// ── THE FIRST-20 INSTITUTIONAL PROSPECTS, PERSISTED INTO PLAYNEXA ONE ────────
//
//   railway ssh --service playbookos 'node /app/scripts/seed-first20-prospects.js'            → dry run
//   railway ssh --service playbookos 'node /app/scripts/seed-first20-prospects.js --execute'  → writes
//
// Owner directive 2026-12-13 item 9: "Persist all prospects, qualification evidence, personalized
// drafts and campaign records inside PlayNexa One. Do not limit commercial output to documents or
// Claude Code reports."
//
// Fourteen US institutional research core facilities and cancer-centre analytical cores, found by
// reading their own published pages on 2026-12-13. Each row carries the URL it came from, the day
// it was read, how the address was obtained, and why the organisation is commercially relevant —
// directive item 5. That provenance is the point: a prospect whose source nobody can re-check is a
// prospect nobody can correct.
//
// ── WHAT THIS DOES NOT WRITE, AND WHY NOT ───────────────────────────────────
//
// THE DRAFTS. `research_outreach` is `study_id TEXT NOT NULL`, a logical FK to clinical_studies,
// with UNIQUE (study_id, contact_id). These prospects did not come from the clinical-studies
// pipeline — they came from published facility pages — so there is no study to key them to.
// Inventing a study id to make the insert succeed would put a fabricated clinical study in the
// database to carry a real draft, which is the invented-positive-result failure this codebase
// repeatedly warns about. The drafts stay in the campaign package until either a nullable
// study_id or a draft table not keyed to a study exists. That is a schema decision, not a seed.
//
// CONTACT-LEVEL PROVENANCE COLUMNS. `research_contacts` holds `email_status` (verified |
// unverified | likely_to_engage) and `enriched_at` and nothing else about where an address came
// from. Org-level provenance therefore goes in `research_organizations.resolution_metadata`,
// which is already a JSON column meant for exactly this, and each contact's own provenance is
// recorded inside that same JSON under `contacts`. A dedicated column per contact would be an
// additive migration; it is proposed, not taken, because a seed script is the wrong place to
// change a shared schema.
//
// ── EMAIL STATUS IS 'unverified', AND THAT IS NOT PESSIMISM ─────────────────
//
// Every address here was published by the organisation itself, which is better evidence than a
// data broker's guess. It is still not a deliverability check, and `verified` in this table means
// a provider verified it. Writing `verified` because we trust the source would make the column
// mean two different things depending on who filled it in, and the next reader cannot tell which.
// Five addresses that were decoded from obfuscated links are NOT seeded at all — see HELD.

'use strict';

const crypto = require('crypto');
const { query } = require('../src/lib/db');
const SCOPE = require('../src/lib/office/scope');

const READ_ON = '2026-12-13';
const ACTOR = 'directive-2026-12-13/first20-discovery';
const EXECUTE = process.argv.includes('--execute');

// Refuse production unless somebody says so out loud. Seeding commercial records into the live
// company's book is a business act, not a deployment step.
const ALLOW_PROD = process.argv.includes('--i-mean-production');

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const id = (kind, key) => `${kind}_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 20)}`;

// relevance: why this organisation is a buyer, in one line, traceable to the source page.
// basis: 'stated' = the page says it. 'inferred' = the page's service list implies it.
const ORGS = [
  { name: 'UMass Chan Medical School — Metabolomics Core', domain: 'umassmed.edu', city: 'Worcester, MA',
    source: 'https://www.umassmed.edu/metabolomics/services-and-rates/', basis: 'stated',
    relevance: 'Rate page requires customers to provide standards and states additional isotopically labelled internal standards are also required. Serves for-profit companies.',
    contacts: [
      { name: 'Metabolomics Core', title: 'Core contact inbox', email: 'metabolomics@umassmed.edu', how: 'published_plaintext', role: 'other' },
      { name: 'Caroline Chidley', title: 'Listed contact', email: 'caroline.chidley@umassmed.edu', how: 'published_plaintext', role: 'rd_cmc' },
    ] },
  { name: "Icahn School of Medicine at Mount Sinai — Metabolomics Dean's CoRE", domain: 'mssm.edu', city: 'New York, NY',
    source: 'https://icahn.mssm.edu/research/resources/deans-cores/metabolomics', basis: 'stated',
    relevance: 'Page states absolute quantitation requires isotopically labelled internal standards and that method development uses researcher-provided standards.',
    contacts: [
      { name: 'Daniel Puleston', title: 'Scientific Director', email: 'daniel.puleston@mssm.edu', how: 'published_plaintext', role: 'rd_cmc' },
      { name: 'Mirela Berisa', title: 'Operations Director', email: 'mirela.berisa@mssm.edu', how: 'published_plaintext', role: 'rd_cmc' },
    ] },
  { name: 'University of Pennsylvania — Penn Metabolomics Core', domain: 'upenn.edu', city: 'Philadelphia, PA',
    source: 'https://www.med.upenn.edu/cvi/metabolomics-core.html', basis: 'stated',
    relevance: 'Runs 13C isotopic tracing and targeted quantitation using isotopically labelled internal standards; sells custom LC/MS method development in three tiers.',
    contacts: [
      { name: 'Chris Petucci', title: 'Director', email: 'Christopher.Petucci@pennmedicine.upenn.edu', how: 'published_plaintext', role: 'rd_cmc' },
      { name: 'Clarissa Shoffler', title: 'Research Specialist', email: 'Clarissa.Shoffler@Pennmedicine.upenn.edu', how: 'published_plaintext', role: 'rd_cmc' },
    ] },
  { name: 'Washington University in St. Louis — DRC Mass Spectrometry Core', domain: 'wustl.edu', city: 'St. Louis, MO',
    source: 'https://diabetesresearchcenter.wustl.edu/items/mass-spectrometry-core/', basis: 'stated',
    relevance: 'Lists validated assay development including FDA-compliant assays and stable isotope-labelled tracers for flux analysis. The page routes metabolomics enquiries to Dr Jiang by name.',
    contacts: [
      { name: 'Xuntian Jiang', title: 'Associate Director, Metabolomics', email: 'jiangxuntian@wustl.edu', how: 'published_plaintext', role: 'rd_cmc' },
      { name: 'M. Ben Major', title: 'Core Director', email: 'bmajor@wustl.edu', how: 'published_plaintext', role: 'rd_cmc' },
    ] },
  { name: 'Columbia University Irving Medical Center — Biomarkers Core Laboratory', domain: 'columbia.edu', city: 'New York, NY',
    source: 'https://irvinginstitute.columbia.edu/services/targeted-metabolomics', basis: 'stated',
    relevance: 'Page states quantitation uses stable isotope labelled internal standards (13C, 2H) and external reference standards, and offers custom method development and validation.',
    contacts: [
      { name: 'Renu Nandakumar', title: 'BCL Director', email: 'rn2374@cumc.columbia.edu', how: 'published_plaintext', role: 'rd_cmc' },
    ] },
  { name: 'Albert Einstein College of Medicine — Stable Isotope and Metabolomics Core', domain: 'einsteinmed.edu', city: 'Bronx, NY',
    source: 'https://einsteinmed.edu/research/shared-facilities/cores/stable-isotope-and-metabolomics', basis: 'inferred',
    relevance: 'Core is named for stable isotopes and runs stable isotope substrate flux dynamics plus metabolite quantification. Requirement inferred from published services, not stated.',
    contacts: [
      { name: 'Irwin Kurland', title: 'Director', email: 'irwin.kurland@einsteinmed.edu', how: 'published_plaintext', role: 'rd_cmc' },
      { name: 'Yunping Qiu', title: 'Operations Manager', email: 'yunping.qiu@einsteinmed.edu', how: 'published_plaintext', role: 'rd_cmc' },
    ] },
  { name: 'Mayo Clinic — Metabolomics Core', domain: 'mayo.edu', city: 'Rochester, MN',
    source: 'https://www.mayo.edu/research/core-resources/metabolomics-core/overview', basis: 'inferred',
    relevance: 'Fee-for-service core offering targeted metabolomics and isotope ratio measurements. Requirement inferred from published services, not stated.',
    contacts: [
      { name: 'Ian R. Lanza', title: 'Director', email: 'lanza.ian@mayo.edu', how: 'published_plaintext', role: 'rd_cmc' },
      { name: 'Mai T. Petterson', title: 'Manager', email: 'petterson.xuanmai@mayo.edu', how: 'published_plaintext', role: 'other' },
    ] },
  { name: 'Indiana University Simon Comprehensive Cancer Center — Clinical Pharmacology Analytical Core', domain: 'iu.edu', city: 'Indianapolis, IN',
    source: 'https://cancer.iu.edu/research-trials/facilities/cpac/index.php', basis: 'inferred',
    relevance: 'Develops UPLC-MS/MS methods quantifying small-molecule drugs, metabolites and new chemical entities, and performs drug purity verification. Requirement inferred, not stated.',
    contacts: [
      { name: 'Xiaomei Zheng', title: 'Core Manager', email: 'zhengx@iu.edu', how: 'published_plaintext', role: 'rd_cmc' },
    ] },
  { name: 'UNC Chapel Hill — Metabolomics and Proteomics Core', domain: 'unc.edu', city: 'Chapel Hill, NC',
    source: 'https://www.med.unc.edu/corefacilities/find-a-core-facility/metabolomics-and-proteomics/', basis: 'stated',
    relevance: 'MAP Core states heavy-labelled metabolites and lipids are used as internal standards for normalisation and quantification. Generic inbox only; no named staff published.',
    contacts: [
      { name: 'Office of Research Technologies', title: 'Core facilities routing inbox', email: 'corefacilities@med.unc.edu', how: 'published_plaintext_generic_inbox', role: 'other' },
    ] },
  { name: 'Broad Institute of MIT and Harvard — Metabolomics Platform', domain: 'broadinstitute.org', city: 'Cambridge, MA',
    source: 'https://metabolomics.broadinstitute.org/contact', basis: 'segment_fit_only',
    relevance: 'Major metabolomics platform. Weakest evidence in the set: no standards policy and no named staff on the contact page. First to drop if the list is trimmed.',
    contacts: [
      { name: 'Metabolomics Platform', title: 'Platform inbox', email: 'MetabolomicsInfo@broadinstitute.org', how: 'published_plaintext_generic_inbox', role: 'other' },
    ] },
];

// Held deliberately: evidence is good, the address is not published in readable text. Seeding a
// decoded address as if the organisation had published it is the kind of small untruth that later
// reads as a verified contact. Van Andel has the strongest evidence in the entire sweep.
const HELD = [
  { name: 'Van Andel Institute — Mass Spectrometry Core', source: 'https://massspec.vai.org/',
    why: 'Page states researchers MUST SUPPLY neat chemical standards and isotopically labelled internal standards — the clearest statement of the need in the set. Director address only available decoded from an obfuscated link.' },
  { name: 'University of Colorado Anschutz — MS Metabolomics Shared Resource', source: 'https://medschool.cuanschutz.edu/corefacilities/ms-metabolomics/home', why: 'Addresses decoded from obfuscated links.' },
  { name: 'University of Iowa — Metabolomics Core Facility', source: 'https://diabetes.medicine.uiowa.edu/research/metabolomics-core-facility', why: 'Addresses decoded from obfuscated links.' },
  { name: 'University of Michigan — Metabolomics Core', source: 'https://medresearch.umich.edu/office-research/about-office-research/biomedical-research-core-facilities/metabolomics-core', why: 'No readable address published, though the page states extra charges may be necessary for purchasing project-specific isotope-labelled internal standards.' },
];

async function resolveCompany() {
  // Looked up, never hardcoded: a company id pasted from notes is the fabrication that costs a day.
  const r = await query(`SELECT id, name FROM companies WHERE lower(name) LIKE '%abiozen%' ORDER BY length(name) LIMIT 2`);
  if (!r.rows.length) throw new Error('no company matching "abiozen" in companies — refusing to guess an owner');
  if (r.rows.length > 1) throw new Error(`more than one company matches "abiozen": ${r.rows.map((x) => x.name).join(', ')} — name it explicitly before seeding`);
  return r.rows[0];
}

async function main() {
  if (process.env.NODE_ENV === 'production' && !ALLOW_PROD) {
    console.error('refusing: NODE_ENV=production and --i-mean-production was not passed.');
    console.error('Seeding commercial records into the live book is a business decision. Say it out loud.');
    process.exit(2);
  }

  const company = await resolveCompany();
  console.log(`company: ${company.name} (${company.id})`);
  console.log(`mode:    ${EXECUTE ? 'EXECUTE — writing' : 'DRY RUN — nothing is written'}\n`);

  let orgs = 0; let contacts = 0; let prospects = 0;

  for (const o of ORGS) {
    const orgId = id('ro', o.domain + '|' + o.name);
    const metadata = JSON.stringify({
      discovered_by: ACTOR,
      source_url: o.source,
      read_on: READ_ON,
      requirement_basis: o.basis,
      commercial_relevance: o.relevance,
      contacts: o.contacts.map((c) => ({ email: c.email, address_obtained: c.how, read_on: READ_ON, source_url: o.source })),
    });

    console.log(`${o.name}`);
    console.log(`  source ${o.source}  (${o.basis})`);

    if (EXECUTE) {
      await query(
        `INSERT INTO research_organizations (id, normalized_name, display_name, primary_domain, website_url, resolution_metadata, created_at, last_enriched_at)
         VALUES ($1,$2,$3,$4,$5,$6,NOW(),NOW())
         ON CONFLICT (id) DO UPDATE SET resolution_metadata = EXCLUDED.resolution_metadata, last_enriched_at = NOW()`,
        [orgId, slug(o.name), o.name, o.domain, `https://${o.domain}`, metadata],
      );
    }
    orgs += 1;

    for (const c of o.contacts) {
      const contactId = id('rc', c.email.toLowerCase());
      const [first, ...rest] = c.name.split(' ');
      console.log(`    ${c.name} <${c.email}>  ${c.how}  role=${c.role}`);

      if (EXECUTE) {
        await query(
          `INSERT INTO research_contacts (id, organization_id, full_name, first_name, last_name, title, email, email_status, role_category, enriched_at, created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'unverified',$8,NOW(),NOW())
           ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, organization_id = EXCLUDED.organization_id, enriched_at = NOW()`,
          [contactId, orgId, c.name, first, rest.join(' ') || null, c.title, c.email, c.role],
        );

        // Ownership goes through the scoped accessor, never a query written here. Two reasons, and
        // the second is the one that bites: company scoping lives in one file so a predicate
        // cannot be forgotten at a call site, and claimProspect's id is RANDOM by design — a
        // derived `rp-<company>-<contact>` collides with the released row on the primary key the
        // moment a prospect is re-acquired. Idempotence comes from the partial unique index.
        // This script's first draft wrote the INSERT inline with a derived id, and
        // check-office-scope-discipline.js refused it, which is what that gate is for.
        await SCOPE.claimProspect({ companyId: company.id }, {
          contactId,
          organizationId: orgId,
          studyId: null,          // did not come from a clinical study; the column is nullable for exactly this
          ownershipBasis: 'discovery_run',
          establishedBy: ACTOR,
          note: `First-20 institutional pilot. ${o.relevance}`,
        });
      }
      contacts += 1; prospects += 1;
    }
    console.log('');
  }

  console.log(`HELD — evidence good, address not published in readable text (${HELD.length}):`);
  for (const h of HELD) console.log(`  ${h.name}\n    ${h.why}`);

  console.log(`\n${EXECUTE ? 'wrote' : 'would write'}: ${orgs} organizations, ${contacts} contacts, ${prospects} prospect ownership rows`);
  console.log('drafts are NOT written — research_outreach requires a study_id these prospects do not have. See the header.');
  if (!EXECUTE) console.log('\nnothing was written. re-run with --execute');
}

main().then(() => process.exit(0)).catch((e) => { console.error(`FAILED: ${e.message}`); process.exit(1); });
