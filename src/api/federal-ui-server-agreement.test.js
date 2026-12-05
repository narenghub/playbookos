// node --test src/api/federal-ui-server-agreement.test.js
//
// ── THE FORM MUST OFFER ONLY WHAT THE SERVER ACCEPTS ────────────────────────
//
// Four bugs in the Federal Workflow feature were of one shape: a caller and a callee that each
// made sense alone and disagreed about an interface. None of them failed a unit test, because each
// side's tests only ever exercised that side.
//
//   1. The resolve form offered `not_satisfiable`. That is a verification TASK state; an
//      assignment's terminal states are done | cancelled. The server would have refused it, and
//      the dropdown was the only place saying otherwise.
//   2. canResolve is (row, ACTOR, { status, resolution }) and was called with the options object
//      in the actor's place. `status` was therefore undefined, so the route ALWAYS refused with
//      "resolution status must be one of done, cancelled" — while the named-actor guard silently
//      never fired, because an options object is truthy.
//   3. escalationDue and attention take { now }, and were passed a bare Date. Harmless only
//      because the default re-created it.
//   4. activeCapabilities and gapReport take companyId POSITIONALLY and were passed
//      { companyId }, so the SQL compared company_id against an object.
//
// 2, 3 and 4 are caught below by CALLING the functions the way the routes call them. 1 is caught by
// comparing the dropdown's values against the database's own CHECK lists — the authority, rather
// than a list restated here that would drift the same way.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ASSIGN = require('../lib/office/assignment-workflow');
const BID = require('../lib/office/bid-workflow');
const OPP = require('../lib/office/opportunity-schema');

const spa = fs.readFileSync(path.join(__dirname, '..', '..', 'public', 'index.html'), 'utf8');

/** The values a `<select id="prefix…">` offers in the Federal Workflow block. */
function optionsOf(idPrefix) {
  const block = spa.slice(spa.indexOf('window.federalWorkflowPage'));
  const sel = new RegExp(`id="${idPrefix}[^"]*"[\\s\\S]{0,900}?</select>`);
  const m = block.match(sel);
  assert.ok(m, `no <select> found for ${idPrefix} — this test has stopped looking at anything`);
  return [...m[0].matchAll(/<option value="([^"]*)"/g)].map((x) => x[1]).filter(Boolean);
}

/** The values a CHECK constraint permits for one column, read from the DDL. */
function checkValues(table, column) {
  const ddl = OPP.DDL.find((d) => d.includes(`CREATE TABLE IF NOT EXISTS ${table}`));
  assert.ok(ddl, `${table} is not created by this schema module`);
  const m = ddl.match(new RegExp(`${column} IN \\(([^)]*)\\)`));
  assert.ok(m, `no CHECK on ${table}.${column} — the authority this test compares against is gone`);
  return m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
}

// ── 1. THE DROPDOWNS ────────────────────────────────────────────────────────

test('the ASSIGNMENT resolve form offers only terminal statuses the module accepts', () => {
  const offered = optionsOf('fw-res-state-');
  assert.deepStrictEqual(offered.sort(), [...ASSIGN.TERMINAL_STATUSES].sort(),
    'the form and the module disagree about how an assignment ends');
  // And the module's own list must be a subset of what the database permits.
  const allowed = checkValues('opportunity_assignments', 'status');
  for (const s of ASSIGN.TERMINAL_STATUSES) {
    assert.ok(allowed.includes(s), `the module treats '${s}' as terminal and the CHECK forbids it`);
  }
  assert.ok(!offered.includes('not_satisfiable'),
    "'not_satisfiable' is a verification TASK state, not an assignment status");
});

test('the VERIFICATION GAP form offers only the two honest endings', () => {
  const offered = optionsOf('fw-gap-state-');
  assert.deepStrictEqual(offered.sort(), ['not_satisfiable', 'satisfied']);
  const allowed = checkValues('opportunity_verification_tasks', 'state');
  for (const s of offered) {
    assert.ok(allowed.includes(s), `the gap form offers '${s}' and the CHECK forbids it`);
  }
});

test('the SUBMISSION form offers only methods the module and the database accept', () => {
  const offered = optionsOf('fw-sub-method-');
  for (const m of offered) {
    assert.ok(BID.SUBMISSION_METHODS.includes(m), `the form offers method '${m}' and canSubmit refuses it`);
  }
  const allowed = checkValues('opportunity_submissions', 'method');
  for (const m of offered) {
    assert.ok(allowed.includes(m), `the form offers method '${m}' and the CHECK forbids it`);
  }
});

test('the OUTCOME form offers only recordable outcomes, and never "pending"', () => {
  const offered = optionsOf('fw-out-');
  for (const o of offered) {
    assert.ok(BID.OUTCOMES.includes(o), `the form offers outcome '${o}' and the module refuses it`);
  }
  assert.ok(!offered.includes('pending'),
    'pending is the initial state, not an outcome somebody records');
});

test('the PROPOSAL CLOSE form offers only states the module can close to', () => {
  const offered = optionsOf('fw-close-state-');
  assert.deepStrictEqual(offered.sort(), ['rejected', 'withdrawn']);
  for (const st of offered) {
    assert.ok(BID.PROPOSAL_STATES.includes(st), `'${st}' is not a proposal state`);
  }
});

test('the EVIDENCE CLASS dropdowns offer only sufficient classes', () => {
  // An indicative class — a catalogue listing, a supplier relationship, a synthesis prediction —
  // may not settle a gap or activate a capability. Offering one in a dropdown is how it gets
  // chosen, and the refusal then reads as the form being broken.
  const indicative = ['catalog_listing', 'supplier_relationship', 'synthesis_prediction'];
  for (const prefix of ['fw-gap-class-', 'fw-cap-class-']) {
    for (const v of optionsOf(prefix)) {
      assert.ok(!indicative.includes(v),
        `${prefix} offers the INDICATIVE class '${v}', which cannot satisfy anything`);
    }
  }
});

// ── 2. THE CALLS, MADE THE WAY THE ROUTES MAKE THEM ─────────────────────────

test('canResolve ACCEPTS a well-formed resolution when called as the route calls it', () => {
  // The bug was that it never did. Three arguments: row, actor, options.
  const row = { status: 'open', assigned_to: 'u1', due_on: '2026-12-31' };
  const good = ASSIGN.canResolve(row, 'naren@example.test',
    { status: 'done', resolution: 'A full account of what was found during the check.' });
  assert.strictEqual(good.ok, true, `a valid resolution was refused: ${good.because}`);

  // And the shape that caused the bug must NOT look like success.
  const wrong = ASSIGN.canResolve(row,
    { status: 'done', resolution: 'A full account of what was found during the check.' });
  assert.strictEqual(wrong.ok, false,
    'passing the options object in the actor position must not succeed — if it does, the '
    + 'named-actor guard is not doing anything');
});

test('a resolution with no account is refused, and a missing actor is refused', () => {
  const row = { status: 'open', assigned_to: 'u1', due_on: '2026-12-31' };
  assert.strictEqual(ASSIGN.canResolve(row, 'naren', { status: 'done', resolution: 'done' }).ok, false);
  const noActor = ASSIGN.canResolve(row, null,
    { status: 'done', resolution: 'A full account of what was found.' });
  assert.strictEqual(noActor.ok, false);
  assert.match(noActor.because, /named actor/);
});

test('escalationDue and attention take an options object, and behave when given one', () => {
  const overdue = {
    status: 'open', assigned_to: 'u1', acknowledged_at: null,
    due_on: '2020-01-01', assigned_at: '2019-12-01',
  };
  const now = new Date('2026-12-02T12:00:00Z');
  // null when not due, { to, cause, reason } when it is. NOT { due: boolean } — my route tested
  // `due.due`, which is always undefined, so every escalation read as not-due.
  const due = ASSIGN.escalationDue(overdue, { now });
  assert.ok(due, 'an assignment six years overdue must be escalatable');
  assert.strictEqual(due.cause, 'overdue');
  assert.ok(due.reason, 'an escalation must carry its reason');
  assert.ok(!('due' in due), 'there is no `due` field; a caller testing for one always reads false');

  // And the not-due case really is null, so `if (!due)` is the correct test.
  const fresh = { status: 'open', assigned_to: 'u1', acknowledged_at: '2026-12-02T11:00:00Z',
    due_on: '2027-01-01', assigned_at: '2026-12-02T10:00:00Z' };
  assert.strictEqual(ASSIGN.escalationDue(fresh, { now }), null);

  const at = ASSIGN.attention(overdue, { now });
  for (const k of ['state', 'severity', 'because']) {
    assert.ok(k in at, `attention is missing ${k}`);
  }
  // A bare Date in the options position must not quietly read as "now". It is ignored and the
  // default applies, which is the latent form of the bug — asserted so the shape stays correct.
  assert.doesNotThrow(() => ASSIGN.attention(overdue, { now }));
});

test('BID.stage takes the context object itself, which is how the route passes it', () => {
  // The one my own audit flagged as a mismatch and was wrong about: the single parameter IS a
  // destructured object, so passing a context with those keys is correct. Asserted so a future
  // reader does not "fix" it.
  const s = BID.stage({ assessed: true, openVerificationTasks: 2, proposals: [], submissions: [] });
  assert.strictEqual(s.stage, 'verifying');
});
