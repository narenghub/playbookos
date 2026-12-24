'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { storefrontSsl } = require('./db-tls');

// The whole point: the DEFAULT must verify. `rejectUnauthorized: false` was the default for both
// storefront readers, which made an encrypted channel an unauthenticated one.

test('verifies by default, with nothing configured', () => {
  const s = storefrontSsl({}, () => {});
  assert.equal(s.rejectUnauthorized, true,
    'the default must verify the certificate — an unverified default is how this shipped');
  assert.ok(!('ca' in s), 'no CA was configured, so none should be claimed');
});

test('verifies against a configured CA', () => {
  const s = storefrontSsl({ ABIOZEN_DB_CA_CERT: '-----BEGIN CERTIFICATE-----\nxx\n' }, () => {});
  assert.equal(s.rejectUnauthorized, true);
  assert.match(s.ca, /BEGIN CERTIFICATE/);
});

test('a blank CA is not a CA, and still verifies', () => {
  for (const v of ['', '   ']) {
    const s = storefrontSsl({ ABIOZEN_DB_CA_CERT: v }, () => {});
    assert.equal(s.rejectUnauthorized, true, `CA ${JSON.stringify(v)} must not disable verification`);
    assert.ok(!('ca' in s), 'an empty string must not be passed to pg as a CA');
  }
});

test('the insecure escape hatch requires the exact value, and warns', () => {
  let warned = 0;
  const s = storefrontSsl({ ABIOZEN_DB_TLS_INSECURE: '1' }, () => { warned += 1; });
  assert.equal(s.rejectUnauthorized, false);
  assert.equal(warned, 1, 'an unauthenticated channel must never be silent');
});

test('near-miss values do NOT disable verification', () => {
  // A truthy-looking value must not be enough. This is the difference between an escape hatch and
  // an accident.
  for (const v of ['true', 'yes', 'TRUE', '0', 'insecure', ' 1']) {
    const s = storefrontSsl({ ABIOZEN_DB_TLS_INSECURE: v }, () => {});
    assert.equal(s.rejectUnauthorized, true,
      `ABIOZEN_DB_TLS_INSECURE=${JSON.stringify(v)} must not turn verification off`);
  }
});

test('a configured CA wins over the insecure flag', () => {
  const s = storefrontSsl(
    { ABIOZEN_DB_CA_CERT: '-----BEGIN CERTIFICATE-----\nxx\n', ABIOZEN_DB_TLS_INSECURE: '1' },
    () => {});
  assert.equal(s.rejectUnauthorized, true, 'having a CA means there is no reason not to verify');
});

test('both storefront readers take their TLS from this helper, not an inline literal', () => {
  const fs = require('fs');
  for (const p of ['src/lib/algolia-sync.js', 'src/lib/agents/seo-agent.js']) {
    const src = fs.readFileSync(p, 'utf8');
    assert.ok(/storefrontSsl\(\)/.test(src), `${p} must call storefrontSsl()`);
    assert.ok(!/ssl:\s*\{\s*rejectUnauthorized:\s*false\s*\}/.test(src),
      `${p} still has an inline rejectUnauthorized:false — the helper is pointless if a literal `
      + 'sits beside it');
  }
});
