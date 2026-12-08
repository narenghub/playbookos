'use strict';
// ── ESTATENEX DATA IS REACHED ONLY THROUGH ESTATENEX CODE ─────────────────────
//
// Founder Directive 001 §6 asks for access isolation. The tables carry no product column because
// they ARE the product: every one is prefixed estatenex_, and the only route that may read them is
// the EstateNex router, mounted behind the product boundary and its own grant check. So the
// isolation property is "no other file names an estatenex_ table". A shared route that joined one
// would expose EstateNex data to anybody the shared route admits, and nothing else would notice.
//
// A sweep rather than a list, for the reason pg-harness-discipline.test.js gives: the next file that
// breaks this is one nobody has a list of.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');
const ALLOWED = [
  /^src\/lib\/estatenex\//,
  /^src\/api\/estatenex\.routes\.js$/,
  /^scripts\/[a-z-]*estatenex[a-z-]*\.js$/,
  /^public\/estatenex\.js$/,
  /^docs\/estatenex\//,
];
const SKIP_DIRS = new Set(['node_modules', '.git', 'evidence', 'fixtures', 'test-fixtures', 'data']);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|html|sql)$/.test(e.name)) out.push(p);
  }
  return out;
}

// The real table and view names, from the schema itself — so a table added later is swept automatically,
// and the ROLE name estatenex_team (which legitimately appears in the nav and the roles) is not a match.
const { CREATED_TABLES } = require('./schema');
const ACQ_TABLES = [...require('./acquisition-schema').CREATED_TABLES, ...require('./pilot-schema').CREATED_TABLES, ...require('./readiness-schema').CREATED_TABLES];
const NAMES = [...CREATED_TABLES, ...ACQ_TABLES, 'estatenex_property_current_facts', 'estatenex_ownership_conflicts', 'estatenex_comp_reviews_current']
  .sort((a, b) => b.length - a.length);
const TABLE_REF = new RegExp(`\\b(${NAMES.join('|')})\\b`);

function offenders(files) {
  return files.filter(({ rel, src }) => !ALLOWED.some((re) => re.test(rel)) && TABLE_REF.test(src)).map((f) => f.rel);
}

test('no file outside EstateNex names an estatenex_ table', () => {
  const files = walk(ROOT).map((p) => ({ rel: path.relative(ROOT, p).split(path.sep).join('/'), src: fs.readFileSync(p, 'utf8') }));
  assert.ok(files.length > 100, 'the sweep found too few files to mean anything');
  assert.deepEqual(offenders(files), []);
});

test('negative control: the sweep catches a shared route joining an EstateNex table', () => {
  const planted = [{ rel: 'src/api/routes.js', src: "await query('SELECT * FROM estatenex_properties')" },
    { rel: 'src/api/estatenex.routes.js', src: "await query('SELECT * FROM estatenex_properties')" }];
  assert.deepEqual(offenders(planted), ['src/api/routes.js']);
});

test('the schema and the plan agree on deal stages and strategies', () => {
  const schema = require('./schema');
  const plan = require('./plan');
  assert.deepEqual(schema.DEAL_STAGES, [...plan.LIFECYCLE.map((s) => s.key), ...plan.TERMINAL]);
  assert.deepEqual(schema.APPROVAL_GATED_STAGES, plan.LIFECYCLE.filter((s) => s.approval).map((s) => s.key));
  assert.deepEqual(schema.STRATEGIES, plan.STRATEGIES.map((s) => s.key));
});

test('every created table is prefixed estatenex_, and rollback names exactly those tables', () => {
  const schema = require('./schema');
  for (const m of [schema, require('./acquisition-schema'), require('./pilot-schema'), require('./readiness-schema')]) {
    for (const t of m.CREATED_TABLES) assert.match(t, /^estatenex_[a-z_]+$/);
    assert.deepEqual([...m.ROLLBACK_ORDER].sort(), [...m.CREATED_TABLES].sort());
  }
});

test('Illinois seeds keep outreach, assignment, purchase and bidding disabled', () => {
  const { IL_GATES } = require('./schema');
  const st = Object.fromEntries(IL_GATES.map(([a, s]) => [a, s]));
  for (const a of ['seller_outreach', 'assignment', 'purchase_contract', 'auction_bid']) assert.equal(st[a], 'disabled', a);
});

test('no seeded source is enabled, and the robots-disallowed DuPage source is manual only', () => {
  const { SOURCE_REGISTRY_SEED: SOURCES } = require('./schema');
  assert.ok(SOURCES.every((s) => !s.collection_enabled));
  assert.equal(SOURCES.find((s) => s.key === 'il_dupage_sheriff_sales').access_status, 'manual_only');
});

test('the migration chain applies the EstateNex schema', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/lib/migrate-all.js'), 'utf8');
  assert.match(src, /applyVersioned\(q, require\('\.\/estatenex\/schema'\)\)/);
});

test('the lifecycle graph: closed and archived are final, every active stage can exit, exceptions only go backward', () => {
  const { DEAL_TRANSITIONS, ACTIVE_STAGES, TERMINAL_STAGES } = require('./schema');
  const from = (st) => DEAL_TRANSITIONS.filter(([f]) => f === st);
  assert.deepEqual(from('archived'), []);
  assert.deepEqual(from('closed').map(([, t]) => t), ['archived']);
  for (const a of ACTIVE_STAGES) {
    const exits = from(a).map(([, t]) => t);
    for (const t of TERMINAL_STAGES) assert.ok(exits.includes(t), `${a} cannot reach ${t}`);
  }
  for (const [f, t, k] of DEAL_TRANSITIONS.filter(([, , k]) => k === 'exception')) {
    if (f === 'postponed') { assert.ok(ACTIVE_STAGES.includes(t), `postponed resumes only into an active stage, not ${t}`); continue; }
    if (TERMINAL_STAGES.includes(f)) { assert.equal(t, 'ownership_research'); continue; }
    assert.ok(ACTIVE_STAGES.indexOf(t) < ACTIVE_STAGES.indexOf(f), `${f}→${t} is a forward ${k}`);
  }
  const normal = DEAL_TRANSITIONS.filter(([, , k]) => k === 'normal');
  assert.equal(normal.length, ACTIVE_STAGES.length, 'one forward step per lifecycle stage');
  assert.equal(ACTIVE_STAGES.length, 16, 'Directive 004 §10: sixteen stages before Closed');
});
