'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const REG = require('./company-registry');

// A fake `query` that records what it was asked and answers from a tiny fixture table. The point of
// testing against this rather than a database is that every assertion below is about the SQL this
// function is willing to emit, and emitting an UPDATE is the failure that matters.
function fakeQuery(rowsById = {}) {
  const calls = [];
  const query = async (sql, params) => {
    calls.push({ sql, params });
    if (/^\s*INSERT INTO companies/i.test(sql)) {
      const id = params[0];
      if (rowsById[id]) return { rows: [] }; // ON CONFLICT DO NOTHING
      const row = { id, slug: params[1], display_name: params[2], is_synthetic: false, status: 'active' };
      rowsById[id] = row;
      return { rows: [row] };
    }
    if (/^\s*SELECT .* FROM companies WHERE id/i.test(sql)) {
      const row = rowsById[params[0]];
      return { rows: row ? [row] : [] };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  };
  return { query, calls };
}

// ── THE GAP THIS MODULE EXISTS FOR ─────────────────────────────────────────

test('a real company can be created, which no route could do before', async () => {
  const { query } = fakeQuery();
  const out = await REG.createRealCompany(
    { slug: 'estatenex', displayName: 'EstateNex', actor: 'naren@abiozen.com' }, { query });
  assert.equal(out.created, true);
  assert.equal(out.id, 'co-estatenex');
  assert.equal(out.slug, 'estatenex');
  assert.equal(out.display_name, 'EstateNex');
  assert.equal(out.is_synthetic, false);
});

// ── THE TWO STRUCTURAL GUARANTEES, ASSERTED AGAINST THE SQL ITSELF ─────────

test('it emits no UPDATE, so it cannot reach a row it did not create', async () => {
  const rows = {};
  const first = fakeQuery(rows);
  await REG.createRealCompany({ slug: 'acme-labs' }, { query: first.query });
  const second = fakeQuery(rows); // same table, company now exists
  await REG.createRealCompany({ slug: 'acme-labs', displayName: 'RENAMED' }, { query: second.query });

  const all = [...first.calls, ...second.calls].map((c) => c.sql).join('\n');
  assert.ok(!/UPDATE/i.test(all), 'no UPDATE may ever be emitted');
  assert.ok(!/DO UPDATE/i.test(all), 'ON CONFLICT DO UPDATE would reach the existing row');
  assert.ok(!/DELETE/i.test(all));
});

test('a second call reports created:false and does NOT apply the new display_name', async () => {
  const rows = {};
  const { query } = fakeQuery(rows);
  await REG.createRealCompany({ slug: 'acme-labs', displayName: 'Acme Labs' }, { query });
  const again = await REG.createRealCompany(
    { slug: 'acme-labs', displayName: 'Something Else' }, { query });
  assert.equal(again.created, false);
  assert.equal(again.display_name, 'Acme Labs', 'the existing name survives — this is not an edit route');
});

test('it refuses to return an existing SYNTHETIC company as a real tenant', async () => {
  // The mirror of createSyntheticCompany refusing to return a real company. Handing a fixture back
  // from createRealCompany points live commercial work at a test tenant.
  const rows = {
    'co-pilot-tenant': {
      id: 'co-pilot-tenant', slug: 'pilot-tenant', display_name: 'fixture',
      is_synthetic: true, status: 'active',
    },
  };
  const { query } = fakeQuery(rows);
  await assert.rejects(
    () => REG.createRealCompany({ slug: 'pilot-tenant' }, { query }),
    /already exists and IS synthetic/);
});

// ── THE PREFIX GUARD, INVERTED ─────────────────────────────────────────────

test('a synthetic- slug is refused, so this route cannot mint a fixture', async () => {
  const { query, calls } = fakeQuery();
  await assert.rejects(
    () => REG.createRealCompany({ slug: 'synthetic-acceptance' }, { query }),
    /must not start with "synthetic-"/);
  assert.equal(calls.length, 0, 'refused before any SQL is emitted');
});

test('the refusal names the route that does create fixtures', async () => {
  const { query } = fakeQuery();
  await assert.rejects(
    () => REG.createRealCompany({ slug: 'synthetic-x' }, { query }),
    /office\/worker\/synthetic-company/);
});

// ── INPUT VALIDATION ───────────────────────────────────────────────────────

test('slug format is enforced', async () => {
  const { query } = fakeQuery();
  for (const bad of ['', '  ', 'A', 'x', 'has space', 'under_score', 'dots.here', 'a'.repeat(61)]) {
    await assert.rejects(() => REG.createRealCompany({ slug: bad }, { query }),
      (e) => /needs a slug|lowercase letters/.test(e.message),
      `"${bad}" must be refused`);
  }
});

test('a slug is normalised before use, not rejected for case or padding', async () => {
  const { query } = fakeQuery();
  const out = await REG.createRealCompany({ slug: '  EstateNex  ' }, { query });
  assert.equal(out.slug, 'estatenex');
  assert.equal(out.id, 'co-estatenex');
});

test('reserved slugs are refused', async () => {
  const { query } = fakeQuery();
  for (const r of ['abiozen', 'system', 'admin', 'null']) {
    await assert.rejects(() => REG.createRealCompany({ slug: r }, { query }), /is reserved/);
  }
  // and the control: a normal slug is not caught by the reserved check
  assert.ok(await REG.createRealCompany({ slug: 'estatenex' }, { query }));
});

test('display_name falls back to the slug and is length-capped', async () => {
  const { query } = fakeQuery();
  const out = await REG.createRealCompany({ slug: 'no-name-given' }, { query });
  assert.equal(out.display_name, 'no-name-given');
  await assert.rejects(
    () => REG.createRealCompany({ slug: 'long-name', displayName: 'x'.repeat(201) }, { query }),
    /at most 200 characters/);
});

test('is_synthetic is written explicitly as false in the INSERT, not left to the default', async () => {
  const { query, calls } = fakeQuery();
  await REG.createRealCompany({ slug: 'estatenex' }, { query });
  const insert = calls.find((c) => /INSERT INTO companies/i.test(c.sql));
  assert.ok(/is_synthetic/.test(insert.sql), 'the column must be named');
  assert.ok(/false/.test(insert.sql), 'and its value stated');
});
