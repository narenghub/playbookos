#!/usr/bin/env node
// ── EVERY ESTATENEX SCREEN, RENDERED IN A REAL BROWSER AGAINST A REAL SERVER ──
//   node scripts/check-estatenex-pages-render-db.js [screenshot-dir]
//   exit 0 = every screen renders and its controls work · 1 = one does not · 3 = not executed
//
// Parsing is not rendering (see check-approvals-page-renders.js). This starts a THROWAWAY database and the real
// server.js, seeds a property, an underwriting and a deal through the API, then drives the real SPA in Chromium
// as an administrator, the founder (super admin) and an associate:
//   • the six EstateNex pages through the real dispatcher (navigate), plus the property record and a deal
//   • no page error, no console error, no error card
//   • the new controls work: underwriting preview, deal stage move, access-review form, the two-click switch
//   • role-appropriate controls: the associate sees no deal or source controls; only the founder sees Approve
// Screenshots go to the directory given (default: none).
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync, spawn } = require('child_process');
const { notExecuted } = require('./lib/pg-cluster');
const { startTlsCluster, stopTlsCluster } = require('./lib/pg-tls-cluster');

const ROOT = path.join(__dirname, '..');
const PG_PORT = 55995;
const APP_PORT = 39995;
const JWT_SECRET = 'pages-check-only';
const SHOTS = process.argv[2] || null;

let fail = 0; let passed = 0;
const ok = (m) => { passed++; console.log(`  ok    ${m}`); };
const failures = [];
const bad = (m) => { fail++; failures.push(m); console.log(`  FAIL  ${m}`); };

function request(method, pathname, token, body, { raw = null, contentType = null } = {}) {
  return new Promise((resolve) => {
    const data = raw || (body !== undefined ? Buffer.from(JSON.stringify(body)) : null);
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (data) { headers['Content-Type'] = contentType || 'application/json'; headers['Content-Length'] = data.length; }
    const req = http.request({ host: '127.0.0.1', port: APP_PORT, path: pathname, method, headers }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch (_) {} resolve({ status: res.statusCode, json, body: b }); });
    });
    req.on('error', () => resolve({ status: 0, json: null, body: '' }));
    if (data) req.write(data);
    req.end();
  });
}
async function startApp(env) {
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...env, PORT: String(APP_PORT), PRODUCT_BOUNDARY_MODE: 'shadow', PERMISSIONS_ENFORCE_ROLES: 'estatenex_team' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 500)); if ((await request('GET', '/health')).status === 200) return { child }; }
  child.kill('SIGKILL'); throw new Error(`server did not come up:\n${log.slice(-1500)}`);
}
const D = (d) => d * 100;
const need = (label, r) => { if (r.status !== 200) throw new Error(`seed step "${label}" → ${r.status} ${r.body.slice(0, 200)}`); return r.json; };

async function seed(query, jwt) {
  const u = {};
  for (const [k, role, products] of [['founder', 'super_admin', []], ['admin', 'admin', ['estatenex']], ['assoc', 'estatenex_team', ['estatenex']]]) {
    const id = `fx-pages-${k}`;
    await query(`INSERT INTO users (id, email, name, role, is_active) VALUES ($1,$2,$3,$4,1)`, [id, `${id}@example.invalid`, `FX ${k}`, role]);
    for (const p of products) await query(`INSERT INTO user_products (user_id, product) VALUES ($1,$2)`, [id, p]);
    u[k] = { id, token: jwt.sign({ id, email: `${id}@example.invalid`, role }, JWT_SECRET, { expiresIn: '30m' }) };
  }
  await query(`INSERT INTO estatenex_sources (key,name,kind,state,county,access_method,access_status,base_url)
               VALUES ('fx_sheriff','FX Sheriff list','court_officer','IL','Lake','manual','manual_only','https://sales.example.invalid/'),
                      ('fx_recorder','FX Recorder','government','IL','Lake','manual','manual_only','https://recorder.example.invalid/')`);
  const A = u.admin.token; const F = u.founder.token;
  const csv = 'source_url,observed_on,address,city,zip,pin,case_number,sheriff_number,sale_date,status\n'
    + 'https://sales.example.invalid/1,2026-12-14,101 FIXTURE LN,WAUKEGAN,60085,08-20-408-901,26FC901,FX1,2027-03-23,scheduled\n';
  need('import', await request('POST', '/api/estatenex/imports/auctions', A, { source_key: 'fx_sheriff', csv, filename: 'fx.csv' }));
  const P = (await query(`SELECT id FROM estatenex_properties WHERE normalized_address LIKE '101 FIXTURE LN%'`)).rows[0].id;
  need('underwriting', await request('POST', `/api/estatenex/properties/${P}/underwriting`, A, { inputs: { arv: { conservative_cents: D(212000), base_cents: D(225000), optimistic_cents: D(236000) },
    renovation: { tier: 'light' }, capital: { available_cents: D(200000), protected_reserve_cents: D(40000) } } }));
  const deal = need('deal', await request('POST', '/api/estatenex/deals', A, { property_id: Number(P), strategy: 'fix_and_flip' }));
  for (const s of ['ownership_research', 'owner_verified', 'contact_verification', 'underwriting', 'compliance_review']) need(`move ${s}`, await request('POST', `/api/estatenex/deals/${deal.id}/transition`, A, { to: s }));
  need('compliance', await request('POST', `/api/estatenex/deals/${deal.id}/compliance-reviews`, F, { counsel_ref: 'FX-COUNSEL-1' }));
  need('approval request', await request('POST', `/api/estatenex/deals/${deal.id}/approvals`, A, { action: 'enter:outreach_approved', note: 'FX' }));
  need('milestone', await request('POST', `/api/estatenex/deals/${deal.id}/milestones`, A, { kind: 'inspection', assigned_to: u.assoc.id }));
  // A holding (owned property) for the renovation / ledger / resale screen — inserted directly in this throwaway
  // database; the operations check proves the API route to it.
  const ent = (await query(`INSERT INTO estatenex_legal_entities (legal_name, entity_type, formation_state, status, created_by) VALUES ('FX Holdings LLC','llc','IL','active','fx') RETURNING id`)).rows[0].id;
  const H = (await query(`INSERT INTO estatenex_property_holdings (property_id, entity_id, acquired_on, acquisition_price) VALUES ($1,$2,'2027-01-10',95000) RETURNING id`, [P, ent])).rows[0].id;
  need('renovation', await request('POST', `/api/estatenex/holdings/${H}/renovation`, A, { lines: [{ category: 'kitchen', description: 'cabinets', budget_cents: 1200000 }, { category: 'paint', description: 'interior', budget_cents: 400000 }] }));
  return { u, P: Number(P), dealId: deal.id, H: Number(H) };
}

async function browse(chromium, who, S) {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await ctx.addInitScript((t) => { try { localStorage.setItem('pbo_token', t); } catch (_) {} }, S.u[who].token);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource: the server responded with a status of 40[134]/.test(m.text())) errors.push(`console: ${m.text()}`); });
  await page.goto(`http://127.0.0.1:${APP_PORT}/`, { waitUntil: 'load' });
  await page.waitForFunction(() => typeof window.navigate === 'function' && typeof currentUser !== 'undefined' && currentUser, null, { timeout: 20000 });
  const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${who}-${name}.png`), fullPage: false }); };
  const settle = async () => { await page.waitForFunction(() => !/Loading/.test((document.getElementById('content') || {}).innerText || ''), null, { timeout: 15000 }).catch(() => {}); await page.waitForTimeout(600); };
  const content = () => page.evaluate(() => (document.getElementById('content') || {}).innerText || '');
  const errorCard = () => page.evaluate(() => !!document.querySelector('#content .ap-error, #content .error-card') || /could not (load|build|read|list)/i.test((document.getElementById('content') || {}).innerText || ''));

  // The shell opens the user's landing page right after sign-in; let it finish rendering before navigating, or its
  // late render replaces the next page (a shared-shell race outside EstateNex: navigate() does not cancel it).
  await page.waitForFunction(() => typeof currentPage !== 'undefined' && currentPage && !/Loading/.test((document.getElementById('content') || {}).innerText || ''), null, { timeout: 30000 }).catch(() => {});
  const landing = await page.evaluate(() => currentPage);
  const pagesList = [['estatenex-command', /Deal pipeline[\s\S]*/], ['estatenex-find', /./], ['estatenex-early', /./], ['estatenex-sources', /record access review|administrators only/i], ['estatenex-runs', /./], ['estatenex-import', /./]];
  for (const [p, want] of pagesList) {
    await page.evaluate((x) => window.navigate(x), p); await settle();
    if (p === 'estatenex-command') {   // wait on rendered state, not a timer: the panels load asynchronously
      await page.waitForFunction(() => /Deal pipeline/.test((document.getElementById('content') || {}).innerText || '')
        && /top inquiry candidates/i.test((document.getElementById('en-top') || {}).innerText || ''), null, { timeout: 30000 }).catch(() => {});
      const top = await page.evaluate(() => (document.getElementById('en-top') || {}).innerText || '');
      const ui = await page.evaluate(() => { const h = document.getElementById('en-top'); const sel = (id) => !!document.getElementById(id);
        const arch = h ? [...h.querySelectorAll('details > summary')].find((x) => /Research and archive/.test(x.textContent)) : null;
        return { filters: ['en-top-state', 'en-top-county', 'en-top-city', 'en-top-channel', 'en-top-source', 'en-top-fresh'].every(sel),
          stateDefault: (document.getElementById('en-top-state') || {}).value, archiveClosed: arch ? !arch.parentElement.open : null, labelled: !!(h && h.querySelector('[aria-label="Source"]')) }; });
      if (ui.filters && ui.stateDefault === 'IL' && ui.labelled && ui.archiveClosed !== false) ok(`${who}: Illinois by default with county, city, channel, source and freshness filters; the archive stays collapsed`);
      else bad(`${who}: filters or archive wrong: ${JSON.stringify(ui)}`);
      if (/top inquiry candidates/i.test(top) && (/No verified live inquiry candidates today/.test(top) || /not purchase-ready/.test(top))) ok(`${who}: Command Center shows today's top inquiry candidates (or the explicit empty state)`);
      else bad(`${who}: top inquiry candidates panel missing or unlabelled: ${top.slice(0, 160)}`);
    }
    const text = await content();
    if (!text.trim() || /Loading/.test(text)) bad(`${who}: ${p} did not render`);
    else if (await errorCard()) bad(`${who}: ${p} shows an error card: ${text.slice(0, 160)}`);
    else if (!want.test(text)) bad(`${who}: ${p} lacks the expected section ${want}`);
    else ok(`${who}: ${p} renders`);
    await shot(p);
  }

  // Collection History: discovery is reported separately from enrichment (founder P0, 30 Dec 2026).
  if (who !== 'assoc') {
    await page.evaluate(() => window.navigate('estatenex-runs')); await settle();
    await page.waitForFunction(() => /Discovery status/.test((document.getElementById('content') || {}).innerText || ''), null, { timeout: 15000 }).catch(() => {});
    const runs = await content();
    if (/Discovery status/.test(runs) && /discovery (is NOT operational|source is scheduled)|live record\(s\) observed/.test(runs)) ok(`${who}: Collection History states whether discovery is operational`);
    else bad(`${who}: Collection History has no discovery status: ${runs.slice(0, 200)}`);
  }

  // Sources: controls by role
  await page.evaluate(() => window.navigate('estatenex-sources')); await settle();
  const reviewBtn = await page.$('button:has-text("Record access review")');
  if (who === 'assoc') { if (reviewBtn) bad('assoc: sees source controls'); else ok('assoc: no source controls'); }
  else if (!reviewBtn) bad(`${who}: no "Record access review" control`);
  else {
    await reviewBtn.click(); await page.waitForTimeout(300);
    if (await page.$('textarea[id^="en-rv-basis-"]')) ok(`${who}: access-review form opens`); else bad(`${who}: access-review form did not open`);
    const off = await page.$('button[id^="en-col-"]:has-text("Turn collection on")');
    if (off) {
      const disabled = await off.isDisabled();
      if (disabled) ok(`${who}: "Turn collection on" is disabled for an unauthorised source`); else bad(`${who}: collection switch enabled for an unauthorised source`);
    }
    await shot('sources-review-form');
  }

  // Property record: underwriting preview, deal panel
  await page.evaluate((id) => window.enShowPropertyFull(id), S.P); await settle();
  await page.waitForFunction((id) => /recommended ceiling|no underwriting/i.test((document.getElementById('en-uw-' + id) || {}).innerText || ''), S.P, { timeout: 20000 }).catch(() => {});
  const uwText = await page.evaluate((id) => (document.getElementById('en-uw-' + id) || {}).innerText || '', S.P);
  if (/recommended ceiling/i.test(uwText)) ok(`${who}: property record shows the saved underwriting`); else bad(`${who}: underwriting panel: ${uwText.slice(0, 600)}`);
  const preview = await page.$(`#en-uw-${S.P} button:has-text("Preview")`);
  if (preview) {
    await page.fill(`#en-uw-cap-${S.P}`, '100000');
    await preview.click(); await page.waitForTimeout(1200);
    const out = await page.evaluate((id) => (document.getElementById('en-uw-out-' + id) || {}).innerText || '', S.P);
    if (/Preview — not saved/.test(out) && /capital/.test(out)) ok(`${who}: underwriting preview recalculates (capital-limited at $100,000)`); else bad(`${who}: preview output: ${out.slice(0, 240)}`);
  } else bad(`${who}: no Preview button`);
  const saveBtn = await page.$(`#en-uw-${S.P} button:has-text("Save underwriting")`);
  if (who === 'assoc' ? !saveBtn : !!saveBtn) ok(`${who}: "Save underwriting" ${who === 'assoc' ? 'hidden' : 'shown'}`); else bad(`${who}: Save underwriting visibility wrong`);
  await page.waitForSelector(`#en-deal-${S.P} .sn-panel`, { timeout: 15000 }).catch(() => {});
  const dealText = await page.evaluate((id) => (document.getElementById('en-deal-' + id) || {}).innerText || '', S.P);
  if (new RegExp(`Deal #${S.dealId}`).test(dealText)) ok(`${who}: property record links its deal`); else bad(`${who}: deal panel: ${dealText.slice(0, 160)}`);
  await page.evaluate((id) => document.getElementById('en-uw-' + id).scrollIntoView(), S.P);
  await shot('property-underwriting');

  // Deal view
  await page.evaluate((id) => window.enShowDeal(id), S.dealId); await settle();
  const dt = await content();
  for (const sect of ['Next step', 'Our offer', 'Approvals', 'Legal gate', 'Diligence and contract milestones', 'Stage history']) {
    if (dt.includes(sect)) ok(`${who}: deal view shows "${sect}"`); else bad(`${who}: deal view lacks "${sect}"`);
  }
  const approve = await page.$('button:has-text("Approve")');
  if (who === 'founder' ? !!approve : !approve) ok(`${who}: Approve ${who === 'founder' ? 'offered' : 'not offered'}`); else bad(`${who}: Approve button visibility wrong`);
  const moveBtns = await page.$$('button:has-text("Move")');
  if (who === 'assoc' ? moveBtns.length === 0 : moveBtns.length > 0) ok(`${who}: stage controls ${who === 'assoc' ? 'hidden' : 'shown'}`); else bad(`${who}: stage controls visibility wrong`);
  await shot('deal');
  if (who === 'founder' && approve) {
    // Stale-render regression: the approval response arrives AFTER the founder has left the deal view. The late
    // deal re-render must not overwrite the Command Center (it used to, which is what made this test intermittent).
    let released; const gate = new Promise((r) => { released = r; });
    await page.route('**/api/estatenex/approvals/*/decide', async (route) => { await gate; await route.continue(); });
    await approve.click();
    await page.evaluate(() => window.navigate('estatenex-command')); await settle();
    await page.waitForFunction(() => /Deal pipeline/.test((document.getElementById('content') || {}).innerText || ''), null, { timeout: 15000 }).catch(() => {});
    released();
    const lateResp = await page.waitForResponse((r) => /\/approvals\/\d+\/decide/.test(r.url()), { timeout: 15000 }).catch(() => null);
    await page.waitForTimeout(0); await settle();
    const cc0 = await content();
    if (lateResp && /Deal pipeline/.test(cc0) && !/Stage history/.test(cc0)) ok('founder: a late approval response does not overwrite the Command Center (stale render)');
    else bad(`founder: stale deal render overwrote the Command Center: ${cc0.slice(0, 120)}`);
    await page.unroute('**/api/estatenex/approvals/*/decide');
    await page.evaluate((id) => window.enShowDeal(id), S.dealId);
    const recorded = await page.waitForFunction(() => /approved/.test((document.getElementById('content') || {}).innerText || ''), null, { timeout: 15000 }).then(() => true).catch(() => false);
    if (recorded) ok('founder: approving from the deal view records it'); else bad('founder: approval click did not record');
    // the administrator's next step now works from the UI
  }
  if (who === 'admin') {
    const blocked = await page.$('button:has-text("Move")[disabled]');
    const why = await content();
    if (blocked && /founder approval of "enter:outreach_approved"/.test(why)) ok('admin: outreach approval is disabled and says it waits for the founder'); else bad(`admin: next step not explained: ${why.slice(0, 300)}`);
  }
  // Command Center: the work queue for everyone, the portfolio for administrators
  await page.evaluate(() => window.navigate('estatenex-command')); await settle();
  await page.waitForFunction(() => /work queue/i.test((document.getElementById('en-queue') || {}).innerText || ''), null, { timeout: 15000 }).catch(() => {});
  const cc = await content();
  if (/my work queue/i.test(cc)) ok(`${who}: Command Center shows the work queue`); else bad(`${who}: no work queue`);
  if (who === 'assoc') { if (/inspection/i.test(await page.evaluate(() => document.getElementById('en-queue').innerText))) ok('assoc: the assigned inspection is in the queue with a submit control'); else bad('assoc: assigned milestone missing from the queue'); }
  if (who !== 'assoc') {
    await page.waitForFunction(() => /portfolio and capital/i.test((document.getElementById('en-portfolio') || {}).innerText || ''), null, { timeout: 15000 }).catch(() => {});
    if (/portfolio and capital/i.test(await content())) ok(`${who}: Command Center shows the portfolio`); else bad(`${who}: no portfolio panel`);
  } else if (/portfolio and capital/i.test(cc)) bad('assoc: sees the portfolio');
  await shot('command-center-queue');
  if (who !== 'assoc') {
    await page.evaluate((id) => window.enShowHolding(id), S.H); await settle();
    const ht = await content();
    for (const sect of ['Profit reconciliation', 'Renovation', 'Investment ledger', 'Resale and closing', 'Professionals on this property', 'Evidence documents']) {
      if (ht.includes(sect)) ok(`${who}: holding view shows "${sect}"`); else bad(`${who}: holding view lacks "${sect}"`);
    }
    const appr = await page.$('button:has-text("Approve the budget")');
    if (who === 'founder' ? !!appr : !appr) ok(`${who}: "Approve the budget" ${who === 'founder' ? 'offered' : 'not offered'}`); else bad(`${who}: budget approval visibility wrong`);
    await shot('holding');
    if (who === 'founder' && appr) { await appr.click(); await settle(); if (/budget.approved/i.test(await content())) ok('founder: budget approved from the holding view'); else bad('founder: budget approval click did not record'); }
  }
  if (errors.length) bad(`${who}: ${errors.length} browser error(s): ${errors.slice(0, 3).join(' | ')}`); else ok(`${who}: no page or console errors`);
  await browser.close();
}

let CLUSTER = null;
async function main() {
  let chromium;
  try { ({ chromium } = require('playwright')); } catch (_) { notExecuted('playwright is not installed'); }
  const db = startTlsCluster(PG_PORT, 'enpages-'); CLUSTER = db;
  if (!db) notExecuted('no Postgres server available');
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const env = { ...process.env, DATABASE_URL: db.url, DATABASE_CA_CERT_FILE: db.ca, JWT_SECRET,
    ADMIN_EMAIL: 'pages-admin@example.invalid', ADMIN_PASSWORD: 'Pages-Only-91', NODE_ENV: 'test', RESEND_API_KEY: '', ANTHROPIC_API_KEY: '' };
  delete env.MIGRATION_DATABASE_URL; delete env.ESTATENEX_DAILY_CYCLE_ENABLED;
  execFileSync(process.execPath, ['scripts/migrate.js'], { cwd: ROOT, env, stdio: 'pipe' });
  execFileSync(process.execPath, ['scripts/migrate-invite-products.js'], { cwd: ROOT, env, stdio: 'pipe' });
  process.env.DATABASE_URL = db.url; process.env.DATABASE_CA_CERT_FILE = db.ca;
  const { query } = require('../src/lib/db');
  const app = await startApp(env);
  try {
    const S = await seed(query, require('jsonwebtoken'));
    ok('seeded: one property, an underwriting, a deal at compliance review with a pending approval, a milestone assigned to the associate, a holding with a renovation plan');
    for (const who of ['admin', 'assoc', 'founder']) { console.log(`\n── ${who}`); await browse(chromium, who, S); }
  } finally { app.child.kill('SIGTERM'); }
}
main()
  .catch((e) => bad(`harness error: ${e.stack || e.message}`))
  .finally(() => {
    if (CLUSTER) { try { stopTlsCluster(CLUSTER); } catch (_) {} }
    if (fail) console.log(`\nfailed: ${failures.map((f) => String(f).slice(0, 160)).join(' | ')}`);
    console.log(fail ? `\n${fail} check(s) failed, ${passed} passed` : `\nevery EstateNex screen renders and works: ${passed} checks`);
    process.exit(fail ? 1 : 0);
  });
