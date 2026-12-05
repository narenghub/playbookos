// ── THE DOCUMENTED ROUTE, AND THE SPELLING THAT COST A RUN ──────────────────
//
//   node --test src/lib/connectors/sam-official.test.js
//
// Nothing here reaches the network: the documented route has no anonymous mode and this session
// holds no key, so what can be tested is the request contract, the envelope guards, and the two
// things most likely to go wrong silently — a secret in a log line, and a field name borrowed from
// the other route.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const O = require('./sam-official');

const KEY = 'test-key-not-a-real-one';
const base = { apiKey: KEY, postedFrom: '2026-11-01', postedTo: '2026-12-01' };

// ── THE FIELD NAME ──────────────────────────────────────────────────────────

test('this route reads responseDeadLine, and the OTHER route does not have it', () => {
  // THE BUG THIS PINS. A NAICS probe written against the undocumented SGS route using the
  // documented spelling read `undefined` on every record, so every notice looked like it had no
  // closing date, so the probe reported ZERO open opportunities — a plausible answer for a quiet
  // week. Nothing threw.
  assert.strictEqual(O.deadlineOf({ responseDeadLine: '2026-12-11T14:30:00-05:00' }),
    '2026-12-11T14:30:00-05:00');

  // The SGS spellings must NOT satisfy this route's reader...
  assert.strictEqual(O.deadlineOf({ responseDate: '2026-12-11T19:30:00+00:00' }), null);
  assert.strictEqual(O.deadlineOf({ responseDateActual: '2026-12-11T19:30:00+00:00' }), null);

  // ...and the reverse, which is the direction the real mistake went.
  const SGS = require('./sam-sgs');
  // Falsy, not specifically null: sam-sgs.deadlineOf returns '' for an absent deadline and that
  // is its existing contract. What matters is that the documented spelling yields NOTHING there —
  // which is the failure, caught loudly in a test rather than quietly in a harvest.
  assert.ok(!SGS.deadlineOf({ responseDeadLine: '2026-12-11T14:30:00-05:00' }),
    'the documented spelling must read as absent on the undocumented route');
  assert.strictEqual(SGS.deadlineOf({ responseDate: '2026-12-11T19:30:00+00:00' }),
    '2026-12-11T19:30:00+00:00');
});

// ── THE KEY IS A SECRET IN A QUERY STRING ───────────────────────────────────

test('a built URL can be logged only after redaction', () => {
  // The key travels in the query string on this route, so EVERY url built here contains a secret.
  // An error message quoting the failing URL is the obvious thing to write, and it would put the
  // key in logs that people who should not have it can read.
  const { url } = O.buildSearch(base);
  assert.ok(url.includes(KEY), 'the real URL must carry the key, or the request fails');
  assert.ok(!O.redact(url).includes(KEY), 'the redacted form must not');
  assert.match(O.redact(url), /api_key=\[REDACTED\]/);
  // Redaction must not eat the rest of the query.
  assert.match(O.redact(url), /postedFrom=11%2F01%2F2026/);
});

test('the key is never read from the environment inside the builder', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const LEX = require('../../../scripts/js-lex.js');
  const src = LEX.blankCommentsOnly(
    fs.readFileSync(path.join(__dirname, 'sam-official.js'), 'utf8'));
  assert.ok(!/process\.env/.test(src),
    'the key is an argument, so a test cannot pick up a real one by accident and a caller cannot '
    + 'forget where it came from');
});

test('no api_key is a refusal, not an anonymous request', () => {
  for (const bad of [undefined, null, '', '   ']) {
    assert.throws(() => O.buildSearch({ ...base, apiKey: bad }),
      /requires an api_key/, String(bad));
  }
});

// ── THE MANDATORY WINDOW ────────────────────────────────────────────────────

test('postedFrom and postedTo are required, because there is no "everything active" query', () => {
  // The main behavioural difference from the SGS route, and the reason the harvest has to carry a
  // window rather than asking for whatever is currently open.
  assert.throws(() => O.buildSearch({ apiKey: KEY, postedTo: '2026-12-01' }), /REQUIRED/);
  assert.throws(() => O.buildSearch({ apiKey: KEY, postedFrom: '2026-11-01' }), /REQUIRED/);
});

test('dates are formatted MM/dd/yyyy', () => {
  assert.strictEqual(O.samDate('2026-12-07'), '12/07/2026');
  assert.strictEqual(O.samDate(new Date('2026-01-02T00:00:00Z')), '01/02/2026');
  assert.throws(() => O.samDate('not a date'), /is not a date/);
});

test('a range over one year is refused with the remedy named', () => {
  assert.throws(
    () => O.buildSearch({ ...base, postedFrom: '2024-01-01', postedTo: '2026-12-01' }),
    /permits at most 365/);
  // And the boundary is usable.
  assert.ok(O.buildSearch({ ...base, postedFrom: '2026-01-01', postedTo: '2026-12-01' }).url);
});

test('postedFrom after postedTo is refused', () => {
  assert.throws(() => O.buildSearch({ ...base, postedFrom: '2026-12-01', postedTo: '2026-11-01' }),
    /is after/);
});

// ── A WRONG ptype RETURNS FEWER ROWS, NOT AN ERROR ──────────────────────────

test('an unconfirmed notice-type code is refused unless asked for deliberately', () => {
  // 'a' and 'o' are documented by GSA. The rest are conventional SAM codes and unverified here,
  // because verifying them needs a key. A wrong ptype does not error — it returns a smaller
  // result set, which looks exactly like a quiet week. Same shape as the responseDeadLine bug,
  // and not worth re-creating on a guess.
  assert.ok(O.buildSearch({ ...base, ptype: 'o' }).url.includes('ptype=o'));
  assert.ok(O.buildSearch({ ...base, ptype: 'a' }).url.includes('ptype=a'));

  assert.throws(() => O.buildSearch({ ...base, ptype: 'k' }),
    /has NOT been confirmed against the live API/);
  assert.ok(O.buildSearch({ ...base, ptype: 'k', allowUnconfirmedPtype: true }).url
    .includes('ptype=k'));

  assert.throws(() => O.buildSearch({ ...base, ptype: 'zz' }), /not a notice-type code/);
  assert.deepStrictEqual([...O.CONFIRMED_PTYPES].sort(), ['a', 'o']);
});

test('NAICS and PSC map to ncode and ccode, not to their SGS names', () => {
  const { url } = O.buildSearch({ ...base, naics: '325199', psc: '6810' });
  assert.ok(url.includes('ncode=325199'), url);
  assert.ok(url.includes('ccode=6810'), url);
  // The SGS parameter names must not appear — they are a different interface.
  assert.ok(!/[?&]naics=/.test(url));
  assert.ok(!/[?&]psc=/.test(url));
});

// ── THE ENVELOPE ────────────────────────────────────────────────────────────

test('a renamed envelope throws rather than harvesting nothing', () => {
  const { results, total } = O.assertEnvelope({ opportunitiesData: [{ noticeId: 'x' }], totalRecords: 1 });
  assert.strictEqual(results.length, 1);
  assert.strictEqual(total, 1);

  // An empty harvest is indistinguishable from a quiet week, so the envelope is checked loudly.
  assert.throws(() => O.assertEnvelope({ data: [] }, 'ncode=325199'),
    /carries no opportunitiesData array/);
  assert.throws(() => O.assertEnvelope({ opportunitiesData: [] }),
    /carries no totalRecords/);
});

test('totalRecords is required because pagination cannot terminate without it', () => {
  assert.throws(() => O.assertEnvelope({ opportunitiesData: [], totalRecords: null }),
    /a harvest that stops early looks complete/);
});

// ── ONE ROW SHAPE FOR BOTH ROUTES ───────────────────────────────────────────

test('a record maps onto the same row shape the SGS harvest produces', () => {
  const SGS = require('./sam-sgs');
  const row = O.toRow({
    noticeId: '39a788e82d06474b82aa030f8f5e5bda',
    title: 'Q--AMPLICON SEQUENCING SERVICES',
    solicitationNumber: '140G0226Q0047',
    responseDeadLine: '2026-12-11T14:30:00-05:00',
    naicsCode: '541714',
    type: 'Solicitation',
  });
  // Every column the importer maps must be present, so one importer serves both routes and
  // neither can drift from it independently.
  for (const col of SGS.COLUMNS) {
    assert.ok(Object.prototype.hasOwnProperty.call(row, col), `missing column ${col}`);
  }
  assert.strictEqual(row.ResponseDeadLine, '2026-12-11T14:30:00-05:00');
  assert.strictEqual(row['Sol#'], '140G0226Q0047');
});

// ── WHICH ROUTE, AND WHY ────────────────────────────────────────────────────

test('without a key the only route is the unsupported one, and it says so', () => {
  const d = O.chooseRoute({ apiKey: null });
  assert.strictEqual(d.route, 'sgs');
  assert.strictEqual(d.supported, false);
  assert.match(d.reason, /undocumented/);
  assert.match(d.reason, /can change or disappear without notice/);
});

test('with a key the documented route is preferred, and SGS becomes the fallback', () => {
  const d = O.chooseRoute({ apiKey: KEY });
  assert.strictEqual(d.route, 'official');
  assert.strictEqual(d.supported, true);
  assert.strictEqual(d.fallback, 'sgs',
    'the undocumented route stays available as a fallback — it is the one that works today');
});

test('the choice is returned rather than taken silently', () => {
  // "Where did this board's data come from" must have an answer that does not require reading the
  // code, particularly while one of the two routes could stop working on any given morning.
  const d = O.chooseRoute({ apiKey: KEY, preferOfficial: false });
  assert.strictEqual(d.route, 'sgs');
  assert.match(d.reason, /explicitly/);
});

// ── PAGINATION: BOTH FAILURE MODES ARE SILENT ───────────────────────────────

test('a complete window is planned to the last page', () => {
  const p = O.planPages({ total: 250, limit: 100 });
  assert.deepStrictEqual(p.pages, [
    { offset: 0, limit: 100 }, { offset: 100, limit: 100 }, { offset: 200, limit: 100 },
  ]);
  assert.strictEqual(p.complete, true);
  assert.strictEqual(p.note, null);
});

test('a truncated harvest says so instead of looking complete', () => {
  // Stopping early looks exactly like a complete harvest of a smaller market. The grants.gov
  // harvest reported 276 of 1,487 records this way and read as a quiet week for three weeks.
  const p = O.planPages({ total: 10000, limit: 100, maxPages: 5 });
  assert.strictEqual(p.pages.length, 5);
  assert.strictEqual(p.pages_needed, 100);
  assert.strictEqual(p.complete, false);
  assert.match(p.note, /TRUNCATED/);
  assert.match(p.note, /must not be reported as a complete read/);
});

test('an exact multiple of the limit does not plan a phantom page', () => {
  const p = O.planPages({ total: 200, limit: 100 });
  assert.strictEqual(p.pages.length, 2);
  assert.strictEqual(O.planPages({ total: 0, limit: 100 }).pages.length, 0);
});

test('a missing total is refused, because the loop cannot terminate without it', () => {
  for (const bad of [undefined, null, NaN, 'many', -1]) {
    assert.throws(() => O.planPages({ total: bad, limit: 100 }), /totalRecords|numeric/, String(bad));
  }
});

test('a short page ends the loop whatever the total claims', () => {
  // The independent check. `totalRecords` is the server's number; a server that under-reports it
  // would otherwise make the loop stop early while agreeing with itself, and one that pads it
  // would walk the offset past the end — where an empty page with HTTP 200 is an infinite loop.
  assert.deepStrictEqual(O.isLastPage({ received: 40, limit: 100, offset: 0, total: 9999 }),
    { stop: true, reason: 'short page — fewer records than the limit' });
  assert.strictEqual(O.isLastPage({ received: 0, limit: 100, offset: 500, total: 9999 }).stop, true);
  assert.strictEqual(O.isLastPage({ received: 100, limit: 100, offset: 0, total: 250 }).stop, false);
  assert.deepStrictEqual(O.isLastPage({ received: 100, limit: 100, offset: 150, total: 250 }),
    { stop: true, reason: 'reached totalRecords' });
});

// ── THE MANDATORY WINDOW MAKES A BACKFILL SEVERAL REQUESTS ──────────────────

test('a range longer than a year is split into windows that do not overlap', () => {
  const w = O.planWindows({ from: '2025-01-01', to: '2026-12-01' });
  assert.ok(w.length >= 2, JSON.stringify(w));
  assert.strictEqual(w[0].postedFrom, '01/01/2025');
  // No overlap: each window starts the day after the previous one ended, so a record cannot be
  // harvested twice and counted as an amendment of itself.
  for (let i = 1; i < w.length; i += 1) {
    const prevEnd = new Date(w[i - 1].postedTo.replace(/(\d\d)\/(\d\d)\/(\d{4})/, '$3-$1-$2'));
    const thisStart = new Date(w[i].postedFrom.replace(/(\d\d)\/(\d\d)\/(\d{4})/, '$3-$1-$2'));
    assert.ok(thisStart > prevEnd, `window ${i} overlaps window ${i - 1}`);
  }
  // And every window is individually acceptable to buildSearch.
  for (const win of w) {
    const iso = (d) => d.replace(/(\d\d)\/(\d\d)\/(\d{4})/, '$3-$1-$2');
    assert.ok(O.buildSearch({ apiKey: KEY, postedFrom: iso(win.postedFrom), postedTo: iso(win.postedTo) }).url);
  }
});

test('a window inside the limit is one window', () => {
  const w = O.planWindows({ from: '2026-11-01', to: '2026-12-01' });
  assert.strictEqual(w.length, 1);
  assert.deepStrictEqual(w[0], { postedFrom: '11/01/2026', postedTo: '12/01/2026' });
});

// ── chooseRoute IS A PREFERENCE, AND CALLERS MUST NOT READ IT AS PROVENANCE ──
//
// On 2026-12-02 every harvest recorded `route: official` while 100% of records came from the SGS
// backend, because the job stored this function's answer as the run's route. chooseRoute contacts
// nothing; it reports what we would prefer given a key.
test('chooseRoute says official whenever a key exists, having contacted nothing', () => {
  const c = O.chooseRoute({ apiKey: 'any-non-empty-value', preferOfficial: true });
  assert.strictEqual(c.route, 'official');
  // The proof that it is a preference and not an observation: the same answer for a key that
  // could not possibly work.
  const bogus = O.chooseRoute({ apiKey: 'definitely-not-a-real-key', preferOfficial: true });
  assert.strictEqual(bogus.route, 'official');
  assert.strictEqual(bogus.fallback, 'sgs');
});

test('with no key it reports sgs and marks it unsupported', () => {
  const c = O.chooseRoute({ apiKey: null });
  assert.strictEqual(c.route, 'sgs');
  assert.strictEqual(c.supported, false);
  assert.match(c.reason, /undocumented/);
});

// The harvest job must record what FETCHED. This asserts the job no longer stores the preference as
// the route — read from source, because the alternative is a live harvest in a unit test.
test('the harvest job records the route that ran, not the one preferred', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'sam-sgs-job.js'), 'utf8');
  assert.ok(/const ACTUAL_ROUTE = 'sgs'/.test(src),
    'the job must name the interface that actually fetched');
  assert.ok(!/route: routeChoice\.route/.test(src),
    'the job is still recording the PREFERENCE as the route');
  assert.ok(/preferred_route/.test(src),
    'the preference must still be reported, beside the actual route rather than instead of it');
});
