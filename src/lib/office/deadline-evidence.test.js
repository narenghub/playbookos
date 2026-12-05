// ── THE GATE MUST NOT OPEN BY MACHINE ───────────────────────────────────────
//
//   node --test src/lib/office/deadline-evidence.test.js
//
// The assertions that matter are the ones about the LINE: source_verified never satisfies the
// is_biddable gate, and an expired deadline is expired whoever confirmed it. The amendment-chain
// cases are built from the real USGS document set, where seven sources carry six different dates.

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const D = require('./deadline-evidence');

const NOW = new Date('2026-12-01T12:00:00Z');

// The real chain from USGS 140G0226Q0047, read from the attachments on 2026-12-01.
const USGS_SOURCES = [
  { kind: 'base_solicitation', date: '2026-09-04T18:30:00Z', label: 'base, Quotation Submission' },
  { kind: 'amendment', sequence: 1, date: '2026-09-18T18:30:00Z', label: 'Amd 0001' },
  { kind: 'amendment', sequence: 2, date: '2026-10-23T18:30:00Z', label: 'Amd 0002' },
  { kind: 'amendment', sequence: 3, date: '2026-11-05T19:30:00Z', label: 'Amd 0003' },
  { kind: 'amendment', sequence: 4, date: '2026-12-11T19:30:00Z', label: 'Amd 0004' },
  { kind: 'amendment', sequence: 5, date: '2026-12-11T19:30:00Z', label: 'Amd 0005' },
];

// ── THE LINE ────────────────────────────────────────────────────────────────

test('source_verified does NOT satisfy the is_biddable gate', () => {
  // The entire point of the module. Two machines agreeing is worth a lot and is not a person
  // taking responsibility for a date a bid will be filed against. If this ever returns true, the
  // human confirmation gate has been removed by the thing that was supposed to feed it.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources: USGS_SOURCES,
    now: NOW,
  });
  assert.strictEqual(p.status, 'source_verified');
  assert.strictEqual(p.satisfies_biddable_gate, false);
  assert.strictEqual(p.human_confirmed, false);
  assert.strictEqual(p.confirmed_by, null);
  assert.deepStrictEqual(p.next_action, { kind: 'confirm_deadline' });
});

test('only a named person opens the gate', () => {
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources: USGS_SOURCES,
    confirmedAt: '2026-12-01T09:00:00Z',
    confirmedBy: 'naren@abiozen.com',
    now: NOW,
  });
  assert.strictEqual(p.status, 'human_confirmed');
  assert.strictEqual(p.satisfies_biddable_gate, true);
  assert.strictEqual(p.confirmed_by, 'naren@abiozen.com');
});

test('a timestamp without a person is not a confirmation', () => {
  // The schema enforces this with a CHECK constraint; so does this module, because a half-written
  // confirmation must not be read as a whole one by anything.
  for (const half of [
    { confirmedAt: '2026-12-01T09:00:00Z', confirmedBy: null },
    { confirmedAt: null, confirmedBy: 'naren@abiozen.com' },
  ]) {
    const p = D.assembleDeadlineEvidence({
      feedDeadline: '2026-12-11T19:30:00Z', sources: USGS_SOURCES, now: NOW, ...half,
    });
    assert.strictEqual(p.satisfies_biddable_gate, false, JSON.stringify(half));
    assert.strictEqual(p.human_confirmed, false);
  }
});

// ── AMENDMENT ORDER ─────────────────────────────────────────────────────────

test('a superseded base date is reported as superseded, not as a conflict', () => {
  // The real chain: SIX different dates across seven sources. A naive conflict check calls that
  // chaos and buries the one disagreement that would matter. The base document saying 4 September
  // is not in conflict with anything — it was superseded five times.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z', sources: USGS_SOURCES, now: NOW,
  });
  assert.deepStrictEqual(p.conflicts, [], 'a chain is not a conflict');
  assert.strictEqual(p.governing, '2026-12-11T19:30:00.000Z');
  // Seven sources: the feed ties with Amd 0005 as the two governing peers, leaving amendments
  // 0004 down to 0001 and the base document superseded.
  assert.strictEqual(p.superseded.length, 5, JSON.stringify(p.superseded.map((s) => s.label)));
  assert.strictEqual(p.corroborating_sources, 2, 'the feed and Amd 0005 agree');
  assert.ok(p.superseded.some((s) => s.label === 'base, Quotation Submission'));
  // And the full chain stays readable, so a person can see how the date moved.
  assert.strictEqual(p.chain.length, 7);
});

test('a later amendment supersedes an earlier one even when it pulls the date EARLIER', () => {
  // "Latest date wins" is right on the USGS chain by luck. Amendments also shorten deadlines, and
  // that is the case where the shortcut quietly reports a date that has already passed as future.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-05T17:00:00Z',
    sources: [
      { kind: 'amendment', sequence: 1, date: '2026-12-20T17:00:00Z', label: 'Amd 0001' },
      { kind: 'amendment', sequence: 2, date: '2026-12-05T17:00:00Z', label: 'Amd 0002 — moved up' },
    ],
    now: NOW,
  });
  assert.strictEqual(p.governing, '2026-12-05T17:00:00.000Z');
  assert.ok(p.superseded.some((s) => s.date === '2026-12-20T17:00:00.000Z'),
    'the LATER-DATED but EARLIER-NUMBERED amendment is the superseded one');
  assert.deepStrictEqual(p.conflicts, []);
});

test('an unnumbered amendment cannot be shown to supersede a numbered one', () => {
  const p = D.assembleDeadlineEvidence({
    feedDeadline: null,
    sources: [
      { kind: 'amendment', sequence: 3, date: '2026-12-11T19:30:00Z', label: 'Amd 0003' },
      { kind: 'amendment', date: '2026-12-02T19:30:00Z', label: 'amendment, number unread' },
    ],
    now: NOW,
  });
  assert.strictEqual(p.governing, '2026-12-11T19:30:00.000Z');
});

// ── CONFLICT ────────────────────────────────────────────────────────────────

test('the feed disagreeing with the governing amendment IS a conflict', () => {
  // Equal standing, and the one disagreement worth a person's time. The feed is the administrative
  // system of record and the amendment is the instrument; neither silently overrules the other.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-18T19:30:00Z',
    sources: [{ kind: 'amendment', sequence: 5, date: '2026-12-11T19:30:00Z', label: 'Amd 0005' }],
    now: NOW,
  });
  assert.strictEqual(p.status, 'conflicting');
  assert.strictEqual(p.satisfies_biddable_gate, false);
  assert.strictEqual(p.conflicts.length, 1);
  assert.strictEqual(p.conflicts[0].differs_by_hours, 168);
  assert.deepStrictEqual(p.next_action, { kind: 'resolve_deadline_conflict' });
  // The governing date is shown, and explicitly disclaimed as a resolution.
  assert.match(p.note, /NOT a resolution/);
});

test('a conflict is reported once, not once per direction', () => {
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-18T19:30:00Z',
    sources: [{ kind: 'amendment', sequence: 1, date: '2026-12-11T19:30:00Z' }],
    now: NOW,
  });
  assert.strictEqual(p.conflicts.length, 1);
});

test('seconds-level drift is not a conflict, an hour is', () => {
  // 19:30:00Z against 2:30 PM ET rendered without seconds is a rounding artefact. A one-hour gap
  // is a real disagreement — usually a time-zone error — and those must surface.
  const near = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources: [{ kind: 'amendment', sequence: 5, date: '2026-12-11T19:30:45Z' }],
    now: NOW,
  });
  assert.deepStrictEqual(near.conflicts, []);
  assert.strictEqual(near.status, 'source_verified');

  const hour = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources: [{ kind: 'amendment', sequence: 5, date: '2026-12-11T20:30:00Z' }],
    now: NOW,
  });
  assert.strictEqual(hour.status, 'conflicting');
});

// ── EXPIRY OUTRANKS EVERYTHING ──────────────────────────────────────────────

test('an expired deadline is expired even when a person confirmed it', () => {
  // The most dangerous output this module could produce is an expired solicitation shown as
  // confirmed and biddable. A stale confirmation must not keep it alive.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-09-04T18:30:00Z',
    sources: [{ kind: 'base_solicitation', date: '2026-09-04T18:30:00Z' }],
    confirmedAt: '2026-08-01T09:00:00Z',
    confirmedBy: 'naren@abiozen.com',
    now: NOW,
  });
  assert.strictEqual(p.status, 'expired');
  assert.strictEqual(p.satisfies_biddable_gate, false);
  assert.match(p.note, /does not keep an expired/);
  assert.deepStrictEqual(p.next_action, { kind: 'archive_expired' });
});

test('expiry is judged on the GOVERNING date, not the earliest one', () => {
  // Reading the base document alone, USGS 140G0226Q0047 closed on 4 September — and it is open
  // until 11 December. An expiry check against the wrong source discards a live solicitation.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z', sources: USGS_SOURCES, now: NOW,
  });
  assert.notStrictEqual(p.status, 'expired');
});

// ── NOTHING READ IS NOT A FINDING ───────────────────────────────────────────

test('no deadline from any source is reported as unread, not as no deadline', () => {
  const p = D.assembleDeadlineEvidence({ feedDeadline: null, sources: [], now: NOW });
  assert.strictEqual(p.status, 'unverified');
  assert.strictEqual(p.governing, null);
  assert.match(p.note, /have not been read/);
  assert.match(p.note, /says nothing about whether the notice has a deadline/);
  assert.deepStrictEqual(p.next_action, { kind: 'retrieve_solicitation_documents' });
});

test('the feed alone is unverified — the state every notice starts in', () => {
  // All 199 current opportunities on 2026-12-01. No document had been read against any of them.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z', sources: [], now: NOW,
  });
  assert.strictEqual(p.status, 'unverified');
  assert.strictEqual(p.satisfies_biddable_gate, false);
  assert.match(p.note, /no solicitation document has been read/);
});

test('NIEHS: document and feed agreeing is the clean source_verified case', () => {
  // 75N98027Q00090 — the solicitation text says 7 December 2026 at 8:00 AM EST and the feed says
  // 2026-12-07T13:00:00Z. Those are the same moment, from two independent readings.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-07T13:00:00Z',
    sources: [{ kind: 'base_solicitation', date: '2026-12-07T13:00:00Z', label: 'solicitation text' }],
    now: NOW,
  });
  // The base document is LOWER standing than the feed, so it corroborates without being a peer —
  // which means one agreeing peer only, and the honest status is still unverified-by-peer.
  assert.ok(['source_verified', 'unverified'].includes(p.status), p.status);
  assert.strictEqual(p.satisfies_biddable_gate, false);
  assert.strictEqual(p.governing, '2026-12-07T13:00:00.000Z');
});

// ── SUMMARY ─────────────────────────────────────────────────────────────────

test('the summary reports why the gate is closed, not only that it is', () => {
  // "0 of 199 biddable" read as an outage and triggered a production incident investigation. The
  // number was right; it carried no reason.
  const s = D.summariseDeadlines([
    { status: 'source_verified', satisfies_biddable_gate: false },
    { status: 'source_verified', satisfies_biddable_gate: false },
    { status: 'unverified', satisfies_biddable_gate: false },
    { status: 'conflicting', satisfies_biddable_gate: false },
    { status: 'human_confirmed', satisfies_biddable_gate: true },
    { status: 'expired', satisfies_biddable_gate: false },
  ]);
  assert.strictEqual(s.total, 6);
  assert.strictEqual(s.satisfies_gate, 1);
  assert.strictEqual(s.awaiting_human_confirmation, 2);
  assert.strictEqual(s.awaiting_documents, 1);
  assert.strictEqual(s.needs_resolution, 1);
  assert.match(s.note, /not because anything failed/);
});

// ── NO SIDE EFFECTS ─────────────────────────────────────────────────────────

test('the module cannot write, confirm, or reach anything', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const LEX = require('../../../scripts/js-lex.js');
  const src = LEX.blankCommentsOnly(
    fs.readFileSync(path.join(__dirname, 'deadline-evidence.js'), 'utf8'));

  for (const forbidden of ['INSERT', 'UPDATE ', 'DELETE', 'fetch(', 'http']) {
    assert.ok(!src.includes(forbidden),
      `the evidence assembler must not ${forbidden} — it returns a packet and a person decides`);
  }
  // It must never name the confirmation columns as a write target. Reading them is its job;
  // setting them belongs to opportunity-tracker.confirmDeadline, which requires a person.
  assert.ok(!/deadline_confirmed_at\s*=/.test(src),
    'deadline_confirmed_at must never be assigned here');
  assert.ok(!/confirmDeadline/.test(src), 'it must not call the confirmation path either');

  const requires = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
  assert.deepStrictEqual([...new Set(requires)], [], 'a pure module imports nothing');
});

// ── A DAY IS NOT AN INSTANT ─────────────────────────────────────────────────
//
// Wiring document extraction to this module produced a conflict on the real USGS chain where there
// is none. Amendment 0005 says "Solicitation closes December 11, 2026" — a day. The feed says
// 2026-12-11T19:30:00Z — an instant. Parsed as instants they appeared to disagree by 19.5 hours,
// so the governing amendment and the system of record were reported in conflict. They agree.

test('a date-only amendment agreeing with a timestamped feed is not a conflict', () => {
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources: [{ kind: 'amendment', sequence: 5, date: '2026-12-11', label: 'Amd 0005' }],
    now: NOW,
  });
  assert.deepStrictEqual(p.conflicts, [], JSON.stringify(p.conflicts));
  assert.strictEqual(p.status, 'source_verified');
});

test('the reported instant comes from the timestamped peer, not the day-only one', () => {
  // Reporting the amendment's midnight would move a 2:30 PM deadline 14.5 hours earlier and show
  // a bid filed on time as late. The amendment fixes the DAY; the feed publishes the TIME OF DAY.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources: [{ kind: 'amendment', sequence: 5, date: '2026-12-11' }],
    now: NOW,
  });
  assert.strictEqual(p.governing, '2026-12-11T19:30:00.000Z');
  assert.strictEqual(p.governing_precision, 'minute');
});

test('a one-DAY disagreement still conflicts, which is what the tolerance must not hide', () => {
  // Widening the tolerance to 24 hours would have silenced the false conflict above AND this,
  // which is the one most worth catching.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources: [{ kind: 'amendment', sequence: 5, date: '2026-12-12' }],
    now: NOW,
  });
  assert.strictEqual(p.status, 'conflicting');
  assert.strictEqual(p.conflicts.length, 1);
});

test('an hour apart between two TIMESTAMPED sources still conflicts', () => {
  // Day-granularity comparison applies only when a source states a day. Two instants are still
  // compared tightly, so a time-zone error surfaces.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources: [{ kind: 'amendment', sequence: 5, date: '2026-12-11T20:30:00Z' }],
    now: NOW,
  });
  assert.strictEqual(p.status, 'conflicting');
});

test('precision is read from the shape of the value', () => {
  assert.strictEqual(D.precisionOf('2026-12-11'), 'day');
  assert.strictEqual(D.precisionOf('2026-12-11T19:30:00Z'), 'minute');
  assert.strictEqual(D.precisionOf(new Date('2026-12-11T19:30:00Z')), 'minute');
});

test('a lower-standing document agreeing with the feed IS corroboration', () => {
  // The real NIEHS case. Its solicitation text states 7 December and the feed states the same
  // moment — a document independently confirming the system of record. It came out `unverified`
  // because a base solicitation is lower standing than the feed and so was not counted as a peer.
  // Corroboration and conflict are different questions; only the second needs equal standing.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-07T13:00:00Z',
    sources: [{ kind: 'base_solicitation', date: '2026-12-07', label: 'solicitation text' }],
    now: NOW,
  });
  assert.strictEqual(p.status, 'source_verified', JSON.stringify(p));
  assert.strictEqual(p.corroborating_sources, 1);
  assert.strictEqual(p.corroborated_by[0].label, 'solicitation text');
  // Still not biddable. A document agreeing with a feed is two machines agreeing.
  assert.strictEqual(p.satisfies_biddable_gate, false);
});

test('a document stating a date the chain has MOVED corroborates nothing', () => {
  // The case the equal-standing rule got right by accident, and which must survive relaxing it:
  // base says 4 September, feed says 11 December, no amendment read. The base does not agree with
  // the reported date, so there is no corroboration and the honest status is unverified.
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z',
    sources: [{ kind: 'base_solicitation', date: '2026-09-04', label: 'base' }],
    now: NOW,
  });
  assert.strictEqual(p.status, 'unverified', JSON.stringify(p));
  assert.strictEqual(p.corroborating_sources, 0);
  assert.strictEqual(p.superseded.length, 1);
});

test('the feed cannot corroborate itself', () => {
  const p = D.assembleDeadlineEvidence({
    feedDeadline: '2026-12-11T19:30:00Z', sources: [], now: NOW,
  });
  assert.strictEqual(p.corroborating_sources, 0);
  assert.strictEqual(p.status, 'unverified');
});
