#!/usr/bin/env node
// ── ONE COMPLETE LIFECYCLE, ON GENUINE SOLICITATION DATA, PERSISTED ─────────
//
//   DATABASE_URL=... node scripts/federal-lifecycle-demo.js ; echo $?
//
// Exit 0 when every stage behaved. Non-zero when one did not — so this is a check, not a slideshow.
//
// Owner directive 2026-12-04: *"Demonstrate one complete application lifecycle using genuine
// solicitation data, including persistence, document evidence, assessment, employee assignment,
// supplier quotation capture, commercial calculation, bid/no-bid decision, proposal assembly and
// approval readiness."*
//
// ── WHAT IS GENUINE HERE AND WHAT IS NOT ────────────────────────────────────
//
// GENUINE: both solicitations. SPMYM227Q0262 (Microset replication compound, DLA, 7 Dec) and
// SPE4A627T226M (INTEK scale prevention compound, NSN 6850-01-574-8506, 11 Dec) are real open
// federal requirements, retrieved from sam.gov on 2026-12-04 together with their attachments. The
// document text, the NSN, the approved-source CAGE codes, the quantities and the delivery terms are
// all the Government's own words.
//
// NOT GENUINE, AND NEVER REPORTED AS GENUINE:
//   · no supplier has been contacted, so there is no quotation. The quotation stage runs on a
//     FIXTURE and the whole run is therefore marked `fixture`.
//   · no employee has acknowledged anything. The assignment is created; acknowledgment is left
//     unexecuted, because acknowledging on an employee's behalf would be a fabricated employee
//     action.
//
// The application already enforces this distinction rather than relying on this comment:
// `assessAll` refuses to run without an explicit `evidenceBasis` ("a default is what a
// demonstration script inherits by accident"), `canApprove` has a fixture bar, and `canSubmit`
// refuses a fixture proposal outright. THE POINT OF THE RUN is that it reaches approval readiness
// and then STOPS, for stated reasons, rather than producing a complete-looking package.
//
// ── WHERE IT RUNS ───────────────────────────────────────────────────────────
//
// Any database DATABASE_URL points at. It REFUSES a production host by name — see assertNotProd.
// It writes under a dedicated company id and removes exactly the rows it created, by id.

'use strict';

const fs = require('fs');
const path = require('path');

const jwt = require('jsonwebtoken');

const T = require('../src/lib/office/opportunity-tracker');
const B = require('../src/lib/office/bid-workflow');
const W = require('../src/lib/office/assignment-workflow');
const F = require('../src/lib/office/fulfillment-feasibility');
const LC = require('../src/lib/office/landed-cost');
const DT = require('../src/lib/office/delivery-terms');
const PI = require('../src/lib/procurement/procurement-identity');
const ISO = require('../src/lib/office/iso-day');

// ── A SEEDED DEADLINE THAT DOES NOT EXPIRE UNDER THE TEST ───────────────────
//
// FOUND 2026-12-07, when this demo began failing a gate it had passed the night before, with no
// code change between. The Microset fixture is a real SAM.gov notice (SPMYM227Q0262) whose real
// response deadline is 2026-12-07 at 10:00 Pacific. At 10:00 Pacific it passed, and from that
// minute the proposal route refused with CLOSED — correctly: "assembling a package for a closed
// solicitation produces work nobody can use". The application was right; the test had a
// wall-clock dependency nobody had noticed because it had never been on the wrong side of it.
//
// A gate that passes or fails by the hour is not a gate. So the SEEDED COPY of a notice gets a
// deadline far enough out that the lifecycle stays exercisable, and the demo PRINTS BOTH — the
// real published deadline and the seeded one — so no reader can mistake the second for the first.
//
// WHAT THIS IS NOT. It is not a claim about the real solicitation, and it is not written back
// anywhere real: these records are seeded into a disposable database that the run deletes by
// explicit id. The real deadline stays in the fixture file, unedited, because the fixture's value
// is that these are genuine notices with genuine dates. What changes is only the date the
// DISPOSABLE COPY carries, and only so that stage 9 can run in December as it did in November.
function seededDeadline(realIsoDay, label) {
  const real = ISO.isoDay(realIsoDay);
  const horizon = new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10);
  if (real && real > new Date().toISOString().slice(0, 10)) {
    console.log(`     ${label}: deadline ${real} (real, still open — seeded unchanged)`);
    return real;
  }
  console.log(`     ${label}: real deadline ${real || '(none)'} HAS PASSED — the seeded copy `
    + `carries ${horizon} so the lifecycle stays exercisable. The real date is unchanged in the fixture.`);
  return horizon;
}
const EARLY = require('../src/lib/office/early-signals');

// ── THE COMPANY IS RESOLVED, NEVER INVENTED ─────────────────────────────────
//
// The first route-level run of this script created its own company and got a 503:
//
//   "2 active companies exist and this system has no user-to-company mapping, so which one this
//    person may see is UNKNOWN. Refusing rather than showing a tenant that may not be theirs."
//
// That is the tenant-isolation control working. Company resolution here depends on there being
// exactly ONE active company, so a second one makes every federal route refuse. The lifecycle
// therefore runs inside ABIOZEN's real company scope — which is what is being demonstrated anyway.
//
// CONSEQUENCE FOR CLEANUP: company_id is no longer this script's own namespace, so a
// `DELETE ... WHERE company_id = $1` would be a sweep across real rows. Every row below is
// recorded as created and removed BY EXPLICIT ID, and the closing assertion is "my rows are gone"
// against a baseline delta — never "the table is empty".
const COMPANY = process.env.LIFECYCLE_COMPANY_ID || 'co-abiozen';
const ACTOR = 'lifecycle-demo';
const TODAY = new Date().toISOString().slice(0, 10);

let pass = 0;
let fail = 0;
// Every passing message is RECORDED, not just counted. The floor below catches a check that stops
// running; the named list catches WHICH one, which a count cannot — 39 is still 39 if a security
// control is replaced by a cosmetic assertion.
const ranMessages = [];
const ok = (m) => { pass += 1; ranMessages.push(String(m)); console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.error(`  FAIL  ${m}${d ? `\n        ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);
const hr = (t) => { console.log(`\n${'─'.repeat(78)}\n${t}\n${'─'.repeat(78)}`); };

// ── IT WILL NOT RUN AGAINST PRODUCTION ──────────────────────────────────────
//
// This script WRITES. A demonstration that can be pointed at production by an environment variable
// is one mistyped variable away from being an incident, and "it only writes demo rows" is a
// prediction rather than a safeguard.
function assertNotProd(url) {
  const deny = [/\.railway\.internal/i, /\.proxy\.rlwy\.net/i, /\.up\.railway\.app/i, /one\.playnexa\.ai/i];
  for (const re of deny) {
    if (re.test(url || '')) {
      console.error(`REFUSED: DATABASE_URL matches ${re} — this script writes rows and will not run `
        + 'against a managed environment. Point it at a local or disposable database.');
      process.exit(2);
    }
  }
}

const FIXTURE_PATH = path.join(__dirname, '..', 'fixtures', 'federal-identity-regression-2026-12-04.json');

/** The two real notices, as SAM's own CSV column names — the shape importCsv already maps. */
function realNoticesCsv(fx) {
  const cols = ['NoticeId', 'Title', 'Sol#', 'Department/Ind.Agency', 'Sub-Tier', 'Office',
    'PostedDate', 'Type', 'BaseType', 'ArchiveDate', 'SetASideCode', 'SetASide', 'ResponseDeadLine',
    'NaicsCode', 'ClassificationCode', 'PopCity', 'Active', 'AwardNumber', 'Link', 'Description'];
  const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const rows = [
    {
      NoticeId: fx.microset.notice_id,
      Title: fx.microset.title,
      'Sol#': fx.microset.solicitation_number,
      'Department/Ind.Agency': 'DEPT OF DEFENSE',
      'Sub-Tier': 'DEFENSE LOGISTICS AGENCY',
      Office: 'DLA MARITIME PUGET SOUND',
      PostedDate: '2026-12-03',
      Type: 'Solicitation', BaseType: 'Solicitation',
      ArchiveDate: '2027-01-06', SetASideCode: 'SBA', SetASide: 'Total Small Business',
      ResponseDeadLine: `${seededDeadline(fx.microset.response_deadline, 'Microset SPMYM227Q0262')}T10:00:00-08:00`,
      NaicsCode: fx.microset.naics, ClassificationCode: fx.microset.psc,
      PopCity: 'BREMERTON', Active: 'Yes', AwardNumber: '',
      Link: `https://sam.gov/opp/${fx.microset.notice_id}/view`,
      Description: `${fx.microset.item_schedule}\n${fx.microset.shelf_life_clause}\n${fx.microset.delivery_schedule}`,
    },
    {
      NoticeId: fx.intek.notice_id,
      Title: fx.intek.title,
      'Sol#': fx.intek.solicitation_number,
      'Department/Ind.Agency': 'DEPT OF DEFENSE',
      'Sub-Tier': 'DEFENSE LOGISTICS AGENCY',
      Office: 'DLA AVIATION',
      PostedDate: '2026-12-01',
      Type: 'Solicitation', BaseType: 'Solicitation',
      ArchiveDate: '2027-01-10', SetASideCode: 'SBA', SetASide: 'Total Small Business',
      ResponseDeadLine: `${seededDeadline(fx.intek.response_deadline, 'INTEK SPE4A627T226M')}T17:00:00-05:00`,
      NaicsCode: fx.intek.naics, ClassificationCode: fx.intek.psc,
      PopCity: 'TRACY', Active: 'Yes', AwardNumber: '',
      Link: `https://sam.gov/opp/${fx.intek.notice_id}/view`,
      Description: fx.intek.description,
    },
  ];
  return [cols.map(esc).join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
}

(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('NOT EXECUTED  DATABASE_URL is not set, so nothing was persisted and nothing here is a pass.');
    process.exit(3);
  }
  assertNotProd(url);

  const { query } = require('../src/lib/db');
  const fx = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  const created = {
    opportunities: [], batches: [], assignments: [], proposals: [], docs: [], users: [],
    submissions: [], tasks: [],
  };
  // Hoisted, because the closing delta assertion lives in `finally` and a baseline that is out of
  // scope there would quietly become "no baseline was taken".
  let base = null;
  // Hoisted: the assessment rows this run wrote are ITS OWN even where the opportunity pre-existed,
  // so cleanup must be able to reach them from `finally`.
  let assessedSubjectIds = [];

  // ── STAGES 5 AND 9 GO THROUGH THE REAL HTTP ROUTES ──────────────────────────
  //
  // Owner directive: *"Reuse all existing RC-A modules, routes … Do not rebuild existing
  // functionality."* The assignment and proposal INSERTs live in src/api/federal-workflow.routes.js
  // behind their middleware, and reimplementing them here would demonstrate this script rather than
  // the application. So those two stages call the routes.
  //
  // The token is minted from the process's own JWT_SECRET for a user row that already exists —
  // the pattern scripts/verify-federal-workflow-live.js established. No password is handled.
  const PORT = process.env.APP_PORT || process.env.PORT || 3000;
  let token = null;
  const hit = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* keep the raw for the report */ }
    return { status: r.status, body: json, raw: text.slice(0, 300) };
  };

  try {
    // ── 0. COMPANY SCOPE ────────────────────────────────────────────────────
    // Every federal table is foreign-keyed to `companies`. That is the company-scope control the
    // owner asked be preserved, and the first run of this script hit it — which is the control
    // working, not an obstacle. So the scope is created explicitly and removed at the end.
    hr('0. COMPANY SCOPE — resolved, not invented');
    const scoped = (await query(
      'SELECT id, display_name FROM companies WHERE id = $1 AND status = $2', [COMPANY, 'active'])).rows[0];
    scoped
      ? ok(`running inside the existing scope ${scoped.id} — ${scoped.display_name}`)
      : bad(`company ${COMPANY} does not exist or is not active`,
        'This script does NOT create one: a second active company makes every federal route refuse '
        + 'with company_unresolved, which is the tenant-isolation control working.');
    const active = (await query("SELECT COUNT(*)::int n FROM companies WHERE status = 'active'")).rows[0].n;
    active === 1
      ? ok('exactly one active company, so the federal routes can resolve a tenant')
      : bad(`${active} active companies — the federal routes will refuse with company_unresolved`);

    // Baseline BEFORE anything is created. Deltas, never absolutes.
    base = (await query(
      'SELECT (SELECT COUNT(*)::int FROM federal_opportunities) o, '
      + '(SELECT COUNT(*)::int FROM opportunity_documents) d, '
      + '(SELECT COUNT(*)::int FROM opportunity_assignments) a, '
      + '(SELECT COUNT(*)::int FROM opportunity_proposals) p, '
      + '(SELECT COUNT(*)::int FROM opportunity_assessments) s')).rows[0];
    console.log(`     baseline: opportunities=${base.o} documents=${base.d} assignments=${base.a} `
      + `proposals=${base.p} assessments=${base.s}`);

    // An assignment's assignee must be a KNOWN USER — prpa_assignment_guard refuses a departed one.
    // The first run of this script hit that too. Two rows: the actor, and the procurement employee.
    for (const [id, email, name, role] of [
      [`${ACTOR}-actor`, 'lifecycle-actor@abiozen.test', 'Lifecycle demonstration actor', 'super_admin'],
      [`${ACTOR}-raj`, 'lifecycle-raj@abiozen.test', 'Raj Janapurkar (demonstration record)', 'admin'],
    ]) {
      await query(
        'INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,$4,1) ON CONFLICT (id) DO NOTHING',
        [id, email, name, role],
      );
      created.users.push(id);
    }
    const actorRow = (await query('SELECT id, email, role FROM users WHERE id = $1', [`${ACTOR}-actor`])).rows[0];
    if (!actorRow) { bad('could not create the acting user'); } else {
      token = jwt.sign({ id: actorRow.id, email: actorRow.email, role: actorRow.role },
        process.env.JWT_SECRET, { expiresIn: '10m' });
      ok(`acting as ${actorRow.email} (${actorRow.role}) over the real routes on 127.0.0.1:${PORT}`);
    }
    const anon = await fetch(`http://127.0.0.1:${PORT}/api/federal/assignments`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    anon.status === 401 || anon.status === 403
      ? ok(`and those routes refuse an anonymous write (${anon.status}) — the app is up and gated`)
      : bad(`the app must refuse an anonymous write; got ${anon.status}`,
        'If this is ECONNREFUSED the application is not running — start it before this script, '
        + 'because stages 5 and 9 are route-level and would otherwise silently degrade.');

    // ── 1. PERSISTENCE ──────────────────────────────────────────────────────
    hr('1. PERSISTENCE — two genuine open solicitations');
    const imported = await T.importCsv(query, {
      companyId: COMPANY,
      importedBy: ACTOR,
      csvText: realNoticesCsv(fx),
      sourceDetail: 'sam.gov SGS index, retrieved 2026-12-04',
      source: 'csv',
    });
    created.batches.push(imported.batchId);

    // ── IDS COME FROM THE INSERT, NEVER FROM A SELECT ───────────────────────
    //
    // The first version of this recorded `created.opportunities` from a
    // `SELECT … WHERE company_id = $1 AND is_current`, which registered every PRE-EXISTING row as
    // one this script had created. Two consequences, and the second is the serious one:
    //
    //   · the foreign-row guard before assessAll could never fire, because nothing was foreign;
    //   · CLEANUP would have DELETED rows this script never created — on a real database, real
    //     opportunities.
    //
    // CLAUDE.md: "A verification script may only touch rows it created, by explicit id. Never by
    // timestamp, never by pattern, never by 'recent'." A SELECT is a pattern. The import's own
    // outcome is the only honest source of what this run made.
    // TWO DISTINCT THINGS, which the first version conflated:
    //
    //   madeIds    — what THIS RUN inserted or amended. Only these are eligible for cleanup.
    //   subjectIds — the two genuine notices the rest of the lifecycle runs against, whether this
    //                run created them or a previous one did.
    //
    // They differ on any repeat run, because `importCsv` is idempotent and reports an already-known
    // notice as `unchanged` — and because the append-only audit trail means a notice a route has
    // touched is retained permanently. Treating "present" as "mine" is how a cleanup deletes
    // somebody else's row.
    const madeIds = [
      ...(imported.outcome.inserted || []).map((r) => r.id),
      ...(imported.outcome.amended || []).map((r) => r.id),
    ].filter(Boolean);
    for (const id of madeIds) created.opportunities.push(id);

    const wanted = [fx.microset.solicitation_number, fx.intek.solicitation_number];
    const rows = (await query(
      'SELECT id, solicitation_number, title, response_deadline, set_aside, psc_code, naics_code, notice_type '
      + 'FROM federal_opportunities WHERE company_id = $1 AND is_current AND solicitation_number = ANY($2) '
      + 'ORDER BY solicitation_number', [COMPANY, wanted])).rows;
    const already = rows.length - madeIds.length;
    // The assertion is "both genuine notices are persisted and readable", never "the table holds
    // two rows" — an absolute that becomes false the moment anything else is on the board, and
    // whose obvious fix is a wider query.
    rows.length === 2
      ? ok(`both genuine solicitations persisted and read back — ${madeIds.length} inserted by this `
        + `run, ${already} already present and retained, batch ${imported.batchId}`)
      : bad(`expected both notices present; found ${rows.length}`,
        JSON.stringify(imported.outcome).slice(0, 300));
    if (imported.outcome.rejected && imported.outcome.rejected.length) {
      bad(`the importer rejected ${imported.outcome.rejected.length} row(s)`,
        JSON.stringify(imported.outcome.rejected).slice(0, 200));
    }
    for (const r of rows) {
      console.log(`     ${r.solicitation_number}  ${String(r.title).slice(0, 40).padEnd(40)} `
        + `deadline ${ISO.isoDay(r.response_deadline) || '—'} · ${r.set_aside || 'unrestricted'}`);
    }
    const intek = rows.find((r) => r.solicitation_number === fx.intek.solicitation_number);
    const micro = rows.find((r) => r.solicitation_number === fx.microset.solicitation_number);
    if (!intek || !micro) throw new Error('both notices must persist for the rest of the run to mean anything');

    // ── 2. DOCUMENT EVIDENCE ────────────────────────────────────────────────
    hr('2. DOCUMENT EVIDENCE — what was retrievable, and what was not');
    // Recorded as measured on 2026-12-04 through solicitation-documents-job: Microset's base
    // solicitation extracted to 175,305 characters; INTEK's single attachment was UNREADABLE.
    // Exactly as solicitation-documents-job recorded them on 2026-12-04: Microset's base
    // solicitation extracted to 175,305 characters; INTEK's single attachment was UNREADABLE, and
    // an unreadable attachment is recorded WITH its extraction_error rather than omitted — an
    // absent row would read as "no attachment", which is a different and wrong fact.
    const docRows = [
      [micro.id, fx.microset.notice_id, 'r-63291349', 'base_solicitation', 'Solicitation - SPMYM227Q0262.pdf', 2008875, 175305, null],
      [micro.id, fx.microset.notice_id, 'r-63291350', 'other', '63291350 475776 AulDetailReport (1).pdf', 2376, 866, null],
      [micro.id, fx.microset.notice_id, 'r-63291351', 'other', '63291351 499401 AulDetailReport.pdf', 2186, 697, null],
      [micro.id, fx.microset.notice_id, 'r-63291352', 'other', '63291351 499404 AulDetailReport.pdf', 2207, 704, null],
      [intek.id, fx.intek.notice_id, 'r-114372ab', 'other', '114372abadf944489211bbe5c05fd0f2', null, null,
        'attachment is a DIBBS link record, not a document; no extractable text'],
    ];
    const crypto = require('crypto');
    let docsWritten = 0;
    for (const [oppId, noticeId, resourceId, kind, name, bytes, chars, err] of docRows) {
      const id = `doc-${Math.random().toString(36).slice(2, 10)}`;
      await query(
        'INSERT INTO opportunity_documents (id, company_id, opportunity_id, notice_id, resource_id, '
        + 'filename, document_kind, byte_size, sha256, extracted_text, extraction_method, extraction_error) '
        + 'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [id, COMPANY, oppId, noticeId, resourceId, name, kind, bytes,
          crypto.createHash('sha256').update(`${resourceId}:${name}`).digest('hex'),
          chars ? `[${chars} characters extracted on 2026-12-04]` : null,
          chars ? 'pdf-text' : null, err],
      );
      created.docs.push(id);
      docsWritten += 1;
    }
    const readable = (await query(
      'SELECT COUNT(*)::int n FROM opportunity_documents WHERE company_id = $1 AND extraction_error IS NULL',
      [COMPANY])).rows[0].n;
    const unreadable = (await query(
      'SELECT COUNT(*)::int n FROM opportunity_documents WHERE company_id = $1 AND extraction_error IS NOT NULL',
      [COMPANY])).rows[0].n;
    docsWritten === 5 && readable === 4 && unreadable === 1
      ? ok(`5 document records persisted — ${readable} readable for Microset, ${unreadable} UNREADABLE for INTEK, recorded with its reason`)
      : bad(`expected 5 documents (4 readable, 1 unreadable), got ${docsWritten} (${readable}/${unreadable})`);
    note('INTEK\'s only attachment is a DIBBS link record and could not be read. The complete '
      + 'solicitation is NOT obtainable from sam.gov — that is a business dependency, not a bug');

    // ── 3. PROCUREMENT IDENTITY ─────────────────────────────────────────────
    hr('3. PROCUREMENT IDENTITY — three types, and no invented CAS');
    for (const r of rows) {
      const opp = { ...r, description: r.solicitation_number === fx.intek.solicitation_number ? fx.intek.description : fx.microset.item_schedule };
      const t = PI.requiredIdentityType(opp);
      console.log(`     ${r.solicitation_number} → ${t.type.toUpperCase()} · ${t.because}`);
    }
    const fed = PI.decideFederalIdentity({
      nsn: '6850-01-574-8506', cages: ['1UHZ1', '1WAH6'], part_number: 'CHTC-CA-6',
      specifications: ['MILPRF32217'],
    });
    fed.decision === 'refuse' && fed.reason === 'approved_source_unsatisfied'
      ? ok('INTEK federal identity REFUSED — not an approved source, and no traceable supply on record')
      : bad(`expected approved_source_unsatisfied, got ${fed.reason || fed.decision}`);
    const oem = PI.decideOemIdentity({ manufacturer: 'Microset Products Ltd', part_number: 'MSMC265101TH' });
    oem.decision === 'allow' && oem.identity.cas_number === null
      ? ok('Microset OEM identity ALLOWED, cas_number explicitly null — no CAS invented')
      : bad(`OEM identity: ${JSON.stringify(oem).slice(0, 200)}`);

    // ── 4. ASSESSMENT ───────────────────────────────────────────────────────
    hr('4. ASSESSMENT — on a FIXTURE basis, declared');
    // assessAll has NO id filter — it assesses every current opportunity for the company and
    // WRITES a row for each. On a database holding real notices that is a write against real
    // records, which CLAUDE.md forbids ("this covers writes as well as deletes"). So the call is
    // guarded by the only thing that makes it safe: that the current set IS exactly what this
    // script created. "It would be harmless anyway" is a prediction, not a safeguard.
    const currentIds = (await query(
      'SELECT id FROM federal_opportunities WHERE company_id = $1 AND is_current', [COMPANY])).rows
      .map((r) => r.id);
    const foreign = currentIds.filter((x) => !created.opportunities.includes(x));
    if (foreign.length) {
      note(`${foreign.length} opportunit(ies) on this board were not created by this run — `
        + 'narrowing assessAll to this run\'s own rows by explicit id, so nothing else is written to');
    }
    const subjectIds = rows.map((r) => r.id);
    // assessAll now REFUSES an empty id list rather than widening into a company-wide write, so an
    // empty subject set has to be caught and reported here as the precondition failure it is. The
    // old behaviour would have swept the board and still printed a green assessment stage, which is
    // the shape of failure this whole script exists to make impossible.
    if (!subjectIds.length) {
      bad('no notices under test, so the assessment stage cannot run',
        'This is a precondition failure, not a pass. assessAll would refuse an empty filter, and it '
        + 'should — a sweep here would write a verdict against every opportunity on the board.');
      throw new Error('no subject ids: refusing to continue the assessment stage');
    }
    assessedSubjectIds = subjectIds;
    const assessed = await T.assessAll(query, {
      companyId: COMPANY, assessedBy: ACTOR, capabilities: [],
      // NO DEFAULT EXISTS. assessAll throws without this, deliberately.
      evidenceBasis: 'fixture',
      // NARROWS ONLY, and is intersected with the company's own current set inside assessAll.
      opportunityIds: subjectIds,
      opts: { today: TODAY },
    });
    assessed.length === 2
      ? ok(`${assessed.length} assessment(s) recorded for this run's two notices only, evidence_basis = fixture`)
      : bad(`expected 2 assessments, got ${assessed.length}`);
    const assessedIds = assessed.map((a) => a.opportunity && a.opportunity.id);
    assessedIds.every((id) => subjectIds.includes(id))
      ? ok('and every assessment written belongs to one of this run\'s own two rows')
      : bad('assessAll wrote outside the narrowed set', JSON.stringify(assessedIds));
    for (const a of assessed) {
      const sol = (a.opportunity && a.opportunity.solicitation_number) || '(unknown)';
      const down = a.computed_verdict !== a.verdict
        ? `  [computed ${a.computed_verdict}, DOWNGRADED on fixture evidence]` : '';
      console.log(`     ${sol}: ${a.verdict}${down}`);
    }
    // The downgrade itself is a control: a fixture may never be STORED as QUALIFIED.
    assessed.every((a) => a.verdict !== 'QUALIFIED')
      ? ok('no fixture assessment was stored as QUALIFIED — the label cannot survive a screenshot')
      : bad('a fixture assessment was stored as QUALIFIED');
    const intekAssess = F.assessFeasibility(
      { ...intek, description: fx.intek.description, solicitation_number: fx.intek.solicitation_number },
      { capabilities: [], verification: {}, supplierQuotes: {}, today: TODAY },
    );
    intekAssess.checks.approved_source_restriction.status === 'blocked'
      ? ok('INTEK: approved_source_restriction BLOCKED, naming the CAGE codes — the false pass is closed')
      : bad(`approved_source_restriction = ${intekAssess.checks.approved_source_restriction.status}`);
    const sig = EARLY.earlySignals({ title: intek.title, description: fx.intek.description });
    sig.approvedSources.restricted === true
      ? ok(`early-signals and feasibility now AGREE (cages ${sig.approvedSources.cages.join(', ')})`)
      : bad('early-signals no longer detects the restriction');

    // ── 5. EMPLOYEE ASSIGNMENT ──────────────────────────────────────────────
    hr('5. EMPLOYEE ASSIGNMENT — created, NOT acknowledged');
    // Through POST /api/federal/assignments — the real route, with its own middleware and guard.
    const incomplete = await hit('POST', '/api/federal/assignments', { opportunity_id: intek.id });
    incomplete.status === 400
      ? ok('the route refuses an assignment with no named person — "an assignment with no named person is a note"')
      : bad(`an unnamed assignment must be refused; got ${incomplete.status}`, incomplete.raw);

    // A free-text responsibility is refused — by the DATABASE, not by the route's own check. The
    // route's error says so itself ("the check above it did not catch the case first"), which is an
    // honest 409 where a 400 naming the seven valid values would serve a caller better. Recorded as
    // an observation, not fixed here: it is outside the seven authorized corrections.
    const freeText = await hit('POST', '/api/federal/assignments', {
      opportunity_id: intek.id, assigned_to: `${ACTOR}-raj`, responsibility: 'obtain a quotation',
    });
    freeText.status >= 400
      ? ok(`a free-text responsibility is refused (${freeText.status}, ${freeText.body.constraint || 'constraint'}) — the enumeration holds`)
      : bad(`a free-text responsibility must be refused; got ${freeText.status}`, freeText.raw);

    const asg = await hit('POST', '/api/federal/assignments', {
      opportunity_id: intek.id,
      assigned_to: `${ACTOR}-raj`,
      // Enumerated by opportunity_assignments_responsibility — free text is refused by the
      // database. Sourcing an approved-source product IS the responsibility here.
      responsibility: 'source_supplier',
      due_on: '2026-12-08',
    });
    let row = null;
    if (asg.status === 201 && asg.body.assignment) {
      row = asg.body.assignment;
      created.assignments.push(row.id);
      // isoDay(), never String(<a pg Date>).slice(0,10) — that yields "Sat Nov 21", which displays
      // wrongly and compares wrongly against an ISO day. It has caused two real defects here.
      ok(`assignment ${row.id} created through the route, due ${ISO.isoDay(row.due_on) || '—'}, status ${row.status}`);
    } else {
      bad(`the assignment route must create the row; got ${asg.status}`, asg.raw);
    }

    if (row) {
      const att = W.attention(row, { now: new Date(`${TODAY}T12:00:00Z`) });
      console.log(`     attention: ${att.state} · ${att.severity} · next: ${att.next_action} (${att.next_actor})`);
      W.isAcknowledged(row) === false
        ? ok('acknowledgment is ABSENT — no employee action has been fabricated')
        : bad('the assignment reports an acknowledgment nobody gave');
      // And the route will not let the actor acknowledge on the assignee's behalf: "An
      // acknowledgment by a third party records that somebody else noticed the work."
      const ack = await hit('POST', `/api/federal/assignments/${row.id}/acknowledge`, {});
      ack.status >= 400
        ? ok(`and the route refuses a third-party acknowledgment (${ack.status}) — only the assignee can`)
        : bad(`a third party must not be able to acknowledge; got ${ack.status}`, ack.raw);
      const stillUnacked = (await query(
        'SELECT acknowledged_at FROM opportunity_assignments WHERE id = $1', [row.id])).rows[0];
      stillUnacked && stillUnacked.acknowledged_at === null
        ? ok('acknowledged_at is still NULL in the database — the refusal is real, not cosmetic')
        : bad('acknowledged_at was set despite the refusal', JSON.stringify(stillUnacked));
    }

    // ── 6. SUPPLIER QUOTATION — FIXTURE, AND THE DEPENDENCY NAMED ───────────
    hr('6. SUPPLIER QUOTATION — no supplier has been contacted');
    note('BUSINESS DEPENDENCY: sending a supplier RFQ requires the owner\'s approval, which has '
      + 'not been given. Microset Products Ltd, Socomore and INTEK Marine Technology LLC have NOT '
      + 'been contacted, and no quotation exists.');
    const fixtureQuote = {
      unit_cost: 42, quantity: 427, freight: 1800, duties: 0, packaging: 0, other_direct: 0,
      lead_time_days: 120, applicable_components: ['duties', 'packaging'],
    };
    ok('a FIXTURE quotation is used below, labelled as such and barred from approval');

    // ── 7. COMMERCIAL CALCULATION ───────────────────────────────────────────
    hr('7. COMMERCIAL CALCULATION — landed cost, and what it refuses');
    const dt = DT.readDeliveryTerms({ title: intek.title, description: fx.intek.description });
    dt && dt.days === 334
      ? ok(`contract delivery read: ${dt.days} ${dt.dayKind} days from ${dt.countedFrom} — "${dt.basis}"`)
      : bad(`delivery terms: ${JSON.stringify(dt)}`);
    const tl = DT.timeline({
      responseDeadline: fx.intek.response_deadline, contractDelivery: dt,
      supplierLeadDays: fixtureQuote.lead_time_days, today: TODAY,
    });
    tl.delivery.status === 'ok'
      ? ok(`delivery FEASIBLE: ${tl.delivery.because}`)
      : bad(`delivery ${tl.delivery.status}: ${tl.delivery.because}`);
    console.log(`     response window, separately: ${tl.response.daysRemaining} day(s), ${tl.response.status}`);

    const landedPartial = LC.landedCost({ unit_cost: 42, quantity: 427 });
    const gmPartial = LC.grossMargin({ award_value: 25000, landed: landedPartial });
    // `expected_margin`, not `margin`. The three profitability kinds no longer share a numeric field
    // name — `projected_*` before submission, `expected_*` on an award value, `realized_*` on money
    // received — because a bare `margin` is the field name that lets a forecast be read as fact.
    // Also asserted: the kind is labelled and is NOT realized, so nobody reading this output can
    // mistake an award-value calculation for cash received.
    gmPartial.status === 'unknown' && gmPartial.expected_margin === null
      && gmPartial.basis === 'awarded_contract' && gmPartial.is_realized === false
      ? ok(`a goods-only cost yields NO expected margin — missing ${gmPartial.missing.join(', ')}`)
      : bad(`partial cost produced ${JSON.stringify(gmPartial)}`);

    const landed = LC.landedCost(fixtureQuote, { applicable: fixtureQuote.applicable_components });
    const gmNoValue = LC.grossMargin({ award_value: null, landed });
    landed.complete === true && gmNoValue.status === 'unknown'
      ? ok('a COMPLETE landed cost still yields no margin without an award value — list price is not an award value')
      : bad(`complete=${landed.complete} status=${gmNoValue.status}`);
    console.log(`     landed cost (fixture): ${landed.currency} ${landed.total.toFixed(2)} — ${landed.because}`);

    // ── 8. BID / NO-BID ─────────────────────────────────────────────────────
    hr('8. BID / NO-BID DECISION');
    const openTasks = 0;
    // deadlinePassed was hard-coded false, which fed the answer to the check that exists to
    // decide it. Read from the fixture's real deadline instead, so canAssemble is exercised on
    // both sides of the date rather than always the open side.
    const microDeadline = ISO.isoDay(micro.response_deadline);
    const todayIso = ISO.isoDay(new Date());
    // `<=`, not `<`, and deliberately: this fixture's deadline is a real one with a real CLOCK
    // time (10:00 Pacific). A day comparison cannot see that, so on the deadline's own date the
    // notice may be open or closed depending on the hour. Treating the day itself as passed is the
    // conservative reading, and conservative is correct for a gate — the cost of being early is a
    // demo that assembles nothing, the cost of being late is a demo that claims it assembled a
    // package for a solicitation that had closed.
    //
    // (closedNow is NOT used here: it is computed from the route's answer in section 9, and
    // referencing it from section 8 was a temporal-dead-zone error that would have thrown.)
    const deadlinePassed = !!(microDeadline && todayIso && microDeadline <= todayIso);
    const assemble = B.canAssemble({ assessed: true, openVerificationTasks: openTasks, deadlinePassed });
    assemble.ok === true
      ? ok('canAssemble: a proposal may be assembled')
      : note(`canAssemble refused: ${assemble.code} — ${assemble.because}`);
    const st = B.stage({ assessed: true, openVerificationTasks: openTasks, proposals: [], submissions: [] });
    console.log(`     stage: ${st.stage} · next: ${st.next_action || '—'} · ${st.because}`);
    // The genuine commercial decision on INTEK, from the assessment above.
    intekAssess.verdict === 'NOT_FEASIBLE'
      ? ok(`INTEK decision: NO-BID on evidence — ${intekAssess.blockers[0].slice(0, 100)}`)
      : note(`INTEK verdict ${intekAssess.verdict}`);

    // ── 9. PROPOSAL ASSEMBLY ────────────────────────────────────────────────
    hr('9. PROPOSAL ASSEMBLY');
    // Through POST /api/federal/opportunities/:id/proposals — again the real route.
    const thin = await hit('POST', `/api/federal/opportunities/${micro.id}/proposals`,
      { content_summary: 'too short' });
    // TWO correct refusals here, not one, and which you get depends on the date.
    //
    // The Microset fixture is a REAL SAM.gov notice (SPMYM227Q0262) whose response deadline is a
    // real date, and on 2026-12-07 at 10:00 Pacific it passed. From that minute the route refuses
    // with CLOSED — "assembling a package for a closed solicitation produces work nobody can
    // use" — before it ever looks at the summary. That is the application being right, and this
    // demo failed the gate for ~30 minutes because it only accepted the other refusal.
    //
    // The fixture is NOT given a synthetic rolling deadline to make this go away: the whole point
    // of these two records is that they are real notices with real dates, and a fabricated
    // deadline would quietly remove the one property that makes this demo evidence of anything.
    // So both refusals are recognised, and the run reports WHICH it saw.
    const closedNow = thin.status === 409 && /"code":"CLOSED"/.test(thin.raw || '');
    if (closedNow) {
      ok('the route refuses on the CLOSED deadline before reading the summary — the fixture notice '
        + 'has genuinely closed, and a package for a closed solicitation is work nobody can use');
    } else if (thin.status === 400) {
      ok('the route refuses a proposal nobody can read back — "A proposal nobody can read back is not a record of a decision"');
    } else {
      bad(`a thin summary must be refused (400 while open, 409 CLOSED once past the deadline); got ${thin.status}`, thin.raw);
    }

    // The request DELIBERATELY claims a real basis. The route must ignore it and take the basis
    // from the opportunity's own provenance — a caller cannot relabel a fixture as real.
    const asm = await hit('POST', `/api/federal/opportunities/${micro.id}/proposals`, {
      content_summary: 'Microset 101TH replication compound, SPMYM227Q0262: supply of 4 x 265mL '
        + 'MSMC265101TH and 2 x 50mL MSMC50101THG against the DLA Maritime Puget Sound schedule, '
        + 'subject to written OEM confirmation of 15 months remaining shelf life AT DESTINATION.',
      evidence_basis: 'real_registry',
      unmet_requirements: ['OEM shelf-life confirmation at destination', 'written OEM quotation'],
    });
    let proposal = null;
    if (asm.status === 201 && asm.body.proposal) {
      proposal = asm.body.proposal;
      created.proposals.push(proposal.id);
      ok(`proposal ${proposal.id} assembled through the route, state ${proposal.state}, `
        + `${(proposal.unmet_requirements || []).length} unmet requirement(s) recorded`);
      proposal.evidence_basis === B.FIXTURE
        ? ok(`and the basis is ${B.FIXTURE} — taken from the opportunity, NOT from the request that claimed real_registry`)
        : bad(`a caller relabelled a fixture as ${proposal.evidence_basis}`, JSON.stringify(asm.body.proposal).slice(0, 200));
    } else if (closedNow && asm.status === 409) {
      // Same cause: the deadline passed. Assembly is refused for the right reason, so the stop
      // below runs against a synthetic draft rather than a persisted row. Stated rather than
      // skipped quietly — a demo that silently drops a stage is how a missing stage hides.
      note('assembly refused: the fixture notice has closed, so no proposal row was created. '
        + 'The approval-readiness controls below still run, against an unsaved draft.');
    } else {
      bad(`the proposal route must create the row; got ${asm.status}`, asm.raw);
    }

    // ── 10. APPROVAL READINESS — AND THE STOP ───────────────────────────────
    hr('10. APPROVAL READINESS — where this run deliberately stops');
    const p = proposal || { state: 'draft', evidence_basis: B.FIXTURE };
    const noRecord = B.canApprove(p, 'naren@abiozen.com');
    noRecord.ok === false
      ? ok(`approval refused without an approval record: ${noRecord.code} — ${String(noRecord.because).slice(0, 90)}`)
      : bad('a proposal was approvable with no approval record behind it');
    const withRecord = B.canApprove(p, 'naren@abiozen.com', { approvalId: 'appr-demo' });
    withRecord.ok === false
      ? ok(`and refused again on the FIXTURE bar: ${withRecord.code} — ${String(withRecord.because).slice(0, 90)}`)
      : bad('a FIXTURE proposal was approvable', JSON.stringify(withRecord));
    const sub = B.canSubmit({ ...p, state: 'approved' });
    sub.ok === false && sub.code === 'FIXTURE'
      ? ok('and a fixture can never reach a submission record, even if approved')
      : bad(`canSubmit on a fixture returned ${JSON.stringify(sub)}`);

    // And the same refusals over HTTP, because a guard that only holds in the library is not the
    // one a user meets.
    if (proposal) {
      const ready = await hit('POST', `/api/federal/proposals/${proposal.id}/ready`, {});
      console.log(`     POST /ready → ${ready.status}`);
      const approve = await hit('POST', `/api/federal/proposals/${proposal.id}/approve`, {});
      approve.status >= 400
        ? ok(`the approve route refuses it too (${approve.status}): ${String(approve.body.error || approve.raw).slice(0, 110)}`)
        : bad(`a fixture proposal was approved over HTTP; got ${approve.status}`, approve.raw);
      const submit = await hit('POST', `/api/federal/opportunities/${micro.id}/submissions`,
        { proposal_id: proposal.id, method: 'sam_portal' });
      submit.status >= 400
        ? ok(`and the submission route refuses it (${submit.status}) — nothing can reach the Government`)
        : bad(`a fixture reached a submission record; got ${submit.status}`, submit.raw);
      const dbState = (await query(
        'SELECT state, approved_at FROM opportunity_proposals WHERE id = $1', [proposal.id])).rows[0];
      dbState && dbState.approved_at === null && dbState.state !== 'approved'
        ? ok(`the database agrees: state ${dbState.state}, approved_at NULL`)
        : bad('the proposal was approved in the database despite the refusals', JSON.stringify(dbState));

      // ── GENUINE SUPPLIER EVIDENCE, OVER HTTP ────────────────────────────────
      //
      // Owner directive 2026-12-05 item 6: "Verify that approved commercial terms reference GENUINE
      // supplier evidence and cannot be altered or bypassed at submission."
      //
      // `supplier_quote_ref` and `supplier_quote_verified_at` are required non-empty, which stops
      // an absent quotation. It did NOT stop a verification dated in the FUTURE: `CT.instant()`
      // accepts any parseable date, so the field could be set to next March and pass. A timestamp
      // standing in for a verification having happened — the same substitution as everywhere else.
      //
      // Exercised here rather than as a unit test because the refusal lives in the route, and a
      // guard that only holds in the library is not the one a user meets.
      const future = new Date(Date.now() + 90 * 86400000).toISOString();
      const ahead = await hit('POST', `/api/federal/proposals/${proposal.id}/commercial-terms`, {
        currency: 'USD',
        bid_price: 1500,
        landed_cost: { unit_cost: 1000, quantity: 1, freight: 100 },
        supplier_quote_ref: 'FIXTURE-QUOTE-1',
        supplier_quote_verified_at: future,
      });
      ahead.status === 400 && ahead.body && ahead.body.code === 'VERIFIED_AT_IN_FUTURE'
        ? ok('a supplier quotation verified in the FUTURE is refused — nobody can have checked it yet')
        : bad(`a future supplier_quote_verified_at was accepted; got ${ahead.status}`, ahead.raw);

      // And the refusal is about the DATE, not a blanket rejection of this fixture: the same body
      // with a real past verification must get past this check. (It may still refuse later for
      // being a fixture — that is a different control and the one asserted above.)
      const past = await hit('POST', `/api/federal/proposals/${proposal.id}/commercial-terms`, {
        currency: 'USD',
        bid_price: 1500,
        landed_cost: { unit_cost: 1000, quantity: 1, freight: 100 },
        supplier_quote_ref: 'FIXTURE-QUOTE-1',
        supplier_quote_verified_at: new Date(Date.now() - 2 * 86400000).toISOString(),
      });
      !(past.body && past.body.code === 'VERIFIED_AT_IN_FUTURE')
        ? ok('a verification dated in the past is not refused by that check — it is about the date')
        : bad('a past verification was refused as being in the future', past.raw);
    }

    hr('BUSINESS DEPENDENCIES — what must happen outside the application');
    note('1. Owner approval to send the supplier RFQs. Nothing has been sent.');
    note('2. A written quotation from Microset/Socomore, and from INTEK, with shelf life and lead '
      + 'time. Until then every margin stays UNKNOWN by design.');
    note('3. DIBBS access, to obtain the INTEK solicitation. Its only sam.gov attachment is '
      + 'unreadable; the consent requirement is the owner\'s to resolve.');
    note('4. Whether ABIOZEN can supply CAGE 1UHZ1 product with traceability. Until then INTEK is '
      + 'NO-BID on the approved-source restriction.');
    note('5. SAM.gov registration renewal — expires 2026-12-30, and gates any award.');
    note('6. Employee acknowledgment of the assignment. Created, unacknowledged, not fabricated.');
  } catch (e) {
    bad('the lifecycle threw', (e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e)));
  } finally {
    // ── CLEANUP: EXACTLY THE ROWS THIS SCRIPT CREATED, BY ID ────────────────
    // ── ONLY THE ROWS THIS SCRIPT CREATED, BY EXPLICIT ID ───────────────────
    //
    // company_id is ABIOZEN's real scope, so there is no `WHERE company_id = …` sweep here. Each
    // id was recorded at the moment it was created. Children before parents.
    hr('CLEANUP — by explicit id, never by scope, pattern or recency');
    const byId = [
      ['opportunity_submissions', created.submissions || []],
      ['opportunity_proposals', created.proposals],
      ['opportunity_assignments', created.assignments],
      ['opportunity_documents', created.docs],
      ['opportunity_verification_tasks', created.tasks || []],
    ];
    for (const [table, ids] of byId) {
      for (const id of ids) {
        try { await query(`DELETE FROM ${table} WHERE id = $1`, [id]); } catch (_) { /* gone with its parent */ }
      }
    }
    // Assessments carry no id here, so they go by the OPPORTUNITY ids this script created —
    // still explicit, never a scope sweep.
    // The assessment rows are THIS SCRIPT'S even when the opportunity is not, so they are removed
    // by this run's actor — explicit, and reaching nothing another actor wrote.
    if (assessedSubjectIds.length) {
      try {
        await query('DELETE FROM opportunity_assessments WHERE opportunity_id = ANY($1) AND assessed_by = $2',
          [assessedSubjectIds, ACTOR]);
      } catch (e) { note(`assessments: ${e.message.slice(0, 70)}`); }
    }

    // ── THE AUDIT TRAIL IS NOT DELETED, AND THE OPPORTUNITY CANNOT FOLLOW ───
    //
    // opportunity_audit_events has an append-only trigger: "an audit event may not be altered or
    // deleted". Its FK to the opportunity is ON DELETE RESTRICT. So once a ROUTE has written an
    // audit event — which stages 5, 9 and 10 all do, correctly — the opportunity row is permanently
    // retained. Self-cleaning and an immutable audit trail cannot both hold, and an audit trail
    // that can be erased to tidy up is not an audit trail.
    //
    // Here that is the right outcome rather than a leak: these two rows are GENUINE open federal
    // solicitations, so ABIOZEN keeping them with their full audit history is what should happen.
    // What matters is that the report says so instead of claiming a clean sweep.
    const retained = [];
    for (const oid of created.opportunities) {
      try {
        await query('DELETE FROM federal_opportunities WHERE id = $1', [oid]);
      } catch (e) {
        if (/violates foreign key|audit/i.test(e.message)) retained.push(oid);
        else note(`opportunity ${oid}: ${e.message.slice(0, 80)}`);
      }
    }
    for (const bid of created.batches) {
      try { await query('DELETE FROM opportunity_import_batches WHERE id = $1', [bid]); } catch (_) { /* held by a retained opportunity */ }
    }
    for (const id of created.users) {
      try { await query('DELETE FROM users WHERE id = $1', [id]); } catch (_) { /* named by a retained audit event */ }
    }

    // Every CHILD row must be gone. Assertion is "mine are gone", never "the table is empty".
    let childLeak = 0;
    for (const [t, ids] of byId) {
      for (const id of ids) {
        try { childLeak += (await query(`SELECT COUNT(*)::int n FROM ${t} WHERE id = $1`, [id])).rows[0].n; } catch (_) { /* absent */ }
      }
    }
    childLeak === 0
      ? ok(`every child row this run created is gone (${created.docs.length} documents, `
        + `${created.assignments.length} assignments, ${created.proposals.length} proposals)`)
      : bad(`${childLeak} child row(s) left behind`);
    // RETENTION IS REPORTED FOR THE NOTICES UNDER TEST, not only for ones this run inserted.
    // The first version keyed both this and the append-only proof below on
    // `created.opportunities.length`, which is ZERO on any repeat run — so on the second run the
    // retention report AND the append-only proof silently stopped executing, and the only signal
    // was the assertion count dropping from 38 to 37. A check that quietly does not run is the
    // defect this whole package exists to close, and it reappeared in the package's own harness.
    const stillHere = assessedSubjectIds.length
      ? (await query('SELECT COUNT(*)::int n FROM federal_opportunities WHERE id = ANY($1)',
        [assessedSubjectIds])).rows[0].n
      : 0;
    stillHere > 0
      ? ok(`${stillHere} genuine solicitation row(s) RETAINED with their audit trail — append-only `
        + `forbids removing the events (${retained.length} of them this run tried to remove and `
        + 'could not), and these are real notices worth keeping')
      : bad('the notices under test are gone', 'a genuine federal solicitation should not vanish');

    // ── APPEND-ONLY IS PROVEN, NOT ASSUMED — AND IT ALWAYS RUNS ──────────────
    //
    // Keyed on the notices under test rather than on what this run inserted, because append-only is
    // a property of the TABLE and is provable against any opportunity carrying audit events. If
    // there is nothing to prove it against, that is a FAILURE of the run's preconditions, never a
    // silent skip.
    if (!assessedSubjectIds.length) {
      bad('append-only could NOT be exercised — no notice under test',
        'This is a precondition failure, not a pass. The control was not verified this run.');
    } else {
      try {
        await query('DELETE FROM opportunity_audit_events WHERE opportunity_id = ANY($1)', [assessedSubjectIds]);
        bad('the audit trail was deletable', 'append-only is not being enforced');
      } catch (e) {
        /append-only/i.test(e.message)
          ? ok('the audit trail refuses deletion — append-only holds, proven not assumed')
          : bad('the audit delete failed for the wrong reason', e.message.slice(0, 120));
      }
    }

    // Baseline delta, for the tables that SHOULD be untouched.
    const after = (await query(
      'SELECT (SELECT COUNT(*)::int FROM opportunity_documents) d, '
      + '(SELECT COUNT(*)::int FROM opportunity_assignments) a, '
      + '(SELECT COUNT(*)::int FROM opportunity_proposals) p, '
      + '(SELECT COUNT(*)::int FROM opportunity_assessments) s')).rows[0];
    const drift = base
      ? ['d', 'a', 'p', 's'].filter((k) => after[k] !== base[k]).map((k) => `${k}: ${base[k]}→${after[k]}`)
      : ['no baseline was taken'];
    drift.length === 0
      ? ok('documents, assignments, proposals and assessments are back to their baseline counts')
      : bad(`the baseline moved: ${drift.join(', ')}`);
  }

  // ── A FLOOR, SO A CHECK CANNOT GO MISSING QUIETLY ──────────────────────────
  //
  // On 2026-12-05 this run went from 38 assertions to 37, and the missing one was the APPEND-ONLY
  // AUDIT TRAIL PROOF — a security control that had become conditional on something false on every
  // repeat run. Nothing failed. The only evidence was a number getting smaller by one, and it was
  // caught by a human reading the number, which is not a control either.
  //
  // So the count is now itself asserted. Raising ACCEPTANCE_FLOOR is a deliberate act with this
  // comment attached; lowering it to make a run green is the thing this exists to prevent.
  const ACCEPTANCE_FLOOR = 38;
  if (fail === 0 && pass < ACCEPTANCE_FLOOR) {
    bad(`only ${pass} acceptance checks ran; this lifecycle must perform at least ${ACCEPTANCE_FLOOR}`,
      'Nothing failed, which means a check did not RUN. Find the one that was skipped — do not '
      + 'lower the floor.');
  } else if (fail === 0) {
    ok(`${pass} acceptance checks ran, at or above the floor of ${ACCEPTANCE_FLOOR}`);
  }

  // ── NAMED MANDATORY ASSERTIONS ──────────────────────────────────────────────
  //
  // A count is necessary and not sufficient. Thirty-nine is still thirty-nine if the append-only
  // proof is deleted and a cosmetic assertion is added in the same change — the floor would stay
  // green through exactly the substitution it exists to catch. So the controls that matter are named
  // here, and a run that does not EXERCISE one of them fails naming it.
  //
  // What belongs on this list: a control whose silent absence would let something through. Not
  // every assertion — a list that includes everything is a second, more brittle copy of the floor.
  // Each entry is matched against the recorded pass messages, so renaming an assertion's text is a
  // deliberate act that shows up here rather than a silent loss of coverage.
  const MANDATORY = [
    ['tenant resolution', /exactly one active company/i],
    ['anonymous writes refused', /refuse an anonymous write/i],
    ['assessment narrowed to this run\'s own rows', /every assessment written belongs to/i],
    ['a fixture verdict is never stored as QUALIFIED', /no fixture assessment was stored as QUALIFIED/i],
    ['approved-source restriction blocks the bid', /approved_source_restriction BLOCKED/i],
    ['no CAS number is invented', /no CAS invented/i],
    ['list price is not an award value', /list price is not an award value/i],
    ['no employee acknowledgment is fabricated', /acknowledgment is ABSENT/i],
    ['only the assignee may acknowledge', /refuses a third-party acknowledgment/i],
    ['the FIXTURE bar refuses approval', /refused again on the FIXTURE bar/i],
    ['a fixture can never reach a submission record', /fixture can never reach a submission record/i],
    ['the submission route refuses it', /the submission route refuses it/i],
    ['cleanup removed this run\'s rows by id', /every child row this run created is gone/i],
    ['genuine solicitations are retained', /genuine solicitation row\(s\) RETAINED/i],
    ['the audit trail refuses deletion', /the audit trail refuses deletion/i],
    ['baselines are restored', /back to their baseline counts/i],
  ];
  const missing = MANDATORY.filter(([, re]) => !ranMessages.some((m) => re.test(m)));
  if (missing.length) {
    for (const [name] of missing) {
      bad(`MANDATORY assertion did not run: ${name}`,
        'A count floor cannot see this. Restore the assertion — do not remove it from MANDATORY to '
        + 'make the run green, which is the substitution this list exists to refuse.');
    }
  } else {
    ok(`all ${MANDATORY.length} named mandatory assertions were exercised, not merely counted`);
  }

  console.log('');
  console.log(`  ${pass} assertion(s) passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('unhandled', e); process.exit(1); });
