'use strict';
// ── ESTATENEX connectors, normalisation and imports — pure-function tests ─────
// Every fixture here is SYNTHETIC. No real listing, owner or defendant appears in this repository.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { normalizePin, normalizeStreet, splitLakeAddress, canonicalAddress } = require('./normalize');
const { robotsRules, robotsAllows, politeClient, userAgent } = require('./http');
const { parseSalesList, parseSaleDetail, saleTimestamp } = require('./connectors/lake-sheriff');
const { parseCsv, validateAuctionCsv, chicagoTimestamp } = require('./imports');

test('PINs: digits only, Lake display format, nothing guessed', () => {
  assert.deepEqual(normalizePin('05-27-401-010'), { pin: '0527401010', display: '05-27-401-010' });
  assert.equal(normalizePin('n/a'), null);
  assert.equal(normalizePin('12'), null);
});

test('streets: USPS abbreviations, directions, units', () => {
  assert.equal(normalizeStreet('123 North Example Drive'), '123 N EXAMPLE DR');
  assert.equal(normalizeStreet('45 Sample Court Apt 2B'), '45 SAMPLE CT UNIT 2B');
  assert.equal(normalizeStreet('9 Test Ave #4'), '9 TEST AVE UNIT 4');
  // A street NAMED for a suffix word keeps it as the name.
  assert.equal(normalizeStreet('10 Court Street'), '10 COURT ST');
});

test('Lake County addresses split on the longest known municipality, or stay unsplit', () => {
  assert.deepEqual(splitLakeAddress('100 EXAMPLE LANE ROUND LAKE BEACH IL 60073'),
    { street: '100 EXAMPLE LN', municipality: 'ROUND LAKE BEACH', state: 'IL', zip: '60073' });
  assert.equal(splitLakeAddress('100 EXAMPLE LANE ROUND LAKE IL 60073').municipality, 'ROUND LAKE');
  assert.equal(splitLakeAddress('100 EXAMPLE LANE NOWHERESVILLE IL 60099').municipality, null);
  assert.deepEqual(splitLakeAddress('100 EXAMPLE DRIVE NORTH BARRINGTON IL'), { street: '100 EXAMPLE DR', municipality: 'NORTH BARRINGTON', state: 'IL', zip: null });
  assert.equal(canonicalAddress({ street: '1 A ST', municipality: 'ZION', state: 'IL', zip: '60099' }), '1 A ST, ZION, IL 60099');
});

test('robots: longest rule wins; empty Disallow allows; our token beats *', () => {
  const rules = robotsRules('User-agent: *\nDisallow: /foreclosureListings\nAllow: /foreclosureListings/public\n');
  assert.equal(robotsAllows(rules, '/foreclosureListings/abc'), false);
  assert.equal(robotsAllows(rules, '/foreclosureListings/public/x'), true);
  assert.equal(robotsAllows(rules, '/other'), true);
  assert.equal(robotsAllows(robotsRules('User-agent: *\nDisallow:\n'), '/anything'), true);
  const mine = robotsRules('User-agent: *\nDisallow: /\n\nUser-agent: playnexaone-estatenex\nDisallow: /private\n');
  assert.equal(robotsAllows(mine, '/public'), true);
});

test('the polite client refuses without a real contact, honours robots, stops on 403, caps requests', async () => {
  assert.throws(() => politeClient({ env: {} }), /ESTATENEX_CONTACT_EMAIL/);
  assert.match(userAgent({ ESTATENEX_CONTACT_EMAIL: 'ops@example.com' }), /contact: ops@example\.com/);
  const calls = [];
  const fake = (routes) => async (url) => { calls.push(url); const r = routes(url); return { status: r[0], text: async () => r[1] || '', headers: { get: () => null } }; };
  const env = { ESTATENEX_CONTACT_EMAIL: 'ops@example.com' };
  const noSleep = async () => {};
  const c1 = politeClient({ env, sleep: noSleep, fetchImpl: fake((u) => (u.endsWith('robots.txt') ? [200, 'User-agent: *\nDisallow: /x'] : [200, 'ok'])) });
  await assert.rejects(c1.get('https://example.test/x/1'), /robots\.txt disallows/);
  const c2 = politeClient({ env, sleep: noSleep, fetchImpl: fake((u) => (u.endsWith('robots.txt') ? [404] : [403])) });
  await assert.rejects(c2.get('https://example.test/a'), /refused access \(403\)/);
  assert.match(c2.notes()[0], /no robots\.txt published/);
  const c3 = politeClient({ env, sleep: noSleep, maxRequests: 2, fetchImpl: fake((u) => (u.endsWith('robots.txt') ? [404] : [200, 'ok'])) });
  await c3.get('https://example.test/a');
  await assert.rejects(c3.get('https://example.test/b'), /request limit/);
  const c4 = politeClient({ env, sleep: noSleep, fetchImpl: fake((u) => (u.endsWith('robots.txt') ? [404] : [200, '<h1>Please verify you are human</h1>'])) });
  await assert.rejects(c4.get('https://example.test/a'), /human-verification/);
  // An HTML source still stops on an unreadable robots.txt; a documented API does not consult it, and says so.
  const c6 = politeClient({ env, sleep: noSleep, fetchImpl: fake((u) => (u.endsWith('robots.txt') ? [403, 'Invalid URL'] : [200, 'ok'])) });
  await assert.rejects(c6.get('https://example.test/page'), /robots\.txt .* returned 403/);
  const before = calls.length;
  const c7 = politeClient({ env, accessMethod: 'api', sleep: noSleep, fetchImpl: fake((u) => (u.endsWith('robots.txt') ? [403, 'Invalid URL'] : [200, '{}'])) });
  assert.equal((await c7.get('https://api.example.test/query')).status, 200);
  assert.equal(calls.slice(before).some((u) => u.endsWith('robots.txt')), false, 'an API source never fetches robots.txt');
  assert.match(c7.notes()[0], /documented API/);
  const c5 = politeClient({ env, sleep: noSleep, maxRetries: 2, fetchImpl: fake((u) => (u.endsWith('robots.txt') ? [404] : [503])) });
  const r5 = await c5.get('https://example.test/a');
  assert.equal(r5.status, 503);
  assert.equal(c5.requests(), 4, 'robots + 1 try + 2 bounded retries');
});

const LIST_FIXTURE = `<html><body>Lake County, IL - Foreclosure Sales Listing (last updated: 12/7/2026 2:22:04 PM)
<table style="width:100%"><tr><th><h1>Lake County, IL</h1></th></tr></table>
<form><table><tr><td><label>Sheriff #:</label></td><td><input name="SheriffNumber"></td><td><label>Sales Date</label></td></tr></table></form>
<table class="table table-striped "><thead><tr><th class="hidden-print" aria-label="Property Link"></th>
<th>Sheriff #</th><th>Sales Date</th><th>Plaintiff</th><th>Defendant</th><th>Address</th></tr></thead>
<tr><td class="hidden-print"><a href="/Sales/SaleDetails?PropertyId=111">View Details</a></td>
<td>99000001</td><td>12/8/2026</td><td>EXAMPLE BANK NA</td><td>DOE</td><td>100 EXAMPLE LANE ZION IL 60099</td></tr>
<tr><td class="hidden-print"><a href="/Sales/SaleDetails?PropertyId=112">View Details</a></td>
<td>99000002</td><td>7/14/2026</td><td>SAMPLE MORTGAGE LLC</td><td>ROE</td><td>200 SAMPLE COURT ROUND LAKE BEACH IL 60073</td></tr>
</table></body></html>`;

test('CivilView list: rows keyed by Sheriff #, absolute detail links, page timestamp', () => {
  const r = parseSalesList(LIST_FIXTURE);
  assert.equal(r.recognised, true);
  assert.equal(r.sourceUpdated, '12/7/2026 2:22:04 PM');
  assert.equal(r.rows.length, 2);
  assert.deepEqual(r.rows[0], { sheriffNumber: '99000001', salesDate: '12/8/2026', plaintiff: 'EXAMPLE BANK NA', defendant: 'DOE',
    address: '100 EXAMPLE LANE ZION IL 60099', detailUrl: 'https://salesweb.civilview.com/Sales/SaleDetails?PropertyId=111' });
  assert.equal(parseSalesList('<table><tr><th>Something else</th></tr></table>').recognised, false, 'an unrecognised page is reported, not parsed into nothing');
});

test('CivilView detail: label/value pairs by label, unknown labels kept', () => {
  const d = parseSaleDetail('<table><tr><td>Sheriff #:</td><td>99000001</td></tr><tr><td>Parcel Number:</td><td>05-27-401-010</td></tr>'
    + '<tr><td>Approx. Judgment*:</td><td>$123,456.78</td></tr><tr><td>Opening Bid:</td><td>$98,000.00</td></tr><tr><td>Odd Label:</td><td>x</td></tr></table>');
  assert.equal(d.sheriffNumber, '99000001');
  assert.equal(d.pin, '05-27-401-010');
  assert.equal(d.judgmentAmount, '$123,456.78');
  assert.equal(d.openingBid, '$98,000.00');
  assert.equal(d.other['odd label'], 'x');
});

test('sale times are 9:30 AM Chicago, across daylight saving', () => {
  assert.equal(saleTimestamp('12/8/2026'), '2026-12-08T15:30:00.000Z');
  assert.equal(saleTimestamp('7/14/2026'), '2026-07-14T14:30:00.000Z');
  assert.equal(saleTimestamp('not a date'), null);
  assert.equal(chicagoTimestamp('2026-12-08', '10:00'), '2026-12-08T16:00:00.000Z');
});

test('CSV import validation: required provenance, the source\'s own site, no future observations', () => {
  const src = { base_url: 'https://www.dupagesheriff.org/foreclosureListings' };
  const ok = 'source_url,observed_on,address,city,zip,sale_date,opening_bid\n'
    + 'https://www.dupagesheriff.org/foreclosureListings/x1,2026-12-07,1 Example St,Wheaton,60187,2026-12-15,"$120,000"\n';
  const v = validateAuctionCsv(ok, src, '2026-12-07');
  assert.equal(v.rows.length, 1); assert.deepEqual(v.errors, []);
  const bad = 'source_url,observed_on,address,city\nhttps://elsewhere.example/x,2026-12-09,,Wheaton\n';
  const e = validateAuctionCsv(bad, src, '2026-12-07');
  assert.equal(e.rows.length, 0);
  assert.match(e.errors[0].error, /must be on www\.dupagesheriff\.org/);
  assert.match(e.errors[0].error, /future/);
  assert.match(e.errors[0].error, /address is required/);
  assert.match(validateAuctionCsv('address,city\n1 A St,X\n', src).errors[0].error, /missing required column\(s\): source_url, observed_on/);
  assert.deepEqual(parseCsv('a,b\n"x, y","he said ""hi"""\n'), [['a', 'b'], ['x, y', 'he said "hi"']]);
});

test('no EstateNex connector calls fetch directly — every request goes through the polite client', () => {
  const dir = path.join(__dirname, 'connectors');
  const offenders = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))
    .filter((f) => /\bfetch\s*\(|require\(['"](https?|axios|node-fetch|undici)['"]\)/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(offenders, []);
});

test('the contact address is normalised: angle brackets, quotes and mailto: are stripped; a placeholder-free invalid value still refuses', () => {
  assert.match(userAgent({ ESTATENEX_CONTACT_EMAIL: '<ops@example.com>' }), /contact: ops@example\.com\)$/);
  assert.match(userAgent({ ESTATENEX_CONTACT_EMAIL: ' "mailto:ops@example.com" ' }), /contact: ops@example\.com\)$/);
  assert.strictEqual(userAgent({ ESTATENEX_CONTACT_EMAIL: '<not an email>' }), null);
});
