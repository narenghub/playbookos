'use strict';
// Four products, four different counts — and a refusal when the scope is unknown.
//
// GolfNex, Favly, Linkabl and SiteNex all live in ONE prospects/outreach table
// (registry.js ENTITIES.prospect, product: 'row'). summary() filters by product
// only when a product is passed, and public/index.html never passed one — so all
// four cards rendered the SAME unscoped count: identical "31 contacted ·
// 3 not interested" over four different populations.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');

const SPA = fs.readFileSync(__dirname + '/../../../public/index.html', 'utf8');

test('the summary request carries &product= for a multi-product entity', () => {
  // The call now spans several lines, so matching to end-of-line (my first
  // version) captured only the opening fragment and failed on correct code.
  assert.match(SPA, /API\('\/outreach\/summary\?entity_type='/, 'the summary call site is gone');
  assert.match(SPA, /\(product \? '&product=' \+ encodeURIComponent\(product\) : ''\)/,
    'the summary request does not scope by product');
});

test('a multi-product entity with NO product asks for no summary at all', () => {
  assert.match(SPA, /const scoped = !OR_MULTI_PRODUCT\[entityType\] \|\| !!product;/,
    'the fail-closed guard is missing');
  assert.match(SPA, /OR_MULTI_PRODUCT = \{ prospect: true \}/,
    'prospect is not marked multi-product');
  // and the unscoped branch resolves null rather than issuing the global query
  assert.match(SPA, /: Promise\.resolve\(null\),/, 'the unscoped branch still queries');
});

test('the bar refuses to render an unscoped count instead of showing a global one', () => {
  assert.match(SPA, /if \(sum && sum\.unscoped\)/, 'orBar does not detect an unscoped summary');
  assert.ok(SPA.includes('total across every product'),
    'the unscoped notice does not explain what the number would have been');
  assert.ok(SPA.includes('Stage counts are not shown'),
    'the unscoped notice is missing');
});

test('summaries are keyed per product, so switching product cannot show stale counts', () => {
  assert.match(SPA, /const key = entityType \+ '\|' \+ \(product \|\| ''\);/,
    'the summary cache is not keyed by product');
  assert.match(SPA, /OR\.summary\[\(OR\.summaryKey \|\| \{\}\)\[entityType\] \|\| entityType\]/,
    'orBar does not read the product-keyed summary');
});

test('both prospect call sites pass a product', () => {
  const calls = SPA.match(/orLoad\('prospect',[^;]*/g) || [];
  assert.equal(calls.length, 2, `expected 2 prospect call sites, found ${calls.length}`);
  assert.ok(calls.every(c => /,\s*(f\.product|'sitenex')\s*\)/.test(c)),
    'a prospect list still loads outreach without naming its product: ' + calls.join(' | '));
});

test('the server-side filter it relies on is still there', () => {
  const idx = fs.readFileSync(__dirname + '/index.js', 'utf8');
  assert.match(idx, /if \(product\) \{ extra = ` AND o\.product = \$\$\{params\.length \+ 1\}`/,
    'summary() no longer filters by product, so scoping the request achieves nothing');
});
