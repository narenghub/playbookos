// PRODUCT → MAILBOX. Two legal entities, one engine, and the engine must tell them apart.
//   node --test src/lib/products/mailboxes.test.js
//
// Abiozen LLC (Abiozen Scientific) and Adifice Technologies (Linkabl.ai) share this
// codebase. Before the registry nothing stopped a Linkabl workflow sending as
// sales@abiozen.com. The founder's own mailbox, naren@abiozen.com, carries three
// separate properties that no address can imply on its own:
//
//   it IS a permitted Abiozen executive sender
//   it is NOT an ingestion source, for any product, including Abiozen
//   it may NEVER be a Linkabl sender
//
// Each is asserted here rather than described in a comment.

const { test } = require('node:test');
const assert = require('node:assert');

const MB = require('./mailboxes');

// ───────────────────────────────────────────────── the registered identities

test('Abiozen sends buyer correspondence as sales@abiozen.com', () => {
  const r = MB.senderAllowed({ product: 'abiozen', from: 'sales@abiozen.com' });
  assert.strictEqual(r.allowed, true);
  assert.strictEqual(r.role, 'buyer');
  assert.strictEqual(r.legalEntity, 'Abiozen LLC');
});

test('Abiozen sends executive correspondence as naren@abiozen.com', () => {
  const r = MB.senderAllowed({ product: 'abiozen', from: 'naren@abiozen.com' });
  assert.strictEqual(r.allowed, true);
  assert.strictEqual(r.role, 'executive');
});

test('Linkabl sends commercial correspondence as naren@adificetechnologies.com', () => {
  const r = MB.senderAllowed({ product: 'linkabl', from: 'naren@adificetechnologies.com' });
  assert.strictEqual(r.allowed, true);
  assert.strictEqual(r.role, 'commercial');
  assert.strictEqual(r.legalEntity, 'Adifice Technologies');
});

// ─────────────────────────────────────────────────────── wrong tenant/sender

test('Linkabl may NOT send as the Abiozen buyer address', () => {
  const r = MB.senderAllowed({ product: 'linkabl', from: 'sales@abiozen.com' });
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.reason, 'sender_belongs_to_another_product');
  // Name the owner: "not permitted" sends an operator hunting.
  assert.strictEqual(r.ownedBy, 'abiozen');
});

test("Linkabl may NEVER send as the founder's Abiozen mailbox", () => {
  const r = MB.senderAllowed({ product: 'linkabl', from: 'naren@abiozen.com' });
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.ownedBy, 'abiozen');
});

test('Abiozen may not sign for Adifice Technologies', () => {
  const r = MB.senderAllowed({ product: 'abiozen', from: 'naren@adificetechnologies.com' });
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.ownedBy, 'linkabl');
});

test('an address no product owns is refused, and said to be unregistered', () => {
  const r = MB.senderAllowed({ product: 'abiozen', from: 'someone@gmail.com' });
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.reason, 'sender_not_registered');
  assert.strictEqual(r.ownedBy, null);
});

// ──────────────────────────────────────────────────────────── fail-closed

test('an undeclared product is refused, not waved through', () => {
  assert.strictEqual(MB.senderAllowed({ from: 'sales@abiozen.com' }).allowed, false);
  assert.strictEqual(MB.senderAllowed({ product: null, from: 'sales@abiozen.com' }).reason,
    'no_product_declared');
});

test('an unknown product is refused and the permitted set is named', () => {
  const r = MB.senderAllowed({ product: 'estatenex', from: 'sales@abiozen.com' });
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.reason, 'unknown_product');
  assert.ok(r.permitted.includes('abiozen') && r.permitted.includes('linkabl'));
});

test('a missing or unparseable from is refused', () => {
  assert.strictEqual(MB.senderAllowed({ product: 'abiozen' }).reason, 'no_sender_address');
  assert.strictEqual(MB.senderAllowed({ product: 'abiozen', from: 'not-an-address' }).reason,
    'no_sender_address');
});

// ───────────────────────────────────── a display name cannot smuggle an address

test('a display-name wrapper is unwrapped, not string-matched', () => {
  const ok = MB.senderAllowed({ product: 'abiozen', from: '"Abiozen Sales" <sales@abiozen.com>' });
  assert.strictEqual(ok.allowed, true);
  assert.strictEqual(ok.address, 'sales@abiozen.com');
});

test('a permitted address in the DISPLAY NAME does not permit a different real address', () => {
  // The dangerous shape: the allowed address appears in the string, but the
  // envelope address is somewhere else entirely.
  const r = MB.senderAllowed({ product: 'abiozen', from: 'sales@abiozen.com <attacker@evil.test>' });
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.address, 'attacker@evil.test');
});

test('case and surrounding whitespace do not change the verdict', () => {
  const r = MB.senderAllowed({ product: 'abiozen', from: '  SALES@Abiozen.COM  ' });
  assert.strictEqual(r.allowed, true);
  assert.strictEqual(r.address, 'sales@abiozen.com');
});

test('a lookalike domain is not the domain', () => {
  const r = MB.senderAllowed({ product: 'abiozen', from: 'sales@abiozen.com.evil.test' });
  assert.strictEqual(r.allowed, false);
});

// ──────────────────────────────────────────────── the private inbox, three ways

test('the private inbox is a permitted SENDER', () => {
  assert.strictEqual(MB.senderAllowed({ product: 'abiozen', from: 'naren@abiozen.com' }).allowed, true);
});

test('and is NEVER an ingestion source — not even for its own product', () => {
  const r = MB.ingestionAllowed({ product: 'abiozen', mailbox: 'naren@abiozen.com' });
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.reason, 'private_inbox');
});

test('and is recognised as private however it is written', () => {
  assert.strictEqual(MB.isPrivateInbox('"Naren B" <NAREN@abiozen.com>'), true);
  assert.strictEqual(MB.isPrivateInbox('sales@abiozen.com'), false);
});

// ────────────────────────────────────────────────────────────── ingestion

test('Abiozen ingestion reads sales@abiozen.com', () => {
  assert.strictEqual(MB.ingestionAllowed({ product: 'abiozen', mailbox: 'sales@abiozen.com' }).allowed, true);
});

test('Linkabl has NO inbound mailbox, and an empty list refuses rather than permits', () => {
  const r = MB.ingestionAllowed({ product: 'linkabl', mailbox: 'naren@adificetechnologies.com' });
  assert.strictEqual(r.allowed, false);
  // The failure mode this guards: an empty allowlist read as "no restriction".
  assert.strictEqual(r.reason, 'no_inbound_mailbox_provisioned');
});

test('a product may not ingest another product\'s mailbox', () => {
  const r = MB.ingestionAllowed({ product: 'linkabl', mailbox: 'sales@abiozen.com' });
  assert.strictEqual(r.allowed, false);
});

test('ingestion fails closed on an undeclared or unknown product', () => {
  assert.strictEqual(MB.ingestionAllowed({ mailbox: 'sales@abiozen.com' }).reason, 'no_product_declared');
  assert.strictEqual(MB.ingestionAllowed({ product: 'nope', mailbox: 'sales@abiozen.com' }).reason,
    'unknown_product');
});

// ───────────────────────────────────────────────────────────── the registry

test('senderFor resolves a role to one address, and is honest about misses', () => {
  assert.strictEqual(MB.senderFor('abiozen', 'buyer'), 'sales@abiozen.com');
  assert.strictEqual(MB.senderFor('linkabl', 'commercial'), 'naren@adificetechnologies.com');
  assert.strictEqual(MB.senderFor('linkabl', 'buyer'), null);
  assert.strictEqual(MB.senderFor('nope', 'buyer'), null);
});

test('no address is claimed by two products', () => {
  const seen = new Map();
  for (const [product, cfg] of Object.entries(MB.REGISTRY)) {
    for (const addr of Object.values(cfg.senders)) {
      assert.ok(!seen.has(addr), `${addr} is claimed by ${seen.get(addr)} and ${product}`);
      seen.set(addr, product);
    }
  }
});

test('the registry cannot be widened at runtime', () => {
  // Asserting `throws` would be asserting the wrong property: Object.freeze only
  // throws in strict mode, and in sloppy mode the write is silently ignored. The
  // property that matters is that the write DOES NOT TAKE EFFECT either way.
  try { MB.REGISTRY.linkabl.senders.buyer = 'sales@abiozen.com'; } catch (_) { /* strict mode */ }
  assert.strictEqual(MB.REGISTRY.linkabl.senders.buyer, undefined, 'the write took effect');
  assert.strictEqual(MB.senderAllowed({ product: 'linkabl', from: 'sales@abiozen.com' }).allowed, false);
  assert.ok(Object.isFrozen(MB.REGISTRY.linkabl.senders), 'nested senders must be frozen, not just the top level');
});

// ──────────────────────────── the domain rule, and the live path it protects

test('a colleague on the product\'s own domain is permitted, and reported as a domain match', () => {
  // THE LIVE PATH THIS PROTECTS: the supplier-RFQ signatory comes from whoever
  // holds procurement_director in Team Management (procurement-agent getSignatory),
  // so it is dynamic staff data this registry cannot enumerate. Refusing an
  // unlisted colleague would stop legitimate RFQs the moment somebody changed
  // that role — a regression dressed as a safety control.
  const r = MB.senderAllowed({ product: 'abiozen', from: 'Vinitha <vinitha@abiozen.com>' });
  assert.strictEqual(r.allowed, true);
  assert.strictEqual(r.match, 'domain');
  assert.strictEqual(r.role, null);
});

test('a named role address is reported as a ROLE match, distinguishable from any colleague', () => {
  const r = MB.senderAllowed({ product: 'abiozen', from: 'palash@abiozen.com' });
  assert.strictEqual(r.match, 'role');
  assert.strictEqual(r.role, 'procurement');
});

test('the domain rule does NOT cross the entity boundary', () => {
  // The whole point. A colleague address is fine; another entity's domain is not,
  // whoever is on it.
  const r = MB.senderAllowed({ product: 'abiozen', from: 'someone@adificetechnologies.com' });
  assert.strictEqual(r.allowed, false);
  assert.strictEqual(r.ownedBy, 'linkabl');

  const r2 = MB.senderAllowed({ product: 'linkabl', from: 'someone@abiozen.com' });
  assert.strictEqual(r2.allowed, false);
  assert.strictEqual(r2.ownedBy, 'abiozen');
});

test('a subdomain is not the domain', () => {
  assert.strictEqual(
    MB.senderAllowed({ product: 'abiozen', from: 'x@mail.abiozen.com' }).allowed, false);
  assert.strictEqual(
    MB.senderAllowed({ product: 'abiozen', from: 'x@abiozen.com.evil.test' }).allowed, false);
});

test('productForDomain maps a domain to its legal entity', () => {
  assert.strictEqual(MB.productForDomain('abiozen.com'), 'abiozen');
  assert.strictEqual(MB.productForDomain('ADIFICETECHNOLOGIES.COM'), 'linkabl');
  assert.strictEqual(MB.productForDomain('gmail.com'), null);
});

test('the two real entrypoint from-lines both resolve', () => {
  // inquiry-agent SALES_FROM and the shape procurement-agent builds.
  const buyer = MB.senderAllowed({ product: 'abiozen', from: 'Abiozen Sales <sales@abiozen.com>' });
  assert.strictEqual(buyer.allowed, true);
  assert.strictEqual(buyer.role, 'buyer');

  const rfq = MB.senderAllowed({ product: 'abiozen', from: 'Palash Das <palash@abiozen.com>' });
  assert.strictEqual(rfq.allowed, true);
  assert.strictEqual(rfq.role, 'procurement');
});
