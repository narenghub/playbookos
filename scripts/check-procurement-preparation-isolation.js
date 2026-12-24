#!/usr/bin/env node
// ── PROCUREMENT PREPARATION CAN REACH NOBODY ────────────────────────────────
//
//   node scripts/check-procurement-preparation-isolation.js;  echo $?
//
// It runs while sending is on hold because it cannot send. That claim is checked here over every file it can
// load: no mailer, WhatsApp, release executor, model client, network client or fetch.
// Exit 0 = the graph is clean. Exit 1 = something that can reach a person, a model or a site became reachable.

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const ENTRY = path.join(ROOT, 'src/lib/office/procurement-preparation.js');

const FORBIDDEN = [
  { re: /(?:^|\/)mailer(?:\.js)?$/, what: 'the mailer' },
  { re: /(?:^|\/)whatsapp(?:\.js)?$/, what: 'the WhatsApp sender' },
  { re: /(?:^|\/)email-gate(?:\.js)?$/, what: 'the email gate' },
  { re: /(?:^|\/)office[/\\]execute(?:\.js)?$/, what: 'the release executor (the only module holding a mailer)' },
  { re: /(?:^|\/)office[/\\]ai(?:\.js)?$/, what: 'the governed AI invoker' },
  { re: /(?:^|\/)llm-budget(?:\.js)?$/, what: 'the LLM budget (nothing here may spend model tokens)' },
  { re: /(?:^|\/)(?:llm-spend|llm|google-auth|core)(?:\.js)?$/, what: 'a model or Google client' },
  { re: /^(?:node:)?(?:https?|net|tls)$|node-fetch|undici|axios/, what: 'a network client' },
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
  code = code.replace(/^\s*\/\/.*$/gm, ''); // whole-line comments quote requires that do not run

  if (/(?<![.\w])fetch\(/.test(code)) findings.push({ what: 'a bare fetch()', spec: 'fetch', chain: [...chain, path.relative(ROOT, file)] });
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
console.log(`  walked ${filesWalked} file(s) reachable from src/lib/office/procurement-preparation.js`);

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
  console.log(`\nFAIL  ${findings.length} transport or model client reachable from procurement preparation:\n`);
  for (const f of findings) {
    console.log(`        ${f.what}  —  require('${f.spec}')`);
    console.log(`          via ${f.chain.join(' → ')}`);
  }
  console.log('\n      PREPARATION_CRONS in src/lib/cron-alerts.js claims this job sends nothing.');
  console.log('      Either that require comes out, or the claim does — a whitelist that stops');
  console.log('      meaning what it says is worse than no whitelist.\n');
  process.exit(1);
}

console.log('  ok    no mailer, SES, Resend, Twilio, WhatsApp or email gate is reachable');
console.log('  ok    no Anthropic SDK, OpenAI SDK, governed AI invoker or LLM budget is reachable');
console.log('  ok    no network client and no fetch is reachable');
console.log('\nPASS  procurement preparation prepares, and can reach nobody');
process.exit(0);
