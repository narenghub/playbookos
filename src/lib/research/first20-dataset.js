'use strict';

// ── THE FIRST-20 INSTITUTIONAL PROSPECTS ────────────────────────────────────
//
// Fourteen US institutional research core facilities and cancer-centre analytical cores, found on
// 2026-12-13 by reading each institution's own published pages.
//
// ── THE REQUIREMENT BASIS, CORRECTED 2026-12-13 ─────────────────────────────
//
// This said "Nine state a standards-supply requirement on the page itself", and nine rows carried
// one code, `stated_on_source_page`. Re-checking the live pages while building the automated
// detector showed that code was covering two different claims of different strength:
//
//   requirement_stated_on_page (4) — the page states the CUSTOMER supplies or pays for standards.
//     UMass Chan: "require our customers to provide standards". Van Andel: researchers must supply
//     their own. Mount Sinai: method development uses researcher-provided standards. Michigan:
//     extra charges may be necessary for purchasing project-specific labelled internal standards.
//     This is a published purchasing requirement and is the thesis the sweep was built on.
//
//   standards_use_stated_on_page (5) — the page states standards are USED in its methods, and says
//     nothing about who supplies them. UNC: "heavy labeled metabolites/lipids are used as internal
//     standards for normalization and/or quantification". Iowa, Penn, Columbia, WashU are the same
//     shape. A core that consumes labelled standards is commercially relevant — it is buying them
//     from somebody — but that is an inference about procurement, not a published requirement.
//
// Both are real signals. Only one is a published requirement, and the stronger label had been
// applied to both. The per-organisation `relevance` text was accurate throughout and nothing
// outbound ever misrepresented a page; what was wrong was the summary and the code, which is
// exactly the kind of overclaim that survives because the detail underneath it is right.
//
// Four are inferred from the published service list; one is segment fit only and is labelled as the
// first to drop.
//
// Every organisation carries the URL it came from, the day it was read, how each address was
// obtained, the requirement basis and the commercial relevance. A prospect whose source nobody can
// re-check is a prospect nobody can correct.
//
// ── WHY FIVE GOOD PROSPECTS ARE NOT IN THE SEND LIST ────────────────────────
//
// Van Andel states outright that researchers must supply their own neat chemical standards and
// isotopically labelled internal standards — the clearest statement of the need in the whole sweep.
// Its address is only obtainable by decoding an obfuscated link. A decoded address is a good guess,
// not something the institution published, and seeding it as a contact would make it indistinguishable
// from the fourteen that were published in plain text. So those rows carry `sendable: false` and no
// draft, and the reason travels with them.
//
// ── THE CONTACT COUNT, AND THE THREE I CANNOT ACCOUNT FOR ───────────────────
//
// Owner directive 2026-12-13 item 3: "Explain the disposition of the remaining seven previously
// identified contacts."
//
// My own discovery report said 23. This file holds 20, and they divide as:
//
//   16  WRITTEN by the import — the institution published the address in plain text on the page
//   10  of those 16 are the campaign recipients, one per sendable organisation
//    4  WITHHELD and not written — no published address:
//         Van Andel Institute        decoded_from_obfuscated_link_NOT_SEEDED
//         University of Colorado Anschutz, University of Iowa, University of Michigan
//                                    not_published_no_readable_address
//    3  UNRECONCILED
//
// The four are the interesting ones and they are a deliberate loss. Van Andel states outright that
// researchers must supply their own neat chemical standards and isotopically labelled internal
// standards — the clearest statement of the need in the entire sweep — and its address is obtainable
// only by decoding an obfuscated link. A decoded address is a good guess, not something the
// institution published. Seeding it would make it indistinguishable from the sixteen that were
// published in plain text, and the distinction is the only thing that makes any of them defensible.
//
// The three are an honest gap. The working file that produced the figure 23 is gone from the
// scratchpad, so I cannot reconstruct which contacts they were or why they fell out. The likeliest
// explanation is that they were dropped for having no published address, which would make them four
// more of the withheld kind — but that is a reconstruction, not a record, and three contacts are not
// worth inventing to make a total agree. They are recorded here as unreconciled rather than
// quietly absorbed into the arithmetic.
//
// first20-dataset.test.js asserts this division, so the numbers in this comment cannot drift from
// the rows beneath it — which is exactly how the basis overclaim below survived as long as it did.

// ── POSITIONING ─────────────────────────────────────────────────────────────
//
// Every draft positions Abiozen as a US-based scientific sourcing, research chemical and custom
// synthesis solutions provider, and claims nothing about available inventory, domestic
// manufacturing, validated analytical testing or turnaround. By this codebase's own rule a catalog
// listing is indicative and a supplier quotation satisfies neither a capability nor a certification
// requirement (src/lib/office/capability-kinds.js), so a first email asks rather than asserts.
//
// Bodies are 70–100 words with one commercial question; first20-dataset.test.js asserts both rather
// than trusting that they were written that way.

const READ_ON = '2026-12-13';

// Appended to every draft. Chicago, not Buffalo Grove: Buffalo Grove is the laboratory in
// development and putting it on outbound mail implies an operational facility. Reply-STOP rather
// than a link because there is no unsubscribe endpoint, and campaign.js writes an unsubscribe as a
// suppression that spans campaigns — so the permanence sentence is true rather than decorative.
const FOOTER = [
  'Abiozen LLC · 155 N Michigan Ave, Suite 334, Chicago, IL 60601 · abiozen.com',
  'Reply STOP and I will remove you; that suppression is permanent and applies to every future campaign.',
].join('\n');

const ORGS = [
  {
    key: 'umass-chan-metabolomics',
    name: 'UMass Chan Medical School — Metabolomics Core',
    domain: 'umassmed.edu',
    city: 'Worcester, MA',
    source: 'https://www.umassmed.edu/metabolomics/services-and-rates/',
    basis: 'requirement_stated_on_page',
    relevance: 'Rate page requires customers to provide standards and states additional isotopically labelled internal standards are also required. Serves for-profit companies as well as academics.',
    tier: 'A',
    contacts: [
      { name: 'Metabolomics Core', title: 'Core contact inbox', email: 'metabolomics@umassmed.edu', how: 'published_plaintext', role: 'other', sendable: true },
      { name: 'Caroline Chidley', title: 'Listed contact', email: 'caroline.chidley@umassmed.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: false },
    ],
    draft: {
      to: 'metabolomics@umassmed.edu',
      subject: 'Sourcing the labelled standards your quantitative service asks users to supply',
      body: `Your services and rates page notes that quantitative metabolomics requires customers to provide standards, and that additional isotopically labelled internal standards are needed beyond the core's own mix. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider working across research chemicals, building blocks and labelled compounds. I would rather understand the gap than send a catalogue, so one question.

Which analytes do your users most often fail to source a labelled internal standard for?

Naren B, Director, Abiozen LLC`,
    },
  },
  {
    key: 'mount-sinai-metabolomics',
    name: "Icahn School of Medicine at Mount Sinai — Metabolomics Dean's CoRE",
    domain: 'mssm.edu',
    city: 'New York, NY',
    source: 'https://icahn.mssm.edu/research/resources/deans-cores/metabolomics',
    basis: 'requirement_stated_on_page',
    relevance: 'Page states absolute quantitation requires isotopically labelled internal standards, and that method development uses researcher-provided standards.',
    tier: 'A',
    contacts: [
      { name: 'Daniel Puleston', title: 'Scientific Director', email: 'daniel.puleston@mssm.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true },
      { name: 'Mirela Berisa', title: 'Operations Director', email: 'mirela.berisa@mssm.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: false },
    ],
    draft: {
      to: 'daniel.puleston@mssm.edu',
      subject: 'Where your users get stuck sourcing labelled internal standards',
      body: `Dear Dr Puleston,

The CoRE's page states that absolute quantitation requires isotopically labelled internal standards, and that method development runs on researcher-provided standards. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider covering research chemicals, building blocks and labelled compounds. Rather than describe our lines, I would rather hear where the bottleneck actually sits.

Which analyte class gives your investigators the most trouble when they have to source a labelled standard themselves?

Naren B, Director, Abiozen LLC`,
    },
  },
  {
    key: 'penn-metabolomics',
    name: 'University of Pennsylvania — Penn Metabolomics Core',
    domain: 'upenn.edu',
    city: 'Philadelphia, PA',
    source: 'https://www.med.upenn.edu/cvi/metabolomics-core.html',
    basis: 'standards_use_stated_on_page',
    relevance: 'Runs 13C isotopic tracing and targeted quantitation by addition of isotopically labelled internal standards; sells custom LC/MS method development in three tiers.',
    tier: 'A',
    contacts: [
      { name: 'Chris Petucci', title: 'Director', email: 'Christopher.Petucci@pennmedicine.upenn.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true },
      { name: 'Clarissa Shoffler', title: 'Research Specialist', email: 'Clarissa.Shoffler@Pennmedicine.upenn.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: false },
    ],
    draft: {
      to: 'Christopher.Petucci@pennmedicine.upenn.edu',
      subject: 'Labelled standards for your tier-three method development',
      body: `Dear Dr Petucci,

Your core runs 13C isotopic tracing and targeted quantitation using isotopically labelled internal standards, and sells custom LC/MS method development in three tiers. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider working across research chemicals, building blocks and labelled compounds. I am trying to learn where sourcing genuinely constrains that work rather than assuming it does.

When a tier-three method needs a labelled standard nobody lists, what do you currently do?

Naren B, Director, Abiozen LLC`,
    },
  },
  {
    key: 'wustl-drc-mass-spec',
    name: 'Washington University in St. Louis — DRC Mass Spectrometry Core',
    domain: 'wustl.edu',
    city: 'St. Louis, MO',
    source: 'https://diabetesresearchcenter.wustl.edu/items/mass-spectrometry-core/',
    basis: 'standards_use_stated_on_page',
    relevance: 'Lists validated assay development including FDA-compliant assays, and stable isotope-labelled tracers for flux analysis. The page itself directs metabolomics enquiries to Dr Jiang by name.',
    tier: 'A',
    contacts: [
      { name: 'Xuntian Jiang', title: 'Associate Director, Metabolomics', email: 'jiangxuntian@wustl.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true },
      { name: 'M. Ben Major', title: 'Core Director', email: 'bmajor@wustl.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: false },
    ],
    draft: {
      to: 'jiangxuntian@wustl.edu',
      subject: 'Sourcing labelled standards for your assay development work',
      body: `Dear Dr Jiang,

Your core's page lists validated assay development and stable isotope-labelled tracers for flux analysis, and directs metabolomics enquiries to you by name, which is why this is not going to a general inbox. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider across research chemicals, building blocks and labelled compounds. I would rather ask than assert.

For your assay development, is sourcing a suitable labelled internal standard a real constraint or a solved problem?

Naren B, Director, Abiozen LLC`,
    },
  },
  {
    key: 'columbia-biomarkers',
    name: 'Columbia University Irving Medical Center — Biomarkers Core Laboratory',
    domain: 'columbia.edu',
    city: 'New York, NY',
    source: 'https://irvinginstitute.columbia.edu/services/targeted-metabolomics',
    basis: 'standards_use_stated_on_page',
    relevance: 'Page states quantitation uses stable isotope labelled internal standards (13C, 2H) and external reference standards, and offers custom method development and validation.',
    tier: 'A',
    contacts: [
      { name: 'Renu Nandakumar', title: 'BCL Director', email: 'rn2374@cumc.columbia.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true },
    ],
    draft: {
      to: 'rn2374@cumc.columbia.edu',
      subject: 'Standards sourcing for your custom method development',
      body: `Dear Dr Nandakumar,

The Biomarkers Core page states that quantitation uses stable isotope-labelled internal standards alongside external reference standards, and that you develop and validate custom methods for metabolites of interest. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider working across research chemicals, building blocks and labelled compounds. One question rather than a capability list.

When a custom method needs a standard that is not commercially listed, how do you handle it today?

Naren B, Director, Abiozen LLC`,
    },
  },
  {
    key: 'einstein-stable-isotope',
    name: 'Albert Einstein College of Medicine — Stable Isotope and Metabolomics Core',
    domain: 'einsteinmed.edu',
    city: 'Bronx, NY',
    source: 'https://einsteinmed.edu/research/shared-facilities/cores/stable-isotope-and-metabolomics',
    basis: 'inferred_from_published_services',
    relevance: 'Core is named for stable isotopes and runs stable isotope substrate flux dynamics plus metabolite quantification. Requirement inferred from published services, not stated.',
    tier: 'B',
    contacts: [
      { name: 'Irwin Kurland', title: 'Director', email: 'irwin.kurland@einsteinmed.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true },
      { name: 'Yunping Qiu', title: 'Operations Manager', email: 'yunping.qiu@einsteinmed.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: false },
    ],
    draft: {
      to: 'irwin.kurland@einsteinmed.edu',
      subject: 'Sourcing tracers and labelled standards for substrate flux work',
      body: `Dear Dr Kurland,

Your core is named for stable isotopes and runs substrate flux dynamics alongside metabolite quantification, which is why I am writing to you rather than a general metabolomics address. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider working across research chemicals, building blocks and labelled compounds. I would rather learn where sourcing actually bites than describe our lines.

Which labelled substrates or standards are hardest for your group to obtain when a study calls for them?

Naren B, Director, Abiozen LLC`,
    },
  },
  {
    key: 'mayo-metabolomics',
    name: 'Mayo Clinic — Metabolomics Core',
    domain: 'mayo.edu',
    city: 'Rochester, MN',
    source: 'https://www.mayo.edu/research/core-resources/metabolomics-core/overview',
    basis: 'inferred_from_published_services',
    relevance: 'Fee-for-service core offering targeted metabolomics and isotope ratio measurements. Requirement inferred from published services, not stated.',
    tier: 'B',
    contacts: [
      { name: 'Ian R. Lanza', title: 'Director', email: 'lanza.ian@mayo.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true },
      { name: 'Mai T. Petterson', title: 'Manager', email: 'petterson.xuanmai@mayo.edu', how: 'published_plaintext', role: 'other', sendable: false },
    ],
    draft: {
      to: 'lanza.ian@mayo.edu',
      subject: 'Standards sourcing for targeted and isotope ratio work',
      body: `Dear Dr Lanza,

Your core runs targeted metabolomics and isotope ratio measurements on a fee-for-service basis, which usually means sourcing reference material for whatever an investigator brings. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider working across research chemicals, building blocks and labelled compounds. I am not writing with a catalogue, and would rather hear whether this is a constraint at all.

Does sourcing reference or labelled standards slow any of your targeted work, or is it already solved?

Naren B, Director, Abiozen LLC`,
    },
  },
  {
    key: 'iu-cpac',
    name: 'Indiana University Simon Comprehensive Cancer Center — Clinical Pharmacology Analytical Core',
    domain: 'iu.edu',
    city: 'Indianapolis, IN',
    source: 'https://cancer.iu.edu/research-trials/facilities/cpac/index.php',
    basis: 'inferred_from_published_services',
    relevance: 'Develops UPLC-MS/MS methods quantifying small-molecule drugs, metabolites and new chemical entities, and performs drug purity verification. Requirement inferred, not stated.',
    tier: 'B',
    contacts: [
      { name: 'Xiaomei Zheng', title: 'Core Manager', email: 'zhengx@iu.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true },
    ],
    draft: {
      to: 'zhengx@iu.edu',
      subject: 'Reference material for your new chemical entity quantitation',
      body: `Dear Ms Zheng,

Your core develops UPLC-MS/MS methods quantifying small-molecule drugs, metabolites and new chemical entities. Methods for a new chemical entity usually need reference material that no catalogue lists yet, which is the part I am writing about. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider working across research chemicals, building blocks, intermediates and labelled compounds.

When a method needs reference material for a compound nobody sells, how does your core currently obtain it?

Naren B, Director, Abiozen LLC`,
    },
  },
  {
    key: 'unc-map-core',
    name: 'UNC Chapel Hill — Metabolomics and Proteomics Core',
    domain: 'unc.edu',
    city: 'Chapel Hill, NC',
    source: 'https://www.med.unc.edu/corefacilities/find-a-core-facility/metabolomics-and-proteomics/',
    basis: 'standards_use_stated_on_page',
    relevance: 'MAP Core states heavy-labelled metabolites and lipids are used as internal standards for normalisation and quantification. Generic inbox only; no named staff published on that page.',
    tier: 'C',
    contacts: [
      { name: 'Office of Research Technologies', title: 'Core facilities routing inbox — no named staff published', email: 'corefacilities@med.unc.edu', how: 'published_plaintext_generic_inbox', role: 'other', sendable: true },
    ],
    draft: {
      to: 'corefacilities@med.unc.edu',
      subject: 'Sourcing heavy-labelled standards for the MAP Core',
      body: `Hello,

Your core facilities listing notes that the Metabolomics and Proteomics Core uses heavy-labelled metabolites and lipids as internal standards for normalisation and quantification. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider working across research chemicals, building blocks and labelled compounds. If this reaches a routing inbox, I would be grateful if it went to whoever handles standards procurement for that core.

Which labelled standards does the MAP Core find hardest to source when a project needs one?

Naren B, Director, Abiozen LLC`,
    },
  },
  {
    key: 'broad-metabolomics',
    name: 'Broad Institute of MIT and Harvard — Metabolomics Platform',
    domain: 'broadinstitute.org',
    city: 'Cambridge, MA',
    source: 'https://metabolomics.broadinstitute.org/contact',
    basis: 'segment_fit_only',
    relevance: 'Major metabolomics platform. Weakest evidence in the set: no standards policy and no named staff published on the contact page. First to drop if the list is trimmed.',
    tier: 'C',
    contacts: [
      { name: 'Metabolomics Platform', title: 'Platform inbox — no named staff on contact page', email: 'MetabolomicsInfo@broadinstitute.org', how: 'published_plaintext_generic_inbox', role: 'other', sendable: true },
    ],
    draft: {
      to: 'MetabolomicsInfo@broadinstitute.org',
      subject: 'Whether standards sourcing is a constraint for the platform',
      body: `Hello,

I am writing to the platform inbox because your contact page lists no named staff, so please redirect this if it has landed in the wrong place. Abiozen is a US-based scientific sourcing and custom synthesis solutions provider working across research chemicals, building blocks, intermediates and labelled compounds, including compounds made to order when a catalogue does not carry them.

Is sourcing reference or labelled standards a constraint for the platform's work, or is that already well covered?

Naren B, Director, Abiozen LLC`,
    },
  },

  // ── HELD: evidence good, address not published in readable text ──────────
  {
    key: 'van-andel-mass-spec',
    name: 'Van Andel Institute — Mass Spectrometry Core',
    domain: 'vai.org',
    city: 'Grand Rapids, MI',
    source: 'https://massspec.vai.org/',
    basis: 'requirement_stated_on_page',
    relevance: 'Strongest evidence in the whole sweep: the page states that for targeted absolute quantitation, researchers MUST SUPPLY the neat chemical standards and the isotopically labelled internal standards. Held only because the address is not published in readable text.',
    tier: 'HELD',
    contacts: [
      { name: 'Ryan Sheldon', title: 'Director, Mass Spectrometry Core', email: null, how: 'decoded_from_obfuscated_link_NOT_SEEDED', role: 'rd_cmc', sendable: false },
    ],
  },
  {
    key: 'cu-anschutz-ms-metabolomics',
    name: 'University of Colorado Anschutz — MS Metabolomics Shared Resource Facility',
    domain: 'cuanschutz.edu',
    city: 'Aurora, CO',
    source: 'https://medschool.cuanschutz.edu/corefacilities/ms-metabolomics/home',
    basis: 'inferred_from_published_services',
    relevance: 'Offers in vitro and in vivo stable isotope tracing and absolute quantitation. Addresses available only decoded from obfuscated links.',
    tier: 'HELD',
    contacts: [
      { name: "Angelo D'Alessandro", title: 'Facility Director', email: null, how: 'decoded_from_obfuscated_link_NOT_SEEDED', role: 'rd_cmc', sendable: false },
    ],
  },
  {
    key: 'iowa-metabolomics',
    name: 'University of Iowa — Metabolomics Core Facility',
    domain: 'uiowa.edu',
    city: 'Iowa City, IA',
    source: 'https://diabetes.medicine.uiowa.edu/research/metabolomics-core-facility',
    basis: 'standards_use_stated_on_page',
    relevance: 'Runs LC-MS isotope tracing and states the core uses isotopically labelled standards during extraction. Addresses available only decoded from obfuscated links.',
    tier: 'HELD',
    contacts: [
      { name: 'Eric Taylor', title: 'Director', email: null, how: 'decoded_from_obfuscated_link_NOT_SEEDED', role: 'rd_cmc', sendable: false },
    ],
  },
  {
    key: 'michigan-metabolomics',
    name: 'University of Michigan — Metabolomics Core',
    domain: 'umich.edu',
    city: 'Ann Arbor, MI',
    source: 'https://medresearch.umich.edu/office-research/about-office-research/biomedical-research-core-facilities/metabolomics-core',
    basis: 'requirement_stated_on_page',
    relevance: 'Page states extra charges may be necessary for purchasing project-specific isotope-labelled internal standards, and runs 13C isotope flux analysis. No readable address published at all.',
    tier: 'HELD',
    contacts: [
      { name: 'Maureen Kachman', title: 'Director', email: null, how: 'not_published_no_readable_address', role: 'rd_cmc', sendable: false },
    ],
  },
];

// Rejected on inspection rather than padded into the list: a search hit is not a qualified prospect.
const REJECTED = [
  {
    name: 'TTUHSC — North Texas Clinical Pharmacology Cancer Core',
    source: 'https://ttuhsc.edu/pharmacy/research/ntcpcc.aspx',
    why: 'No named contact, no services described, and a notice that the site is being redesigned.',
  },
];

const CAMPAIGN = Object.freeze({
  name: 'Abiozen First-20 institutional outreach pilot',
  maxTotal: 20,
  maxPerDay: 5,
  // One touch per recipient, no automatic follow-up (founder directive 2026-12-13 §4). This said 2.
  maxTouchesPerRecipient: 1,
  durationDays: 14,
  senderName: 'Naren B',
  senderTitle: 'Director',
});

const sendable = () => ORGS.filter((o) => o.draft && o.contacts.some((c) => c.sendable));
const heldOrgs = () => ORGS.filter((o) => o.tier === 'HELD');
const seedableContacts = () => ORGS.flatMap((o) => o.contacts.filter((c) => c.email).map((c) => ({ ...c, orgKey: o.key })));

module.exports = { ORGS, REJECTED, CAMPAIGN, FOOTER, READ_ON, sendable, heldOrgs, seedableContacts };
