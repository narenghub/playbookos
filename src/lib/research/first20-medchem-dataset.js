'use strict';
// ── THE FIRST-20 MEDICINAL-CHEMISTRY AND DRUG-DISCOVERY PROSPECTS ────────────
//
// Founder directive 2026-12-13 ("Final Release and Activation Readiness") §1 and §4: the initial
// institutional campaign uses the medicinal-chemistry and drug-discovery list; the metabolomics list
// in first20-dataset.js is preserved for a later campaign. Same shape as that module, imported by the
// same importFirst20 with { dataset: 'medchem' } — one import, one campaign path, no second system.
//
// ── WHAT "SENDABLE" MEANS HERE ──────────────────────────────────────────────
//
// A contact is sendable only if its address was re-read on the institution's own page (or a
// document the institution published) on READ_ON. Five addresses came from an earlier session and
// could not be re-found on a page today; they keep their address for the record, are NOT sendable,
// and their organisation carries `pendingDraft` (written, reviewed, never imported) instead of
// `draft`. Pace takes enquiries only through a web form, so it has no address at all.
//
// ── PROGRAM CONTACTS ARE NOT PURCHASING CONTACTS ────────────────────────────
//
// role 'rd_cmc' = a scientific program or core lead (who would sponsor Abiozen into the supplier
// system); role 'procurement' = someone who buys. Only the UIUC School of Chemical Sciences
// Storeroom is a purchasing contact. University procurement is buyer-initiated, so a program lead's
// reply is the route to the supplier portal, not a purchase.
//
// ── DRAFT RULES (asserted in first20-medchem-dataset.test.js) ───────────────
//
// 70–100 words, exactly one question, the approved positioning sentence, no availability, stock,
// grade, purity, certification, turnaround or price claim, each draft written to that recipient's
// actual program, signed by the founder's preferred commercial signatory. The signature in the body
// is text; the authenticated signatory on the approval is still whoever releases it.
const READ_ON = '2026-12-13';

const { FOOTER } = require('./first20-dataset');

// Director, not CEO. The founder's business card says Director and his standing instruction is
// that outreach signatures match the card rather than the CEO title. Confirmed 2026-12-15 for
// this campaign. SIGN is interpolated into every draft body at definition time, so changing it
// here changes every draft; stored drafts are corrected by a re-import, whose insert is
// ON CONFLICT (contact_id) DO UPDATE SET subject, body.
const SIGN = 'Naren Boda, Director, Abiozen LLC';
const POSITION = 'Abiozen is a US-based scientific sourcing and custom synthesis solutions provider';

const ORGS = [
  {
    key: 'northwestern-cmidd',
    name: 'Northwestern University — Center for Molecular Innovation and Drug Discovery / NewCures',
    domain: 'northwestern.edu', city: 'Evanston, IL',
    source: 'https://boschem.eu/bos2022/wp-content/uploads/sites/4/2017/08/ScheidtCV.pdf',
    basis: 'program_scope_from_source',
    relevance: 'Scheidt lab discovers catalytic reactions that create new building blocks; leads drug-discovery chemistry at CMIDD and the NewCures accelerator.',
    tier: 'A',
    contacts: [{ name: 'Karl Scheidt', title: 'Professor of Chemistry and Pharmacology; CMIDD', email: 'scheidt@northwestern.edu', how: 'third_party_conference_cv', role: 'rd_cmc', sendable: false }],
    draft: {
      to: 'scheidt@northwestern.edu',
      subject: 'Scarce building blocks for NewCures chemistry',
      body: `Dear Professor Scheidt,
Your group's catalytic methods keep producing building blocks that are not on any vendor's shelf, and NewCures pushes those chemotypes toward real programs. ${POSITION}, nearby in Chicago. When a route needs an unusual intermediate or a resynthesis at larger scale, we locate or arrange it and quote with documentation stated plainly.
When a NewCures project stalls on one hard-to-obtain intermediate, who in your group usually tracks it down?
${SIGN}`,
    },
  },
  {
    key: 'uic-uicentre',
    name: 'University of Illinois Chicago — UICentre',
    domain: 'uic.edu', city: 'Chicago, IL',
    source: 'https://chem.uic.edu/profiles/carlier-paul',
    basis: 'program_scope_from_source',
    relevance: 'Campus-wide drug-discovery enterprise; Carlier runs NIH-funded antimalarial medicinal chemistry.',
    tier: 'A',
    contacts: [{ name: 'Paul Carlier', title: 'Director, UICentre', email: 'pcarlier@uic.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'pcarlier@uic.edu',
      subject: 'A Chicago sourcing partner for UICentre projects',
      body: `Dear Professor Carlier,
UICentre brings medicinal chemistry, screening and translational work across the campus under one roof, and your own antimalarial programs depend on analog series that move quickly. ${POSITION}, based on Michigan Avenue. We locate scarce intermediates and building blocks, coordinate custom synthesis, and register through the University of Illinois supplier process when a group asks.
Would a short note on how UICentre investigators prefer to engage outside suppliers be useful to you?
${SIGN}`,
    },
  },
  {
    key: 'uchicago-ccbt',
    name: 'University of Chicago — Center for Chemical Biology and Therapeutics',
    domain: 'uchicago.edu', city: 'Chicago, IL',
    source: 'https://ccbt.bsd.uchicago.edu/?p=186',
    basis: 'program_scope_from_source',
    relevance: 'Center with in-house medicinal chemistry staff scientists; published center inbox.',
    tier: 'A',
    contacts: [{ name: 'CCBT', title: 'Center contact inbox', email: 'ccbt@uchicago.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'ccbt@uchicago.edu',
      subject: 'Supporting CCBT medicinal chemistry with scarce intermediates',
      body: `Dear CCBT team,
The Center's medicinal chemistry staff move compounds from assay hits toward therapeutic leads, which usually means sourcing intermediates nobody stocks. ${POSITION}, here in Chicago. We locate hard-to-find building blocks, arrange custom synthesis through partners, and quote each request with documentation stated plainly, registering through PaymentWorks where a lab needs it.
Could you point me to the person at CCBT who handles external chemistry sourcing for the Center's projects?
${SIGN}`,
    },
  },
  {
    key: 'pace-life-sciences',
    name: 'Pace Life Sciences — small-molecule analytical development',
    domain: 'pacelabs.com', city: 'Oakdale, MN',
    source: 'https://www.pacelabs.com/company/lab-results/oakdale/',
    basis: 'segment_fit_only',
    relevance: 'Commercial CRO; enquiries only through a web form, so there is no address to import.',
    tier: 'HELD',
    held_reason: 'web_form_only',
    contacts: [{ name: 'Pace Life Sciences', title: 'Web contact form', email: null, how: 'web_form_only', role: 'other', sendable: false }],
    // Pasted into Pace's web form by a person, never imported or sent by the application.
    pendingDraft: {
      to: null,
      subject: 'Sourcing reference materials and intermediates for analytical projects',
      body: `Dear Pace Life Sciences team,
Your Oakdale laboratory runs API, excipient and reference-standard programs for pharmaceutical clients, and some of that work needs an impurity, intermediate or reference compound that no catalog lists. ${POSITION}. We locate scarce compounds and coordinate custom synthesis through partner laboratories, quoting each request with documentation stated plainly and setting up as a supplier where your purchasing team requires it.
Who at Pace handles sourcing of non-catalog reference materials?
${SIGN}`,
    },
  },
  {
    key: 'uw-madison-mcc',
    name: 'University of Wisconsin–Madison — Medicinal Chemistry Center',
    domain: 'wisc.edu', city: 'Madison, WI',
    source: 'https://resources.research.wisc.edu/Core/Details/147',
    basis: 'program_scope_from_source',
    relevance: 'Core focused on design and synthesis of novel small-molecule therapeutics; Tang listed as primary contact.',
    tier: 'A',
    contacts: [{ name: 'Weiping Tang', title: 'Director, Medicinal Chemistry Center', email: 'weiping.tang@wisc.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'weiping.tang@wisc.edu',
      subject: 'Linkers and ligands for MCC degrader programs',
      body: `Dear Professor Tang,
The Medicinal Chemistry Center designs and synthesizes small-molecule therapeutics, and your degrader work needs E3 ligands, linkers and analogs in a steady supply. ${POSITION}. We locate scarce building blocks and intermediates, arrange custom synthesis at the scale a series needs, and state documentation plainly in every quotation, registering through ShopUW+ when a group asks.
Which class of degrader building block is currently hardest for the Center to obtain?
${SIGN}`,
    },
  },
  {
    key: 'umich-drug-discovery',
    name: 'University of Michigan — Michigan Drug Discovery',
    domain: 'umich.edu', city: 'Ann Arbor, MI',
    source: 'https://drugdiscovery.umich.edu/research/partner-with-us',
    basis: 'program_scope_from_source',
    relevance: 'University-wide program that coordinates drug-discovery resources from hit-to-lead through preclinical; published partner inbox.',
    tier: 'A',
    contacts: [{ name: 'Michigan Drug Discovery', title: 'Program inbox (project manager)', email: 'drugdiscovery@umich.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'drugdiscovery@umich.edu',
      subject: 'An outside sourcing resource for hit-to-lead projects',
      body: `Dear Michigan Drug Discovery team,
Your roadmap guides faculty projects from screening through lead optimization, and that middle stretch is where scarce intermediates and analog building blocks slow a team down. ${POSITION}. We locate hard-to-find materials, arrange custom synthesis through partner laboratories, and quote each request with documentation stated plainly.
Do you keep a list of external chemistry resources for the faculty teams you support?
${SIGN}`,
    },
  },
  {
    key: 'uiuc-scs-storeroom',
    name: 'University of Illinois Urbana-Champaign — School of Chemical Sciences Storeroom',
    domain: 'illinois.edu', city: 'Urbana, IL',
    source: 'https://scs.illinois.edu/storeroom',
    basis: 'purchasing_function_on_page',
    relevance: 'The School of Chemical Sciences storeroom procures, stocks and distributes chemicals and solvents to SCS laboratories. A purchasing contact, not a program contact.',
    tier: 'A',
    contacts: [{ name: 'SCS Storeroom', title: 'Storeroom general inquiries', email: 'scs-storeroom@illinois.edu', how: 'published_plaintext', role: 'procurement', sendable: true }],
    draft: {
      to: 'scs-storeroom@illinois.edu',
      subject: 'Adding a source for hard-to-find research chemicals',
      body: `Dear SCS Storeroom team,
Your storeroom supplies the School of Chemical Sciences laboratories, and some requests are for research chemicals the usual distributors do not carry. ${POSITION}, based in Chicago. We locate scarce building blocks and reagents, quote each request with documentation stated plainly, and can complete University of Illinois vendor setup if that helps.
What is the right way for a new supplier to be considered for special-order requests?
${SIGN}`,
    },
  },
  {
    key: 'umn-itdd',
    name: 'University of Minnesota — Institute for Therapeutics Discovery and Development',
    domain: 'umn.edu', city: 'Minneapolis, MN',
    source: 'https://molpharm.aspetjournals.org/content/101/1/56/tab-article-info',
    basis: 'program_scope_from_source',
    relevance: 'Translational drug-discovery institute; Georg is Director. Correspondence address published by the journal.',
    tier: 'A',
    contacts: [{ name: 'Gunda I. Georg', title: 'Director, ITDD', email: 'georg@umn.edu', how: 'third_party_journal_author_info', role: 'rd_cmc', sendable: false }],
    draft: {
      to: 'georg@umn.edu',
      subject: 'Intermediates for ITDD translational chemistry',
      body: `Dear Professor Georg,
ITDD carries academic discoveries toward the clinic, from your own contraceptive and oncology programs to collaborators across the University. ${POSITION}. We locate scarce intermediates and building blocks and coordinate custom synthesis through partner laboratories, quoting each request with documentation stated plainly and registering through University purchasing when a group asks.
Is there someone at ITDD who coordinates external chemistry sourcing whom I should contact instead?
${SIGN}`,
    },
  },
  {
    key: 'purdue-pidd',
    name: 'Purdue University — Institute for Drug Discovery',
    domain: 'purdue.edu', city: 'West Lafayette, IN',
    source: 'https://purdue.edu/discoverypark/drug-discovery/book/index.php',
    basis: 'program_scope_from_source',
    relevance: 'Institute housing screening, chemical genomics, NMR and mass spectrometry facilities.',
    tier: 'HELD',
    held_reason: 'address_not_reconfirmed_on_read_on',
    contacts: [{ name: 'Karson Putt', title: 'Managing Director (earlier session)', email: 'puttk@purdue.edu', how: 'earlier_session_not_reconfirmed', role: 'rd_cmc', sendable: false }],
    pendingDraft: {
      to: 'puttk@purdue.edu',
      subject: 'Building blocks for Institute for Drug Discovery projects',
      body: `Dear Dr Putt,
The Institute for Drug Discovery brings screening, chemical genomics and structural tools together in one building, which means many projects reach hit-to-lead and then need analogs nobody stocks. ${POSITION}. We locate scarce building blocks and intermediates, coordinate custom synthesis through partner laboratories, and quote each request with documentation stated plainly, registering through PaymentWorks when needed.
Who at the Institute coordinates outside chemistry sourcing for member projects?
${SIGN}`,
    },
  },
  {
    key: 'washu-cdd',
    name: 'Washington University in St. Louis — Center for Drug Discovery',
    domain: 'wustl.edu', city: 'St. Louis, MO',
    source: 'https://icts.wustl.edu/people/type/institution/washington-university-in-st-louis-wu/page/46/',
    basis: 'program_scope_from_source',
    relevance: 'Dolle directs the Center for Drug Discovery; drug discovery is the theme of his laboratory.',
    tier: 'A',
    contacts: [{ name: 'Roland E. Dolle', title: 'Director, Center for Drug Discovery', email: 'rdolle@wustl.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'rdolle@wustl.edu',
      subject: 'Sourcing support for Center for Drug Discovery chemistry',
      body: `Dear Dr Dolle,
The Center for Drug Discovery takes WashU targets into real medicinal chemistry, and lead optimization tends to stall on the one intermediate no catalog lists. ${POSITION}. We locate scarce building blocks, arrange custom synthesis through partner laboratories, and quote each request with documentation stated plainly, working through University supplier onboarding when a group asks.
When a Center project needs an unusual intermediate today, how is it usually obtained?
${SIGN}`,
    },
  },
  {
    key: 'osu-ddi',
    name: 'Ohio State University — Drug Discovery Shared Resource / Drug Development Institute',
    domain: 'osu.edu', city: 'Columbus, OH',
    source: 'https://busfin.osu.edu/buy-sell-travel/suppliers/doing-business-ohio-state',
    basis: 'segment_fit_only',
    relevance: 'Medicinal-chemistry shared resource. The contact address could not be re-found on an institutional page today.',
    tier: 'HELD',
    held_reason: 'address_not_reconfirmed_on_read_on',
    contacts: [{ name: 'Chad Bennett', title: 'Co-Director, Medicinal Chemistry (earlier session)', email: 'chad.bennett@osumc.edu', how: 'earlier_session_not_reconfirmed', role: 'rd_cmc', sendable: false }],
    pendingDraft: {
      to: 'chad.bennett@osumc.edu',
      subject: 'Intermediates for the Drug Discovery Shared Resource',
      body: `Dear Dr Bennett,
The Drug Discovery Shared Resource gives Ohio State investigators medicinal chemistry they could not staff alone, and those projects regularly need intermediates outside the usual catalogs. ${POSITION}. We locate scarce building blocks, coordinate custom synthesis through partner laboratories, and quote each request with documentation stated plainly, registering through Ohio State supplier onboarding when needed.
Which kinds of intermediates does your team most often have trouble sourcing?
${SIGN}`,
    },
  },
  {
    key: 'iu-cgcf',
    name: 'Indiana University School of Medicine — Chemical Genomics Core Facility',
    domain: 'iu.edu', city: 'Indianapolis, IN',
    source: 'https://medicine.iu.edu/research/support/service-cores/chemical-genomics',
    basis: 'program_scope_from_source',
    relevance: 'Core providing small-molecule design and synthesis, screening and analytical chemistry; contact named, address not shown on the page.',
    tier: 'HELD',
    held_reason: 'address_not_reconfirmed_on_read_on',
    contacts: [{ name: 'Alain Bopda Waffo', title: 'Director (earlier session address)', email: 'abopdaw@iu.edu', how: 'earlier_session_not_reconfirmed', role: 'rd_cmc', sendable: false }],
    pendingDraft: {
      to: 'abopdaw@iu.edu',
      subject: 'Building blocks for Chemical Genomics Core synthesis',
      body: `Dear Dr Waffo,
The Chemical Genomics Core offers small-molecule design and synthesis alongside screening, so its chemists regularly need building blocks and intermediates beyond the standard catalogs. ${POSITION}. We locate scarce materials, coordinate custom synthesis through partner laboratories, and quote each request with documentation stated plainly, registering through Indiana University procurement when a group asks.
Who in the Core handles sourcing for its synthesis projects?
${SIGN}`,
    },
  },
  {
    key: 'notre-dame-warren',
    name: 'University of Notre Dame — Warren Center for Drug Discovery',
    domain: 'nd.edu', city: 'Notre Dame, IN',
    source: 'https://chemistry.nd.edu/faculty/brian-blagg',
    basis: 'program_scope_from_source',
    relevance: 'Blagg directs the Warren Center, which runs a Chemical Synthesis and Drug Discovery Core.',
    tier: 'A',
    contacts: [{ name: 'Brian Blagg', title: 'Director, Warren Center for Drug Discovery and Development', email: 'bblagg@nd.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'bblagg@nd.edu',
      subject: 'Supporting Warren Center synthesis projects',
      body: `Dear Professor Blagg,
The Warren Center runs its own chemical synthesis and drug discovery core, and your Hsp90 programs show how quickly an analog campaign can outrun the catalogs. ${POSITION}. We locate scarce building blocks and intermediates, arrange custom synthesis through partner laboratories when a core is at capacity, and quote each request with documentation stated plainly.
When the synthesis core is at capacity, where do Warren Center projects usually turn?
${SIGN}`,
    },
  },
  {
    key: 'uiowa-pharmacy-research',
    name: 'University of Iowa College of Pharmacy — Research and Graduate Programs',
    domain: 'uiowa.edu', city: 'Iowa City, IA',
    source: 'https://pharmacy.uiowa.edu/research-administration',
    basis: 'segment_fit_only',
    relevance: 'Associate Dean for Research; a routing contact for medicinal and natural-products chemistry and screening groups rather than a core lead. Weaker fit.',
    tier: 'B',
    contacts: [{ name: 'David Roman', title: 'Associate Dean for Research and Graduate Programs', email: 'david-roman@uiowa.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'david-roman@uiowa.edu',
      subject: 'A sourcing resource for College of Pharmacy research groups',
      body: `Dear Dr Roman,
The College's medicinal and natural-products chemistry and screening groups, your own RGS-protein work among them, regularly need compounds and intermediates outside the usual catalogs. ${POSITION}. We locate scarce building blocks, coordinate custom synthesis through partner laboratories, and quote each request with documentation stated plainly, registering through University of Iowa purchasing when needed.
Would it be appropriate to share this with the College's chemistry and screening groups?
${SIGN}`,
    },
  },
  {
    key: 'ku-hts',
    name: 'University of Kansas — High Throughput Screening Laboratory',
    domain: 'ku.edu', city: 'Lawrence, KS',
    source: 'https://hts.ku.edu/people/anuradha-roy-phd',
    basis: 'program_scope_from_source',
    relevance: 'Fee-for-service screening lab covering hit confirmation and medicinal chemistry support; open to academic and private researchers.',
    tier: 'A',
    contacts: [{ name: 'Anuradha Roy', title: 'Director, KU-HTS', email: 'anuroy@ku.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'anuroy@ku.edu',
      subject: 'Resupplying hits for KU-HTS follow-up',
      body: `Dear Dr Roy,
KU-HTS runs screens for academic and private researchers and carries projects into hit confirmation, which is exactly when a team needs a confirmed hit and its near analogs resupplied. ${POSITION}. We locate scarce compounds and building blocks and coordinate resynthesis through partner laboratories, quoting each request with documentation stated plainly.
When a screening client needs a hit resupplied, how is that usually handled today?
${SIGN}`,
    },
  },
  {
    key: 'rosalind-franklin-pharm-sci',
    name: 'Rosalind Franklin University — Department of Pharmaceutical Sciences',
    domain: 'rosalindfranklin.edu', city: 'North Chicago, IL',
    source: 'https://rosalindfranklin.edu/academics/faculty/john-buolamwini/',
    basis: 'program_scope_from_source',
    relevance: 'Faculty-led drug design; Buolamwini chairs Pharmaceutical Sciences. The Dec 7 "Center for Drug Discovery" name was wrong and is not used.',
    tier: 'A',
    contacts: [{ name: 'John Buolamwini', title: 'Chair of Pharmaceutical Sciences', email: 'john.buolamwini@rosalindfranklin.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'john.buolamwini@rosalindfranklin.edu',
      subject: 'A nearby sourcing partner for drug-design chemistry',
      body: `Dear Professor Buolamwini,
Your department's drug-design work, from integrase inhibitors to protecting mitochondria from drug toxicity, depends on analogs and intermediates that rarely sit in a catalog. ${POSITION}, based in Chicago. We locate scarce building blocks and coordinate custom synthesis through partner laboratories, quoting each request with documentation stated plainly and registering through University purchasing when needed.
Which of your current projects is most constrained by sourcing a particular intermediate?
${SIGN}`,
    },
  },
  {
    key: 'case-smdd',
    name: 'Case Western Reserve University — Small Molecule Drug Development Core',
    domain: 'case.edu', city: 'Cleveland, OH',
    source: 'https://case.edu/medicine/research/som-core-facilities/small-molecule-drug-development-core',
    basis: 'program_scope_from_source',
    relevance: 'Screening core that guides projects through medicinal chemistry optimization of leads; address not shown on the page.',
    tier: 'HELD',
    held_reason: 'address_not_reconfirmed_on_read_on',
    contacts: [{ name: 'Drew Adams', title: 'Director (earlier session address)', email: 'dja59@case.edu', how: 'earlier_session_not_reconfirmed', role: 'rd_cmc', sendable: false }],
    pendingDraft: {
      to: 'dja59@case.edu',
      subject: 'Resupply and analogs for SMDD Core hits',
      body: `Dear Professor Adams,
The SMDD Core screens large libraries and then guides promising hits into medicinal chemistry, which is the moment a team needs confirmed hits resupplied and near analogs made. ${POSITION}. We locate scarce compounds and building blocks and coordinate resynthesis through partner laboratories, quoting each request with documentation stated plainly and registering through Case Western supplier onboarding when needed.
How do Core users currently obtain analogs once a screen produces hits?
${SIGN}`,
    },
  },
  {
    key: 'wayne-karmanos-pmc',
    name: 'Wayne State University / Karmanos Cancer Institute — Pharmacology and Metabolomics Core',
    domain: 'karmanos.org', city: 'Detroit, MI',
    source: 'https://procurement.wayne.edu/new-vendor-request',
    basis: 'segment_fit_only',
    relevance: 'Pharmacology core rather than synthesis; weakest fit. Address from an earlier session, not reconfirmed today.',
    tier: 'HELD',
    held_reason: 'address_not_reconfirmed_on_read_on',
    contacts: [{ name: 'Jing Li', title: 'Director (earlier session address)', email: 'lijin@karmanos.org', how: 'earlier_session_not_reconfirmed', role: 'rd_cmc', sendable: false }],
    pendingDraft: {
      to: 'lijin@karmanos.org',
      subject: 'Reference compounds for pharmacology studies',
      body: `Dear Dr Li,
The Pharmacology and Metabolomics Core supports Karmanos investigators measuring how drugs and their metabolites behave, which often needs a parent compound, metabolite or labelled analog that no catalog lists. ${POSITION}. We locate scarce compounds and coordinate custom synthesis through partner laboratories, quoting each request with documentation stated plainly and registering through Wayne State procurement when needed.
Which reference compounds are hardest for your Core to obtain at present?
${SIGN}`,
    },
  },
  {
    key: 'unmc-cddi',
    name: 'University of Nebraska Medical Center — Center for Drug Design and Innovation',
    domain: 'unmc.edu', city: 'Omaha, NE',
    source: 'https://unmc.edu/pharmacy/faculty/pharmaceutical-sciences/hopkins.html',
    basis: 'program_scope_from_source',
    relevance: 'Hopkins directs CDDI and chairs Pharmaceutical Sciences; medicinal chemistry and drug discovery.',
    tier: 'A',
    contacts: [{ name: 'Corey Hopkins', title: 'Director, Center for Drug Design and Innovation', email: 'corey.hopkins@unmc.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'corey.hopkins@unmc.edu',
      subject: 'Intermediates for CDDI medicinal chemistry',
      body: `Dear Professor Hopkins,
The Center for Drug Design and Innovation runs medicinal chemistry for UNMC programs, and after your years in industry you know how often a series waits on one intermediate nobody lists. ${POSITION}. We locate scarce building blocks, coordinate custom synthesis through partner laboratories, and quote each request with documentation stated plainly, registering through the Nebraska procure-to-pay system when needed.
Which intermediates does CDDI find hardest to source right now?
${SIGN}`,
    },
  },
  {
    key: 'mayo-chemical-synthesis-core',
    name: 'Mayo Clinic — Chemical Synthesis Core',
    domain: 'mayo.edu', city: 'Jacksonville, FL',
    source: 'https://www.mayo.edu/research/faculty/fauq-abdul-h-ph-d/bio-00083972',
    basis: 'program_scope_from_source',
    relevance: 'Core synthesizes pharmacological tools and heavy-isotope-labelled internal standards for Mayo investigators, including compounds not obtainable commercially.',
    tier: 'A',
    contacts: [{ name: 'Abdul H. Fauq', title: 'Director, Chemical Synthesis Core', email: 'fauq.abdul@mayo.edu', how: 'published_plaintext', role: 'rd_cmc', sendable: true }],
    draft: {
      to: 'fauq.abdul@mayo.edu',
      subject: 'Starting materials for Chemical Synthesis Core projects',
      body: `Dear Dr Fauq,
Your core makes pharmacological tools and heavy-isotope labelled internal standards for Mayo investigators, often because no commercial source exists. Those syntheses still begin from starting materials and intermediates that can be hard to find. ${POSITION}. We locate scarce precursors and coordinate partner synthesis when the core is at capacity, quoting each request with documentation stated plainly.
Which starting materials does the core currently struggle to obtain?
${SIGN}`,
    },
  },
];

// Founder directive 2026-12-13 §4: one touch per recipient, no automatic follow-up, five initial
// emails per business day, twenty in total, fourteen days from activation.
const CAMPAIGN = Object.freeze({
  name: 'Abiozen First-20 medicinal chemistry pilot',
  // 24, not 20. 20 was set when the set was 14 contacts at ONE touch. The set is now 12 at two
  // touches, and 12 x 2 = 24: at 20 the total binds before the per-recipient cap does, so four
  // recipients would be first-touch-only, chosen by whatever order the worker ran in. 24 makes
  // "2 touches per recipient" true for every recipient rather than most. Founder-approved
  // 2026-12-15. These are ceilings, not targets.
  maxTotal: 24,
  maxPerDay: 5,
  // 2, per the founder's directive of 2026-12-15, repeated across three messages. The dataset
  // shipped 1, which forbids any follow-up at all — and a follow-up is the thing item 5 asks to
  // schedule, so at 1 there is no second touch to schedule and the capability is dead by
  // configuration rather than by decision. Cessation on reply or opt-out is enforced
  // separately, by suppression and the cross-campaign interval, not by this cap.
  maxTouchesPerRecipient: 2,
  durationDays: 14,
  businessDaysOnly: true,
  automaticFollowup: false,
  senderIdentity: 'sales@abiozen.com',
  senderName: 'Naren Boda',
  senderTitle: 'Director',
});

const REJECTED = [];

const sendable = () => ORGS.filter((o) => o.draft && o.contacts.some((c) => c.sendable));
const heldOrgs = () => ORGS.filter((o) => o.tier === 'HELD');
const seedableContacts = () => ORGS.flatMap((o) => o.contacts.filter((c) => c.email).map((c) => ({ ...c, orgKey: o.key })));

module.exports = { ORGS, REJECTED, CAMPAIGN, FOOTER, READ_ON, SIGN, sendable, heldOrgs, seedableContacts };
