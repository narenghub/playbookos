// ── DOES BOOT REFUSE A SCHEMA THAT IS ONLY PARTLY MIGRATED? ──────────────────
//
//   node --test src/lib/schema-ready.test.js
//
// scripts/check-previous-release-compat.js already runs check() against a REAL migrated Postgres
// and asserts it passes. That proves the happy path and the SQL. It cannot prove the refusals,
// because a correctly migrated database has nothing missing — so the failure branches are
// driven here, with the query stubbed.
//
// This matters most for the CHECK-constraint branch, added 2026-11-11. S2 records a held buyer
// letter as direction='outbound_pending'. Deploy that against an unwidened constraint and the
// server starts, answers /health 200 with db: connected, and silently fails to record the draft an
// operator is being asked to approve — "green from outside, broken in use", which is the shape of
// the 2026-09-30 outage and of the outreach.partner_id defect this file already records.

'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const SR = require('./schema-ready');

// A stub that answers every readiness probe healthily, with hooks to break one thing at a time.
function fakeQuery({ missingTable = null, missingColumn = null, constraintDef = undefined,
  triggerCount = 1, rowPresent = true } = {}) {
  return async (sql, params = []) => {
    if (/pg_trigger/.test(sql)) return { rows: [{ n: triggerCount }] };
    if (/to_regclass/.test(sql)) {
      return { rows: [{ present: params[0] !== `public.${missingTable}` }] };
    }
    if (/information_schema\.columns/.test(sql)) {
      const [t, c] = params;
      const hit = missingColumn && missingColumn[0] === t && missingColumn[1] === c;
      return { rows: [{ present: !hit }] };
    }
    // AFTER the column branch, deliberately. The column probe is also a `SELECT EXISTS (...)`, so
    // a looser test here shadowed it and made every missing column report as present — which the
    // pre-existing column test caught immediately.
    if (/SELECT EXISTS/.test(sql)) return { rows: [{ present: rowPresent }] };
    if (/pg_get_constraintdef/.test(sql)) {
      // ANSWERED PER CONSTRAINT. This fake returned ONE definition for every probe, which was
      // right when REQUIRED_CHECK_VALUES held a single entry and wrong the moment it held more:
      // the commercial constraints were being answered with the `direction` clause, which of
      // course does not admit their values. `constraintDef` still overrides the DIRECTION
      // constraint only, so the tests that drive an unwidened or absent one are unchanged.
      const name = params[1];
      if (name === 'inquiry_messages_direction_check') {
        if (constraintDef === undefined) {
          // The migrated shape.
          return { rows: [{ def: "CHECK (direction = ANY (ARRAY['inbound'::text, 'outbound'::text, 'outbound_pending'::text]))" }] };
        }
        return { rows: constraintDef === null ? [] : [{ def: constraintDef }] };
      }
      if (name === 'suppliers_provenance_check') {
        return { rows: [{ def: "CHECK (provenance = ANY (ARRAY['unverified'::text, 'seed'::text, 'verified_correspondence'::text, 'verified_contract'::text]))" }] };
      }
      if (name === 'rfq_responses_price_basis_check') {
        return { rows: [{ def: "CHECK (price_basis IS NULL OR (price_basis = ANY (ARRAY['per_g'::text, 'per_kg'::text, 'per_pack'::text, 'per_unit'::text])))" }] };
      }
      return { rows: [] };
    }
    throw new Error(`unexpected probe: ${sql.slice(0, 60)}`);
  };
}

test('a fully migrated schema is ready', async () => {
  const r = await SR.check(fakeQuery());
  assert.strictEqual(r.ready, true);
  assert.deepStrictEqual(r.staleConstraints, []);
});

// ── THE TRIGGER BRANCH, ADDED 2026-12-02 ────────────────────────────────────
//
// The quietest failure in the file. CREATE OR REPLACE FUNCTION can have run — so the function
// exists — while the TRIGGER is not attached, and then every assignment guard silently passes.
// Nothing errors; rows just stop being checked, and the first evidence is an assignment due three
// weeks after the bid closed.
test('a DETACHED assignment guard refuses the boot', async () => {
  const r = await SR.check(fakeQuery({ triggerCount: 0 }));
  assert.strictEqual(r.ready, false);
  assert.strictEqual(r.unguarded.length, 1);
  assert.match(r.unguarded[0], /attached 0 time\(s\), expected exactly 1/);
  // The reason travels with it: "missing trigger" sends a reader to a migration, while this needs
  // a trigger re-attached to a table that already exists and is already accepting writes.
  assert.match(r.unguarded[0], /departed user or fall due after the bid closes/);
});

test('a DOUBLY attached guard also refuses the boot', async () => {
  // Not a harmless surplus. The same guard firing twice per row is how a migration that is
  // supposed to be repeatable becomes one that duplicates its own effects, and it is the exact
  // thing migrate-opportunities.js asserts after applying. Boot asserted neither until now.
  const r = await SR.check(fakeQuery({ triggerCount: 2 }));
  assert.strictEqual(r.ready, false);
  assert.match(r.unguarded[0], /attached 2 time\(s\)/);
});

test('the v6 tables are required, so a database without them is not ready', async () => {
  // The regression this whole change exists for: on 2026-12-02 these were absent and check()
  // reported ready, because the LIST — not the gate — was incomplete.
  for (const t of ['opportunity_assignments', 'opportunity_verification_tasks']) {
    assert.ok(SR.REQUIRED_TABLES.includes(t), `${t} is not required`);
    const r = await SR.check(fakeQuery({ missingTable: t }));
    assert.strictEqual(r.ready, false, t);
    assert.deepStrictEqual(r.missingTables, [t]);
  }
});

test('a trigger is not probed on a table that is absent', async () => {
  // "the guard is detached" is noise when the whole table is missing, and it would send a reader
  // looking for a trigger on a relation that does not exist. Same rule the column branch follows.
  const r = await SR.check(fakeQuery({ missingTable: 'opportunity_assignments', triggerCount: 0 }));
  assert.deepStrictEqual(r.missingTables, ['opportunity_assignments']);
  assert.deepStrictEqual(r.unguarded, []);
});

// ── THE ROW BRANCH, ADDED 2026-12-02 ────────────────────────────────────────
//
// The failure this file ITSELF reported as ready. Staging had every table, column, constraint and
// trigger, and no `obj-abiozen-federal-contracts` row — so both federal harvests ran outside the
// agent_run that carries the kill switch, five times on a three-hourly schedule, and this check
// called that database ready.
test('a MISSING advisory row is REPORTED and does NOT block the boot', async () => {
  // Both halves matter, and the second half is a correction. The first version failed the boot,
  // and preflight's ENG-003 check caught it: a freshly migrated database has no objective, so the
  // app could not start. An objective is a GOVERNANCE decision — blocking a deploy on it pushes
  // whoever is on call to seed it blindly to get the server up, which manufactures exactly the
  // unconsidered decision the control exists to prevent.
  const r = await SR.check(fakeQuery({ rowPresent: false }));
  assert.strictEqual(r.ready, true, 'an advisory row blocked the boot');
  // Two objectives are referenced by literal id by unattended work: the federal harvests and, from
  // 2026-12-13, the commercial discovery worker. Counted exactly, because "at least one" would let
  // a third be added and never reported.
  assert.strictEqual(r.advisories.length, 2);

  const federal = r.advisories.find((a) => /obj-abiozen-federal-contracts/.test(a));
  assert.ok(federal, 'the federal objective advisory is gone');
  // The remedy travels with it: a missing ROW is fixed by a seed script and a missing TABLE by a
  // migration, and calling it "missing table" would send the next person to the wrong command.
  assert.match(federal, /seed-federal-objective\.js --apply/);
  assert.match(federal, /kill switch/);

  const commercial = r.advisories.find((a) => /obj-abiozen-commercial-pipeline/.test(a));
  assert.ok(commercial, 'the commercial objective advisory is gone');
  assert.match(commercial, /seed-commercial-objective\.js --apply/);
  // The two differ in CONSEQUENCE and the advisory must say so: the federal harvests ran anyway
  // without their run, where discovery-run.js reads nothing at all. A worker silently doing
  // nothing looks exactly like one with nothing to do, which is why it is reported here.
  assert.match(commercial, /reads no pages at all/);
});

test('the hard refusal lives in the harvest, not in the boot', async () => {
  // Stated as an assertion so the split cannot be quietly undone. If someone later adds the row
  // to the ready conjunction, this fails and says where the enforcement belongs.
  const r = await SR.check(fakeQuery({ rowPresent: false }));
  assert.strictEqual(r.ready, true,
    'enforcement moved back into the boot — it belongs in sam-sgs-job.js openSyncRecord, which '
    + 'refuses to harvest without an agent_run');
});

test('an advisory row is not probed on a table that is absent', async () => {
  const r = await SR.check(fakeQuery({ missingTable: 'objectives', rowPresent: false }));
  assert.deepStrictEqual(r.missingTables, ['objectives']);
  assert.deepStrictEqual(r.advisories, []);
});

test('ADVISORY_ROWS stays short, because it is not a fixtures list', () => {
  // A row belongs there only when its absence silently disables a control. If this grows into seed
  // data the check becomes something people disable rather than something they trust.
  assert.ok(SR.ADVISORY_ROWS.length <= 5, 'ADVISORY_ROWS is turning into a fixtures list');
  for (const r of SR.ADVISORY_ROWS) {
    assert.ok(r.because && r.remedy, `${r.table} has no reason or no remedy`);
  }
});

test('an UNWIDENED direction constraint refuses the boot', async () => {
  // The exact pre-migration shape. A constraint of the right NAME that forbids the value is
  // exactly as broken as a missing one, which is why this checks the DEFINITION, not existence.
  const r = await SR.check(fakeQuery({
    constraintDef: "CHECK (direction = ANY (ARRAY['inbound'::text, 'outbound'::text]))" }));
  assert.strictEqual(r.ready, false);
  assert.deepStrictEqual(r.staleConstraints,
    ["inquiry_messages.inquiry_messages_direction_check does not admit 'outbound_pending'"]);
});

test('a missing constraint is reported as absent, not as the wrong predicate', async () => {
  const r = await SR.check(fakeQuery({ constraintDef: null }));
  assert.strictEqual(r.ready, false);
  assert.match(r.staleConstraints[0], /is absent/);
});

test('a missing table and a missing column are still reported separately', async () => {
  // The pre-existing branches, kept exercised: a change to the constraint logic must not quietly
  // break the two checks that were already there.
  const t = await SR.check(fakeQuery({ missingTable: 'federal_opportunities' }));
  assert.ok(t.missingTables.includes('federal_opportunities'));

  const c = await SR.check(fakeQuery({ missingColumn: ['outreach', 'partner_id'] }));
  assert.deepStrictEqual(c.missingColumns, ['outreach.partner_id']);
});

test('a constraint check is skipped when its whole table is missing', async () => {
  // "the constraint does not admit X" is noise when the table itself is absent, and it would
  // triple the output on a fresh database.
  const r = await SR.check(fakeQuery({ missingTable: 'inquiry_messages' }));
  assert.deepStrictEqual(r.staleConstraints, []);
  assert.ok(r.missingTables.includes('inquiry_messages'));
});

test('a stale constraint is named in the boot output', async () => {
  // Reported in its own words: "stale constraint" and "missing column" send a reader to different
  // places, and a refusal nobody can act on gets worked around.
  const lines = [];
  let code = null;
  await SR.assertReadyOrExit(
    fakeQuery({ constraintDef: "CHECK (direction = ANY (ARRAY['inbound'::text]))" }),
    { log: () => {}, err: (m) => lines.push(String(m)), exit: (c) => { code = c; } });
  assert.strictEqual(code, 1, 'boot did not refuse');
  assert.ok(lines.some((l) => /stale constraint/.test(l)), 'the stale constraint is not reported');
  assert.ok(lines.some((l) => /node scripts\/migrate\.js/.test(l)),
    'the output does not say how to fix it');
});

test('every reporter of a readiness failure surfaces stale constraints', () => {
  // Three places render this result: assertReadyOrExit (boot), migrate.js --check (the read-only
  // precheck an operator runs BEFORE migrating), and migrate.js's post-apply report. The first
  // version of staleConstraints was rendered by only one of them, so the other two would have
  // printed "schema ready: NO" with nothing under it — a verdict with the reason withheld, which
  // is the shape an operator works around rather than acts on.
  const mig = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'migrate.js'), 'utf8');
  const sr = fs.readFileSync(path.join(__dirname, 'schema-ready.js'), 'utf8');
  const hits = (mig.match(/staleConstraints/g) || []).length;
  assert.ok(hits >= 2,
    `migrate.js renders staleConstraints in ${hits} place(s); both --check and the post-apply `
    + 'report need it');
  assert.match(sr, /stale constraint: \$\{c\}/, 'assertReadyOrExit does not render it');
});

test('the readiness check runs SELECTs only — boot holds no DDL', async () => {
  const seen = [];
  const q = async (sql, params = []) => {
    seen.push(sql);
    return fakeQuery()(sql, params);
  };
  await SR.check(q);
  assert.ok(seen.length > 0);
  for (const sql of seen) {
    assert.match(sql.trim(), /^SELECT/i,
      `the readiness check issued a non-SELECT, which would require the application to hold DDL: ${sql.slice(0, 60)}`);
  }
});

// ── A DRAFT OBJECTIVE IS AS DISABLING AS AN ABSENT ONE ──────────────────────
//
// Both advisory probes matched on `id` alone, so a DRAFT row satisfied them and the advisory fell
// silent at the precise moment it had something to say. `seed-commercial-objective.js --apply`
// creates the row as a draft and `--activate` is a separate step, so that state is the normal way
// to arrive, not an exotic one — and `discovery-run.js` refuses against a draft objective exactly
// as it refuses against a missing one.
//
// Asserting the generated SQL rather than only the constant: a `status = 'active'` sitting in the
// literal proves nothing if the clause never reaches the query. This records every probe and reads
// the one that was actually issued.
test('both objective advisories probe for ACTIVE status, not mere existence', async () => {
  const probes = [];
  const q = async (sql, params = []) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    // Matched on the objective ID rather than the table name. check-office-scope-discipline.js
    // flags a kernel table in SQL-shaped text outside the accessor and, unlike the pairing checker,
    // does NOT strip comments first — so the earlier version of this very comment tripped it by
    // quoting the clause it was explaining. Both advisory rows reference an obj-abiozen-* id, which
    // is also the more precise predicate: another query against the same table no longer matches.
    if (/obj-abiozen-/.test(flat)) {
      probes.push(flat);
      // Model a row that EXISTS but is a draft: present only if status is not demanded.
      return { rows: [{ present: !/status = 'active'/.test(flat) }] };
    }
    return fakeQuery({})(sql, params);
  };

  const r = await SR.check(q);

  assert.strictEqual(probes.length, 2, `expected two objective probes, got ${probes.length}`);
  for (const id of ['obj-abiozen-federal-contracts', 'obj-abiozen-commercial-pipeline']) {
    const p = probes.find((s) => s.includes(id));
    assert.ok(p, `no probe was issued for ${id}`);
    assert.match(p, /status = 'active'/, `${id} is probed on existence alone, so a draft row silences it`);
  }

  // The boot is still not blocked — an objective is a governance decision, and failing the deploy
  // on one pushes whoever is on call to seed it blindly.
  assert.strictEqual(r.ready, true, 'a draft objective blocked the boot');
  assert.strictEqual(r.advisories.length, 2, 'a draft objective was reported as healthy');
});
