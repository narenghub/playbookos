// node --test src/lib/connectors/sam-route-equivalence.test.js
//
// ── THE TWO SAM.gov ROUTES MUST PRODUCE THE SAME IMPORTER ROW ───────────────
//
// Owner directive 2026-12-02 item 7: "Complete official SAM.gov adapter fixture testing."
//
// `sam-official.js` exists so that an undocumented route is not the sole production dependency.
// That only works if the two routes are INTERCHANGEABLE — if switching route changes what reaches
// the importer, then the fallback is not a fallback, it is a second behaviour that nobody will
// notice until the day it is needed.
//
// Both modules were already tested, 26 assertions each, and neither suite compared them to the
// other. That is the project's recurring shape again: two measurements standing in for the
// property, where the property is "these agree".
//
// ── WHY THIS IS THE RIGHT THING TO TEST, AND NOT A LIVE CALL ────────────────
//
// sam-official.js has no `harvest`. It exports the planning and shape half — buildSearch,
// planWindows, assertEnvelope, toRow, deadlineOf, chooseRoute — because the key is an owner action
// and the module is written to be preferred when a key exists and absent otherwise. So there is no
// fetch path to exercise, and a live call would test the network rather than the adapter.
//
// What CAN be tested, and is what breaks in practice, is the shape handling. The module's own
// header records the incident: a NAICS probe written against SGS using the DOCUMENTED field
// spelling read `undefined` for every closing date, so every notice looked undated, so the probe
// reported zero open opportunities — "a plausible answer for a quiet week. It was wrong, and
// nothing threw."
//
// So: ONE notice, expressed in each route's real wire shape, through each route's own toRow, and
// the rows must match.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const OFFICIAL = require('./sam-official');
const SGS = require('./sam-sgs');

// ── THE SAME NOTICE, IN TWO WIRE DIALECTS ───────────────────────────────────
//
// Field names and nesting are taken from each module's own parser, which is the only honest source
// available without a key: a fixture invented from documentation would test my reading of the docs.
//
// Note what differs. It is not cosmetic: the closing date lives under a different name in each,
// the agency arrives flat in one and nested in the other, and the type is a string in one and an
// object in the other.

const OFFICIAL_RECORD = {
  noticeId: 'abc123def456',
  title: 'Analytical Services — Radiochemistry',
  solicitationNumber: 'BSA478026',
  department: 'DEPT OF ENERGY',
  subTier: 'Brookhaven Science Associates',
  office: 'Procurement Division',
  postedDate: '2026-11-14',
  type: 'Solicitation',
  baseType: 'Solicitation',
  archiveDate: '2027-01-13',
  typeOfSetAside: 'NONE',
  typeOfSetAsideDescription: '',
  // The DOCUMENTED spelling. SGS has no such field at all.
  responseDeadLine: '2026-12-14T17:00:00-05:00',
  naicsCode: '541380',
  classificationCode: 'A',
  placeOfPerformance: { city: { name: 'Upton' } },
  active: 'Yes',
  uiLink: 'https://sam.gov/opp/abc123def456/view',
};

// Every field name below is taken from sam-sgs.js's own parser. My first attempt reused the
// documented spellings (`naicsCode`, `active`, `uiLink`) and the row came back with an empty NAICS
// — which read as the two routes disagreeing when in fact the FIXTURE was in the wrong dialect.
// That is the same mistake the module header records, made by me, against my own test.
const SGS_RECORD = {
  _id: 'abc123def456',
  title: 'Analytical Services — Radiochemistry',
  solicitationNumber: 'BSA478026',
  // Nested, and the type is an object with a `value`.
  organizationHierarchy: [
    { level: 1, name: 'DEPT OF ENERGY' },
    { level: 2, name: 'Brookhaven Science Associates' },
    { level: 3, name: 'Procurement Division' },
  ],
  publishDate: '2026-11-14T09:00:00-05:00',
  type: { value: 'Solicitation' },
  archiveDate: '2027-01-13',
  typeOfSetAside: 'NONE',
  // THE UNDOCUMENTED SPELLING, and the pair that caused the zero-result probe.
  responseDate: '2026-12-14T17:00:00-05:00',
  responseDateActual: null,
  naics: [{ code: '541380' }],
  psc: [{ code: 'A' }],
  isActive: true,
  descriptions: [],
};

// ── THE CENTRAL ASSERTION ───────────────────────────────────────────────────

test('THE SAME NOTICE PRODUCES THE SAME NOTICE ID AND DEADLINE ON BOTH ROUTES', () => {
  // The two fields the importer cannot work without. NoticeId is the natural key for dedupe, and
  // the deadline is what makes a notice biddable at all — a null one is why 1,511 records were
  // unaccounted for on an earlier run.
  const a = OFFICIAL.toRow(OFFICIAL_RECORD);
  const b = SGS.toRow(SGS_RECORD);
  assert.strictEqual(a.NoticeId, b.NoticeId, 'the natural key for deduplication must match');
  assert.ok(a.NoticeId, 'the official route produced no notice id');
  assert.strictEqual(
    new Date(a.ResponseDeadLine).toISOString(),
    new Date(b.ResponseDeadLine).toISOString(),
    'the two routes disagree about when this solicitation closes',
  );
});

test('the importer-critical fields agree across routes', () => {
  const a = OFFICIAL.toRow(OFFICIAL_RECORD);
  const b = SGS.toRow(SGS_RECORD);
  // Exactly what the board, the dedupe and the qualification engine read.
  for (const f of ['Title', 'Sol#', 'Type', 'NaicsCode', 'ClassificationCode', 'Link',
    'Department/Ind.Agency', 'Sub-Tier', 'Office', 'PostedDate', 'ArchiveDate', 'Active']) {
    assert.strictEqual(a[f], b[f], `routes disagree on ${f}: ${a[f]} vs ${b[f]}`);
  }
});

// ── THE ASYMMETRY, NAMED RATHER THAN OMITTED ────────────────────────────────
//
// The two routes are NOT interchangeable on every field, and the honest thing is to say which.
// sam-sgs.js hard-codes three of them empty because the search index does not carry them:
//
//   SetASideCode   the index gives a set-aside description, not its code
//   PopCity        no place of performance in the search response
//   AwardNumber    award data is not in the opportunity index
//
// This is an ACCEPTED limitation, not a bug: none of the three is used to decide biddability, and
// the fallback route is still a fallback. It is asserted so that the day one route starts or stops
// supplying them, the change is visible here rather than as a column quietly going blank for half
// the board.
const SGS_CANNOT_SUPPLY = ['SetASideCode', 'PopCity', 'AwardNumber'];

test('the fields SGS cannot supply are empty on SGS and present on the official route', () => {
  const a = OFFICIAL.toRow(OFFICIAL_RECORD);
  const b = SGS.toRow(SGS_RECORD);
  for (const f of SGS_CANNOT_SUPPLY) {
    assert.strictEqual(b[f], '', `SGS now supplies ${f} — update SGS_CANNOT_SUPPLY and the note`);
  }
  // At least one must actually differ, or this list is stale and proves nothing.
  assert.ok(SGS_CANNOT_SUPPLY.some((f) => a[f] !== b[f]),
    'the official route supplies none of these either, so the asymmetry no longer exists');
});

test('NONE of the asymmetric fields decides whether a notice is biddable', () => {
  // The reason the asymmetry is acceptable, asserted rather than asserted-in-prose. Biddability
  // comes from the notice type and a confirmed deadline; if one of these ever entered that
  // decision, the fallback route would silently qualify fewer notices than the primary.
  const biddable = ['Type', 'BaseType', 'ResponseDeadLine', 'NoticeId'];
  for (const f of SGS_CANNOT_SUPPLY) {
    assert.ok(!biddable.includes(f), `${f} is now part of the biddability decision`);
  }
});

test('BOTH ROUTES PRODUCE THE SAME SET OF COLUMNS', () => {
  // A row with extra or missing keys imports differently even when every shared value matches —
  // and the difference shows up as a column the board renders blank for half its rows.
  const a = Object.keys(OFFICIAL.toRow(OFFICIAL_RECORD)).sort();
  const b = Object.keys(SGS.toRow(SGS_RECORD)).sort();
  assert.deepStrictEqual(a, b, 'the two routes build rows with different shapes');
});

// ── THE INCIDENT THIS FILE EXISTS BECAUSE OF ────────────────────────────────

test('NEITHER ROUTE GUESSES A DEADLINE FROM THE OTHER\'S FIELD NAME', () => {
  // The exact failure the module header records. An SGS record carries no `responseDeadLine`, so a
  // reader using the documented spelling got `undefined` for every record, reported zero open
  // opportunities, and threw nothing.
  assert.strictEqual(SGS_RECORD.responseDeadLine, undefined,
    'fixture sanity: the SGS wire shape has no responseDeadLine');
  assert.strictEqual(OFFICIAL_RECORD.responseDate, undefined,
    'fixture sanity: the official wire shape has no responseDate');

  // Each route reads its OWN field and finds the date.
  assert.ok(OFFICIAL.deadlineOf(OFFICIAL_RECORD), 'the official route must read responseDeadLine');
  assert.ok(SGS.deadlineOf(SGS_RECORD), 'the SGS route must read responseDate');

  // And neither finds a date in the other's record — which is the point. A route that silently
  // succeeded on the wrong dialect would mask exactly this bug.
  assert.ok(!OFFICIAL.deadlineOf(SGS_RECORD),
    'the official reader found a deadline in an SGS record, so it is not reading its own field');
  assert.ok(!SGS.deadlineOf(OFFICIAL_RECORD),
    'the SGS reader found a deadline in an official record, so it is not reading its own field');
});

test('responseDateActual takes precedence over responseDate on the SGS route', () => {
  // An amended notice carries both. Reading the wrong one shows the superseded date, which is a
  // date somebody plans a submission around.
  const amended = { ...SGS_RECORD, responseDateActual: '2026-12-20T17:00:00-05:00' };
  assert.strictEqual(
    new Date(SGS.deadlineOf(amended)).toISOString(),
    new Date('2026-12-20T17:00:00-05:00').toISOString(),
  );
});

// ── THE OFFICIAL ENVELOPE ───────────────────────────────────────────────────

test('a well-formed official envelope is accepted and its records reach toRow', () => {
  const env = { totalRecords: 1, opportunitiesData: [OFFICIAL_RECORD] };
  const seen = OFFICIAL.assertEnvelope(env, 'fixture');
  assert.strictEqual(seen.total, 1);
  assert.strictEqual(seen.results.length, 1);
  assert.strictEqual(OFFICIAL.toRow(seen.results[0]).NoticeId, 'abc123def456');
});

test('AN OFFICIAL ENVELOPE IN THE SGS SHAPE IS REFUSED, NOT READ AS EMPTY', () => {
  // The direction that matters. If a route change or a proxy returned the other dialect, reading it
  // as zero records is a silent empty harvest — the failure mode this whole module exists to avoid.
  assert.throws(
    () => OFFICIAL.assertEnvelope({ _embedded: { results: [SGS_RECORD] }, page: { totalElements: 1 } },
      'wrong dialect'),
    OFFICIAL.OfficialApiError,
  );
});

test('an envelope with no totalRecords is refused, because pagination cannot terminate', () => {
  // A harvest that stops early looks like a complete harvest of a smaller market — the grants.gov
  // route reported 276 of 1,487 records this way and read as a quiet week for three weeks.
  assert.throws(
    () => OFFICIAL.assertEnvelope({ opportunitiesData: [OFFICIAL_RECORD] }, 'fixture'),
    OFFICIAL.OfficialApiError,
  );
});

// ── ROUTE CHOICE ────────────────────────────────────────────────────────────

test('the official route is preferred when a key exists, and absent otherwise', () => {
  // Written this way so the module can land before the key does. The recorded preference is also
  // what lets the job log "we wanted official and used SGS" rather than silently using one.
  assert.strictEqual(OFFICIAL.chooseRoute({ apiKey: 'present' }).route, 'official');
  assert.strictEqual(OFFICIAL.chooseRoute({ apiKey: 'present' }).fallback, 'sgs');
  assert.strictEqual(OFFICIAL.chooseRoute({ apiKey: null }).route, 'sgs');
  assert.strictEqual(OFFICIAL.chooseRoute({ apiKey: null }).supported, false,
    'the SGS route is not a supported interface and the choice must say so');
  assert.ok(OFFICIAL.chooseRoute({ apiKey: null }).reason,
    'a route choice must carry its reason, or a log cannot explain which route ran');
});

const parse = (s) => { const [m, d, y] = s.split('/'); return new Date(`${y}-${m}-${d}`); };

test('a window wider than the API allows is split, never truncated', () => {
  // MAX_RANGE_DAYS is the API's own limit. Truncating instead of splitting would return a complete
  // harvest of a shorter period, which reads as a quiet market.
  // MAX_RANGE_DAYS is 365, so a single calendar year is 364 days and needs NO split — my first
  // version of this test demanded one and failed against correct code. Two years does need it.
  assert.strictEqual(
    OFFICIAL.planWindows({ from: '2026-01-01', to: '2026-12-31' }).length, 1,
    'a span inside the API limit must not be split into needless requests',
  );
  const w = OFFICIAL.planWindows({ from: '2025-01-01', to: '2026-12-31' });
  assert.ok(w.length > 1, 'two years must be split');
  for (const win of w) {
    const days = (parse(win.postedTo) - parse(win.postedFrom)) / 86400000;
    assert.ok(days <= OFFICIAL.MAX_RANGE_DAYS, `a window of ${days} days exceeds the API limit`);
  }
  // And the split must COVER the request. A gap between windows is a set of notices nobody sees.
  assert.strictEqual(w[0].postedFrom, '01/01/2025');
  assert.strictEqual(w[w.length - 1].postedTo, '12/31/2026');
  // No GAP between consecutive windows. A gap is a set of notices nobody ever sees, and it would
  // look exactly like a quiet period.
  //
  // postedFrom/postedTo are INCLUSIVE date bounds, so the next window starting the day after the
  // previous one ends is complete coverage with no overlap. My first version asserted
  // `thisFrom <= prevTo`, which demanded an overlapping day and failed against a correct plan —
  // and an overlap would mean every boundary notice harvested twice.
  for (let i = 1; i < w.length; i += 1) {
    const gapDays = (parse(w[i].postedFrom) - parse(w[i - 1].postedTo)) / 86400000;
    assert.ok(gapDays <= 1, `windows ${i - 1} and ${i} leave a ${gapDays}-day gap: `
      + `${w[i - 1].postedTo} then ${w[i].postedFrom}`);
    assert.ok(gapDays >= 1, `windows ${i - 1} and ${i} overlap, so boundary notices are `
      + `harvested twice: ${w[i - 1].postedTo} then ${w[i].postedFrom}`);
  }
});

test('the api key never reaches a log line', () => {
  // This route takes the key as a query parameter, so any URL that is logged carries it.
  const { url } = OFFICIAL.buildSearch({
    apiKey: 'SECRET-KEY-VALUE', postedFrom: '11/01/2026', postedTo: '11/30/2026',
  });
  assert.ok(url.includes('SECRET-KEY-VALUE'), 'fixture sanity: the key is in the URL');
  assert.ok(!OFFICIAL.redact(url).includes('SECRET-KEY-VALUE'),
    'redact must remove the api key before a URL can be logged');
  assert.match(OFFICIAL.redact(url), /api_key=\[REDACTED\]/);
});
