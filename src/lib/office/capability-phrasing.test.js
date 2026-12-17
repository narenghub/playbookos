// node --test src/lib/office/capability-phrasing.test.js
//
// ── NO MODULE MAY STATE WHAT ABIOZEN IS, HAS OR CANNOT DO ────────────────────
//
// Owner instruction, 2026-12-01: "Do not hard-code current unverified capabilities as permanent
// business exclusions. Maintain evidence-backed, updateable capability and eligibility profiles."
//
// opportunity-relevance.js was refactored to satisfy that — nothing in it knows what Abiozen holds,
// it is told — and opportunity-relevance.test.js asserts its bar text contains no such claim.
//
// On 2026-12-02 the identical sentence was found next door, in fulfillment-feasibility.js, reaching
// the board as a feasibility blocker:
//
//   "the notice references cGMP and Abiozen holds NO verified certification or accreditation of any kind"
//
// The refactor fixed the place the defect was looked for. One module's test cannot speak for its
// neighbour, and nothing stopped the next one.
//
// ── WHY A SWEEP AND NOT A THIRD FIX ─────────────────────────────────────────
//
// Same reason as pg-harness-discipline.test.js and departed-authority.test.js: the defect was found
// by grepping for a phrase across files nobody had a list of. Fixing the two known instances fixes
// today. This fails the build instead, so a third module cannot reintroduce it.
//
// WHAT IS BANNED is a claim about the COMPANY stated as settled fact in text a human will read.
// WHAT IS FINE is a statement about the RECORD — "no verified certification is on record" — which is
// true, is what these modules actually know, and stops being true the moment evidence is recorded.
// That difference is the whole of the owner's instruction.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const HERE = __dirname;

// A claim about the company, as opposed to a claim about the registry.
const FORBIDDEN = [
  /Abiozen (?:holds|has|does not|cannot|operates|is not|lacks)/i,
  /\b(?:we|our) (?:hold|have|do not|cannot|operate|lack)\b/i,
  /operates no \w+/i,
];

// A line is only interesting if it could reach a person: it has to carry a string or template
// literal. Prose in a comment explaining the rule is not a claim the board renders — and banning it
// would mean this very file could not describe what it bans.
const carriesText = (line) => /['"`]/.test(line);

// A comment is a comment wherever it lives. `--` matters because this repository keeps long SQL
// comments INSIDE template literals of DDL, so `-- found it by trying to record a truthful "we do
// not hold a DEA registration"` is prose explaining the rule, sitting in a string, and flagging it
// would mean the schema cannot document the very distinction this file enforces.
const isComment = (line) => /^\s*(\/\/|\*|\/\*|--)/.test(line.trim());

// Text that explains what a KIND OF EVIDENCE does or does not establish is not a claim about the
// company. "it says we advertised a molecule, not that we hold it" is the definition of
// `catalog_listing` — the very rule that keeps an indicative listing from reading as proof — and
// banning it would ban stating the rule.
const explainsEvidence = (line) => /\bnot that we (?:hold|have)\b/i.test(line);

function offendingLines(src) {
  const out = [];
  src.split('\n').forEach((line, i) => {
    if (isComment(line) || !carriesText(line) || explainsEvidence(line)) return;
    for (const re of FORBIDDEN) {
      if (re.test(line)) { out.push(`${i + 1}: ${line.trim().slice(0, 140)}`); break; }
    }
  });
  return out;
}

test('no office module states a company capability as settled fact in rendered text', () => {
  const files = fs.readdirSync(HERE)
    .filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'));
  assert.ok(files.length > 20, `expected to sweep the office modules, found ${files.length}`);

  const findings = [];
  for (const f of files) {
    const hits = offendingLines(fs.readFileSync(path.join(HERE, f), 'utf8'));
    for (const h of hits) findings.push(`${f}  ${h}`);
  }

  assert.deepStrictEqual(findings, [],
    'these lines state what Abiozen is or has, in text a person reads. Say what the RECORD shows '
    + 'instead — "no verified certification is on record" — so the statement is true and stops being '
    + `true when evidence is recorded:\n  ${findings.join('\n  ')}`);
});

// ── NEGATIVE CONTROLS ───────────────────────────────────────────────────────
//
// A scanner only ever run against a clean tree is a scanner nobody has seen say no. These run the
// predicate against PLANTED source rather than the repository.
test('the sweep catches the exact sentence that was shipped', () => {
  const planted = 'set(\'required_certifications\', \'blocked\',\n'
    + '  `the notice references ${certText[0]} and Abiozen holds NO verified certification or accreditation of any kind`);';
  assert.notDeepStrictEqual(offendingLines(planted), [], 'the sweep missed the sentence it exists for');
});

test('the sweep catches first-person variants and bare facility claims', () => {
  assert.notDeepStrictEqual(offendingLines('const t = "we do not hold ISO 17025";'), []);
  assert.notDeepStrictEqual(offendingLines('const t = `Abiozen does not manufacture finished dosage`;'), []);
  assert.notDeepStrictEqual(offendingLines('const t = "performed in a facility; operates no laboratory";'), []);
});

test('the sweep does NOT flag statements about the record', () => {
  assert.deepStrictEqual(offendingLines('set(\'x\',\'blocked\',`no verified certification or accreditation is on record`);'), []);
  assert.deepStrictEqual(offendingLines('const t = "the registry is empty so none could be met if one appears";'), []);
  assert.deepStrictEqual(offendingLines('const t = `${cred} is required by this notice`;'), []);
});

test('the sweep does NOT flag prose in comments', () => {
  assert.deepStrictEqual(offendingLines('// Abiozen holds ISO 9001 and ISO/IEC 27001 and does NOT hold 17025.'), []);
  assert.deepStrictEqual(offendingLines('  * Abiozen does not operate a laboratory, which is why this is told rather than known.'), []);
});

// Without this, a file could satisfy the sweep by containing no strings at all, and the sweep would
// report clean on a module it never meaningfully examined.
test('the sweep only considers lines that could reach a person', () => {
  assert.deepStrictEqual(offendingLines('if (abiozenHolds === false) return;'), [],
    'a code identifier is not rendered text');
});

// The two exemptions above are exemptions, not holes. Each gets a control proving it still catches
// the real thing in the same shape it excuses.
test('the SQL-comment exemption does not excuse a real claim in DDL', () => {
  assert.deepStrictEqual(
    offendingLines('     -- we do not hold a DEA registration, which is why this is told rather than known'), [],
    'a SQL comment explaining the rule must be allowed');
  assert.notDeepStrictEqual(
    offendingLines("     RAISE EXCEPTION 'Abiozen does not hold the required licence';"), [],
    'a real claim inside DDL must still be caught');
});

test('the evidence-explanation exemption does not excuse a real claim', () => {
  assert.deepStrictEqual(
    offendingLines("'A catalogue listing — it says we advertised a molecule, not that we hold it',"), []);
  assert.notDeepStrictEqual(
    offendingLines("'we do not hold it, so the bid is barred',"), [],
    'a bare claim must still be caught');
});
