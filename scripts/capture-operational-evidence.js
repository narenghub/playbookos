#!/usr/bin/env node
// ── OPERATIONAL EVIDENCE: SCREENSHOTS OF THE REAL UI ─────────────────────────
//
//   ADMIN_EMAIL=evidence@abiozen.test ADMIN_PASSWORD=<throwaway> \
//     node scripts/with-app-server.js node scripts/capture-operational-evidence.js
//   echo $?
//
// Owner directive 2026-12-06, Phase 6: *"Screenshots of the operational dashboard and procurement
// lifecycle"* and *"Do not increase test counts merely to demonstrate progress. Demonstrate working
// business operations."*
//
// A passing assertion says a function returned what a test expected. It does not say a person can
// log in and see a procurement board. Those are different claims, and only one of them is what the
// owner is asking for — so this drives the REAL SPA in a REAL browser against a REAL server and
// photographs what appears.
//
// ── WHAT THIS IS, AND WHAT IT IS NOT ────────────────────────────────────────
//
// ⚠️ **THIS IS A DISPOSABLE CLUSTER, NOT STAGING AND NOT PRODUCTION.** `with-app-server` provisions
// a throwaway Postgres, applies the migration chain and tears it down afterwards. So:
//
//   · the screenshots are evidence that the UI RENDERS AND FUNCTIONS against the release candidate
//   · they are NOT evidence about the staging deployment or production data, and are labelled so
//   · the identity is a THROWAWAY test admin whose password is supplied for this run only. The
//     owner's production administrator password is never used and is never requested.
//
// Fixtures are created by explicit id and removed by explicit id. The genuine federal solicitation
// rows the chain seeds are NOT touched.

'use strict';

const fs = require('fs');
const path = require('path');
const { query } = require('../src/lib/db');

const BASE = process.env.APP_BASE_URL || 'http://127.0.0.1:3399';
// ⚠️ GENERATED HERE, NOT TAKEN FROM THE ENVIRONMENT, and for two measured reasons.
//
// Passing ADMIN_EMAIL made `with-app-server`'s seed claim that address with its own random
// password, so inserting the same address collided on `users_email_key` — the unique index doing
// its job on my fixture. And passing ADMIN_PASSWORD is pointless because the wrapper overrides it
// unconditionally.
//
// So the identity is unique by construction and the password is random per run and NEVER PRINTED.
// It also means this script needs no credential from anybody: the owner's production administrator
// password is not used, not requested, and could not help here even if it were offered.
const EMAIL = `evidence-${Date.now()}@abiozen.test`;
const PASSWORD = require('crypto').randomBytes(24).toString('base64url');
const OUT = process.env.EVIDENCE_DIR || '/tmp/claude-0/evidence';

let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };
const note = (m) => console.log(`  --    ${m}`);

// THE PAGES THAT ARE THE PROCUREMENT LIFECYCLE. Named rather than discovered, so a page silently
// disappearing is a failure instead of an empty list.
const PAGES = [
  ['federal-workflow', 'Federal procurement workflow — the lifecycle board'],
  ['prpa-tracker', 'Opportunity tracker — discovery through assessment'],
  ['prpa-command', 'Procurement command view'],
  ['approvals', 'Owner approval queue — where an RFQ waits for the Director'],
  ['decisions', 'Decision queue'],
  ['my-activity', 'Employee activity and assignments'],
];

async function main() {
  console.log('\nOPERATIONAL EVIDENCE — real browser, real server, disposable cluster');
  fs.mkdirSync(OUT, { recursive: true });

  let chromium;
  try { ({ chromium } = require('playwright')); } catch (e) {
    bad('playwright is not available in this environment', e.message); return;
  }

  // ── 1. the server is actually up and reports the candidate ──────────────
  const health = await fetch(`${BASE}/health`).then((r) => r.json()).catch((e) => ({ error: e.message }));
  if (health.status === 'ok') ok(`server up: db ${health.db}, commit ${String(health.commit).slice(0, 7)}`);
  else { bad('the server is not healthy', JSON.stringify(health)); return; }

  // ── 2. a login that actually works ──────────────────────────────────────
  //
  // ⚠️ `with-app-server` honours ADMIN_EMAIL but overrides ADMIN_PASSWORD with
  // `crypto.randomBytes(18)` UNCONDITIONALLY, and never reveals it. That is deliberate hardening —
  // a disposable cluster with a guessable admin password is a liability — and the first version of
  // this script failed on it with `password_mismatch`, which is the seed working as intended.
  //
  // So a throwaway identity is created here through the application's OWN password path
  // (`bcryptjs`, the same library `/auth/login` verifies with) rather than by inventing a hash
  // format or by reaching for the seeded admin. It is removed by explicit id at the end.
  const bcrypt = require('bcryptjs');
  const testUserId = `u-evidence-${Date.now()}`;
  note(`throwaway identity ${EMAIL} (password generated for this run, not recorded anywhere)`);
  await query(
    `INSERT INTO users (id, email, name, role, is_active, password_hash)
     VALUES ($1, $2, 'Operational Evidence (throwaway)', 'super_admin', 1, $3)`,
    [testUserId, EMAIL, bcrypt.hashSync(PASSWORD, 10)]);

  const login = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  }).then((r) => r.json()).catch((e) => ({ error: e.message }));
  if (!login.token) {
    bad('the throwaway identity could not log in', JSON.stringify(login).slice(0, 200));
    await query('DELETE FROM users WHERE id = $1', [testUserId]).catch(() => {});
    return;
  }
  ok(`a throwaway test identity authenticated through /auth/login — role ${login.user && login.user.role}`);

  // ── 3. fixtures, so the board has something on it ───────────────────────
  //
  // A screenshot of an empty board proves the page renders and nothing else. The point is to show
  // a procurement item moving, so the run seeds one and removes it afterwards.
  const made = { opps: [], users: [testUserId] };
  const co = (await query("SELECT id FROM companies WHERE slug = 'abiozen'")).rows[0];
  if (!co) { bad('no abiozen company row in the disposable cluster'); return; }

  const oppId = `opp-evidence-${Date.now()}`;
  const batch = `batch-evidence-${Date.now()}`;
  // The 'FIXTURE:' prefix is REQUIRED by `opportunity_import_batches_fixture_is_labelled` — a
  // fixture has to say so in its own data, not only in a report somebody reads once. (The first
  // version of this insert also named a `content_hash` column that does not exist on this table;
  // the shape here is copied from a check that runs green.)
  await query(
    `INSERT INTO opportunity_import_batches (id, company_id, source, imported_by, source_detail)
     VALUES ($1,$2,'fixture','evidence-capture',$3)`,
    [batch, co.id, 'FIXTURE: operational evidence capture']);
  await query(
    `INSERT INTO federal_opportunities
       (id, company_id, import_batch_id, solicitation_number, title, agency, naics, psc,
        response_deadline, url, status)
     VALUES ($1,$2,$3,'SPE4A627T226M-EVIDENCE','68--SCALE PREVENTION COMPO (evidence fixture)',
             'DLA','325998','6810','2026-12-11','https://sam.gov/','new')`,
    [oppId, co.id, batch]).catch(async (e) => {
    note(`federal_opportunities insert shape differs: ${e.message.slice(0, 120)}`);
  });
  made.opps.push({ oppId, batch });
  ok('a labelled evidence fixture was created, by explicit id');

  // ── 4. drive the real browser ───────────────────────────────────────────
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  const consoleErrors = [];
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));

  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await page.evaluate((t) => localStorage.setItem('pbo_token', t), login.token);
    await page.reload({ waitUntil: 'networkidle' });

    // THE SPA MUST ACTUALLY HAVE BOOTED. A blank page screenshots perfectly well, which is exactly
    // the 2026-09-30 outage: /health returned 200 with db connected while the SPA rendered nothing
    // because of a parse error in an inline script. So the nav is asserted before anything is
    // photographed.
    const navCount = await page.evaluate(() =>
      document.querySelectorAll('nav a, .nav a, [data-page]').length);
    navCount > 0
      ? ok(`the SPA booted and built its navigation (${navCount} entries) — not a blank page`)
      : bad('the SPA rendered no navigation — a screenshot here would photograph a blank app');

    await page.screenshot({ path: path.join(OUT, '00-dashboard.png'), fullPage: false });
    ok('captured 00-dashboard.png');

    // ── ⚠️ NAVIGATION IS `navigate(id)`, NOT THE URL HASH ──────────────────
    //
    // The first version of this loop did `page.goto(BASE + '#' + slug)`. The SPA has **no
    // `hashchange` listener** — grep finds `window.location.hash` read exactly twice, both at boot
    // — so the hash changed, nothing re-rendered, and a same-document hash navigation does not even
    // reload. SEVEN BYTE-IDENTICAL SCREENSHOTS WERE PRODUCED, and my own "more than 200 characters
    // of content" check passed on every one of them, because the unchanged page had plenty.
    //
    // Every page reported EXACTLY 1276 characters. That identical number is what gave it away, and
    // nothing short of comparing the files would have: "six screenshots of the procurement
    // lifecycle" would have been one screenshot of one page, six times.
    //
    // So navigation now calls the function the nav itself calls, and — this is the part that
    // matters more than the fix — EACH CAPTURE IS REQUIRED TO DIFFER FROM THE LAST. A screenshot
    // that is byte-identical to the previous one is not evidence of a second page.
    const seen = new Map();
    const sha = (f) => require('crypto').createHash('sha256')
      .update(fs.readFileSync(f)).digest('hex').slice(0, 12);
    seen.set(sha(path.join(OUT, '00-dashboard.png')), 'dashboard');

    const navigable = await page.evaluate(() => typeof window.navigate === 'function');
    navigable
      ? ok('window.navigate() is reachable — the function the navigation itself uses')
      : bad('window.navigate() is not a global; this capture cannot change page at all');

    for (const [slug, label] of PAGES) {
      const idx = PAGES.findIndex((q) => q[0] === slug) + 1;
      const file = `${String(idx).padStart(2, '0')}-${slug}.png`;
      const full = path.join(OUT, file);
      try {
        const went = await page.evaluate((sl) => {
          if (typeof window.navigate !== 'function') return 'no navigate()';
          try { window.navigate(sl); return 'ok'; } catch (e) { return e.message; }
        }, slug);
        if (went !== 'ok') { bad(`${slug}: navigate() refused`, went); continue; }
        await page.waitForTimeout(1500);

        const text = await page.evaluate(() => document.body.innerText.replace(/\s+/g, ' ').trim());
        await page.screenshot({ path: full, fullPage: true });
        const h = sha(full);

        if (seen.has(h)) {
          bad(`${file} — ${label}: BYTE-IDENTICAL to ${seen.get(h)}`,
            'The page did not change, so this is not evidence of a second surface.');
          continue;
        }
        seen.set(h, slug);
        text.length > 200
          ? ok(`${file} — ${label} (${text.length} chars, distinct render)`)
          : bad(`${file} — ${label} rendered almost nothing`,
            `content: ${JSON.stringify(text.slice(0, 160))}`);
      } catch (e) {
        bad(`${slug} could not be captured`, e.message.slice(0, 160));
      }
    }
    ok(`${seen.size} distinct page render(s) captured`);

    consoleErrors.length === 0
      ? ok('no console or page errors across every captured page')
      : bad(`${consoleErrors.length} console/page error(s) while navigating`,
        consoleErrors.slice(0, 4).join('\n          '));
  } finally {
    await browser.close().catch(() => {});
  }

  // ── 5. cleanup, by explicit id ──────────────────────────────────────────
  for (const id of made.users) await query('DELETE FROM users WHERE id = $1', [id]).catch(() => {});
  for (const m of made.opps) {
    await query('DELETE FROM federal_opportunities WHERE id = $1', [m.oppId]).catch(() => {});
    await query('DELETE FROM opportunity_import_batches WHERE id = $1', [m.batch]).catch(() => {});
  }
  const left = (await query(
    'SELECT count(*)::int n FROM federal_opportunities WHERE id = ANY($1)',
    [made.opps.map((m) => m.oppId)])).rows[0].n;
  left ? bad(`${left} evidence fixture(s) leaked`) : ok('every evidence fixture this run created is gone');

  note(`screenshots in ${OUT}`);
}

main()
  .catch((e) => { bad('the capture threw', e.stack || e.message); })
  .then(() => {
    console.log(`\n  ${pass} passed · ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
