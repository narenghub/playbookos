'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { applyOneBrand, brandEnabled, REPLACEMENTS } = require('./brand');

const SHELL = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

function inlineScripts(html) {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
}

test('brand is off unless BRAND=one', () => {
  assert.equal(brandEnabled({}), false);
  assert.equal(brandEnabled({ BRAND: 'playnexa' }), false);
  assert.equal(brandEnabled({ BRAND: 'one' }), true);
});

test('every anchor exists exactly once in the real shell, and all are applied', () => {
  const r = applyOneBrand(SHELL);
  assert.deepEqual(r.problems, []);
  assert.equal(r.applied, true);
  assert.match(r.html, /<title>PLAYNEXA One<\/title>/);
  assert.equal(r.html.length - SHELL.length, REPLACEMENTS.reduce((n, [a, b]) => n + b.length - a.length, 0), 'nothing else changed');
});

test('the rebranded shell still parses: every inline script compiles', () => {
  const r = applyOneBrand(SHELL);
  const scripts = inlineScripts(r.html);
  assert.ok(scripts.length > 0);
  for (const code of scripts) assert.doesNotThrow(() => new vm.Script(code));
});

test('a missing or duplicated anchor rewrites nothing', () => {
  const missing = SHELL.replace('<title>PlayNexa</title>', '<title>Other</title>');
  assert.equal(applyOneBrand(missing).applied, false);
  assert.equal(applyOneBrand(missing).html, missing);
  const dup = SHELL.replace('</body>', '<title>PlayNexa</title></body>');
  assert.equal(applyOneBrand(dup).applied, false);
});

test('the approved wordmarks are applied and every referenced asset exists', () => {
  const r = applyOneBrand(SHELL);
  const refs = [...r.html.matchAll(/src="(\/brand\/[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(refs.sort(), ['/brand/playnexa-one-horizontal-dark.svg', '/brand/playnexa-one-stacked-light.svg']);
  for (const ref of refs) {
    const svg = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'public', ref), 'utf8');
    assert.match(svg, /^<svg[^>]+aria-label="PLAYNEXA One"/, ref);
    assert.ok(!/<text|<script|href=/i.test(svg), `${ref} is outlined paths only, no text, script or links`);
  }
  assert.ok(!r.html.includes('/img/playnexa-lockup.png'));
});
