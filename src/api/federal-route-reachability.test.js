// node --test src/api/federal-route-reachability.test.js
//
// ── A ROUTE WITH NO DOOR IS NOT A FEATURE ───────────────────────────────────
//
// Owner directive 2026-12-02 item 3: "I must be able to operate the entire workflow through the
// dashboard rather than through console scripts."
//
// The thing that made that necessary was not missing code. The schema, the decision logic and the
// console scripts were all finished; what did not exist was a way for a person to reach them. So
// the failure mode worth guarding is not "the route is broken" — it is "the route is perfect and
// nothing can call it", which no test of the route itself can see.
//
// Two instances of it were introduced while writing this very feature and caught by measuring
// rather than by anything failing:
//
//   · POST /federal/proposals/:id/close had no button. Withdrawing a proposal assembled against a
//     misread requirement meant using curl.
//   · The capabilities tab filtered activeCapabilities() for verification_status === 'pending',
//     and that function is `WHERE verification_status = 'verified'`. The filter could never match,
//     the Pending section was always empty, and POST /federal/capabilities/:id/activate was
//     unreachable — a person could propose a capability and then have no way to activate it.
//
// ── WHAT THIS CAN AND CANNOT PROVE ──────────────────────────────────────────
//
// It is static: it reads the router's declarations and the page's call sites and matches them. It
// proves every route HAS a caller, and it cannot prove the caller sends the right body or that a
// human can find the button. That remains a browser click-through.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROUTES_FILE = path.join(__dirname, 'federal-workflow.routes.js');
const SPA_FILE = path.join(__dirname, '..', '..', 'public', 'index.html');

const routerSrc = fs.readFileSync(ROUTES_FILE, 'utf8');
const spaSrc = fs.readFileSync(SPA_FILE, 'utf8');

/** Every path this router declares, as METHOD + path. */
const declared = [...routerSrc.matchAll(/^router\.(get|post|patch|put|delete)\('(\/federal\/[^']*)'/gm)]
  .map((m) => ({ method: m[1].toUpperCase(), path: m[2] }));

/**
 * The literal path fragments the page passes to API().
 *
 * The SPA builds a parameterised path by concatenation — `'/federal/proposals/' +
 * encodeURIComponent(id) + '/approve'` — so a declaration with `:id` is matched by its head
 * fragment plus its tail fragment, rather than by a single literal.
 */
const apiHeads = [...spaSrc.matchAll(/API\('(\/federal\/[^']*)'/g)].map((m) => m[1]);
const apiTails = [...spaSrc.matchAll(/encodeURIComponent\([^)]*\)\s*\+\s*'([^']+)'/g)].map((m) => m[1]);

const reachable = (r) => {
  const parts = r.path.split('/:id');
  if (parts.length === 1) return apiHeads.includes(r.path);
  const head = `${parts[0]}/`;
  const tail = parts[1] || '';
  return apiHeads.includes(head) && (tail === '' || apiTails.includes(tail));
};

test('the router declares the routes this test expects to find', () => {
  // A matcher that silently stops finding anything would pass every assertion below. The count is
  // deliberately a lower bound rather than an exact number, so adding a route does not fail this.
  assert.ok(declared.length >= 15,
    `only ${declared.length} federal routes were parsed — the matcher has stopped working`);
  assert.ok(apiHeads.length > 5, 'no API() call sites were found in the SPA');
});

test('EVERY FEDERAL ROUTE IS REACHED BY THE PAGE', () => {
  const orphans = declared.filter((r) => !reachable(r)).map((r) => `${r.method} ${r.path}`);
  assert.deepStrictEqual(orphans, [],
    'these routes exist and nothing in the dashboard can call them, which is the exact condition '
    + `the Federal Workflow page was built to fix:\n  ${orphans.join('\n  ')}`);
});

test('the page does not call a federal route that does not exist', () => {
  // The other direction, and the one that produces a 404 in front of a person. A path the page
  // builds must be declared.
  const declaredHeads = new Set();
  for (const r of declared) {
    const parts = r.path.split('/:id');
    declaredHeads.add(parts.length === 1 ? r.path : `${parts[0]}/`);
  }
  const unknown = apiHeads.filter((h) => !declaredHeads.has(h));
  assert.deepStrictEqual(unknown, [],
    `the page calls these paths and the router declares none of them:\n  ${unknown.join('\n  ')}`);
});

test('every onclick handler the page names is reachable from the global scope', () => {
  // Annex B hoists a plain `function` out of a block but NOT an `async function`, so a
  // block-scoped async handler throws ReferenceError on click and does nothing visible. This
  // repository lost a production page to that class of mistake; the rule is in CLAUDE.md.
  const fwBlock = spaSrc.slice(spaSrc.indexOf('window.federalWorkflowPage'));
  const called = new Set([...fwBlock.matchAll(/onclick="(fw[A-Za-z]*)\(/g)].map((m) => m[1]));
  const assigned = new Set([...fwBlock.matchAll(/window\.(fw[A-Za-z]*)\s*=/g)].map((m) => m[1]));
  assert.ok(called.size > 10, `only ${called.size} onclick targets found — the matcher has broken`);
  const missing = [...called].filter((n) => !assigned.has(n));
  assert.deepStrictEqual(missing, [],
    `these are named in an onclick and never assigned to window, so clicking them throws:\n  ${missing.join('\n  ')}`);
});

test('the workflow page reads every top-level field its routes return', () => {
  // The capabilities bug in miniature: the page read a field the route did not send, and the
  // symptom was an empty section rather than an error. Asserted for the one field that defect
  // turned on, because a general version would need the routes executed.
  assert.match(routerSrc, /pending: pending\.rows/,
    'the capabilities route must return pending rows; filtering the verified list for them can '
    + 'never match');
  assert.match(spaSrc, /var pending = c\.pending \|\| \[\]/,
    'the page must read pending from its own field, not by filtering the active list');
});

test('NO ROUTE IN THIS ROUTER LOOKS LIKE IT TRANSMITS A BID', () => {
  // Structural, and checked here as well as in bid-workflow because this file is where an
  // outbound call would actually be written.
  assert.ok(!/\bfetch\(|\baxios\b|https?\.request\(/.test(routerSrc),
    'the federal workflow router contains an outbound HTTP client, which is a submission path');
  const sendy = declared.filter((r) => /\/(send|transmit|submit-to|dispatch)\b/.test(r.path));
  assert.deepStrictEqual(sendy, [], 'a route path reads as transmitting something');
});
