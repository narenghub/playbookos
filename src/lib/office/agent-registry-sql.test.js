// ── THE GUARANTEE LIVES IN THE SQL, SO THE SQL IS WHAT RUNS HERE ─────────────
//
//   node --test src/lib/office/agent-registry-sql.test.js
//
// ── WHY THIS FILE EXISTS, WHICH IS THE INTERESTING PART ──────────────────────
//
// `agent-registry.test.js` drives the module against a hand-written fake database. It passes, and
// it proves the module's JavaScript control flow. Then I mutation-tested it, and FOUR OF SIX
// deliberate breaks went undetected:
//
//   • the takeover predicate deleted from the claim UPSERT   — duplicate work becomes possible
//   • the session-end sweep no longer matching held claims   — a crash silently frees its work
//   • resolveUnknown widened to accept a held claim          — one agent can steal another's
//   • renewClaim no longer requiring the holding session      — a heartbeat can steal a claim
//
// All four live inside SQL strings. The fake matched each statement by shape and then applied its
// OWN hand-written predicate, so changing the module's SQL did not change the fake's behaviour and
// the tests passed either way. That is this repository's signature failure — a check measuring
// something adjacent to the property — reached through the test harness rather than the code.
//
// So this file executes the module's ACTUAL statements. `node:sqlite` is built into Node 22 and
// supports the one construct the arbitration depends on:
// `INSERT … ON CONFLICT (…) DO UPDATE SET … WHERE … RETURNING`. A small, mechanical translator
// turns the Postgres text into SQLite, and the DDL comes from the module's own exported `DDL`, so
// a schema change flows through automatically.
//
// ── WHAT THIS STILL DOES NOT PROVE ──────────────────────────────────────────
//
// SQLite is not Postgres. This establishes that the PREDICATES arbitrate as intended; it does not
// establish Postgres-specific behaviour, real concurrency under MVCC, or that the production
// schema applied cleanly. A real database is still required for those, and the translator is a
// risk of its own — which is why two tests below verify the translator itself, and why the
// mutation table is the actual evidence that any of this measures anything.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const reg = require('./agent-registry');

const CTX = Object.freeze({ companyId: 'abiozen' });
const NOW = Date.parse('2026-12-09T20:00:00Z');

// ── the translator: small, mechanical, and itself tested below ───────────────
function pgToSqlite(sql) {
  return String(sql)
    // Numbered placeholders, NOT positional. renewClaim writes `SET expires_at = $6 … WHERE
    // company_id=$1`, so binding by textual order would bind the wrong values. SQLite's ?NNN
    // keeps the numbering.
    .replace(/\$(\d+)/g, '?$1')
    .replace(/::jsonb/g, '')
    .replace(/::text/g, '')
    // A DEFAULT expression must be parenthesised in SQLite — `DEFAULT datetime('now')` is a syntax
    // error while `DEFAULT (datetime('now'))` is not. Handled before the general case, or the
    // general case consumes it.
    .replace(/DEFAULT NOW\(\)/g, "DEFAULT (datetime('now'))")
    .replace(/NOW\(\)/g, "datetime('now')")
    .replace(/EXCLUDED\./g, 'excluded.')
    .replace(/\bTIMESTAMPTZ\b/g, 'TEXT')
    .replace(/\bJSONB\b/g, 'TEXT')
    .replace(/\bBIGSERIAL PRIMARY KEY\b/g, 'INTEGER PRIMARY KEY AUTOINCREMENT')
    .replace(/ REFERENCES companies\(id\)/g, '')
    .replace(/CREATE INDEX IF NOT EXISTS/g, 'CREATE INDEX IF NOT EXISTS');
}

function realDb() {
  const db = new DatabaseSync(':memory:');
  for (const stmt of reg.DDL) db.exec(pgToSqlite(stmt));
  // A company row is not needed: the FK is stripped, deliberately, because this file is about the
  // arbitration predicates and not about referential integrity.
  const query = async (sql, params = []) => {
    const s = pgToSqlite(sql);
    const st = db.prepare(s);
    // node:sqlite rejects undefined and objects; normalise to what a pg driver would send.
    const p = params.map((v) => (v === undefined ? null : (v instanceof Date ? v.toISOString() : v)));
    if (/^\s*(SELECT|INSERT|UPDATE|DELETE)/i.test(s) && /RETURNING|^\s*SELECT/i.test(s)) {
      return { rows: st.all(...p) };
    }
    st.run(...p);
    return { rows: [] };
  };
  return { db, deps: { query, now: () => NOW } };
}

const SUBJ = { subjectType: 'supplier', subjectId: 'sup-spectrum', purpose: 'outreach' };
const rowsOf = (db, sql) => db.prepare(sql).all();

// ── the translator, verified before anything relies on it ───────────────────

test('the translator preserves numbered parameters rather than reordering them', () => {
  const out = pgToSqlite('UPDATE t SET b = $6 WHERE a = $1 AND c = $7');
  assert.match(out, /SET b = \?6/);
  assert.match(out, /a = \?1/);
  assert.match(out, /c = \?7/);
});

test('the translator keeps the ON CONFLICT … WHERE … RETURNING construct intact', () => {
  const claim = reg.DDL.join('\n');
  assert.ok(claim.length > 0, 'the module must export its DDL or this file tests a schema of its own invention');
  const out = pgToSqlite('INSERT INTO x VALUES ($1) ON CONFLICT (a) DO UPDATE SET b = EXCLUDED.b WHERE x.state = $2 RETURNING a');
  assert.match(out, /ON CONFLICT \(a\) DO UPDATE SET b = excluded\.b WHERE x\.state = \?2 RETURNING a/);
});

test('the module DDL applies cleanly, so the schema under test is the real one', () => {
  const { db } = realDb();
  const tables = rowsOf(db, "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map((r) => r.name);
  for (const t of ['office_agent_sessions', 'office_work_claims', 'office_work_events']) {
    assert.ok(tables.includes(t), `${t} was not created from the module's own DDL`);
  }
});

// ── the four properties the fake could not see ───────────────────────────────

test('REAL SQL: two sessions race for one subject and exactly one wins', async () => {
  const { db, deps } = realDb();
  const a = await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-a' }, deps);
  const b = await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-b' }, deps);
  assert.equal(a.claimed, true, a.reason);
  assert.equal(b.claimed, false, 'the UPSERT predicate must refuse the second session');
  assert.equal(b.reason, 'held_by_another_session');
  assert.equal(rowsOf(db, 'SELECT * FROM office_work_claims').length, 1);
  assert.equal(rowsOf(db, 'SELECT session_id FROM office_work_claims')[0].session_id, 's-a');
});

test('REAL SQL: the same session re-claiming is idempotent', async () => {
  const { db, deps } = realDb();
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, deps)).claimed, true);
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, deps)).claimed, true);
  assert.equal(rowsOf(db, 'SELECT * FROM office_work_claims').length, 1);
});

test('REAL SQL: a released claim is takeable, a done one is not', async () => {
  const { deps } = realDb();
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, deps);
  await reg.settleWork(CTX, { ...SUBJ, sessionId: 's-a', state: 'released' }, deps);
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-b' }, deps)).claimed, true);

  await reg.settleWork(CTX, { ...SUBJ, sessionId: 's-b', state: 'done', finding: 'sent the RFQ' }, deps);
  const c = await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-c' }, deps);
  assert.equal(c.claimed, false);
  assert.equal(c.reason, 'already_done');
});

test('REAL SQL: ENDING A SESSION TURNS ITS HELD CLAIMS INTO unknown, and unknown is not takeable', async () => {
  const { db, deps } = realDb();
  await reg.registerSession(CTX, { sessionId: 's-a', kind: 'worker', label: 'imac' }, deps);
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, deps);
  await reg.claimWork(CTX, { ...SUBJ, purpose: 'research', sessionId: 's-a' }, deps);

  const e = await reg.endSession(CTX, { sessionId: 's-a', reason: 'process exited' }, deps);
  assert.equal(e.claimsMadeUnknown, 2, 'every held claim of a dead session must become unknown');
  assert.equal(rowsOf(db, "SELECT COUNT(*) n FROM office_work_claims WHERE state='unknown'")[0].n, 2);

  const b = await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-b' }, deps);
  assert.equal(b.reason, 'outcome_unknown_requires_resolution',
    'an expired or abandoned claim must not be handed to the next agent — the work may have happened');
});

test('REAL SQL: resolveUnknown CANNOT take a held claim', async () => {
  const { db, deps } = realDb();
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, deps);
  // `done` for the same reason as the in-memory twin: the property under test is that a HELD claim
  // is not unknown, and `released` on outreach is now refused earlier by the re-executability gate.
  const r = await reg.resolveUnknown(CTX, { ...SUBJ, resolvedBy: 'naren', finding: 'assuming this is fine', outcome: 'done' }, deps);
  assert.equal(r.resolved, false);
  assert.equal(r.reason, 'not_unknown');
  assert.equal(rowsOf(db, 'SELECT state FROM office_work_claims')[0].state, 'held',
    'the claim must be untouched — resolveUnknown is not a way to steal work in progress');
});

test('REAL SQL: resolveUnknown releases only from unknown, and then the subject is workable', async () => {
  const { deps } = realDb();
  await reg.registerSession(CTX, { sessionId: 's-a', kind: 'worker' }, deps);
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, deps);
  await reg.endSession(CTX, { sessionId: 's-a' }, deps);
  // Release-then-workable is a property of RE-EXECUTABLE work only. SUBJ is outreach, where a
  // second attempt could duplicate a letter a supplier already read, so the gate refuses it.
  // Research carries the same state transition without that risk.
  // Its OWN session: s-a was already ended above, so claiming on it and ending it again leaves the
  // claim held rather than unknown, and the test fails with not_unknown having proven nothing.
  const RESEARCH = { subjectType: 'supplier', subjectId: 'sup-spectrum', purpose: 'research' };
  await reg.registerSession(CTX, { sessionId: 's-r', kind: 'worker' }, deps);
  await reg.claimWork(CTX, { ...RESEARCH, sessionId: 's-r' }, deps);
  await reg.endSession(CTX, { sessionId: 's-r' }, deps);
  const r = await reg.resolveUnknown(CTX, { ...RESEARCH, resolvedBy: 'naren', finding: 'checked the sent folder; nothing went out', outcome: 'released', overrideReason: 'nothing written, safe to repeat' }, deps);
  assert.equal(r.resolved, true, r.reason);
  assert.equal((await reg.claimWork(CTX, { ...RESEARCH, sessionId: 's-b' }, deps)).claimed, true);
});

test('REAL SQL: a lease can be renewed ONLY by the session holding it', async () => {
  const { db, deps } = realDb();
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a', leaseMs: 60000 }, deps);
  const before = rowsOf(db, 'SELECT expires_at FROM office_work_claims')[0].expires_at;

  assert.equal((await reg.renewClaim(CTX, { ...SUBJ, sessionId: 's-b', leaseMs: 999000 }, deps)).renewed, false,
    'a heartbeat from another session must not extend, and must not steal, a claim');
  assert.equal(rowsOf(db, 'SELECT expires_at FROM office_work_claims')[0].expires_at, before);
  assert.equal(rowsOf(db, 'SELECT session_id FROM office_work_claims')[0].session_id, 's-a');

  assert.equal((await reg.renewClaim(CTX, { ...SUBJ, sessionId: 's-a', leaseMs: 999000 }, deps)).renewed, true);
  assert.notEqual(rowsOf(db, 'SELECT expires_at FROM office_work_claims')[0].expires_at, before);
});

test('REAL SQL: a heartbeat never CREATES a claim', async () => {
  const { db, deps } = realDb();
  assert.equal((await reg.renewClaim(CTX, { ...SUBJ, sessionId: 's-a' }, deps)).renewed, false);
  assert.equal(rowsOf(db, 'SELECT COUNT(*) n FROM office_work_claims')[0].n, 0);
});

test('REAL SQL: settling requires holding the claim', async () => {
  const { db, deps } = realDb();
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, deps);
  const r = await reg.settleWork(CTX, { ...SUBJ, sessionId: 's-b', state: 'done', finding: 'I will say I did it' }, deps);
  assert.equal(r.settled, false);
  assert.equal(r.reason, 'not_held_by_this_session');
  assert.equal(rowsOf(db, 'SELECT state FROM office_work_claims')[0].state, 'held');
});

test('REAL SQL: the window is part of the key, so "once" and "today" do not collide', async () => {
  const { db, deps } = realDb();
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, window: 'once', sessionId: 's-a' }, deps)).claimed, true);
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-a' }, deps)).claimed, true);
  assert.equal(rowsOf(db, 'SELECT COUNT(*) n FROM office_work_claims')[0].n, 2);
  assert.equal((await reg.claimWork(CTX, { ...SUBJ, window: 'day', sessionId: 's-b' }, deps)).claimed, false);
});

test('REAL SQL: a session id belonging to another company is refused, not repointed', async () => {
  const { db, deps } = realDb();
  await reg.registerSession(CTX, { sessionId: 's-shared', kind: 'worker' }, deps);
  const other = Object.freeze({ companyId: 'someone-else' });
  const r = await reg.registerSession(other, { sessionId: 's-shared', kind: 'worker' }, deps);
  assert.equal(r.registered, false);
  assert.equal(r.reason, 'session_id_belongs_to_another_company');
  assert.equal(rowsOf(db, 'SELECT company_id FROM office_agent_sessions')[0].company_id, 'abiozen');
});

test('REAL SQL: contextForSubject reads the history the claims left behind', async () => {
  const { deps } = realDb();
  await reg.claimWork(CTX, { ...SUBJ, purpose: 'research', sessionId: 's-a' }, deps);
  await reg.settleWork(CTX, { ...SUBJ, purpose: 'research', sessionId: 's-a', state: 'done', finding: 'qualified; LS buyer' }, deps);
  await reg.claimWork(CTX, { ...SUBJ, purpose: 'outreach', sessionId: 's-b' }, deps);

  const c = await reg.contextForSubject(CTX, { subjectType: SUBJ.subjectType, subjectId: SUBJ.subjectId }, deps);
  assert.equal(c.in_progress, true);
  assert.deepEqual(c.already_done.map((x) => x.purpose), ['research']);
  assert.ok(c.already_done[0].finding.includes('qualified'));
});

test('REAL SQL: activeWork separates live sessions from held and unknown claims', async () => {
  const { deps } = realDb();
  await reg.registerSession(CTX, { sessionId: 's-a', kind: 'worker', label: 'imac' }, deps);
  await reg.registerSession(CTX, { sessionId: 's-b', kind: 'claude_code', label: 'session' }, deps);
  await reg.claimWork(CTX, { ...SUBJ, sessionId: 's-a' }, deps);
  await reg.claimWork(CTX, { ...SUBJ, purpose: 'research', sessionId: 's-b' }, deps);
  await reg.endSession(CTX, { sessionId: 's-b' }, deps);

  const w = await reg.activeWork(CTX, {}, deps);
  assert.equal(w.sessions.length, 1, 'an ended session is not active work');
  assert.equal(w.held, 1);
  assert.equal(w.unknown, 1);
});
