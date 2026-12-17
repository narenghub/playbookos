// ── ONE EMAIL MUST NOT BECOME TWO ───────────────────────────────────────────
//
//   node --test src/lib/office/agent-registry-reattempt.test.js
//
// Owner directive 2026-12-09 §1: "Reuse the pure re-executability mechanism within the existing
// agent registry." §3 and §6: "Retries must not create duplicate emails or external transactions.
// An ambiguous provider response requires reconciliation rather than automatic retransmission."
//
// The registry already refused to let an unknown claim resolve without a named human and a
// finding. What it could not do was tell `research` from `outreach`: `resolveUnknown` accepted
// `outcome: 'released'` — "it did not happen, and may be redone" — for any purpose, so a claim
// whose outcome nobody knew could be handed back to the next shift. For work that transmits, that
// is the duplicate the directive forbids.
//
// The property worth testing is therefore not "the function returns the right enum". It is:
//
//   a non-re-executable purpose cannot be released, and the refusal happens BEFORE the UPDATE
//
// The second half is why the fake below fails the test if any SQL is issued on a refused path. A
// refusal that still ran its UPDATE would be a refusal in the return value only.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');

const R = require('./agent-registry');

const CTX = Object.freeze({ companyId: 'co-1' });

// Records every statement. A refused path must leave this empty — that is the assertion that
// distinguishes "refused" from "returned a refusal after doing it anyway".
function spyDb({ rows = [{ state: 'released' }] } = {}) {
  const sql = [];
  return {
    sql,
    deps: { query: async (text, params) => { sql.push({ text: String(text).replace(/\s+/g, ' ').trim(), params }); return { rows }; } },
  };
}

// ── THE DECLARATION ─────────────────────────────────────────────────────────

test('everything that transmits is NOT re-executable', () => {
  for (const p of ['outreach', 'follow_up', 'rfq', 'quotation', 'enrich']) {
    assert.equal(R.isReexecutable(p), false, `${p} must not be re-executable — it transmits or writes a record somebody treats as new`);
  }
});

test('reading and assessing ARE re-executable', () => {
  for (const p of ['research', 'sourcing', 'classification', 'status_update']) {
    assert.equal(R.isReexecutable(p), true, `${p} run twice is the same work`);
  }
});

test('every purpose in the allowlist has an explicit declaration', () => {
  // A purpose added to PURPOSES without a line in REEXECUTABLE defaults to false, which is the
  // safe direction — but silently, and the next person would not know it had been decided. This
  // fails when the two lists drift so the decision is made rather than inherited.
  const undeclared = R.PURPOSES.filter((p) => !Object.prototype.hasOwnProperty.call(R.REEXECUTABLE, p));
  assert.deepEqual(undeclared, [],
    `these purposes have no re-executability declaration: ${undeclared.join(', ')}. Default is false, `
    + 'but it should be a decision somebody wrote down.');
});

test('an unlisted purpose is not re-executable, and says it knows nothing', () => {
  assert.equal(R.isReexecutable('something_new'), false);
  const e = R.reattemptEligibility('something_new', { overrideReason: 'x'.repeat(20) });
  assert.equal(e.eligible, false);
  assert.equal(e.code, 'unknown_purpose');
});

// ── THE PURE FUNCTION ───────────────────────────────────────────────────────

test('a non-re-executable purpose refuses even with a long override reason', () => {
  const e = R.reattemptEligibility('outreach', { overrideReason: 'provider returned a 500 and the ledger shows nothing' });
  assert.equal(e.eligible, false);
  assert.equal(e.code, 'not_reexecutable');
  assert.match(e.detail, /duplicate an effect that may already have happened/);
  assert.match(e.detail, /human act/);
});

test('a re-executable purpose still needs a recorded reason', () => {
  assert.equal(R.reattemptEligibility('research').code, 'override_reason_required');
  assert.equal(R.reattemptEligibility('research', { overrideReason: '' }).code, 'override_reason_required');
  assert.equal(R.reattemptEligibility('research', { overrideReason: 'too short' }).code, 'override_reason_required');
  assert.equal(R.reattemptEligibility('research', { overrideReason: '          ' }).code, 'override_reason_required',
    'whitespace is not an account of anything');
  assert.equal(R.reattemptEligibility('research', { overrideReason: 'checked the run ledger, no rows' }).eligible, true);
});

// ── THE GATE, WHERE IT ACTUALLY MATTERS ─────────────────────────────────────

test('releasing an unknown OUTREACH claim is refused before any SQL runs', async () => {
  const { sql, deps } = spyDb();
  const r = await R.resolveUnknown(CTX, {
    subjectType: 'prospect', subjectId: 'p1', purpose: 'outreach',
    resolvedBy: 'naren@abiozen.com',
    finding: 'the provider returned nothing readable and the ledger has no row',
    outcome: 'released',
    overrideReason: 'want to try sending again',
  }, deps);

  assert.equal(r.resolved, false);
  assert.equal(r.reason, 'not_reexecutable');
  assert.deepEqual(sql, [],
    'a refused release must not reach the database: an UPDATE that ran anyway would make this a '
    + 'refusal in the return value only');
});

test('settling the same unknown claim as DONE is always available and needs no override', async () => {
  const { sql, deps } = spyDb({ rows: [{ state: 'done' }] });
  const r = await R.resolveUnknown(CTX, {
    subjectType: 'prospect', subjectId: 'p1', purpose: 'outreach',
    resolvedBy: 'naren@abiozen.com',
    finding: 'checked the outbound ledger: the message was accepted by the provider',
    outcome: 'done',
  }, deps);
  assert.equal(r.resolved, true);
  assert.ok(sql.length >= 1, 'done must reach the database — this is the path that closes the claim');
  // The point: accepting that it DID happen is how an unknown outreach claim is closed. Nobody
  // repeats anything, and no override is needed, because nothing is being authorised to run twice.
});

test('releasing an unknown RESEARCH claim works with a reason, and is refused without one', async () => {
  const withReason = spyDb();
  const ok = await R.resolveUnknown(CTX, {
    subjectType: 'prospect', subjectId: 'p2', purpose: 'research',
    resolvedBy: 'naren@abiozen.com',
    finding: 'the shift died mid-run and nothing was written',
    outcome: 'released',
    overrideReason: 'no rows written, safe to research again',
  }, withReason.deps);
  assert.equal(ok.resolved, true);
  assert.ok(withReason.sql.length >= 1);

  const without = spyDb();
  const no = await R.resolveUnknown(CTX, {
    subjectType: 'prospect', subjectId: 'p2', purpose: 'research',
    resolvedBy: 'naren@abiozen.com',
    finding: 'the shift died mid-run and nothing was written',
    outcome: 'released',
  }, without.deps);
  assert.equal(no.resolved, false);
  assert.equal(no.reason, 'override_reason_required');
  assert.deepEqual(without.sql, [], 'no reason means no SQL');
});

test('the existing guards still run first, and still reach no database', async () => {
  for (const [args, reason] of [
    [{ resolvedBy: null, finding: 'x'.repeat(20), outcome: 'done' }, 'no_resolver'],
    [{ resolvedBy: 'n', finding: 'short', outcome: 'done' }, null],
    [{ resolvedBy: 'n', finding: 'x'.repeat(20), outcome: 'invented' }, null],
  ]) {
    const { sql, deps } = spyDb();
    const r = await R.resolveUnknown(CTX, {
      subjectType: 'prospect', subjectId: 'p3', purpose: 'research', ...args,
    }, deps);
    assert.equal(r.resolved, false);
    if (reason) assert.equal(r.reason, reason);
    assert.deepEqual(sql, [], `${JSON.stringify(args)} reached the database`);
  }
});

// ── THE SPY MUST BE ABLE TO SEE A CALL ──────────────────────────────────────
//
// Six assertions above are `deepEqual(sql, [])`. They pass trivially if the fake is never wired in.
test('the spy observes SQL on the path that is meant to reach the database', async () => {
  const { sql, deps } = spyDb({ rows: [{ state: 'done' }] });
  await R.resolveUnknown(CTX, {
    subjectType: 'prospect', subjectId: 'p9', purpose: 'research',
    resolvedBy: 'naren@abiozen.com', finding: 'x'.repeat(20), outcome: 'done',
  }, deps);
  assert.ok(sql.length >= 1, 'the spy records nothing at all — every empty-SQL assertion above is vacuous');
  assert.match(sql[0].text, /UPDATE office_work_claims/);
});
