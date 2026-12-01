#!/usr/bin/env node
// ── ONE INTEGRATED WORKFLOW: DISCOVERY → BID DECISION ───────────────────────
//
//   node scripts/federal-pipeline-demo.js                 # live, read-only
//   node scripts/federal-pipeline-demo.js --offline       # fixtures only, no network
//   node scripts/federal-pipeline-demo.js --notice <id>   # one notice
//   echo $?                                               # 0 = the pipeline held
//
// Runs every stage against the real SAM.gov index and the real attachments, and prints what each
// stage concluded and why. It is a DEMONSTRATION AND A CHECK: its exit status is 0 when every
// stage held its own invariants, and non-zero when one did not — so it can run in preflight
// rather than being a thing somebody remembers to look at.
//
// ── WHAT IT MUST BE ABLE TO DO ──────────────────────────────────────────────
//
// Reach a NO-BID and be right about it. A pipeline that can only produce bids is not a
// qualification pipeline, it is a lead generator with extra steps. The two sequencing
// solicitations reviewed on 2026-12-01 are the worked example in the other direction: both are
// genuinely relevant, both well-evidenced, and neither is biddable — the first because the
// government requires an operating AVITI sequencer and refused three requests to accept a
// substitute, the second because it needs Sanger and whole-plasmid sequencing at 2,000–3,000
// samples a month with courier pickup from Research Triangle Park.
//
// So the assertion is NOT "a bid was produced". It is that each stage reached a defensible verdict
// with its evidence attached, and that no stage manufactured a positive result to avoid an empty
// answer.
//
// ── WHAT IT WILL NOT DO ─────────────────────────────────────────────────────
//
// Read-only throughout. It writes no database row, sends nothing, commits to nothing, and submits
// nothing. It touches production only by reading SAM.gov's public index and public attachments.

'use strict';

const SGS = require('../src/lib/connectors/sam-sgs');
const REL = require('../src/lib/office/opportunity-relevance');
const DOC = require('../src/lib/office/solicitation-documents');
const JOB = require('../src/lib/office/solicitation-documents-job');
const EXT = require('../src/lib/office/requirement-extraction');
const MATCH = require('../src/lib/office/requirement-matching');
const DL = require('../src/lib/office/deadline-evidence');
const ADVICE = require('../src/lib/office/contract-advice');

const args = process.argv.slice(2);
const OFFLINE = args.includes('--offline');
const ONE = args.includes('--notice') ? args[args.indexOf('--notice') + 1] : null;
const VERBOSE = args.includes('-v') || args.includes('--verbose');

const NOW = new Date();
let failures = 0;
const fail = (msg) => { failures += 1; console.log(`  FAIL  ${msg}`); };
const ok = (msg) => console.log(`  ok    ${msg}`);
const hr = (t) => console.log(`\n${'─'.repeat(78)}\n${t}\n${'─'.repeat(78)}`);

// ── THE CREDENTIAL PROFILE THIS RUN ASSESSES AGAINST ────────────────────────
//
// Taken from the registration on file and passed in, NOT asserted inside the engine. A
// demonstration must not be able to confer eligibility, so these rows are marked FIXTURE — which
// is the same marker capability-registry.credentialRows() filters out of a real board build.
//
// The Buffalo Grove laboratory is here as `planned`, because that is what it is. It is the reason
// eligibility is a profile rather than a constant: when the laboratory is accredited, the row
// changes status and the notices it unblocks stop being barred, with no code change anywhere.
const FIXTURE_CREDENTIALS = [
  { code: 'iso_9001', responsible_entity: 'Abiozen LLC', verification_status: 'verified',
    valid_from: '2026-01-01', valid_to: null, evidence_source: 'FIXTURE demo' },
  { code: 'iso_27001', responsible_entity: 'Abiozen LLC', verification_status: 'verified',
    valid_from: '2026-01-01', valid_to: null, evidence_source: 'FIXTURE demo' },
  { code: 'iso_17025', responsible_entity: 'Abiozen LLC', verification_status: 'planned',
    valid_from: null, valid_to: null, evidence_source: 'FIXTURE demo — Buffalo Grove QC and '
      + 'analytical laboratory, in development' },
];

const CREDENTIALS = REL.credentialProfile(FIXTURE_CREDENTIALS, {
  biddingEntity: 'Abiozen LLC', asOf: NOW,
});

// ── THE SUPPLY SIDE, ALSO AS FIXTURES ───────────────────────────────────────
//
// Two rows, both indicative by evidence class. That matters: intake-schema forbids
// evidence_sufficient on a catalog_listing, so no quantity of this can produce a QUALIFIED
// verdict. The demo therefore cannot talk itself into a bid on catalogue depth alone, which is
// precisely the failure mode worth proving absent.
const FIXTURE_SOURCES = {
  molecule_pricing: [
    { cas: '50-78-2', name: 'Aspirin', price_per_kg_usd: 120, min_quantity_g: 100,
      lead_time_days: 21, purity: '99.5%', coa_available: true },
  ],
  supplier_products: [
    { cas: '58-08-2', name: 'Caffeine', grade: 'USP', confidence: 0.8 },
  ],
};

async function discover() {
  hr('1. DISCOVERY — what the corrected filters actually return');
  if (OFFLINE) {
    ok('offline: discovery skipped');
    return [];
  }
  const { rows, stats } = await SGS.harvest({
    naics: ['325199', '325998', '325412'],
    psc: ['6810', '6550', '6505'],
    maxPagesPerNaics: 1,
    pageSize: 100,
    now: NOW,
  });
  console.log(`  ${stats.filtersQueried} filters, ${stats.recordsSeen} records seen, `
    + `${rows.length} open biddable-type notices`);
  for (const [k, v] of Object.entries(stats.byFilter)) console.log(`    ${k}: ${v}`);

  // The guard that matters: a filter silently returning the whole index would have thrown inside
  // harvest(). Reaching here with a plausible count is the evidence it did not.
  if (rows.length > 2000) fail(`${rows.length} rows from six filters — a filter was ignored`);
  else ok('no filter returned an implausible count — the ignored-filter guard held');
  if (!rows.length) console.log('  (no open notices today — not a failure)');
  return rows;
}

function classify(rows) {
  hr('2. RELEVANCE AND ELIGIBILITY — marked, never dropped');
  const out = rows.map((r) => ({
    row: r,
    rel: REL.assessRelevance({
      psc_code: r.ClassificationCode, naics_code: r.NaicsCode,
      title: r.Title, description: r.Description,
    }, { credentials: CREDENTIALS }),
  }));

  const tally = {};
  for (const o of out) tally[o.rel.verdict] = (tally[o.rel.verdict] || 0) + 1;
  console.log(`  ${JSON.stringify(tally)}`);

  const barred = out.filter((o) => o.rel.eligibility_barred);
  if (barred.length) {
    console.log(`  ${barred.length} barred on eligibility. What each missing credential blocks:`);
    const byCred = {};
    for (const b of barred) {
      for (const c of b.rel.missing_credentials) byCred[c] = (byCred[c] || 0) + 1;
    }
    for (const [c, n] of Object.entries(byCred).sort((a, b) => b[1] - a[1])) {
      console.log(`    ${String(n).padStart(3)}  ${c.replace(/_/g, ' ')}`);
    }
    // Every bar must name what is missing. An unexplained refusal is unarguable, so it never
    // gets corrected, so the category stays shut for a reason nobody can check.
    const unexplained = barred.filter((b) => !b.rel.missing_credentials.length);
    if (unexplained.length) fail(`${unexplained.length} bar(s) name no missing credential`);
    else ok('every eligibility bar names the credential that would lift it');

    const inProgress = barred.filter((b) => (b.rel.credentials_in_progress || []).length);
    if (inProgress.length) {
      ok(`${inProgress.length} notice(s) blocked by a credential recorded as in progress, not absent`);
    }
  } else {
    ok('nothing barred on eligibility in this sample');
  }

  for (const o of out) {
    if (o.rel.verdict === 'INELIGIBLE' && o.rel.score !== 0) {
      fail('an ineligible notice carries a non-zero relevance score');
    }
  }
  return out;
}

// ── THE OFFLINE FIXTURE IS REAL EXTRACTED TEXT ──────────────────────────────
//
// The first version of --offline simply skipped document retrieval, and the preflight check built
// on it passed while READING NOTHING: NIEHS came out SKIP because no document was read, and USGS
// came out PARTNER_REQUIRED only because the words "AMPLICON SEQUENCING" are in its title. A check
// that passes without exercising the thing it checks is the defect this repo exists to prevent,
// and I had just written one into preflight.
//
// So the fixture holds the text actually extracted from the twelve real attachments on 2026-12-01
// — the same bytes the live run produces, with the 98,000-character base solicitation truncated to
// 24,000 (which still carries Basis of Award, the evaluation factors and the submission terms).
// The offline run therefore exercises classification, the amendment chain, requirement extraction,
// the capability bars and the deadline chain deterministically, with no network.
function offlineDocuments(noticeId) {
  const fixture = require('../fixtures/solicitation-documents-2026-12-01.json');
  const docs = fixture[noticeId];
  if (!docs) return null;
  const attachments = docs.map((d, i) => ({
    resource_id: `fixture${String(i).padStart(26, '0')}`.slice(0, 32),
    name: d.name, kind: d.kind, sequence: d.sequence, extension: d.extension,
    bytes: d.chars, mime_type: d.extension,
  }));
  const documents = attachments.map((a, i) => ({
    ...a, text: docs[i].text, extraction_method: 'fixture', error: null, sha256: null,
  }));
  return {
    notice_id: noticeId,
    attachments,
    documents,
    coverage: DOC.documentCoverage(attachments, documents.map((d) => ({
      resource_id: d.resource_id, text: d.text, error: d.error,
    }))),
    deadline_sources: DOC.deadlineSources(documents),
    errors: [],
  };
}

async function readDocuments(notice) {
  hr(`3. DOCUMENTS — ${notice.sol} (${notice.title.slice(0, 54)})`);
  if (OFFLINE) {
    const r = offlineDocuments(notice.noticeId);
    if (!r) { fail(`no offline fixture for ${notice.noticeId}`); return null; }
    const c = r.coverage;
    console.log(`  fixture: ${c.attachments} attachments · ${c.read} read · ${c.amendments} amendment(s)`);
    if (c.missing_amendments.length) fail(`fixture amendment gap ${c.missing_amendments.join(', ')}`);
    else if (c.amendments) ok('the fixture amendment chain is complete');
    if (c.read === 0) fail('the offline fixture produced no readable document');
    else ok(`${c.read} document(s) read from the committed fixture`);
    return r;
  }

  const r = await JOB.fetchNoticeDocuments(notice.noticeId, {
    pauseMs: 250,
    log: VERBOSE ? (m) => console.log(m) : () => {},
  });
  const c = r.coverage;
  console.log(`  ${c.attachments} attachments · ${c.read}/${c.readable} read · `
    + `${c.amendments} amendment(s)${c.highest_amendment ? ` (highest ${c.highest_amendment})` : ''}`);
  if (c.failed.length) {
    for (const f of c.failed) console.log(`    unread: ${f.name} — ${f.reason}`);
  }
  if (c.missing_amendments.length) {
    fail(`amendment gap ${c.missing_amendments.join(', ')} — a superseded date may be the latest read`);
  } else if (c.amendments) {
    ok('the amendment chain is complete, so the latest closing date read is the current one');
  }
  if (c.read === 0 && c.readable > 0) fail('nothing was read from a notice with readable attachments');
  else if (c.readable) ok(`${c.read} document(s) extracted`);
  return r;
}

function deadline(notice, docs) {
  hr('4. DEADLINE — source-verified, conflicting, expired, or confirmed by a person');
  const packet = DL.assembleDeadlineEvidence({
    feedDeadline: notice.deadline,
    sources: docs ? docs.deadline_sources : [],
    confirmedAt: null,      // nothing is confirmed; a person has not been asked yet
    confirmedBy: null,
    now: NOW,
  });
  console.log(`  status      ${packet.status}`);
  console.log(`  governing   ${packet.governing} (${packet.governing_precision})`
    + ` from ${packet.governing_source.kind}`
    + `${packet.governing_source.sequence !== null ? ` #${packet.governing_source.sequence}` : ''}`);
  console.log(`  corroborated by ${packet.corroborating_sources} document(s)`);
  if (packet.superseded.length) {
    console.log(`  superseded  ${packet.superseded.map((s) => s.date.slice(0, 10)).join(', ')}`);
  }
  if (packet.conflicts.length) {
    for (const c of packet.conflicts) {
      console.log(`  CONFLICT    ${c.between.map((b) => `${b.kind} ${b.date.slice(0, 10)}`).join(' vs ')}`
        + ` (${c.differs_by_hours}h apart)`);
    }
  }
  console.log(`  next        ${packet.next_action ? packet.next_action.kind : 'none'}`);

  // THE LINE. A machine must not be able to open the human-confirmation gate, and a document
  // agreeing with a feed is two machines agreeing.
  if (packet.satisfies_biddable_gate) {
    fail('the biddable gate opened without a human confirmation');
  } else {
    ok('the gate stays closed — only a named person can open it');
  }
  if (packet.status === 'source_verified' && packet.corroborating_sources < 1) {
    fail('source_verified with nothing corroborating it');
  }
  return packet;
}

function requirements(notice, docs) {
  hr('5. REQUIREMENTS — read from the documents, confirmed by nobody');
  // The notice body plus every document that extracted. This is the step the board could not do
  // at all before: the notice body alone carries almost nothing.
  const corpus = [
    { title: notice.title, description: notice.description || '' },
    ...(docs ? docs.documents.filter((d) => d.text).map((d) => ({
      title: d.name, description: d.text,
    })) : []),
  ];

  const all = [];
  for (const rec of corpus) all.push(...EXT.extractRequirements(rec));

  const byKind = {};
  for (const r of all) byKind[r.requirement_kind] = (byKind[r.requirement_kind] || 0) + 1;
  console.log(`  ${all.length} candidate requirement(s) from ${corpus.length} source(s): `
    + JSON.stringify(byKind));

  const bodyOnly = EXT.extractRequirements({ title: notice.title, description: notice.description || '' });
  console.log(`  from the notice body alone: ${bodyOnly.length}`);
  if (docs && docs.coverage.read > 0 && all.length <= bodyOnly.length) {
    console.log('  (the attachments added no extractable requirement — possible, and worth noting)');
  } else if (docs && docs.coverage.read > 0) {
    ok(`the attachments contributed ${all.length - bodyOnly.length} requirement(s) the notice body did not`);
  }

  // Everything machine-read starts unconfirmed. If this ever stops being true, an AI reading has
  // become a contractual fact.
  const confirmed = all.filter((r) => r.confirmed_by !== null);
  if (confirmed.length) fail(`${confirmed.length} requirement(s) arrived pre-confirmed`);
  else ok('every extracted requirement is unconfirmed, and carries the span it was read from');

  const spanless = all.filter((r) => !r.source_span || !r.source_span.text);
  if (spanless.length) fail(`${spanless.length} requirement(s) carry no source span`);

  if (VERBOSE) {
    for (const r of all.slice(0, 12)) {
      console.log(`    ${r.requirement_kind.padEnd(14)} ${String(r.description).slice(0, 68)}`);
    }
  }
  return all;
}

function matching(reqs) {
  hr('6. CATALOGUE MATCHING — indicative evidence cannot become sufficient');
  const material = reqs.filter((r) => r.requirement_kind === 'material');
  if (!material.length) {
    ok('no material requirement was identified — nothing to match, and nothing invented');
    return [];
  }
  const results = material.map((r) => MATCH.matchRequirement(r, FIXTURE_SOURCES, {
    today: NOW.toISOString().slice(0, 10),
  }));
  const s = MATCH.summarise(results);
  console.log(`  ${JSON.stringify(s)}`);

  // The constraint the whole supply side rests on: a catalogue listing is indicative, and no
  // amount of it is sufficient evidence to price a federal bid against.
  const overclaimed = results.filter((r) => r.evidence_sufficient
    && (r.evidence || []).every((e) => ['catalog_listing', 'supplier_relationship'].includes(e.class)));
  if (overclaimed.length) fail(`${overclaimed.length} match(es) called indicative evidence sufficient`);
  else ok('no indicative-only match was reported as sufficient evidence');

  const tasks = results.flatMap((r) => r.verification_tasks || []);
  console.log(`  ${tasks.length} verification task(s) raised instead of assumed answers`);
  return results;
}

function decide(notice, packet, rel) {
  hr('7. BID DECISION');
  const advice = ADVICE.adviseOnContract({
    title: notice.title,
    status: 'open',
    response_deadline: packet.governing,
    relevance: rel,
    deadline_confirmed_at: null,
    pricing: null,
  }, { now: NOW });

  console.log(`  verdict     ${advice.verdict}`);
  console.log(`  headline    ${advice.headline}`);
  for (const w of (advice.why || []).slice(0, 4)) console.log(`              · ${w}`);
  if (advice.blocked_by && advice.blocked_by.length) {
    console.log(`  blocked by  ${advice.blocked_by.join(', ')}`);
  }
  console.log(`  steps       ${(advice.steps || []).length}`);

  // A decision must be reasoned. An empty verdict with no reason is the thing that makes a board
  // unusable, whichever way it points.
  if (!advice.verdict) fail('no verdict was produced');
  else if (!(advice.why || []).length) fail(`verdict ${advice.verdict} carries no reason`);
  else ok(`a reasoned verdict was produced: ${advice.verdict}`);

  if (advice.verdict === 'INELIGIBLE' && (advice.steps || []).length) {
    fail('ineligible work was given bid steps');
  }

  // ── THE ASSERTION THAT ACTUALLY MATTERS ──────────────────────────────────
  //
  // The first version of this demo checked only that a reasoned verdict EXISTED, and passed while
  // both conclusions were reached by accident: NIEHS came out PREPARE with a deadline confirmation
  // as the only blocker, and USGS came out SKIP because "missile" appears in FAR boilerplate. A
  // check that a verdict has words attached is a measurement standing in for the property.
  //
  // So the reason is checked too. Neither of these two may be one step from a bid, and neither may
  // be dismissed as the wrong industry — both are squarely Abiozen's line of work, performed in a
  // facility it does not operate.
  if (['PREPARE', 'BID'].includes(advice.verdict)) {
    fail(`${advice.verdict} on a contract requiring sequencing on the contractor's own `
      + 'instruments — the capability bar did not fire');
  }
  if (advice.verdict === 'SKIP' && /missile|construction|hull|vessel/i.test(JSON.stringify(advice.why))) {
    fail('rejected as the wrong industry on a word from FAR clause boilerplate — the vetoes are '
      + 'being run over attachment text they were never calibrated for');
  }
  if (advice.verdict === 'PARTNER_REQUIRED') {
    ok('reported as our line of work, in a facility we do not operate — with a feasibility '
      + 'assessment as the only step');
    if (!(advice.blocked_by || []).length) fail('PARTNER_REQUIRED names no missing capability');
  }
  // And the whole point: an unconfirmed deadline must never be dressed up as biddable.
  if (packet.satisfies_biddable_gate === false && advice.verdict === 'BID') {
    fail('a BID was recommended on an unconfirmed deadline');
  }
  return advice;
}

(async () => {
  console.log(`federal pipeline — discovery to bid decision · ${NOW.toISOString()}`
    + `${OFFLINE ? ' · OFFLINE' : ' · LIVE, READ-ONLY'}`);
  console.log(`bidding entity: ${CREDENTIALS.bidding_entity} · credentials held: `
    + `${CREDENTIALS.held.join(', ') || 'none'} · in progress: `
    + `${CREDENTIALS.planned.map((p) => p.code).join(', ') || 'none'}`);

  const rows = await discover();
  const classified = classify(rows);

  // The notices to carry all the way through. The two sequencing solicitations by default,
  // because they are the worked example of a defensible no-bid and their documents are known.
  const targets = ONE
    ? [{ noticeId: ONE, sol: ONE, title: '(as supplied)', deadline: null, description: '' }]
    : [
      { noticeId: '8362fcb0188340bfb4e4fb61fa8e28c9', sol: '75N98027Q00090',
        title: 'DNA Sequencing Service', deadline: '2026-12-07T13:00:00Z',
        description: '', psc: null, naics: '541714' },
      { noticeId: '39a788e82d06474b82aa030f8f5e5bda', sol: '140G0226Q0047',
        title: 'Q--AMPLICON SEQUENCING SERVICES', deadline: '2026-12-11T19:30:00Z',
        description: '', psc: null, naics: '541714' },
    ];

  const outcomes = [];
  for (const t of targets) {
    const docs = await readDocuments(t);
    const packet = deadline(t, docs);
    const reqs = requirements(t, docs);
    matching(reqs);

    // Relevance for the full corpus, not the empty notice body — which is the only way a service
    // requirement in an attachment can reach the engine at all.
    // THE NOTICE AND THE ATTACHMENTS GO IN SEPARATELY, and the first version of this did not.
    // Passing the whole corpus as `description` made the engine reject the USGS amplicon contract
    // as "defense systems work" on the word "missile" in FAR clause boilerplate — the right
    // verdict for a reason that had nothing to do with the contract.
    const corpusText = docs
      ? docs.documents.filter((d) => d.text).map((d) => d.text).join('\n').slice(0, 400000)
      : '';
    const rel = REL.assessRelevance({
      psc_code: t.psc, naics_code: t.naics, title: t.title, description: t.description || '',
    }, { credentials: CREDENTIALS, documentText: corpusText });
    console.log(`\n  relevance: ${rel.verdict} (${rel.score}/100)`);
    for (const r of rel.reasons.slice(0, 3)) console.log(`    · ${String(r).slice(0, 96)}`);

    const advice = decide(t, packet, rel);
    outcomes.push({ sol: t.sol, deadline: packet.status, verdict: advice.verdict, rel: rel.verdict });
  }

  hr('RESULT');
  for (const o of outcomes) {
    console.log(`  ${o.sol.padEnd(16)} relevance ${o.rel.padEnd(16)} deadline ${o.deadline.padEnd(16)} → ${o.verdict}`);
  }

  // THE ASSERTION THAT MATTERS, and it is not "a bid was produced".
  //
  // A pipeline that can only produce bids is a lead generator with extra steps. What has to hold
  // is that every stage reached a defensible verdict with its evidence attached, and that nothing
  // manufactured a positive result to avoid an empty answer.
  const anyBid = outcomes.some((o) => o.verdict === 'BID');
  if (anyBid) {
    console.log('\n  NOTE: a BID verdict was produced. Check it against the evidence above before '
      + 'acting on it — the demonstration asserts reasoning, not correctness of the conclusion.');
  } else {
    console.log('\n  No bid was recommended, and that is the expected outcome for these two: both '
      + 'require sequencing performed on the contractor\'s own instruments by its own on-site '
      + 'staff, with two prior sequencing customers as references.');
  }

  console.log(`\n${'─'.repeat(78)}`);
  if (failures) {
    console.log(`FAIL  ${failures} stage invariant(s) did not hold.`);
    process.exit(1);
  }
  console.log('PASS  every stage reached a reasoned verdict, carried its evidence, and the');
  console.log('      human-confirmation gate stayed closed throughout.');
  process.exit(0);
})().catch((e) => {
  console.error(`\nFAIL  the pipeline threw: ${e.message}`);
  if (VERBOSE) console.error(e.stack);
  process.exit(1);
});
