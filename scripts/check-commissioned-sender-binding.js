#!/usr/bin/env node
/*
 * check-commissioned-sender-binding.js — the COMMISSIONED external senders
 * declare their product, so the registry actually binds them.
 *
 *   node scripts/check-commissioned-sender-binding.js;  echo $?
 *
 * ── WHAT THIS DOES AND DOES NOT CLAIM ───────────────────────────────────────
 *
 * The product/sender check in email-gate.js is OPT-IN by parameter. That is
 * deliberate: 55 callers declare no product, and refusing them would re-create
 * the eight-week silent outage mailer.js documents. So the check is NOT
 * globally enforced, and this file does not pretend otherwise.
 *
 * What it asserts instead is narrower and checkable: the two COMMISSIONED
 * external paths — the ones that speak to buyers and suppliers outside the
 * company — declare `product`, and every address they can send as resolves
 * against the registry. A future edit that drops the parameter fails here
 * rather than silently returning the path to unbound.
 *
 * `--self-test` proves the scanner can see a violation, so a green run means
 * the scan worked rather than that the pattern stopped matching.
 *
 * Pure source analysis plus registry lookups. No database, no network.
 * Exit: 0 all passed · 1 a failure.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MB = require('../src/lib/products/mailboxes');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

// The commissioned external senders. Each entry names the file, the call it
// makes, and the product it must declare. Adding a third commercial sender
// means adding it here — which is the point: the list is the commission.
const COMMISSIONED = [
  {
    file: 'src/lib/agents/inquiry-agent.js',
    what: 'the buyer reply (Abiozen Scientific)',
    call: 'sendEmailDetailed',
    product: 'abiozen',
    workflow: 'legacy-inquiry-buyer-email',
  },
  {
    file: 'src/lib/agents/procurement-agent.js',
    what: 'the supplier RFQ (Abiozen Scientific)',
    call: 'sendEmail',
    product: 'abiozen',
    workflow: 'legacy-supplier-rfq-email',
  },
];

/**
 * Find the call that carries `workflow: '<name>'` and return its argument text.
 * Keyed on the workflow rather than on line numbers, which move.
 */
function callArgsFor(src, workflow) {
  const marker = `workflow: '${workflow}'`;
  const at = src.indexOf(marker);
  if (at === -1) return null;
  // Walk back to the opening brace of the object literal, then forward to its close.
  let open = src.lastIndexOf('({', at);
  if (open === -1) return null;
  let depth = 0, i = open + 1;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) break; }
  }
  return src.slice(open, i + 1);
}

function scan(selfTest) {
  for (const c of COMMISSIONED) {
    const full = path.join(ROOT, c.file);
    if (!fs.existsSync(full)) { ok(false, `${c.file} exists`); continue; }
    let src = fs.readFileSync(full, 'utf8');

    // --self-test: strip the declaration and confirm the scan NOTICES.
    if (selfTest) src = src.split(`product: '${c.product}'`).join("product_removed_for_self_test: true");

    const args = callArgsFor(src, c.workflow);
    ok(!!args, `${c.what}: found the ${c.call} carrying workflow '${c.workflow}'`);
    if (!args) continue;

    ok(new RegExp(`product:\\s*'${c.product}'`).test(args),
      `${c.what}: declares product '${c.product}', so the registry binds it`);

    ok(/from:/.test(args), `${c.what}: passes an explicit from`);
  }
}

const selfTest = process.argv.includes('--self-test');
console.log(selfTest
  ? '── SELF-TEST: the declarations are stripped; every binding assertion MUST fail'
  : '── commissioned external senders');
scan(selfTest);

if (!selfTest) {
  // ── the addresses those paths can actually send as ──────────────────────
  //
  // Declaring the product is half of it. The other half is that the address
  // each path resolves at runtime is one the registry permits — otherwise the
  // binding would refuse a legitimate send, which is a regression wearing a
  // safety control's clothes.
  const inquiry = fs.readFileSync(path.join(ROOT, 'src/lib/agents/inquiry-agent.js'), 'utf8');
  const salesFrom = (inquiry.match(/const SALES_FROM = `([^`]+)`/) || [])[1];
  ok(!!salesFrom, `the buyer sender literal is readable from source (${salesFrom || 'NOT FOUND'})`);
  if (salesFrom) {
    const v = MB.senderAllowed({ product: 'abiozen', from: salesFrom });
    ok(v.allowed === true && v.role === 'buyer',
      `and resolves to the registered Abiozen buyer identity (match=${v.match}, role=${v.role})`);
  }

  // The supplier RFQ signs as whoever holds procurement_director in Team
  // Management — dynamic staff data, not a literal. So the property to assert
  // is that the DOMAIN rule covers a colleague while still refusing the other
  // entity, because that is what keeps this path working across a role change.
  const colleague = MB.senderAllowed({ product: 'abiozen', from: 'Some Director <someone@abiozen.com>' });
  ok(colleague.allowed === true && colleague.match === 'domain',
    'an unlisted Abiozen colleague can still sign a supplier RFQ — a role change does not break it');

  const otherEntity = MB.senderAllowed({ product: 'abiozen', from: 'someone@adificetechnologies.com' });
  ok(otherEntity.allowed === false && otherEntity.ownedBy === 'linkabl',
    'but an Adifice address cannot sign an Abiozen RFQ — the entity boundary holds');

  // ── the honest scope statement, asserted rather than written in prose ────
  const gate = fs.readFileSync(path.join(ROOT, 'src/lib/email-gate.js'), 'utf8');
  ok(/if \(product\) \{/.test(gate),
    'the gate check is conditional on a declared product — opt-in, NOT globally enforced');

  const mailer = fs.readFileSync(path.join(ROOT, 'src/lib/mailer.js'), 'utf8');
  ok(/product,\s*from: effectiveFrom/.test(mailer) || /product, from: effectiveFrom/.test(mailer),
    'the transport passes the RESOLVED from to the gate, so approved and transmitted agree');
}

console.log(`\n  ${pass} assertion(s) passed · ${fail} failed`);
if (selfTest) {
  const expected = COMMISSIONED.length; // one binding assertion per entry must fail
  console.log(`  self-test: expected ${expected} failure(s), saw ${fail}`);
  process.exit(fail >= expected ? 0 : 1);
}
process.exit(fail ? 1 : 0);
