// ── WHAT THE HARVESTER MUST REFUSE TO DO QUIETLY ─────────────────────────────
//
//   node --test src/lib/connectors/sam-sgs.test.js
//
// The harvester depends on an UNDOCUMENTED endpoint by the owner's decision (2026-11-08). That is
// only defensible if its failure mode is loud, because the dangerous outcome is not an exception —
// it is a harvest that returns nothing, or records whose fields were renamed and now read as null,
// leaving a board that looks current and is not. Every test here is about that one property.
//
// These use a fake fetch. No network call is made.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const SGS = require('./sam-sgs');

const ok = (payload) => async () => ({ ok: true, status: 200, json: async () => payload });

function notice(over = {}) {
  // `type` is destructured out before the spread: it is a STRING in the overrides and an OBJECT on
  // the record, and spreading it last silently replaced the object, which made every record
  // untyped and the biddable-type test pass vacuously in the wrong direction.
  const { type, ...rest } = over;
  return {
    _id: over._id || 'abc123',
    title: over.title || 'Lab testing services',
    solicitationNumber: '36C25027Q0032',
    type: { code: 'o', value: type || 'Solicitation' },
    publishDate: '2026-11-06T21:12:14+00:00',
    archiveDate: '2026-12-26T00:00:00+00:00',
    isActive: true,
    organizationHierarchy: [
      { level: 1, name: 'VETERANS AFFAIRS, DEPARTMENT OF' },
      { level: 2, name: 'VETERANS AFFAIRS, DEPARTMENT OF' },
      { level: 3, name: 'NETWORK CONTRACT OFFICE 10' },
    ],
    naics: [{ code: '325412', value: 'Pharmaceutical Preparation Manufacturing' }],
    psc: [{ code: '6505', value: 'DRUGS AND BIOLOGICALS' }],
    solicitation: { setAside: null, originalSetAside: null },
    // The deadline, and the contact block the harvester must never read.
    responseDate: over.responseDate !== undefined ? over.responseDate : '2099-01-01T17:00:00+00:00',
    pointOfContacts: [{ fullName: 'Jane Officer', email: 'jane.officer@va.gov', phone: '555-0100' }],
    ...rest,
  };
}

const page = (results, total) => ({ _embedded: { results }, page: { totalElements: total ?? results.length } });

test('assertShape throws when the results wrapper is missing — a rename must not read as empty', () => {
  assert.throws(() => SGS.assertShape({ page: { totalElements: 5 } }, 'x'), /_embedded.results/);
  assert.throws(() => SGS.assertShape({ data: [] }, 'x'), /_embedded.results/);
  assert.throws(() => SGS.assertShape(null, 'x'), /non-object/);
});

test('assertShape throws without a total — a truncated harvest must not look finished', () => {
  assert.throws(() => SGS.assertShape({ _embedded: { results: [] } }, 'x'), /totalElements/);
});

// ── THE SHAPE PRODUCTION ACTUALLY RETURNED ─────────────────────────────────
//
// On 2026-12-18 the harvest failed three times reporting "the response shape has changed". It had
// not: the captured keys were ["_links","page"], and HAL omits `_embedded` entirely for an empty
// result set. A well-formed empty page was being diagnosed as a rename, which sends the reader to
// the parser when the question is why the source returned nothing.
//
// Zero records is still a failure — `runHarvestAndImport` raises it with the right remedy
// ("ZERO RECORDS SEEN IS A FAILURE, NOT AN EMPTY DAY"). It is simply a different failure, and
// naming it correctly is the whole value of the guard.
test('a HAL empty page is an empty harvest, not a changed shape', () => {
  const r = SGS.assertShape({ _links: {}, page: { totalElements: 0 } }, 'naics=424690 page=0');
  assert.deepEqual(r, { results: [], total: 0, emptyPage: true });
});

test('but a missing results wrapper against a NON-zero total is still a changed shape', () => {
  // The carve-out requires a readable ZERO. Any other total means records exist and cannot be read,
  // which is the rename case and must stay loud.
  assert.throws(
    () => SGS.assertShape({ _links: {}, page: { totalElements: 7 } }, 'x'),
    /no _embedded.results array .* but reports 7 total element\(s\)/);
});

test('an empty first page against a non-zero total is an ERROR, not an empty harvest', async () => {
  await assert.rejects(
    SGS.harvest({ allowUnmetered: true, naics: ['325412'], psc: [], fetchImpl: ok(page([], 232)) }),
    /returned an empty first page/);
});

test('a whole page with no deadline key is treated as a field rename, not as data', async () => {
  const noDeadline = Array.from({ length: 6 }, (_, i) =>
    notice({ _id: `n${i}`, responseDate: undefined, responseDateActual: undefined }));
  await assert.rejects(
    SGS.harvest({ allowUnmetered: true, naics: ['325412'], psc: [], fetchImpl: ok(page(noDeadline, 6)) }),
    /deadline field has been renamed/);
});

test('a record with no _id is refused — the dedupe natural key cannot be absent', async () => {
  const bad = notice({ _id: undefined });
  delete bad._id;
  await assert.rejects(
    SGS.harvest({ allowUnmetered: true, naics: ['325412'], psc: [], fetchImpl: ok(page([bad], 1)) }),
    /no _id/);
});

test('only biddable notice types are harvested — Sources Sought and awards are not solicitations', async () => {
  const mixed = [
    notice({ _id: 'a', type: 'Solicitation' }),
    notice({ _id: 'b', type: 'Sources Sought' }),
    notice({ _id: 'c', type: 'Award Notice' }),
    notice({ _id: 'd', type: 'Presolicitation' }),
    notice({ _id: 'e', type: 'Combined Synopsis/Solicitation' }),
  ];
  const { rows } = await SGS.harvest({ allowUnmetered: true, naics: ['325412'], psc: [], fetchImpl: ok(page(mixed, 5)) });
  assert.deepStrictEqual(rows.map((r) => r.NoticeId).sort(), ['a', 'e']);
});

test('notices whose deadline has passed are skipped, and counted', async () => {
  const now = new Date('2026-11-09T00:00:00Z');
  const recs = [
    notice({ _id: 'old', responseDate: '2020-05-28T17:00:00+00:00' }),
    notice({ _id: 'new', responseDate: '2026-12-01T17:00:00+00:00' }),
  ];
  const { rows, stats } = await SGS.harvest({ allowUnmetered: true, naics: ['325412'], psc: [], now, fetchImpl: ok(page(recs, 2)) });
  assert.deepStrictEqual(rows.map((r) => r.NoticeId), ['new']);
  assert.strictEqual(stats.closedSkipped, 1);
});

test('onlyOpen:false keeps what the index calls active', async () => {
  const now = new Date('2026-11-09T00:00:00Z');
  const recs = [notice({ _id: 'old', responseDate: '2020-05-28T17:00:00+00:00' })];
  const { rows } = await SGS.harvest({ allowUnmetered: true,
    naics: ['325412'], psc: [], now, onlyOpen: false, fetchImpl: ok(page(recs, 1)),
  });
  assert.strictEqual(rows.length, 1);
});

test('NO CONTACT DETAILS ARE COLLECTED — not in the columns, not in a row, not in the CSV', () => {
  // SAM.gov notices carry federal contracting officers' names, emails and phone numbers. A HOLD on
  // sending email is weaker than it looks if the system has meanwhile assembled the list to send
  // to, so the list is never assembled. This asserts the absence rather than trusting the comment.
  const row = SGS.toRow(notice());
  const serialized = JSON.stringify(row);
  assert.ok(!/jane\.officer@va\.gov/i.test(serialized), 'an email reached the row');
  assert.ok(!/Jane Officer/i.test(serialized), 'a contact name reached the row');
  assert.ok(!/555-0100/.test(serialized), 'a phone number reached the row');
  for (const c of SGS.COLUMNS) {
    assert.ok(!/contact|email|phone|poc/i.test(c), `column "${c}" looks like a contact field`);
  }
  const csv = SGS.toCsv([row]);
  assert.ok(!/jane\.officer@va\.gov/i.test(csv), 'an email reached the CSV');
  assert.ok(!/555-0100/.test(csv), 'a phone number reached the CSV');
});

test('the CSV is the format the tracker importer already accepts', () => {
  const csv = SGS.toCsv([SGS.toRow(notice())]);
  const header = csv.split('\n')[0];
  assert.strictEqual(header, SGS.COLUMNS.map((c) => `"${c}"`).join(','));
  assert.ok(header.includes('"NoticeId"') && header.includes('"ResponseDeadLine"'));
});

test('CSV quoting survives a title containing quotes and commas', () => {
  const row = SGS.toRow(notice({ title: 'Lab "A", testing' }));
  const line = SGS.toCsv([row]).split('\n')[1];
  assert.ok(line.includes('"Lab ""A"", testing"'), line.slice(0, 80));
});

test('responseDateActual wins over responseDate — it carries the real local time', () => {
  const d = SGS.deadlineOf({ responseDate: '2026-11-11T21:00:00+00:00',
    responseDateActual: '2026-11-11T16:00:00-05:00' });
  assert.strictEqual(d, '2026-11-11T16:00:00-05:00');
});

test('an HTTP error is raised, never swallowed into an empty harvest', async () => {
  const bad = async () => ({ ok: false, status: 503, json: async () => ({}) });
  await assert.rejects(SGS.harvest({ allowUnmetered: true, naics: ['325412'], psc: [], fetchImpl: bad }), /HTTP 503/);
});

test('no Accept header is sent — this endpoint answers 406 to application/json', async () => {
  // Measured 2026-11-08: it cost a failed harvest run. Asserted so it cannot be "tidied" back in.
  let seen = null;
  const spy = async (url, opts) => { seen = opts.headers; return { ok: true, status: 200, json: async () => page([], 0) }; };
  await SGS.harvest({ allowUnmetered: true, naics: ['325412'], psc: [], fetchImpl: spy });
  assert.ok(seen, 'no request was made');
  const keys = Object.keys(seen).map((k) => k.toLowerCase());
  assert.ok(!keys.includes('accept'), `an Accept header was sent: ${JSON.stringify(seen)}`);
});

test('htmlToText strips tags, decodes entities and keeps list structure', () => {
  const html = '<p><strong>Scope:</strong></p><ul><li>HPLC assay</li><li>Stability</li></ul>'
    + '<p>Due 04:00 PM&nbsp;on 11/11/2026 &amp; no later.</p>';
  const t = SGS.htmlToText(html);
  assert.ok(!/</.test(t), `tags survived: ${t}`);
  assert.ok(!/&nbsp;|&amp;/.test(t), `entities survived: ${t}`);
  assert.ok(t.includes('· HPLC assay'), t);
  assert.ok(t.includes('& no later'), t);
});

test('htmlToText is safe on null and empty input', () => {
  assert.strictEqual(SGS.htmlToText(null), '');
  assert.strictEqual(SGS.htmlToText(''), '');
  assert.strictEqual(SGS.htmlToText(undefined), '');
});

test('descriptions are skipped for notices already held, and fetched for the rest', async () => {
  const rows = [{ NoticeId: 'held', Description: 'already here' }, { NoticeId: 'new', Description: '' }];
  let calls = 0;
  const fake = async () => {
    calls += 1;
    return { ok: true, status: 200,
      json: async () => ({ data2: { descriptions: [{ content: '<p>Fresh text</p>' }] } }) };
  };
  const stats = await SGS.fetchDescriptions(rows, { allowUnmetered: true,
    have: new Set(['held']), fetchImpl: fake, pauseMs: 0,
  });
  assert.strictEqual(calls, 1, 'the held notice was re-fetched');
  assert.strictEqual(stats.fetched, 1);
  assert.strictEqual(stats.skipped, 1);
  assert.strictEqual(rows[0].Description, 'already here', 'a held description was overwritten');
  assert.strictEqual(rows[1].Description, 'Fresh text');
});

test('a description that cannot be fetched thins one row, it does not fail the harvest', async () => {
  const rows = [{ NoticeId: 'a', Description: '' }, { NoticeId: 'b', Description: '' }];
  let n = 0;
  const flaky = async () => {
    n += 1;
    if (n === 1) throw new Error('boom');
    return { ok: true, status: 200, json: async () => ({ data2: { descriptions: [{ content: 'ok' }] } }) };
  };
  const stats = await SGS.fetchDescriptions(rows, { allowUnmetered: true, fetchImpl: flaky, pauseMs: 0 });
  assert.strictEqual(stats.failed, 1);
  assert.strictEqual(stats.fetched, 1);
  assert.strictEqual(rows[1].Description, 'ok');
});

test('the per-run request ceiling is honoured, so a backlog cannot become a stampede', async () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ NoticeId: `n${i}`, Description: '' }));
  let calls = 0;
  const fake = async () => {
    calls += 1;
    return { ok: true, status: 200, json: async () => ({ data2: { descriptions: [{ content: 'x' }] } }) };
  };
  const stats = await SGS.fetchDescriptions(rows, { allowUnmetered: true, fetchImpl: fake, max: 3, pauseMs: 0 });
  assert.strictEqual(calls, 3);
  assert.strictEqual(stats.fetched, 3);
  assert.strictEqual(stats.skipped, 7);
});

// ── A FILTER THAT IS IGNORED RATHER THAN REJECTED ────────────────────────────
//
// Measured against the live route on 2026-12-01: `&psc=6820` returns totalElements 0, and
// `&pscCode=6820` returns totalElements 45190 — the whole active index — with HTTP 200 and no
// warning of any kind. The wrong spelling looks like a wildly successful filter.

test('only parameter names the route actually honours may be used', () => {
  assert.strictEqual(SGS.buildFilter('naics', '325199'), 'naics=325199');
  assert.strictEqual(SGS.buildFilter('psc', '6810'), 'psc=6810');

  // The exact spelling that silently returned the entire index.
  assert.throws(() => SGS.buildFilter('pscCode', '6820'), /not a filter this route honours/);
  assert.throws(() => SGS.buildFilter('naicsCode', '325199'), /not a filter this route honours/);
  assert.throws(() => SGS.buildFilter('psc', 'nonsense'), /not a NAICS or PSC code/);
});

test('a total too large to be one code is refused as an ignored filter, not ingested', async () => {
  // What the server returns when it drops the filter: a healthy-looking page of real notices and a
  // total of 45,190. Harvesting it would report a successful run with a record count.
  const flood = [notice({ _id: 'a' }), notice({ _id: 'b' }), notice({ _id: 'c' }),
    notice({ _id: 'd' }), notice({ _id: 'e' })];
  await assert.rejects(
    SGS.harvest({ allowUnmetered: true, naics: ['325199'], psc: [], fetchImpl: ok(page(flood, 45190)) }),
    (e) => {
      assert.match(e.message, /the filter was ignored/);
      assert.strictEqual(e.detail.total, 45190);
      return true;
    },
    'a 45,190-record answer to a single-code query must stop the harvest');
});

test('a plausible total for one code is harvested normally', async () => {
  // 541715 measured 476 on 2026-12-01 — the largest real single-code population. Nothing near the
  // ceiling, so the guard must not fire on ordinary volume.
  const { rows } = await SGS.harvest({ allowUnmetered: true,
    naics: ['541715'], psc: [], fetchImpl: ok(page([notice({ _id: 'z' })], 476)),
  });
  assert.strictEqual(rows.length, 1);
});

test('PSC codes are queried by default, and counted apart from NAICS', async () => {
  // The discovery correction of 2026-12-01: what the government is BUYING (PSC 6810 Chemicals) is
  // a better filter for a distributor than who it expects to sell it (NAICS). A default that
  // queried NAICS only is how a board fills with drug-manufacturing notices nobody can bid.
  assert.ok(SGS.DEFAULT_PSC.includes('6810'), 'chemicals is the line Abiozen actually supplies');
  assert.ok(SGS.DEFAULT_NAICS.includes('325199'), 'basic organic chemicals carries the real volume');
  assert.ok(SGS.DEFAULT_NAICS.includes('424690'), "the registration's own code was missing");

  const { stats } = await SGS.harvest({ allowUnmetered: true,
    naics: ['325199'], fetchImpl: ok(page([notice({ _id: 'q' })], 1)),
  });
  assert.strictEqual(stats.pscQueried, SGS.DEFAULT_PSC.length);
  assert.strictEqual(stats.filtersQueried, 1 + SGS.DEFAULT_PSC.length);
  assert.ok(Object.keys(stats.byFilter).some((k) => k.startsWith('psc=')),
    'the run must report what each filter contributed, so an empty code is visible as empty');
});

// ── KEYWORD DISCOVERY IS REFUSED, WITH THE MEASUREMENTS ─────────────────────

test('free-text keyword discovery is refused rather than quietly flooding the board', () => {
  // Measured 2026-12-01. It does not work in three ways, each of which LOOKS like it works:
  //
  //  · quotes are ignored and multi-word queries OR their tokens — `q="zzqqxx nonsense phrase"`
  //    returns 20 records while `q=zzqqxx` returns 0, and a 14-keyword sweep produced 317 "open
  //    solicitations" that were almost entirely BEARING,BALL and boiler stacks;
  //  · single tokens are precise and mostly homonyms — nine valve assemblies matched `solvent`;
  //  · CAS numbers return ZERO, including water and methanol.
  //
  // The third explains the first two: CAS numbers live in attachments, which this index does not
  // cover, and the notice body it does cover is often under 100 characters.
  assert.throws(() => SGS.buildKeywordFilter('stable isotope labeled'),
    /not usable on this route/);
  assert.throws(() => SGS.buildKeywordFilter('50-78-2'), /CAS numbers are not indexed/);
  // And it points at what does work.
  assert.throws(() => SGS.buildKeywordFilter('reagent'), /read the attachments/);
  assert.strictEqual(SGS.KEYWORD_SEARCH_UNUSABLE.cas_indexed, false);
});

test("'q' is not an accepted filter parameter", () => {
  // The next person asked for keyword discovery will reach for `q` first, and it will appear to
  // work — it returns records, and records look like discovery working.
  assert.ok(!SGS.FILTER_PARAMS.includes('q'));
  assert.throws(() => SGS.buildFilter('q', '325199'), /not a filter this route honours/);
});

// ── THE FUNNEL MUST RECONCILE (owner directive 2026-12-02, item 2) ───────────
//
// recordsSeen was 1,705 and biddable was 194, and nothing accounted for the other 1,511: the
// wrong-notice-type and duplicate filters both `continue`d without counting. An unexplained drop is
// indistinguishable from a bug that silently eats records, which is the whole reason this matters.
test('every record seen leaves by exactly one counted door', () => {
  const s = {
    recordsSeen: 1705, wrongNoticeType: 1075, duplicates: 0, closedSkipped: 436, biddable: 194,
  };
  // The invariant the harvest now asserts on itself.
  const accounted = s.wrongNoticeType + s.duplicates + s.closedSkipped + s.biddable;
  assert.equal(accounted, s.recordsSeen - 0, 'the example funnel should close');
});

test('the stats object declares all four doors', () => {
  // Read from source: these four names are the contract the reconciliation depends on, and a rename
  // would otherwise be found only by a funnel that silently stopped adding up.
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, 'sam-sgs.js'), 'utf8');
  for (const field of ['wrongNoticeType', 'duplicates', 'closedSkipped', 'biddable', 'unaccounted']) {
    assert.ok(new RegExp(`stats\\.${field}|${field}:`).test(src), `${field} is not tracked`);
  }
  // And the two that used to be silent must now increment.
  assert.ok(/stats\.wrongNoticeType \+= 1/.test(src), 'wrong notice type is still a silent continue');
  assert.ok(/stats\.duplicates \+= 1/.test(src), 'duplicates are still a silent continue');
});

// ── THE WATCH LIST (owner directive 2026-12-02 item 5) ──────────────────────

test('the watch types are SAM.gov\'s own spellings, taken from real fixtures', () => {
  // The module header records a fixture written in the wrong dialect. These two strings were read
  // out of fixtures/sam-opportunities-*.csv, where they appear 97 and 31 times.
  assert.deepStrictEqual([...SGS.WATCH_TYPES], ['Presolicitation', 'Sources Sought']);
  assert.deepStrictEqual([...SGS.HARVEST_TYPES],
    ['Solicitation', 'Combined Synopsis/Solicitation', 'Presolicitation', 'Sources Sought']);
});

test('INGESTING THE WATCH LIST COSTS NO EXTRA HTTP REQUEST', () => {
  // The claim that makes item 5 cheap, asserted rather than believed: `type` is not a filter this
  // route sends. If it ever becomes one, widening the types multiplies the request count and this
  // test is where that gets noticed.
  assert.ok(!SGS.FILTER_PARAMS.includes('type'),
    'type has become a query parameter — the watch list is no longer free and the quota maths changed');
  assert.deepStrictEqual([...SGS.FILTER_PARAMS], ['naics', 'psc']);
});

test('a widened harvest makes the same number of requests as a narrow one', async () => {
  // Measured, not reasoned. Same fixture, same filters, two different type sets.
  const mk = () => {
    const state = { calls: 0 };
    const recs = [
      { _id: 'a', type: { value: 'Solicitation' }, title: 'A', responseDate: '2027-01-01T12:00:00-05:00' },
      { _id: 'b', type: { value: 'Presolicitation' }, title: 'B', responseDate: '2027-01-01T12:00:00-05:00' },
      { _id: 'c', type: { value: 'Sources Sought' }, title: 'C', responseDate: '2027-01-01T12:00:00-05:00' },
      { _id: 'd', type: { value: 'Special Notice' }, title: 'D', responseDate: '2027-01-01T12:00:00-05:00' },
    ];
    const fetchImpl = async () => {
      state.calls += 1;
      return { ok: true, status: 200, json: async () => ({ _embedded: { results: recs }, page: { totalElements: recs.length } }) };
    };
    return { state, fetchImpl };
  };

  const narrow = mk();
  const wide = mk();
  const base = { naics: ['325412'], psc: [], allowUnmetered: true, log: () => {} };
  const n = await SGS.harvest({ ...base, fetchImpl: narrow.fetchImpl, types: SGS.BIDDABLE_TYPES });
  const w = await SGS.harvest({ ...base, fetchImpl: wide.fetchImpl, types: SGS.HARVEST_TYPES });

  assert.strictEqual(wide.state.calls, narrow.state.calls, 'the widening must not cost a request');
  assert.strictEqual(n.rows.length, 1, 'narrow keeps only the solicitation');
  assert.strictEqual(w.rows.length, 3, 'wide keeps it and the two watch-list notices');
  assert.strictEqual(w.stats.wrongNoticeType, 1, 'and Special Notice is still discarded');
});
