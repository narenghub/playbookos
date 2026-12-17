// node --test src/lib/office/opportunity-audit-allowlist.test.js
//
// ── THE ALLOWLIST, THE CONSTRAINT, AND THE CALL SITES MUST AGREE ─────────────
//
// `AUDIT_ACTIONS` is a closed enumeration and `opportunity_audit_events_action` is a CHECK built
// from it. The comment above the list says it outright: "add it to AUDIT_ACTIONS and the CHECK
// constraint together". Nothing made that true.
//
// Three ways they can drift, and all three are silent until a write fails in production:
//
//   1. A ROUTE records an action nobody added to the list. opportunity-audit.js returns
//      { ok: false } for it, and every caller in this codebase logs that and carries on — by
//      design, because an audit failure must never fail the operation it describes. So the
//      operation succeeds, the audit row is missing, and the only trace is a server log line.
//      This is how a feature ships with no audit trail and looks finished.
//
//   2. A new action reaches the list and the CHECK, but only in CREATE TABLE. CREATE TABLE IF NOT
//      EXISTS is a no-op on an existing database, so a fresh deployment accepts the action and
//      every migrated one rejects it. v6 added an idempotent ALTER for exactly this.
//
//   3. The list grows and the CHECK is rebuilt from a stale copy.
//
// These tests close all three by comparing the three sources against each other rather than each
// against an expectation written here.
'use strict';

const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const SCHEMA = require('./opportunity-audit-schema');
const AUDIT = require('./opportunity-audit');

const API_DIR = path.join(__dirname, '..', '..', 'api');

test('the module and the schema expose the SAME allowlist', () => {
  // Two modules export AUDIT_ACTIONS. If they ever diverge, the validator and the constraint are
  // enforcing different rules and the one that matters is whichever ran last.
  assert.deepStrictEqual(AUDIT.AUDIT_ACTIONS, SCHEMA.AUDIT_ACTIONS);
});

test('EVERY allowlisted action appears in the CREATE TABLE check', () => {
  const create = SCHEMA.DDL.find((d) => d.includes('CREATE TABLE IF NOT EXISTS opportunity_audit_events'));
  assert.ok(create, 'the audit table CREATE statement is missing');
  for (const a of SCHEMA.AUDIT_ACTIONS) {
    assert.ok(create.includes(`'${a}'`), `'${a}' is allowlisted but absent from the CREATE TABLE check`);
  }
});

test('EVERY allowlisted action appears in the idempotent ALTER check', () => {
  // Without this statement, a database that already has the table keeps the old constraint and
  // refuses every new action — a fresh deploy and a migrated one would behave differently.
  const alter = SCHEMA.DDL.find((d) => d.includes('ADD CONSTRAINT opportunity_audit_events_action'));
  assert.ok(alter, 'the audit CHECK is never re-declared, so an existing database keeps the old one');
  for (const a of SCHEMA.AUDIT_ACTIONS) {
    assert.ok(alter.includes(`'${a}'`), `'${a}' is allowlisted but absent from the ALTER check`);
  }
  const dropFirst = SCHEMA.DDL.findIndex((d) => d.includes('DROP CONSTRAINT IF EXISTS opportunity_audit_events_action'));
  const addAt = SCHEMA.DDL.findIndex((d) => d.includes('ADD CONSTRAINT opportunity_audit_events_action'));
  assert.ok(dropFirst >= 0 && dropFirst < addAt,
    'the old constraint must be dropped before the new one is added, or the ADD fails on a '
    + 'name that already exists');
});

test('EVERY action recorded by an API route is allowlisted', () => {
  // The structural half. A route recording an unlisted action fails its audit write silently,
  // because every caller logs the failure and continues — so nothing but this test would notice.
  const files = fs.readdirSync(API_DIR).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'));
  const offences = [];
  let found = 0;
  for (const f of files) {
    // Comments are stripped FIRST. Without this, the scan matched
    // `// Body: { action: 'approve'|'reject' }` in routes.js — prose about a request body, not an
    // audit call — and a structural check that cries wolf is a structural check somebody deletes.
    const src = fs.readFileSync(path.join(API_DIR, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    // Only the audit call's own shape: `action: '...'` inside an object passed to audit(). Matching
    // every string in the file would catch unrelated literals and make the test noisy enough to
    // be disabled, which is how a structural check dies.
    for (const m of src.matchAll(/\baction:\s*'([a-z][a-z0-9_.]*)'/g)) {
      found += 1;
      if (!SCHEMA.AUDIT_ACTIONS.includes(m[1])) offences.push(`${f}: '${m[1]}'`);
    }
  }
  assert.ok(found > 0, 'no audit actions were found in the API layer — this test has stopped looking '
    + 'at anything, which is worse than failing');
  assert.deepStrictEqual(offences, [],
    `these actions are recorded by a route but are not allowlisted, so their audit writes fail `
    + `silently:\n  ${offences.join('\n  ')}`);
});

test('an unlisted action is rejected by the validator rather than written', async () => {
  // The behavioural half, at the boundary. It returns a refusal; it does not throw, and it does
  // not insert.
  let inserted = 0;
  const q = async () => { inserted += 1; return { rows: [] }; };
  const r = await AUDIT.record(q, {
    companyId: 'co-x', action: 'definitely.not.allowlisted', actor: 'test',
  });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /unknown audit action/);
  assert.strictEqual(inserted, 0, 'a rejected action must not reach the database');
});

test('action names follow the noun.verb convention the list established', () => {
  // Not cosmetic. "confirmed" written three different ways cannot be counted, and a report
  // filtering on a prefix silently omits whichever spelling it did not expect.
  for (const a of SCHEMA.AUDIT_ACTIONS) {
    assert.match(a, /^[a-z]+\.[a-z_]+$/, `'${a}' does not read as noun.verb`);
  }
});
