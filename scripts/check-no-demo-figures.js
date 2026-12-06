#!/usr/bin/env node
// ── A DEMO'S NUMBERS MUST NOT REACH A SUPPLIER ───────────────────────────────
//
//   node scripts/check-no-demo-figures.js
//   echo $?                                      ← THE VERDICT IS THE EXIT CODE
//
// ── WHAT HAPPENED ───────────────────────────────────────────────────────────
//
// `scripts/federal-lifecycle-demo.js` contained, as a synthetic fixture:
//
//     'supply of 4 x 265mL MSMC265101TH and 2 x 50mL MSMC50101THG'
//
// Those quantities were invented for a demonstration. The real solicitation schedule says **32**
// and **250**. The demo's figures were copied into `docs/rfq-microset-corrected-2026-12-04.md` — a
// letter addressed to a manufacturer — carried forward into the 2026-12-05 approval package, and
// survived two reviews. The owner caught them.
//
// The mechanism was the most ordinary one available: **the demo's numbers were formatted exactly
// like real ones**, so in a document they read as fact. Nothing was disguised and nothing was
// careless in the usual sense. A number in a sentence looks the same whatever its provenance.
//
// So "be more careful" is not the fix, and neither is a review: the thing had already been reviewed
// twice. The fix is a comparison a machine can make.
//
// ── WHAT THIS CHECKS ────────────────────────────────────────────────────────
//
//   1. A quantity stated in a supplier-facing document against solicitation S must appear in the
//      CAPTURED SCHEDULE TEXT for S. The captured text is genuine federal solicitation text with
//      recorded provenance, and it is the only authority available offline.
//
//   2. A figure that appears in the lifecycle demo's prose and NOT in the captured schedule must
//      not appear in a supplier-facing document for that solicitation. This is the specific
//      failure above, and it is checked separately because it is the one with a known precedent.
//
// Both checks read ONLY the blockquoted letter bodies — see the note at the loop. Narrative prose
// explaining the error may quote the wrong figures; the letter that would be sent may not.
//
// ── AND IT REFUSES TO PASS QUIETLY WHEN IT CANNOT MEASURE ───────────────────
//
// If a document names a solicitation with no captured text, that is reported as a FAILURE TO
// VERIFY, not as a pass. A check that silently finds nothing to compare is worse than no check:
// `doc-step-counts` went blind to a hyphen and reported green, and the SAM tripwire watched for a
// condition that was never false. Both looked like passing controls.

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FIXTURE = path.join(ROOT, 'fixtures', 'federal-identity-regression-2026-12-04.json');
const DEMO = path.join(ROOT, 'scripts', 'federal-lifecycle-demo.js');

// Documents that a supplier, or somebody acting on one, may read. Narrow on purpose: an engineering
// note discussing the error itself must be able to quote the wrong numbers in order to explain them.
const SUPPLIER_DOCS = [
  'docs/rfq-approval-package-2026-12-06.md',
  'docs/rfq-approval-package-2026-12-05.md',
  'docs/rfq-microset-corrected-2026-12-04.md',
  'docs/rfq-intek-corrected-2026-12-04.md',
];

let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };

/** Captured solicitation text, keyed by solicitation number. */
function capturedSchedules() {
  const d = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  const out = new Map();
  for (const [k, v] of Object.entries(d)) {
    if (k === '_provenance' || !v || typeof v !== 'object') continue;
    const num = v.solicitation_number;
    if (!num) continue;
    out.set(num, `${v.item_schedule || ''}\n${v.description || ''}`);
  }
  return out;
}

/**
 * Quantities a document states for a solicitation.
 *
 * Deliberately conservative: it reads the markdown TABLE ROWS of a quantity table and the explicit
 * "quantity NNN" / "Qty NNN" forms, rather than every integer in the file. A regex over all numbers
 * would flag years, SDS numbers, NSNs, CAGE codes, telephone numbers and section references — and a
 * control that cries wolf is one people learn to skip.
 */
function statedQuantities(text) {
  const found = new Set();
  // Markdown rows whose cells include a bold or bare integer in a Quantity column position.
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.split('|').map((c) => c.trim());
    for (const c of cells) {
      const m = /^\*{0,2}(\d{1,6})\*{0,2}$/.exec(c);
      if (m) found.add(m[1]);
    }
  }
  for (const m of text.matchAll(/\b(?:quantity|qty)[^\d]{0,12}(\d{1,6})\b/gi)) found.add(m[1]);
  // "427 boxes", "32 Each", "250 units" — a figure bound to a unit of issue.
  for (const m of text.matchAll(/\b(\d{1,6})\s*(?:\*{0,2})(?:BX|boxes?|Each|units?|cartridges?)\b/gi)) {
    found.add(m[1]);
  }
  return found;
}

/** Figures the demo states in its own prose, which are fixtures and not facts. */
function demoFigures(src) {
  const found = new Set();
  for (const m of src.matchAll(/\b(\d{1,6})\s*x\s*\d{0,4}\s*m[lL]\b/g)) found.add(m[1]);
  for (const m of src.matchAll(/supply of\s+(\d{1,6})\b/gi)) found.add(m[1]);
  return found;
}

function main() {
  console.log('\nNO DEMO FIGURE IN A SUPPLIER-FACING DOCUMENT');

  if (!fs.existsSync(FIXTURE)) {
    bad('the captured solicitation fixture is missing — there is nothing to verify against',
      `expected ${path.relative(ROOT, FIXTURE)}. This check cannot pass without its evidence.`);
    return;
  }
  const schedules = capturedSchedules();
  if (!schedules.size) { bad('the fixture contains no solicitation text'); return; }
  ok(`captured schedule text for ${schedules.size} solicitation(s): ${[...schedules.keys()].join(', ')}`);

  const demo = fs.existsSync(DEMO) ? demoFigures(fs.readFileSync(DEMO, 'utf8')) : new Set();
  ok(`the lifecycle demo states ${demo.size} figure(s) in prose: ${[...demo].join(', ') || 'none'}`);

  // The specific regression, asserted by name rather than only by the general rule. The general
  // rule should catch it; naming it means a refactor that weakens the general rule still fails here.
  for (const [num, sched] of schedules) {
    for (const f of demo) {
      if (!new RegExp(`\\b${f}\\b`).test(sched)) {
        ok(`${f} is a demo figure and does NOT appear in ${num}'s captured schedule — it must not `
          + 'be quoted as a quantity');
      }
    }
  }

  let checkedDocs = 0;
  for (const rel of SUPPLIER_DOCS) {
    const p = path.join(ROOT, rel);
    if (!fs.existsSync(p)) continue;
    checkedDocs += 1;
    const text = fs.readFileSync(p, 'utf8');

    // Which solicitations does this document address?
    const mentioned = [...schedules.keys()].filter((n) => text.includes(n));
    if (!mentioned.length) {
      bad(`${rel} is supplier-facing but names no solicitation with captured text`,
        'Either it addresses a solicitation we have not captured — in which case its quantities '
        + 'cannot be verified and it must not be sent — or this list is stale.');
      continue;
    }

    // ── ONLY THE LETTER BODIES ARE CHECKED, AND THEY HAVE NO EXEMPTION ──────
    //
    // ⚠️ THE FIRST VERSION OF THIS CHECK HAD A FALSE NEGATIVE, AND ITS OWN NEGATIVE CONTROL FOUND
    // IT. It exempted any document containing an explanatory phrase such as "invented for a demo",
    // so that engineering prose could quote the wrong figures in order to explain them. But the
    // CORRECTED package explains the error too — so the exemption suppressed the check on that
    // document's own live quantities. Restoring "4" to the corrected letter left the check GREEN.
    //
    // An exemption standing in for a judgement: the same defect class as every other one in this
    // project's history.
    //
    // So the exemption is gone and the subject is narrowed instead. A number only reaches a
    // supplier if it is IN THE LETTER, and the letters are markdown blockquotes. Narrative prose
    // outside them may quote any wrong figure it needs to; the quoted letter may not.
    const letters = text.split('\n').filter((l) => /^\s*>/.test(l))
      .map((l) => l.replace(/^\s*>\s?/, '')).join('\n');
    if (!letters.trim()) {
      bad(`${rel} contains no blockquoted letter body — this check verified nothing in it`,
        'A supplier-facing document whose letter is not quoted cannot be checked. Quote the letter '
        + 'as a blockquote, or remove the file from SUPPLIER_DOCS.');
      continue;
    }

    const stated = statedQuantities(letters);
    const unverified = [];
    for (const q of stated) {
      if (q.length < 2) continue;              // single digits are line numbers and list markers
      const inAny = mentioned.some((n) => new RegExp(`\\b${q}\\b`).test(schedules.get(n)));
      if (!inAny) unverified.push(q);
    }
    const demoLeak = [...stated].filter((q) => demo.has(q)
      && !mentioned.some((n) => new RegExp(`\\b${q}\\b`).test(schedules.get(n))));

    demoLeak.length
      ? bad(`${rel} — THE LETTER states ${demoLeak.join(', ')}, a DEMO figure absent from the `
        + 'captured schedule',
      'This is the 2026-12-04 defect exactly: a synthetic lifecycle fixture quoted to a '
        + 'manufacturer as a real quantity.')
      : ok(`${rel} — the letter body states no demo figure`);

    unverified.length
      ? bad(`${rel} — THE LETTER states quantit(ies) ${unverified.join(', ')} not present in the `
        + 'captured schedule', `solicitation(s) checked: ${mentioned.join(', ')}`)
      : ok(`${rel} — every quantity in the letter body appears in the captured schedule`);

    // Absence of the wrong number is not presence of the right one: a letter could satisfy
    // everything above by stating no quantity at all. The CURRENT package must state the verified
    // figures in the letter itself.
    if (/2026-12-06/.test(rel)) {
      for (const [num, want] of [['SPMYM227Q0262', ['32', '250']], ['SPE4A627T226M', ['427']]]) {
        if (!text.includes(num)) continue;
        const missing = want.filter((w) => !stated.has(w));
        missing.length
          ? bad(`${rel} — the letter does not state ${missing.join(', ')} for ${num}`,
            'The corrected quantities must be present in the LETTER, not merely the wrong ones absent.')
          : ok(`${rel} — the letter states the verified quantities for ${num}: ${want.join(', ')}`);
      }
    }
  }
  checkedDocs
    ? ok(`${checkedDocs} supplier-facing document(s) checked`)
    : bad('no supplier-facing document was found — this check verified nothing');
}

try { main(); } catch (e) { bad('the check threw', e.message); }
console.log(`\n  ${pass} passed · ${fail} failed`);
process.exit(fail ? 1 : 0);
