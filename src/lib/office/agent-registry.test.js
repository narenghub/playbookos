// ── CAN TWO AGENTS BOTH DECIDE TO EMAIL THE SAME SUPPLIER TODAY? ─────────────
//
//   node --test src/lib/office/agent-registry.test.js
//
// The guarantee this module exists for cannot be demonstrated by a happy path. It is a guarantee
// about what happens when two processes act at the same instant, and about what happens when one of
// them dies holding a claim — so every test below is one of those two cases or an adversarial
// variant of them.
//
// ── THE FAKE MODELS THE UPSERT'S WHERE CLAUSE, NOT ITS INTENT ────────────────
//
// claimWork is a single conditional UPSERT whose WHERE clause carries every takeover condition. A
// fake that granted a claim whenever the row looked free would pass every test here while proving
// nothing about the real statement — the shape of failure this repository has found five times. So
// the fake below implements the predicate literally, and one test deliberately swaps in a
// permissive fake to show the suite notices.
//
// ⚠️ AND THE LIMIT OF THAT, MEASURED RATHER THAN ASSUMED. The fake applies its OWN copy of each
// predicate, so a change to the module's SQL does not change the fake's behaviour. Mutation testing
// confirmed it: four deliberate breaks — the takeover predicate deleted, the session-end sweep no
// longer matching held claims, resolveUnknown widened to accept a held claim, and renewClaim no
// longer requiring the holding session — ALL PASS THIS FILE. Every one is caught by
// `agent-registry-sql.test.js`, which executes the module's real statements against in-memory
// SQLite. This file is for control flow and error injection. Do not trust it for an SQL predicate.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

const reg = require('./agent-registry');

const CTX = Object.freeze({ companyId: 'abiozen' });
const NOW = Date.parse('2026-12-09T20:00:00Z');

// ── a fake database that refuses to be vague ─────────────────────────────────
function fakeDb({ claims = {}, sessions = {}, failOn = null, permissiveClaim = false } = {}) {
  const C = { ...claims };          // key -> row
  const S = { ...sessions };        // session_id -> row
  const events = [];
  const calls = [];
  const key = (p) => [p[1], p[2], p[3], p[4]].join('|');

  const query = async (rawSql, params = []) => {
    const sql = String(rawSql).replace(/\s+/g, ' ').trim();
    calls.push({ sql, params });
    if (failOn && failOn.test(sql)) throw new Error('simulated database failure');

    if (/INSERT INTO office_work_events/.test(sql)) { events.push(params); return { rows: [] }; }

    // ── the conditional claim UPSERT ──────────────────────────────────────
    if (/INSERT INTO office_work_claims/.test(sql)) {
      const k = key(params);
      const [, subject_type, subject_id, purpose, window_key, session_id, agent, expires_at] = params;
      const cur = C[k];
      const takeable = permissiveClaim
        ? true
        : (!cur || cur.state === 'released' || (cur.state === 'held' && cur.session_id === session_id));
      if (!takeable) return { rows: [] };
      C[k] = { company_id: params[0], subject_type, subject_id, purpose, window_key, session_id, agent,
        state: 'held', claimed_at: new Date(NOW).toISOString(), expires_at, settled_at: null, finding: null };
      return { rows: [{ session_id, state: 'held', expires_at }] };
    }

    if (/SELECT session_id, agent, state, claimed_at, expires_at, finding FROM office_work_claims/.test(sql)) {
      const k = [params[1], params[2], params[3], params[4]].join('|');
      return { rows: C[k] ? [C[k]] : [] };
    }

    if (/UPDATE office_work_claims SET expires_at/.test(sql)) {
      const k = [params[1], params[2], params[3], params[4]].join('|');
      const cur = C[k];
      if (!cur || cur.state !== 'held' || cur.session_id !== params[6]) return { rows: [] };
      cur.expires_at = params[5];
      return { rows: [{ expires_at: cur.expires_at }] };
    }

    if (/UPDATE office_work_claims SET state=\$6, settled_at=NOW\(\), finding=\$7, evidence/.test(sql)) {
      const k = [params[1], params[2], params[3], params[4]].join('|');
      const cur = C[k];
      if (!cur || cur.state !== 'held' || cur.session_id !== params[8]) return { rows: [] };
      cur.state = params[5]; cur.finding = params[6]; cur.settled_at = 'now';
      return { rows: [{ state: cur.state }] };
    }

    if (/UPDATE office_work_claims SET state=\$6, settled_at=NOW\(\), finding=\$7 WHERE/.test(sql)) {
      const k = [params[1], params[2], params[3], params[4]].join('|');
      const cur = C[k];
      if (!cur || cur.state !== 'unknown') return { rows: [] };
      cur.state = params[5]; cur.finding = params[6];
      return { rows: [{ state: cur.state }] };
    }

    if (/UPDATE office_work_claims SET state = 'unknown'/.test(sql)) {
      const out = [];
      for (const k of Object.keys(C)) {
        const c = C[k];
        if (c.company_id === params[0] && c.session_id === params[1] && c.state === 'held') {
          c.state = 'unknown'; c.finding = 'session ended while the claim was held';
          out.push({ subject_type: c.subject_type, subject_id: c.subject_id, purpose: c.purpose, window_key: c.window_key });
        }
      }
      return { rows: out };
    }

    if (/SELECT purpose, window_key, session_id, agent, state, claimed_at, settled_at, finding/.test(sql)) {
      return { rows: Object.values(C).filter((c) => c.subject_type === params[1] && c.subject_id === params[2]) };
    }
    if (/SELECT at, purpose, session_id, agent, outcome, detail FROM office_work_events/.test(sql)) {
      return { rows: [] };
    }
    if (/SELECT subject_type, subject_id, purpose, window_key, session_id, agent, state/.test(sql)) {
      return { rows: Object.values(C).filter((c) => c.state === 'held' || c.state === 'unknown') };
    }

    // ── sessions ──────────────────────────────────────────────────────────
    if (/INSERT INTO office_agent_sessions/.test(sql)) {
      const [session_id, company_id, kind, label, agent, objective_id] = params;
      const cur = S[session_id];
      if (cur && cur.company_id !== company_id) return { rows: [] };   // the cross-tenant refusal
      S[session_id] = cur
        ? { ...cur, ended_at: null, end_reason: null, last_seen_at: 'now' }
        : { session_id, company_id, kind, label, agent, objective_id, started_at: new Date(NOW).toISOString(),
          last_seen_at: new Date(NOW).toISOString(), ended_at: null };
      return { rows: [{ session_id, company_id, kind, started_at: S[session_id].started_at }] };
    }
    if (/UPDATE office_agent_sessions SET last_seen_at/.test(sql)) {
      const cur = S[params[0]];
      if (!cur || cur.company_id !== params[1] || cur.ended_at) return { rows: [] };
      cur.last_seen_at = 'now';
      return { rows: [{ session_id: cur.session_id }] };
    }
    if (/UPDATE office_agent_sessions SET ended_at/.test(sql)) {
      const cur = S[params[0]];
      if (!cur || cur.company_id !== params[1] || cur.ended_at) return { rows: [] };
      cur.ended_at = 'now'; cur.end_reason = params[2];
      return { rows: [{ session_id: cur.session_id }] };
    }
    if (/SELECT session_id, kind, label, agent, objective_id, started_at, last_seen_at/.test(sql)) {
      return { rows: Object.values(S).filter((s) => s.company_id === params[0] && !s.ended_at) };
    }

    throw new Error(`fake db was asked a question it was not told to expect:\n  ${sql}`);
  };
  return { deps: { query, now: () => NOW }, C, S, events, calls };
}

const SUBJ = { subjectType: 'supplier', subjectId: 'sup-spectrum', purpose: 'outreach' };

// ═══ the guarantee ═════════════════════════════════════════════════════════

test('TWO SESSIONS, ONE SUBJECT: exactly one claim is granted', async () => {
  const f = fakeDb({});
  const a = await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-a' }, f.deps);
  const b = await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-b' }, f.deps);
  assert.equal(a.claimed, true, a.reason);
  assert.equal(b.claimed, false, 'a second session must not also claim the same subject and purpose');
  assert.equal(b.reason, 'held_by_another_session');
  assert.equal(b.heldBy.session_id, 's-a', 'the refusal must say who holds it');
});

test('the suite DETECTS a permissive claim implementation', async () => {
  // If the real UPSERT's WHERE clause were dropped, both sessions would claim. This proves the
  // test above is measuring the predicate and not merely the happy path.
  const f = fakeDb({ permissiveClaim: true });
  await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-a' }, f.deps);
  const b = await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-b' }, f.deps);
  assert.equal(b.claimed, true,
    'with the takeover predicate removed the second claim succeeds — which is exactly what the '
    + 'previous test would have failed to notice had it not been written against the predicate');
});

test('the same session re-claiming is IDEMPOTENT, not a duplicate', async () => {
  // A retry of a worker's own interrupted work must not be refused, or a crash loop deadlocks a
  // subject for ever.
  const f = fakeDb({});
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps)).claimed, true);
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps)).claimed, true);
  assert.equal(Object.keys(f.C).length, 1, 'a re-claim must not create a second claim row');
});

test('AN EXPIRED LEASE HELD BY ANOTHER SESSION IS STILL NOT CLAIMABLE', async () => {
  // The rule that cost the most, borrowed from worker/leases.js: an expired lease does NOT mean the
  // work did not happen. For an outreach email, re-running it sends a second message to a real
  // person who cannot be told it was a retry.
  const f = fakeDb({});
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a', leaseMs: 1000 }, f.deps);
  f.C[Object.keys(f.C)[0]].expires_at = new Date(NOW - 60000).toISOString();
  const b = await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-b' }, f.deps);
  assert.equal(b.claimed, false, 'an expired lease is not an invitation');
  assert.equal(b.reason, 'held_with_expired_lease');
});

test('a DONE claim is refused, and says so distinctly from "somebody is doing it"', async () => {
  const f = fakeDb({});
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps);
  await reg.settleWork(CTX, { ...SUBJ, sessionId: 's-a', state: 'done', finding: 'emailed the RFQ' }, f.deps);
  const b = await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-b' }, f.deps);
  assert.equal(b.reason, 'already_done',
    'an agent told only "no" cannot tell "in progress" from "already done" from "nobody knows"');
});

test('a RELEASED claim is claimable again', async () => {
  const f = fakeDb({});
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps);
  await reg.settleWork(CTX, { ...SUBJ, sessionId: 's-a', state: 'released' }, f.deps);
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-b' }, f.deps)).claimed, true,
    'released means "I did not do it and somebody may" — a boundary that refused this would be an outage');
});

// ═══ worker interruption ═══════════════════════════════════════════════════

test('ENDING A SESSION DOES NOT RELEASE ITS CLAIMS — they become unknown', async () => {
  const f = fakeDb({});
  await reg.registerSession(CTX, { sessionId: 's-a', kind: 'worker', label: 'imac' }, f.deps);
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps);
  const e = await reg.endSession(CTX, { sessionId: 's-a', reason: 'process exited' }, f.deps);
  assert.equal(e.ended, true);
  assert.equal(e.claimsMadeUnknown, 1);

  const b = await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-b' }, f.deps);
  assert.equal(b.claimed, false, 'a crashed session must not hand its work to the next agent');
  assert.equal(b.reason, 'outcome_unknown_requires_resolution');
});

test('UNKNOWN is only escapable through an explicit, accounted resolution', async () => {
  const f = fakeDb({});
  await reg.registerSession(CTX, { sessionId: 's-a', kind: 'worker' }, f.deps);
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps);
  await reg.endSession(CTX, { sessionId: 's-a' }, f.deps);

  // No resolver, a token finding, and a nonsense outcome are each refused. These guards are about
  // the RESOLUTION and not the work, so `done` is used: SUBJ is an outreach claim, and since the
  // re-executability gate landed, `released` on outreach is refused by that gate instead — which
  // would make these three assertions pass for the wrong reason.
  assert.equal((await reg.resolveUnknown(CTX, { ...SUBJ, finding: 'checked the mailbox, nothing sent', outcome: 'done' }, f.deps)).reason, 'no_resolver');
  assert.match((await reg.resolveUnknown(CTX, { ...SUBJ, resolvedBy: 'naren', finding: 'ok', outcome: 'done' }, f.deps)).reason, /finding of at least 10/);
  assert.match((await reg.resolveUnknown(CTX, { ...SUBJ, resolvedBy: 'naren', finding: 'checked the sent folder; nothing went out', outcome: 'maybe' }, f.deps)).reason, /outcome must be/);

  // "Once a human has established what happened, the subject is workable again" holds only for
  // work a second attempt cannot duplicate. SUBJ is outreach, so the same release is now refused
  // (agent-registry-reattempt.test.js) — the original property is kept here on research, which is
  // declared re-executable, with the recorded reason the gate requires.
  const RESEARCH = { subjectType: 'supplier', subjectId: 'sup-spectrum', purpose: 'research' };
  await reg.registerSession(CTX, { sessionId: 's-r', kind: 'worker' }, f.deps);
  await reg.claimWork(CTX, { ...RESEARCH, sessionId: 's-r' }, f.deps);
  await reg.endSession(CTX, { sessionId: 's-r' }, f.deps);
  const r = await reg.resolveUnknown(CTX, { ...RESEARCH, resolvedBy: 'naren',
    finding: 'checked the sent folder; nothing went out',
    outcome: 'released', overrideReason: 'nothing was written, safe to research again' }, f.deps);
  assert.equal(r.resolved, true, r.reason);
  assert.equal((await reg.claimWork(CTX, { ...RESEARCH, sessionId: 's-b' }, f.deps)).claimed, true,
    'once a human has established what happened, re-executable work is workable again');
});

test('resolveUnknown works ONLY from unknown — it is not a way to steal a held claim', async () => {
  const f = fakeDb({});
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps);
  // `done`, not `released`: this test is about STATE — a held claim is not unknown — and on an
  // outreach subject `released` is now refused by the re-executability gate first, so the
  // assertion would pass without ever exercising the state guard it exists for.
  const r = await reg.resolveUnknown(CTX, { ...SUBJ, resolvedBy: 'naren', finding: 'I think it is fine honestly', outcome: 'done' }, f.deps);
  assert.equal(r.resolved, false);
  assert.equal(r.reason, 'not_unknown');
});

// ═══ the windows ═══════════════════════════════════════════════════════════

test('"once ever" and "once today" are different claims, by key', async () => {
  const f = fakeDb({});
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, window: 'once', sessionId: 's-a' }, f.deps)).claimed, true);
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-a' }, f.deps)).claimed, true,
    'a daily outreach and a once-ever research claim must not collide');
  const c = await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-b' }, f.deps);
  assert.equal(c.claimed, false, 'but the same window twice is one claim');
});

test('an unreadable window is refused rather than silently treated as "once"', async () => {
  const f = fakeDb({});
  const r = await reg.claimWork(CTX, { ...SUBJ, window: 'weekly', sessionId: 's-a' }, f.deps);
  assert.equal(r.claimed, false);
  assert.match(r.reason, /unreadable_window:weekly/);
});

// ═══ closed vocabularies and fail-closed ═══════════════════════════════════

test('subject types and purposes are CLOSED — a typo must not open a second namespace', async () => {
  // A misspelled subject_type would create a namespace in which nothing collides, which is the one
  // failure a duplicate-work guard cannot have.
  const f = fakeDb({});
  assert.match((await reg.claimWork(CTX, { ...SUBJ, subjectType: 'suppliers', sessionId: 's-a' }, f.deps)).reason, /unknown_subject_type/);
  assert.match((await reg.claimWork(CTX, { ...SUBJ, purpose: 'emailing', sessionId: 's-a' }, f.deps)).reason, /unknown_purpose/);
});

test('an unreadable claim state is NOT permission to act', async () => {
  const f = fakeDb({ failOn: /INSERT INTO office_work_claims/ });
  const r = await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps);
  assert.equal(r.claimed, false);
  assert.equal(r.reason, 'claim_state_unavailable');
});

test('an absent or unfrozen context is refused without throwing', async () => {
  const f = fakeDb({});
  assert.equal((await reg.claimWork({ companyId: 'abiozen' }, { ...SUBJ, sessionId: 's-a' }, f.deps)).reason, 'no_company_context');
  assert.equal((await reg.claimWork(null, { ...SUBJ, sessionId: 's-a' }, f.deps)).reason, 'no_company_context');
});

test('settling requires holding the claim, and done requires a finding', async () => {
  const f = fakeDb({});
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps);
  assert.match((await reg.settleWork(CTX, { ...SUBJ, sessionId: 's-a', state: 'done', finding: 'x' }, f.deps)).reason, /finding is required/);
  assert.equal((await reg.settleWork(CTX, { ...SUBJ, sessionId: 's-b', state: 'done', finding: 'I did it' }, f.deps)).reason, 'not_held_by_this_session');
});

test('renewing a lease you do not hold neither creates nor steals a claim', async () => {
  const f = fakeDb({});
  assert.equal((await reg.renewClaim(CTX, { ...SUBJ, sessionId: 's-b' }, f.deps)).renewed, false);
  assert.equal(Object.keys(f.C).length, 0, 'a heartbeat must never create a claim');
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps);
  assert.equal((await reg.renewClaim(CTX, { ...SUBJ, sessionId: 's-b' }, f.deps)).renewed, false, 'nor steal one');
  assert.equal((await reg.renewClaim(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps)).renewed, true);
});

// ═══ sessions and the founder's view ═══════════════════════════════════════

test('a session id belonging to ANOTHER company is refused, not repointed', async () => {
  const f = fakeDb({ sessions: { 's-x': { session_id: 's-x', company_id: 'someone-else', kind: 'worker' } } });
  const r = await reg.registerSession(CTX, { sessionId: 's-x', kind: 'worker' }, f.deps);
  assert.equal(r.registered, false);
  assert.equal(r.reason, 'session_id_belongs_to_another_company',
    'silently repointing a session at a different tenant is how one company\'s work is attributed to another');
});

test('an unknown session kind is rejected at the door', async () => {
  const f = fakeDb({});
  await assert.rejects(() => reg.registerSession(CTX, { sessionId: 's-a', kind: 'robot' }, f.deps), /kind must be one of/);
});

test('activeWork distinguishes live from stale sessions and held from unknown claims', async () => {
  const f = fakeDb({});
  await reg.registerSession(CTX, { sessionId: 's-a', kind: 'worker', label: 'imac' }, f.deps);
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, f.deps);
  const w = await reg.activeWork(CTX, {}, f.deps);
  assert.equal(w.live_sessions, 1);
  assert.equal(w.held, 1);
  assert.equal(w.unknown, 0);
  assert.equal(w.claims[0].lease_expired, false);
});

test('contextForSubject answers the three questions an agent needs before starting', async () => {
  const f = fakeDb({});
  await reg.claimWork(CTX, { ...SUBJ, purpose: 'research', sessionId: 's-a' }, f.deps);
  await reg.settleWork(CTX, { ...SUBJ, purpose: 'research', sessionId: 's-a', state: 'done', finding: 'qualified; LS buyer' }, f.deps);
  await reg.claimWork(CTX, { ...SUBJ, purpose: 'outreach', sessionId: 's-b' }, f.deps);

  const c = await reg.contextForSubject(CTX, { subjectType: SUBJ.subjectType, subjectId: SUBJ.subjectId }, f.deps);
  assert.equal(c.in_progress, true, 'something is being done to this subject right now');
  assert.deepEqual(c.already_done.map((x) => x.purpose), ['research']);
  assert.equal(c.needs_resolution.length, 0);
  assert.ok(c.already_done[0].finding.includes('qualified'), 'the finding is the shared context');
});

test('it is stoppable by name', () => {
  // K8: a stop naming a key no caller passes matches nothing, for ever, while looking like
  // protection. Coordinated work must be haltable.
  const known = require('../autonomy');
  assert.ok(known.knownScopeKeys('agent').includes('agent-registry'));
  assert.ok(known.knownScopeKeys('workflow').includes('work-coordination'));
});

test('it builds no task queue, no lease table and no second worker identity', () => {
  // worker/leases.js already owns those, and its header calls a second implementation "the
  // duplicate-governance mistake the owner's instruction forbids".
  // Asserted on DEFINITIONS and EXPORTS, not occurrences. The first version checked for the bare
  // string and failed on this module's own header, which NAMES leases.js's functions in order to
  // say it is not reimplementing them — a check measuring the appearance of a word rather than the
  // existence of a thing. Exactly the error corrected in check-autonomy-policy-pairing.js, made
  // again one file later.
  const src = require('fs').readFileSync(require('path').join(__dirname, 'agent-registry.js'), 'utf8');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');
  for (const fn of ['enqueueTask', 'claimTask', 'submitResult', 'heartbeat', 'reflectAbandonedLeases']) {
    assert.doesNotMatch(code, new RegExp(`function\\s+${fn}\\s*\\(`), `agent-registry must not define ${fn} — worker/leases.js owns it`);
    assert.ok(!Object.keys(reg).includes(fn), `agent-registry must not export ${fn}`);
  }
  for (const table of ['worker_leases', 'worker_tasks']) {
    assert.ok(!code.includes(table), `agent-registry must not own the ${table} table`);
  }
  assert.doesNotMatch(code, /require\(['"].*mailer/, 'the registry sends nothing');
});
