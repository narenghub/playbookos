// ── WHAT THE ADVICE MUST NEVER SAY ───────────────────────────────────────────
//
//   node --test src/lib/office/contract-advice.test.js
//
// This engine tells the owner what to do about a contract. The failures that matter are not
// crashes — they are confident, wrong, actionable advice: "bid this" on something barred, or
// "prepare this" for a certification he can never obtain.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const A = require('./contract-advice');

const NOW = new Date('2026-11-09T12:00:00Z');
const inDays = (n) => new Date(NOW.getTime() + n * 86400000).toISOString();

const row = (over = {}) => Object.assign({
  solicitation_number: 'S1',
  status: 'open',
  response_deadline: inDays(30),
  deadline_confirmed: true,
  missing_evidence: [],
  relevance: { verdict: 'RELEVANT', score: 95, lines: ['analytical_services'], reasons: [], vetoes: [] },
  pricing: {
    bids: {
      available: true,
      strategies: [
        { key: 'competitive', label: 'Compete on price', point: 14885, low: 14885, high: 14885 },
        { key: 'market', label: 'Market rate', point: 54900, low: 54900, high: 54900 },
        { key: 'value', label: 'Price on value', point: null, low: 54900, high: 227420 },
      ],
    },
    benchmark: { n: 7829, median: 54900 },
    trade_agreements: { regime: 'buy_american', note: 'below the threshold' },
  },
}, over);

test('a clean, confirmed, unblocked contract is BID NOW', () => {
  const a = A.adviseOnContract(row(), { now: NOW });
  assert.strictEqual(a.verdict, 'BID NOW');
  assert.deepStrictEqual(a.blocked_by, []);
  assert.match(a.steps[0].action, /Decide bid or no-bid/);
});

test('BID NOW never means submitted — the first step is a human decision', () => {
  // The whole system is under a standing hold on autonomous bidding. If this engine ever reads
  // as an instruction the machine carries out, that hold has been quietly lost.
  const a = A.adviseOnContract(row(), { now: NOW });
  assert.match(a.steps[0].detail, /Nothing is submitted by this system/);
  assert.strictEqual(a.steps[0].owner, 'Naresh');
});

test('an unconfirmed deadline blocks the bid and names who clears it', () => {
  // 120 of 149 live contracts are in exactly this state.
  const a = A.adviseOnContract(row({ deadline_confirmed: false }), { now: NOW });
  assert.strictEqual(a.verdict, 'PREPARE');
  assert.ok(a.blocked_by.some((b) => /deadline not confirmed/.test(b)));
  const s = a.steps.find((x) => /confirm the response deadline/i.test(x.action));
  assert.ok(s, JSON.stringify(a.steps));
  assert.strictEqual(s.owner, 'procurement');
});

test('a certification we cannot obtain is SKIP, never PREPARE', () => {
  // The failure this prevents: a to-do list for something that can never be done. Abiozen is not
  // veteran-owned and no amount of preparation changes that.
  for (const cert of [
    'Service-Disabled Veteran-Owned Small Business certification',
    'HUBZone certification',
    '8(a) certification',
  ]) {
    const a = A.adviseOnContract(row({ missing_evidence: [cert] }), { now: NOW });
    assert.strictEqual(a.verdict, 'SKIP', cert);
    assert.deepStrictEqual(a.steps, [], `${cert} produced busywork`);
  }
});

test('above the TAA threshold is WATCH, and says why — not BID NOW', () => {
  // A $1.1M contract where India/China origin is barred. Recommending a bid on it costs a week.
  const a = A.adviseOnContract(row({
    pricing: { ...row().pricing, trade_agreements: { regime: 'taa', note: 'generally barred' } },
  }), { now: NOW });
  assert.strictEqual(a.verdict, 'WATCH');
  assert.ok(a.why.some((w) => /India or China/.test(w)), JSON.stringify(a.why));
  assert.ok(a.steps.some((s) => /country of origin/i.test(s.action)));
});

test('a missing capability names the ONE document that would unlock it', () => {
  const a = A.adviseOnContract(row({
    deadline_confirmed: false,
    missing_evidence: ['custom_synthesis: any verified capability at all'],
  }), { now: NOW });
  const s = a.steps.find((x) => /delivery evidence/i.test(x.action));
  assert.ok(s, JSON.stringify(a.steps));
  assert.match(s.detail, /purchase order/);
  assert.match(s.detail, /unlocks every contract blocked on this line/);
});

test('an expired or closed contract is SKIP with no steps', () => {
  for (const over of [{ response_deadline: inDays(-1) }, { status: 'closed' }, { status: 'awarded' }]) {
    const a = A.adviseOnContract(row(over), { now: NOW });
    assert.strictEqual(a.verdict, 'SKIP', JSON.stringify(over));
    assert.deepStrictEqual(a.steps, []);
  }
});

test('NOT_RELEVANT is SKIP and carries the veto, not a lecture', () => {
  const a = A.adviseOnContract(row({
    relevance: { verdict: 'NOT_RELEVANT', score: 0, lines: [], reasons: ['no line'], vetoes: ['marine or vessel work'] },
  }), { now: NOW });
  assert.strictEqual(a.verdict, 'SKIP');
  assert.deepStrictEqual(a.why, ['marine or vessel work']);
});

test('no benchmark is stated as no defensible figure, not as a cheap contract', () => {
  const a = A.adviseOnContract(row({
    pricing: { bids: { available: false, strategies: [] }, trade_agreements: { regime: 'unknown', note: '' } },
  }), { now: NOW });
  assert.ok(a.why.some((w) => /no defensible bid figure/.test(w)), JSON.stringify(a.why));
});

test('urgency is derived from the deadline, and unknown stays unknown', () => {
  assert.strictEqual(A.adviseOnContract(row({ response_deadline: inDays(3) }), { now: NOW }).urgency, 'this week');
  assert.strictEqual(A.adviseOnContract(row({ response_deadline: inDays(10) }), { now: NOW }).urgency, 'two weeks');
  assert.strictEqual(A.adviseOnContract(row({ response_deadline: inDays(200) }), { now: NOW }).urgency, 'later');
  assert.strictEqual(A.adviseOnContract(row({ response_deadline: null }), { now: NOW }).urgency, 'unknown');
});

test('the board is ordered by what to work, not by contract value', () => {
  // The largest contract on a board is routinely the one we are least able to deliver.
  const rows = [
    row({ solicitation_number: 'FAR', response_deadline: inDays(80) }),
    row({ solicitation_number: 'BLOCKED', deadline_confirmed: false, response_deadline: inDays(2) }),
    row({ solicitation_number: 'SOON', response_deadline: inDays(5) }),
    row({ solicitation_number: 'DEAD', status: 'closed' }),
  ];
  const order = A.prioritise(rows, { now: NOW }).map((x) => x.row.solicitation_number);
  assert.deepStrictEqual(order, ['SOON', 'FAR', 'BLOCKED', 'DEAD']);
});

test('leverage counts what would unblock the MOST contracts', () => {
  // The single most useful number on the board, and invisible from any one row.
  const rows = [
    ...Array.from({ length: 5 }, () => row({
      deadline_confirmed: false,
      missing_evidence: ['custom_synthesis: any verified capability at all'],
    })),
    ...Array.from({ length: 2 }, () => row({ deadline_confirmed: false })),
    row({ missing_evidence: ['SAM.gov entity registration renewed beyond 2027-09-30'] }),
    row({ missing_evidence: ['SAM.gov entity registration renewed beyond 2029-03-06'] }),
  ];
  const lev = A.unblockingLeverage(rows, { now: NOW });
  assert.strictEqual(lev[0].blocker, 'response deadline not confirmed by a person');
  assert.strictEqual(lev[0].contracts, 7);
  // Registration blockers differ only by date and must be counted as ONE piece of work.
  const reg = lev.find((l) => /registration/.test(l.blocker));
  assert.strictEqual(reg.contracts, 2, JSON.stringify(lev));
});

test('a SKIP contributes nothing to leverage', () => {
  // Otherwise the top of the list fills with work that would unlock nothing biddable.
  const lev = A.unblockingLeverage([
    row({ missing_evidence: ['Service-Disabled Veteran-Owned Small Business certification'] }),
    row({ status: 'closed', missing_evidence: ['whatever'] }),
  ], { now: NOW });
  assert.deepStrictEqual(lev, []);
});

test('every verdict is one of the four, and every step has an owner', () => {
  for (const over of [{}, { deadline_confirmed: false }, { status: 'closed' },
    { missing_evidence: ['HUBZone certification'] }, { response_deadline: null }]) {
    const a = A.adviseOnContract(row(over), { now: NOW });
    assert.ok(A.VERDICTS.includes(a.verdict), a.verdict);
    assert.ok(a.headline && a.headline.length > 5);
    for (const s of a.steps) {
      assert.ok(s.action && s.owner, JSON.stringify(s));
    }
  }
});

test('INELIGIBLE never becomes a bid, and names the licence instead', () => {
  // The failure this prevents: by every measure the advice engine looks at — PSC family, NAICS,
  // a named molecule, a firm deadline, a priced line — a VA radiopharmaceutical solicitation is
  // an excellent opportunity. Before 2026-12-01 an INELIGIBLE row fell through every branch and
  // came out the far end recommending a bid.
  const r = A.adviseOnContract({
    title: 'Minneapolis VAHCS FDG (Fluorodeoxyglucose F18) Solicitation',
    status: 'open',
    response_deadline: '2026-12-13T17:00:00Z',
    relevance: {
      verdict: 'INELIGIBLE',
      score: 0,
      lines: [],
      reasons: ['INELIGIBLE: "PSC 6505" — Federal Supply Class 6505 is Drugs and Biologicals'],
      vetoes: [],
      missing_credentials: ['fda_establishment_registration', 'nrc_materials_licence'],
      eligibility_barred: true,
    },
    pricing: { unit_price: 1200, quantity: 40 },
  }, { now: new Date('2026-12-01T00:00:00Z') });

  assert.strictEqual(r.verdict, 'INELIGIBLE', JSON.stringify(r));
  assert.strictEqual(r.steps.length, 0, 'there is no bid step for work we may not perform');
  assert.strictEqual(r.urgency, 'none', 'a deadline we cannot answer is not urgent');
  assert.deepStrictEqual(r.blocked_by,
    ['fda_establishment_registration', 'nrc_materials_licence']);
  // And it is NOT flattened into SKIP: the licence is the actionable part.
  assert.notStrictEqual(r.verdict, 'SKIP');
  assert.ok(r.why.some((x) => /Would require/.test(x)), JSON.stringify(r.why));
});

test('PARTNER_REQUIRED is never one step from a bid', () => {
  // What this function returned for NIEHS 75N98027Q00090 before 2026-12-01: PREPARE, "One thing
  // stands between this and a bid", the one thing being a deadline confirmation. The contract
  // needs Sanger and whole-plasmid sequencing at 2,000-3,000 samples a month on the contractor's
  // own instruments, with courier pickup from Research Triangle Park.
  const r = A.adviseOnContract({
    title: 'DNA Sequencing Service',
    status: 'open',
    response_deadline: '2026-12-07T13:00:00Z',
    relevance: {
      verdict: 'PARTNER_REQUIRED',
      score: 30,
      lines: ['analytical_services'],
      reasons: [
        'PARTNER REQUIRED: "sequencing instrumentation" — the offeror must hold its own '
        + 'instrumentation and laboratory capacity; sequencing laboratory is not recorded as held',
        'NOT EXCLUDED. Two things decide whether a partner can fulfil it...',
      ],
      vetoes: [],
      missing_credentials: [],
      missing_capabilities: ['on_site_laboratory', 'sequencing_laboratory'],
      eligibility_barred: false,
      partner_required: true,
    },
    deadline_confirmed_at: null,
  }, { now: new Date('2026-12-01T00:00:00Z') });

  assert.strictEqual(r.verdict, 'PARTNER_REQUIRED', JSON.stringify(r));
  assert.ok(!['BID', 'PREPARE'].includes(r.verdict));
  // Exactly one step, and it is not a bid step. Writing a proposal before knowing whether the
  // work can be subcontracted is how a federal proposal asserts something nobody verified.
  assert.strictEqual(r.steps.length, 1);
  assert.strictEqual(r.steps[0].kind, 'assess_partner_feasibility');
  assert.deepStrictEqual(r.blocked_by, ['on_site_laboratory', 'sequencing_laboratory']);
  // And not flattened into SKIP: the work IS Abiozen's line, and a partner route is real.
  assert.notStrictEqual(r.verdict, 'SKIP');
  assert.match(r.headline, /no record of operating/);
});

// ── A HARD BAR FOUND BY THE RANKER MUST REACH THE ADVICE ────────────────────
//
// Found on the live staging board 2026-12-02: seven of twenty-six shown opportunities carried
// ranking tier BARRED and advice verdict PREPARE simultaneously, because nothing in
// contract-advice.js read `ranking`. The board told procurement to start work on a notice another
// layer of the same system had already judged unfulfillable.
test('a cannot_be_fulfilled bar is never reported as PREPARE', () => {
  const row = {
    title: 'Microbiology Culture Media & Blood Reagents',
    status: 'open',
    response_deadline: '2026-12-20',
    deadline_confirmed: false,
    relevance: { verdict: 'RELEVANT', score: 70, reasons: [], vetoes: [], missing_credentials: [] },
    ranking: {
      score: 40,
      tier: 'BARRED',
      bars: [{
        kind: 'cannot_be_fulfilled',
        detail: 'required_certifications: the notice references cGMP and no verified certification '
          + 'or accreditation is on record',
      }],
    },
    missing_evidence: [],
  };
  const r = A.adviseOnContract(row, { now: new Date('2026-12-01T00:00:00Z') });

  assert.strictEqual(r.verdict, 'CANNOT FULFIL', JSON.stringify(r));
  assert.ok(!['BID NOW', 'PREPARE'].includes(r.verdict), 'a hard bar must not advise bid preparation');
  assert.match(r.headline, /cannot be performed/);
  assert.ok(r.blocked_by.some((b) => /cGMP/.test(b)), 'the bar must be carried in blocked_by');

  // Exactly one step, and it is a capability DECISION rather than bid preparation. Confirming a
  // deadline on a notice that cannot be fulfilled is work that cannot lead anywhere.
  assert.strictEqual(r.steps.length, 1);
  assert.strictEqual(r.steps[0].owner, 'Naresh');
  assert.ok(!/deadline/i.test(r.steps[0].action), 'the step must not be a bid-preparation step');
  assert.match(r.steps[0].detail, /reversible/,
    'the bar must be stated as liftable by evidence, not as a permanent exclusion');
});

// SKIP means "not our line of work". These are reagents — squarely the line of work — so flattening
// the two would lose the only part the owner can act on.
test('CANNOT FULFIL is not flattened into SKIP, and the verdict is a declared one', () => {
  const row = {
    status: 'open',
    response_deadline: '2026-12-20',
    relevance: { verdict: 'RELEVANT', score: 70, reasons: [], vetoes: [], missing_credentials: [] },
    ranking: { tier: 'BARRED', bars: [{ kind: 'cannot_be_fulfilled', detail: 'no verified certification is on record' }] },
  };
  const r = A.adviseOnContract(row, { now: new Date('2026-12-01T00:00:00Z') });
  assert.notStrictEqual(r.verdict, 'SKIP');
  assert.ok(A.VERDICTS.includes(r.verdict),
    `${r.verdict} is returned but not declared in VERDICTS — an undeclared verdict makes a "valid verdict" assertion pass by never seeing it`);
});

// The negative control: without the bar, the same row advises PREPARE. Otherwise the branch above
// could be swallowing every row and the assertions would still pass.
test('without a hard bar the same row still advises PREPARE', () => {
  const row = {
    status: 'open',
    response_deadline: '2026-12-20',
    deadline_confirmed: false,
    relevance: { verdict: 'RELEVANT', score: 70, reasons: [], vetoes: [], missing_credentials: [] },
    ranking: { tier: 'REVIEW', bars: [] },
    missing_evidence: [],
  };
  const r = A.adviseOnContract(row, { now: new Date('2026-12-01T00:00:00Z') });
  assert.strictEqual(r.verdict, 'PREPARE', JSON.stringify(r));
});

// A bar of another kind must NOT trigger the branch — only cannot_be_fulfilled is a hard bar.
test('a non-fulfilment bar does not suppress bid preparation', () => {
  const row = {
    status: 'open',
    response_deadline: '2026-12-20',
    deadline_confirmed: false,
    relevance: { verdict: 'RELEVANT', score: 70, reasons: [], vetoes: [], missing_credentials: [] },
    ranking: { tier: 'REVIEW', bars: [{ kind: 'some_other_concern', detail: 'worth a look' }] },
    missing_evidence: [],
  };
  const r = A.adviseOnContract(row, { now: new Date('2026-12-01T00:00:00Z') });
  assert.strictEqual(r.verdict, 'PREPARE', JSON.stringify(r));
});
