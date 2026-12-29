'use strict';
const test = require('node:test');
const assert = require('node:assert');
const K = require('./kyb-request-draft');

test('it asks for all four compliance fields', () => {
  const b = K.kybRequestBody({ moleculeName: 'Metformin HCl' });
  K.FIELDS.forEach(f => assert.ok(b.includes(f), `missing field: ${f}`));
});

test('it can never quote, price or commit', () => {
  for (const m of ['Metformin HCl', '', null, undefined, 'price list', '$5,000/kg GMP']) {
    const low = K.kybRequestBody({ moleculeName: m }).toLowerCase();
    for (const bad of K.FORBIDDEN) {
      // the molecule name is echoed, so only flag a forbidden term the TEMPLATE added
      if (m && String(m).toLowerCase().includes(bad)) continue;
      assert.ok(!low.includes(bad), `template leaked "${bad}" for molecule ${JSON.stringify(m)}`);
    }
  }
});

test('it states that nothing is confirmed and it is not an offer', () => {
  const b = K.kybRequestBody({ moleculeName: 'X' });
  assert.match(b, /Nothing is confirmed at this stage/);
  assert.match(b, /not an offer/);
});

test('it is deterministic — the same input gives a byte-identical body', () => {
  assert.equal(K.kybRequestBody({ moleculeName: 'Ibuprofen' }), K.kybRequestBody({ moleculeName: 'Ibuprofen' }));
});

test('a missing molecule name degrades instead of printing undefined', () => {
  for (const m of [undefined, null, '', '   ']) {
    const b = K.kybRequestBody({ moleculeName: m });
    assert.ok(!/undefined|null|\[object/.test(b), `leaked a placeholder for ${JSON.stringify(m)}`);
    assert.match(b, /^Thank you for your enquiry\./);
  }
});

test('the generator returns the shape the supervised route consumes', async () => {
  const out = await K.generateKybRequestDraft({ moleculeName: 'Metformin HCl' });
  assert.equal(out.intent, 'needs_kyb');
  assert.equal(typeof out.reply_body, 'string');
  assert.ok(out.reply_body.trim().length > 0, 'an empty body would spend the grant for nothing');
});

test('it makes no model call and loads nothing that could', () => {
  const src = require('node:fs').readFileSync(__dirname + '/kyb-request-draft.js', 'utf8')
    .split('\n').filter(l => !/^\s*(\*|\/\/|\/\*)/.test(l)).join('\n');
  for (const bad of ['meteredCall', 'callClaude', 'require(\'../llm', 'fetch(', 'findPricing', 'inquiry-agent']) {
    assert.ok(!src.includes(bad), `the template reaches ${bad} — it must not`);
  }
});
