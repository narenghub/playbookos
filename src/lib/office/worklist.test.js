// ── TESTS FOR THE COMMERCIAL WORKLIST ───────────────────────────────────────
//
// Unit tests here, real Postgres in scripts/check-worklist-sql.js, and the split is deliberate:
// FIVE defects in this module ran green under stubs and failed only against a real server —
//
//   total_usd for total_price_usd · an updated_at that does not exist · `payment_confirmed IS NOT
//   TRUE` against an INTEGER · `opened_at` for `created_at` · a hand-written company predicate on
//   a kernel table
//
// — plus two that a stub CAN catch and these tests now pin: a timestamp normalisation that made
// every age null, and a reuse call made with the wrong signature. Anything about columns or types
// belongs in the SQL check; anything about logic belongs here.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const W = require('./worklist');
const { FOLLOW_UP_SILENCE_DAYS } = require('./commercial-thresholds');

const NOW = new Date('2026-12-11T21:00:00Z');
const ctx = Object.freeze({ companyId: 'co-1' });

// A query stub that answers by matching the SQL. Anything unmatched returns no rows rather than
// throwing, so a test fails on its assertion rather than on an unrelated read.
// The stub matchers below match a kernel table by its BARE NAME, with no SQL keyword in front of
// it. Not cosmetic: check-office-scope-discipline.js scans the whole tree for a kernel table
// preceded by a SQL keyword, and it does not care whether the occurrence is in a query, in a
// test's regex, or in a comment — this very note had to be reworded once for that reason. The
// honest fix is to not write the phrase; adding this file to the exemption list would have been
// the dishonest one, since that list is for harnesses that build a disposable cluster. The bare
// name still matches the accessor's own SQL, so the stub works unchanged.
function stubQuery(routes = []) {
  const calls = [];
  // Every fixture is a SINGLE-TENANT install unless it says otherwise. discoveredProspects asks the
  // companies table how many are active, because research_contacts carries no company_id and the
  // read withholds itself rather than leak across tenants. A stub that did not answer that question
  // would make every category `partial` for a reason that has nothing to do with the test.
  const all = [...routes, [/FROM companies WHERE status/, [{ n: 1 }]]];
  const fn = async (sql, params) => {
    calls.push({ sql: String(sql), params });
    for (const [match, rows] of all) {
      if (match instanceof RegExp ? match.test(sql) : String(sql).includes(match)) {
        if (rows instanceof Error) throw rows;
        return { rows: typeof rows === 'function' ? rows(params) : rows };
      }
    }
    return { rows: [] };
  };
  fn.calls = calls;
  return fn;
}

const err = (code, message = 'boom') => Object.assign(new Error(message), { code });

// ── at() — THE NORMALISATION THAT MADE EVERY AGE NULL ───────────────────────

test('at reads Postgres’s own TEXT rendering, which is what NOW() writes', () => {
  // '2026-11-20 10:00:00+00' is exactly the form a TEXT column with DEFAULT NOW() holds. The first
  // version rewrote the space to a T, producing '…T10:00:00+00' — ISO-shaped with a malformed
  // offset — which V8 rejects. Every age became null, severityFor answered `unknown` for every
  // item, and nothing could ever be flagged late. This test is that bug.
  assert.strictEqual(W.at('2026-11-20 10:00:00+00').toISOString(), '2026-11-20T10:00:00.000Z');
  assert.strictEqual(W.at('2026-12-11 21:00:00.123456+00').toISOString(), '2026-12-11T21:00:00.123Z');
});

test('at reads a space-separated timestamp with no offset', () => {
  assert.ok(W.at('2026-11-20 10:00:00') instanceof Date);
});

test('at reads every timestamp form these tables actually hold', () => {
  // These eight are the measured set behind at()'s single normalisation. If the padding is
  // removed or mistyped, the bare-offset rows below stop parsing and every age goes unknown.
  const expected = [
    ['2026-11-20 10:00:00+00', '2026-11-20T10:00:00.000Z'],          // Postgres TEXT, NOW() default
    ['2026-12-11 21:00:00.123456+00', '2026-12-11T21:00:00.123Z'],   // with fractional seconds
    ['2026-11-20 10:00:00', '2026-11-20T10:00:00.000Z'],             // space-separated, no offset
    ['2026-11-20T10:00:00.000Z', '2026-11-20T10:00:00.000Z'],        // ISO with Z
    ['2026-11-20T10:00:00+00', '2026-11-20T10:00:00.000Z'],          // ISO, bare-hour offset
    ['2026-11-20T10:00:00+05:30', '2026-11-20T04:30:00.000Z'],       // ISO, full offset
    ['2026-12-01 01:30:00.5+05', '2026-11-30T20:30:00.500Z'],        // TEXT, bare offset + fraction
    ['2026-12-01 01:30:00+0530', '2026-11-30T20:00:00.000Z'],        // compact offset
  ];
  for (const [input, want] of expected) {
    const got = W.at(input);
    assert.ok(got, `at() returned null for ${input}`);
    assert.strictEqual(got.toISOString(), want, `at(${input})`);
  }
});

test('an offset-less timestamp is UTC whatever timezone the process runs in', () => {
  // The gate failed on a machine set to America/Chicago because V8 read '2026-11-20 10:00:00' as
  // local time. Node honours a runtime change to process.env.TZ, so the zone is set here, not left
  // to wherever the suite happens to run.
  const was = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/Chicago', 'Asia/Kolkata', 'Pacific/Auckland']) {
      process.env.TZ = tz;
      assert.strictEqual(W.at('2026-11-20 10:00:00').toISOString(), '2026-11-20T10:00:00.000Z', tz);
      assert.strictEqual(W.at('2026-11-20T10:00:00').toISOString(), '2026-11-20T10:00:00.000Z', tz);
      assert.strictEqual(W.at('2026-11-20 10:00:00+05:30').toISOString(), '2026-11-20T04:30:00.000Z', tz);
    }
  } finally {
    if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
  }
});

test('at passes a Date through, and refuses an Invalid Date instance', () => {
  const d = new Date('2026-11-20T10:00:00Z');
  assert.strictEqual(W.at(d), d);
  assert.strictEqual(W.at(new Date('nonsense')), null);
});

test('at returns null for nothing, rather than an Invalid Date a comparison would silently fail', () => {
  for (const v of [null, undefined, '', '   ', 'last tuesday', {}, []]) {
    assert.strictEqual(W.at(v), null, `expected null for ${JSON.stringify(v)}`);
  }
});

// ── num() — pg HANDS BACK NUMERIC COLUMNS AS STRINGS ───────────────────────

test('num accepts the strings pg returns for REAL and NUMERIC columns', () => {
  assert.strictEqual(W.num('48150'), 48150);
  assert.strictEqual(W.num('12.5'), 12.5);
});

test('num keeps a genuine zero, which `Number(v) || null` discards', () => {
  assert.strictEqual(W.num(0), 0);
  assert.strictEqual(W.num('0'), 0);
});

test('num refuses anything that is not a finite number', () => {
  for (const v of [null, undefined, '', '  ', 'abc', NaN, Infinity, -Infinity, {}, []]) {
    assert.strictEqual(W.num(v), null, `expected null for ${JSON.stringify(String(v))}`);
  }
});

// ── ageDays / severityFor — UNKNOWN IS AN ANSWER ───────────────────────────

test('ageDays measures whole days, and is null when either end is unreadable', () => {
  assert.strictEqual(W.ageDays('2026-12-01 21:00:00+00', NOW), 10);
  assert.strictEqual(W.ageDays('nonsense', NOW), null);
  assert.strictEqual(W.ageDays(null, NOW), null);
  assert.strictEqual(W.ageDays('2026-12-01 21:00:00+00', 'nonsense'), null);
});

test('severityFor reports unknown for an unaged item, and never folds it into ok', () => {
  assert.strictEqual(W.severityFor({ ageDays: null, overdueAfterDays: 7 }), 'unknown');
  assert.strictEqual(W.severityFor({ overdueAfterDays: 7 }), 'unknown');
  assert.notStrictEqual(W.severityFor({ ageDays: null, overdueAfterDays: 7 }), 'ok');
});

test('severityFor is due at the threshold and urgent at twice it', () => {
  assert.strictEqual(W.severityFor({ ageDays: 6, overdueAfterDays: 7 }), 'ok');
  assert.strictEqual(W.severityFor({ ageDays: 7, overdueAfterDays: 7 }), 'due');
  assert.strictEqual(W.severityFor({ ageDays: 13, overdueAfterDays: 7 }), 'due');
  assert.strictEqual(W.severityFor({ ageDays: 14, overdueAfterDays: 7 }), 'urgent');
});

test('severityFor is ok when the category sets no expectation', () => {
  assert.strictEqual(W.severityFor({ ageDays: 400 }), 'ok');
});

// ── compareItems — WHAT A PERSON READS FIRST ───────────────────────────────

test('compareItems leads with urgent, then due, then unknown, then ok', () => {
  const of = (severity, id) => ({ severity, id, age_days: 1 });
  const sorted = [of('ok', 'd'), of('unknown', 'c'), of('due', 'b'), of('urgent', 'a')]
    .sort(W.compareItems).map((i) => i.id);
  assert.deepStrictEqual(sorted, ['a', 'b', 'c', 'd']);
});

test('compareItems puts unknown ABOVE ok — an unaged item is the one that gets forgotten', () => {
  const r = [{ severity: 'ok', id: 'x', age_days: 99 }, { severity: 'unknown', id: 'y', age_days: null }]
    .sort(W.compareItems);
  assert.strictEqual(r[0].id, 'y');
});

test('compareItems puts the oldest first within a band, and is stable on a tie', () => {
  const band = [
    { severity: 'due', id: 'young', age_days: 2 },
    { severity: 'due', id: 'old', age_days: 40 },
  ].sort(W.compareItems).map((i) => i.id);
  assert.deepStrictEqual(band, ['old', 'young']);

  const tied = [
    { severity: 'due', id: 'bbb', age_days: 5 },
    { severity: 'due', id: 'aaa', age_days: 5 },
  ].sort(W.compareItems).map((i) => i.id);
  assert.deepStrictEqual(tied, ['aaa', 'bbb'], 'two reads of the same data must agree on order');
});

// ── makeItem — THE SHAPE §3 REQUIRES ──────────────────────────────────────

test('makeItem refuses a category nobody declared', () => {
  // An id is validated first — a page cannot key an item without one — so this supplies one in
  // order to actually reach the category check.
  assert.throws(() => W.makeItem({ id: 'x', category: 'invented', title: 't' }, NOW),
    /unknown worklist category/);
});

test('makeItem carries every field the directive names', () => {
  const item = W.makeItem({
    id: 'x-1', category: 'qualified_lead', title: 'Northwind',
    customer: { name: 'Dana', company: 'Northwind', email: 'dana@northwind.test' },
    qualification_evidence: 'HOT', next_action: 'Call them', assigned_to: 'raj@abiozen.com',
    commercial_status: 'qualified', value_usd: '48000', since: '2026-11-20 10:00:00+00',
    deadline: '2026-12-31', overdueAfterDays: 7, source: 'leads', where: { page: 'leads', id: 'L1' },
  }, NOW);

  for (const k of ['id', 'category', 'title', 'customer', 'qualification_evidence', 'communication',
    'next_action', 'assigned_to', 'deadline', 'commercial_status', 'value_usd', 'age_days',
    'severity', 'where', 'missing']) {
    assert.ok(k in item, `§3 requires ${k}`);
  }
  assert.strictEqual(item.value_usd, 48000, 'a pg string must survive as a number');
  assert.strictEqual(item.age_days, 21);
  assert.strictEqual(item.severity, 'urgent');
  assert.strictEqual(item.communication.last_contact_at, '2026-11-20T10:00:00.000Z');
  assert.deepStrictEqual(item.missing, []);
});

test('makeItem names what is absent rather than letting a null read as a fact', () => {
  const item = W.makeItem({ id: 'x-2', category: 'quotation', title: 't' }, NOW);
  assert.ok(item.missing.includes('customer_identity'));
  assert.ok(item.missing.includes('assigned_employee'));
  assert.strictEqual(item.severity, 'unknown');
  assert.strictEqual(item.age_days, null, 'no timestamp is unknown age, never zero days old');
});

test('a severityOverride from the database escalates an item', () => {
  // scope.listOpenExceptions evaluates sla_breached in SQL against the row's own sla_hours.
  // Where Postgres has already answered, that answer is used rather than recomputed in JS.
  const item = W.makeItem({
    id: 'e-1', category: 'commercial_exception', title: 'critical',
    since: NOW.toISOString(), overdueAfterDays: 7, severityOverride: 'urgent',
  }, NOW);
  assert.strictEqual(item.severity, 'urgent', 'a breached SLA is urgent even on a fresh row');
});

test('a severityOverride can never talk an item DOWN from urgent', () => {
  const item = W.makeItem({
    id: 'e-2', category: 'commercial_exception', title: 'old and unbreached',
    since: '2026-01-01 00:00:00+00', overdueAfterDays: 7, severityOverride: 'ok',
  }, NOW);
  assert.strictEqual(item.severity, 'urgent', 'the override escalates only');
});

test('a nonsense severityOverride is ignored, not propagated', () => {
  const item = W.makeItem({
    id: 'e-3', category: 'commercial_exception', title: 't',
    since: '2026-12-10 21:00:00+00', overdueAfterDays: 7, severityOverride: 'catastrophic',
  }, NOW);
  assert.strictEqual(item.severity, 'ok');
});

// ── CUSTOMER RESPONSES — THE REUSE THAT NEVER REACHED ITS TARGET ───────────

test('customerResponses calls decision-sources with the QUERY FUNCTION, not a context', async () => {
  // The first version called awaitingBuyers(ctx, deps). Its signature is awaitingBuyers(queryFn) —
  // one argument, a function — so it threw on every read and this category reported `unreadable`
  // in production forever, while the header above it claimed reuse. If the function is not passed
  // through, this test cannot reach `counted`.
  const q = stubQuery([
    [/FROM inquiries\s+WHERE status IN/, [{ id: 'I2', buyer_name: 'Quiet', created_at: '2026-12-01 09:00:00+00' }]],
    [/WHERE id = ANY/, [{ id: 'I2', buyer_name: 'Quiet Buyer', buyer_company: 'Quietco',
      buyer_email: 'q@quietco.test', order_value_usd: '12000', status: 'new',
      last_email_at: '2026-12-01 09:00:00+00' }]],
  ]);
  const r = await W.customerResponses(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(r.state, 'counted', r.detail);
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.items[0].customer.email, 'q@quietco.test');
  assert.strictEqual(r.items[0].value_usd, 12000);
});

test('customerResponses keeps the items when only the enrichment read fails', async () => {
  // The SET of waiting buyers is decision-sources' answer and is authoritative. Losing a buyer's
  // email is a worse outcome than losing it; losing the whole category is worse still.
  const q = stubQuery([
    // RAW table rows: awaitingBuyers builds the 'inquiry:<id>' projection itself, so a stub that
    // pre-prefixed the id would be double-prefixed by the time it came back.
    [/FROM inquiries\s+WHERE status IN/, [{ id: 'I2', buyer_name: 'Quiet', created_at: '2026-12-01 09:00:00+00' }]],
    [/WHERE id = ANY/, err('42703', 'buyer_email does not exist')],
  ]);
  const r = await W.customerResponses(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(r.state, 'counted');
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.items[0].title, 'Reply to Quiet', 'it falls back to the projection');
  assert.strictEqual(r.items[0].id, 'inquiry-I2', 'and the projection prefix is stripped');
  assert.ok(r.items[0].missing.includes('customer_identity'), 'and says the identity is missing');
});

test('customerResponses strips the projection’s id prefix before keying the table', async () => {
  const q = stubQuery([
    [/FROM inquiries\s+WHERE status IN/, [{ id: 'I9', created_at: '2026-12-01 09:00:00+00' }]],
    [/WHERE id = ANY/, []],
  ]);
  await W.customerResponses(ctx, { now: NOW, deps: { query: q } });
  const enrich = q.calls.find((c) => /WHERE id = ANY/.test(c.sql));
  assert.deepStrictEqual(enrich.params[0], ['I9'], '‘inquiry:I9’ is not a primary key');
});

// ── ZERO IS NOT A STATE ───────────────────────────────────────────────────

test('a missing table is absent, and a missing column is absent', async () => {
  for (const code of ['42P01', '42703']) {
    const r = await W.qualifiedLeads(ctx, { now: NOW, deps: { query: stubQuery([[/./, err(code)]]) } });
    assert.strictEqual(r.state, 'absent', `${code} is a schema fact`);
    assert.deepStrictEqual(r.items, []);
  }
});

test('any other database failure is unreadable, and carries its reason', async () => {
  const r = await W.qualifiedLeads(ctx, { now: NOW, deps: { query: stubQuery([[/./, err('42804', 'cannot compare integer')]]) } });
  assert.strictEqual(r.state, 'unreadable');
  assert.match(r.detail, /cannot compare integer/);
});

test('appointments now read a real store, and a missing table is absent rather than empty', async () => {
  // This category reported `unavailable` for as long as NO appointments table existed anywhere —
  // deliberately, because "no appointments" and "nothing records appointments" are different facts.
  // office_appointments is now that store, so the honest answer changed with it.
  const counted = await W.appointments(ctx, { now: NOW, deps: { query: stubQuery([
    [/office_appointments/, [{ id: 'ap-1', subject: 'Supply review', scheduled_at: '2026-12-20T15:00:00Z',
      customer_company: 'Northwind', status: 'proposed', owner_user_id: null }]],
  ]) } });
  assert.strictEqual(counted.state, 'counted');
  assert.strictEqual(counted.items.length, 1);
  assert.match(counted.items[0].next_action, /Confirm the time/);
  assert.strictEqual(counted.items[0].deadline, '2026-12-20T15:00:00.000Z', 'the appointment IS the deadline');

  const gone = await W.appointments(ctx, { now: NOW, deps: { query: stubQuery([[/./, err('42P01')]]) } });
  assert.strictEqual(gone.state, 'absent', 'a missing table is a schema fact, not an empty diary');
  assert.deepStrictEqual(gone.items, []);
});

test('an appointment that has passed unrecorded is urgent, not filed away', async () => {
  // Dropping a past meeting on time alone would hide exactly what needs chasing: one that happened
  // and was never recorded as held, cancelled or missed.
  const r = await W.appointments(ctx, { now: NOW, deps: { query: stubQuery([
    [/office_appointments/, [{ id: 'ap-2', subject: 'Quote walkthrough',
      scheduled_at: '2026-12-05T15:00:00Z', status: 'confirmed' }]],
  ]) } });
  assert.match(r.items[0].next_action, /Record what happened/);
  assert.strictEqual(r.items[0].severity, 'urgent');
});

// ── buildWorklist — THE TOTAL A PERSON PLANS THEIR DAY FROM ───────────────

function fullStub() {
  return stubQuery([
    [/FROM leads/, [{ id: 'L1', contact_name: 'Dana', company: 'Northwind', email: 'd@n.test',
      classification: 'HOT', status: 'qualified', estimated_value: '48000',
      created_at: '2026-11-20 10:00:00+00', updated_at: '2026-11-20 10:00:00+00' }]],
    [/FROM inquiries\s+WHERE status IN/, []],
    [/FROM inquiry_quotes/, []],
    [/FROM orders/, []],
    [/office_exceptions/, []],
    [/FROM inquiries/, []],
  ]);
}

test('buildWorklist reports a state per category and a real total', async () => {
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: fullStub() } });
  for (const c of W.CATEGORIES) assert.ok(w.categories[c], `missing category ${c}`);
  assert.strictEqual(w.total_state, 'counted');
  assert.strictEqual(w.total, 1);
  assert.strictEqual(w.items.length, 1);
});

test('buildWorklist refuses to publish a total that omits a category it could not read', async () => {
  // The alternative is a number a person plans their day from that is wrong in the direction of
  // comfort. `partial` says the count is a floor and names which store was unreadable.
  const q = stubQuery([[/FROM leads/, err('08006', 'connection terminated')], [/FROM companies WHERE status/, [{ n: 1 }]], [/./, []]]);
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(w.total, null);
  assert.strictEqual(w.total_state, 'partial');
  assert.ok(w.unreadable_categories.includes('qualified_lead'));
});

test('a KNOWN exclusion does not make the total partial — only an unknown does', async () => {
  // The appointments store exists now, so the standing example of this rule is the discovered
  // prospects being withheld on a multi-tenant install: deliberately not shown is not the same as
  // could not be read, and only the second may spoil a count.
  const q = stubQuery([
    [/FROM companies WHERE status/, [{ n: 4 }]],
    [/FROM leads/, [{ id: 'L1', company: 'N', status: 'qualified', created_at: '2026-11-20 10:00:00+00' }]],
    [/./, []],
  ]);
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(w.categories.qualified_lead.state, 'counted');
  assert.strictEqual(w.total_state, 'counted');
  assert.deepStrictEqual(w.unreadable_categories, []);
});

test('one failing category never takes the worklist down with it', async () => {
  const q = stubQuery([[/FROM orders/, err('42P01')], [/FROM leads/, [{ id: 'L1', company: 'N',
    status: 'qualified', created_at: '2026-11-20 10:00:00+00' }]], [/FROM companies WHERE status/, [{ n: 1 }]], [/./, []]]);
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(w.categories.order_attention.state, 'absent');
  assert.strictEqual(w.categories.qualified_lead.state, 'counted');
  assert.strictEqual(w.items.length, 1, 'the readable categories still render');
});

test('buildWorklist orders the whole list, not each category separately', async () => {
  const q = stubQuery([
    [/FROM leads/, [{ id: 'FRESH', company: 'Fresh', status: 'qualified',
      created_at: NOW.toISOString(), updated_at: NOW.toISOString() }]],
    [/office_exceptions/, [{ id: 'BREACHED', company_id: 'co-1', severity: 'critical',
      reason: 'a send failed', source: 'office/execute', status: 'open', sla_hours: 4,
      created_at: NOW.toISOString(), sla_breached: true }]],
    [/FROM companies WHERE status/, [{ n: 1 }]], [/./, []],
  ]);
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(w.items.length, 2);
  assert.strictEqual(w.items[0].id, 'exception-BREACHED',
    'a breached SLA outranks a fresh lead regardless of which category it came from');
});

test('the worklist reports the threshold it shares with the autonomous employee', async () => {
  // A worklist that said "late" on a different figure from the employee that chases things is two
  // definitions of late. commercial-thresholds.js is the single source for both.
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: fullStub() } });
  assert.strictEqual(w.follow_up_silence_days, FOLLOW_UP_SILENCE_DAYS);
});

test('buildWorklist needs a frozen company context', async () => {
  await assert.rejects(() => W.buildWorklist({}, { now: NOW, deps: { query: fullStub() } }));
});

// ── DISCOVERED PROSPECTS — 100 PROSPECTS THAT NOBODY COULD SEE ───────────────
//
// The only producer of a `leads` row is sales-agent.js, from an Apollo REPLY. So discovery could
// find a hundred sponsors and enrich twenty-five verified contacts, and "qualified leads" would
// still read zero. These tests are about that gap being closed.
//
// THE SCOPING MOVED, AND THESE TESTS MOVED WITH IT. The read used to count active companies and
// withhold everything when there was more than one, because the research tables carried no
// company_id. research_prospects now records which company owns which discovered contact, so the
// boundary is a join owned by scope.js and the head-count is gone. The isolation itself is proved
// against a real Postgres in scripts/check-research-ownership-db.js — a stub cannot demonstrate
// that a WHERE clause excludes another tenant's row, because the stub is what decides the rows.

// The shape scope.listOwnedProspects returns, not the old raw research_contacts row.
const prospectRow = (over = {}) => ({
  prospect_id: 'rp-1', contact_id: 'rc-1', organization_id: 'org-1', study_id: null,
  ownership_basis: 'discovery_run', owned_since: '2026-12-01 10:00:00+00',
  full_name: 'Dana Reyes', title: 'Head of Procurement',
  email: 'dana@northwind.test', email_status: 'verified', role_category: 'procurement',
  organization_name: 'Northwind Biologics', primary_domain: 'northwind.test',
  nct_id: null, brief_title: null, molecules_mentioned: null,
  outreach_id: null, outreach_subject: null, outreach_generated_at: null, outreach_copied_at: null,
  ...over,
});

// `approvals` are rows as scope.listPreparedOutreachKeys reads them: the deterministic approval id
// plus its status. Whether a draft is already prepared is a KERNEL question, so it does not come
// back on the prospect row itself.
const prospectStub = (rows, approvals = []) => stubQuery([
  [/office_approvals/, approvals],
  [/research_prospects/, rows],
]);

test('a discovered prospect reaches the worklist with its customer, evidence and source', async () => {
  const r = await W.discoveredProspects(ctx, { now: NOW, deps: { query: prospectStub([prospectRow({
    outreach_id: 'ro-1', outreach_subject: 'Rivaroxaban supply',
    outreach_generated_at: '2026-12-02 10:00:00+00',
    molecules_mentioned: '["Rivaroxaban","Apixaban"]', brief_title: 'A Phase III trial',
    nct_id: 'NCT1',
  })]) } });
  assert.strictEqual(r.state, 'counted');
  assert.strictEqual(r.items.length, 1);
  const it = r.items[0];
  assert.strictEqual(it.category, 'qualified_lead');
  // Provenance lives on the communication trail, which is where the record's origin belongs.
  assert.strictEqual(it.communication.source, 'research_contacts',
    'the source distinguishes a found prospect from one who replied');
  assert.strictEqual(it.customer.company, 'Northwind Biologics');
  assert.strictEqual(it.customer.email, 'dana@northwind.test');
  assert.match(it.qualification_evidence, /A Phase III trial/);
  assert.match(it.qualification_evidence, /Rivaroxaban, Apixaban/);
  assert.strictEqual(it.communication.excerpt, 'Rivaroxaban supply');
});

test('the next action is derived from how far the prospect actually got', async () => {
  const forRow = async (over) => (await W.discoveredProspects(ctx,
    { now: NOW, deps: { query: prospectStub([prospectRow(over)]) } })).items[0];

  const withApproval = await W.discoveredProspects(ctx, { now: NOW, deps: { query: prospectStub(
    [prospectRow({ outreach_id: 'ro-1' })], [{ id: 'ap-outreach-ro-1', status: 'pending' }]) } });
  assert.match(withApproval.items[0].next_action, /Approve or reject/);
  assert.strictEqual(withApproval.items[0].commercial_status, 'outreach_pending');

  const drafted = await forRow({ outreach_id: 'ro-1' });
  assert.match(drafted.next_action, /awaiting campaign preparation/);
  assert.strictEqual(drafted.commercial_status, 'outreach_drafted');

  const verified = await forRow({});
  assert.match(verified.next_action, /no pitch yet/);
  assert.strictEqual(verified.commercial_status, 'contact_verified');

  const unverified = await forRow({ email_status: 'likely_to_engage' });
  assert.match(unverified.next_action, /verify before any outreach/);
  assert.strictEqual(unverified.commercial_status, 'contact_unverified');
});

test('an unverified address is reported as a gap — the one place verification is real', async () => {
  // leads/inquiries/orders have no verification column at all. research_contacts does, and the send
  // gate refuses anything that is not `verified`, so an unverified contact must not read as
  // contactable.
  const r = await W.discoveredProspects(ctx, { now: NOW,
    deps: { query: prospectStub([prospectRow({ email_status: 'likely_to_engage' })]) } });
  assert.ok(r.items[0].missing.includes('verified_email'));

  const v = await W.discoveredProspects(ctx, { now: NOW, deps: { query: prospectStub([prospectRow()]) } });
  assert.ok(!v.items[0].missing.includes('verified_email'));
});

test('a prepared pitch goes late faster than a quiet conversation', async () => {
  // PROSPECT_APPROVAL_DAYS, not FOLLOW_UP_SILENCE_DAYS: work the machine has finished and nobody
  // has looked at is a different situation from a conversation that has gone quiet.
  const drafted = await W.discoveredProspects(ctx, { now: NOW, deps: { query: prospectStub([prospectRow({
    outreach_id: 'ro-1', outreach_generated_at: '2026-12-07 21:00:00+00',   // 4 days before NOW
  })]) } });
  assert.strictEqual(drafted.items[0].severity, 'urgent', '4 days on a 2-day expectation is urgent');

  const noPitch = await W.discoveredProspects(ctx, { now: NOW, deps: { query: prospectStub([prospectRow({
    owned_since: '2026-12-07 21:00:00+00',
  })]) } });
  assert.strictEqual(noPitch.items[0].severity, 'ok', '4 days on a 7-day expectation is not late yet');
});

test('a malformed molecules blob is absent evidence, not broken evidence', async () => {
  const r = await W.discoveredProspects(ctx, { now: NOW, deps: { query: prospectStub([prospectRow({
    outreach_id: 'ro-1', molecules_mentioned: '{not json', brief_title: 'A trial',
  })]) } });
  assert.strictEqual(r.state, 'counted');
  assert.match(r.items[0].qualification_evidence, /A trial/);
  assert.ok(!/molecules/.test(r.items[0].qualification_evidence));
});

test('the read goes through the ownership accessor, never at the directory directly', async () => {
  // THIS IS THE SCOPING TEST, and it is structural on purpose. The boundary is a WHERE clause in
  // scope.listOwnedProspects, and a stub cannot show that a WHERE clause excludes another tenant's
  // row — the stub is what decides which rows come back, so it would pass either way. What CAN be
  // pinned here is that this module does not read the directory itself: the moment it does, the
  // predicate has moved back to the call site and the next person maintains two of them.
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, 'worklist.js'), 'utf8');
  assert.ok(!/FROM\s+research_contacts/i.test(src),
    'the worklist must not read research_contacts directly — scope.js owns the predicate');
  assert.ok(!/FROM\s+research_organizations/i.test(src),
    'the worklist must not read research_organizations directly');
  assert.match(src, /SCOPE\.listOwnedProspects/);
  // And the head-count that used to stand in for scoping is gone rather than left as decoration.
  assert.ok(!/FROM companies WHERE status/.test(src),
    'the active-company head-count was a stand-in for a boundary that now exists');
});

test('ownership established by backfill says so where a person reads it', async () => {
  // A row owned by elimination during the backfill is weaker evidence than a discovery run, and the
  // difference has to reach the person deciding whether to contact somebody.
  const inferred = await W.discoveredProspects(ctx, { now: NOW, deps: { query: prospectStub(
    [prospectRow({ ownership_basis: 'backfill_sole_company' })]) } });
  assert.match(inferred.items[0].qualification_evidence, /confirm this is ours/);

  const found = await W.discoveredProspects(ctx, { now: NOW,
    deps: { query: prospectStub([prospectRow({ ownership_basis: 'discovery_run' })]) } });
  assert.ok(!/confirm this is ours/.test(found.items[0].qualification_evidence),
    'the normal case is not announced — only the weak basis is');
});

test('a prospect with no address at all is shown with the gap named, not hidden', async () => {
  // The previous read filtered `rc.email IS NOT NULL`, so a contact Apollo found but could not give
  // an address for simply vanished — paid enrichment that half-worked, invisible. It is better to
  // show it with the gap named: the send gate refuses it anyway, and somebody has to decide whether
  // to re-enrich or find a different contact.
  const r = await W.discoveredProspects(ctx, { now: NOW,
    deps: { query: prospectStub([prospectRow({ email: null, email_status: null })]) } });
  assert.strictEqual(r.items.length, 1);
  assert.ok(r.items[0].missing.includes('email_address'));
  assert.ok(r.items[0].missing.includes('verified_email'));
  assert.match(r.items[0].next_action, /no address/);
});

// ── THE MERGED CATEGORY ─────────────────────────────────────────────────────

test('the qualified-lead category carries replied leads AND discovered prospects', async () => {
  const q = stubQuery([
    [/FROM leads/, [{ id: 'L1', contact_name: 'Replied', company: 'Repco', status: 'qualified',
      created_at: '2026-12-05 10:00:00+00', updated_at: '2026-12-05 10:00:00+00' }]],
    [/research_prospects/, [prospectRow()]],
  ]);
  const r = await W.qualifiedLeadCategory(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(r.state, 'counted');
  assert.strictEqual(r.items.length, 2);
  const sources = r.items.map((i) => i.communication.source).sort();
  assert.deepStrictEqual(sources, ['leads', 'research_contacts']);
  assert.deepStrictEqual(r.sources, { leads: 'counted', discovered_prospects: 'counted' });
});

test('if the prospect read fails the category is PARTIAL, never a complete-looking list', async () => {
  // This is the failure that matters: `leads` succeeds, prospects do not, and a `counted` category
  // would show a short list with no sign that every discovered prospect was omitted.
  const q = stubQuery([
    [/FROM leads/, [{ id: 'L1', company: 'Repco', status: 'qualified', created_at: '2026-12-05 10:00:00+00' }]],
    [/research_prospects/, err('42P01')],
  ]);
  const r = await W.qualifiedLeadCategory(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(r.state, 'partial');
  assert.strictEqual(r.items.length, 1, 'what could be read is still shown');
  assert.strictEqual(r.sources.discovered_prospects, 'absent');
  assert.match(r.detail, /incomplete/);
});

test('both sources broken reports the failure, not a partial', async () => {
  const q = stubQuery([
    [/FROM leads/, err('42P01')],
    [/research_prospects/, err('42P01')],
  ]);
  const r = await W.qualifiedLeadCategory(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(r.state, 'absent');
  assert.deepStrictEqual(r.items, []);
});

// A TEST WAS DELETED HERE RATHER THAN REWORDED.
//
// "withheld prospects do NOT make the category partial" drove the prospect read to `unavailable` by
// stubbing THREE active companies, because the read used to refuse whenever more than one existed.
// research_prospects replaced that head-count with a real join, so no input to this read can return
// `unavailable` any more — the test's condition is unreachable.
//
// An unreachable test is worse than no test: it stays green for ever, reads like coverage of the
// merge rule, and proves nothing about it. The rule it guarded (a KNOWN exclusion does not make a
// category partial, an UNKNOWN one does) is still live and still exercised — by the `absent` case
// above, which does make it partial, and that asymmetry is the half that can actually go wrong.

test('safeLimit clamps, and refuses a value that is not a number', async () => {
  // It is interpolated straight into SQL, so a non-integer here is an injection shape.
  assert.strictEqual(W.safeLimit(10), 10);
  assert.strictEqual(W.safeLimit(0), 1);
  assert.strictEqual(W.safeLimit(9999), 200);
  assert.strictEqual(W.safeLimit('25'), 25);
  for (const v of [NaN, Infinity, null, undefined, 'DROP TABLE leads', {}]) {
    assert.strictEqual(W.safeLimit(v), W.CAP, `expected the cap for ${String(v)}`);
  }
});

// ── OWNERSHIP — what turns a list into a workflow ───────────────────────────

const ownedStub = (assignments, leadRows) => stubQuery([
  [/FROM companies WHERE status/, [{ n: 1 }]],
  [/office_assignments/, assignments],
  [/FROM leads/, leadRows || [{ id: 'L1', contact_name: 'Dana', company: 'Northwind',
    status: 'qualified', created_at: '2026-12-05 10:00:00+00', updated_at: '2026-12-05 10:00:00+00' }]],
  [/./, []],
]);

test('an assigned item carries its owner, and stops reporting the gap', async () => {
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: ownedStub([
    { item_key: 'lead-L1', category: 'qualified_lead', owner_user_id: 'raj@abiozen.com',
      assigned_by: 'naren@abiozen.com', assigned_at: '2026-12-06 09:00:00+00', due_at: null },
  ]) } });
  const it = w.items.find((i) => i.id === 'lead-L1');
  assert.strictEqual(it.assigned_to, 'raj@abiozen.com');
  assert.strictEqual(it.assigned_by, 'naren@abiozen.com');
  assert.ok(!it.missing.includes('assigned_employee'), 'an owned item is not missing an owner');
  assert.strictEqual(w.assignments_state, 'counted');
});

test('an explicit due date beats the category age rule, because a person committed to it', async () => {
  const past = await W.buildWorklist(ctx, { now: NOW, deps: { query: ownedStub([
    { item_key: 'lead-L1', category: 'qualified_lead', owner_user_id: 'raj@abiozen.com',
      assigned_by: 'naren@abiozen.com', due_at: '2026-12-10 09:00:00+00' },
  ]) } });
  const it = past.items.find((i) => i.id === 'lead-L1');
  assert.strictEqual(it.severity, 'urgent', 'a due date that has passed is urgent whatever the age rule said');
  assert.strictEqual(it.deadline, '2026-12-10T09:00:00.000Z');
});

test('an unreadable assignment table reports owner UNKNOWN, never "nobody is on it"', async () => {
  // Silently rendering a staffed book of work as unowned would read as "nothing is covered",
  // which is both alarming and false.
  const q = stubQuery([
    [/FROM companies WHERE status/, [{ n: 1 }]],
    [/office_assignments/, err('42P01')],
    [/FROM leads/, [{ id: 'L1', company: 'Northwind', status: 'qualified', created_at: '2026-12-05 10:00:00+00' }]],
    [/./, []],
  ]);
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: q } });
  assert.strictEqual(w.assignments_state, 'absent');
  const it = w.items.find((i) => i.id === 'lead-L1');
  assert.ok(it.missing.includes('owner_unknown'));
  assert.ok(!it.missing.includes('assigned_employee'), 'unknown is not the same claim as unassigned');
});

test('ownership is applied to EVERY category, not only to leads', async () => {
  // Applied once over the merged list rather than inside each source, so a category added later
  // cannot be the one that forgets.
  const q = stubQuery([
    [/FROM companies WHERE status/, [{ n: 1 }]],
    [/office_assignments/, [{ item_key: 'order-O1', category: 'order_attention',
      owner_user_id: 'navya@abiozen.com', assigned_by: 'naren@abiozen.com' }]],
    [/FROM orders/, [{ id: 'O1', order_date: '2026-12-01 10:00:00+00', amount: 8500,
      status: 'confirmed', payment_confirmed: 0 }]],
    [/./, []],
  ]);
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: q } });
  const it = w.items.find((i) => i.id === 'order-O1');
  assert.ok(it, 'the order rendered');
  assert.strictEqual(it.assigned_to, 'navya@abiozen.com');
});

test('an assignment for an item that is no longer outstanding changes nothing', async () => {
  const w = await W.buildWorklist(ctx, { now: NOW, deps: { query: ownedStub([
    { item_key: 'lead-GONE', category: 'qualified_lead', owner_user_id: 'raj@abiozen.com',
      assigned_by: 'naren@abiozen.com' },
  ]) } });
  assert.ok(w.items.every((i) => i.id !== 'lead-GONE'), 'a stale assignment does not invent an item');
  const live = w.items.find((i) => i.id === 'lead-L1');
  assert.strictEqual(live.assigned_to, null, 'and it does not leak onto somebody else’s row');
});

test('a FUTURE appointment is ok, not "unknown" — its status is the one thing never in doubt', async () => {
  // `unknown` sorts above `ok` on purpose: an item nobody can age is the one that gets forgotten.
  // A meeting next week is not that item. Passing no timestamp for future appointments put every
  // one of them near the top of the worklist claiming ambiguity.
  const r = await W.appointments(ctx, { now: NOW, deps: { query: stubQuery([
    [/office_appointments/, [{ id: 'ap-f', subject: 'Next week', scheduled_at: '2026-12-20T15:00:00Z',
      status: 'confirmed' }]],
  ]) } });
  assert.strictEqual(r.items[0].severity, 'ok');
  assert.ok(r.items[0].age_days < 0, 'a future date ages negative, which is how "not yet" is said');
  assert.notStrictEqual(r.items[0].severity, 'unknown');
});

test('a future appointment sorts BELOW an overdue one', async () => {
  const r = await W.appointments(ctx, { now: NOW, deps: { query: stubQuery([
    [/office_appointments/, [
      { id: 'ap-future', subject: 'Next week', scheduled_at: '2026-12-20T15:00:00Z', status: 'confirmed' },
      { id: 'ap-past', subject: 'Last week', scheduled_at: '2026-12-04T15:00:00Z', status: 'confirmed' },
    ]],
  ]) } });
  const sorted = [...r.items].sort(W.compareItems);
  assert.strictEqual(sorted[0].id, 'appointment-ap-past', 'the unrecorded past meeting comes first');
});

test('at gives the same instant whatever the server timezone, across day and year boundaries', () => {
  // The suite failed under America/Chicago and passed under UTC: a no-offset timestamp was read as
  // LOCAL time. process.env.TZ is honoured by Node when changed at runtime, so each zone is
  // exercised here rather than relying on whichever zone the machine running the tests is in.
  const cases = [
    ['2026-11-20 10:00:00', '2026-11-20T10:00:00.000Z'],
    ['2026-12-31 23:30:00', '2026-12-31T23:30:00.000Z'],   // UTC year end: Chicago is still on the 31st
    ['2027-01-01 05:59:59.999', '2027-01-01T05:59:59.999Z'], // Chicago midnight boundary, expressed in UTC
    ['2026-03-08 08:30:00', '2026-03-08T08:30:00.000Z'],   // US DST start day
    ['2026-11-01 06:30:00', '2026-11-01T06:30:00.000Z'],   // US DST end day
    ['2026-11-20', '2026-11-20T00:00:00.000Z'],             // date only: already UTC
    ['2026-11-20T10:00:00+05:30', '2026-11-20T04:30:00.000Z'], // a stated zone is kept
  ];
  const saved = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/Chicago', 'Asia/Kolkata', 'Pacific/Auckland']) {
      process.env.TZ = tz;
      for (const [input, want] of cases) {
        const got = W.at(input);
        assert.ok(got, `${tz}: at() returned null for ${input}`);
        assert.strictEqual(got.toISOString(), want, `${tz}: at(${input})`);
      }
    }
  } finally {
    if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved;
  }
});
