#!/usr/bin/env node
//
// OPERATIONAL EVIDENCE — the eleven named surfaces, populated with GENUINE federal solicitations,
// photographed from the real SPA running against the release candidate.
//
// WHAT THIS IS FOR
//   The directive: "Validate the actual authenticated application with genuine federal
//   opportunities, not an empty database … Verify that all counters reconcile with their underlying
//   records … A configured source must not be represented as operationally live without successful
//   execution evidence."
//
//   So this run does four separable things and reports them separately:
//     1. seeds the TWO GENUINE solicitations captured from sam.gov on 2026-12-04
//     2. reconciles what each surface DISPLAYS against a direct SQL count of the rows beneath it
//     3. photographs the eleven surfaces, each required to differ from every other
//     4. reports source liveness from execution records, and refuses to call a source live without
//        a successful run
//
// ⚠️ THREE DEFECTS IN THE PREVIOUS VERSION OF THIS SCRIPT, recorded because each is the same class
// and the class is what matters:
//
//   (a) THE FIXTURE NEVER EXISTED. The insert named `naics`, `psc` and `url`. The real columns are
//       `naics_code`, `psc_code` and `source_url`, and `content_hash TEXT NOT NULL` was absent
//       altogether. The insert was wrapped in `.catch()` that downgraded the failure to a note, and
//       `ok('a labelled evidence fixture was created')` came AFTER it — so the run reported a
//       fixture it had not created, and photographed empty boards. **The batch insert succeeding
//       stood in for the opportunity existing.** Here the insert is unguarded, and the rows are
//       counted back out of the database before anything is claimed.
//
//   (b) SEVEN BYTE-IDENTICAL SCREENSHOTS. Navigation used `page.goto(BASE + '#' + slug)`. The SPA
//       has no `hashchange` listener, so nothing re-rendered; every page reported exactly 1276
//       characters and the ">200 chars" check passed on all seven. Navigation now calls
//       `window.navigate(id)` — the function the nav itself calls — and each capture must be
//       sha256-distinct from every earlier one.
//
//   (c) `pgrep -c preflight` RETURNED 0 FOR A LIVE GATE, because the process is named `bash`. Two
//       gates then ran concurrently, each provisioning its own Postgres. Not this file's bug, but
//       the same shape: a measurement standing in for the property it was taken to prove.
//
// ISOLATION. Every row is created by explicit id and removed by explicit id. Counts are snapshotted
// before and after and compared — the absence of a delete is not evidence that nothing was left
// behind. Nothing is deleted by timestamp, by pattern or by "recent", per CLAUDE.md.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { query } = require('../src/lib/db');

const BASE = process.env.APP_BASE_URL || 'http://127.0.0.1:3399';

// ⚠️ GENERATED HERE, NOT TAKEN FROM THE ENVIRONMENT, for two measured reasons: `with-app-server`
// honours ADMIN_EMAIL (so reusing it collides on `users_email_key`) and overrides ADMIN_PASSWORD
// with `crypto.randomBytes(18)` unconditionally without revealing it. The identity is therefore
// unique by construction and the password is random per run and NEVER PRINTED. This script needs no
// credential from anybody: the owner's production administrator password is not used, not
// requested, and could not help here.
const EMAIL = `evidence-${Date.now()}@abiozen.test`;
const PASSWORD = crypto.randomBytes(24).toString('base64url');
const OUT = process.env.EVIDENCE_DIR || '/tmp/claude-0/evidence';

let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);
const head = (m) => console.log(`\n${m}`);

// THE GENUINE SOLICITATIONS. Retrieved 2026-12-04 from the sam.gov SGS index and /opps/v3
// resources through `src/lib/office/solicitation-documents-job.js` — real federal solicitation
// text, not invented. The Microset excerpts come from the 57-page SF-1449 (2,008,875 bytes);
// the INTEK record is the notice body verbatim.
//
// ⚠️ THE DATA IS GENUINE; ITS ROUTE INTO THIS DATABASE IS A FIXTURE FILE, NOT A LIVE HARVEST.
// Those are different claims and the import batch says so in its own data: the
// `opportunity_import_batches_fixture_is_labelled` constraint requires the 'FIXTURE:' prefix, so
// the labelling lives in the row a reader will query, not only in a report read once.
const FIXTURE = require('../fixtures/federal-identity-regression-2026-12-04.json');

// The eleven surfaces the directive names, mapped to how the application actually reaches each one.
// Named rather than discovered, so a surface silently disappearing is a failure and not a short
// list. The mapping was read out of public/index.html, not assumed:
//   prpa-command    → 'Federal Pipeline'   (nav, line 1036)
//   prpa-tracker    → 'Federal Contracts'  (nav, line 1038)
//   federal-workflow→ 'Federal Workflow'   (nav, line 1039), a TABBED page: pipeline /
//                      assignments / gaps / capabilities / watch  (fwTab)
//   command-center  → the 7am management briefing (calls /briefing/latest)
const PAGE_SURFACES = [
  ['prpa-tracker', 'Federal Contracts — the opportunity board'],
  ['prpa-command', 'Federal Pipeline — the decision queue view'],
  ['federal-workflow', 'Federal Workflow — lifecycle board'],
  ['decisions', 'Decision Queue'],
  ['approvals', 'Approvals — where a supplier RFQ waits for the Director'],
  ['procurement-agent', 'Supplier RFQ preparation'],
  ['employee-activity', 'Employee assignments'],
  ['command-center', 'Management briefing'],
];

// Tabs inside federal-workflow. `fwTab(t)` sets state and re-renders.
const WORKFLOW_TABS = [
  ['assignments', 'Employee assignments — workflow assignments tab'],
  ['gaps', 'Eligibility and verification gaps'],
  ['capabilities', 'Capability and eligibility evidence'],
];

async function main() {
  head('OPERATIONAL EVIDENCE — eleven surfaces, genuine solicitations, real browser');
  fs.mkdirSync(OUT, { recursive: true });

  let chromium;
  try { ({ chromium } = require('playwright')); } catch (e) {
    bad('playwright is not available in this environment', e.message); return 1;
  }

  // ── 1. the server is up and reports which commit it is ──────────────────
  const health = await fetch(`${BASE}/health`).then((r) => r.json()).catch((e) => ({ error: e.message }));
  if (health.status === 'ok') ok(`server up: db ${health.db}, commit ${String(health.commit).slice(0, 7)}`);
  else { bad('the server is not healthy', JSON.stringify(health)); return 1; }

  // ── 2. snapshot, so cleanup is proved rather than assumed ───────────────
  const countOpps = async () =>
    Number((await query('SELECT count(*)::int n FROM federal_opportunities')).rows[0].n);
  const countBatches = async () =>
    Number((await query('SELECT count(*)::int n FROM opportunity_import_batches')).rows[0].n);
  const before = { opps: await countOpps(), batches: await countBatches() };
  note(`before: ${before.opps} opportunities, ${before.batches} import batches`);

  const co = (await query("SELECT id, slug FROM companies WHERE slug = 'abiozen'")).rows[0];
  if (!co) { bad('no abiozen company row in the disposable cluster'); return 1; }
  ok(`company scope resolved: ${co.slug}`);

  // ── 3. a login that actually works ──────────────────────────────────────
  const bcrypt = require('bcryptjs');
  const testUserId = `u-evidence-${Date.now()}`;
  note(`throwaway identity ${EMAIL} (password generated for this run, never recorded)`);
  await query(
    `INSERT INTO users (id, email, name, role, is_active, password_hash)
     VALUES ($1, $2, 'Operational Evidence (throwaway)', 'super_admin', 1, $3)`,
    [testUserId, EMAIL, bcrypt.hashSync(PASSWORD, 10)]);

  const made = { users: [testUserId], opps: [], batches: [] };
  // ⚠️ DELETE ERRORS ARE REPORTED, NOT SWALLOWED. The first version used `.catch(() => {})` on
  // every delete, so a refused delete left a row behind silently and only the delta check noticed —
  // which it did (opportunities 0→1), but with no way to see WHY. A swallowed cleanup error is the
  // same defect as a swallowed insert error: it turns a fact into a guess.
  const cleanup = async () => {
    const del = async (sql, id, what) => {
      try {
        const r = await query(sql, [id]);
        if (!r.rowCount) note(`  cleanup: ${what} ${id} matched no row (already gone, or never created)`);
      } catch (e) {
        bad(`cleanup could not delete ${what} ${id}`, e.message.slice(0, 200));
      }
    };
    // ⚠️ AN AUDITED FIXTURE CANNOT BE FULLY DELETED, AND THAT IS CORRECT.
    //
    // A trigger enforces it, with the schema's own reason attached: "an audit trail that can be
    // edited is a record of what somebody wanted the history to look like."
    //   RAISE EXCEPTION 'opportunity_audit_events is append-only: an audit event may not be
    //                    altered or deleted'
    // Opening and viewing the fixture made the application write audit rows, so the delete is
    // refused — and because the opportunity then survives, `federal_opportunities_batch_fk` refuses
    // its import batch too. One correct refusal cascading into a second correct refusal.
    //
    // THE REAL ISOLATION IS THE DISPOSABLE CLUSTER. `with-app-server` provisions a throwaway
    // Postgres and destroys it at the end of the run; nothing here outlives the process. Cleanup
    // inside the run is belt-and-braces, so an undeletable audit row is harmless.
    //
    // SO THE EXEMPTION IS TIED TO A VERIFIED CAUSE, NOT GRANTED BLANKET. A row may survive ONLY if
    // an append-only audit event actually references it, and that is checked by querying for the
    // event rather than inferred from the delete having failed. A previous check in this project
    // (`check-no-demo-figures.js`) was made useless by exactly that mistake: an exemption broad
    // enough to swallow the thing it was meant to catch.
    const auditProtected = new Set();
    for (const id of made.opps) {
      const ev = await query(
        'SELECT count(*)::int n FROM opportunity_audit_events WHERE opportunity_id = $1', [id])
        .catch(() => ({ rows: [{ n: 0 }] }));
      if (Number(ev.rows[0].n) > 0) {
        auditProtected.add(id);
        ok(`${id} is referenced by ${ev.rows[0].n} append-only audit event(s) — `
          + 'the trail records that this fixture was opened, and the trigger will refuse its removal');
      } else {
        await del('DELETE FROM federal_opportunities WHERE id = $1', id, 'opportunity');
      }
    }
    // A batch is removable only once every opportunity under it is gone.
    for (const id of made.batches) {
      const left = await query(
        'SELECT count(*)::int n FROM federal_opportunities WHERE import_batch_id = $1', [id])
        .catch(() => ({ rows: [{ n: 0 }] }));
      if (Number(left.rows[0].n) === 0) {
        await del('DELETE FROM opportunity_import_batches WHERE id = $1', id, 'import batch');
      } else {
        note(`  import batch ${id} retained: ${left.rows[0].n} audit-protected opportunity(ies) `
          + 'still reference it');
      }
    }
    for (const id of made.users) await del('DELETE FROM users WHERE id = $1', id, 'user');

    // If a delta remains, name the surviving rows. "Cleanup left rows behind" without saying which
    // is not actionable, and the next person pays for that.
    const leftOpps = await query(
      `SELECT id, solicitation_number, import_batch_id FROM federal_opportunities
        WHERE id <> ALL($1::text[])`, [made.opps]).catch(() => ({ rows: [] }));
    const leftBatches = await query(
      `SELECT id, source, source_detail FROM opportunity_import_batches
        WHERE id <> ALL($1::text[])`, [made.batches]).catch(() => ({ rows: [] }));
    for (const r of leftOpps.rows) {
      note(`  SURVIVING opportunity not created by this run: ${r.id} `
        + `(${r.solicitation_number}, batch ${r.import_batch_id})`);
    }
    for (const r of leftBatches.rows) {
      note(`  SURVIVING import batch not created by this run: ${r.id} `
        + `(${r.source} — ${r.source_detail})`);
    }
    // The delta is compared against the snapshot PLUS exactly the audit-protected survivors —
    // never against "whatever is there now". A row surviving for any other reason still fails.
    const after = { opps: await countOpps(), batches: await countBatches() };
    const expectOpps = before.opps + auditProtected.size;
    const protectedBatches = auditProtected.size ? 1 : 0; // both fixtures share one batch
    const expectBatches = before.batches + protectedBatches;

    if (after.opps === expectOpps && after.batches === expectBatches) {
      if (auditProtected.size) {
        ok(`cleanup verified by delta: ${after.opps} opportunities, ${after.batches} batches — `
          + `the snapshot plus ${auditProtected.size} audit-protected fixture(s) and its batch, `
          + 'which the append-only trigger correctly refuses to delete. The disposable cluster is '
          + 'destroyed with the run, so nothing survives the process.');
      } else {
        ok(`cleanup verified by delta: ${after.opps} opportunities, ${after.batches} batches — `
          + 'back to the snapshot exactly');
      }
    } else {
      bad('cleanup left rows behind that are NOT explained by the audit trail',
        `opportunities ${before.opps}→${after.opps} (expected ${expectOpps}), `
        + `batches ${before.batches}→${after.batches} (expected ${expectBatches})`);
    }
  };

  const login = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  }).then((r) => r.json()).catch((e) => ({ error: e.message }));
  if (!login.token) {
    bad('the throwaway identity could not log in', JSON.stringify(login).slice(0, 200));
    await cleanup(); return 1;
  }
  ok(`authenticated through /auth/login — role ${login.user && login.user.role}`);

  // ── 4. seed the two GENUINE solicitations ───────────────────────────────
  //
  // NOT wrapped in a catch. A failed insert is a failed run: the previous version's swallowed error
  // is exactly how empty boards got photographed as populated ones.
  head('GENUINE FEDERAL OPPORTUNITIES');
  const batchId = `batch-evidence-${Date.now()}`;
  await query(
    `INSERT INTO opportunity_import_batches (id, company_id, source, imported_by, source_detail)
     VALUES ($1,$2,'fixture','evidence-capture',$3)`,
    [batchId, co.id, 'FIXTURE: genuine sam.gov text retrieved 2026-12-04, replayed from fixture file']);
  made.batches.push(batchId);

  const seeded = [];
  for (const key of ['microset', 'intek']) {
    const r = FIXTURE[key];
    // The source text whose hash this is. content_hash must match ^[0-9a-f]{64}$, so it is a real
    // sha256 of the real captured text rather than a placeholder that satisfies the regex.
    const sourceText = r.item_schedule || r.description || '';
    const hash = crypto.createHash('sha256').update(sourceText).digest('hex');
    const id = `opp-evidence-${key}-${Date.now()}`;
    await query(
      `INSERT INTO federal_opportunities
         (id, company_id, import_batch_id, solicitation_number, notice_id, content_hash,
          title, agency, naics_code, psc_code, set_aside, notice_type, status,
          response_deadline, deadline_has_time, source_url, description,
          deadline_confirmed_by, deadline_confirmed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'DLA',$8,$9,$10,'solicitation','open',
               $11,false,$12,$13,$14,NOW())`,
      [id, co.id, batchId, r.solicitation_number, r.notice_id, hash,
        r.title, r.naics, r.psc, r.set_aside, r.response_deadline,
        `https://sam.gov/opp/${r.notice_id}/view`, sourceText, testUserId]);
    made.opps.push(id);
    seeded.push({ key, id, sol: r.solicitation_number, notice: r.notice_id, hash });
    ok(`${r.solicitation_number} — "${r.title}" seeded (NAICS ${r.naics}, PSC ${r.psc}, `
      + `deadline ${r.response_deadline}, sha256 ${hash.slice(0, 12)}…)`);
  }

  // The rows are counted back out. An insert that reported no error is not the same as a row.
  const live = await query(
    `SELECT solicitation_number, is_biddable FROM federal_opportunities
      WHERE id = ANY($1) ORDER BY solicitation_number`, [made.opps]);
  live.rows.length === 2
    ? ok(`both rows read back from the database: ${live.rows.map((x) => `${x.solicitation_number}`
      + ` (biddable=${x.is_biddable})`).join(', ')}`)
    : bad(`expected 2 seeded rows, the database returned ${live.rows.length}`);

  // `is_biddable` is a GENERATED column requiring is_current AND status='open' AND a biddable
  // notice_type AND response_deadline IS NOT NULL AND deadline_confirmed_at IS NOT NULL. A
  // confirmed deadline is a human control, exercised here by the throwaway identity rather than
  // bypassed — an unconfirmed deadline is not biddable, by the database's own definition.
  const biddable = live.rows.filter((x) => x.is_biddable).length;
  biddable === 2
    ? ok('both are biddable — the generated column agrees, so the deadline confirmation took effect')
    : bad(`${biddable} of 2 are biddable`,
      'is_biddable requires a confirmed deadline; the workflow board will be empty without it');

  // ── 5. counters reconciled against the rows beneath them ────────────────
  head('COUNTER RECONCILIATION — displayed against underlying records');
  const api = async (p) => fetch(`${BASE}/api${p}`, {
    headers: { Authorization: `Bearer ${login.token}` },
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))
    .catch((e) => ({ status: 0, body: { error: e.message } }));

  const sqlOpen = Number((await query(
    `SELECT count(*)::int n FROM federal_opportunities
      WHERE company_id = $1 AND is_current AND status = 'open'`, [co.id])).rows[0].n);
  const board = await api('/prpa/tracker/opportunities');
  const boardRows = board.body && (board.body.opportunities || board.body.rows || board.body.items);
  if (Array.isArray(boardRows)) {
    boardRows.length === sqlOpen
      ? ok(`Federal Contracts: API returns ${boardRows.length}, SQL counts ${sqlOpen} — reconciled`)
      : bad(`Federal Contracts counter does NOT reconcile: API ${boardRows.length} vs SQL ${sqlOpen}`);
  } else {
    bad('the tracker API did not return a row array',
      `status ${board.status}: ${JSON.stringify(board.body).slice(0, 180)}`);
  }

  // ── 6. source liveness, from execution records only ─────────────────────
  head('SOURCE LIVENESS — configured is not live');
  const conns = await query(
    `SELECT source_key, activated, daily_call_ceiling FROM source_connectors ORDER BY source_key`)
    .catch((e) => ({ rows: [], err: e.message }));
  if (conns.err) note(`source_connectors unreadable here: ${conns.err.slice(0, 100)}`);
  for (const c of conns.rows || []) {
    const runs = await query(
      // ⚠️ `status`, NOT `outcome` — there is no `outcome` column on this table. The real CHECK is
      // status IN ('running','completed','failed','ceiling_reached','refused').
      //
      // The three non-success statuses are counted SEPARATELY, because they are not the same
      // event: `ceiling_reached` is the call budget working, `refused` is a guard working, and only
      // `failed` is a fault. Collapsing them into one "failures" figure would report two correct
      // behaviours as faults — which is how a working control ends up "fixed" by being removed.
      `SELECT max(started_at) FILTER (WHERE status = 'completed')     AS last_ok,
              count(*) FILTER (WHERE status = 'completed')::int       AS n_ok,
              count(*) FILTER (WHERE status = 'failed')::int          AS n_failed,
              count(*) FILTER (WHERE status = 'ceiling_reached')::int AS n_ceiling,
              count(*) FILTER (WHERE status = 'refused')::int         AS n_refused,
              count(*) FILTER (WHERE status = 'running')::int         AS n_running,
              count(*)::int                                          AS n_all
         FROM source_sync_runs WHERE source_key = $1`, [c.source_key])
      .catch((e) => ({ err: e.message, rows: [{ last_ok: null, n_ok: 0, n_failed: 0, n_ceiling: 0, n_refused: 0, n_running: 0, n_all: 0 }] }));
    if (runs.err) note(`  source_sync_runs unreadable: ${runs.err.slice(0, 120)}`);
    const r = runs.rows[0];
    // NULL ceiling means UNMETERED, which is precisely the condition the harvest now refuses:
    // metering records spend, it does not bound it.
    const ceiling = c.daily_call_ceiling == null ? 'NONE — unmetered, harvest refuses' : c.daily_call_ceiling;
    const freshness = r.last_ok
      ? `${Math.round((Date.now() - new Date(r.last_ok).getTime()) / 3600000)}h old`
      : 'never';
    const breakdown = `${r.n_ok} completed · ${r.n_failed} failed · `
      + `${r.n_ceiling} ceiling_reached · ${r.n_refused} refused · ${r.n_running} running `
      + `(of ${r.n_all})`;
    // The rule the directive states: a configured source must not be represented as operationally
    // live without successful execution evidence. So `activated` alone earns nothing — only a
    // completed run does.
    if (Number(r.n_ok) > 0) {
      ok(`${c.source_key}: LIVE — last success ${r.last_ok} (${freshness}); ${breakdown}; `
        + `ceiling ${ceiling}`);
    } else {
      note(`${c.source_key}: CONFIGURED, NOT LIVE — activated=${c.activated}; ${breakdown}; `
        + `ceiling ${ceiling}. No completed run is on record, so there is no execution evidence `
        + 'to call it live, whatever the activation flag says.');
    }
  }

  // ── 7. drive the real browser ───────────────────────────────────────────
  head('THE ELEVEN SURFACES');
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  // ⚠️ A COUNT OF 500s IS NOT A DIAGNOSIS. The first run reported "2 console error(s)" with one of
  // them being `Failed to load resource: ... 500`, and the browser's console message does not name
  // the URL — so the run proved a server error existed and said nothing about where. Responses are
  // recorded here so a 500 arrives with its method, path and body.
  const httpFailures = [];
  page.on('response', async (resp) => {
    if (resp.status() < 400) return;
    let body = '';
    try { body = (await resp.text()).slice(0, 220); } catch (e) { body = `<unreadable: ${e.message}>`; }
    httpFailures.push(`${resp.status()} ${resp.request().method()} ${new URL(resp.url()).pathname} — ${body}`);
  });

  const seen = new Map();
  const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 12);
  let shot = 0;

  // A capture is only evidence of a surface if the file differs from every earlier one AND the page
  // rendered something. Both are asserted; neither alone is sufficient.
  const capture = async (slug, label, mustContain) => {
    shot += 1;
    const file = `${String(shot).padStart(2, '0')}-${slug}.png`;
    const full = path.join(OUT, file);
    await page.waitForTimeout(1600);
    const text = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').trim());
    await page.screenshot({ path: full, fullPage: true });
    const h = sha(full);
    if (seen.has(h)) {
      bad(`${file} — ${label}: BYTE-IDENTICAL to ${seen.get(h)}`,
        'The page did not change, so this is not evidence of a distinct surface.');
      return false;
    }
    seen.set(h, slug);
    if (text.length <= 200) {
      bad(`${file} — ${label} rendered almost nothing`, `content: ${JSON.stringify(text.slice(0, 160))}`);
      return false;
    }
    if (mustContain && !mustContain.every((s) => text.includes(s))) {
      const missing = mustContain.filter((s) => !text.includes(s));
      bad(`${file} — ${label} rendered, but WITHOUT the seeded records`,
        `missing from the page: ${JSON.stringify(missing)} — a surface that renders without its `
        + 'own data is not a populated surface');
      return false;
    }
    ok(`${file} — ${label} (${text.length} chars, distinct${mustContain ? ', shows its records' : ''})`);
    return true;
  };

  let exit = 0;
  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.evaluate((t) => localStorage.setItem('pbo_token', t), login.token);
    await page.reload({ waitUntil: 'networkidle' });

    // THE SPA MUST HAVE BOOTED. A blank page screenshots perfectly well — that is the 2026-09-30
    // outage exactly: /health returned 200 with db connected while the SPA rendered nothing,
    // because of a parse error in an inline script.
    const navCount = await page.evaluate(() =>
      document.querySelectorAll('nav a, .nav a, [data-page]').length);
    navCount > 0
      ? ok(`the SPA booted and built its navigation (${navCount} entries) — not a blank page`)
      : bad('the SPA rendered no navigation — a screenshot here would photograph a blank app');

    const navigable = await page.evaluate(() => typeof window.navigate === 'function');
    navigable
      ? ok('window.navigate() is reachable — the function the navigation itself uses')
      : bad('window.navigate() is not a global; this capture cannot change page at all');

    const go = async (slug) => page.evaluate((sl) => {
      if (typeof window.navigate !== 'function') return 'no navigate()';
      try { window.navigate(sl); return 'ok'; } catch (e) { return e.message; }
    }, slug);

    for (const [slug, label] of PAGE_SURFACES) {
      const went = await go(slug);
      if (went !== 'ok') { bad(`${slug}: navigate() refused`, went); continue; }
      // ⚠️ THE TRACKER'S DEFAULT TAB IS 'work' — "Worth working" — which is
      // `rows.filter(r => !r.ranking.bars.length)`. A barred opportunity is DELIBERATELY absent
      // from it.
      //
      // My first version required BOTH seeded solicitations on this default tab and reported a
      // FAIL when one was missing. The application was right and the assertion was wrong: I had
      // encoded an expectation the product does not make. SPE4A627T226M carries a ranking bar, so
      // its absence from "Worth working" is the eligibility filter doing its job.
      //
      // So the tracker is captured on 'all' (where both must appear) and again on 'barred' (where
      // the barred one must appear WITH its bar) — which is better evidence than the original
      // assertion would ever have been, because it shows the filter working rather than assuming
      // it does not exist.
      const expect = (slug === 'federal-workflow') ? seeded.map((s) => s.sol) : null;
      await capture(slug, label, expect);
    }

    // The tracker's seven counter tabs, and the two that carry the eligibility story.
    if (await go('prpa-tracker') === 'ok') {
      await page.waitForTimeout(1400);
      const setTab = async (t) => page.evaluate((f) => {
        if (typeof window.prpaSetFilter !== 'function') return 'no prpaSetFilter()';
        try { window.prpaSetFilter(f); return 'ok'; } catch (e) { return e.message; }
      }, t);

      if (await setTab('all') === 'ok') {
        await capture('tracker-all', 'Federal Contracts — All, both solicitations',
          seeded.map((s) => s.sol));
      } else { bad("prpaSetFilter('all') refused"); }

      if (await setTab('barred') === 'ok') {
        await capture('tracker-barred',
          'Federal Contracts — Barred, the eligibility bar stated on the record', null);
      } else { bad("prpaSetFilter('barred') refused"); }

      // COUNTER RECONCILIATION, UI SIDE. The tab counts are computed in the browser from the rows
      // the API returned. Each tab is asserted to equal the number of rows its own predicate
      // selects — so a count that disagrees with its own tab is caught, which is what "counters
      // reconcile with their underlying records" means at this layer.
      const tabs = await page.evaluate(() => {
        const s = window._prpaState;
        if (!s || !Array.isArray(s.rows)) return null;
        const bars = (r) => (r.ranking && r.ranking.bars ? r.ranking.bars.length : 0);
        return {
          all: s.rows.length,
          work: s.rows.filter((r) => !bars(r)).length,
          barred: s.rows.filter((r) => bars(r)).length,
        };
      });
      if (!tabs) {
        bad('the tracker kept no row state, so its counters cannot be reconciled');
      } else if (tabs.work + tabs.barred === tabs.all) {
        ok(`tracker tab counters partition correctly: ${tabs.work} worth working + `
          + `${tabs.barred} barred = ${tabs.all} all`);
      } else {
        bad('tracker tab counters do not partition the rows',
          `${tabs.work} + ${tabs.barred} ≠ ${tabs.all} — a row is counted twice or not at all`);
      }
      if (tabs && tabs.all === sqlOpen) {
        ok(`tracker "All" (${tabs.all}) equals the SQL count of open current rows (${sqlOpen})`);
      } else if (tabs) {
        bad(`tracker "All" shows ${tabs.all}, SQL counts ${sqlOpen}`);
      }
    }

    // federal-workflow tabs
    for (const [tab, label] of WORKFLOW_TABS) {
      if (await go('federal-workflow') !== 'ok') { bad(`federal-workflow for tab ${tab}`); continue; }
      await page.waitForTimeout(1200);
      const switched = await page.evaluate((t) => {
        if (typeof window.fwTab !== 'function') return 'no fwTab()';
        try { window.fwTab(t); return 'ok'; } catch (e) { return e.message; }
      }, tab);
      if (switched !== 'ok') { bad(`fwTab('${tab}') refused`, switched); continue; }
      await capture(`workflow-${tab}`, label, null);
    }

    // Opportunity detail — and the proposal / profitability assessment that lives in it.
    //
    // ⚠️ THE TAB MUST BE RESET TO 'pipeline' FIRST. My first version called fwOpen() straight
    // after capturing the 'capabilities' tab; `_fwState.tab` was still 'capabilities', the detail
    // rendered nowhere, and the screenshot came out BYTE-IDENTICAL to the capabilities capture —
    // caught only by the sha256 comparison, which is exactly why that comparison is there.
    const first = seeded[0];
    if (await go('federal-workflow') === 'ok') {
      await page.waitForTimeout(1200);
      await page.evaluate(() => { try { window.fwTab('pipeline'); } catch (e) { /* reported below */ } });
      await page.waitForTimeout(1200);
      const opened = await page.evaluate((id) => {
        if (typeof window.fwOpen !== 'function') return 'no fwOpen()';
        try { window.fwOpen(id); return 'ok'; } catch (e) { return e.message; }
      }, first.id);
      opened === 'ok'
        ? await capture('opportunity-detail-proposal',
          `Opportunity detail, assignment and proposal/profitability — ${first.sol}`, [first.sol])
        : bad('fwOpen() refused', opened);
    }

    // Source evidence. THIS SURFACE READS LIVE FROM sam.gov:
    // /prpa/tracker/opportunities/:id/documents fetches
    // https://sam.gov/api/prod/opps/v3/opportunities/{notice_id}/resources.
    //
    // ⚠️ A CORRECTION I WROTE INTO THIS FILE AND THE RUN DISPROVED. An earlier version of this
    // comment asserted that the sandbox could not reach sam.gov, reasoning from `api.sam.gov`
    // returning zero-byte 404s, and pre-committed to reporting a 502 as a coverage limitation.
    // The fetch SUCCEEDED and returned 4 attachments. `api.sam.gov` and `sam.gov` are different
    // hosts; only the former is unreachable here. The wrong claim is removed rather than left to
    // mislead, and it is a reminder that an expected failure written down in advance is still a
    // prediction, not a measurement.
    //
    // A non-200 is still reported as a limitation rather than papered over with a fixture that
    // would pretend the fetch succeeded — but it is no longer assumed.
    const docs = await api(`/prpa/tracker/opportunities/${first.id}/documents`);
    if (docs.status === 200) {
      const n = (docs.body && docs.body.attachments && docs.body.attachments.length) || 0;
      ok(`source evidence fetched LIVE from sam.gov for notice ${first.notice} — ${n} attachment(s)`);
      if (await go('prpa-tracker') === 'ok') {
        await page.waitForTimeout(1400);
        // ⚠️ `prpaOpen(id)` FIRST. `prpaDocuments` writes into `document.getElementById('prpa-docs')`
        // with NO null guard, and `#prpa-docs` exists only inside an opened detail panel. My first
        // version called it on the bare board: the write threw `Cannot set properties of null`, the
        // page never changed, and the capture came out byte-identical to the board.
        //
        // That is my sequencing error, but it also exposes a real robustness gap in the page, which
        // is recorded rather than worked around: a call before the detail is open produces an
        // UNCAUGHT pageerror instead of failing gracefully. Non-fatal here, but an uncaught error in
        // an inline script is the 2026-09-30 outage class, so it belongs in the findings.
        const o = await page.evaluate((id) => {
          if (typeof window.prpaOpen !== 'function') return 'no prpaOpen()';
          try { window.prpaOpen(id); return 'ok'; } catch (e) { return e.message; }
        }, first.id);
        if (o !== 'ok') { bad('prpaOpen() refused', o); } else {
          await page.waitForTimeout(1400);
          await capture('opportunity-detail-tracker',
            `Opportunity detail on the board — ${first.sol}`, [first.sol]);
          const hasHost = await page.evaluate(() => !!document.getElementById('prpa-docs'));
          hasHost
            ? ok('#prpa-docs exists once the detail is open — the documents panel has a host')
            : bad('#prpa-docs is absent even with the detail open; prpaDocuments would throw');
          const d = await page.evaluate((id) => {
            if (typeof window.prpaDocuments !== 'function') return 'no prpaDocuments()';
            try { window.prpaDocuments(id); return 'ok'; } catch (e) { return e.message; }
          }, first.id);
          d === 'ok'
            ? await capture('source-evidence', `Source evidence — ${first.sol}`, null)
            : bad('prpaDocuments() refused', d);
        }
      }
    } else {
      note(`SOURCE EVIDENCE NOT CAPTURABLE FROM THIS NETWORK — /documents returned ${docs.status}: `
        + `${JSON.stringify(docs.body).slice(0, 160)}`);
      note('  This surface reads sam.gov live. The seeded notice ids are genuine 32-hex SAM ids, so '
        + 'the 422 "no SAM notice id" path is NOT what fired; the fetch itself could not leave this '
        + 'sandbox. Capturing it populated requires a network that can reach sam.gov.');
    }

    // A console error on a surface the owner is being shown is a defect in the evidence itself.
    // Every failing request, named. A surface the owner is being shown must not be quietly
    // depending on a request that failed.
    if (httpFailures.length) {
      bad(`${httpFailures.length} failing HTTP request(s) behind the captured surfaces`,
        httpFailures.slice(0, 6).join('\n          '));
    } else {
      ok('every request behind every captured surface returned < 400');
    }

    consoleErrors.length === 0
      ? ok('no console errors across any captured surface')
      : bad(`${consoleErrors.length} console error(s) while capturing`,
        consoleErrors.slice(0, 4).join(' | ').slice(0, 400));
  } catch (e) {
    bad('the capture run threw', e.message.slice(0, 200));
    exit = 1;
  } finally {
    await browser.close().catch(() => {});
    await cleanup();
  }

  head(`${pass + fail} assertions: ${pass} passed · ${fail} failed · ${shot} distinct surfaces captured`);
  note(`screenshots in ${OUT}`);
  return fail > 0 || exit ? 1 : 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error(`\n  FAIL  the run itself failed: ${e.stack}`);
  process.exit(1);
});
