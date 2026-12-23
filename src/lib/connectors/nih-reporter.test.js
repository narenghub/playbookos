'use strict';
const test = require('node:test');
const assert = require('node:assert');
const N = require('./nih-reporter');

// ── THE TESTS THAT MATTER HERE ARE THE EXCLUSIONS ──────────────────────────
//
// A connector's happy path is easy to see and easy to fix. What is hard to see is a field that
// should never leave the building quietly appearing in a projection, which is exactly how the
// Apollo problem would reappear one layer down. So the first four tests are about what is NOT
// there, and each one fails if the guarantee is removed.

const PROJECT = Object.freeze({
  project_num: '5R01GM123456-03',
  core_project_num: 'R01GM123456',
  appl_id: 10567890,
  project_title: 'Catalytic asymmetric synthesis of chiral intermediates',
  fiscal_year: 2026,
  award_amount: 487500,
  direct_cost_amt: 312000,
  indirect_cost_amt: 175500,
  activity_code: 'R01',
  project_start_date: '2024-09-01T00:00:00Z',
  project_end_date: '2029-08-31T00:00:00Z',
  award_notice_date: '2026-08-14T00:00:00Z',
  organization: {
    org_name: 'UNIVERSITY OF EXAMPLE',
    org_city: 'Madison',
    org_state: 'WI',
    org_country: 'UNITED STATES',
    dept_type: 'CHEMISTRY',
  },
  agency_ic_admin: { abbreviation: 'NIGMS', name: 'National Institute of General Medical Sciences' },
  terms: 'catalysis; chiral; asymmetric synthesis; intermediates',
  abstract_text: 'This project develops new catalytic methods for...',
  project_detail_url: 'https://reporter.nih.gov/project-details/10567890',
  // Present in the real API and deliberately never requested — if it arrives anyway it must not
  // survive normalisation.
  principal_investigators: [{ full_name: 'Jane Q Researcher', profile_id: 1234567 }],
  contact_pi_name: 'RESEARCHER, JANE Q',
});

test('no principal investigator survives normalisation, even when the API sends one', () => {
  const row = N.normalizeProject(PROJECT, { companyId: 'co-abiozen' });
  const serialised = JSON.stringify({ ...row, rawJson: undefined });
  assert.equal(/Jane Q Researcher/i.test(serialised), false, 'PI name reached the normalised row');
  assert.equal(/RESEARCHER, JANE/i.test(serialised), false, 'contact PI reached the normalised row');
  assert.equal(/profile_id/.test(serialised), false, 'PI profile id reached the normalised row');
  for (const k of Object.keys(row)) {
    assert.equal(/\bpi\b|investigator|contact/i.test(k), false, `row carries a field named '${k}'`);
  }
});

test('the customer-safe projection carries no abstract and no PI', () => {
  const row = N.normalizeProject(PROJECT, { companyId: 'co-abiozen' });
  const safe = N.toCustomerSafe(row);
  assert.equal('abstractText' in safe, false, 'the abstract reached a customer projection');
  assert.equal('rawJson' in safe, false, 'the raw payload reached a customer projection');
  const serialised = JSON.stringify(safe);
  assert.equal(/Jane Q Researcher/i.test(serialised), false);
  assert.equal(/develops new catalytic methods/i.test(serialised), false,
    'abstract text reached a customer projection');
});

test('CUSTOMER_SAFE_FIELDS does not name the abstract or anything personal', () => {
  for (const f of N.CUSTOMER_SAFE_FIELDS) {
    assert.equal(/abstract|investigator|\bpi\b|email|phone|contact/i.test(f), false,
      `CUSTOMER_SAFE_FIELDS names '${f}'`);
  }
});

test('the abstract is stored but marked as rights-unestablished', () => {
  const row = N.normalizeProject(PROJECT, { companyId: 'co-abiozen' });
  assert.equal(row.abstractText, 'This project develops new catalytic methods for...');
  assert.equal(row.abstractRights, 'unestablished');
  assert.equal(row.fieldRights.abstract, N.FIELD_RIGHTS.THIRD_PARTY_AUTHORED);
  assert.equal(row.fieldRights.award, N.FIELD_RIGHTS.FEDERAL_ADMINISTRATIVE);
  assert.equal(row.fieldRights.terms, N.FIELD_RIGHTS.NIH_DERIVED);
});

test('every row says it is funded research activity, not procurement demand', () => {
  const row = N.normalizeProject(PROJECT, { companyId: 'co-abiozen' });
  assert.equal(row.signalType, 'funded_research_activity');
  assert.equal(N.toCustomerSafe(row).signalType, 'funded_research_activity');
  assert.equal(/procure|purchase|order|demand_confirmed/i.test(row.signalType), false);
});

// ── ORDINARY CORRECTNESS ───────────────────────────────────────────────────

test('award facts, institution and dates normalise', () => {
  const row = N.normalizeProject(PROJECT, { companyId: 'co-abiozen' });
  assert.equal(row.projectNum, '5R01GM123456-03');
  assert.equal(row.coreProjectNum, 'R01GM123456');
  assert.equal(row.awardAmount, 487500);
  assert.equal(row.directCost, 312000);
  assert.equal(row.activityCode, 'R01');
  assert.equal(row.orgName, 'UNIVERSITY OF EXAMPLE');
  assert.equal(row.orgDeptType, 'CHEMISTRY');
  assert.equal(row.agencyIc, 'NIGMS');
  assert.equal(row.projectStartDate, '2024-09-01');
  assert.equal(row.awardNoticeDate, '2026-08-14');
  assert.deepEqual(row.terms, ['catalysis', 'chiral', 'asymmetric synthesis', 'intermediates']);
  assert.equal(row.sourceKey, 'nih_reporter');
  assert.ok(row.sourceUrl.startsWith('https://reporter.nih.gov/'));
  assert.ok(row.retrievedAt);
});

test('terms parse from an array as well as a delimited string', () => {
  const row = N.normalizeProject({ ...PROJECT, terms: ['reagent', ' catalysis ', ''] },
    { companyId: 'co-abiozen' });
  assert.deepEqual(row.terms, ['reagent', 'catalysis']);
});

test('an unparseable amount is unknown, never zero', () => {
  assert.equal(N.parseAward('not a number'), null);
  assert.equal(N.parseAward(''), null);
  assert.equal(N.parseAward(null), null);
  assert.equal(N.parseAward(-5), null);
  assert.equal(N.parseAward('$487,500'), 487500);
  assert.equal(N.parseAward(0), 0, 'a genuine zero award is zero, not unknown');
});

test('an unparseable date is null, never today', () => {
  assert.equal(N.parseNihDate('rubbish'), null);
  assert.equal(N.parseNihDate(''), null);
  assert.equal(N.parseNihDate(null), null);
  assert.equal(N.parseNihDate('2026-08-14T00:00:00Z'), '2026-08-14');
});

test('a project with no project number is skipped, not guessed', () => {
  const r = N.normalizeProject({ ...PROJECT, project_num: null }, { companyId: 'co-abiozen' });
  assert.equal(r.skip, true);
  assert.match(r.reason, /project_num/);
});

test('normalisation refuses a row with no company', () => {
  assert.throws(() => N.normalizeProject(PROJECT, {}), /companyId is required/);
});

// ── THE REQUEST IS BOUNDED BY CONSTRUCTION ─────────────────────────────────

test('a search with no terms is refused — this feed is never harvested whole', () => {
  assert.throws(() => N.buildSearchRequest({}), /terms are required/);
  assert.throws(() => N.buildSearchRequest({ terms: [] }), /terms are required/);
  assert.throws(() => N.buildSearchRequest({ terms: ['  '] }), /terms are required/);
});

test('the request asks for no principal-investigator field', () => {
  const req = N.buildSearchRequest({ terms: ['catalysis'] });
  const fields = req.include_fields.join(',');
  assert.equal(/Principal|ContactPi|Investigator/i.test(fields), false,
    'include_fields asks NIH for investigator data');
  assert.ok(fields.includes('Organization'), 'institution must be requested — it is the buyer');
  assert.ok(fields.includes('AwardAmount'));
});

test('limit and offset are bounded', () => {
  assert.throws(() => N.buildSearchRequest({ terms: ['x'], limit: 0 }), /limit must be/);
  assert.throws(() => N.buildSearchRequest({ terms: ['x'], limit: 501 }), /limit must be/);
  assert.throws(() => N.buildSearchRequest({ terms: ['x'], offset: -1 }), /offset must be/);
  const ok = N.buildSearchRequest({ terms: ['x'], limit: 25, offset: 50 });
  assert.equal(ok.limit, 25);
  assert.equal(ok.offset, 50);
});

test('the abstract can be excluded from the request entirely', () => {
  const without = N.buildSearchRequest({ terms: ['catalysis'], includeAbstract: false });
  assert.equal(without.include_fields.includes('AbstractText'), false);
  const with_ = N.buildSearchRequest({ terms: ['catalysis'], includeAbstract: true });
  assert.ok(with_.include_fields.includes('AbstractText'));
});

test('fiscal years are coerced to integers and bad ones dropped', () => {
  const req = N.buildSearchRequest({ terms: ['x'], fiscalYears: [2026, '2025', 'nope'] });
  assert.deepEqual(req.criteria.fiscal_years, [2026, 2025]);
});

// ── NETWORK FAILURES ARE DATA, NOT EXCEPTIONS ──────────────────────────────

test('a non-OK response is reported, not thrown', async () => {
  const fetchImpl = async () => ({ ok: false, status: 429, text: async () => '{"error":"slow down"}' });
  const r = await N.fetchProjects(N.buildSearchRequest({ terms: ['x'] }), { fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.status, 429);
});

test('a network error is reported, not thrown', async () => {
  const fetchImpl = async () => { throw new Error('ECONNRESET'); };
  const r = await N.fetchProjects(N.buildSearchRequest({ terms: ['x'] }), { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.error, /ECONNRESET/);
});

test('a 200 that is not JSON is a failure, not an empty success', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => '<html>nope</html>' });
  const r = await N.fetchProjects(N.buildSearchRequest({ terms: ['x'] }), { fetchImpl });
  assert.equal(r.ok, false);
  assert.match(r.error, /not JSON/);
});
