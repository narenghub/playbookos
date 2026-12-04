// ── NO MODEL CALL BYPASSES THE METER ──────────────────────────────────────────
//
//   node --test src/lib/llm-bypass.test.js
//
// 4 Dec 2026: more than 98% of the spend on One's Anthropic key was recorded nowhere in One, because
// modules called llm.callClaude (or the provider) directly. This test fails if any source file other
// than the metered chokepoints can reach a model provider:
//
//   src/lib/llm.js        the transport (kill switch, timeout, cost)
//   src/lib/llm-spend.js  meteredCall → llm_spend_log
//   src/lib/office/ai.js  governedCall → office_cost_ledger (tenant-scoped, budgeted)
//
// Comments are blanked before scanning, as in the repository's other source-reading tests.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const ALLOWED = new Set(['src/lib/llm.js', 'src/lib/llm-spend.js', 'src/lib/office/ai.js',
  // A test-harness stub that MATCHES the URL to fake a response; it makes no call.
  'scripts/check-legacy-procurement-sender-db.js',
]);
// OpenAI Images (no token usage): allowed only because every request is metered by meterImage;
// asserted below so a new unmetered fetch in this file fails.
const METERED_DIRECT = { 'src/lib/agents/linkedin-agent.js': /meterImage\(/g };

function* jsFiles(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') yield* jsFiles(p); } else if (e.name.endsWith('.js') && !e.name.endsWith('.test.js')) yield p;
  }
}
const strip = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  .replace(/(^|[^:])\/\/[^\n]*/g, (m, p) => p + ' '.repeat(m.length - p.length));

const RULES = [
  { name: 'imports callClaude from llm.js', re: /\{[^}]*\bcallClaude\b[^}]*\}\s*=\s*require\(['"][./]*(?:lib\/)?llm['"]\)/ },
  { name: 'calls llm.callClaude', re: /\b(?:llm|LLM)\.callClaude\s*\(/ },
  { name: 'calls a model provider URL', re: /api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com/ },
];

test('no source file outside the metered chokepoints can reach a model provider', () => {
  const offenders = [];
  for (const dirName of ['src', 'scripts']) {
    const dir = path.join(ROOT, dirName);
    if (!fs.existsSync(dir)) continue;
    for (const f of jsFiles(dir)) {
      const rel = path.relative(ROOT, f).split(path.sep).join('/');
      if (ALLOWED.has(rel)) continue;
      if (METERED_DIRECT[rel]) {
        const src0 = strip(fs.readFileSync(f, 'utf8'));
        const calls = (src0.match(/fetch\(\s*(?:url|'https:\/\/api\.openai\.com)/g) || []).length;
        const meters = (src0.match(METERED_DIRECT[rel]) || []).length - 1; // minus the definition
        if (meters < calls) offenders.push(`${rel}: ${calls} provider request(s), ${meters} metered`);
        continue;
      }
      const src = strip(fs.readFileSync(f, 'utf8'));
      for (const r of RULES) if (r.re.test(src)) offenders.push(`${rel}: ${r.name}`);
    }
  }
  const server = strip(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'));
  for (const r of RULES) if (r.re.test(server)) offenders.push(`server.js: ${r.name}`);
  assert.deepEqual(offenders, [], `unmetered model calls:\n  ${offenders.join('\n  ')}\nRoute them through meteredCall (src/lib/llm-spend.js).`);
});

test('the guard itself catches a bypass (checked against a synthetic source)', () => {
  const bad = "const { callClaude } = require('../llm');\nawait fetch('https://api.anthropic.com/v1/messages')";
  assert.ok(RULES[0].re.test(strip(bad)));
  assert.ok(RULES[2].re.test(strip(bad)));
  assert.ok(!RULES[0].re.test(strip("const { meteredCall } = require('../llm-spend');")));
});
