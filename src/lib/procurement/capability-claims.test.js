// node --test src/lib/procurement/capability-claims.test.js
//
// ── A CERTIFICATION IS A CLAIM, AND CLAIMS DRIFT ────────────────────────────
//
// Owner directive 2026-12-02 item 9: "ISO 9001 and ISO 27001 must not be marked verified without
// certificate evidence. ISO 17025 is a strategic laboratory accreditation target, not a currently
// held accreditation. Environmental radiochemistry and proficiency program participation require
// separate feasibility verification."
//
// Standing instruction, same owner: "Never fabricate company capabilities, certifications,
// eligibility or supplier commitments."
//
// The database already makes the first sentence unbreakable — verified_capabilities carries a
// CHECK that puts `verification_status = 'verified'` out of reach without an evidence source, a
// verifier, a verified_at, an approval id and a valid_from. That constraint is asserted below
// rather than trusted, because it is the load-bearing one.
//
// WHAT A CONSTRAINT CANNOT DO is stop prose. A capability statement, an email footer or a proposal
// template can say "ISO 17025 accredited" with no row anywhere, and nothing refuses it. These
// tests read the source the way a reader would, and they exist because the drift they look for has
// a known direction: toward sounding more qualified than the evidence supports.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..', '..');

/** Every .js under src/ and scripts/, and every .md under docs/federal/. */
function sources() {
  const out = [];
  const walk = (dir, ext) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, ext); continue; }
      if (e.name.endsWith(ext)) out.push(p);
    }
  };
  walk(path.join(ROOT, 'src'), '.js');
  walk(path.join(ROOT, 'scripts'), '.js');
  const docs = path.join(ROOT, 'docs', 'federal');
  if (fs.existsSync(docs)) walk(docs, '.md');
  return out;
}

/** Lines of `file`, with this test file itself excluded by the caller. */
const linesOf = (f) => fs.readFileSync(f, 'utf8').split('\n');

// ── 1. THE CONSTRAINT THAT DOES THE REAL WORK ───────────────────────────────

test('verified is unreachable without evidence, a verifier, an approval and a validity date', () => {
  const { DDL } = require('../connectors/schema');
  const ddl = DDL.find((s) => /CREATE TABLE IF NOT EXISTS verified_capabilities\b/.test(s));
  assert.ok(ddl, 'verified_capabilities is not created by the connector schema any more');

  const m = ddl.match(/verified_capabilities_verified_requires_evidence[\s\S]*?\n\s*CONSTRAINT/);
  const body = m ? m[0] : '';
  assert.ok(body, 'the evidence constraint is gone — item 9 rests on it');
  for (const field of ['evidence_source', 'verified_at', 'verified_by', 'approval_id', 'valid_from']) {
    assert.ok(body.includes(field),
      `${field} dropped out of the evidence constraint, so 'verified' can now be set without it`);
  }
});

test("'verified' is one of the statuses, so the constraint is not guarding a dead value", () => {
  const { DDL } = require('../connectors/schema');
  const ddl = DDL.find((s) => /CREATE TABLE IF NOT EXISTS verified_capabilities\b/.test(s));
  assert.match(ddl, /verification_status IN \([^)]*'verified'[^)]*\)/);
  assert.match(ddl, /verification_status IN \([^)]*'planned'[^)]*\)/,
    "'planned' must exist, or a laboratory being built has nowhere to be recorded but 'verified'");
});

// ── 2. THE PROSE ────────────────────────────────────────────────────────────

// ── THE SCANNER, AS A PURE FUNCTION SO IT CAN BE TESTED ON PLANTED TEXT ─────
//
// The first version of this flagged five lines and all five were right: a comment QUOTING
// `"We hold ISO 17025"` to explain why that sentence answers nothing, a general remark that a lab
// can be accredited and still lack a method, and a fixture whose evidence reads "Abiozen holds no
// ISO/IEC 17025 accreditation".
//
// That is the failure mode this whole file is meant to avoid. A scanner that cries wolf is deleted
// by the first person it obstructs, and then nothing is watching at all. So:
//
//   - quoted text is stripped, because a quotation is a mention and not an assertion;
//   - a negation anywhere between the subject and the standard clears the line;
//   - the subject must be US. "A lab can be ISO 17025 accredited" is a true sentence about labs.
const NEGATIONS = /\b(?:no|not|never|without|lacks?|absent|refus\w*|outside|neither|nor)\b/i;

// A subject that is not us, appearing between "Abiozen" and the verb, means the sentence is about
// THEM. "Abiozen's real position makes that concrete: the partner manufacturer holds ISO 17025"
// names Abiozen and asserts nothing about Abiozen — and is in fact the honest sentence this whole
// file wants people to write.
const THIRD_PARTY = /\b(?:partner|manufacturer|offeror|contractor|supplier|vendor|subcontractor|laborator(?:y|ies)|lab|they|competitor|bidder|CRO)\b/i;

function stripQuoted(line) {
  return line.replace(/"[^"]*"/g, ' ').replace(/'[^']*'/g, ' ').replace(/`[^`]*`/g, ' ');
}

/** Does this line ASSERT that we hold ISO 17025? */
function assertsIso17025(rawLine) {
  const line = stripQuoted(rawLine);
  const re = /\b(we|abiozen)\b([^.\n]{0,70}?)\b(hold|holds|have|has|is|are|maintains?)\b([^.\n]{0,45}?)\bISO[\/ ]?(?:IEC[\/ ]?)?17025/i;
  const m = line.match(re);
  if (!m) return false;
  // Negated between the subject and the standard: the sentence says the opposite.
  if (NEGATIONS.test(m[2] + m[4])) return false;
  // A different subject took over before the verb: the sentence is about them.
  if (THIRD_PARTY.test(m[2])) return false;
  return true;
}

test('nothing claims Abiozen holds or is accredited to ISO 17025', () => {
  const hits = [];
  for (const f of sources()) {
    if (f.endsWith('capability-claims.test.js')) continue;
    linesOf(f).forEach((line, i) => {
      if (assertsIso17025(line)) hits.push(`${path.relative(ROOT, f)}:${i + 1}  ${line.trim().slice(0, 110)}`);
    });
  }
  assert.deepStrictEqual(hits, [],
    'ISO 17025 is a strategic target. These lines assert it as held:\n' + hits.join('\n'));
});

test('the scanner can see an assertion, and leaves the honest forms alone', () => {
  // A regex that matches nothing passes this file forever, so it is run against planted text in
  // both directions. The "must not flag" list is taken from the five real lines the first version
  // got wrong — they are the regression, not hypotheticals.
  const mustFlag = [
    'Abiozen is ISO 17025 accredited across environmental radiochemistry.',
    'We hold ISO/IEC 17025 for the named methods.',
    'Abiozen maintains ISO 17025 accreditation for radiochemistry.',
  ];
  for (const line of mustFlag) assert.ok(assertsIso17025(line), `the scanner failed to flag: ${line}`);

  const mustNotFlag = [
    'Abiozen does NOT hold ISO/IEC 17025, GLP or GCP.',
    'evidence_source: \'Abiozen holds no ISO/IEC 17025 accreditation (fixture demonstration).\'',
    '// how "we have ISO 17025" becomes an answer to a question it does not answer.',
    '//   3. SCOPE. An accreditation covers NAMED METHODS. "We hold ISO 17025" is not an answer to "are',
    '-- A lab can be ISO 17025 accredited and have this particular method outside its scope.',
    'the solicitation requires the offeror to hold ISO/IEC 17025',
    'ISO 17025 is a strategic accreditation target for the planned laboratory',
    'A partner manufacturer holds ISO 17025; they are the responsible entity.',
    "// Abiozen's real position makes that concrete: the partner manufacturer holds ISO 17025 and",
  ];
  for (const line of mustNotFlag) assert.ok(!assertsIso17025(line), `the scanner wrongly flagged: ${line}`);
});

test('environmental radiochemistry and proficiency programmes are never claimed as capabilities', () => {
  // Not "not claimed as held" — not claimed at ANY status. "Planned" would assert a decision
  // nobody has made, and the owner asked for feasibility verification, which is the step before
  // a plan rather than a step inside one.
  const claim = /\b(?:we|Abiozen)\b[^.\n]{0,50}\b(?:perform|provide|offer|participate in|enrolled in)\b[^.\n]{0,60}\b(?:radiochemistry|proficiency (?:test|program|programme))/i;
  const hits = [];
  for (const f of sources()) {
    if (f.endsWith('capability-claims.test.js')) continue;
    linesOf(f).forEach((line, i) => {
      if (claim.test(line)) hits.push(`${path.relative(ROOT, f)}:${i + 1}  ${line.trim().slice(0, 110)}`);
    });
  }
  assert.deepStrictEqual(hits, [],
    'these assert radiochemistry or proficiency participation:\n' + hits.join('\n'));
});

test('where ISO 9001 or 27001 is asserted, the certificate evidence exists somewhere in the repo', () => {
  // The owner's rule is about EVIDENCE, not about silence: these two are genuinely held, and the
  // certificates are on file. This asserts the evidence is written down, so a future reader can
  // check the claim rather than inherit it.
  const all = sources().map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  assert.ok(/300626010114/.test(all), 'the ISO 9001 certificate number is no longer recorded anywhere');
  assert.ok(/300626050115/.test(all), 'the ISO/IEC 27001 certificate number is no longer recorded anywhere');
  assert.ok(/ARS Assessment/i.test(all), 'the issuing body is no longer recorded');
});
