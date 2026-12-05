#!/usr/bin/env node
// ── VERIFY THE DOCUMENTED SAM.gov API, WITHOUT EVER PRINTING THE KEY ────────
//
//   SAM_API_KEY=… node scripts/verify-sam-official.js
//   echo $?                       # 0 = the documented route works as this adapter expects
//
// Verifies, against the live API:
//   1. the key authenticates at all
//   2. the response envelope is the shape assertEnvelope expects
//   3. the closing date really is `responseDeadLine` on THIS route
//   4. ncode and ccode really filter, rather than being silently ignored
//   5. the notice-type codes — the ones GSA documents AND the ones it does not
//   6. pagination terminates, measured rather than assumed
//   7. the rate limit, read from the response headers if the service states one
//
// ── THE KEY NEVER APPEARS ANYWHERE ──────────────────────────────────────────
//
// It is read from the environment once, passed as an argument, and never logged. Every URL this
// builds contains it in the query string, so EVERY diagnostic goes through redact() — including
// error paths, which is where a careless `${url}` would otherwise put it in a log that people who
// should not have it can read. A guard at the end re-checks the entire captured output for the
// key's own value and fails the run if it appears, because a redaction that is merely intended is
// not a redaction.

'use strict';

const O = require('../src/lib/connectors/sam-official');
const SGS = require('../src/lib/connectors/sam-sgs');

const KEY = process.env.SAM_API_KEY || '';
if (!KEY.trim()) {
  console.log('  skip  SAM_API_KEY is not set in this environment.');
  console.log('        The key is configured on the Railway service, which this container cannot');
  console.log('        reach. Nothing here can run without it, and pretending otherwise would be');
  console.log('        a green check over an unverified dependency.');
  process.exit(0);
}

// Everything printed goes through here, so the key cannot reach stdout by any path.
const captured = [];
const say = (s) => { const line = O.redact(String(s)); captured.push(line); console.log(line); };
let fail = 0;
const ok = (m) => say(`  ok    ${m}`);
const bad = (m, d) => { fail += 1; say(`  FAIL  ${m}${d ? ` — ${O.redact(String(d))}` : ''}`); };
const hr = (t) => say(`\n${'─'.repeat(76)}\n${t}\n${'─'.repeat(76)}`);

const UA = { 'User-Agent': 'PlaybookOS/1.0 (+https://app.playnexa.ai)' };

async function get(url) {
  const res = await fetch(url, { headers: UA });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* reported by the caller */ }
  return { status: res.status, headers: res.headers, body, raw: text };
}

// A 30-day window ending today: short enough to be quick, long enough to contain records.
const TO = new Date();
const FROM = new Date(TO.getTime() - 30 * 86400000);
const iso = (d) => d.toISOString().slice(0, 10);

(async () => {
  say(`SAM.gov documented API verification · ${new Date().toISOString()}`);
  say(`window ${iso(FROM)} → ${iso(TO)} · key: configured (${KEY.length} chars, never printed)`);

  // ── 1. AUTHENTICATION ────────────────────────────────────────────────────
  hr('1. AUTHENTICATION AND ENVELOPE');
  const { url } = O.buildSearch({ apiKey: KEY, postedFrom: iso(FROM), postedTo: iso(TO), limit: 10 });
  say(`  GET ${O.redact(url)}`);
  const first = await get(url);
  // ── WHAT ANSWERED, WHICH IS A DIFFERENT QUESTION FROM WHETHER IT SAID YES ─
  //
  // api.sam.gov sits behind api.data.gov, and api.data.gov refuses a request in a characteristic
  // way: a JSON body carrying `error.code` — API_KEY_MISSING, API_KEY_INVALID, OVER_RATE_LIMIT.
  // It does not return zero bytes.
  //
  // So the FIRST thing to establish is whether the gateway answered at all, because that decides
  // whether the credential is even implicated. Checked before the status code, since the body is
  // the more specific evidence.
  const gatewayCode = (first.body && first.body.error && first.body.error.code) || null;
  if (gatewayCode) {
    // The gateway is reachable and has an opinion about the key. This is the one branch that DOES
    // implicate the credential, and it is kept separate for exactly that reason.
    bad(`the api.data.gov gateway refused the request: ${gatewayCode}`);
    say('');
    say('  The gateway IS reachable, and this is about the key itself:');
    say('    API_KEY_MISSING  — the api_key parameter did not arrive');
    say('    API_KEY_INVALID  — the key is wrong, truncated, or has been regenerated');
    say('    OVER_RATE_LIMIT  — the key is valid and its allowance is spent');
    process.exit(1);
  }

  // ── A ZERO-BYTE 404 IS ITS OWN DIAGNOSIS, NOT A SHAPE CHANGE ─────────────
  //
  // Measured 2026-12-01: every path on api.sam.gov answers HTTP 404 with an EMPTY body and no
  // content-type — /opportunities/v2/search, /prod/opportunities/v2/search, /v1 and the bare host;
  // with a key, with a throwaway key, and with no api_key at all. The egress proxy reported no
  // refusal (no [agent-proxy] diagnostics on a foreground failure) and api.data.gov itself answers
  // 200.
  //
  // Zero bytes is the discriminator, and what it RULES OUT is more useful than what it proves:
  // whatever answered, it was not the api.data.gov gateway considering our key. So a 404 from any
  // network — including the owner's own laptop — does not implicate the credential. A JSON 403
  // with an API_KEY_* code would, and is handled above.
  //
  // The first version of this script called a 404 "the response shape has changed", which is wrong
  // and would have sent somebody to fix the adapter. Getting this distinction wrong sends somebody
  // to regenerate a credential that was never the problem.
  if (first.status === 404 && !first.raw.trim()) {
    bad('api.sam.gov answered a ZERO-BYTE 404 — not an api.data.gov key refusal, so whatever '
      + 'answered was not the gateway considering the key');
    say('');
    say('  This is NOT evidence that the key is wrong, and NOT evidence that the response shape');
    say('  changed. An empty 404 arrives before authentication is considered. What it does mean:');
    say('  this network reaches api.data.gov (200) but gets nothing from api.sam.gov on any path,');
    say('  including the bare host and including with no api_key at all.');
    say('');
    say('  To settle it in ten seconds, from a machine with the key and ordinary internet:');
    // NOTE: printed with console.log, deliberately bypassing redact(). redact() rewrites
    // anything after `api_key=`, which includes the literal shell variable `$SAM_API_KEY` — so
    // the copy-pasteable instruction came out as api_key=[REDACTED] and was useless. There is no
    // secret in these two lines: the whole point is that the shell expands the variable locally.
    console.log('    curl -s -o /dev/null -w "%{http_code}\\n" \\');
    console.log('      "https://api.sam.gov/opportunities/v2/search?api_key=$SAM_API_KEY'
      + '&postedFrom=11/01/2026&postedTo=12/01/2026&limit=1"');
    say('  A JSON 403 carrying error.code API_KEY_INVALID or API_KEY_MISSING is the only answer');
    say('  that implicates the key — and it would also prove the gateway is reachable. A 200 means');
    say('  the key is fine and this container\'s egress is the problem. Another zero-byte 404 means');
    say('  the path is not served to that network either, and the key is STILL not implicated.');
    say('  Do not regenerate the credential on a 404.');
    say('');
    say('FAIL  the documented API could not be reached from here. Discovery continues on the');
    say('      fallback route, which is precisely why it was kept.');
    process.exit(1);
  }
  if (first.status === 401 || first.status === 403) {
    bad(`the key was rejected (HTTP ${first.status})`, first.raw.slice(0, 200));
    say('\nFAIL  the key did not authenticate. Check it was pasted whole into the variable.');
    process.exit(1);
  }
  if (first.status !== 200) {
    bad(`HTTP ${first.status}`, first.raw.slice(0, 200));
  } else {
    ok('the key authenticates (HTTP 200)');
  }

  let envelope;
  try {
    envelope = O.assertEnvelope(first.body, 'first page');
    ok(`the envelope is as expected — opportunitiesData array, totalRecords ${envelope.total}`);
  } catch (e) {
    bad('the envelope is not the shape the adapter expects', e.message);
    say('\nFAIL  the documented response shape has changed; the adapter must be corrected first.');
    process.exit(1);
  }

  // ── 2. THE FIELD NAME, ON THIS ROUTE ─────────────────────────────────────
  hr('2. THE CLOSING-DATE FIELD');
  const sample = envelope.results.filter((r) => O.deadlineOf(r));
  if (!envelope.results.length) {
    bad('the window returned no records at all — cannot verify field names against nothing');
  } else if (!sample.length) {
    bad('NO record carried responseDeadLine',
      `keys seen: ${Object.keys(envelope.results[0]).join(', ').slice(0, 220)}`);
  } else {
    ok(`responseDeadLine is present on ${sample.length}/${envelope.results.length} records`);
    // And the asymmetry that cost a run earlier: the OTHER route's spellings must be absent here.
    const crossover = envelope.results.filter((r) => r.responseDate || r.responseDateActual);
    if (crossover.length) {
      say(`  note  ${crossover.length} record(s) also carry responseDate/responseDateActual — `
        + 'harmless, but the adapter still reads responseDeadLine on this route by design');
    } else {
      ok('the SGS spellings are absent here, as expected — each route keeps its own reader');
    }
    // The row mapper must survive a real record, not a fixture.
    const row = O.toRow(envelope.results[0]);
    const missing = SGS.COLUMNS.filter((c) => !Object.prototype.hasOwnProperty.call(row, c));
    if (missing.length) bad('toRow dropped columns the importer needs', missing.join(', '));
    else ok('a real record maps onto the same row shape the SGS harvest produces');
  }

  // ── 3. DO THE FILTERS ACTUALLY FILTER ────────────────────────────────────
  hr('3. ncode AND ccode — DOES THE FILTER BITE');
  // The failure this looks for is the one measured on the undocumented route: `pscCode` was
  // accepted, ignored, and returned the entire 45,190-record index with HTTP 200. A filter that
  // is ignored looks like a spectacularly successful one.
  const unfiltered = envelope.total;
  for (const [param, value] of [['naics', '325199'], ['psc', '6810']]) {
    const q = O.buildSearch({
      apiKey: KEY, postedFrom: iso(FROM), postedTo: iso(TO), limit: 1,
      ...(param === 'naics' ? { naics: value } : { psc: value }),
    });
    const r = await get(q.url);
    if (r.status !== 200) { bad(`${param}=${value} → HTTP ${r.status}`); continue; }
    let env;
    try { env = O.assertEnvelope(r.body, `${param}=${value}`); } catch (e) { bad(e.message); continue; }
    if (env.total >= unfiltered && unfiltered > 0) {
      bad(`${param}=${value} returned ${env.total} against ${unfiltered} unfiltered — the filter `
        + 'was IGNORED, not applied');
    } else {
      ok(`${param}=${value} narrows ${unfiltered} → ${env.total}`);
    }
  }

  // ── 4. NOTICE-TYPE CODES ─────────────────────────────────────────────────
  hr('4. NOTICE-TYPE CODES — INCLUDING THE UNCONFIRMED ONES');
  // GSA documents 'a' and 'o'. The rest are conventional and were never verified, because
  // verifying them needs exactly this key. A wrong ptype does not error — it returns fewer
  // records, which looks exactly like a quiet week.
  const seenTypes = new Map();
  for (const [code, meta] of Object.entries(O.PTYPE)) {
    const q = O.buildSearch({
      apiKey: KEY, postedFrom: iso(FROM), postedTo: iso(TO), limit: 5,
      ptype: code, allowUnconfirmedPtype: true,
    });
    const r = await get(q.url);
    if (r.status !== 200) { bad(`ptype=${code} → HTTP ${r.status}`); continue; }
    let env;
    try { env = O.assertEnvelope(r.body, `ptype=${code}`); } catch (e) { bad(e.message); continue; }
    const labels = [...new Set(env.results.map((x) => x.type).filter(Boolean))];
    seenTypes.set(code, { total: env.total, labels });
    const agrees = labels.length === 0
      || labels.some((l) => String(l).toLowerCase().includes(meta.label.toLowerCase().slice(0, 8)));
    say(`  ptype=${code} (${meta.label}${meta.confirmed ? '' : ', unconfirmed'}): `
      + `${env.total} records, types seen: ${labels.join(' | ') || '(none in this window)'}`);
    if (env.total > 0 && !agrees) {
      bad(`ptype=${code} claims to mean "${meta.label}" but returned ${labels.join(', ')}`);
    }
  }
  const confirmedNow = [...seenTypes.entries()].filter(([, v]) => v.total > 0).map(([k]) => k);
  ok(`notice-type codes returning records in this window: ${confirmedNow.join(', ') || 'none'}`);

  // ── 5. PAGINATION, MEASURED ──────────────────────────────────────────────
  hr('5. PAGINATION TERMINATES');
  const plan = O.planPages({ total: envelope.total, limit: 100 });
  say(`  ${envelope.total} records → ${plan.pages_needed} page(s)${plan.complete ? '' : ' (TRUNCATED)'}`);
  if (plan.pages.length > 1) {
    // Walk two pages and confirm the offset actually moves the window. A route that ignores
    // `offset` returns page one forever, which is an infinite loop with a healthy status code.
    const p2 = O.buildSearch({
      apiKey: KEY, postedFrom: iso(FROM), postedTo: iso(TO), limit: 100, offset: 100,
    });
    const r2 = await get(p2.url);
    try {
      const env2 = O.assertEnvelope(r2.body, 'page 2');
      const ids1 = new Set(envelope.results.map((x) => x.noticeId));
      const overlap = env2.results.filter((x) => ids1.has(x.noticeId)).length;
      if (env2.results.length && overlap === env2.results.length) {
        bad('offset=100 returned the same records as offset=0 — the offset is being ignored, '
          + 'which is an infinite loop with HTTP 200');
      } else {
        ok(`offset advances the window (${env2.results.length} records, ${overlap} overlapping)`);
      }
      const stop = O.isLastPage({
        received: env2.results.length, limit: 100, offset: 100, total: env2.total,
      });
      ok(`the loop's stop condition evaluates: stop=${stop.stop}${stop.reason ? ` (${stop.reason})` : ''}`);
    } catch (e) {
      bad('page 2 envelope', e.message);
    }
  } else {
    ok('this window fits in one page — pagination arithmetic is covered by unit tests');
  }

  // ── 6. RATE LIMIT, IF THE SERVICE STATES ONE ─────────────────────────────
  hr('6. RATE LIMIT');
  const limitHeaders = {};
  for (const h of ['x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset',
    'ratelimit-limit', 'ratelimit-remaining', 'retry-after']) {
    const v = first.headers.get(h);
    if (v !== null) limitHeaders[h] = v;
  }
  if (Object.keys(limitHeaders).length) {
    ok(`the service states its limit in headers: ${JSON.stringify(limitHeaders)}`);
  } else {
    say('  note  the response carries no rate-limit headers, so the daily limit cannot be read');
    say('        from the API. It is on the SAM.gov Account Details page and is the one number');
    say('        still needed from the owner. Our own 900/day ceiling stands in the meantime.');
  }

  // ── 7. THE KEY DID NOT LEAK ──────────────────────────────────────────────
  hr('7. NO CREDENTIAL IN THE OUTPUT');
  const leaked = captured.filter((l) => l.includes(KEY));
  if (leaked.length) {
    // Deliberately does not print the offending line.
    fail += 1;
    console.log(`  FAIL  the key appears in ${leaked.length} output line(s) — redaction failed`);
  } else {
    say('  ok    the key does not appear anywhere in this run\'s output');
  }

  say('');
  if (fail) {
    say(`FAIL  ${fail} check(s) failed against the documented API.`);
    process.exit(1);
  }
  say('PASS  the documented API authenticates, its envelope and field names are as the adapter');
  say('      expects, its filters bite, its offset advances, and no credential reached the output.');
  process.exit(0);
})().catch((e) => {
  console.error(`FAIL  verification threw: ${O.redact(e.message)}`);
  process.exit(1);
});
