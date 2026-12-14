'use strict';

// importFirst20 selects its committed dataset by name. These run it against a recording fake query
// and scope, so they prove which rows it would write without a database.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

// assertContext is the kernel's own guard; a frozen context of the shape beginObjectiveRun returns.
const ctx = Object.freeze({ companyId: 'co-test', objectiveId: 'ob-test', runId: 'run-test' });

function harness() {
  const writes = [];
  const query = async (sql, params) => {
    writes.push({ table: (sql.match(/INSERT INTO (\w+)/) || [])[1], params });
    return { rows: [{ inserted: true }] };
  };
  const scope = { claimProspect: async () => ({ claimed: true }) };
  return { writes, query, scope };
}

function load() {
  // Stub the context guard to accept this frozen test context; everything else is real.
  const ctxPath = require.resolve('../office/context');
  require.cache[ctxPath] = { id: ctxPath, filename: ctxPath, loaded: true,
    exports: { assertContext: (c) => { if (!c || !c.companyId) throw new Error('no context'); } } };
  delete require.cache[require.resolve('./first20-import')];
  return require('./first20-import');
}

test('the default dataset is the original metabolomics list, unchanged', async () => {
  const I = load();
  const h = harness();
  const counts = await I.importFirst20({ ctx, query: h.query, scope: h.scope });
  assert.strictEqual(counts.dataset, 'metabolomics');
  const drafts = h.writes.filter((w) => w.table === 'research_outreach');
  assert.strictEqual(drafts.length, require('./first20-dataset').ORGS.filter((o) => o.draft).length);
  assert.ok(drafts.every((d) => d.params[4] === 'first20-v2'));
  assert.strictEqual(counts.sent, 0);
});

test('dataset medchem imports the medicinal-chemistry drafts and only the sendable ones', async () => {
  const I = load();
  const h = harness();
  const counts = await I.importFirst20({ ctx, query: h.query, scope: h.scope, dataset: 'medchem' });
  const D = require('./first20-medchem-dataset');
  const drafts = h.writes.filter((w) => w.table === 'research_outreach');
  assert.strictEqual(counts.dataset, 'medchem');
  assert.strictEqual(drafts.length, D.sendable().length);
  assert.ok(drafts.every((d) => d.params[4] === 'first20-medchem-v1'));
  const heldAddresses = D.heldOrgs().flatMap((o) => o.pendingDraft ? [o.pendingDraft.to] : []).filter(Boolean);
  for (const d of drafts) {
    assert.ok(!heldAddresses.some((a) => d.params[3].includes(a)), 'a held draft was imported');
  }
  assert.strictEqual(counts.sent, 0, 'the import has no transport');
});

test('the two datasets never collide on a draft id', async () => {
  const I = load();
  const a = harness(); const b = harness();
  await I.importFirst20({ ctx, query: a.query, scope: a.scope });
  await I.importFirst20({ ctx, query: b.query, scope: b.scope, dataset: 'medchem' });
  const ids = (h) => h.writes.filter((w) => w.table === 'research_outreach').map((w) => w.params[0]);
  const overlap = ids(a).filter((x) => ids(b).includes(x));
  assert.deepStrictEqual(overlap, []);
});

test('an unknown dataset is refused before anything is written', async () => {
  const I = load();
  const h = harness();
  await assert.rejects(() => I.importFirst20({ ctx, query: h.query, scope: h.scope, dataset: 'everyone' }), /unknown_dataset/);
  assert.strictEqual(h.writes.length, 0);
  assert.deepStrictEqual([...I.DATASET_NAMES].sort(), ['medchem', 'metabolomics']);
  void crypto;
});
