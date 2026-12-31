'use strict';
//
// PRODUCT → MAILBOX. Which sender identity each product may speak as, and which
// mailbox its inbound ingestion may read.
//
// WHY THIS EXISTS. The send boundary already decides capability, workflow,
// agent, company, recipient and payload digest — see email-gate.js. It decides
// nothing about the FROM address. So nothing in the system stopped a Linkabl
// workflow sending as sales@abiozen.com, or an Abiozen agent speaking for
// Adifice Technologies. Two legal entities share one engine and the engine
// could not tell them apart.
//
// THE PRIVATE INBOX. naren@abiozen.com is the founder's own mailbox. It is a
// permitted SENDER for Abiozen executive correspondence and it is NOT an
// ingestion source: no agent reads it, no triage pulls from it, and no Linkabl
// path may send as it. Those are three separate properties and each is checked
// below rather than asserted in a comment, because "scoped to executive
// visibility" is not a thing code can infer from an address.
//
// Pure. No database, no network, no provider.
//
const LEGAL_ENTITY = Object.freeze({
  abiozen: 'Abiozen LLC',
  linkabl: 'Adifice Technologies',
});

// Addresses are stored lowercase; every lookup normalises first.
const REGISTRY = Object.freeze({
  abiozen: Object.freeze({
    legalEntity: 'Abiozen LLC',
    platform: 'Abiozen Scientific',
    // THE HARD BOUNDARY IS THE DOMAIN, because the domain is the legal entity.
    //
    // The role addresses below are the KNOWN identities. They are not the whole
    // set, and enforcing only them would break a live path: the supplier-RFQ
    // signatory is resolved from whoever holds procurement_director in Team
    // Management (procurement-agent.js getSignatory), so it is dynamic staff
    // data this registry cannot enumerate. Refusing an unlisted colleague would
    // stop legitimate RFQs the moment somebody changed that role.
    //
    // So: an address on the product's own domain is PERMITTED and reported as a
    // domain match; a listed role address is permitted and reported as a role
    // match; anything else — above all another product's domain — is REFUSED.
    // That closes the cross-entity hole, which is the one that matters, without
    // pretending to enumerate the company's staff.
    domains: Object.freeze(['abiozen.com']),
    // Role → the single address that role speaks as.
    senders: Object.freeze({
      buyer: 'sales@abiozen.com',          // inquiry replies, quotations
      executive: 'naren@abiozen.com',      // founder-level correspondence
      procurement: 'palash@abiozen.com',   // supplier RFQs
    }),
    // What ingestion may read. naren@abiozen.com is DELIBERATELY ABSENT.
    inbound: Object.freeze(['sales@abiozen.com']),
    // Never read by any agent, for any reason, under any product.
    privateInboxes: Object.freeze(['naren@abiozen.com']),
  }),
  linkabl: Object.freeze({
    legalEntity: 'Adifice Technologies',
    platform: 'Linkabl.ai',
    domains: Object.freeze(['adificetechnologies.com']),
    senders: Object.freeze({
      commercial: 'naren@adificetechnologies.com',
    }),
    // No Linkabl mailbox is provisioned. An empty list is a REFUSAL, not a
    // wildcard: ingestionAllowed() denies every mailbox for this product until
    // one is added with verified authority.
    inbound: Object.freeze([]),
    privateInboxes: Object.freeze([]),
  }),
});

const PRODUCTS = Object.freeze(Object.keys(REGISTRY));

/** Normalise an address, unwrapping a display name: `"Naren B" <a@b.com>` → `a@b.com`. */
function addressOf(value) {
  if (!value || typeof value !== 'string') return null;
  const m = value.match(/<([^>]+)>\s*$/);
  const raw = (m ? m[1] : value).trim().toLowerCase();
  return raw.includes('@') ? raw : null;
}

/** Every address any product may send as, with the product it belongs to. */
function senderOwners() {
  const out = new Map();
  for (const [product, cfg] of Object.entries(REGISTRY)) {
    for (const addr of Object.values(cfg.senders)) out.set(addr, product);
  }
  return out;
}

/** Which product owns this domain, or null. The domain IS the legal entity. */
function productForDomain(domain) {
  if (!domain) return null;
  const d = String(domain).trim().toLowerCase();
  for (const [product, cfg] of Object.entries(REGISTRY)) {
    if ((cfg.domains || []).includes(d)) return product;
  }
  return null;
}

/** Which product owns this sender address, or null. */
function productForSender(from) {
  const addr = addressOf(from);
  if (!addr) return null;
  return senderOwners().get(addr) || null;
}

/** Is this address a private inbox of ANY product? */
function isPrivateInbox(address) {
  const addr = addressOf(address);
  if (!addr) return false;
  return Object.values(REGISTRY).some((c) => c.privateInboxes.includes(addr));
}

//
// May `product` send as `from`?
//
// Fails CLOSED on every uncertainty: an unknown product, an unparseable
// address, or an address no product claims. A display-name wrapper is unwrapped
// first, so `"Abiozen Sales" <sales@abiozen.com>` cannot smuggle a different
// address past a string comparison.
//
function senderAllowed({ product, from } = {}) {
  const addr = addressOf(from);
  if (!product) return { allowed: false, reason: 'no_product_declared' };
  if (!addr) return { allowed: false, reason: 'no_sender_address', from: from || null };

  const cfg = REGISTRY[product];
  if (!cfg) return { allowed: false, reason: 'unknown_product', product, permitted: PRODUCTS };

  const permitted = Object.values(cfg.senders);
  if (permitted.includes(addr)) {
    const role = Object.keys(cfg.senders).find((r) => cfg.senders[r] === addr);
    return { allowed: true, match: 'role', product, address: addr, role,
      legalEntity: cfg.legalEntity };
  }

  // A colleague on the product's own domain. Permitted, and REPORTED AS SUCH —
  // the verdict distinguishes this from a named role so a caller or an audit can
  // tell "the procurement director signed" from "somebody at the company did".
  const domain = addr.slice(addr.lastIndexOf('@') + 1);
  if ((cfg.domains || []).includes(domain)) {
    return { allowed: true, match: 'domain', product, address: addr, role: null,
      legalEntity: cfg.legalEntity, domain };
  }

  // Name the product that DOES own it — by role address or by domain. "Not
  // permitted" sends an operator hunting; "that address belongs to abiozen"
  // ends the question.
  const owner = productForSender(addr) || productForDomain(domain);
  return {
    allowed: false,
    reason: owner ? 'sender_belongs_to_another_product' : 'sender_not_registered',
    product,
    address: addr,
    ownedBy: owner,
    permitted,
    permittedDomains: cfg.domains || [],
  };
}

//
// May `product`'s ingestion read `mailbox`?
//
// A private inbox is refused for EVERY product including its own: the founder's
// mailbox carries correspondence that is not the company's to process, and the
// point of naming it here is that no agent reads it.
//
function ingestionAllowed({ product, mailbox } = {}) {
  const addr = addressOf(mailbox);
  if (!product) return { allowed: false, reason: 'no_product_declared' };
  if (!addr) return { allowed: false, reason: 'no_mailbox_address', mailbox: mailbox || null };

  const cfg = REGISTRY[product];
  if (!cfg) return { allowed: false, reason: 'unknown_product', product, permitted: PRODUCTS };

  if (isPrivateInbox(addr)) {
    return { allowed: false, reason: 'private_inbox', address: addr,
      detail: 'this mailbox is a permitted sender identity and is never an ingestion source' };
  }
  if (!cfg.inbound.length) {
    return { allowed: false, reason: 'no_inbound_mailbox_provisioned', product, address: addr };
  }
  if (!cfg.inbound.includes(addr)) {
    return { allowed: false, reason: 'mailbox_not_registered_for_product',
      product, address: addr, permitted: cfg.inbound };
  }
  return { allowed: true, product, address: addr };
}

/** The address a product speaks as for a named role, or null. */
function senderFor(product, role) {
  const cfg = REGISTRY[product];
  return (cfg && cfg.senders[role]) || null;
}

module.exports = {
  REGISTRY, PRODUCTS, LEGAL_ENTITY,
  addressOf, productForSender, productForDomain, isPrivateInbox,
  senderAllowed, ingestionAllowed, senderFor,
};
