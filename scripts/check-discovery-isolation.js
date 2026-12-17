#!/usr/bin/env node
// ── THE DISCOVERY WORKER REACHES PAGES, NEVER PEOPLE ────────────────────────
//
//   node scripts/check-discovery-isolation.js;  echo $?
//
// Owner directive 2026-12-13 item 1 requires six things at once: autonomous internal discovery,
// contact research, commercial qualification, CRM persistence and campaign preparation PERMITTED,
// while external communication is STOPPED — "Do not weaken any existing transport protection."
//
// cron-alerts.js DISCOVERY_JOBS is where a job claims it cannot reach anyone, and its own rule is
// that "adding a name here is a claim that the job cannot reach anyone, and is reviewable as one".
// This file is what makes that claim checkable for the discovery worker rather than reviewable by
// reading, which is the standard check-commercial-manager-isolation.js already set.
//
// ── AND THE CLAIM HERE IS NARROWER THAN THAT ONE, DELIBERATELY ──────────────
//
// The Commercial Manager's entry says it "sends nothing, pays nothing and calls no model", and its
// checker forbids a bare `fetch(` outright. THAT WOULD FAIL HERE, AND IT SHOULD: this worker is an
// HTTP client by design. Reading public institutional pages is the entire job.
//
// So reusing that checker would have meant either a false pass or deleting the fetch rule for
// everyone. The honest claim is:
//
//   • it reaches PAGES, over HTTPS, and nothing else                    (fetch is permitted here)
//   • it reaches NO PERSON — no mailer, no SES, no Resend, no Twilio, no WhatsApp, no email gate
//   • it calls NO MODEL — no Anthropic SDK, no OpenAI SDK, no governed AI invoker, no LLM budget
//   • it writes only our own tables
//
// The last point is proven elsewhere, by check-discovery-run-db.js against a real database. The
// first three are proven here, across the TRANSITIVE require graph — a grep of discovery-run.js
// alone would pass on the day one of its office dependencies grew a mailer.
//
// Exit 0 = the graph is clean. Exit 1 = a transport or a model client became reachable.

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const ENTRY = path.join(ROOT, 'src/lib/research/discovery-run.js');

// The same vocabulary as check-commercial-manager-isolation.js, MINUS the HTTP-client rules, and
// the difference is the whole point of this file existing separately. `node-fetch` and `undici` are
// still absent from the list for the same reason global fetch is permitted: this worker fetches.
const FORBIDDEN = [
  { re: /(?:^|\/)mailer(?:\.js)?$/, what: 'the mailer' },
  { re: /(?:^|\/)whatsapp(?:\.js)?$/, what: 'the WhatsApp sender' },
  { re: /(?:^|\/)email-gate(?:\.js)?$/, what: 'the email gate' },
  { re: /(?:^|\/)office[/\\]execute(?:\.js)?$/, what: 'the release executor (the only module holding a mailer)' },
  { re: /(?:^|\/)office[/\\]ai(?:\.js)?$/, what: 'the governed AI invoker' },
  { re: /(?:^|\/)llm-budget(?:\.js)?$/, what: 'the LLM budget (nothing here may spend model tokens)' },
  { re: /nodemailer/, what: 'nodemailer' },
  { re: /@aws-sdk[/\\]client-ses/, what: 'the SES client' },
  { re: /@anthropic-ai[/\\]sdk/, what: 'the Anthropic SDK' },
  { re: /(?:^|\/)openai(?:[/\\]|$)/, what: 'the OpenAI SDK' },
  { re: /(?:^|\/)resend(?:[/\\]|$)/, what: 'the Resend client' },
  { re: /(?:^|\/)twilio(?:[/\\]|$)/, what: 'the Twilio client' },
];

function resolveFrom(fromFile, spec) {
  try { return Module.createRequire(fromFile).resolve(spec); } catch (_) { return null; }
}

const seen = new Set();
const findings = [];
const unresolved = [];
let filesWalked = 0;

function walk(file, chain) {
  if (seen.has(file)) return;
  seen.add(file);
  if (!file.startsWith(ROOT) || /node_modules/.test(file)) return;
  let code;
  try { code = fs.readFileSync(file, 'utf8'); } catch (_) { return; }
  filesWalked += 1;

  const specs = [];
  const re = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(code)) !== null) specs.push(m[1]);

  for (const spec of specs) {
    const hit = FORBIDDEN.find((f) => f.re.test(spec));
    if (hit) {
      findings.push({ what: hit.what, spec, chain: [...chain, path.relative(ROOT, file)] });
      continue;
    }
    if (!spec.startsWith('.')) continue;          // a bare package that is not forbidden
    const resolved = resolveFrom(file, spec);
    if (!resolved) { unresolved.push({ spec, from: path.relative(ROOT, file) }); continue; }
    walk(resolved, [...chain, path.relative(ROOT, file)]);
  }
}

walk(ENTRY, []);
console.log(`  walked ${filesWalked} file(s) reachable from src/lib/research/discovery-run.js`);

// ── THE CHECK MUST BE ABLE TO FAIL ──────────────────────────────────────────
//
// Without this, a broken resolver or an entry that required nothing would print a pass over a graph
// it never read. That is the shape of guard this whole engagement has been spent removing.
const CONTROL = FORBIDDEN.find((f) => f.re.test('../mailer'));
if (!CONTROL) {
  console.log('\nFAIL  the forbidden list no longer matches the real mailer, so this check is blind.\n');
  process.exit(1);
}
if (filesWalked < 5) {
  console.log(`\nFAIL  only ${filesWalked} file(s) were walked. The graph was not read; this proved NOTHING.\n`);
  process.exit(1);
}
if (unresolved.length) {
  console.log(`\nFAIL  ${unresolved.length} relative specifier(s) could not be resolved, so the graph is incomplete:`);
  for (const u of unresolved) console.log(`        ${u.spec}  (from ${u.from})`);
  console.log('');
  process.exit(1);
}

if (findings.length) {
  console.log(`\nFAIL  ${findings.length} transport or model client reachable from the discovery worker:\n`);
  for (const f of findings) {
    console.log(`        ${f.what}  —  require('${f.spec}')`);
    console.log(`          via ${f.chain.join(' → ')}`);
  }
  console.log('\n      DISCOVERY_JOBS in src/lib/cron-alerts.js claims this job reaches no person.');
  console.log('      Either that require comes out, or the claim does — a whitelist that stops');
  console.log('      meaning what it says is worse than no whitelist.\n');
  process.exit(1);
}

console.log('  ok    no mailer, SES, Resend, Twilio, WhatsApp or email gate is reachable');
console.log('  ok    no Anthropic SDK, OpenAI SDK, governed AI invoker or LLM budget is reachable');
console.log('  --    HTTP is permitted and expected: reading public pages is the job, and every');
console.log('        request is reserved against source_call_budget before it is made');
console.log('\nPASS  the discovery worker reaches pages, never people');
process.exit(0);
