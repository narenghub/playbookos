#!/usr/bin/env node
/*
 * report-business-scope.js — every RELEVANT opportunity, judged against Abiozen's stated business.
 *
 *   node scripts/report-business-scope.js
 *   node scripts/report-business-scope.js --all          # include MARGINAL and INELIGIBLE too
 *   node scripts/report-business-scope.js --csv          # one row per opportunity, for a spreadsheet
 *
 * READ ONLY. One SELECT, nothing written anywhere.
 *
 * ── WHAT THIS ANSWERS THAT THE RELEVANCE SCORE DOES NOT ────────────────────
 *
 * Owner directive 2026-12-02: "Review all 29 currently relevant opportunities against ABIOZEN's
 * actual business scope. Show which ones involve research chemicals, APIs, intermediates, stable
 * isotopes, custom synthesis, analytical services or qualified CRO partnerships. Prioritize
 * genuine commercial opportunities rather than increasing the number of records."
 *
 * The relevance engine answers "does this look like our field". It scores PSC AN — R&D — at 70,
 * the highest base in its table, and it is right to: R&D in our therapeutic area is our field.
 *
 * But an ARPA-H Innovative Solutions Opening is a RESEARCH FUNDING instrument. Winning it means
 * performing funded research under a cooperative agreement. It is not a purchase order for a
 * molecule. Both can be worth pursuing; they are not the same decision, they are not won the same
 * way, and one of them is not a sale. Counting them together is how a board shows thirty
 * opportunities and no revenue.
 *
 * So this reports the two facts side by side, and sorts by the one the owner asked for.
 *
 * Exit status: 0 when a report was produced, 1 when the board could not be read. A zero exit says
 * the report ran — never that any opportunity is worth bidding.
 */
'use strict';

require('dotenv').config();

const { query } = require('../src/lib/db');
const { assessRelevance } = require('../src/lib/office/opportunity-relevance');
const { classifyScope, triage, CATEGORIES } = require('../src/lib/office/business-scope');

const argv = process.argv.slice(2);
const ALL = argv.includes('--all');
const CSV = argv.includes('--csv');

const log = (s) => process.stdout.write(`${s}\n`);
const bar = (c = '─') => c.repeat(94);
const clip = (s, n) => (String(s || '').length > n ? `${String(s).slice(0, n - 1)}…` : String(s || ''));
const csvCell = (s) => `"${String(s == null ? '' : s).replace(/"/g, '""')}"`;

function due(o) {
  return o.response_deadline ? new Date(o.response_deadline).toISOString().slice(0, 10) : 'no date';
}

function section(title, rows, note) {
  log(`\n${bar('━')}`);
  log(`${title}  —  ${rows.length}`);
  if (note) log(note);
  log(bar('━'));
  if (!rows.length) { log('  (none)'); return; }
  for (const { o, a, scope } of rows) {
    log(`\n  ${clip(o.title, 86)}`);
    log(`    ${o.solicitation_number}  ·  ${clip(o.agency, 44)}`);
    log(`    PSC ${o.psc_code || '—'}  NAICS ${o.naics_code || '—'}  closes ${due(o)}  `
      + `·  relevance ${a.score} ${a.verdict}  ·  ${scope.commercial_character}`);
    if (scope.category_labels.length) {
      log(`    scope: ${scope.category_labels.join(' · ')}`);
    } else {
      log('    scope: NO named category matched in the text');
    }
    if (scope.needs_notice) {
      log('    → a materials supply code with nothing readable. PULL THE NOTICE: this is where a '
        + 'genuine chemical purchase hides.');
    }
    if (scope.text_was_thin) {
      // Said explicitly every time. "No category matched" and "there was almost nothing to match
      // against" are different answers, and only the second one tells a reader to fetch the notice
      // before judging it.
      log('    ⚠ the stored solicitation text is thin — fetch the notice before judging this one');
    }
  }
}

async function main() {
  const r = await query(
    `SELECT solicitation_number, title, agency, naics_code, psc_code, description,
            response_deadline, status, notice_type
       FROM federal_opportunities
      WHERE is_current
      ORDER BY response_deadline NULLS LAST`);

  const scored = r.rows.map((o) => {
    const a = assessRelevance(o);
    const scope = classifyScope({
      title: o.title, text: o.description, psc: o.psc_code, naics: o.naics_code,
      noticeType: o.notice_type,
    });
    return { o, a, scope };
  });

  const considered = ALL ? scored : scored.filter((s) => s.a.verdict === 'RELEVANT');

  if (CSV) {
    log(['solicitation_number', 'title', 'agency', 'psc', 'naics', 'closes', 'relevance_score',
      'relevance_verdict', 'commercial_character', 'genuine_commercial', 'scope_categories',
      'text_thin'].join(','));
    for (const { o, a, scope } of considered) {
      log([o.solicitation_number, o.title, o.agency, o.psc_code, o.naics_code, due(o), a.score,
        a.verdict, scope.commercial_character, scope.genuine_commercial,
        scope.categories.join('|'), scope.text_was_thin].map(csvCell).join(','));
    }
    return;
  }

  const t = triage(considered);

  log(`\n${bar()}`);
  log('BUSINESS SCOPE REVIEW — nothing is written');
  log(bar());
  log(`  board            : ${r.rows.length} current opportunities`);
  log(`  reviewed here    : ${considered.length}${ALL ? ' (all verdicts)' : ' (RELEVANT only)'}`);
  log('');
  log(`  genuine commercial : ${String(t.commercial.length).padStart(3)}  `
    + '← a named category AND a purchase of goods or services');
  log(`  research funding   : ${String(t.funding.length).padStart(3)}  `
    + '← a BAA, ISO, grant or cooperative agreement. Winning one is not a sale.');
  log(`  outside the scope  : ${String(t.outside.length).padStart(3)}  `
    + '← scores well, but no named category appears in the text');
  log(`  cannot tell yet    : ${String(t.unclear.length).padStart(3)}  `
    + '← the notice must be fetched before this can be judged');
  const needsNotice = considered.filter((x) => x.scope.needs_notice).length;
  if (needsNotice) {
    log('');
    log(`  of which ${needsNotice} carr${needsNotice === 1 ? 'ies' : 'y'} a materials supply code `
      + '(PSC 65/66/68) with nothing readable in the stored text.');
    log('  Those are the likeliest genuine chemical purchases on the board, and the only thing');
    log('  standing between them and a decision is a document fetch.');
  }

  const byCat = new Map();
  for (const { scope } of considered) {
    for (const c of scope.categories) byCat.set(c, (byCat.get(c) || 0) + 1);
  }
  log('\n  BY NAMED CATEGORY (an opportunity can sit in more than one)');
  for (const key of Object.keys(CATEGORIES)) {
    log(`    ${CATEGORIES[key].label.padEnd(42)} ${String(byCat.get(key) || 0).padStart(3)}`);
  }

  // Deadline first inside the commercial group: it is the only group where a date can be missed.
  const byDue = (x, y) => String(due(x.o)).localeCompare(String(due(y.o)));
  section('GENUINE COMMERCIAL — work these first', [...t.commercial].sort(byDue),
    '  A category the owner named, and an instrument that is actually a purchase.');
  section('RESEARCH FUNDING — a different decision, and a different owner',
    [...t.funding].sort(byDue),
    '  Our subject matter. Not a sale. Pursuing one means proposing funded research.');
  section('CANNOT TELL YET — fetch the notice', [...t.unclear].sort(byDue));
  section('OUTSIDE THE NAMED SCOPE — scored well, nothing in the text supports it',
    [...t.outside].sort(byDue),
    '  These are the records that inflate a count without adding an opportunity.');

  log(`\n${bar()}`);
  log(`REVIEW COMPLETE — ${considered.length} assessed, 0 rows written`);
  log(bar());
}

main().then(() => process.exit(0)).catch((e) => {
  process.stderr.write(`FAIL  ${e.message}\n`);
  process.exit(1);
});
