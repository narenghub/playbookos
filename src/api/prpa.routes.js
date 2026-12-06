// ── PRPA — THE AUTHENTICATED HTTP SURFACE FOR THE FEDERAL CONTRACT TRACKER ───
//
// Ruling 27 item 1. The library and the schema were built and tested before this file existed; this
// is the surface that makes them reachable from a browser, and nothing more. No business logic
// lives here that is not about HTTP: parsing a request, checking a permission, calling the library,
// shaping a response.
//
// ── WHAT THIS ROUTER WILL NOT DO ─────────────────────────────────────────────
//
// There is no endpoint that contacts a contracting officer, submits a bid, emails anybody, or
// starts an unattended harvest. Those are not omissions to be filled in later: ruling 27 item 10
// withholds the first two, the global email HOLD and three capability STOPs cover the third, and
// ruling 22 item 8 keeps SAM.gov an attended manual source. A route that existed but was disabled
// by a flag would be one flag away from doing any of them.
//
// The ONE outbound fetch in this file is POST /prpa/import/url: a human pastes one solicitation URL
// and gets one notice. It is rate-limited, it goes through the SSRF guard, and it writes an audit
// event naming the person who asked. That is manual intake, which ruling 21 item 1 asks for.
//
// ── PERMISSIONS ──────────────────────────────────────────────────────────────
//
// Federal procurement is the `procurement` tier. Every route carries authMiddleware, staffOnly,
// and a tier check. authMiddleware is listed explicitly on the `read` and `write` chains below —
// server.js does NOT mount it, and this comment claiming it did is what hid a total outage of this
// router for the life of the feature. See the note at `const read`.
//
//   read   requireTier('procurement') with GET            → procurement r/rw/own
//   write  requireTier('procurement') with POST           → procurement rw/w/own
//
// Two routes are stricter than the tier, and the reason is written at each:
//   POST /prpa/opportunities/:id/review with decision 'bid'   → adminOnly
//   POST /prpa/assess                                         → adminOnly
//
// `own` deliberately does NOT get row filtering here. Opportunities are company-scoped, not
// person-scoped: a federal notice is not owned by whoever imported it, and filtering a shared board
// by importer would hide most of it from the person reviewing. A role holding procurement:'own'
// (procurement_team) sees the whole board, which is the intent — it is the WRITE routes that matter,
// and those are gated above.

'use strict';

const express = require('express');
const { query, withTransaction } = require('../lib/db');
const { authMiddleware, staffOnly, adminOnly, requireTier } = require('../lib/core');
const T = require('../lib/office/opportunity-tracker');
const REG = require('../lib/office/capability-registry');
const RANK = require('../lib/office/opportunity-rank');
const AUDIT = require('../lib/office/opportunity-audit');
const { assessFeasibility } = require('../lib/office/fulfillment-feasibility');
const { relevantLines } = require('../lib/office/opportunity-qualify');
const { isoDay } = require('../lib/office/iso-day');
const { fetchDocument } = require('../lib/office/url-guard');
const { normalizeRow, mapHeaders, contentHash } = require('../lib/office/opportunity-normalize');
const DATASET = require('../lib/office/prpa-dataset');
// relevance, award comparables and the advice engine are reached through board.js, which is now
// the one place the board pipeline lives. Requiring them here too would invite a second copy.
const BOARD = require('../lib/office/board');
const { runHarvestAndImport, SOURCE_KEY: SAM_SOURCE_KEY } = require('../lib/connectors/sam-sgs-job');
// The cron's own name, so a stop pulled on the scheduled job also stops the manual button. One
// scope, not two that can drift apart.
const SAM_CRON = 'sam-gov-harvest-3h';

// ── WHY EVERY PATH HERE IS /prpa/tracker/* AND NOT /prpa/* ──────────────────
//
// routes.js already declares /prpa/review-queue, /prpa/capabilities, /prpa/opportunities,
// /prpa/connectors, /prpa/tasks and /prpa/export/opportunities.csv, and server.js mounts routes.js
// FIRST. The first mount wins, so a path declared in both becomes dead code in the second — this
// router's handlers would never have run, and the only symptom would have been the old page's data
// appearing on the new one.
//
// Those older endpoints serve the existing "Federal Pipeline" page and have different semantics
// (its review queue is by criterion, not by opportunity). Replacing them would break that page, so
// this surface takes its own prefix instead. scripts/check-prpa-route-collisions.js fails the build
// if the two files ever declare the same path.
const router = express.Router();

// ── limits ───────────────────────────────────────────────────────────────────
// A pasted CSV is a text body, and the body parser's own limit is generous for JSON. 6 MB is about
// 25,000 SAM rows — far more than a manual paste — and refusing above it is cheaper than importing it.
const MAX_CSV_BYTES = 6 * 1024 * 1024;
const MAX_URL_FETCH_BYTES = 4 * 1024 * 1024;

// Manual URL intake is rate-limited per user, in memory. In-memory is honest about what it is: one
// process, reset on restart. It is here to stop a loop in a browser tab turning an attended tool
// into the unattended harvester ruling 22 item 8 forbids, not to defend against an attacker who
// already holds a staff token.
const URL_INTAKE_WINDOW_MS = 60_000;
const URL_INTAKE_MAX_PER_WINDOW = 10;
const urlIntakeHits = new Map();

function urlIntakeAllowed(userId) {
  const now = Date.now();
  const hits = (urlIntakeHits.get(userId) || []).filter((t) => now - t < URL_INTAKE_WINDOW_MS);
  if (hits.length >= URL_INTAKE_MAX_PER_WINDOW) {
    urlIntakeHits.set(userId, hits);
    return { allowed: false, retryInMs: URL_INTAKE_WINDOW_MS - (now - hits[0]) };
  }
  hits.push(now);
  urlIntakeHits.set(userId, hits);
  return { allowed: true };
}

// ── company resolution ───────────────────────────────────────────────────────
// Every kernel table is company-welded, so every query needs a company id. It comes from the
// database, never from the request: a company_id in a body or a query string would let any staff
// account read another company's board by changing one parameter.
async function resolveCompany(req, res, next) {
  try {
    const slug = process.env.PRPA_COMPANY_SLUG || 'abiozen';
    const r = await query(
      // display_name is the column; aliased so the rest of this file reads `.name`.
      `SELECT id, slug, display_name AS name FROM companies
        WHERE slug = $1 AND status = 'active' LIMIT 1`, [slug]);
    if (!r.rows.length) {
      return res.status(503).json({
        error: 'PRPA is not provisioned: no active company record',
        code: 'company_missing',
        detail: `expected an active company with slug "${slug}". Run the migrations and seed the company row.`,
      });
    }
    req.prpaCompany = r.rows[0];
    return next();
  } catch (e) {
    // to_regclass rather than a bare message, so a missing SCHEMA reads differently from a broken DB.
    const missing = /relation "companies" does not exist/i.test(e.message);
    return res.status(503).json({
      error: missing ? 'PRPA schema is not applied' : 'PRPA could not resolve the company',
      code: missing ? 'schema_missing' : 'company_lookup_failed',
      detail: missing ? 'run: node scripts/migrate.js' : e.message,
    });
  }
}

const actorOf = (req) => (req.user && (req.user.email || req.user.id)) || 'unknown';
const roleOf = (req) => (req.user && req.user.role) || null;

// Audit failures are reported, never swallowed and never fatal. See opportunity-audit.js.
async function audit(req, fields) {
  const r = await AUDIT.record(query, {
    companyId: req.prpaCompany.id, actor: actorOf(req), actorRole: roleOf(req), ...fields,
  });
  if (!r.ok) console.error(`[prpa] AUDIT WRITE FAILED action=${fields.action}: ${r.error}`);
  return r;
}

// authMiddleware IS LISTED HERE, EXPLICITLY, AND MUST STAY.
//
// The header of this file used to say "Every route carries authMiddleware (mounted by server.js)".
// That was never true. server.js applies authMiddleware NOWHERE globally — routes.js passes it as
// the first handler argument on each of its own routes, and this file did not even
// import it. So req.user was always undefined here, staffOnly passed it through (it guards with
// `req.user && req.user.role`), and requireTier threw on `req.user.role` at core.js:136.
//
// The result, measured against production on 2026-11-08: every /api/prpa/tracker/* route answered
// 500 with Express's default HTML error page. The SPA parsed that HTML as JSON and showed "The
// board could not load — Unexpected token '<'". The federal contracts board and its CSV export had
// never worked for anyone, authenticated or not, since the feature shipped.
//
// It failed CLOSED — no data was served to an anonymous caller — so this was a liveness defect, not
// a disclosure. But "the comment says a middleware is mounted elsewhere" is not a mounting, and the
// only way to know is to list it on the chain that needs it.
const read = [authMiddleware, staffOnly, requireTier('procurement'), resolveCompany];
const write = [authMiddleware, staffOnly, requireTier('procurement'), resolveCompany];

// ── 1. DATASET PROVENANCE (ruling 27 item 4) ─────────────────────────────────
// The 253 records are a reproducible DEVELOPMENT dataset, not a live feed. This endpoint is how the
// dashboard knows to say so, and it is served before anything else because every other number on
// the page is qualified by it.
router.get('/prpa/tracker/dataset', read, async (req, res) => {
  try {
    // Column names taken from the schema, not guessed: federal_opportunities records
    // first_seen_at / observed_at (there is no created_at), and a batch records imported_at.
    // Guessing created_at for both made this endpoint 500, and the dashboard's own banner — the one
    // that tells a reader the data is not live — was the thing that failed to load.
    const counts = (await query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE is_current)::int AS current,
              MAX(first_seen_at) AS first_seen,
              MAX(observed_at)   AS last_observed
         FROM federal_opportunities WHERE company_id = $1`, [req.prpaCompany.id])).rows[0];
    const batches = (await query(
      `SELECT id, source, source_detail, source_sha256, imported_by, imported_at
         FROM opportunity_import_batches WHERE company_id = $1 ORDER BY imported_at DESC LIMIT 20`,
      [req.prpaCompany.id])).rows;
    res.json({
      ...(await DATASET.describeLive(query)),
      company: { slug: req.prpaCompany.slug, name: req.prpaCompany.name },
      counts,
      batches,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 2. THE BOARD ─────────────────────────────────────────────────────────────
// One list endpoint feeding one table. Ranking, feasibility and the missing-evidence list are
// computed here rather than stored, so a change to the engine shows up without a re-import — and so
// no stale verdict can outlive the rule that produced it.
router.get('/prpa/tracker/opportunities', read, async (req, res) => {
  try {
    const f = {};
    if (req.query.biddableOnly === 'true') f.biddableOnly = true;
    if (req.query.status) f.status = String(req.query.status);
    if (req.query.noticeType) f.noticeType = String(req.query.noticeType);
    if (req.query.businessLine) f.businessLine = String(req.query.businessLine);
    if (req.query.search) f.search = String(req.query.search).slice(0, 120);

    // THE PIPELINE LIVES IN src/lib/office/board.js, NOT HERE.
    //
    // It used to be inline, which meant the only way to ask "which federal notices need action"
    // was to make an HTTP request. The decision queue needs that same answer, and asking it a
    // second way would create a second definition of "needs action" — the drift that already cost
    // this board a recorded bid decision it never displayed. What remains here is HTTP: the query
    // string in, the envelope out.
    const { opportunities, meta } = await BOARD.buildBoard(query, req.prpaCompany.id, {
      filters: f,
      scope: String(req.query.scope || 'actionable'),
      horizonDays: Number(req.query.horizonDays || BOARD.DEFAULT_HORIZON_DAYS),
      now: new Date(),
    });

    const { today, verified_capabilities: caps, count, ...board } = meta;
    res.json({
      dataset: await DATASET.describeLive(query),
      today,
      verified_capabilities: caps,
      count,
      // What the filter did, so a count that looks small can be explained rather than doubted.
      board,
      opportunities,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// pricingFor and shapeForBoard MOVED to src/lib/office/board.js — see the note in the route above.
const shapeForBoard = BOARD.shapeForBoard;

// ── 3. ONE OPPORTUNITY, WITH ITS WHOLE HISTORY ───────────────────────────────
// ── WHAT THE NOTICE ASKS FOR, AND WHAT WE HOLD AGAINST IT ────────────────────
//
// Owner directive 2026-12-06 item 1: *"Ensure feasibility assessments, supplier RFQs, profitability
// calculations and proposals consume the same authoritative requirements."*
//
// `office/requirement-matching.js` decides what we hold against what a solicitation asks for. Its
// only caller was `scripts/federal-pipeline-demo.js`, so catalogue matching did not happen in the
// product and `requirement_matches` held zero rows. This composes the two existing pure modules —
// extraction and matching — rather than adding a third that does either job again.
//
// ⚠️ ABSENT IS NOT EMPTY, and the matcher depends on the difference. It reads
// `Array.isArray(sources.abiozenProducts)` to decide whether the authoritative marketplace was
// CONSULTED: `[]` means we asked and it holds nothing, `undefined` means we never asked. So a
// query that fails yields `undefined` here, never `[]` — collapsing those two is how an unasked
// question gets reported as a negative answer.
async function catalogueSources(q) {
  const get = async (sql) => {
    try { return (await q(sql)).rows; } catch { return undefined; }
  };
  return {
    pricing: await get('SELECT * FROM molecule_pricing LIMIT 1000'),
    skus: await get('SELECT * FROM skus WHERE is_active = 1 LIMIT 1000'),
    supplierProducts: await get('SELECT * FROM supplier_products LIMIT 1000'),
    // The authoritative marketplace is reached through a separate, production-only connector. In
    // staging and local it is genuinely absent, and `undefined` says exactly that.
    abiozenProducts: undefined,
  };
}

router.get('/prpa/tracker/opportunities/:id', read, async (req, res) => {
  try {
    const h = await AUDIT.history(query, req.prpaCompany.id, String(req.params.id));
    if (!h) return res.status(404).json({ error: 'not found' });
    const today = isoDay(new Date());
    const caps = await REG.activeCapabilities(query, req.prpaCompany.id, { today });
    const o = { ...h.opportunity, business_lines: relevantLines(h.opportunity).lines };
    const ranking = RANK.rank(o, { today, capabilities: caps, supplierQuotes: {} });

    // Extraction and matching, defensively: a catalogue that cannot be read must not 500 the
    // detail page, and a failure is reported as a failure to CHECK rather than silently becoming
    // "nothing matched".
    let requirements = [];
    let matches = [];
    let verificationTasks = [];
    let matchingNote = null;
    try {
      // eslint-disable-next-line global-require
      const RX = require('../lib/office/requirement-extraction');
      // eslint-disable-next-line global-require
      const MATCH = require('../lib/office/requirement-matching');
      requirements = RX.extractRequirements({ title: o.title, description: o.description });
      const material = requirements.filter((r) => r.requirement_kind === 'material');
      if (material.length) {
        const sources = await catalogueSources(query);
        matches = material.map((r) => MATCH.matchRequirement(r, sources, { today }));
        verificationTasks = matches.flatMap((m) => m.verification_tasks || []);
      }
    } catch (e) {
      matchingNote = `requirements could not be matched against the catalogue: ${e.message}. `
        + 'That is a failure to check, not a finding that nothing matches.';
    }

    res.json({
      dataset: await DATASET.describeLive(query),
      opportunity: shapeForBoard({ ...o, ranking }),
      // The structured reading of the notice, so the board can show what it extracted instead of
      // leaving a reader to compare prose against a verdict.
      requirements,
      requirement_matches: matches,
      verification_tasks: verificationTasks,
      matching_note: matchingNote,
      versions: h.versions,
      assessments: h.assessments,
      reviews: h.reviews,
      audit_events: h.audit_events,
      duplicate_candidates: h.duplicate_candidates,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 4. MANUAL INTAKE — CSV ───────────────────────────────────────────────────
router.post('/prpa/tracker/import/csv', write, async (req, res) => {
  try {
    const csvText = typeof req.body.csv === 'string' ? req.body.csv : null;
    if (!csvText || !csvText.trim()) {
      return res.status(400).json({ error: 'csv is required (the file contents as text)' });
    }
    if (Buffer.byteLength(csvText, 'utf8') > MAX_CSV_BYTES) {
      return res.status(413).json({ error: `csv exceeds ${MAX_CSV_BYTES} bytes` });
    }
    const sourceDetail = String(req.body.sourceDetail || '').slice(0, 500)
      || 'manual CSV upload (no description given)';

    const r = await T.importCsv(query, {
      companyId: req.prpaCompany.id, importedBy: actorOf(req), csvText, sourceDetail,
    });

    await audit(req, {
      action: 'import.csv',
      detail: {
        batch_id: r.batchId || null,
        sha256: r.sha256,
        source_detail: sourceDetail,
        inserted: r.outcome.inserted.length,
        amended: r.outcome.amended.length,
        unchanged: r.outcome.unchanged.length,
        rejected: r.outcome.rejected.length,
        unmatched_headers: r.unmatchedHeaders,
      },
    });
    // An amendment is its own event against the row it supersedes — that is what a reviewer looks
    // for when a deadline changed under an assessment.
    for (const a of r.outcome.amended) {
      await audit(req, {
        action: 'amendment.recorded', opportunityId: a.id,
        detail: { solicitation_number: a.solicitation_number, version: a.version },
      });
    }
    // duplicateCandidates carries solicitation NUMBERS, not row ids, so the audit event is written
    // against the whole import rather than against a row it cannot name. The candidate row itself
    // holds both ids and is served by /prpa/duplicates.
    for (const d of (r.outcome.duplicateCandidates || [])) {
      await audit(req, {
        action: 'duplicate.flagged',
        detail: { a: d.a, b: d.b, similarity: d.similarity },
      });
    }
    for (const rj of r.outcome.rejected.slice(0, 50)) {
      await audit(req, { action: 'import.rejected', detail: { issues: rj.issues } });
    }

    res.json({
      ok: true,
      dataset: await DATASET.describeLive(query),
      batch_id: r.batchId || null,
      sha256: r.sha256,
      inserted: r.outcome.inserted.length,
      amended: r.outcome.amended.length,
      unchanged: r.outcome.unchanged.length,
      rejected: r.outcome.rejected,
      issues: r.issues,
      unmatched_headers: r.unmatchedHeaders,
      duplicate_candidates: r.outcome.duplicateCandidates || [],
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 5. MANUAL INTAKE — ONE SOLICITATION URL ──────────────────────────────────
//
// Human-initiated, one notice at a time, through the SSRF guard. The notice id is taken from a
// sam.gov URL and the record is fetched from the endpoint that is known to work — including the
// detail that it answers `Accept: application/json` with HTTP 406, so the guard must not send one.
router.post('/prpa/tracker/import/url', write, async (req, res) => {
  const gate = urlIntakeAllowed((req.user && req.user.id) || actorOf(req));
  if (!gate.allowed) {
    return res.status(429).json({
      error: 'manual URL intake is rate limited',
      code: 'rate_limited',
      detail: `at most ${URL_INTAKE_MAX_PER_WINDOW} per minute. This is an attended tool, not a harvester.`,
      retry_in_ms: gate.retryInMs,
    });
  }
  try {
    const raw = String(req.body.url || '').trim();
    if (!raw) return res.status(400).json({ error: 'url is required' });

    // sam.gov/opp/<noticeId>/view, or the bare 32-hex notice id.
    const m = raw.match(/\/opp\/([0-9a-f]{32})\b/i) || raw.match(/^([0-9a-f]{32})$/i);
    if (!m) {
      return res.status(400).json({
        error: 'not a recognised SAM.gov opportunity URL',
        detail: 'expected https://sam.gov/opp/<32-hex notice id>/view, or the notice id itself',
      });
    }
    const noticeId = m[1].toLowerCase();

    let rec;
    try {
      // The guard sends `Accept: */*` and does not take custom headers — which is exactly right
      // here: sam.gov answers `Accept: application/json` on this endpoint with HTTP 406, and not
      // being able to override the header is what keeps that mistake out.
      rec = await fetchDocument(`https://sam.gov/api/prod/opps/v2/opportunities/${noticeId}`, {
        maxBytes: MAX_URL_FETCH_BYTES,
      });
    } catch (e) {
      return res.status(502).json({ error: 'could not fetch the notice', detail: e.message });
    }

    let doc;
    try { doc = JSON.parse(rec.buffer.toString('utf8')); } catch { return res.status(502).json({ error: 'the notice did not parse as JSON' }); }
    const record = samV2ToRecord(doc, noticeId);
    if (!record.ok) return res.status(422).json({ error: record.error, notice_id: noticeId });

    const batchId = await T.createBatch(query, {
      companyId: req.prpaCompany.id, source: 'url', importedBy: actorOf(req),
      sourceDetail: `manual URL intake — https://sam.gov/opp/${noticeId}/view `
        + '(record via sam.gov/api/prod/opps/v2; UNDOCUMENTED endpoint, attended use only)',
    });
    const out = await T.importRecords(query, {
      companyId: req.prpaCompany.id, batchId, records: [record.record],
    });

    await audit(req, {
      action: 'import.url',
      opportunityId: (out.inserted[0] || out.amended[0] || out.unchanged[0] || {}).id || null,
      detail: {
        notice_id: noticeId, url: `https://sam.gov/opp/${noticeId}/view`,
        inserted: out.inserted.length, amended: out.amended.length, unchanged: out.unchanged.length,
        endpoint: 'sam.gov/api/prod/opps/v2/opportunities (undocumented, attended)',
      },
    });
    for (const a of out.amended) {
      await audit(req, {
        action: 'amendment.recorded', opportunityId: a.id,
        detail: { solicitation_number: a.solicitation_number, version: a.version },
      });
    }

    res.json({
      ok: true, dataset: await DATASET.describeLive(query), notice_id: noticeId,
      inserted: out.inserted, amended: out.amended, unchanged: out.unchanged,
      rejected: out.rejected || [],
      warning: record.warnings,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/**
 * Map a sam.gov v2 record onto a tracker record.
 *
 * The description body lives at the TOP level of the response (`description[].body`), not inside
 * `data2` where every other field sits. Reading it from data2 returns undefined for every notice,
 * which looked exactly like "SAM does not expose descriptions".
 */
function samV2ToRecord(doc, noticeId) {
  const d = (doc && doc.data2) || {};
  const warnings = [];
  const solicitation = String(d.solicitationNumber || '').trim();
  if (!solicitation) warnings.push('the notice carries no solicitation number; the notice id is used as identity');

  const body = (Array.isArray(doc.description) ? doc.description : [])
    .map((x) => x && x.body).filter(Boolean).join('\n\n').trim();
  if (!body) warnings.push('the notice record carries no description body — the product class will be UNKNOWN');

  const plain = body
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&rsquo;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n')
    .trim();

  // Through the same normaliser the CSV path uses, so a URL-imported row and a CSV-imported row of
  // the same notice are the same shape and dedupe against each other.
  const row = {
    NoticeId: noticeId,
    'Sol#': solicitation,
    Title: String(d.title || '').trim(),
    Type: noticeTypeFromV2(d.type),
    NaicsCode: Array.isArray(d.naics) && d.naics[0] ? String(d.naics[0].code || '') : '',
    ClassificationCode: String(d.classificationCode || ''),
    ResponseDeadLine: (d.solicitation && d.solicitation.deadlines && d.solicitation.deadlines.response) || '',
    ArchiveDate: (d.archive && d.archive.date) || '',
    PostedDate: doc.postedDate || '',
    Link: `https://sam.gov/opp/${noticeId}/view`,
    Description: plain,
    // Deliberately NOT inferred: the v2 record gives an organizationId, not a name. An agency name
    // guessed from the notice text would be an unconfirmed field presented as a confirmed one.
    'Department/Ind.Agency': '',
    SetASide: '',
  };
  if (!row['Department/Ind.Agency']) warnings.push('the v2 record exposes only an organisation id, so the agency is left unstated rather than guessed');

  const { mapping } = mapHeaders(Object.keys(row));
  const norm = normalizeRow(row, mapping);
  if (norm.rejected) return { ok: false, error: `the notice could not be normalised: ${norm.issues.join('; ')}` };
  const rec = norm.record;
  rec.content_hash = contentHash(rec);
  return { ok: true, record: rec, warnings: warnings.concat(norm.issues || []) };
}

// SAM's own type strings, mapped onto the tracker's enumeration. An unrecognised value becomes
// 'unknown' and never 'solicitation': a sources-sought notice recorded as a solicitation is market
// research presented as something to bid on.
function noticeTypeFromV2(t) {
  const s = String(t || '').toLowerCase();
  if (/combined/.test(s)) return 'Combined Synopsis/Solicitation';
  if (/^solicitation|request for (quote|proposal)/.test(s)) return 'Solicitation';
  if (/sources sought/.test(s)) return 'Sources Sought';
  if (/presolicitation/.test(s)) return 'Presolicitation';
  if (/special notice/.test(s)) return 'Special Notice';
  if (/award/.test(s)) return 'Award Notice';
  if (/justification/.test(s)) return 'Justification';
  return '';
}

// ── 6. THE DOCUMENTS ON A NOTICE (ruling 27 item 8: "inspect its documents") ─
// The attachment LIST only. Nothing is downloaded to the server and nothing is stored: the files
// are third-party documents, this repository is public, and the S3 document store is not
// provisioned (ruling 17 holds production provisioning). The response carries canonical SAM links
// so a human opens them at the source.
router.get('/prpa/tracker/opportunities/:id/documents', read, async (req, res) => {
  try {
    const r = await query(
      `SELECT id, notice_id, solicitation_number, source_url FROM federal_opportunities
        WHERE company_id = $1 AND id = $2`, [req.prpaCompany.id, String(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'not found' });
    const opp = r.rows[0];
    if (!opp.notice_id || !/^[0-9a-f]{32}$/i.test(opp.notice_id)) {
      return res.status(422).json({
        error: 'this row has no SAM notice id, so its documents cannot be located',
        detail: 'notice_id is how SAM addresses attachments; a CSV-only row may not carry one',
      });
    }
    let out;
    try {
      out = await fetchDocument(
        `https://sam.gov/api/prod/opps/v3/opportunities/${opp.notice_id}/resources`,
        { maxBytes: MAX_URL_FETCH_BYTES },
      );
    } catch (e) {
      return res.status(502).json({ error: 'could not reach the SAM attachment index', detail: e.message });
    }
    let doc; try { doc = JSON.parse(out.buffer.toString('utf8')); } catch { return res.status(502).json({ error: 'the attachment index did not parse as JSON' }); }

    const list = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (n.resourceId || n.name) {
        list.push({
          resource_id: n.resourceId || null,
          name: n.name || n.fileName || null,
          type: n.type || n.mimeType || null,
          size_bytes: n.size || n.length || null,
          // The canonical government URL. A human clicks this; the server does not fetch it.
          url: n.resourceId
            ? `https://sam.gov/api/prod/opps/v3/opportunities/resources/files/${n.resourceId}/download`
            : null,
        });
      }
      Object.values(n).forEach(walk);
    };
    walk(doc);

    await audit(req, {
      action: 'documents.inspected', opportunityId: opp.id,
      detail: { notice_id: opp.notice_id, attachments: list.length },
    });

    res.json({
      opportunity_id: opp.id,
      solicitation_number: opp.solicitation_number,
      notice_url: opp.source_url || `https://sam.gov/opp/${opp.notice_id}/view`,
      attachments: list,
      note: 'The attachment index only. Nothing was downloaded or stored server-side — these are '
        + 'third-party documents and the document store is not provisioned. Open them at SAM.gov.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 7. DEADLINE CONFIRMATION ─────────────────────────────────────────────────
// is_biddable is a generated column that requires deadline_confirmed_at. So this is not a cosmetic
// tick: until a human has checked the deadline against the official notice, nothing is biddable.
router.post('/prpa/tracker/opportunities/:id/confirm-deadline', write, async (req, res) => {
  try {
    const row = await T.confirmDeadline(query, {
      companyId: req.prpaCompany.id,
      opportunityId: String(req.params.id),
      confirmedBy: actorOf(req),
    });
    if (!row) {
      return res.status(422).json({
        error: 'nothing to confirm',
        detail: 'either the row does not exist, or it has no response deadline to confirm',
      });
    }
    await audit(req, {
      action: 'deadline.confirmed', opportunityId: row.id,
      detail: { is_biddable_now: row.is_biddable, note: String(req.body.note || '').slice(0, 300) || null },
    });
    res.json({ ok: true, id: row.id, is_biddable: row.is_biddable });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 8. HUMAN BID / NO-BID REVIEW ─────────────────────────────────────────────
//
// 'bid' is adminOnly. A no-bid closes a door that can be reopened; a bid commits the company to
// preparing a response, and ruling 24 item 1 is explicit that recording a decision is not the same
// as acting on it. Recording either is still only a record — nothing is submitted anywhere, and
// there is no endpoint in this file that could submit it.
router.post('/prpa/tracker/opportunities/:id/review', write, async (req, res) => {
  try {
    const decision = String(req.body.decision || '').trim();
    const rationale = String(req.body.rationale || '').trim();
    if (!['bid', 'no_bid', 'undecided'].includes(decision)) {
      return res.status(400).json({ error: 'decision must be bid, no_bid or undecided' });
    }
    if (rationale.length < 10) {
      return res.status(400).json({
        error: 'a rationale of at least 10 characters is required',
        detail: 'a decision with no reason is not reviewable, and no_bid is the one most worth explaining',
      });
    }
    if (decision === 'bid' && !['admin', 'super_admin'].includes(roleOf(req))) {
      return res.status(403).json({
        error: 'recording a BID decision is restricted to admin',
        code: 'bid_requires_admin',
        detail: 'no_bid and undecided are available to the procurement tier',
      });
    }

    const opp = (await query(
      `SELECT id, is_biddable, solicitation_number FROM federal_opportunities
        WHERE company_id = $1 AND id = $2 AND is_current`,
      [req.prpaCompany.id, String(req.params.id)])).rows[0];
    if (!opp) return res.status(404).json({ error: 'not found, or not the current version' });

    const r = await query(
      `INSERT INTO opportunity_bid_reviews (id, company_id, opportunity_id, decision, decided_by, rationale)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, decided_at`,
      [`review-${require('crypto').randomBytes(8).toString('hex')}`, req.prpaCompany.id,
        opp.id, decision, actorOf(req), rationale]);

    await audit(req, {
      action: 'review.recorded', opportunityId: opp.id,
      detail: {
        decision, solicitation_number: opp.solicitation_number,
        was_biddable: opp.is_biddable,
        note: 'a recorded decision only — nothing was submitted and no contracting officer was contacted',
      },
    });
    res.json({ ok: true, review_id: r.rows[0].id, decided_at: r.rows[0].decided_at, decision });
  } catch (e) {
    if (/opportunity_bid_reviews_rationale/.test(e.message)) {
      return res.status(400).json({ error: 'the rationale is too short for the database constraint' });
    }
    res.status(500).json({ error: e.message });
  }
});

// ── 9. THE REVIEW QUEUE ──────────────────────────────────────────────────────
// What a human has to act on, in the order the calendar forces. Three queues rather than one list,
// because "confirm this deadline" and "decide this bid" are different actions.
router.get('/prpa/tracker/review-queue', read, async (req, res) => {
  try {
    const today = isoDay(new Date());
    const caps = await REG.activeCapabilities(query, req.prpaCompany.id, { today });
    const rows = await T.listOpportunities(query, req.prpaCompany.id, {});
    const enriched = rows.map((r) => ({ ...r, business_lines: r.business_lines || relevantLines(r).lines }));
    const ranked = RANK.rankAll(enriched, { today, capabilities: caps, supplierQuotes: {} });

    const open = ranked.filter((r) => r.status === 'open' && !r.ranking.bars.length);
    // NOT `open.map(shapeForBoard)`. Array.map passes (element, index, array), so the second
    // argument arrives as a NUMBER and the `= new Map()` default never applies — which produced
    // "benchmarks.get is not a function" and a 500 on this route. An arrow keeps the arity honest.
    const shaped = open.map((r) => shapeForBoard(r));

    const dups = (await query(
      `SELECT d.*, a.solicitation_number AS a_sol, a.title AS a_title,
                     b.solicitation_number AS b_sol, b.title AS b_title
         FROM opportunity_duplicate_candidates d
         JOIN federal_opportunities a ON a.id = d.opportunity_id AND a.company_id = d.company_id
         JOIN federal_opportunities b ON b.id = d.other_id       AND b.company_id = d.company_id
        WHERE d.company_id = $1 AND d.resolved_at IS NULL
        ORDER BY d.similarity DESC`, [req.prpaCompany.id])).rows;

    res.json({
      dataset: await DATASET.describeLive(query),
      today,
      // Deadline unconfirmed and a deadline to confirm: nothing can be biddable until this is done.
      awaiting_deadline_confirmation: shaped
        .filter((r) => r.response_deadline && !r.deadline_confirmed)
        .sort((a, b) => String(a.response_deadline).localeCompare(String(b.response_deadline))),
      // Biddable, no human decision yet.
      awaiting_decision: shaped
        .filter((r) => r.is_biddable && !r.review)
        .sort((a, b) => String(a.response_deadline).localeCompare(String(b.response_deadline))),
      // Flagged by the engine for a specific named reason a human must settle.
      flagged: shaped.filter((r) => r.ranking.flags.length),
      awaiting_duplicate_resolution: dups,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 10. DUPLICATE / AMENDMENT RESOLUTION ─────────────────────────────────────
// A human says same or different. NOTHING IS MERGED — not here and not anywhere. Two solicitation
// numbers for one procurement is a fact worth recording; collapsing the rows would destroy the
// evidence that both existed.
router.get('/prpa/tracker/duplicates', read, async (req, res) => {
  try {
    const rows = (await query(
      `SELECT d.*, a.solicitation_number AS a_sol, a.title AS a_title, a.agency AS a_agency,
                     b.solicitation_number AS b_sol, b.title AS b_title, b.agency AS b_agency
         FROM opportunity_duplicate_candidates d
         JOIN federal_opportunities a ON a.id = d.opportunity_id AND a.company_id = d.company_id
         JOIN federal_opportunities b ON b.id = d.other_id       AND b.company_id = d.company_id
        WHERE d.company_id = $1
        ORDER BY (d.resolved_at IS NULL) DESC, d.similarity DESC`, [req.prpaCompany.id])).rows;
    res.json({ count: rows.length, duplicates: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/prpa/tracker/duplicates/:id/resolve', write, async (req, res) => {
  try {
    const resolution = String(req.body.resolution || '').trim();
    if (!['same_procurement', 'different_procurement', 'unclear'].includes(resolution)) {
      return res.status(400).json({ error: 'resolution must be same_procurement, different_procurement or unclear' });
    }
    const r = await query(
      `UPDATE opportunity_duplicate_candidates
          SET resolution = $3, resolved_by = $4, resolved_at = NOW()
        WHERE company_id = $1 AND id = $2 AND resolved_at IS NULL
        RETURNING id, opportunity_id, other_id, resolution`,
      [req.prpaCompany.id, String(req.params.id), resolution, actorOf(req)]);
    if (!r.rows.length) return res.status(404).json({ error: 'not found, or already resolved' });
    const row = r.rows[0];
    await audit(req, {
      action: 'duplicate.resolved', opportunityId: row.opportunity_id,
      detail: {
        other_id: row.other_id, resolution,
        note: 'recorded only — no rows were merged, and both solicitations remain in the dataset',
      },
    });
    res.json({ ok: true, ...row, merged: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 10b. REFRESH NOW ─────────────────────────────────────────────────────────
//
// Owner directive 2026-12-02 item 2: "A functional Refresh Now action with visible new, amended,
// unchanged, closed and failed record counts."
//
// Runs exactly what the three-hourly cron runs — the same runHarvestAndImport, the same route
// choice, the same writes — so a manual refresh and a scheduled one cannot diverge in behaviour or
// in what they report. There is no separate "manual" code path to drift.
//
// WHY THIS IS NOT GATED BY CRON_MODE. That variable governs the SCHEDULER: which jobs this
// environment fires on a timer, unattended. This is a person pressing a button while looking at the
// board. Refusing it because the scheduler is restricted would conflate "do not run this unattended"
// with "this operator may not look", and staging exists precisely so an operator can look.
//
// IT DOES HONOUR AN EXPLICIT STOP. If somebody has pulled the switch on this workflow, or globally,
// a manual refresh must not be the way around it — and the refusal is returned as 409 WITH THE
// REASON rather than as a silent no-op, because a button that appears to do nothing is how an
// operator concludes the feed is broken.
router.post('/prpa/tracker/refresh', [authMiddleware, staffOnly, adminOnly, resolveCompany], async (req, res) => {
  const started = Date.now();
  try {
    const { checkStopped, scopesForCron } = require('../lib/autonomy');
    const blocked = await checkStopped(scopesForCron(SAM_CRON), { consequential: true });
    if (blocked) {
      return res.status(409).json({
        ok: false,
        stopped: true,
        scope: `${blocked.scope_type}${blocked.scope_key ? `:${blocked.scope_key}` : ''}`,
        reason: blocked.reason,
        note: 'Discovery is stopped by an explicit policy stop. Nothing was fetched and nothing was '
          + 'written. Resume the stop to refresh.',
      });
    }

    const out = await runHarvestAndImport(query, { companyId: req.prpaCompany.id });
    const o = out.outcome || {};
    const n = (x) => (Array.isArray(x) ? x.length : 0);

    // Every count the owner asked for, named the way the board names them. `failed` is the harvest
    // itself failing, which is a different thing from a record being rejected — a failed run tells
    // you nothing about the source, a rejected record tells you something about that record.
    const st = out.stats || {};

    // ── HOW EVERY RECORD SEEN WAS DISPOSED OF ────────────────────────────────
    //
    // Owner directive item 2. "1,705 seen, 194 kept" is two numbers with no checkable relationship;
    // this is the relationship. Every record leaves by exactly one door, and `unaccounted` is
    // non-zero only when one left by a door nothing counts — the condition under which silent data
    // loss is indistinguishable from ordinary filtering.
    const funnel = {
      raw_records_seen: st.recordsSeen || 0,
      wrong_notice_type: st.wrongNoticeType || 0,
      duplicates: st.duplicates || 0,
      closed: st.closedSkipped || 0,
      unique_biddable: st.biddable || 0,
      unaccounted: typeof st.unaccounted === 'number' ? st.unaccounted : null,
      pages_fetched: st.pagesFetched || 0,
      filters_queried: st.filtersQueried || 0,
    };

    const counts = {
      seen: (out.stats && out.stats.recordsSeen) || 0,
      inserted: n(o.inserted),
      amended: n(o.amended),
      unchanged: n(o.unchanged),
      rejected: n(o.rejected),
      closed: (out.stats && out.stats.expired) || 0,
      failed: out.ok ? 0 : 1,
    };

    await audit(req, {
      action: 'discovery.refresh',
      detail: { batch_id: out.batchId || null, counts, route: out.route || null },
    });

    if (!out.ok) {
      return res.status(502).json({
        ok: false, counts, error: out.error || 'the harvest failed',
        note: 'The harvest failed LOUDLY rather than returning an empty board. An empty result here '
          + 'would be indistinguishable from a quiet market, which is the failure this refuses to make.',
      });
    }

    res.json({
      ok: true,
      counts,
      funnel,
      batch_id: out.batchId || null,
      // The interface that ACTUALLY fetched these rows, not the one we would prefer. Until
      // 2026-12-02 this read out.route.route, which was the PREFERENCE and said 'official' on
      // every run while every record came from the SGS fallback.
      route: out.route || null,
      preferred_route: (out.preferred_route && out.preferred_route.route) || null,
      freshness: out.freshness || null,
      ran_for_ms: Date.now() - started,
      // Zero new is an ORDINARY outcome and must not read as a fault. Said here so the UI does not
      // have to decide what it means.
      note: counts.inserted === 0 && counts.amended === 0
        ? `Nothing new was posted. ${counts.unchanged} stored opportunit${counts.unchanged === 1 ? 'y was' : 'ies were'} `
          + 'seen again unchanged, which is what a working feed looks like between postings.'
        : undefined,
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message, ran_for_ms: Date.now() - started });
  }
});

// ── 11. RE-ASSESS ────────────────────────────────────────────────────────────
// adminOnly: a run writes a verdict row against every current opportunity, and the evidence basis
// it runs under is the difference between "this is Abiozen's position" and "this is what fixture
// evidence would have produced". It always runs on the REAL registry here — there is no parameter
// that would let a fixture basis be requested through HTTP.
router.post('/prpa/tracker/assess', [authMiddleware, staffOnly, adminOnly, resolveCompany], async (req, res) => {
  try {
    const today = isoDay(new Date());
    const caps = await REG.activeCapabilities(query, req.prpaCompany.id, { today });
    const out = await T.assessAll(query, {
      companyId: req.prpaCompany.id,
      assessedBy: actorOf(req),
      capabilities: caps,
      evidenceBasis: 'real_registry',
      opts: { today },
    });
    const tally = out.reduce((a, r) => { a[r.verdict] = (a[r.verdict] || 0) + 1; return a; }, {});
    await audit(req, {
      action: 'assessment.run',
      detail: { evidence_basis: 'real_registry', verified_capabilities: caps.length, assessed: out.length, tally },
    });
    res.json({
      ok: true, assessed: out.length, verified_capabilities: caps.length, tally,
      note: caps.length === 0
        ? 'Abiozen holds zero verified capabilities, so no opportunity can be QUALIFIED. That is the '
          + 'truthful result, not a failure of the run.'
        : undefined,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 12. ONE-CLICK EXCEL-COMPATIBLE EXPORT (ruling 27 item 3) ─────────────────
// A GET so a browser link downloads it with no JavaScript at all. The CSV carries its own
// provenance header: where the rows came from, when, their sha256, and which fields are unconfirmed.
router.get('/prpa/tracker/export.csv', read, async (req, res) => {
  try {
    const rows = await T.listOpportunities(query, req.prpaCompany.id,
      req.query.biddableOnly === 'true' ? { biddableOnly: true } : {});
    const csv = T.exportCsv(rows);
    await audit(req, {
      action: 'export.csv',
      detail: {
        rows: rows.length, bytes: Buffer.byteLength(csv, 'utf8'),
        biddable_only: req.query.biddableOnly === 'true',
      },
    });
    const day = isoDay(new Date());
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="abiozen-federal-opportunities-${day}.csv"`);
    // The export is a point-in-time file; a cached copy would quietly be a different dataset.
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 13. AUDIT HISTORY ────────────────────────────────────────────────────────
router.get('/prpa/tracker/audit', read, async (req, res) => {
  try {
    const rows = await AUDIT.recent(query, req.prpaCompany.id, req.query.limit);
    res.json({ count: rows.length, events: rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── 14. CAPABILITY REGISTRY, READ-ONLY HERE ──────────────────────────────────
// The board's verdicts are only as good as this, so the dashboard shows it. Activation is NOT
// reachable from this router: ruling 23 item 4 requires evidence, authorization and human review,
// which is the capability-registry module's own guarded path, not an HTTP POST.
router.get('/prpa/tracker/capabilities', read, async (req, res) => {
  try {
    const today = isoDay(new Date());
    const active = await REG.activeCapabilities(query, req.prpaCompany.id, { today });
    const gaps = await REG.gapReport(query, req.prpaCompany.id, { today });
    res.json({
      verified_count: active.length,
      active,
      gaps,
      note: active.length === 0
        ? 'The registry is empty. Every feasibility verdict below is therefore UNPROVEN at best, and '
          + 'nothing can be QUALIFIED.'
        : undefined,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
