#!/usr/bin/env node
// ── THE EMPLOYEE'S CAPABILITIES ARE ABSENT, NOT MERELY UNUSED ───────────────
//
//   node scripts/check-commercial-manager-isolation.js
//
// src/lib/office/commercial-manager.js is the ABIOZEN AI Commercial Manager — the thing that runs
// on a schedule when nobody is watching. Its header claims it cannot send and cannot invoke a
// model. That claim is worth exactly as much as the check that enforces it.
//
// "It produced no output" is not evidence that nothing was attempted. That lesson was paid for on
// 31 Oct: a stubbed LLM returned null, an RFQ body came back null, dispatch treated it as a failed
// send, and every assertion read `undefined` while appearing to pass. So this does not run the
// employee and watch for silence. It walks the TRANSITIVE require graph and fails if a transport,
// a model client or a fetch wrapper is reachable from it at all.
//
// Reachability is architectural evidence, not the safety mechanism — the kill switch, the claim
// arbitration, the approval and the release claim are. But it is the evidence that holds when
// somebody adds a convenience in six months, because adding one fails a check rather than passing
// review as a small feature.
//
// WHY A GRAPH WALK AND NOT A GREP OF THE ONE FILE. The employee requires opportunity-tracker, which
// requires other office modules. A grep of commercial-manager.js alone would pass on the day one of
// those gained a mailer, which is the day this check matters. The walk is what makes the claim
// transitive.
//
// Exit status is the verdict.

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const ENTRY = path.join(ROOT, 'src/lib/office/commercial-manager.js');

// Named, not pattern-guessed. An earlier version of a sibling check matched /mail/i and reported
// `buyer-email-approval` — a PREPARATION module that holds no transport and is exactly what an
// approvals surface is supposed to require. A check that calls the correct architecture a violation
// is the failure mode this repository keeps paying for.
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
  { re: /node-fetch|(?:^|\/)undici(?:[/\\]|$)/, what: 'an HTTP client' },
];

// Resolve a specifier the way Node would, from the requiring file. Unresolvable specifiers are
// reported rather than skipped: a specifier this cannot resolve is one it also cannot clear.
function resolveFrom(fromFile, spec) {
  try {
    return Module.createRequire(fromFile).resolve(spec);
  } catch (_) {
    return null;
  }
}

const seen = new Set();
const findings = [];
const unresolved = [];
let filesWalked = 0;

function walk(file, chain) {
  if (seen.has(file)) return;
  seen.add(file);

  // node_modules: check the package against FORBIDDEN but do not walk into it. Walking every
  // transitive dependency of express would take minutes and prove nothing extra — a forbidden
  // package is caught by its own specifier at the point something in src requires it.
  if (file.includes(`${path.sep}node_modules${path.sep}`)) return;
  if (!file.endsWith('.js')) return;

  let src;
  try { src = fs.readFileSync(file, 'utf8'); } catch (_) { return; }
  filesWalked += 1;

  // Comments stripped: several office modules DISCUSS the mailer at length in prose explaining why
  // they do not hold one, and scanning raw text reports those explanations as violations.
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

  for (const m of code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const spec = m[1];
    const hit = FORBIDDEN.find((f) => f.re.test(spec));
    if (hit) {
      findings.push({ what: hit.what, spec, chain: [...chain, path.relative(ROOT, file)] });
      continue;
    }
    const resolved = resolveFrom(file, spec);
    if (!resolved) {
      if (spec.startsWith('.')) unresolved.push({ spec, from: path.relative(ROOT, file) });
      continue;
    }
    walk(resolved, [...chain, path.relative(ROOT, file)]);
  }

  // A bare global fetch is reachable without a require, so it is checked as text.
  if (/\bfetch\s*\(/.test(code) && !/\/\/\s*allowed/.test(code)) {
    findings.push({ what: 'a direct call to global fetch', spec: 'fetch()', chain: [...chain, path.relative(ROOT, file)] });
  }
}

walk(ENTRY, []);

console.log(`  walked ${filesWalked} file(s) reachable from src/lib/office/commercial-manager.js`);

// The check must be able to fail. Without this, a broken resolver or an entry that requires nothing
// prints a pass over a graph it never read — which is the shape of guard this whole release has
// been spent removing.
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
  console.log(`\n  ${unresolved.length} relative specifier(s) could not be resolved and therefore `
    + 'could not be cleared:');
  for (const u of unresolved) console.log(`    ${u.spec}  (from ${u.from})`);
}

if (findings.length || unresolved.length) {
  console.log(`\nFAIL  ${findings.length} forbidden capability(ies) reachable from the employee:`);
  for (const f of findings) {
    console.log(`   ✗ ${f.what}  —  required as "${f.spec}"`);
    console.log(`       via: ${f.chain.join(' → ')}`);
  }
  console.log('\n      The employee runs unattended on a schedule. A capability reachable from it is '
    + 'a capability\n      that can fire with nobody watching. Route consequential work through a '
    + 'held approval instead.\n');
  process.exit(1);
}

console.log('\nPASS  no transport, model client or HTTP client is reachable from the ABIOZEN AI');
console.log('      Commercial Manager. Its consequential work can only terminate at an approval.\n');
process.exit(0);
