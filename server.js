// server.js — PlaybookOS main server
require('dotenv').config();
// ── BOOT DOES NOT MIGRATE (ENG-003) ─────────────────────────────────────────
// This line used to be the entire migration chain: initDB → initPhase2 → migrateSchemas → about a
// dozen more, each applying DDL. That is why the application connected to Postgres as a SUPERUSER,
// and a superuser bypasses GRANT, REVOKE and row-level security — so no in-database privilege
// separation was available to this application at all, however the roles were defined. It was the
// standing production release blocker.
//
// Migrations now run as their own process, once, as a role that holds DDL:
//
//     node scripts/migrate.js
//
// Boot READS instead: src/lib/schema-ready.js checks that the required tables and columns exist and
// exits non-zero if they do not. Every statement it runs is a SELECT, so the application can run as
// a restricted role with no DDL and no superuser — which scripts/check-startup-without-ddl.js
// proves by booting this check as exactly such a role.
const { query } = require('./src/lib/db');
const schemaReady = require('./src/lib/schema-ready');
// ── THE GATE IS AWAITED BEFORE THE PORT IS BOUND, AND THAT IS A FIX ─────────
//
// This used to be a bare fire-and-forget call. Everything below it — a thousand lines of requires,
// the express app, and app.listen(PORT) at the foot of the file — ran while the ledger query was
// still in flight, so whether the process ever accepted a connection was decided by a race between
// a database round-trip and the synchronous remainder of module loading.
//
// MEASURED, not suspected: scripts/check-release-boot-gate-db.js booted this file against a
// database whose release_migrations held no row for the commit, and /health answered 200 at 681ms
// while the gate killed the process at 723ms. A 42ms window in which an application whose
// migration never ran serves traffic — over a unix socket. On Railway the ledger query crosses a
// network, so the window is wider there, and restartPolicyType ON_FAILURE reopens it on every
// restart, giving the platform healthcheck repeated chances to land inside it and mark a doomed
// deployment healthy.
//
// A server answering /health with 200 while requests fail is the 2026-09-30 outage's exact shape —
// the one schema-ready.js's own closing message names. The gate existed to prevent it and, bound
// this way, did not.
//
// So the promise is kept and app.listen waits on it. Nothing else changes: the requires below still
// run concurrently with the check, which is what keeps boot fast. Only the binding waits, which
// turns the gate from a delayed shutdown into a refusal to start.
const bootGate = schemaReady.assertReadyOrExit(query).catch((e) => {
  console.error('[boot] schema check could not run:', e.message);
  process.exit(1);
});
const express = require('express');
const cors = require('cors');
const { corsOptionsFromEnv, hostRedirect } = require('./src/lib/public-host');
const { applyOneBrand, brandEnabled } = require('./src/lib/brand');
const BRAND_ONE = brandEnabled();
const path = require('path');
const fs = require('fs');
// Every schedule is registered with the heartbeat watchdog (src/lib/heartbeats.js, C13).
const cron = require('./src/lib/heartbeats').monitoredCron(require('node-cron'));
const { withAlerts, sendCronAlert } = require('./src/lib/cron-alerts');
const { syncGitHubAllDevs, runWeeklyAnalysis, scoreAllAndCoach } = require('./src/lib/jobs');
const { analyzeRevenueTrends, getProcurementPriorities } = require('./src/lib/agents/revenue-agent');
const { generateDailyBriefing } = require('./src/lib/agents/briefing-agent');
const { syncAlgoliaSearchData, generateSEORecommendations, runMarketIntelligence } = require('./src/lib/agents/growth-agent');
const { trackKeywordRankings, generateSEOTasksForTeam, trackAlgoliaNoResults } = require('./src/lib/agents/seo-agent');
const { cascadeGoals, assignWeeklyKPIsForAll, checkAndRecalc } = require('./src/lib/agents/goal-engine');
const { takeMetricsSnapshot } = require('./src/lib/agents/metrics-snapshot');
const { runMorningBriefing, runPerformanceCheck, runEscalationCheck, workdayStatus } = require('./src/lib/agents/orchestrator');
const { runWeeklyLinkedInCampaign } = require('./src/lib/agents/linkedin-agent');
const { runEmailEngine } = require('./src/lib/agents/email-engine');
const { processApolloReplies } = require('./src/lib/agents/sales-agent');
const { runResearchIntelIngest } = require('./src/lib/agents/research-intelligence');
const { runProcurementAgent, checkNoResponse, seedSupplierDatabase } = require('./src/lib/agents/procurement-agent');
const { runMeetAgent } = require('./src/lib/agents/meet-agent');
const { runResearchAgent, runWeeklyDigest } = require('./src/lib/agents/research-agent');
const { runReorderAgent } = require('./src/lib/agents/reorder-agent');
const { runInquiryAgent, pollSalesEmailbox } = require('./src/lib/agents/inquiry-agent');
const { businessToday } = require('./src/lib/agent-core');
const routes = require('./src/api/routes');

// Trailing N business days (America/Chicago), newest first, as YYYY-MM-DD strings.
// Anchor the current Chicago date at 12:00 UTC before subtracting whole days so the
// arithmetic never slips across a calendar boundary (including DST transitions).
function trailingBusinessDays(n) {
  const anchor = new Date(`${businessToday()}T12:00:00Z`);
  return Array.from({ length: n }, (_, i) =>
    new Date(anchor.getTime() - i * 86400000).toISOString().slice(0, 10));
}

const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);
// PLAYNEXA One migration (src/lib/public-host.js). Both are no-ops until their variables are set:
// with ALLOWED_ORIGINS unset, cors() behaves exactly as before; with ONE_REDIRECT_MODE unset, no
// request is redirected. The redirect sits before static files so a browser page load on an old
// hostname is sent to the canonical one; API, webhooks, /health, /bot and /intake are never touched.
app.use(hostRedirect());
app.use(cors(corsOptionsFromEnv()));
// Keep the raw request bytes so webhook routes (e.g. Stripe) can verify signatures;
// harmless for every other route, which still receive the parsed JSON body.
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.static(path.join(__dirname, "public"), {
  maxAge: "1h", etag: true,
  // index:false so '/' is NOT auto-served here — it falls through to serveShell(), which can
  // inject the PlayNexa flag. (Images and fonts keep the 1h cache.)
  index: false,
  // ── THE SPA'S OWN CODE IS NEVER CACHED: .html AND .js ──────────────────────
  //
  // index.html was already no-store, so a front-end deploy cannot lag behind. .js was NOT, and that gap was
  // a live bug: public/sitenex-phase3.js came back `max-age=3600` while the shell came back `no-store`, so a
  // commit that adds a nav entry AND its page function ships them to a browser UP TO AN HOUR APART. The nav
  // arrives immediately and points at a page the cached script has not registered — the same silent-failure
  // shape as the 30 Sep outage, reached by a different route.
  //
  // THE ALTERNATIVE WAS A VERSION QUERY (?v=<commit sha>) on the script src, which would have kept the hour
  // of caching. Not taken, because the injection would have to happen in serveShell — and `/index.html`
  // requested directly is served by THIS static middleware, not by serveShell, so that path would get an
  // unversioned src. That path is the one scripts/smoke-deployed.sh fetches, so the checker and the browser
  // would be looking at different HTML, which is how a check comes to lie.
  //
  // The cost is one 30 KB script per hard page load, not per navigation. Cheap, and symmetrical.
  //
  // .css IS IN THE SAME SET, for the same reason and not an aesthetic one. public/sitenex.css carries the
  // class definitions the SiteNex markup references. Cached for an hour while the markup is not, a deploy
  // that renames a class ships the new HTML to a browser holding the old stylesheet — and the result is a
  // screen that renders as unstyled text with every control still live. That is harder to diagnose than a
  // blank page, because nothing errors.
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
      res.setHeader('Cache-Control', 'no-store');
    }
  },
}));

// Serve the SPA shell, injecting window.PRODUCT_NAV_ENABLED=true when PRODUCT_NAV_ENABLED is set
// so productNavEnabled() defaults on (the PlayNexa console) without the ?productNav query param.
// Flag read once at boot (a Railway env change restarts the process). Rollback = unset the var
// (classic on next boot); ?productNav=0 always forces classic, no deploy/restart needed.
const PRODUCT_NAV_DEFAULT = String(process.env.PRODUCT_NAV_ENABLED) === 'true';
const SHELL_PATH = path.join(__dirname, 'public', 'index.html');
let _shellInjected = null;
function serveShell(res) {
  res.set('Cache-Control', 'no-store');
  // Both flags default OFF → byte-identical static shell. BRAND=one applies the PLAYNEXA One rebrand
  // (src/lib/brand.js), which serves the original page unchanged if any of its anchors is not unique.
  if (!PRODUCT_NAV_DEFAULT && !BRAND_ONE) return res.sendFile(SHELL_PATH);
  if (_shellInjected == null) {
    let raw = fs.readFileSync(SHELL_PATH, 'utf8');
    if (PRODUCT_NAV_DEFAULT) raw = raw.replace('</head>', '<script>window.PRODUCT_NAV_ENABLED=true;</script></head>');
    if (BRAND_ONE) {
      const b = applyOneBrand(raw);
      if (!b.applied) console.warn('[brand] BRAND=one requested but not applied:', b.problems.join('; '));
      raw = b.html;
    }
    _shellInjected = raw;
  }
  res.set('Content-Type', 'text/html; charset=utf-8').send(_shellInjected);
}

// `commit` is here so a deploy can be VERIFIED rather than guessed at.
//
// The guess was `uptime < 180`, and it is wrong in the one case that matters: a container that restarted
// for the PREVIOUS deploy also has a low uptime, so the check passes, the next verification runs against
// old code, and reports a false result. That happened — a boundary fix was reported as still broken in
// production when the container simply had not rolled yet.
//
// RAILWAY_GIT_COMMIT_SHA is set by the platform per build, so comparing it to the SHA just pushed is an
// exact answer: `scripts/wait-for-deploy.sh`.
const COMMIT = process.env.RAILWAY_GIT_COMMIT_SHA || null;

// Set by /health below, not at boot: boot already refuses to start without the schema, so this is
// for the case boot cannot see — a table dropped, or a trigger detached, while the process runs.
let healthSchemaCache = null;

// A HEALTHCHECK THAT ANSWERS FOR THE APPLICATION, NOT JUST THE SERVER.
//
// This endpoint used to report {status:"ok", db:"connected"} whenever SELECT 1 succeeded. On
// 2026-12-02 it did exactly that for hours while opportunity_assignments did not exist, so a
// deploy that could not work was reported operational — the same shape as the 2026-09-30 outage in
// CLAUDE.md, where /health stayed green over a blank SPA.
//
// So it now also asserts that THIS BUILD's tables are present, and returns 503 when they are not.
// Railway gates a deploy on this path, so a build whose migration has not run does not go live and
// the previous deploy keeps serving: no half-working deployment, and no outage.
app.get('/health', async (req, res) => {
  const base = { uptime: process.uptime(), timestamp: new Date().toISOString(), commit: COMMIT };
  try {
    await query('SELECT 1');
  } catch (e) {
    return res.status(503).json({ status: 'error', ...base, db: 'error', error: e.message });
  }
  // Cached once ready, re-probed while not. Caching only the SUCCESS is the whole policy: a ready
  // schema cannot become unready without a deliberate rollback, so caching that is free, whereas
  // caching a FAILURE would keep reporting a fault that a migration had already fixed — which is
  // how a safety check becomes an obstacle and then gets switched off.
  let schema = healthSchemaCache;
  if (!schema || !schema.ready) {
    try {
      schema = await schemaReady.check(query);
      healthSchemaCache = schema;
    } catch (e) {
      // The probe FAILING is not the same as a table being absent, and must not be reported as
      // "ready" or as a specific missing table. It is an unknown, and an unknown schema is not one
      // a deploy can be called operational on.
      return res.status(503).json({
        status: 'error', ...base, db: 'connected', schema: 'unknown', error: e.message,
      });
    }
  }
  if (!schema.ready) {
    // Both facts, together. "db connected" on its own is what made the 2026-09-30 outage and the
    // v6 gap look healthy; stating it beside the schema verdict is the correction. `status` stays
    // "error" rather than a new word so a monitor that alerts on status!=="ok" keeps working.
    return res.status(503).json({
      status: 'error', ...base, db: 'connected', schema: 'incomplete',
      missing_tables: schema.missingTables, missing_columns: schema.missingColumns,
      stale_constraints: schema.staleConstraints, unguarded: schema.unguarded,
      error: 'The server is running and the database is reachable, but this build is missing '
        + 'schema it cannot work without. The deploy is NOT operational.',
      remedy: 'node scripts/migrate.js  (and scripts/migrate-opportunities.js --apply for v6)',
    });
  }
  // Advisories ride along on a 200. They name controls that are inert — not reasons the server
  // cannot serve — and a condition that only appears on a failing health check is a condition
  // nobody sees on the day it starts mattering.
  const body = { status: 'ok', ...base, db: 'connected', schema: 'ready' };
  if (schema.advisories && schema.advisories.length) body.advisories = schema.advisories;
  return res.json(body);
});

// Public sitemap for Google — lists the generated catalog landing-page URLs on
// abiozen.com (built from seo_content). Unauthenticated so search engines can fetch it.
app.get('/sitemap.xml', async (req, res) => {
  try {
    const base = process.env.STORE_BASE_URL || 'https://abiozen.com';
    const rows = (await query(`SELECT url, generated_at FROM seo_content WHERE url IS NOT NULL ORDER BY url`)).rows;
    const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const urls = rows.map(r => {
      const lastmod = (r.generated_at ? String(r.generated_at) : '').slice(0, 10);
      return `  <url><loc>${esc(base + r.url)}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ''}<changefreq>weekly</changefreq></url>`;
    }).join('\n');
    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
  } catch (e) {
    res.status(500).set('Content-Type', 'text/plain').send('sitemap error: ' + e.message);
  }
});

// ── TOKENISED CLIENT INTAKE — mounted HERE, above all three gates, on purpose ──
//
// This is the one unauthenticated write surface in the application: a client holding an emailed link
// uploads their logo and copy against one deal, with no account. It MUST sit above the permissions
// resolver, the permissions enforcer and the product boundary, because all three decide from req.user
// and there is no req.user — the boundary would find /api/intake/* unclassifiable and fail it closed,
// which is right for an authenticated route and a 403 for every client we send a link to.
//
// The token is the authorisation, and it is checked on every single request in that router. The order
// of these four lines is therefore load-bearing, and src/lib/sitenex/intake-scope.test.js asserts it
// by reading this file — along with the thing that would actually be catastrophic, which is somebody
// declaring a path other than /intake/* inside that router and bypassing authentication entirely.
app.use('/api', require('./src/api/sitenex-intake.routes'));

// The client's page. A STANDALONE file, not the SPA: index.html calls checkAuth and would bounce a
// client with no account to a login screen. Served here rather than relying on express.static so the
// link can be BASE_URL/intake with no .html, and so the token can live in the URL FRAGMENT — which is
// never sent to a server, keeping the credential out of access logs and Referer headers.
app.get('/intake', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(__dirname, 'public', 'intake.html'));
});

// Permission resolver SHADOW MODE — observes gate-vs-resolver disagreements after each
// request finishes. Off by default (PERMISSIONS_SHADOW_ENABLED); when off it mounts no
// middleware, so zero shadow code runs per request. Never enforces, never alters responses.
require('./src/lib/permissions/shadow').mount(app);

// Permission resolver ENFORCEMENT (staged, per-role). Runs BEFORE the router: for a role
// listed in PERMISSIONS_ENFORCE_ROLES the resolver decides (403 on deny, with the feature
// key + rule in the body); every other role keeps the existing gate. Empty/unset list =
// enforce nothing. Fails OPEN to the existing gate on any resolver error — never locks out.
require('./src/lib/permissions/enforce').mount(app);

// PRODUCT BOUNDARY — a SECOND, independent gate: does the caller hold the product this route
// belongs to? PRODUCT_BOUNDARY_MODE = off | shadow | enforce, defaulting to SHADOW, so this ships
// observing and blocking nothing. In shadow it logs every evaluated request to product_shadow_log
// (the denominator matters: zero would-blocks across 3 requests means nothing, across 40,000 it
// means the route map is right). Only in enforce does it 403 — and there it FAILS CLOSED on an
// unresolvable product, because the completeness test guarantees the map is total, so an
// unresolvable product at runtime means the map and the routes have diverged.
// Mounted before the router (it matches the concrete path back to a route pattern itself) and
// after enforce, so a permissions denial still reads as a permissions denial.
app.use(require('./src/lib/products/boundary').productBoundary());

// API routes
app.use('/api', routes);

// SiteNex Phase 3 — the deal write path, payment schedules and contracts, in their own router.
// ONE LINE, and after the two gates above so both still apply: a new surface has no reason to be added
// to a 5,000-line file where every change makes the next one riskier. Mounted after the main router,
// which is why no path may be declared in both — the first mount wins and the second becomes dead code.
app.use('/api', require('./src/api/sitenex-phase3.routes'));

// LabConnect — the QC testing lab directory, under the abiozen product. Same argument for its own
// router, same ordering constraint: no path may be declared both here and in routes.js, because the
// first mount wins and the second silently becomes dead code.
app.use('/api', require('./src/api/labconnect.routes'));

// EstateNex — the real estate investment operating system (internal only). Its own router, after both
// gates, for the same reasons as the two above. Everything it mounts is under /api/estatenex, which
// route-map.js classifies as the 'estatenex' product.
app.use('/api', require('./src/api/estatenex.routes'));

// PRPA — the federal contract tracker: manual intake, the review queue, deadline confirmation,
// duplicate resolution, audit history and the Excel export. Its own router for the same reason as
// the two above, and mounted after them so the ordering constraint is the same: no path may be
// declared both here and in routes.js, because the first mount wins and the second silently becomes
// dead code. routes.js already owns /api/prpa/connectors, /api/prpa/tasks and
// /api/prpa/export/opportunities.csv — this router deliberately declares none of those.
app.use('/api', require('./src/api/prpa.routes'));

// The decision queue — ONE read-only route aggregating everything waiting on a human from the seven
// stores that hold such a thing. Its own router for the same reason as the three above, and the same
// ordering constraint: no path may be declared both here and in routes.js, because the first mount
// wins and the second silently becomes dead code. routes.js declares no /api/decisions path.
//
// It has no write route by design — see the header of that file. Aggregating the SIGHT of a decision
// touches no HOLD and no STOP; aggregating the ACT of one would touch every single one.
app.use('/api', require('./src/api/decisions.routes'));

// Model-API spend — one read-only route over llm_spend_log. Its own router for the same reason as
// those above, same ordering constraint. It MEASURES and does not cap: stopping spend is the
// `llm.call` kill switch, reached from Agent Control, not a budget route here.
app.use('/api', require('./src/api/spend.routes'));
// The one door a human decides through (CEO decision 2026-11-11, priority 2). It approves and
// rejects; it cannot send. A released approval must still pass every STOP at the transport.
app.use('/api', require('./src/api/approvals.routes'));
// The founder's policy surface (Phase B §2): review, enact, pause, resume, revoke, and halt every
// policy decision. It APPROVES NOTHING — a policy becomes enactable only once an
// `autonomy.policy.enact` approval has been approved through the route above, and that approval's
// frozen payload must carry the policy's id and the sha256 of its exact terms. So this spends the
// one approval authority rather than adding a second, and `halt` writes the existing kill switch.
app.use('/api', require('./src/api/autonomy-policies.routes'));
// Operating the office from the application: trigger a shift, and read what the office actually
// did. Both adminOnly. The trigger calls the SAME runShift the cron calls, so it adds no authority
// — the employee's module graph still reaches no transport and no model client.
app.use('/api', require('./src/api/office-operations.routes'));
app.use('/api', require('./src/api/office-mandate.routes'));
// The workflow half of the federal surface: capability registration, assignments and their
// acknowledgment/completion/escalation, verification-task settlement, proposal assembly, owner
// approval, and submission/outcome RECORDING. Mounted after prpa.routes so a collision would be
// caught by check-prpa-route-collisions.js rather than silently shadowing a working path; it takes
// the /federal/* prefix precisely so there is nothing to collide with.
//
// NOTHING IN IT TRANSMITS A BID. See the header of that file.
app.use('/api', require('./src/api/federal-workflow.routes'));

// SPA fallback ('/' now routes here too, since express.static has index:false)
app.get('*', (req, res) => {
  if (req.path.startsWith('/api')) return res.status(404).json({ error: 'Not found' });
  serveShell(res);
});

// ── CRON JOBS ─────────────────────────────────────────────────────────────────

// Daily 00:00 UTC: Layer 5 — write a metrics_snapshots row for the day that just ended
cron.schedule('0 0 * * *', withAlerts('daily-0utc-metrics-snapshot', async () => {
  console.log('[CRON] Metrics snapshot starting...');
  const snap = await takeMetricsSnapshot();
  console.log(`[CRON] Metrics snapshot done — ${snap.snapshot_date}: rev=$${snap.revenue_actual} (${snap.revenue_pct}% of daily target), team=${snap.team_avg_score}, anomaly_seed_written`);
}));

// Every 15 minutes: the heartbeat watchdog (C13). Alerts once per MISSED slot of any scheduled job
// (a job that never started, as opposed to one that failed, which withAlerts already reports) and
// logs [WATCHDOG] ALERT CHANNEL DEGRADED when no recipient is set or an alert failed to send.
cron.schedule('11,26,41,56 * * * *', withAlerts('heartbeat-watchdog', async () => {
  const r = await require('./src/lib/heartbeats').watchdog();
  console.log(`[CRON] heartbeat watchdog — checked=${r.checked} missed=${r.missed.length} `
    + `alert_failures_24h=${r.channel.failures24h} recipient=${r.channel.recipient}`);
}));

// Daily 06:30 Chicago: the EstateNex morning briefing (Founder Directives 006 §12, 007 §10). It runs every day
// so the watchdog sees it, but does NOTHING unless ESTATENEX_DAILY_CYCLE_ENABLED=1 (founder approval after
// production validation). It first COLLECTS from every source that has an authorised access review and
// collection enabled (collect.js; founder standing authorization 8 Dec 2026), then records the briefing.
// The whole cycle holds one transaction-scoped advisory lock for the day: a second replica fails to take
// it and does nothing, so nothing is collected twice; runDailyCycle's own guard still stands behind it.
cron.schedule('30 6 * * *', withAlerts('estatenex-daily-briefing', async () => {
  const readiness = require('./src/lib/estatenex/readiness');
  if (!readiness.cycleEnabled()) { console.log('[CRON] EstateNex daily briefing — not activated (ESTATENEX_DAILY_CYCLE_ENABLED)'); return; }
  const db = require('./src/lib/db');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const r = await require('./src/lib/estatenex/collect').runScheduledCycle({ query: db.query, withTransaction: db.withTransaction, today });
  if (r.skipped) { console.log(`[CRON] EstateNex daily briefing — ${today}: ${r.skipped}${r.id ? ` (run ${r.id})` : ''}; this replica recorded nothing`); return; }
  console.log(`[CRON] EstateNex daily briefing — run ${r.id} ${r.status}: ${r.summary.new_records} new records, ${r.summary.capital_compatible.length} capital-compatible, ${r.summary.founder_decisions.length} decisions`);
}), { timezone: 'America/Chicago' });

// Daily: retention sweep for the encrypted Gmail draft archive (owner-approved clean-up, 5 Dec 2026).
// Decrypts a sample to prove the key still opens the archive, and reports rows past the 90-day
// retention. It purges ONLY rows whose manifest has an owner purge approval; the database trigger
// refuses any other purge. A non-empty alert list throws, so withAlerts tells the owner.
cron.schedule('37 9 * * *', withAlerts('daily-gmail-archive-retention', async () => {
  const r = await require('./src/lib/agents/draft-archive').retentionSweep(query);
  console.log(`[CRON] gmail archive retention — live=${r.live} sampled=${r.sampled} failures=${r.sample_failures} `
    + `due=${r.due} purged=${r.purged} awaiting_approval=${r.awaiting_approval}`);
  if (r.alerts.length) throw new Error(r.alerts.join(' · '));
}));

// Every 15 minutes: triage sales@abiozen.com — classify, label, and DRAFT a reply.
//
// Owner decision 2026-11-09. Asked for an auto-responder, shown that inquiry-agent.js already is
// one and has been stopped since 2026-11-03, the owner chose the narrower thing: a reply waiting
// in the thread for a human to read, edit and send. The email HOLDs stay up and this job does not
// touch them, because it never attempts to send. src/lib/agents/inquiry-triage.js carries the
// reasoning and a test that reads its own source to prove it cannot.
cron.schedule('3,18,33,48 * * * *', withAlerts('inquiry-triage-15m', async () => {
  const TRIAGE = require('./src/lib/agents/inquiry-triage');
  const r = await TRIAGE.run({ log: (s) => console.log(`[CRON]${s}`) });
  // Rate-anomaly guard runs on every outcome, failed runs included: it reads the durable hourly
  // draft count, trips the workflow's autonomy stop and alerts (src/lib/agents/triage-anomaly.js).
  await require('./src/lib/agents/triage-anomaly').guard(r);
  if (!r.ok) throw new Error(r.errors.join(' · '));
  if (r.skipped_run) console.log(`[CRON] inquiry triage — skipped: ${r.skipped_run}`);
  if (r.checked || r.drafted) {
    // own = drafts/sent the query let through; already = claimed by an earlier run (never re-drafted).
    console.log(`[CRON] inquiry triage — checked=${r.checked} labelled=${r.labelled} `
      + `drafted=${r.drafted} skipped=${r.skipped} own=${r.own} already=${r.already}`);
  }
}));

// Every 3 hours: harvest currently-open federal solicitations from SAM.gov.
//
// Owner decision 2026-11-08: ingest automatically from the SAM.gov web UI's JSON backend rather
// than wait on GSA explaining why the DOCUMENTED api.sam.gov paths return empty 404s. The route is
// undocumented and carries no compatibility promise, which is why the job THROWS when a harvest
// sees zero records — withAlerts then raises it. A silent empty harvest would leave a board that
// looks current and is not, which is the 2026-09-30 failure shape exactly.
//
// Minute 20, not 0: the hour boundary is where every other scheduler in the world also fires.
//
// THE HOURS ARE LISTED, NOT WRITTEN AS A STEP. The step form of this schedule contains the two
// characters that close a block comment, and several source-reading tests in this repo strip
// comments with a regex before scanning. One of those characters in a cron string blanks every
// line between the previous stray comment opener and this one — which silently hid the intake
// mount from intake-mount.test.js and made three unrelated assertions fail. Listing the hours is
// the same schedule and carries no such character.
// ── THE PAUSE ────────────────────────────────────────────────────────────────
//
// Before this guard there was NO way to stop this harvest. The registration below was
// unconditional; the job has no gate; sam-sgs.js reads process.env zero times and sends no API
// key at all — so removing SAM_API_KEY, the move anyone reaches for first, changes nothing,
// because that key belongs to the documented api.sam.gov and this path does not use it. The only
// controls were a code change or stopping the whole service, and stopping the service also stops
// Grants.gov and every other cron in this file.
//
// IT GATES THE REGISTRATION, NOT THE JOB. A guard inside runHarvestAndImport would still have
// fetched before returning, and the fetching is the thing being paused. Nothing is scheduled.
//
// IT GATES EXACTLY ONE CRON. Grants.gov, twenty lines below, is deliberately untouched: the
// point is that metered federal discovery keeps running while the unmetered path stops.
//
// DEFAULT IS RUN, AND STRICT EQUALITY TO '1'. A missing or misspelled variable leaves the harvest
// running, which is today's behaviour; it does not silently stop federal discovery. The opposite
// default would make a lost variable look exactly like a quiet market — the 2026-09-30 failure
// shape this file keeps warning about.
//
// THE LOG LINE IS THE EVIDENCE, NOT THE VARIABLE. Both branches announce themselves at boot, so
// "is the harvest paused right now?" is answered by what this process did, not by what someone
// remembers setting. Verify a pause by the ABSENCE of '[CRON] SAM.gov harvest starting...' at the
// next scheduled slot and by no new import batch — never by the presence of the variable.
//
// WHAT IT CANNOT DO: protect against its own absence. Deploying a commit that predates this guard
// removes the pause with it and the harvest resumes unmetered, with nothing in the log to say so.
// A rollback past this commit is a decision about harvesting, not only about code.
// ── THE PAUSE IS NOW THE DEFAULT. ACTIVATION IS EXPLICIT. ───────────────────
//
// Owner directive 2026-12-05 item 7: "preserve the harvest pause until activation is authorized."
//
// That sentence could not be satisfied by this code as written. The pause was OPT-IN: the harvest
// scheduled itself unless somebody had set SAM_HARVEST_PAUSED=1, so "paused" was a property of a
// variable being present rather than of a decision having been taken. Every way of losing that
// variable — a new environment created from a template, a rollback past the guard, a variable
// tidied up, a fresh service — resumed harvesting silently. The absence of a pause is not an
// authorization.
//
// So the question asked at boot is reversed. SAM_HARVEST_ACTIVATED=1 is an authorization and has
// to be typed on purpose; SAM_HARVEST_PAUSED=1 still overrides it, so an operator can stop the
// harvest without having to find and unset the other variable under pressure.
//
// ⚠️ THIS IS NOT ME DISABLING A SCHEDULED OPERATION. The directive states the harvest should be
// paused right now and that its activation is pending authorization. If the production variable is
// set, this changes nothing operationally. If it is NOT set — which I cannot read from here — then
// the harvest has been running against the owner's stated intent, and this is the line that would
// have said so at boot.
//
// THE LOG LINE IS THE EVIDENCE, NOT THE VARIABLE. All three branches announce themselves at boot,
// so "is the harvest paused right now?" is answered by what this process did, not by what someone
// remembers setting.
const SAM_HARVEST_PAUSED = process.env.SAM_HARVEST_PAUSED === '1';
const SAM_HARVEST_ACTIVATED = process.env.SAM_HARVEST_ACTIVATED === '1';
if (SAM_HARVEST_PAUSED) {
  console.log('[CRON] SAM.gov harvest PAUSED by SAM_HARVEST_PAUSED=1 — not scheduled. '
    + 'Grants.gov is unaffected.');
} else if (!SAM_HARVEST_ACTIVATED) {
  console.log('[CRON] SAM.gov harvest NOT SCHEDULED — discovery is not activated. '
    + 'Set SAM_HARVEST_ACTIVATED=1 to authorize it, and set '
    + 'source_connectors.daily_call_ceiling to a finite number first: the harvest itself now '
    + 'refuses to run without one. Grants.gov is unaffected.');
} else {
  console.log('[CRON] SAM.gov harvest ACTIVE — scheduled every 3h at :20.');
  cron.schedule('20 0,3,6,9,12,15,18,21 * * *', withAlerts('sam-gov-harvest-3h', async () => {
    const { runHarvestAndImport } = require('./src/lib/connectors/sam-sgs-job');
    console.log('[CRON] SAM.gov harvest starting...');
    const r = await runHarvestAndImport(query, { log: (s) => console.log(`[CRON]${s}`) });
    if (!r.ok) throw new Error(r.error);
    const o = r.outcome;
    console.log(`[CRON] SAM.gov harvest done — seen=${r.stats.recordsSeen} open=${r.stats.biddable} `
      + `closed_skipped=${r.stats.closedSkipped} inserted=${o.inserted.length} `
      + `amended=${o.amended.length} unchanged=${o.unchanged.length} batch=${r.batchId}`);
  }));
}

// Every six hours at :40 — grants.gov funding (NIH, NIA, NSF and the rest).
//
// Offset from the SAM.gov harvest on purpose: two federal sources fetching at the same minute
// would make a slow run of one look like a failure of the other in the logs.
//
// Hours are listed rather than written as a step, for the reason given above the SAM.gov cron:
// the step form closes a block comment and silently blanks this file for the source-reading tests.
//
// Grants move far more slowly than solicitations — an announcement stands for weeks — so six
// hours is already far finer than the data changes.
cron.schedule('40 1,7,13,19 * * *', withAlerts('grants-gov-harvest-6h', async (firedAt) => {
  const { runGrantsHarvest } = require('./src/lib/connectors/grants-gov-job');
  console.log('[CRON] grants.gov harvest starting...');
  const r = await runGrantsHarvest({
    log: (s) => console.log(`[CRON]${s}`),
    now: firedAt instanceof Date ? firedAt : new Date(),
  });
  if (!r.ok) throw new Error(r.error);
  if (r.declined) { console.log('[CRON] grants.gov harvest declined — another run owns this intent'); return; }
  console.log(`[CRON] grants.gov harvest done — searched=${r.stats.searched} seen=${r.stats.seen} `
    + `new=${r.stats.inserted} updated=${r.stats.updated} skipped=${r.stats.skipped} `
    + `forecasts_excluded=${r.stats.forecastsExcluded} errors=${r.stats.errors.length}`);
}));

// ── THE PERSISTENT COMMERCIAL WORKER ────────────────────────────────────────
//
// Owner directive 2026-12-13: "Activate the persistent commercial worker independently of Claude
// Code sessions."
//
// Gated OFF by default, like the SAM.gov harvest above and for a sharper reason: server.js runs in
// BOTH environments, so an ungated cron.schedule here would start reading pages in production the
// moment it deployed. The owner's standing partition keeps production configuration out of routine
// work, so the flag is how staging gets a worker without production acquiring one by deployment.
//
// What the flag does NOT do is make the pass safe — that is discovery-run.js's job, and it refuses
// without an active objective, without an activated connector, and without a finite ceiling.
const COMMERCIAL_DISCOVERY_ACTIVATED = process.env.COMMERCIAL_DISCOVERY_ACTIVATED === '1';
if (!COMMERCIAL_DISCOVERY_ACTIVATED) {
  console.log('[CRON] commercial discovery NOT SCHEDULED — set COMMERCIAL_DISCOVERY_ACTIVATED=1 to '
    + 'authorize it. It also needs obj-abiozen-commercial-pipeline active '
    + '(node scripts/seed-commercial-objective.js --apply then --activate); the worker refuses to '
    + 'read anything without a run to read inside.');
} else {
  console.log('[CRON] commercial discovery ACTIVE — once daily at 05:10 UTC.');
  // ONCE a day, and the frequency is forced rather than chosen. beginObjectiveRun's derived intent
  // key is a UTC DAY slot, so a second firing on the same day DECLINES as a duplicate — this was
  // first written as '10 5,17 * * *' and the 17:10 firing would have declined every day while
  // logging a line that reads like a normal outcome. A schedule that silently does nothing half
  // the time is worse than an honest one.
  //
  // Once a day is also sufficient: replenishment is only needed when the undrafted count falls
  // below the threshold, and most firings will correctly read nothing and say so.
  cron.schedule('10 5 * * *', withAlerts('commercial-discovery-daily', async () => {
    const { runDiscovery } = require('./src/lib/research/discovery-run');
    console.log('[CRON] commercial discovery starting...');
    const r = await runDiscovery(query, { log: (s) => console.log(`[CRON]${s}`) });
    // A refusal is reported, not thrown: "the pipeline is deep enough" and "today's budget is
    // spent" are correct outcomes, and raising them would alert the owner about the worker working.
    if (!r.ok) throw new Error(r.error || r.because);
    if (!r.ran) { console.log(`[CRON] commercial discovery did not run — ${r.because}`); return; }
    const s = r.stats;
    console.log(`[CRON] commercial discovery done — pages=${s.pagesRead} calls=${s.callsCharged} `
      + `requirement=${s.requirementFound} use=${s.useFound} new=${s.candidatesNew} `
      + `updated=${s.candidatesUpdated} fetch_failures=${s.fetchFailures} sent=${r.sent}`);
  }));
}

// ── THE AUTONOMOUS WORKER CYCLE ─────────────────────────────────────────────
//
// Owner directive 2026-12-16: connect the agent scheduler to the governed worker queue so agents
// initiate, execute, remember and continue their work without founder intervention.
//
// Gated OFF by default, for the same reason as the harvest and the discovery pass above: server.js
// runs in BOTH environments, so an ungated cron.schedule would begin queueing executable work in
// production the moment it deployed. The flag is how an environment acquires the loop deliberately
// rather than by deployment.
//
// What the flag does NOT do is make the loop safe — that is worker-cycle.js's job. It refuses while
// `capability:worker.execute` is stopped, refuses when that stop cannot be READ, queues at most one
// task per objective per business day (arbitrated by uq_worker_tasks_intent, not by a check), and
// caps how many objectives one firing may queue for.
const WORKER_CYCLE_ACTIVATED = process.env.WORKER_CYCLE_ACTIVATED === '1';
if (!WORKER_CYCLE_ACTIVATED) {
  console.log('[CRON] autonomous worker cycle NOT SCHEDULED — set WORKER_CYCLE_ACTIVATED=1 to '
    + 'authorize it. It also needs at least one ACTIVE objective at the SUPERVISED autonomy '
    + 'tier (initiator.AUTHORIZED_TIER — a bounded-tier objective is skipped as '
    + 'autonomy_tier_not_supervised) with a finite budget_usd, or an active budget exception. '
    + 'The initiator skips anything else rather than funding it, and says which reason.');
} else {
  console.log('[CRON] autonomous worker cycle ACTIVE — hourly at :20, reconciliation at :40.');
  // HOURLY, not daily, and that is safe because the intent key is a BUSINESS DAY slot: the first
  // firing of a day queues, and the rest decline as duplicates and say so. Hourly means an objective
  // activated at midday is picked up the same afternoon instead of the following morning.
  cron.schedule('20 * * * *', withAlerts('office-worker-cycle', async () => {
    const { runWorkerCycle } = require('./src/lib/office/worker-cycle');
    const r = await runWorkerCycle({}, { query });
    if (!r.ok) {
      // A STOP is a correct outcome, not an alert. Raising here would page the owner about the kill
      // switch doing exactly what he set it to do.
      console.log(`[CRON] worker cycle did not run — ${r.code}${r.stoppedBy ? ` (${r.stoppedBy})` : ''}`);
      return;
    }
    console.log(`[CRON] worker cycle — considered=${r.considered} initiated=${r.initiated} `
      + `queued=${r.queued.length} declined=${r.declined.length} refused=${r.refused.length} `
      + `skipped=${r.skipped.length}`);
    // Refusals are printed individually: a governance refusal that only appears as a count is a
    // refusal nobody reads. The same now goes for what was QUEUED and on what basis, and for a
    // DECLINE: while the task type was a constant, "queued=1" carried no information about what had
    // been chosen, and a cycle that queued a task its handler could not read looked identical to
    // one that worked. The detail is what distinguishes them.
    for (const f of r.refused) {
      console.log(`[CRON]   refused ${f.objectiveId}: ${f.reason}`
        + `${f.detail ? ` — ${f.detail}` : ''}`);
    }
    for (const d of r.declined) {
      console.log(`[CRON]   declined ${d.objectiveId}: ${d.reason}`
        + `${d.detail ? ` — ${d.detail}` : ''}`);
    }
    for (const q of r.queued) {
      if (Array.isArray(q.excluded) && q.excluded.length) {
        // Logged beside the choice so "why not procurement?" is answerable from production rather
        // than by reasoning about code that swallowed the reason.
        console.log(`[CRON]     not candidates: ${q.excluded
          .map((x) => `${x.type}(${x.reason}${x.detail ? `: ${x.detail}` : ''})`).join(' · ')}`);
      }
      console.log(`[CRON]   queued ${q.taskId} ${q.taskType || '?'} for ${q.objectiveId}`
        + `${q.basis ? ` (${q.basis}${q.detail ? `: ${q.detail}` : ''})` : ''}`);
    }
  }));

  // Twenty minutes after the cycle, so a memory the route failed to write is repaired before the
  // next firing rather than a day later. Idempotent by the unique index on (source_run_id, subject),
  // which is what makes an unattended sweep safe rather than merely convenient.
  //
  // ── WHY :40 AND NOT :50 ─────────────────────────────────────────────────
  //
  // This was written as '50 * * * *' — thirty minutes after the cycle, which reads as the obvious
  // choice and was wrong, because `hourly-50-workflow-watchdog` ALSO fires at :50 and its job is to
  // report on this one. Both fired in the same minute, so the watchdog read this workflow's health
  // row while this job was still inside it.
  //
  // Observed in production on 2026-12-17, the first hour the cycle was activated: at 16:50 the
  // watchdog moved this workflow from "has no execution record at all" to "has never succeeded —
  // 0 consecutive failure(s), last error: (none recorded)" — a health row that exists and records
  // neither outcome, which is exactly what reading a row mid-write looks like. It would then have
  // reported a successful hourly sweep as unhealthy every hour, against a 60-minute expectation it
  // meets by exactly zero margin.
  //
  // A monitor that cannot see the thing it monitors is worse than no monitor, because it trains the
  // reader to discount the channel that carries the real failure. Ten minutes of separation is
  // enough: the sweep is a bounded query over a capped number of runs, not a network job.
  // ── RAILWAY CLAIMS CLOUD-ELIGIBLE WORK ───────────────────────────────────
  //
  // Every 2 minutes, not hourly: this is a CLAIMER, not an initiator. The cycle above decides what
  // work exists; this only picks up work already queued, and a task that waits an hour for a
  // formatter that runs in 3 ms is the delay this file exists to remove.
  //
  // Its cron name is deliberately NOT in CRON_SCOPES, so it inherits no company scope. Per-task
  // governance happens inside claimTask — the kill switch, the worker authorization, the company
  // and synthetic predicates — which is the SAME gate the iMac passes. Giving the cloud an extra
  // company-level gate the iMac does not have would mean two execution environments governed
  // differently for identical work, and the operating model is that PlayNexa One governs both
  // centrally.
  //
  // WRITTEN `0-58/2` AND NOT THE ASTERISK-SLASH-2 FORM, WHICH IS NOT A STYLE CHOICE. Several tests
  // in this repo read server.js as TEXT and strip comments first with a block-comment regex. A
  // cron string written the usual way supplies a block-comment TERMINATOR, which closes an opener
  // appearing innocently inside a comment 22,000 characters earlier and blanks out everything
  // between them — including the sitenex intake mount, which three tests then cannot find.
  // intake-mount.test.js warns about exactly this class: "Four source-reading tests in this repo
  // have been broken by prose that happened to contain the pattern they scanned for." This comment
  // spells the form out in words for the same reason: writing it literally re-breaks them.
  cron.schedule('0-58/2 * * * *', withAlerts('cloud-claimer-2m', async () => {
    const CLOUD = require('./src/lib/worker/cloud-claimer');
    const r = await CLOUD.runCloudClaimCycle({}, { query });
    if (!r.provisioned) return; // said once at boot below; not every two minutes
    for (const x of r.results) {
      if (x.at === 'executed') {
        console.log(`[CRON] cloud-claimer executed ${x.taskId} ${x.taskType} -> ${x.status}`
          + `${x.code ? ` (${x.code})` : ''} in ${x.ms}ms`);
      } else {
        console.log(`[CRON] cloud-claimer ${x.at}`
          + `${x.code ? ` ${x.code}` : ''}${x.detail ? ` — ${x.detail}` : ''}`
          + `${x.error ? ` — ${x.error}` : ''}`);
      }
    }
  }, { query }));

  cron.schedule('40 * * * *', withAlerts('office-memory-reconcile', async () => {
    const { reconcileMemory } = require('./src/lib/office/worker-cycle');
    const r = await reconcileMemory({}, { query });
    if (!r.ok) throw new Error(`${r.code}: ${r.detail}`);
    if (r.found === 0) return;          // the ordinary case; silence is correct
    console.log(`[CRON] memory reconciliation — gaps=${r.found} repaired=${r.repaired} `
      + `failed=${r.failed.length}`);
    for (const f of r.failed) console.log(`[CRON]   not repaired ${f.runId}: ${f.reason}`);
  }));
}

// Weekdays 7:00 AM CST: Command Center briefing to admin.
cron.schedule('0 7 * * 1-5', withAlerts('daily-7cst-command-center-briefing', async () => {
  console.log('[CRON] Daily briefing starting...');
  const result = await generateDailyBriefing();
  console.log(`[CRON] Daily briefing done — date=${result.snapshot.date}, emailed=${result.emailed} to ${result.emailed_to}`);
}), { timezone: 'America/Chicago' });

// Monday 8 AM: Goal Engine — cascade goals then assign weekly KPIs for all active users
cron.schedule('0 8 * * 1', withAlerts('weekly-mon-8utc-goal-engine', async () => {
  console.log('[CRON] Goal Engine starting...');
  try {
    const cascade = await cascadeGoals();
    if (cascade.skipped) console.log(`[CRON] Goal cascade skipped — ${cascade.reason}`);
    else console.log(`[CRON] Goal cascade done — annual=${cascade.counts.annual}, quarterly=${cascade.counts.quarterly}, monthly=${cascade.counts.monthly}, weekly=${cascade.counts.weekly}, daily=${cascade.counts.daily}`);
  } catch (e) {
    console.error('[CRON] Goal cascade error:', e.message);
    await sendCronAlert('weekly-mon-8utc-goal-engine/cascade', e);
  }
  try {
    const assigned = await assignWeeklyKPIsForAll();
    console.log(`[CRON] Weekly KPI assignment done — ${assigned.total} users for week ${assigned.week_start}`);
  } catch (e) {
    console.error('[CRON] Weekly KPI assignment error:', e.message);
    await sendCronAlert('weekly-mon-8utc-goal-engine/kpi-assignment', e);
  }
}));

// Monday 8 AM: Growth Agent — Algolia search sync then SEO recommendations
cron.schedule('0 8 * * 1', withAlerts('weekly-mon-8utc-growth-agent', async () => {
  console.log('[CRON] Growth agent starting...');
  try {
    const sync = await syncAlgoliaSearchData();
    if (sync.skipped) console.log(`[CRON] Algolia sync skipped — ${sync.reason}`);
    else console.log(`[CRON] Algolia sync done — ${sync.no_result.length} no-result queries, ${sync.top_queries.length} top queries`);
  } catch (e) {
    console.error('[CRON] Algolia sync error:', e.message);
    await sendCronAlert('weekly-mon-8utc-growth-agent/algolia-sync', e);
  }
  try {
    const rec = await generateSEORecommendations();
    console.log(`[CRON] SEO recommendations done — ${rec.top_molecules?.length || 0} molecules identified`);
  } catch (e) {
    console.error('[CRON] SEO recommendations error:', e.message);
    await sendCronAlert('weekly-mon-8utc-growth-agent/recommendations', e);
  }
}));

// Monday 8 AM: SEO Agent — rank tracking, content-gap tasks for seo_specialist, missing-from-catalog Algolia rollup
cron.schedule('0 8 * * 1', withAlerts('weekly-mon-8utc-seo-agent', async () => {
  console.log('[CRON] SEO Agent starting...');
  try {
    const ranks = await trackKeywordRankings();
    if (ranks.skipped) console.log(`[CRON] SEO rank tracking skipped — ${ranks.reason}`);
    else console.log(`[CRON] SEO rank tracking done — ${ranks.persisted} of ${ranks.tracked} queries persisted at ${ranks.recorded_date}`);
  } catch (e) {
    console.error('[CRON] SEO rank tracking error:', e.message);
    await sendCronAlert('weekly-mon-8utc-seo-agent/rankings', e);
  }
  try {
    const tasks = await generateSEOTasksForTeam();
    if (tasks.skipped) console.log(`[CRON] SEO task generation skipped — ${tasks.reason}`);
    else console.log(`[CRON] SEO tasks generated — ${tasks.tasks?.length || 0} tasks, emailed ${tasks.emailed_to?.length || 0} seo_specialist users`);
  } catch (e) {
    console.error('[CRON] SEO task generation error:', e.message);
    await sendCronAlert('weekly-mon-8utc-seo-agent/tasks', e);
  }
  try {
    const noResults = await trackAlgoliaNoResults();
    if (noResults.skipped) console.log(`[CRON] Algolia no-results check skipped — ${noResults.reason}`);
    else console.log(`[CRON] Algolia no-results — ${noResults.missing_count} unique searched-but-missing molecules`);
  } catch (e) {
    console.error('[CRON] Algolia no-results error:', e.message);
    await sendCronAlert('weekly-mon-8utc-seo-agent/no-results', e);
  }
}));

// Daily 8 AM: sync GitHub for all dev users
// ── P0.3 ITEM 5: THE RUN-LEDGER CANARY. THIS CRON ONLY. ──────────────────────
//
// The other 36 withAlerts jobs are deliberately untouched. This one was chosen because it has no
// customer- or supplier-facing action, no email, no WhatsApp, no LLM call, no revenue consequence
// and no dashboard depending on it: a missed run costs one day of commit statistics. It is where a
// new fail-closed execution boundary should be proven.
//
// `firedAt` is the Date node-cron hands the callback — the MATCHED wall clock in this cron's
// configured timezone, which is what makes the intent key the scheduled slot rather than whichever
// minute this container's clock happened to be in when the callback started.
//
// The GitHub sync's own behaviour is unchanged. What changes is that the run is now recorded, and
// that it will NOT run at all if its identity cannot be persisted first.
cron.schedule('0 8 * * *', withAlerts('daily-8utc-github-sync', async (firedAt) => {
  const { instrumentedRun } = require('./src/lib/run-ledger');
  const { sendCronAlert } = require('./src/lib/cron-alerts');

  const out = await instrumentedRun(
    {
      workflow: 'daily-8utc-github-sync',
      product: 'internal',          // platform-level: commit stats belong to no one business
      trigger: 'cron',
      triggerDetail: '0 8 * * * (UTC)',
      firedAt,
    },
    async () => {
      console.log('[CRON] GitHub sync starting...');
      const result = await syncGitHubAllDevs();
      console.log(`[CRON] GitHub sync done — ${result.users} users for ${result.date}`);
      return result;
    },
    {
      // A durability failure must reach a human rather than only Railway's log. This is the
      // OPERATIONAL class: the work may already have happened, so it does not throw.
      onDurabilityFailure: (what, err) => {
        console.error(`[LEDGER DURABILITY] ${what}: ${err && err.message}`);
        sendCronAlert('daily-8utc-github-sync (ledger write failed)', err).catch(() => {});
      },
    },
  );

  // A declined duplicate is the arbiter working and must not read as a failure.
  if (!out.ran) console.log(`[CRON] GitHub sync not run — ${out.reason}`);
}));

// Monday 9 AM: weekly AI analysis + email to admin
cron.schedule('0 9 * * 1', withAlerts('weekly-mon-9utc-weekly-analysis', async () => {
  console.log('[CRON] Weekly AI analysis...');
  const result = await runWeeklyAnalysis();
  console.log(`[CRON] Weekly analysis done — ${result.thisMonth}, $${result.monthRevenue.toLocaleString()} of $${result.monthTarget.toLocaleString()} (${result.pct}%), emailed=${result.emailed}`);
}));

// Monday 9 AM: revenue intelligence + procurement priorities (chained, alongside the weekly analysis)
cron.schedule('0 9 * * 1', withAlerts('weekly-mon-9utc-revenue-intel', async () => {
  console.log('[CRON] Revenue intelligence starting...');
  const rev = await analyzeRevenueTrends();
  console.log(`[CRON] Revenue intelligence done — ${rev.period.this_month}, trend=${rev.velocity.trend}, ${rev.monthly.pct}% of target`);
  const proc = await getProcurementPriorities();
  if (proc.skipped) console.log(`[CRON] Procurement priorities skipped — ${proc.reason}`);
  else console.log(`[CRON] Procurement priorities done — ${proc.items.length} SKUs, emailed ${proc.emailed} of ${proc.recipients.length} procurement users`);
}));

// Monday 9:00 AM CST — weekly Market Intelligence: 150 molecules
// (100 research chemicals + 50 GMP APIs). Its own slot, not chained to the 09:00
// UTC weekly analysis, so results land when Naresh and procurement are awake to
// review them. ~2-5 min, 7 Claude calls; withAlerts handles error alerting.
cron.schedule('0 9 * * 1', withAlerts('weekly-mon-9cst-market-intelligence', async () => {
  console.log('[CRON] Market Intelligence starting...');
  const mi = await runMarketIntelligence();
  console.log(`[CRON] Market Intelligence done — ${mi.total} molecules (${mi.research_count} research + ${mi.gmp_count} GMP) for ${mi.week_start}, ${mi.tasks_queued || 0} tasks queued`);
}), { timezone: 'America/Chicago' });

// Monday 9:30 AM CST — AI Email Engine, 30 min after Market Intelligence.
// The offset is load-bearing, not cosmetic: the engine reads the
// molecule_history rows that the 9:00 job writes, so starting earlier (or
// chaining both into one slot) would generate campaigns off last week's feed.
// 10 molecules x 4 segments = 40 campaigns / 80 variants, ~40 Claude calls,
// drawn from GSC + molecule_history + the Algolia marketplace catalog.
cron.schedule('30 9 * * 1', withAlerts('weekly-mon-930cst-email-engine', async () => {
  console.log('[CRON] Email Engine starting...');
  const ee = await runEmailEngine({ topMolecules: 10 });
  console.log(`[CRON] Email Engine done — ${ee.generated} campaigns (${ee.generated * 2} variants) for ${ee.week_start} from ${ee.unique_molecules} molecules, ${ee.skipped} skipped, ${ee.errors.length} errors`);
  if (ee.errors.length) console.warn('[CRON] Email Engine errors:', ee.errors.slice(0, 5));
}), { timezone: 'America/Chicago' });

// Hourly (:17) — Sales Agent: pull Apollo replies, classify into leads, WhatsApp
// Naresh on HOT, draft follow-ups on WARM. Off-minute so it doesn't pile onto the
// top-of-hour rush; idempotent (dedups on apollo_message_id) so overlap is safe.
cron.schedule('17 * * * *', withAlerts('hourly-17-sales-replies', async () => {
  const r = await processApolloReplies();
  if (r.new_leads || r.errors.length) {
    console.log(`[CRON] Sales replies — fetched ${r.fetched}, ${r.new_leads} new leads (${r.hot} hot, ${r.warm} warm, ${r.cold} cold), ${r.follow_ups} follow-ups, ${r.errors.length} errors`);
    if (r.errors.length) console.warn('[CRON] Sales reply errors:', r.errors.slice(0, 5));
  }
}));

// Daily 6 PM: check milestone triggers
cron.schedule('0 18 * * *', withAlerts('daily-18utc-milestone-triggers', async () => {
  const secret = process.env.TRIGGERS_SECRET;
  if (!secret) { console.warn('[CRON] TRIGGERS_SECRET not set, skipping milestone check'); return; }
  try {
    await fetch(`http://localhost:${PORT}/api/triggers/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${secret}` }
    });
  } catch {}
}));

// Daily 6 PM: AI performance scoring + per-user coaching email.
// Legacy scoreAllAndCoach kept intentionally for daily "Your day at Abiozen" emails.
// runPerformanceCheck (new path below) writes the 4-component score columns but
// does NOT replicate the daily coaching email to every active non-admin user.
// Revisit post-launch — see ADR or June 8 decision.
cron.schedule('0 18 * * *', withAlerts('daily-18utc-performance-scoring', async () => {
  console.log('[CRON] Performance scoring starting...');
  try {
    const result = await scoreAllAndCoach();
    console.log(`[CRON] Performance scoring done — scored ${result.totalUsers}, emailed ${result.sent}, escalations ${result.escalations}`);
  } catch (e) {
    console.error('[CRON] Performance scoring error:', e.message);
    await sendCronAlert('daily-18utc-performance-scoring/legacy-coaching', e);
  }
  // New 4-component scoring + 4-level escalation workflow (Performance Accountability).
  // Recompute the trailing 3 days (today + 2 prior) every run so a task completed a
  // day or two after it was assigned retroactively credits the day it was completed.
  // The score write is idempotent (ON CONFLICT (user_id, score_date) DO UPDATE).
  try {
    let totalScored = 0;
    for (const d of trailingBusinessDays(3)) {
      const score = await runPerformanceCheck({ date: d });
      totalScored += score.count;
      console.log(`[CRON] runPerformanceCheck ${d} done — ${score.count} users scored`);
    }
    console.log(`[CRON] runPerformanceCheck trailing-3 done — ${totalScored} user-days scored`);
    // Escalation reads only the latest day's scores; run it once for today.
    const esc = await runEscalationCheck();
    console.log(`[CRON] runEscalationCheck done — ${esc.count} escalation(s) fired`);
  } catch (e) {
    console.error('[CRON] Performance Accountability error:', e.message);
    await sendCronAlert('daily-18utc-performance-scoring/new-accountability', e);
  }
}));

// Daily 6 PM: Goal Engine — 15% divergence check, auto-recalc if exceeded
cron.schedule('0 18 * * *', withAlerts('daily-18utc-goal-divergence', async () => {
  console.log('[CRON] Goal divergence check starting...');
  const result = await checkAndRecalc();
  if (result.skipped) console.log(`[CRON] Divergence check skipped — ${result.reason}`);
  else console.log(`[CRON] Divergence check fired — ${result.month} ${result.direction} by ${result.divergence_pct.toFixed(1)}%, recalc triggered`);
}));

// ── AI Agent System crons (timezone: America/Chicago / CST) ───────────────────
// The orchestrator routes each segment to its specialized agents at the local
// time that matches that team's morning.
const CST = { timezone: 'America/Chicago' };

// Hourly at :27. Drafts supplier requests, compares replies and lists overdue ones, for people to approve.
// It cannot send, so it is one of the PREPARATION_CRONS. The Tuesday job below does send, and stays held.
cron.schedule('27 * * * *', withAlerts('procurement-preparation-hourly', async () => {
  const r = await require('./src/lib/office/procurement-preparation').runPreparation();
  console.log(`[CRON] procurement preparation: ${r.refusal ? `did not run, ${r.refusal}` : `${r.prepared} prepared, ${r.replaced} replaced, ${r.unchanged} unchanged, ${r.settled} settled`}${r.stopped ? `, STOPPED ${r.stopped}` : ''}`);
  if (r.failed.length) throw new Error(`procurement preparation: ${r.failed.length} item(s) failed, first: ${r.failed[0]}`);
}), CST);

// Tuesday 9am CST — Procurement Agent v2: send RFQ emails for molecules approved
// Monday. Runs after the Monday approval window so Palash's approvals are captured.
cron.schedule('0 9 * * 2', withAlerts('weekly-tue-9cst-procurement-rfqs', async () => {
  console.log('[CRON] Procurement Agent starting...');
  const r = await runProcurementAgent();
  console.log(`[CRON] Procurement Agent done — ${r.rfqs_created} RFQs, ${r.emails_sent} supplier emails, ${r.errors.length} errors`);
  if (r.errors.length) console.warn('[CRON] Procurement errors:', r.errors.slice(0, 5));
}), CST);

// Daily 9am CST — Inquiry Agent: send follow-ups + daily summary to Naresh.
cron.schedule('0 9 * * *', withAlerts('daily-9cst-inquiry-agent', async () => {
  console.log('[CRON] Inquiry Agent starting...');
  const r = await runInquiryAgent();
  console.log(`[CRON] Inquiry Agent done — ${r.active_inquiries} active, ${r.follow_ups_sent} follow-ups, ${r.closed} closed`);
}), CST);

// Every 5 minutes (was hourly at :45; the name stays because stops, health records and history use it).
// A responsible person has to hear about a customer's message while it still matters.
cron.schedule('0-59/5 * * * *', withAlerts('hourly-45-inquiry-poll', async () => {
  // Poll sales@abiozen.com for new inquiry emails: open new inquiries (auto-send
  // the AI first response) and route buyer replies into their open threads.
  const r = await pollSalesEmailbox();
  const told = await require('./src/lib/office/conversation-control').retryAnnouncements();
  const waited = await require('./src/lib/agents/inquiry-agent').retryWaitingReplies();
  if (waited.waiting) console.log(`[CRON] replies waiting for a staff alert: ${waited.waiting}, sent ${waited.sent}, closed ${waited.closed}`);
  if (told.tried) console.log(`[CRON] communication announcements retried: ${told.announced}/${told.tried}`);
  console.log(`[CRON] Sales mailbox poll — ${r.new_inquiries} new, ${r.replies_routed} replies, ${r.skipped} skipped${r.warning ? ' · ' + r.warning : ''}`);
}), CST);

// Noon CST daily — PRODUCT BOUNDARY shadow read, while the boundary is in shadow mode.
// Reports to agent_activity_log + a notification so nobody has to remember to look. Runs in-app
// because the shadow log is only reachable from here: DATABASE_URL is postgres.railway.internal,
// which nothing outside this container can resolve, so a cloud routine would fire and fail.
// SELF-RETIRING: skips unless PRODUCT_BOUNDARY_MODE is 'shadow', so it stops once enforcement is
// decided rather than becoming a daily message nobody reads.
cron.schedule('0 12 * * *', withAlerts('daily-12cst-product-shadow-read', async () => {
  if (String(process.env.PRODUCT_BOUNDARY_MODE || 'shadow').toLowerCase() !== 'shadow') {
    console.log('[CRON] product-boundary shadow read skipped — mode is not shadow');
    return;
  }
  const { productShadowReport, formatShadowReport } = require('./src/lib/products/shadow-report');
  const r = await productShadowReport({ hours: 24 });
  const body = formatShadowReport(r);
  console.log('[CRON] product-boundary shadow read\n' + body);
  const { logAgentActivity } = require('./src/lib/agent-core');
  await logAgentActivity({
    agent_name: 'product-boundary', action_type: 'shadow_read',
    reasoning: body.slice(0, 3000),
    output_summary: `evaluated=${r.totals.evaluated} would_block=${r.totals.would_block} unresolved=${r.totals.unresolved}`.slice(0, 300),
  }).catch(() => {});
  // A would_block or an unresolved route is actionable; a clean read is not worth a notification.
  if (r.totals.would_block > 0 || r.totals.unresolved > 0) {
    await require('./src/lib/notify').notify({
      kind: 'agent_failed',
      severity: r.totals.would_block > 0 ? 'error' : 'warning',
      title: r.totals.would_block > 0
        ? `Product boundary: ${r.totals.would_block} would-block — middleware bug`
        : `Product boundary: ${r.totals.unresolved} unresolved route(s) — map gap`,
      body: body.slice(0, 500), link_page: 'agent-control',
    }).catch(() => {});
  }
}), CST);

// Wednesday 10am CST — Reorder Agent: mid-week reorder sweep of past buyers.
cron.schedule('0 10 * * 3', withAlerts('weekly-wed-10cst-reorder-agent', async () => {
  console.log('[CRON] Reorder Agent (Wed) starting...');
  const r = await runReorderAgent({ topN: 20 });
  console.log(`[CRON] Reorder Agent done — ${r.candidates_found} candidates, ${r.campaigns_created} campaigns, ~$${r.estimated_pipeline} pipeline`);
}), CST);

// Sunday 8pm CST — Reorder Agent: weekend prep for Monday outreach.
cron.schedule('0 20 * * 0', withAlerts('weekly-sun-20cst-reorder-agent', async () => {
  console.log('[CRON] Reorder Agent (Sun) starting...');
  const r = await runReorderAgent({ topN: 20 });
  console.log(`[CRON] Reorder Agent done — ${r.candidates_found} candidates, ${r.campaigns_created} campaigns`);
}), CST);

// Every night 11pm CST — Research Agent: scan PubMed/FDA/patents/trials/news.
cron.schedule('0 23 * * *', withAlerts('nightly-23cst-research-agent', async () => {
  console.log('[CRON] Research Agent starting...');
  const r = await runResearchAgent();
  console.log(`[CRON] Research Agent done — ${r.findings_total} findings (${r.high_relevance} high), ${r.patents_flagged} patents flagged, ${r.errors.length} errors`);
  if (r.errors.length) console.warn('[CRON] Research errors:', r.errors.slice(0, 5));
}), CST);

// Monday 8am CST — weekly research digest to Naresh (from stored findings).
cron.schedule('0 8 * * 1', withAlerts('weekly-mon-8cst-research-digest', async () => {
  const r = await runWeeklyDigest();
  console.log(`[CRON] Research digest — ${r.findings} findings, sent=${r.sent}`);
}), CST);

// Daily 2am CST — Clinical Demand Intelligence: ingest ClinicalTrials.gov studies,
// classify → infer molecules → catalog-match. Flag-gated no-op unless
// RESEARCH_INTEL_ENABLED='true'; orchestrator never throws (returns errors[]).
cron.schedule('0 2 * * *', withAlerts('daily-2cst-research-intel', async () => {
  if (String(process.env.RESEARCH_INTEL_ENABLED).toLowerCase() !== 'true') {
    console.log('[CRON] Clinical Demand Intelligence skipped (RESEARCH_INTEL_ENABLED != true)');
    return;
  }
  console.log('[CRON] Clinical Demand Intelligence starting...');
  const r = await runResearchIntelIngest({ maxStudies: 50, dryRun: false });
  console.log(`[CRON] Clinical Demand Intelligence done — ${r.studies_new} new studies, ${r.molecules_persisted} molecules, ${r.sourcing_opportunities} opps, $${r.cost_usd}, watermark=${r.watermark_after}, ${r.errors.length} errors`);
  if (r.errors.length) console.warn('[CRON] RI errors:', r.errors.slice(0, 5));
}), CST);

// ── THE WORKFORCE CHAIN, ON A SCHEDULE ──────────────────────────────────────
//
// 3:37, 9:37, 15:37 and 21:37 CST — the demand pipeline works the studies Clinical
// Demand Intelligence discovered at 2am into the commercial chain: sponsor name →
// Apollo organization → enriched procurement/R&D contacts → a drafted, HELD email.
//
// EVERY STEP IS AN EXISTING FUNCTION. resolve.js and outreach.js already did exactly
// this behind POST /research-intelligence/studies/:id/resolve-org — one study, one
// human click. This schedule is the missing part, not the capability: without it the
// discovered opportunities sit on the dashboard and nobody works them.
//
// Minute 37 so it lands on neither the hour nor minute 13 (the Commercial Manager's
// shift), and an hour and a half after discovery so it finds what discovery brought in.
// Four times a day rather than once because a single pass works at most five studies
// and the backlog would never clear.
//
// Gated on RESEARCH_INTEL_ENABLED — the same switch as discovery and the same switch
// the /research-intelligence routes check. One flag for the whole area, so turning the
// area off does not leave half of it running.
//
// THIS JOB SPENDS, in two currencies. Its whitelist entry in src/lib/cron-alerts.js
// says so in terms and names the three bounds (the shared dollar pool, its own
// per-run dollar fuse, its own Apollo credit fuse). The orchestrator never throws, so
// withAlerts pages a human only for a genuine fault.
cron.schedule('37 3,9,15,21 * * *', withAlerts('abiozen-demand-pipeline', async (firedAt) => {
  if (String(process.env.RESEARCH_INTEL_ENABLED).toLowerCase() !== 'true') {
    console.log('[CRON] demand pipeline skipped (RESEARCH_INTEL_ENABLED != true)');
    return;
  }
  const { instrumentedRun } = require('./src/lib/run-ledger');
  const DP = require('./src/lib/agents/demand-pipeline');
  const CM = require('./src/lib/office/commercial-manager');
  const { query } = require('./src/lib/db');

  return instrumentedRun(
    { workflow: DP.WORKFLOW, product: 'internal', trigger: 'cron',
      triggerDetail: '37 3,9,15,21 * * * (CST)', firedAt },
    async () => {
      // Same company resolution the Commercial Manager uses, and the same refusal
      // semantics: no active company is a configuration gap, two is genuinely
      // ambiguous, and neither is this agent malfunctioning.
      const co = await CM.resolveSoleCompanyForAgent({ query });
      if (co.refusal) {
        console.log(`[CRON] demand pipeline — no run: ${co.refusal} — ${co.detail || ''}`);
        return { worked: false, refusal: co.refusal };
      }

      const r = await DP.runDemandPipeline({ companyId: co.companyId, deps: { query } });
      if (r.worked === false) {
        console.log(`[CRON] demand pipeline — no run: ${r.refusal}`
          + (r.scope ? ` (${r.scope})` : '') + (r.stop_unknown ? ' [kill state unreadable]' : ''));
        return r;
      }

      // `candidates` is printed as its STATE when the table could not be read. A bare
      // 0 there would read as "there is nothing to work" when the truth is "I could
      // not look" — the Number(null) collapse this codebase has been bitten by twice.
      const candidates = r.candidates_state === 'counted' ? r.candidates : r.candidates_state;
      console.log(`[CRON] demand pipeline ${r.session_id}: `
        + `candidates=${candidates} considered=${r.considered} `
        + `orgs_resolved=${r.organizations_resolved} contacts=${r.contacts_found} `
        + `drafts_held=${r.drafts_prepared} queued_for_pick=${r.queued.length} `
        + `skipped=${r.skipped.length} failed=${r.failed.length} `
        + `credits=${r.credits_used} est=$${r.est_cost_usd} outbound=${r.outbound_actions}`);

      if (r.fuse) {
        console.log(`[CRON] demand pipeline: stopped early on the ${r.fuse} fuse — `
          + `${r.credits_used}/${r.max_credits} credits, $${r.est_cost_usd}/$${r.max_usd}. `
          + 'Remaining studies are untouched and will be worked on the next run.');
      }
      if (r.stopped_midrun) {
        console.log('[CRON] demand pipeline: STOPPED MID-RUN by a kill switch — the remaining '
          + 'studies were refused, not worked and found empty');
      }
      // The queue is the founder's one-click work, so it is named rather than counted.
      // A number alone would not say which sponsors need a human eye or why.
      for (const qd of r.queued.slice(0, 10)) {
        console.log(`[CRON] demand pipeline: NEEDS A PICK — ${qd.nct_id} "${qd.sponsor}" `
          + `(${qd.reason}, ${qd.candidates} candidate(s))`);
      }
      for (const f of r.failed.slice(0, 5)) {
        console.log(`[CRON] demand pipeline: ${f.stage} failed${f.nct_id ? ' on ' + f.nct_id : ''} — ${f.error}`);
      }

      // Expenditure reconciliation, every run, against the ledger meteredCall writes.
      // The estimate above prices at standard rates on purpose so the fuse trips
      // early, so estimate ≥ ledger is the healthy direction. The reverse — the ledger
      // ABOVE the estimate — means tokens were spent this run did not attribute to
      // itself, and that is the finding worth waking up to.
      const rec = await DP.reconcile({ queryFn: query });
      if (rec.state !== 'counted') {
        console.log(`[CRON] demand pipeline: ledger NOT RECONCILED (${rec.state}) — ${rec.error || ''}`);
      } else {
        const total = rec.rows.reduce((a, x) => a + Number(x.ledger_usd || 0), 0);
        const unknown = rec.rows.reduce((a, x) => a + Number(x.unknown_cost || 0), 0);
        console.log(`[CRON] demand pipeline: ledger today $${total.toFixed(4)} across `
          + `${rec.rows.map((x) => `${x.workflow}=${x.calls}`).join(' ')}`
          // An unknown-cost call writes a NULL that SUM() skips, so the total
          // UNDERSTATES real spend whenever this is above zero. Saying so beats a
          // reader treating the total as complete.
          + (unknown ? ` | ${unknown} call(s) with no provider usage — the total is a FLOOR` : ''));
      }
      return r;
    }
  );
}), CST);

// Monday 11am CST — Meet Agent: process weekend/Monday-morning standup recordings.
cron.schedule('0 11 * * 1', withAlerts('weekly-mon-11cst-meet-agent', async () => {
  console.log('[CRON] Meet Agent (Mon) starting...');
  const r = await runMeetAgent({ lookbackDays: 3 });
  console.log(`[CRON] Meet Agent done — ${r.meetings_processed} meetings, ${r.tasks_created} tasks${r.warning ? ' | ' + r.warning : ''}`);
}), CST);

// Friday 4pm CST — Meet Agent: process the week's meeting recordings.
cron.schedule('0 16 * * 5', withAlerts('weekly-fri-16cst-meet-agent', async () => {
  console.log('[CRON] Meet Agent (Fri) starting...');
  const r = await runMeetAgent({ lookbackDays: 7 });
  console.log(`[CRON] Meet Agent done — ${r.meetings_processed} meetings, ${r.tasks_created} tasks${r.warning ? ' | ' + r.warning : ''}`);
}), CST);

// Every 2 hours during business hours (9/11/13/15/17 CST, Mon–Fri) — poll Gmail
// for new Gemini meeting-notes emails and auto-process them (1-day lookback so
// each run only touches fresh notes; unread + at-most-once claim make it idempotent).
cron.schedule('0 9,11,13,15,17 * * 1-5', withAlerts('biz-hours-2h-gemini-notes', async () => {
  console.log('[CRON] Gemini notes poll starting...');
  const r = await require('./src/lib/agents/meet-agent').pollGeminiMeetingNotes({ lookbackDays: 1 });
  console.log(`[CRON] Gemini notes done — ${r.processed}/${r.found} processed, ${r.tasks_created} tasks${r.warning ? ' | ' + r.warning : ''}`);
}), CST);

// Thursday 9am CST — flag RFQ outreach with no supplier response after 48h.
cron.schedule('0 9 * * 4', withAlerts('weekly-thu-9cst-procurement-followup', async () => {
  const r = await checkNoResponse({ hours: 48 });
  console.log(`[CRON] Procurement follow-up — flagged ${r.flagged_no_response} outreach as no_response`);
}), CST);

// 10:30pm CST — procurement team morning briefing (9am IST next day)
cron.schedule('30 22 * * *', withAlerts('daily-2230cst-procurement-ist-briefing', async () => {
  console.log('[CRON] Procurement IST briefing starting...');
  const r = await runMorningBriefing({ segment: 'procurement_ist' });
  console.log(`[CRON] Procurement IST briefing done — ran: ${r.ran.join(', ') || 'none'}`);
}), CST);

// 1:30am CST — dev + SEO team morning briefing (1pm IST)
cron.schedule('30 1 * * *', withAlerts('daily-130cst-dev-seo-ist-briefing', async () => {
  console.log('[CRON] Dev/SEO IST briefing starting...');
  const r = await runMorningBriefing({ segment: 'dev_seo_ist' });
  console.log(`[CRON] Dev/SEO IST briefing done — ran: ${r.ran.join(', ') || 'none'}`);
}), CST);

// 7:00am CST — CEO briefing (CEO only), business days only.
// Skips weekends and US federal holidays (isWorkday, evaluated in CST). The cron
// still fires daily; the guard inside decides whether to send.
cron.schedule('0 7 * * *', withAlerts('daily-7cst-ceo-briefing', async () => {
  await require('./src/lib/office/workforce-monitor').reportDaily({ query }); // in-app feed; no email
  const status = workdayStatus();
  if (!status.workday) {
    console.log(`[CRON] CEO briefing skipped — ${status.reason} (${businessToday()})`);
    return;
  }
  console.log('[CRON] CEO briefing starting...');
  const r = await runMorningBriefing({ segment: 'ceo' });
  console.log(`[CRON] CEO briefing done — ran: ${r.ran.join(', ') || 'none'}`);
}), CST);

// Monday 10:00am CST — drafts the week's LinkedIn content (product / market /
// company-update posts) into linkedin_content_queue and emails the CEO.
cron.schedule('0 10 * * 1', withAlerts('weekly-mon-10cst-linkedin-content', async () => {
  console.log('[CRON] LinkedIn content scheduler starting...');
  const r = await runWeeklyLinkedInCampaign();
  console.log(`[CRON] LinkedIn content scheduler done — ${r.drafts_created} drafts for week of ${r.week.monday}`);
}), CST);

// Weekdays 8:00am CST — US team briefing + agent task assignment (HR review on
// Mondays). Already ran in America/Chicago via CST; restricted to weekdays here.
cron.schedule('0 8 * * 1-5', withAlerts('weekdays-8cst-us-team-briefing', async () => {
  console.log('[CRON] US team briefing starting...');
  const r = await runMorningBriefing({ segment: 'us_team' });
  console.log(`[CRON] US team briefing done — ran: ${r.ran.join(', ') || 'none'}`);
}), CST);

// ── Every hour, :05, Mon–Fri — CPHI follow-up sender ─────────────────────────
//
// WHY HOURLY. Every guard in this campaign is already a hard refusal: a UNIQUE claim row per
// (contact, campaign, step) makes a double-send impossible rather than unlikely, stop-on-reply is
// checked immediately before each send, and nobody is mailed outside 09:30–17:00 in their OWN time
// zone. That last one is why this must be hourly: on the first live run 54 of 72 contacts were
// skipped for being outside their window, because India, China and Italy are never all at their
// desks at once. A once-a-day run reaches whoever happens to be awake at that hour and silently
// never reaches the rest.
//
// WHY max 3. A trade-show follow-up should look like a person working through a stack of business
// cards, which is what it is. Three an hour across business hours is roughly that; it also means a
// mistake in the rendering reaches three people before the next run, not seventy-two.
//
// WHY A FLAG. Deploying code must never be the act that starts mailing 72 people who shook Naren's
// hand. Setting CPHI_FOLLOWUP_ENABLED=true in Railway is a deliberate, reversible decision, made
// once, separately from any push — and removing it is how he stops the campaign from his phone
// without a deploy.
// ── WHICH EVENTS THE HOURLY JOBS COVER ───────────────────────────────────────
//
// Both hourly jobs ran exactly ONE event, read from CPHI_FOLLOWUP_EVENT. That was right when CPHI
// Milan was the only campaign. It stopped being right the moment SCOPE Europe started sending, and
// the reply-sync half is the dangerous one: a SCOPE contact who replies is never marked replied,
// so the sequence does not stop and they are chased anyway, four days after answering. Being
// chased after a good reply is the one failure that turns a warm lead cold.
//
// So the jobs iterate a LIST. CPHI_FOLLOWUP_EVENT still works and still wins if set, which keeps
// the existing Railway variable meaningful; otherwise every event with campaign copy is covered.
// A new event added to the registry must be added here too — deliberately, because sending is not
// something to switch on by side effect.
function activeCampaignEvents() {
  const pinned = String(process.env.CPHI_FOLLOWUP_EVENT || '').trim();
  if (pinned) return [pinned];
  return ['cphi-milan-2026', 'scope-europe-2026'];
}

cron.schedule('5 * * * 1-5', withAlerts('hourly-05-cphi-followup', async () => {
  if (String(process.env.CPHI_FOLLOWUP_ENABLED).toLowerCase() !== 'true') return;  // silent: hourly
  const { runFollowups } = require('./src/lib/campaigns/cphi-runner');
  const problems = [];
  // EVERY event with copy, not one. SCOPE Europe's first touches went out by hand on 23 Oct; the
  // rest are due Monday at 09:30 in London, Berlin and Rome — which is 03:30 in Chicago. A campaign
  // that only advances when somebody is awake to type a command is a campaign that stalls, and the
  // send window already guarantees each message lands inside the recipient's own working hours.
  //
  // `max` is PER EVENT, so two events at max 3 is up to six an hour. That is deliberate and small:
  // the sending domain still carries reputation damage from earlier volume.
  for (const event of activeCampaignEvents()) {
  const lines = [];   // per event: one event's log must not be printed under another's heading
  const r = await runFollowups({
    event,
    fromMailbox: process.env.CPHI_FOLLOWUP_FROM || 'naren@abiozen.com',
    max: parseInt(process.env.CPHI_FOLLOWUP_MAX || '3', 10),
    execute: true,
    // ── A WINDOW OVERRIDE THAT EXPIRES BY ITSELF ────
    // On 12 Oct Naren wanted the whole list out the same day: it was Monday, the show finished the
    // previous week, and a follow-up that waits until people drift back into their own business
    // hours arrives after the handshake has gone cold. But 51 of the 72 were in India, China and
    // Europe, hours outside their window, and the manual override could only be run over an ssh
    // session that kept dying.
    //
    // So the override lives here instead — as a DATE, never a boolean. A plain on/off flag set at
    // 22:00 on a Monday is a flag nobody remembers to unset, and the cost of forgetting is mail
    // landing at 3am local for the rest of the campaign, which is the exact tell this system exists
    // to avoid. An expiry means forgetting is harmless: the window comes back on its own.
    ignoreWindow: require('./src/lib/campaigns/send-window')
      .windowOverrideActive(process.env.CPHI_FOLLOWUP_IGNORE_WINDOW_UNTIL),
    log: (s = '') => lines.push(s),
  });
  // Quiet when there is nothing to do — this fires 45 times a week and an hourly "0 sent" buries
  // the run that actually did something. Noisy the moment it sends or fails.
  if (r.sent || r.failed || r.unfiled.length) {
    console.log(`[CRON] follow-up ${event} — ${r.sent} sent, ${r.failed} failed, `
      + `${r.due} were due of ${r.candidates}${r.unfiled.length ? `, ${r.unfiled.length} UNFILED` : ''}`);
    console.log(lines.join('\n'));
  }
  // withAlerts emails on a throw, so the two states that need a human become throws: a send that
  // errored, and a claim row with no Gmail id — the "did that actually send?" case, worth an email
  // precisely because nobody is watching the logs. COLLECTED rather than thrown inside the loop,
  // because one event's bad hour must not silently cancel the other event's whole send.
  if (r.failed) problems.push(`${event}: ${r.failed} send(s) failed — see cphi_followup_sends.error`);
  if (r.unconfirmed) {
    problems.push(`${event}: ${r.unconfirmed} claimed send(s) have no Gmail message id; they may or `
      + `may not have gone. SELECT * FROM cphi_followup_sends WHERE sent_at IS NULL`);
  }
  }
  if (problems.length) throw new Error(problems.join(' · '));
}), CST);

// ── Every hour, :25, every day — find out who has replied ────────────────────
//
// On 13 Oct the delivery audit reported eight CPHI suppliers had replied and the reply queue,
// run a minute later, reported none. Both read honestly: the audit asked Gmail, the queue read
// cphi_followup_state.status — which the runner only writes at the moment it is about to send
// somebody's NEXT step, four days away. Gmail knew; PlaybookOS did not.
//
// The stop-on-reply guard was never at risk, because that check happens immediately before each
// send. What was broken is that a reply — the most important event in this system — stayed
// invisible until a timer fired. A supplier's catalogue sitting unnoticed for four days is the
// campaign's whole value going stale in an inbox.
//
// Every day rather than weekdays: people answer at the weekend, and knowing on Monday morning is
// worth more than the handful of API calls. No flag gates it, because it only READS Gmail and
// moves active → replied; it sends nothing and can wake nobody up.
cron.schedule('25 * * * *', withAlerts('hourly-25-cphi-reply-sync', async () => {
  const mailbox = process.env.CPHI_FOLLOWUP_FROM || 'naren@abiozen.com';
  const { gmailClientFor } = require('./src/lib/gmail/client');
  const { syncReplies } = require('./src/lib/campaigns/reply-sync');
  const { query } = require('./src/lib/db');

  const g = await gmailClientFor(mailbox);
  if (g.error) throw new Error(`CPHI reply sync cannot act as ${mailbox}: ${g.error}`);

  // EVERY event, not one. A reply that is not seen does not stop the sequence.
  const failures = [];
  // ── WHY THIS IS COLLECTED ACROSS EVENTS AND NOT A LOOP-LOCAL ────
  // It was `let r` INSIDE the loop, and the unreadable-thread check below read `r` after the loop
  // closed. `r` is block-scoped, so that line threw `ReferenceError: r is not defined` on EVERY
  // run — including every successful one. The sync itself completed first, so replies were being
  // marked correctly and the job then died on its last statement, which withAlerts turned into an
  // alert email 168 times a week. Alert noise that fires on success is worse than no alert: it
  // trains the reader to ignore the channel, and a real failure arrives looking identical.
  //
  // The warning it was trying to print had therefore never once appeared. An unreadable thread
  // stays ACTIVE, which is the safe side, but the next send skips that person rather than risk
  // writing over a reply — so a persistent one silently removes somebody from the campaign.
  const unknown = [];
  for (const event of activeCampaignEvents()) {
    let r;
    try {
      r = await syncReplies({ gmail: g.gmail, event, fromMailbox: mailbox, query, execute: true });
    } catch (e) {
      // One event's failure must not silently cancel the others' sync — collect and raise at the end.
      failures.push(`${event}: ${e && e.message ? e.message : e}`);
      continue;
    }
    // Quiet unless something changed: this fires 168 times a week.
    if (r.marked) {
      console.log(`[CRON] reply sync ${event} — ${r.marked} newly replied of ${r.checked} active`);
      for (const x of r.replied) console.log(`[CRON]   ↩ ${x.name} — ${x.company} (${x.campaign})`);
    }
    for (const u of r.unknown || []) unknown.push({ ...u, event });
  }
  if (unknown.length) {
    console.warn(`[CRON] reply sync — ${unknown.length} thread(s) unreadable: `
      + unknown.map((x) => `${x.company} (${x.event}: ${x.why})`).join('; '));
  }
  if (failures.length) throw new Error(`reply sync failed for ${failures.join(' · ')}`);
}), CST);

// ── THE LEAD-FINDING AGENT · Mondays 06:20 CST ───────────────────────────────
//
// The outreach agent works the contacts that exist. Something has to find new ones, or the
// campaign empties itself in three weeks and the daily report quietly reports "0 due" forever —
// which looks exactly like a healthy, finished run.
//
// This runs scripts/ingest-research-labs.js, THE SAME SCRIPT a human runs, as a child process
// rather than as an imported function. That is deliberate. Extracting 424 lines into a library
// would create a second path through the same logic, and every defect this campaign has produced
// came from two copies of one rule drifting apart. Spawning the script means there is exactly one
// implementation and the cron exercises it.
//
// Monday before the week's sends, so a grant awarded last week is in the table by Tuesday.
//
// NOT GATED BY A FLAG. It only reads public registries and fills our own tables; nothing it
// writes can send an email, because that needs OUTREACH_ENABLED. One more flag is one more thing
// to set and forget, and the cost of forgetting this one would be a campaign that silently runs
// dry. It is idempotent — labs that already have a contact are skipped — so a repeat run is free.
// ── THE DATA ACCURACY REPORT · Mondays 07:00 CST ─────────────────────────────
//
// Every diagnostic in this repo needs `railway ssh`, and on 26 and 27 October that gateway failed
// twice — once on key verification, once on a connection timeout. A measurement nobody can reach
// is not a measurement, and the accuracy of this data is about to stop being a conversation and
// become a warranty: the moment somebody pays for lead data, "how accurate is this?" has an
// answer with money behind it.
//
// So it arrives by email instead, after the ingest has run, measuring the data as it stands that
// week. Monday 07:00, forty minutes after the ingest at 06:20, which is comfortably longer than
// the ingest takes and before the 09:10 send.
//
// It spawns the same script a human runs, for the reason the ingest does: a second path through
// the same logic is how every defect this month got in.
cron.schedule('0 7 * * 1', withAlerts('weekly-mon-7cst-data-accuracy', async () => {
  const { execFile } = require('child_process');
  const path = require('path');
  const { sendEmail } = require('./src/lib/mailer');

  const out = await new Promise((resolve, reject) => {
    execFile('node', [path.join(__dirname, 'scripts', 'audit-data-accuracy.js')],
      { timeout: 10 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`${err.message}\n${String(stderr || stdout).slice(-2000)}`));
        return resolve(String(stdout || ''));
      });
  });

  console.log('[CRON] data accuracy audit done');

  // Plain text in a <pre>, deliberately. This report's value is that every number sits beside the
  // method that produced it, and reformatting it into a tidy summary is how the caveats get lost
  // — which is the failure the report exists to prevent.
  const esc = out.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const wrong = (out.match(/WRONG INSTITUTION\s+(\d+)/) || [])[1];
  const subject = Number(wrong) > 0
    ? `Data accuracy — ${wrong} address(es) on the WRONG INSTITUTION`
    : `Data accuracy — ${new Date().toISOString().slice(0, 10)}`;

  await sendEmail({
    to: process.env.OUTREACH_REPORT_TO || 'naren@abiozen.com',
    subject,
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;font-size:14px;color:#15202b">
<p style="margin:0 0 12px 0">Measured, not asserted. VERIFIED = checked against the source ·
UNVERIFIED = cannot be checked from here · WRONG = checked and disagrees.</p>
<pre style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;line-height:1.5;white-space:pre-wrap;background:#f7f8fa;padding:14px;border-radius:6px">${esc}</pre>
</div>`,
  });

  // A row whose address belongs to a different institution would send a confident, personalised
  // letter to a stranger. withAlerts emails on a throw, so that becomes one.
  if (Number(wrong) > 0) {
    throw new Error(`${wrong} research address(es) belong to a different institution than the `
      + 'record says — they must not be emailed until corrected');
  }
}), CST);

cron.schedule('20 6 * * 1', withAlerts('weekly-mon-620cst-research-ingest', async () => {
  const { execFile } = require('child_process');
  const path = require('path');
  const script = path.join(__dirname, 'scripts', 'ingest-research-labs.js');
  const limit = process.env.RESEARCH_INGEST_LIMIT || '200';

  const out = await new Promise((resolve, reject) => {
    execFile('node', [script, `--limit=${limit}`, '--execute'],
      // Generous: it enriches each lab over two external APIs and prints a line per lab, so a
      // hundred-plus network round trips is normal. maxBuffer because that output is long.
      { timeout: 25 * 60 * 1000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`${err.message}\n${String(stderr || stdout).slice(-2000)}`));
        return resolve(String(stdout || ''));
      });
  });

  // The last lines carry the WROTE and TOTALS summary; the per-lab lines are noise in a log.
  const tail = out.trimEnd().split('\n').slice(-6).join('\n');
  console.log('[CRON] research ingest done\n' + tail);

  // A run that found nothing new is worth knowing about: it means either the registry has nothing
  // fresh for this topic, or something upstream changed shape. Both need a human eventually, and
  // neither announces itself.
  if (/\+0 lab\(s\), \+0 contact\(s\)/.test(out)) {
    console.warn('[CRON] research ingest added nothing new — worth checking the topic filter '
      + 'if this repeats for a third week');
  }
}), CST);

// ── THE OUTREACH AGENT · weekdays 09:10 CST ──────────────────────────────────
//
// Finds who is due, checks nobody has replied, sends, files, and emails Naren what it did.
//
// WHY 09:10 AND NOT 09:00. Six jobs already fire on the hour. A send that queues behind five
// other Claude calls drifts unpredictably, and these messages are spaced 45-95s apart over eight
// recipients — a start time that slides is a batch that lands at lunch.
//
// WHY WEEKDAYS. The recipients are university faculty and procurement staff. A cold email that
// arrives on Sunday is read on Monday with the weekend's backlog, which is the worst slot there
// is. Follow-ups stay due over the weekend and go out on the Monday.
//
// WHY THE BOUNCE SCAN RUNS FIRST, IN THE SAME JOB. The 5% gate in runOutreach reads
// outreach_bounces. For one batch that table had no writer, so the gate reported 0.0% and would
// have reported 0.0% if every address had failed. Scanning immediately before sending means the
// gate is reading something current rather than something stale — and a hard bounce found this
// morning stops that person's sequence before today's send, not after it.
//
// WHY A FLAG. OUTREACH_ENABLED must be set before anything sends. The same process-environment
// trap described below applies: this is read at fire time, not at boot, but the value comes from
// the environment this process captured at launch, so a variable added after deploy needs a
// redeploy to take effect.
cron.schedule('10 9 * * 1-5', withAlerts('weekday-910cst-outreach-agent', async () => {
  const { runOutreach, scanBounces } = require('./src/lib/agents/outreach-agent');
  const { sendOutreachReport } = require('./src/lib/agents/outreach-report');

  const enabled = String(process.env.OUTREACH_ENABLED || '').toLowerCase() === 'true';
  const max = Math.max(1, Math.min(50, parseInt(process.env.OUTREACH_MAX || '8', 10) || 8));
  const lines = [];
  const log = (s = '') => lines.push(s);

  // Read Gmail and record failures first, so the gate below is current.
  let bounce = null;
  try {
    bounce = await scanBounces({ execute: true, days: 14, log });
  } catch (e) {
    // A scan that cannot run is not a reason to send blind. Raising here means withAlerts emails,
    // and nothing goes out on an unmeasured list.
    throw new Error(`outreach bounce scan failed, so nothing was sent: ${e.message}`);
  }

  if (!enabled) {
    console.log('[CRON] outreach agent — OUTREACH_ENABLED is not true, nothing sent. '
      + `Bounce scan ran: ${bounce.found.length} failure(s) in ${bounce.sent} send(s).`);
    return;
  }

  const run = await runOutreach({ execute: true, max, log });

  // Noisy when it did something, quiet otherwise — this fires 5 times a week and a daily
  // "0 sent" in the log buries the run that mattered.
  if (run.sent || run.failed || run.repliedNow.length || run.unfiled.length || run.stopped) {
    console.log(`[CRON] outreach — ${run.sent} sent, ${run.failed} failed, `
      + `${run.repliedNow.length} replied, ${run.due} due of ${run.routed} routed`
      + `${run.stopped ? ` · HELD: ${run.stopped}` : ''}`);
    console.log(lines.join('\n'));
  }

  // The report goes out even on a quiet day only if something is worth saying; composeOutreachReport
  // decides. A daily "0 sent" for a fortnight trains the reader to ignore the one that matters.
  try {
    await sendOutreachReport({ run, bounce });
  } catch (e) {
    console.warn('[CRON] outreach report could not be emailed:', e.message);
  }

  // The two states that need a human become throws, because nobody is watching the logs: a send
  // that errored, and a claim row with no Gmail id — the "did that actually send?" case.
  const problems = [];
  if (run.failed) problems.push(`${run.failed} send(s) failed`);
  if (run.unconfirmed) {
    problems.push(`${run.unconfirmed} claimed send(s) have no Gmail message id; they may or may `
      + 'not have gone. SELECT * FROM outreach_sends WHERE confirmed = FALSE');
  }
  if (problems.length) throw new Error(problems.join(' · '));
}), CST);

// ── SAY, AT BOOT, WHAT THE CAMPAIGN WILL ACTUALLY DO ─────────────────────────
//
// On 12 Oct the release stalled on something invisible. The code was deployed, the Railway variable
// was set, and `railway ssh 'node -e "...process.env..."'` printed exactly the right values — so
// everything looked correct. It was not: that ssh command spawns a FRESH process, which reads the
// current service config, while the long-running server process captured process.env at launch and
// never sees a later change. The variable had been added seven minutes after this process started.
// The cron therefore had the new code and the old environment, and sent one message instead of
// fifty-three with no error anywhere.
//
// A running process cannot be interrogated from outside about its own environment. So it says so
// itself, once, at boot — where the deploy log puts it next to the commit that produced it.
(() => {
  const { windowOverrideActive } = require('./src/lib/campaigns/send-window');
  const until = process.env.CPHI_FOLLOWUP_IGNORE_WINDOW_UNTIL;
  const on = String(process.env.CPHI_FOLLOWUP_ENABLED).toLowerCase() === 'true';
  const override = windowOverrideActive(until);
  console.log(`[BOOT] CPHI follow-up: ${on ? 'ENABLED' : 'disabled'}`
    + ` · max ${parseInt(process.env.CPHI_FOLLOWUP_MAX || '3', 10)}/run`
    + ` · window ${override ? `OVERRIDDEN until ${until} (sends outside recipient-local hours)`
      : 'enforced (09:30–17:00 recipient-local)'}`
    + `${until && !override ? ` · CPHI_FOLLOWUP_IGNORE_WINDOW_UNTIL="${until}" is set but NOT active` : ''}`);
})();

// ── THE SAME, FOR THE OUTREACH AGENT ─────────────────────────────────────────
//
// Setting OUTREACH_ENABLED in Railway and redeploying LOOKS identical, from outside, to setting it
// and not redeploying — and the second one sends nothing, for ever, with a healthy-looking cron
// that reports "0 sent". That is the 12 Oct failure above, and it cost a whole send.
//
// There is no way to ask a running process what environment it captured, so it states it here,
// once, in the deploy log next to the commit. This line is the only place the answer exists.
(() => {
  const on = String(process.env.OUTREACH_ENABLED || '').toLowerCase() === 'true';
  const max = parseInt(process.env.OUTREACH_MAX || '8', 10) || 8;
  const from = process.env.OUTREACH_FROM || 'sales@abiozen.com';
  const replyTo = process.env.OUTREACH_REPLY_TO || 'naren@abiozen.com';
  const reportTo = process.env.OUTREACH_REPORT_TO || 'naren@abiozen.com';
  console.log(`[BOOT] outreach agent: ${on ? 'ENABLED' : 'DISABLED — nothing will send'}`
    + ` · weekdays 09:10 CST · max ${max}/run`
    + ` · from ${from} · replies to ${replyTo} · report to ${reportTo}`);
  if (!on) {
    console.log('[BOOT]   OUTREACH_ENABLED is not "true" IN THIS PROCESS. If you just set it in '
      + 'Railway, the variable only reaches a process started AFTER the change — redeploy, and '
      + 'this line will say ENABLED.');
  }
  // The research ingest is not flag-gated, so say when it runs rather than leaving somebody to
  // wonder whether it is wired at all.
  console.log(`[BOOT] research ingest: Mondays 06:20 CST · limit `
    + `${process.env.RESEARCH_INGEST_LIMIT || '200'} awards · always on (it sends nothing)`);

  // WHETHER THE CLOUD CLAIMER HAS AN IDENTITY, SAID ONCE.
  //
  // The 2-minute cron returns silently when no cloud worker is provisioned, and logs nothing when a
  // provisioned worker finds no work. Those two states are indistinguishable from the logs, so
  // "confirm the production cloud identity is active" — a founder verification requirement — had no
  // answer anywhere: not in the logs, not at boot, and not without an authenticated call.
  //
  // Reading the absence of claim lines as "no worker" is exactly the inference that produced a false
  // overnight report on 2026-12-22, when four tasks had in fact been leased and succeeded. One line
  // that states the fact is worth more than any amount of reasoning about missing lines.
  // A promise chain, not await: this boot block is a synchronous IIFE, and making it async to
  // report one line would change when every line below it prints.
  require('./src/lib/worker/cloud-claimer').findCloudWorker({ query }).then(function (w) {
    console.log(w
      ? `[BOOT] cloud claimer: ACTIVE — worker ${w.id} · claims cloud-eligible work every 2 minutes`
      : '[BOOT] cloud claimer: NOT PROVISIONED — the 2-minute cron returns silently until an admin '
        + 'provisions it from Commercial Workforce, section 7');
  }).catch(function (e) {
    // A read failure is not an absent worker, and must not be reported as one.
    console.log('[BOOT] cloud claimer: UNKNOWN — could not read the worker identity: '
      + String((e && e.message) || e).slice(0, 200));
  });
})();

// ── K4 ACTIVATION: THE STALE-RUN REAPER ──────────────────────────────────────
//
// Authorized after the production measurement showed non-terminal=0, eligible=0, known_unknown=0 —
// so activation modifies no existing run. It recovers FUTURE kernel runs only.
//
// WHY THIS SHAPE, AND NOT A NEW SCHEDULER:
//   • node-cron + withAlerts is the existing mechanism all 37 crons use, so the reaper inherits the
//     kill-switch chokepoint (fail-closed on an unreadable kill state) and the alert-on-throw path.
//     `workflow=quarter-hourly-office-recovery` is registered in CRON_SCOPES, so an operator can
//     stop the reaper by name and K8 accepts that key.
//   • instrumentedRun gives it DURABLE EXECUTION EVIDENCE for free: a run row, RUN_CREATED, a
//     terminal state. A recovery mechanism with no record of its own firings would be the one
//     autonomous actor nobody could audit.
//   • OVERLAP IS PREVENTED TWICE. instrumentedRun derives a per-slot intent key, and
//     uq_agent_runs_one_active declines a second concurrent reaper outright; and even if two did
//     run, recoverRun's arbitrated UPDATE means exactly one can own any given recovery. Belt and
//     braces, because duplicate escalation is the failure that would make the exception queue
//     untrustworthy.
//   • ACTING MODE IS EXPLICIT. reap() defaults to dryRun:true as a library and is called here with
//     dryRun:false deliberately. The default is not relied upon in either direction.
//   • excludeRunId is its OWN run id, so the reaper cannot appear in its own candidate list and
//     abandon itself mid-sweep.
//
// CADENCE, AND WHY IT DOES NOT DEFINE STALENESS. Every 15 minutes, offset to :07 so it does not
// land with the hour-boundary crowd. The shortest declared ceiling is 15 minutes
// (objective-review), so a stale run is noticed within about one ceiling of exceeding it. The
// cadence only bounds DETECTION LATENCY — eligibility is decided solely by the run's own declared
// ceiling, so running more or less often can never make a fresh run stale.
cron.schedule('7,22,37,52 * * * *', withAlerts('quarter-hourly-office-recovery', async (firedAt) => {
  const { instrumentedRun } = require('./src/lib/run-ledger');
  const recovery = require('./src/lib/office/recovery');
  const LEASES_FOR_SWEEP = require('./src/lib/worker/leases');

  const out = await instrumentedRun(
    {
      workflow: 'quarter-hourly-office-recovery',
      product: 'internal',          // platform-level: recovery belongs to no one business
      trigger: 'cron',
      triggerDetail: '7,22,37,52 * * * * (UTC)',
      firedAt,
    },
    async ({ runId }) => {
      // dryRun:false is stated, never defaulted. excludeRunId keeps the sweep off its own run.
      const r = await recovery.reap({ dryRun: false, limit: 200, excludeRunId: runId });
      if (r.recovered) {
        console.log(`[CRON] office recovery: ${r.recovered} run(s) recovered, ${r.skipped} skipped `
          + `of ${r.inspected} inspected`);
        for (const x of r.results.filter((y) => y.recovered)) {
          console.log(`[CRON] office recovery: ${x.run_id} -> ABANDONED (${x.classification}`
            + `${x.exception_id ? `, exception ${x.exception_id}` : ''})`);
        }
      }

      // STALE TASKS ARE A DIFFERENT TABLE FROM STALE RUNS, AND HAD NO SWEEPER.
      //
      // `recovery.reap` above abandons stale `agent_runs`. It never looks at `worker_tasks`, so a
      // task queued past its type's `maxQueueAgeMinutes` was refused at claim
      // (`nothing_claimable_stale`) and then sat PENDING indefinitely — correctly never executed,
      // but invisible, which is the half of the owner's 2026-12-17 instruction that the claim-time
      // refusal does not satisfy: *"Do not allow stale, cancelled or unauthorized tasks to execute
      // automatically upon iMac enrollment"* is met by the refusal; *"verify that queued tasks
      // remain valid"* needs somebody to be able to SEE the invalid ones.
      //
      // `reflectStaleTasks` was written and gate-tested with the age bound (2106966) and then left
      // with no caller in production, which made the sweep real only in the gate. Here is its
      // caller. It moves an expired task to NEEDS_RESOLUTION, deliberately not CANCELLED: cancelled
      // asserts somebody decided against the work, and nobody did — the instruction merely went
      // stale before a worker existed to take it.
      //
      // It belongs in this workflow rather than a new one because it is the same job (make a stuck
      // thing actionable) on the same cadence, and `quarter-hourly-office-recovery` is already in
      // CRON_SCOPES, so the watchdog already watches it.
      const stale = await LEASES_FOR_SWEEP.reflectStaleTasks({ limit: 200 });
      if (stale.moved.length) {
        console.log(`[CRON] office recovery: ${stale.moved.length} stale task(s) -> NEEDS_RESOLUTION`);
        for (const x of stale.moved) {
          console.log(`[CRON] office recovery: task ${x.taskId} (${x.taskType}) expired unclaimed`);
        }
      }

      return { ...r, staleTasksMoved: stale.moved.length };
    },
  );

  if (out.ran === false && out.reason !== 'duplicate_intent' && out.reason !== 'stopped_by_policy') {
    // A recovery mechanism that silently stops recovering is worse than not having one, because
    // the deadlock it exists to clear returns unannounced.
    const { sendCronAlert } = require('./src/lib/cron-alerts');
    await sendCronAlert('quarter-hourly-office-recovery (did not run)',
      new Error(`reaper did not execute: ${out.reason}${out.error ? ` — ${out.error}` : ''}`));
  }
}));


// ── R1 RECONCILIATION: UNRESOLVED EXTERNAL ATTEMPTS BECOME VISIBLE ──────────
//
// Claim-before-send turns a crash from "silently maybe sent" into a durable known-unknown. This is
// the half that makes that worth anything: without it the unknown is a row in a table nobody
// queries, and platform invariant 2 — every consequential autonomous writer needs an independently
// observable reconciliation — is satisfied on paper only.
//
// It never resends, never marks a claim sent or failed from age, and never deletes one. The
// exception id derives from the claim id, so an hourly scan leaves ONE open incident per unresolved
// attempt rather than a fresh critical alert every hour.
//
// ── THE WORKFLOW WATCHDOG ────────────────────────────────────────────────────
//
// Reads workflow_health, raises a notification for anything stale, failing or never-run, and clears
// the ones that recovered. It sends no email: a capability:email.send STOP is in force and operator
// alerts are deliberately NOT exempt from it (mailer.js downgrades email.alert to email.send before
// the gate), so these alerts land in the in-app feed instead of looking for an exemption.
//
// A WATCHDOG ON THE SCHEDULER IT WATCHES IS A KNOWN WEAKNESS, not an oversight. If node-cron itself
// wedges then this wedges with it, and its silence reads as health — the exact inference this whole
// area exists to stop trusting. It is here because it costs almost nothing and catches the common
// case: one workflow dying while the rest keep running. The case it CANNOT catch is the scheduler
// dying whole, and that needs a pull from outside this process —
// scripts/workflow-health-report.js, which exits non-zero when anything is unhealthy.
//
// Minute 50: after the :41 reconciliation, and not :00 where every other scheduler fires.
cron.schedule('50 * * * *', withAlerts('hourly-50-workflow-watchdog', async () => {
  const { runWatchdog } = require('./src/lib/workflow-health-watchdog');
  const r = await runWatchdog(query);
  if (r.healthy) {
    console.log('[CRON] workflow watchdog: every workflow within its cadence'
      + `${r.recovered.length ? ` · ${r.recovered.length} recovered` : ''}`);
  } else {
    console.log(`[CRON] workflow watchdog: ${r.problemCount} unhealthy — ${r.raised.length} raised, `
      + `${r.suppressed.length} in cooldown, ${r.recovered.length} recovered`);
    for (const x of r.raised) console.log(`[CRON]   RAISED ${x.workflow}: ${x.reason}`);
  }
}));

// Minute 41 deliberately: not :00, where every other scheduler in the world also fires.
cron.schedule('41 * * * *', withAlerts('hourly-send-reconciliation', async (firedAt) => {
  const { instrumentedRun } = require('./src/lib/run-ledger');
  const reconcile = require('./src/lib/office/reconcile');

  const out = await instrumentedRun(
    {
      workflow: 'hourly-send-reconciliation',
      product: 'internal',
      trigger: 'cron',
      triggerDetail: '41 * * * * (UTC)',
      firedAt,
    },
    async () => {
      // dryRun:false is stated, never defaulted — the acting mode lives in the caller.
      const r = await reconcile.reconcile({ dryRun: false, olderThanMinutes: 15, limit: 200 });
      if (r.filed || r.alreadyOpen || r.unattributable) {
        console.log(`[CRON] send reconciliation: ${r.examined} unresolved, ${r.filed} newly filed, `
          + `${r.alreadyOpen} already open, ${r.unattributable} unattributable`);
        for (const i of r.items) {
          console.log(`[CRON] send reconciliation: claim ${i.claimId} rfq=${i.rfqId} `
            + `supplier=${i.supplierId} unresolved ${i.minutesUnresolved}m -> ${i.status}`);
        }
      }
      return r;
    },
  );

  if (out.ran === false && out.reason !== 'duplicate_intent' && out.reason !== 'stopped_by_policy') {
    // A reconciler that silently stops reconciling leaves real uncertainty about real supplier
    // correspondence unreported, which is the exact failure it exists to prevent.
    const { sendCronAlert } = require('./src/lib/cron-alerts');
    await sendCronAlert('hourly-send-reconciliation (did not run)',
      new Error(`reconciler did not execute: ${out.reason}${out.error ? ` — ${out.error}` : ''}`));
  }
}));

// ── THE ABIOZEN AI COMMERCIAL MANAGER WORKS A SHIFT ─────────────────────────
//
// Owner directive §5: real execution that survives a worker restart and does not depend on an open
// Claude Code session. This is that line satisfied — the employee runs here, in the server process,
// on a schedule, whether or not anybody is connected to anything.
//
// RESTART SURVIVAL IS NOT THE CRON. A schedule only means it fires again. What makes a restart safe
// is that the employee's identity is DERIVED (cm-<company>-<day>), so the process coming back up
// re-registers the same session rather than appearing as a second worker competing for the same
// claims — and that claims left held by the killed process become `unknown`, which only a named
// human can resolve, rather than quietly reverting to available. src/lib/office/commercial-manager.js
// carries both and the tests for both.
//
// THE HOURS ARE LISTED, NOT WRITTEN AS A STEP. The step form of an every-third-hour schedule
// contains the two characters that CLOSE a block comment, and several source-reading tests in this
// repository strip comments with a regex before scanning. One of those in a cron string blanks
// every line between the previous stray comment opener and this one, which silently hid the intake
// mount from intake-mount.test.js and failed three unrelated assertions.
//
// I then reintroduced that exact defect in the first version of THIS comment, by quoting the step
// form in order to warn about it: five tests went red, including the three intake-mount assertions
// the original note names. The characters cannot appear here at all — not in a schedule, and not in
// prose describing one. The listed hours are the same schedule and carry none of them.
//
// Minute 13 so it does not land on the hour with every other scheduler, and an hour after each
// SAM harvest (minute 20 of every third hour) so it finds what the harvest just brought in.
cron.schedule('13 1,4,7,10,13,16,19,22 * * *', withAlerts('abiozen-commercial-manager-shift', async (firedAt) => {
  const { instrumentedRun } = require('./src/lib/run-ledger');
  const CM = require('./src/lib/office/commercial-manager');
  const { query } = require('./src/lib/db');

  const out = await instrumentedRun(
    {
      workflow: CM.WORKFLOW,
      product: 'internal',
      trigger: 'cron',
      triggerDetail: '13 1,4,7,10,13,16,19,22 * * * (UTC)',
      firedAt,
    },
    async () => {
      // The explicit agent-to-company mapping first; the sole-company rule only when unmapped. This
      // called the sole-company rule directly, so activating a second company (the synthetic
      // acceptance tenant, 2026-12-19) ended every shift with ambiguous_company, and mapping the
      // agent, which is what that refusal tells the operator to do, would not have helped.
      const co = await require('./src/lib/office/financial-ownership')
        .resolveCompanyForAgent(CM.AGENT, { query });
      if (co.refusal) {
        // A refusal, not a throw: no active company is a configuration gap and two is genuinely
        // ambiguous, and neither is the employee malfunctioning. withAlerts would page somebody for
        // a condition nobody can fix at 04:13.
        console.log(`[CRON] commercial manager — no shift: ${co.refusal} — ${co.detail || ''}`);
        return { worked: false, refusal: co.refusal };
      }

      const r = await CM.runShift({
        companyId: co.companyId,
        // The employee is the author of its own assessments. Attributing them to the founder would
        // put his name on work he did not do, and an audit reading "assessed by naren@" for 400
        // rows at 04:13 would be reading a fabrication.
        assessedBy: CM.AGENT,
        deps: { query },
      });

      if (r.worked === false) {
        console.log(`[CRON] commercial manager — no shift: ${r.refusal}`
          + (r.scope ? ` (${r.scope})` : '') + (r.stop_unknown ? ' [kill state unreadable]' : ''));
        return r;
      }

      const q = r.qualify || {};
      const d = r.deadlines || {};

      // A unit that could not read its store reports its STATE, never a zero. `x.count || 0` would
      // print "0" for an absent table, which reads as "nothing to do" when the truth is "I could
      // not look" — the same Number(null) collapse this codebase has now been bitten by twice.
      const num = (unit, field) => {
        if (!unit) return 'no_unit';
        if (unit.state && unit.state !== 'counted') return unit.state;
        const v = unit[field];
        return (v === null || v === undefined) ? 'unreadable' : v;
      };

      // ── A REFUSED CLAIM IS NOT AN EMPTY RESULT ────
      //
      // The deadline report is claimed once per DAY. The second shift of the same day is REFUSED,
      // and that refusal is the duplicate-work guard doing its job. But `(d.urgent||[]).length`
      // renders it as 0, which reads as "no deadline is inside the window" — the opposite
      // conclusion from the same characters. The two must not look alike in a log a founder reads.
      const deadlines = d.claimed === false
        ? `already_filed_today${d.reason ? `(${d.reason})` : ''}`
        : (d.urgent || []).length;

      // Same distinction for the board read: if listOpportunities itself failed, `considered` is 0
      // for want of a list, not because the board is clear.
      const listFailed = (q.failed || []).some((f) => f.stage === 'list');
      const unassessed = listFailed ? 'unreadable' : (q.considered || 0);

      console.log(`[CRON] commercial manager ${r.session_id}: `
        + `unassessed=${unassessed} claimed=${q.claimed || 0} assessed=${q.assessed || 0} `
        + `skipped=${(q.skipped || []).length} failed=${(q.failed || []).length} `
        + `deadlines_inside_${CM.DEADLINE_WINDOW_DAYS}d=${deadlines} `
        + `inq_waiting=${num(r.inquiries, 'waiting')} inq_triaged=${num(r.inquiries, 'triaged')} `
        // `prospects_new` is how many status='new' rows exist, NOT how many need work.
        // `already_worked` is how many of those the claim ledger refused as done. The pair read
        // together is unambiguous; the single old `unworked` field was not — it reported the same
        // four qualified prospects as untouched on every shift for 38 hours.
        + `prospects_new=${num(r.prospects, 'considered')} `
        + `prospects_already_worked=${num(r.prospects, 'already_worked')} `
        + `prospects_qualified=${num(r.prospects, 'qualified')} `
        + `followups_due=${num(r.follow_ups, 'due')} followups_recorded=${num(r.follow_ups, 'recorded')} `
        + `ai_invocations=${r.ai_invocations} outbound=${r.outbound_actions}`);
      // ── THE SHIFT ASKS; IT DOES NOT PAY ────
      //
      // replenishPipeline records a governed request when the commercial queue is thin. This
      // wrapper deliberately does NOT run discovery in response, even though it could: the
      // CRON_MODE whitelist entry for this job is justified by
      // scripts/check-commercial-manager-isolation.js and says in terms that the job "sends
      // nothing, pays nothing and calls no model". Spending here would make that justification
      // false while leaving it on the page, which is the failure mode this codebase keeps paying
      // for. Discovery runs under 'daily-2cst-research-intel', which carries its own justification
      // naming the expenditure bound.
      // ── THE CHAIN'S LAST LINK, SAID OUT LOUD ────
      //
      // A held draft nobody is told about is a row, not prepared work. This line is
      // how the pipeline's output reaches a person without anyone opening a study
      // page. `num()` prints the STATE for a unit that could not read its store, so
      // an absent research-intelligence schema does not render as "0 drafts".
      if (r.demand_pipeline) {
        const dp = r.demand_pipeline;
        console.log('[CRON] commercial manager: demand pipeline — '
          + `drafts_held=${num(dp, 'drafts_held')} awaiting_pick=${num(dp, 'awaiting_pick')} `
          + `orgs=${num(dp, 'organizations')} filed=${dp.claimed ? 'yes' : 'no'}`
          + (dp.reason ? ` (${dp.reason})` : ''));
      }
      if (r.replenish) {
        const rp = r.replenish;
        console.log(`[CRON] commercial manager: queue depth ${rp.state === 'counted' ? rp.actionable : rp.state}`
          + ` (floor ${rp.floor}) — discovery ${rp.requested ? 'REQUESTED' : 'not requested'}: ${rp.reason}`);
      }
      if (r.stopped_midshift) {
        // A halt that arrived after the shift began. Without this line the only trace is several
        // units reporting `skipped_stopped`, which is easy to read as a fault.
        console.log(`[CRON] commercial manager: STOPPED MID-SHIFT by ${r.stopped_midshift} — `
          + 'the remaining units were refused, not run and found empty');
      }
      for (const u of (r.unit_faults || [])) {
        console.log(`[CRON] commercial manager: unit ${u.unit} FAULTED — ${u.error} `
          + '(other units still filed; anything it held is now unknown)');
      }
      for (const [name, unit] of [['inquiries', r.inquiries], ['prospects', r.prospects],
        ['follow_ups', r.follow_ups]]) {
        if (unit && unit.state && unit.state !== 'counted') {
          console.log(`[CRON] commercial manager: ${name} NOT MEASURED (${unit.state}) — ${unit.detail || ''}`);
        }
      }
      for (const f of (q.failed || [])) {
        // A failed item left its claim HELD, so endSession marked it unknown and a human must
        // resolve it. That is worth a line each rather than a count.
        console.log(`[CRON] commercial manager: opportunity ${f.id} FAILED — ${f.error} `
          + '(claim left unknown; needs a named resolution)');
      }
      if (r.fault) throw new Error(`shift faulted: ${r.fault}`);
      return r;
    },
  );

  if (out.ran === false && out.reason !== 'duplicate_intent' && out.reason !== 'stopped_by_policy') {
    const { sendCronAlert } = require('./src/lib/cron-alerts');
    await sendCronAlert('abiozen-commercial-manager-shift (did not run)',
      new Error(`the employee did not execute: ${out.reason}${out.error ? ` — ${out.error}` : ''}`));
  }
}));

// The port is bound only after the boot gate has resolved. assertReadyOrExit calls process.exit(1)
// on a schema or release failure, so on that path this callback never runs and nothing ever listens
// — which is the whole difference between refusing to start and exiting shortly after starting.
bootGate.then(() => {
  app.listen(PORT, () => {
    console.log(`
╔══════════════════════════════════════════════════╗
║         ABIOZEN PLAYBOOKOS — RUNNING             ║
╠══════════════════════════════════════════════════╣
║  URL:    http://localhost:${PORT}                   ║
║  API:    http://localhost:${PORT}/api               ║
║                                                  ║
║  First time? Run: node scripts/setup-db.js       ║
╚══════════════════════════════════════════════════╝
    `);
  });
});
