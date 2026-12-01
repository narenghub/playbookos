#!/usr/bin/env node
/*
 * harvest-grants-gov.js — pull live grants.gov funding opportunities on demand.
 *
 *   node scripts/harvest-grants-gov.js             # harvest and write
 *   node scripts/harvest-grants-gov.js --dry-run   # search and report, write NOTHING
 *   node scripts/harvest-grants-gov.js --keyword "peptide synthesis"
 *
 * Same implementation as the grants-gov-harvest-6h cron — see src/lib/connectors/grants-gov-job.js.
 * A job an operator runs by hand must be the job the schedule runs, or a 3am misbehaviour cannot
 * be reproduced at 10am.
 *
 * Only POSTED opportunities are fetched. A forecast is an agency saying it intends to publish
 * something later, usually with no close date; it is not something anyone can apply to.
 *
 * Exit status: 0 harvested, 1 could not. Zero records across every keyword is exit 1 — these
 * keywords have standing federal activity, so an empty result means the request shape or the host
 * changed, not that nothing was posted.
 */
'use strict';

require('dotenv').config();

const JOB = require('../src/lib/connectors/grants-gov-job');

const argv = process.argv.slice(2);
const DRY = argv.includes('--dry-run');
// ── THE CATCH-UP, BEHIND AN EXPLICIT FLAG ───────────────────────────────────
//
// It reads past the watermark to a deeper page cap, to recover the period the broken window never
// reached. Opt-in rather than automatic for two reasons: it costs roughly 33 requests instead of 6,
// and a backfill is a decision somebody should make on purpose rather than discover in a log.
//
// It is SAFE TO RE-RUN. Same code path, same in-run deduplication, same upsert on the natural key,
// so a second catch-up cannot double-write what the first one stored. That is why it needs no
// separate "have I already run this" bookkeeping.
const CATCH_UP = argv.includes('--catch-up');
const kwIdx = argv.indexOf('--keyword');
const KEYWORDS = kwIdx >= 0 && argv[kwIdx + 1] ? [argv[kwIdx + 1]] : JOB.DEFAULT_KEYWORDS;

const log = (s) => process.stdout.write(`${s}\n`);
const bar = () => '─'.repeat(78);

async function main() {
  log(`\n${bar()}`);
  log('GRANTS.GOV HARVEST — posted opportunities only');
  log(bar());
  log(`  objective : ${JOB.OBJECTIVE_ID}`);
  log(`  keywords  : ${KEYWORDS.join(' · ')}`);
  log(`  mode      : ${DRY ? 'DRY RUN — nothing written' : 'harvest and write'}`);
  log(`  depth     : ${CATCH_UP
    ? `CATCH-UP — ignores the watermark, up to ${JOB.MAX_PAGES_CATCH_UP} pages per keyword`
    : `steady state — stops at the watermark, up to ${JOB.MAX_PAGES_STEADY} pages per keyword`}\n`);

  const r = await JOB.runGrantsHarvest({ log, dryRun: DRY, keywords: KEYWORDS, catchUp: CATCH_UP });

  log('');
  log(`  searched            : ${r.stats.searched} of ${r.stats.keywords}`);
  // COVERAGE, not just volume. Reporting the records fetched and never the ones not fetched is
  // what let this connector read 276 of 1,487 for three weeks and call it success.
  log(`  records seen        : ${r.stats.seen} of ${r.stats.available} available`
    + ` over ${r.stats.pages} page(s)`);
  log(`  sort verified       : ${r.stats.sortVerified} of ${r.stats.searched} keyword(s)`);
  log(`  duplicates in run   : ${r.stats.duplicatesWithinRun}`);
  // Always 0 today, and said out loud rather than omitted: the search response carries no revision
  // history, so an amended grant is updated in place with no version trail. See the note in
  // grants-gov-job.js — the table and the normalizer exist, nothing joins them.
  log(`  amendment versions  : ${r.stats.versions ?? 0}`
    + `${(r.stats.versions ?? 0) === 0 ? '  (search hits carry no revision history — known gap)' : ''}`);
  log(`  forecasts excluded  : ${r.stats.forecastsExcluded}`);
  log(`  normalised          : ${r.stats.normalized}`);
  log(`  skipped (no key)    : ${r.stats.skipped}`);
  log(`  inserted / updated  : ${r.stats.inserted} / ${r.stats.updated}`);
  log(`  complete            : ${r.complete === undefined ? 'n/a' : r.complete}`
    + `${r.complete === false ? ' — WATERMARK NOT ADVANCED' : ''}`);
  for (const t of r.stats.truncated) log(`  TRUNCATED: ${t}`);
  for (const p of r.stats.partial) log(`  PARTIAL  : ${p} failed part way through its pages`);
  for (const e of r.stats.errors) log(`  error: ${e}`);
  log('');

  if (!r.ok) {
    process.stderr.write(`harvest-grants-gov: ${r.error}\n\n`);
    process.exit(1);
  }
  if (r.declined) { log('DECLINED — another run already owns this intent.'); log(''); process.exit(0); }
  // A run that did not read everything is NOT a clean pass, even though its rows are kept and its
  // exit code is 0. Saying "PASS" over an incomplete read is the shape of the original defect.
  if (r.complete === false) {
    log(`INCOMPLETE  ${r.stats.inserted} new and ${r.stats.updated} updated, but this run did not `
      + 'read every match — the watermark was not advanced, so the next run will cover the same '
      + 'ground again. Re-run with --catch-up once the cause is understood.');
    log('');
    process.exit(0);
  }
  log(DRY
    ? 'PASS  dry run complete — nothing was written.'
    : `PASS  ${r.stats.inserted} new and ${r.stats.updated} updated funding opportunities`
      + ` (read ${r.stats.seen} of ${r.stats.available} available).`);
  log('');
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`\nharvest-grants-gov: ${e.stack || e.message}\n\n`);
  process.exit(1);
});
