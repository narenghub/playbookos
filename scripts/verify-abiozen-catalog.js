#!/usr/bin/env node
// ── ONE REAL CATALOG LOOKUP, FROM A DEPLOYED ENVIRONMENT ─────────────────────
//
//   node scripts/verify-abiozen-catalog.js                 # a default probe
//   node scripts/verify-abiozen-catalog.js --cas 33069-62-4
//   node scripts/verify-abiozen-catalog.js --molecule paclitaxel
//
// READ ONLY. It issues one POST to the Algolia QUERY endpoint with a search-only key and writes
// nothing, anywhere — not to the index, not to the database. There is no --apply because there is
// nothing to apply.
//
// Exit status: 0 the catalog answered and the envelope was the expected shape; 1 it could not be
// read or the shape has changed; 2 bad usage.
//
// ── WHAT A FAILURE HERE DOES AND DOES NOT MEAN ──────────────────────────────
//
// Exit 1 means the catalog is UNREADABLE FROM HERE. It does not mean the catalog is empty, that a
// molecule is unavailable, or that the key is wrong. The repository has made that exact mistake
// twice in two days — once reading a zero-byte 404 from api.sam.gov as a credential problem, and
// once reading a 404 as a changed response shape — so this names what it can and cannot conclude
// instead of leaving the reader to guess.
//
// The credential is never printed. Not in a header dump, not in a URL, not in an error.

'use strict';

require('dotenv').config();

const C = require('../src/lib/catalogue/abiozen-catalog');

const argv = process.argv.slice(2);
const argOf = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : ''; };
const log = (s) => process.stdout.write(`${s}\n`);
const bar = () => '─'.repeat(78);

// Formaldehyde: a commodity reagent with an unambiguous CAS, chosen so the probe says something
// about the INDEX rather than about one unusual molecule. A probe that asks for something rare
// cannot tell "not stocked" from "not reachable".
const DEFAULT_CAS = '50-00-0';

async function main() {
  const cas = argOf('--cas');
  const molecule = argOf('--molecule');
  if (argv.includes('--cas') && !cas) { log('usage: --cas <number>'); process.exit(2); }
  if (argv.includes('--molecule') && !molecule) { log('usage: --molecule <name>'); process.exit(2); }

  log(`\n${bar()}`);
  log('ABIOZEN CATALOG — READ-ONLY VERIFICATION');
  log(bar());
  log(`  index   : ${C.INDEX}  (search-only key; this process cannot write to it)`);
  log(`  env     : ${process.env.RAILWAY_ENVIRONMENT_NAME || '(not a Railway deploy)'}`);

  let plan;
  try {
    plan = C.planLookup({ cas: cas || (molecule ? '' : DEFAULT_CAS), molecule }, process.env);
  } catch (e) {
    log(`\nFAIL  ${e.message}`);
    if (e.reason === 'no_search_key') {
      log('');
      log('      This is a REFUSAL, not an outage. A search-only key is absent and this module will');
      log('      not substitute the write key. Provision ALGOLIA_SEARCH_KEY, or treat the catalog as');
      log('      unavailable — which is itself a verification task, not a dead end.');
    }
    process.exit(1);
  }
  log(`  lookup  : ${plan.matched_on} = ${plan.term}`);

  let res;
  const t0 = Date.now();
  try {
    res = await fetch(plan.url, { method: 'POST', headers: plan.headers, body: plan.body });
  } catch (e) {
    log(`\nFAIL  the catalog host could not be reached: ${e.message}`);
    log('      That is a statement about THIS network, not about the catalog, the key or the');
    log('      availability of any molecule. Do not regenerate the credential on a network error.');
    process.exit(1);
  }
  const ms = Date.now() - t0;

  if (!res.ok) {
    log(`\nFAIL  HTTP ${res.status} from the query endpoint after ${ms}ms`);
    // 403 from Algolia with a search key usually means the key lacks the search ACL for this index —
    // the one case where the credential IS implicated, and worth separating from everything else.
    if (res.status === 403) {
      log('      A 403 on the query endpoint means the key is refused for THIS index. That is the');
      log('      one status that implicates the credential: check the search ACL covers');
      log(`      ${C.INDEX}. Every other status does not.`);
    }
    process.exit(1);
  }

  let hits;
  try {
    hits = C.readHits(await res.json());
  } catch (e) {
    log(`\nFAIL  ${e.message}`);
    process.exit(1);
  }

  log(`\n  HTTP ${res.status} in ${ms}ms · ${hits.length} hit(s)`);
  for (const h of hits.slice(0, 5)) {
    log(`    ${h.object_id}  ${h.name}${h.cas ? `  [CAS ${h.cas}]` : ''}`);
  }

  log(`\n${bar()}`);
  log('WHAT THIS ESTABLISHES');
  log(bar());
  if (hits.length === 0) {
    const task = C.verificationTaskFor({ hit: null, cas: plan.matched_on === 'cas' ? plan.term : '', molecule });
    log('  The index returned NO hits, and the envelope was well-formed — so this is a real answer');
    log('  about the index, not a broken read.');
    log('');
    log(`  Verification task raised: ${task.gap_kind}`);
    log(`    ${task.requirement}`);
  } else {
    const ev = C.asEvidence(hits[0]);
    const task = C.verificationTaskFor({ hit: hits[0], cas: plan.matched_on === 'cas' ? plan.term : '', molecule });
    log(`  evidence_class : ${ev.evidence_class}`);
    log(`  sufficient     : ${ev.sufficient}  ← a listing never settles availability`);
    log(`  ${ev.says}`);
    log('');
    log(`  Verification task raised: ${task.gap_kind}`);
    log(`    ${task.requirement}`);
  }

  log(`\n${bar()}`);
  log('PASS  the catalog is readable from here and the response shape is as expected.');
  log('      Nothing was written. No availability was asserted.');
  log(bar());
  process.exit(0);
}

main().catch((e) => {
  console.error(`verify-abiozen-catalog: ${e.message}`);
  process.exit(1);
});
