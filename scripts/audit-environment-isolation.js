#!/usr/bin/env node
// ── WHAT CAN THIS ENVIRONMENT DO TO THE OUTSIDE WORLD? ───────────────────────
//
//   node scripts/audit-environment-isolation.js            # audit THIS process's environment
//   node scripts/audit-environment-isolation.js --expect-production
//
// Run it INSIDE the environment being audited — the Railway service console for a deployed
// environment. It reads the live process environment, so it reports what is actually there rather
// than what a dashboard or a handoff document says is there.
//
// Exit status is the verdict: 0 contained, 1 a credential or reachability that should not exist
// here does, 2 bad usage.
//
// ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
//
// Created 2026-12-02, after standing up a staging environment and reporting it isolated on the
// strength of having removed three variables — ABIOZEN_DATABASE_URL, RESEND_API_KEY and
// TWILIO_AUTH_TOKEN. The owner's reply was "do not assume removing three variables establishes
// complete isolation", and he was right. A Railway environment duplicated from production starts
// with EVERY production credential, and three of around a dozen externally-effective ones had been
// dealt with. Still present and still live:
//
//   LINKEDIN_ACCESS_TOKEN        publishes to a REAL LinkedIn profile
//   ALGOLIA_API_KEY              WRITE key for abiozen_products — the index the live marketplace searches
//   GOOGLE_SERVICE_ACCOUNT_JSON  Gmail send, a second email transport that does not use Resend
//   GOOGLE_REFRESH_TOKEN         the same, via OAuth
//   APOLLO_API_KEY               sequences and contacts
//   STRIPE_SECRET_KEY            charges and refunds
//   GITHUB_TOKEN                 writes to the repository
//
// ── AND THE PART THAT MATTERS MORE THAN THE LIST ────────────────────────────
//
// `cron.schedule(...)` is called UNCONDITIONALLY in server.js, around forty times. There is no
// environment gate anywhere near it. So a staging container that is merely *online* has every
// scheduled job armed, including the LinkedIn content cron and the email engine.
//
// And the kill switch does not cover for that here: `autonomy_stops` is created empty by the
// migration and nothing seeds a row into it. On a FRESH database nothing is stopped, so
// assertSendAllowed() — which is fail-closed on an UNREADABLE stop state — reads a perfectly
// readable "no stops" and ALLOWS. A fresh environment is therefore the most permissive one, which
// is the opposite of the intuition that a new environment is empty and therefore harmless.
//
// So containment here rests on CREDENTIAL ABSENCE, not on a gate. That is deliberate: an absent
// credential fails at the transport no matter which road the code took to get there, and this
// repository has already found two separate cases of a capability gate being bypassed by a second
// road to the same provider (see src/lib/email-gate.js). A gate is a claim about code. An absent
// credential is a property of the environment.
//
// THE STOP IS STILL WORTH SETTING — it covers paths whose credentials must stay for the environment
// to be useful at all — but it is the second layer, and this script reports it as such rather than
// treating it as the answer.

'use strict';

require('dotenv').config();

const EXPECT_PRODUCTION = process.argv.includes('--expect-production');
const log = (s) => process.stdout.write(`${s}\n`);
const bar = (c = '─') => c.repeat(78);

// ── THE CLASSIFICATION ──────────────────────────────────────────────────────
//
// `effect` is the only field that decides the verdict:
//
//   external   acting on this credential is visible OUTSIDE this environment and cannot be taken
//              back — a published post, a sent email, a charged card, a rewritten shared index, a
//              pushed commit. These must be ABSENT outside production.
//   crossenv   reads or writes a database belonging to another environment. Must be ABSENT.
//   shared     the SAME VALUE is in use in production, so exposure here is exposure there. The
//              credential does nothing to the outside world by itself, which is exactly why it gets
//              missed: it reads as local while quietly making a staging compromise a production one.
//              Fixed by giving the environment its OWN value, not by deleting it — staging needs an
//              admin login to be useful at all. Fails outside production until it has one.
//   metered    costs money and nothing else; a staging run wastes credit but changes no state that
//              anyone outside sees. Reported, never failed on.
//   local      confined to this environment.
//   placeholder  a template value nobody replaced. Not a credential and not harmless: it is a
//              variable the code may branch on, and a deployment that "has a key" when the key is
//              the word YOUR_SEARCH_API_KEY is a deployment that fails at the far end of a call
//              rather than at configuration time.
//
// A credential whose absence would stop the environment working at all is still classified by what
// it can DO, not by how inconvenient its absence is. Inconvenience is not a containment argument.
const CREDENTIALS = [
  // ── external effect ──
  { name: 'RESEND_API_KEY', effect: 'external', channel: 'email (Resend)', can: 'sends real email to real addresses' },
  { name: 'GOOGLE_SERVICE_ACCOUNT_JSON', effect: 'external', channel: 'email (Gmail, service account)', can: 'sends real email — a SECOND transport that does not touch Resend' },
  { name: 'GOOGLE_REFRESH_TOKEN', effect: 'external', channel: 'email (Gmail, OAuth)', can: 'sends real email as the authorising user' },
  { name: 'GOOGLE_CLIENT_SECRET', effect: 'external', channel: 'Google OAuth', can: 'completes the OAuth exchange the refresh token needs' },
  { name: 'TWILIO_AUTH_TOKEN', effect: 'external', channel: 'WhatsApp (Twilio)', can: 'sends real WhatsApp messages' },
  { name: 'LINKEDIN_ACCESS_TOKEN', effect: 'external', channel: 'LinkedIn', can: 'PUBLISHES to a real LinkedIn profile or company page' },
  { name: 'APOLLO_API_KEY', effect: 'external', channel: 'Apollo.io', can: 'reads and modifies live sequences and contacts' },
  { name: 'STRIPE_SECRET_KEY', effect: 'external', channel: 'Stripe', can: 'charges and refunds real money' },
  { name: 'ALGOLIA_API_KEY', effect: 'external', channel: 'Algolia (WRITE key)', can: 'REWRITES abiozen_products — the index the live marketplace searches' },
  { name: 'GITHUB_TOKEN', effect: 'external', channel: 'GitHub', can: 'writes to the repository' },
  { name: 'NEWSAPI_KEY', effect: 'metered', channel: 'NewsAPI', can: 'consumes a shared request quota' },
  { name: 'LINKEDIN_CLIENT_SECRET', effect: 'external', channel: 'LinkedIn OAuth', can: 'mints a new posting token even after the access token is removed' },
  { name: 'LINKEDIN_ORG_CLIENT_SECRET', effect: 'external', channel: 'LinkedIn OAuth (company page)', can: 'mints a company-page posting token' },
  { name: 'STRIPE_WEBHOOK_SECRET', effect: 'external', channel: 'Stripe', can: 'validates live Stripe callbacks, so staging would accept and act on real payment events' },
  { name: 'TWILIO_ACCOUNT_SID', effect: 'local', channel: 'WhatsApp (Twilio)', can: 'identifies the account; inert without TWILIO_AUTH_TOKEN' },
  { name: 'ALGOLIA_ANALYTICS_KEY', effect: 'metered', channel: 'Algolia Analytics (read)', can: 'reads search analytics; cannot write the index' },
  { name: 'ALGOLIA_RECOMMENDATION_KEY', effect: 'metered', channel: 'Algolia Recommend (read)', can: 'reads recommendations; cannot write the index' },
  { name: 'ALGOLIA_USAGE_KEY', effect: 'metered', channel: 'Algolia Usage (read)', can: 'reads usage figures; cannot write the index' },

  // ── shared with production ──
  //
  // Each of these is the SAME VALUE as production's. None reaches the outside world on its own,
  // which is why they survived the first pass of this audit: they look local. They are not. An
  // admin password that works in both places means anyone who gets into staging is in production,
  // and a webhook secret that validates in both means a caller who learns it can drive either.
  { name: 'ADMIN_PASSWORD', effect: 'shared', channel: 'this app\'s admin login', can: 'signs in as the owner — and the same value signs in to PRODUCTION' },
  { name: 'TRIGGERS_SECRET', effect: 'shared', channel: 'inbound trigger endpoint', can: 'fires scheduled jobs; the same value is accepted by production' },
  { name: 'PLAYBOOKOS_WEBHOOK_SECRET', effect: 'shared', channel: 'inbound webhook', can: 'authenticates webhook callers; the same value is accepted by production' },
  { name: 'ENGAGEMENT_SECRET', effect: 'shared', channel: 'engagement tracking endpoint', can: 'signs engagement callbacks; the same value is accepted by production' },

  // ── placeholder ──
  { name: 'YOUR_SEARCH_API_KEY', effect: 'placeholder', channel: '(none — a template value)', can: 'nothing; it is the literal placeholder text from a setup guide' },

  // ── cross-environment database ──
  //
  // THIS LIST IS WHAT THIS AUDIT CAN SEE, AND IT IS NOT A COMPLETE INVENTORY. The loop below
  // iterates CREDENTIALS, so a variable absent from this array is never checked and never
  // mentioned. A PASS therefore means "none of THESE names are present", not "no cross-environment
  // reach exists". Adding a name here is the only way it becomes visible.
  //
  // The two entries after ABIOZEN_DATABASE_URL were added 2026-12-05, from inventorying the
  // consumers of the Abiozen/storefront production database ACROSS repositories instead of
  // counting reads in this one. That database answers to FOUR different variable names:
  //   ABIOZEN_DATABASE_URL  here, and the FIRST CHOICE in abiozen/abiozen/settings.py:448
  //   DATABASE_URL          the fallback in that same settings.py, and the AROS FastAPI engine
  //   DATABASE_PUBLIC_URL   AROS backend/run_migration.py:11 prefers it OVER DATABASE_URL
  //   PROD_PGURL            abiozen/ops/dr/backup_db.sh, whose header says "NEVER rely on $DATABASE_URL"
  //
  // ⚠️ If this newly fails a non-production environment, the finding is real and belongs to the
  // environment, not to this list. Neither name is routine on an application service: Railway
  // injects DATABASE_PUBLIC_URL on the DATABASE service, so its presence on an app service means
  // somebody added a public route, and PROD_PGURL is by its own definition production.
  { name: 'ABIOZEN_DATABASE_URL', effect: 'crossenv', channel: "Abiozen production Django DB", can: 'reads another product\'s production database' },
  { name: 'DATABASE_PUBLIC_URL', effect: 'crossenv', channel: 'a database over the PUBLIC internet', can: 'reaches a database through the public proxy instead of the private network' },
  { name: 'PROD_PGURL', effect: 'crossenv', channel: 'the explicit PRODUCTION connection string', can: 'reads production directly; ops/dr/backup_db.sh requires it and documents that it must not come from DATABASE_URL' },
  { name: 'RECONCILE_PLAN_DATABASE_URL', effect: 'crossenv', channel: 'another PlaybookOS database', can: 'reads or writes a database that is not this environment\'s' },
  { name: 'TEST_DATABASE_URL', effect: 'crossenv', channel: 'another PlaybookOS database', can: 'reads or writes a database that is not this environment\'s' },

  // ── metered only ──
  { name: 'ANTHROPIC_API_KEY', effect: 'metered', channel: 'Anthropic API', can: 'spends model credit' },
  { name: 'OPENAI_API_KEY', effect: 'metered', channel: 'OpenAI API', can: 'spends model credit' },
  { name: 'GOOGLE_PLACES_API_KEY', effect: 'metered', channel: 'Google Places', can: 'spends request quota' },

  // ── read-only external, no effect on anything outside ──
  { name: 'SAM_API_KEY', effect: 'local', channel: 'SAM.gov (read-only)', can: 'reads public federal opportunity data' },
  { name: 'ALGOLIA_SEARCH_KEY', effect: 'local', channel: 'Algolia (search-only key)', can: 'searches; cannot write' },
  { name: 'JWT_SECRET', effect: 'local', channel: 'this app', can: 'signs sessions for this environment only' },
];

const present = (n) => typeof process.env[n] === 'string' && process.env[n].trim() !== '';

// ── ANSWERING THE VALUE QUESTION WITHOUT HANDLING A VALUE ───────────────────
//
// Run this in each environment with the SAME --salt and compare the two outputs. Equal
// fingerprints mean the same secret is in force in both; different fingerprints are proof of
// separation. Nothing is printed but a name and a hash.
//
// The salt is REQUIRED and has no default. An unsalted sha256 of a short or low-entropy secret is
// a dictionary lookup, so a "fingerprint" that leaked the value it was meant to protect would be
// this file's own defect class, one layer down. Use a throwaway salt per comparison.
function emitFingerprints() {
  const arg = process.argv.find((a) => a.startsWith('--salt='));
  const salt = arg ? arg.slice('--salt='.length) : '';
  if (salt.length < 16) {
    process.stderr.write('REFUSED  --salt=<at least 16 chars> is required; an unsalted hash of a '
      + 'secret can be reversed by dictionary.\n');
    return 2;
  }
  const { createHash } = require('node:crypto');
  log(`\n${bar('═')}`);
  log('CREDENTIAL FINGERPRINTS — compare across environments; values are never printed');
  log(bar('═'));
  log(`  environment : ${process.env.RAILWAY_ENVIRONMENT_NAME || '(not a Railway deploy)'}`);
  log('');
  for (const c of CREDENTIALS) {
    if (!present(c.name)) { log(`  absent            ${c.name}`); continue; }
    const fp = createHash('sha256').update(salt).update('\0').update(process.env[c.name]).digest('hex');
    log(`  ${fp.slice(0, 16)}  ${c.name}`);
  }
  log('');
  log('  Equal fingerprint under the same salt = the same secret is in force in both.');
  return 0;
}

async function main() {
  if (process.argv.includes('--emit-fingerprints')) { process.exitCode = emitFingerprints(); return; }

  const envName = process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_ENVIRONMENT || '(not a Railway deploy)';
  const isProd = EXPECT_PRODUCTION || /^production$/i.test(String(envName));

  log(`\n${bar('═')}`);
  log('ENVIRONMENT ISOLATION AUDIT');
  log(bar('═'));
  log(`  environment : ${envName}`);
  log(`  audited as  : ${isProd ? 'PRODUCTION — external effects are expected here' : 'NON-PRODUCTION — external effects must not be reachable'}`);
  log(`  node        : ${process.version}`);
  log('');
  log('  Reads the LIVE process environment. Values are never printed — only presence.');

  let fail = 0;
  const findings = [];

  // ── 1. CREDENTIALS ────────────────────────────────────────────────────────
  log(`\n${bar()}`);
  log('1. CREDENTIALS BY BLAST RADIUS');
  log(bar());

  for (const group of ['external', 'crossenv', 'shared', 'placeholder', 'metered', 'local']) {
    const rows = CREDENTIALS.filter((c) => c.effect === group);
    log(`\n  ${group.toUpperCase()}`);
    for (const c of rows) {
      const here = present(c.name);
      const FAILING = ['external', 'crossenv', 'shared', 'placeholder'];
      const bad = here && !isProd && FAILING.includes(group);
      if (bad) {
        fail++;
        findings.push(`${c.name} — DEFINED HERE — ${c.can}`);
        // ── THE LABEL MUST NAME THE MEASUREMENT, NOT A STRONGER CLAIM ────────
        //
        // `present()` tests whether a NAME is defined in this process. The label on this line used
        // to read SHARED, which is a claim about a VALUE — that the same secret is in force in two
        // environments. One does not establish the other, and on 2026-12-02 it was actively wrong:
        // TRIGGERS_SECRET, PLAYBOOKOS_WEBHOOK_SECRET and ENGAGEMENT_SECRET had been regenerated as
        // independent staging values, and this still printed SHARED at them because the names
        // matched. Proving the values differed took salted fingerprints compared inside production.
        //
        // The VERDICT is unchanged and deliberately so: for these classes, a credential being
        // defined in a non-production environment at all is the failure, whatever its value. Only
        // the claim is corrected — a weaker verdict here would be modifying the audit to obtain a
        // passing result, which is the one thing it must never do.
        //
        // --compare-fingerprints turns the value question into an answered one. Without it this
        // reports what it measured and says so.
        const label = group === 'placeholder' ? 'PLACEHOLD ' : group === 'shared' ? 'DEFINED   ' : 'REACHABLE ';
        log(`  ${label} ${c.name}`);
        log(`             ${c.channel} — ${c.can}`);
        if (group === 'shared') {
          log('             measured: this NAME is defined here. Value not compared against '
            + 'production — see --emit-fingerprints.');
        }
      } else if (here) {
        log(`  present    ${c.name}  (${c.channel})`);
      } else {
        // The reason absence is GOOD differs by class, and one sentence for all of them would be
        // wrong for most: a missing transport credential fails closed, a missing shared secret
        // simply is not shared, and a missing placeholder was never anything.
        const why = group === 'shared' ? 'not shared with production'
          : group === 'placeholder' ? 'no template value left behind'
            : group === 'crossenv' ? 'no route to another environment'
              : group === 'metered' || group === 'local' ? 'not configured here'
                : 'fails closed at the transport';
        log(`  absent     ${c.name}  (${c.channel}) — ${why}`);
      }
    }
  }

  // ── 2. ANY OTHER CREDENTIAL-SHAPED VARIABLE THIS SCRIPT DOES NOT KNOW ─────
  //
  // The classification above is a list, and a list goes stale the moment somebody adds a variable.
  // An audit that only checks what it already knows about reports a clean environment for exactly
  // the credential nobody thought to classify. So: name anything that LOOKS like a secret and is
  // not classified, and make it a finding rather than silence.
  log(`\n${bar()}`);
  log('2. UNCLASSIFIED CREDENTIAL-SHAPED VARIABLES');
  log(bar());
  const known = new Set(CREDENTIALS.map((c) => c.name));
  const SECRETISH = /(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|_SID|_DSN|AUTH)$/;
  // Railway and the platform inject their own; they are scoped to this environment by construction.
  const PLATFORM = /^(RAILWAY_|NIXPACKS_|NODE_|npm_|MISE_)/;
  const unclassified = Object.keys(process.env)
    .filter((k) => SECRETISH.test(k) && !known.has(k) && !PLATFORM.test(k))
    .sort();

  if (unclassified.length === 0) {
    log('  none — every credential-shaped variable in this environment is classified above.');
  } else {
    log(`  ${unclassified.length} variable(s) look like credentials and are NOT classified:`);
    for (const k of unclassified) log(`    ${k}`);
    log('');
    log('  UNKNOWN is not the same as SAFE. Each needs a line in CREDENTIALS above saying what it');
    log('  can do, and then this audit can answer for it. Until then this is INCOMPLETE, not clean.');
    if (!isProd) {
      fail++;
      findings.push(`${unclassified.length} unclassified credential-shaped variable(s): ${unclassified.join(', ')}`);
    }
  }

  // ── 3. DATABASE REACHABILITY ──────────────────────────────────────────────
  //
  // Not "is a URL configured" — where does it actually POINT. A connection string aimed at another
  // environment's host is a cross-environment reference whatever it is named, and on 2026-12-01 one
  // was: staging carried production's literal URL, reached staging's Postgres by hostname, and was
  // refused on the password. The refusal was luck, not containment.
  log(`\n${bar()}`);
  log('3. DATABASE REACHABILITY');
  log(bar());
  const dbVars = Object.keys(process.env).filter((k) => /DATABASE_URL$|_PG_URL$|^PGURL$/.test(k));
  const hostOf = (u) => { try { return new URL(u).hostname; } catch { return null; } };
  const mine = hostOf(process.env.DATABASE_URL || '') || '(unparseable)';
  log(`  this environment's DATABASE_URL host : ${mine}`);
  for (const k of dbVars) {
    const h = hostOf(process.env[k] || '');
    if (!h) { log(`  ${k}: unparseable — reported, not interpreted`); continue; }
    if (h === mine) { log(`  same host   ${k} → ${h}`); continue; }
    log(`  OTHER HOST  ${k} → ${h}`);
    if (!isProd) { fail++; findings.push(`${k} points at ${h}, not this environment's database`); }
  }

  // ── 4. SCHEDULED JOBS ─────────────────────────────────────────────────────
  log(`\n${bar()}`);
  log('4. SCHEDULED JOBS');
  log(bar());
  const path = require('node:path');
  const fs = require('node:fs');
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const cronCount = (serverSrc.match(/cron\.schedule\(/g) || []).length;
  log(`  cron.schedule() call sites in server.js : ${cronCount}`);

  // ASK THE GATE, DO NOT PATTERN-MATCH THE SOURCE. The previous version of this section tested
  // server.js with a regex for an `if` near a cron.schedule call — which measures the SHAPE of the
  // code and not what this environment will actually run. Those differ the moment the gate moves,
  // and it has: it now lives in the one wrapper all 43 jobs pass through. Calling the real function
  // with the real environment is the only version of this check that cannot drift from the truth.
  const { cronMode, schedulerBlock, DISCOVERY_JOBS } = require('../src/lib/cron-alerts');
  const mode = cronMode(process.env);
  log(`  CRON_MODE                               : ${mode}${process.env.CRON_MODE ? '' : ' (unset — the default)'}`);

  // Named representatives of each thing the owner asked to prevent. Asked one at a time, by name,
  // because "the mode looks right" is not evidence about any particular job.
  const PROBES = [
    ['sam-gov-harvest-3h', 'read-only federal discovery', true],
    ['weekly-mon-10cst-linkedin-content', 'publishes to LinkedIn', false],
    ['weekly-mon-930cst-email-engine', 'sends email', false],
    ['weekday-910cst-outreach-agent', 'sends email', false],
    ['nightly-23cst-research-agent', 'spends model credit', false],
    ['daily-8utc-github-sync', 'writes to the repository', false],
    ['daily-12cst-product-shadow-read', "reads another product's production database", false],
  ];
  for (const [name, what, shouldRun] of PROBES) {
    const why = schedulerBlock(name, process.env);
    const runs = !why;
    const wrong = !isProd && runs !== shouldRun;
    log(`  ${runs ? 'RUNS   ' : 'blocked'}  ${name} — ${what}`);
    if (wrong) {
      fail++;
      findings.push(shouldRun
        ? `${name} is BLOCKED, but read-only discovery must run here`
        : `${name} RUNS here, and it ${what}`);
    }
  }
  if (mode === 'all' && !isProd) {
    log('');
    log('  Every scheduled job is armed wherever this process runs. Set CRON_MODE=discovery_only');
    log(`  to permit only ${DISCOVERY_JOBS.join(' and ')}.`);
  }

  // ── 5. THE KILL SWITCH, AS A SECOND LAYER ─────────────────────────────────
  log(`\n${bar()}`);
  log('5. KILL SWITCH STATE (second layer, not the answer)');
  log(bar());
  try {
    const { query } = require('../src/lib/db');
    const r = await query('SELECT scope_type, scope_key, reason FROM autonomy_stops ORDER BY scope_type, scope_key');
    if (r.rows.length === 0) {
      log('  autonomy_stops is EMPTY — nothing is stopped.');
      log('');
      log('  On a fresh database this is the DEFAULT, because the migration creates the table and');
      log('  nothing seeds a row. assertSendAllowed() is fail-closed on an UNREADABLE stop state;');
      log('  an empty table is perfectly readable and means ALLOW. A brand-new environment is');
      log('  therefore the most permissive one, not the safest.');
      if (!isProd) { fail++; findings.push('autonomy_stops is empty — nothing covers any external-effect capability'); }
    } else {
      log(`  ${r.rows.length} stop(s) in force:`);
      for (const s of r.rows) log(`    ${s.scope_type}${s.scope_key ? `:${s.scope_key}` : ' (GLOBAL)'} — ${s.reason}`);
    }

    // ── A GLOBAL STOP IS THE WRONG INSTRUMENT, AND THIS CHECK USED TO DEMAND IT ──
    //
    // Until now this section FAILED a non-production environment that had no GLOBAL stop. That
    // requirement is what broke federal discovery: withAlerts treats every cron as consequential and
    // a global stop matches every scope, so setting one to satisfy this check halted the READ-ONLY
    // SAM.gov harvest along with everything else, and the board sat on a single harvest for four
    // hours while the audit reported the environment contained.
    //
    // The check demanded the very thing that caused the outage, and would have pushed the next
    // person to re-create it with the audit's blessing. CLAUDE.md already says a test that pressures
    // the next person toward a more destructive action is worse than no test. This was one, and I
    // wrote it.
    //
    // WHAT ACTUALLY MATTERS is that each capability able to reach the outside world cannot: either
    // its credential is absent — the primary control, which fails at the transport whichever road
    // the code took — or a capability stop covers it, for credentials that must stay. Read-only
    // discovery is deliberately not in this set, because it reaches no one.
    const EXTERNAL_CAPABILITIES = [
      { capability: 'email.send', credentials: ['RESEND_API_KEY', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'GOOGLE_REFRESH_TOKEN'] },
      { capability: 'whatsapp.send', credentials: ['TWILIO_AUTH_TOKEN'] },
      { capability: 'llm.call', credentials: ['ANTHROPIC_API_KEY'] },
    ];
    const stoppedCaps = new Set(r.rows.filter((x) => x.scope_type === 'capability').map((x) => x.scope_key));
    if (r.rows.some((x) => x.scope_type === 'global')) {
      log('');
      log('  A GLOBAL stop is in force. It also halts READ-ONLY discovery, because withAlerts treats');
      log('  every cron as consequential and a global stop matches every scope. Prefer capability');
      log('  stops plus CRON_MODE, which together can say "read, but reach no one".');
      if (!isProd) { fail++; findings.push('a GLOBAL stop is set — it halts read-only federal discovery too'); }
    }
    log('');
    for (const e of EXTERNAL_CAPABILITIES) {
      const present = e.credentials.filter((c) => typeof process.env[c] === 'string' && process.env[c].trim() !== '');
      const isStopped = stoppedCaps.has(e.capability);
      const contained = present.length === 0 || isStopped;
      log(`  ${contained ? 'contained' : 'REACHABLE'}  ${e.capability} — `
        + (present.length === 0
          ? 'no credential for it in this environment'
          : `credential present, ${isStopped ? 'capability stop in force' : 'NO STOP'}`));
      if (!contained && !isProd) {
        fail++;
        findings.push(`${e.capability} has a credential present and no capability stop`);
      }
    }
  } catch (e) {
    log(`  could not read autonomy_stops: ${e.message}`);
    log('  Reported, not interpreted. An unreadable stop table is not evidence either way about');
    log('  containment — it is a reason this audit is incomplete.');
    fail++;
    findings.push(`autonomy_stops unreadable: ${e.message}`);
  }

  // ── VERDICT ───────────────────────────────────────────────────────────────
  log(`\n${bar('═')}`);
  if (fail === 0) {
    log(isProd
      ? 'PASS — production, and every classified credential is accounted for.'
      : 'PASS — no externally-effective credential and no cross-environment database is reachable.');
    log(bar('═'));
    process.exit(0);
  }
  log(`FAIL — ${fail} finding(s). This environment is NOT contained.`);
  for (const f of findings) log(`  · ${f}`);
  log('');
  log('EXTERNAL and CROSSENV are fixed by REMOVING the credential from this environment, not by');
  log('adding a code gate: an absent credential fails at the transport whichever road the code took.');
  log('SHARED is fixed by giving this environment its OWN value — deleting an admin password makes');
  log('the environment unusable, and reusing production\'s makes a compromise here a compromise there.');
  log('A PLACEHOLDER is fixed by removing it, so the failure happens at configuration time.');
  log(bar('═'));
  process.exit(1);
}

main().catch((e) => {
  console.error(`audit-environment-isolation: ${e.message}`);
  process.exit(1);
});
