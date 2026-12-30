#!/usr/bin/env node
/*
 * check-product-sender-boundary-db.js — a product may send only as its own
 * registered identity, enforced at the ONE shared decision point.
 *
 *   node scripts/check-product-sender-boundary-db.js;  echo $?
 *
 * Abiozen LLC (Abiozen Scientific) and Adifice Technologies (Linkabl.ai) share
 * this engine. Before the registry, assertSendAllowed decided capability,
 * workflow, agent, company, recipient and payload digest — and nothing about
 * the FROM address. A Linkabl workflow could send as sales@abiozen.com.
 *
 * The unit tests cover the registry's rules. This covers the WIRING: that the
 * rule is reached through the real gate, that the refusal is recorded where a
 * refusal is looked for, that a hold and a wrong sender both refuse, and that
 * no provider is contacted on any refused path.
 *
 * Synthetic fixtures, disposable cluster. No provider, no model, no spend.
 * Exit: 0 all passed · 1 a failure · 3 nothing executed (NOT a pass).
 */
'use strict';

const DISPOSABLE = require('./lib/pg-disposable');
const crypto = require('node:crypto');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'product-sender' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = crypto.randomBytes(24).toString('hex');
  process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
  // No provider key. Any path that reached a transport would refuse at the
  // provider instead of at the gate, and the assertions below would not be
  // measuring what they claim to measure.
  delete process.env.RESEND_API_KEY;

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);
  const ACTOR = 'fixture-admin@fixture.invalid';

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const mig = await runAll(query, { seeds: false, log: () => {} });
    ok(mig && mig.ok, 'the migration chain applies');

    const autonomy = require('../src/lib/autonomy');
    await autonomy.migrateAutonomy(query);

    const { assertSendAllowed } = require('../src/lib/email-gate');
    const MB = require('../src/lib/products/mailboxes');

    // ── 1. the correct identity passes the real gate ───────────────────────
    const good = await assertSendAllowed({
      capability: 'email.send', product: 'abiozen', from: 'sales@abiozen.com',
      to: 'naren@abiozen.com', workflow: 'fixture-buyer-reply',
    });
    ok(good.allowed === true, 'Abiozen may send as sales@abiozen.com through the real gate');

    const goodLinkabl = await assertSendAllowed({
      capability: 'email.send', product: 'linkabl', from: 'naren@adificetechnologies.com',
      to: 'naren@adificetechnologies.com', workflow: 'fixture-linkabl-outreach',
    });
    ok(goodLinkabl.allowed === true, 'Linkabl may send as naren@adificetechnologies.com');

    // ── 2. wrong tenant is refused AT THE GATE ─────────────────────────────
    const crossed = await assertSendAllowed({
      capability: 'email.send', product: 'linkabl', from: 'sales@abiozen.com',
      to: 'prospect@example.invalid', workflow: 'fixture-linkabl-outreach',
    });
    ok(crossed.allowed === false, 'Linkabl may NOT send as the Abiozen buyer address');
    ok(crossed.scope === 'sender:sender_belongs_to_another_product',
      `and the refusal carries a sender scope (${crossed.scope})`);
    ok(/belongs to abiozen/.test(crossed.reason),
      'and names the product that owns the address, so nobody has to go hunting');

    const privateCross = await assertSendAllowed({
      capability: 'email.send', product: 'linkabl', from: 'naren@abiozen.com',
      to: 'prospect@example.invalid',
    });
    ok(privateCross.allowed === false,
      "Linkabl may NEVER send as the founder's Abiozen mailbox");

    const unregistered = await assertSendAllowed({
      capability: 'email.send', product: 'abiozen', from: 'someone@gmail.com',
      to: 'buyer@example.invalid',
    });
    ok(unregistered.allowed === false && unregistered.scope === 'sender:sender_not_registered',
      'an address no product owns is refused as unregistered');

    // ── 3. the refusal is RECORDED where refusals are looked for ───────────
    // recordRefusal is FIRE-AND-FORGET by design — "the refusal record must not
    // become the reason a refusal fails" — so the INSERT can still be in flight
    // when this reads. Settle briefly rather than assert into a race, and poll
    // rather than sleep a fixed guess.
    let refusals = [];
    for (let i = 0; i < 20 && refusals.length < 3; i++) {
      refusals = (await query(
        `SELECT scope_type, scope_key, action, actor, detail FROM autonomy_events
          WHERE scope_type = 'sender' ORDER BY at`)).rows;
      if (refusals.length < 3) await new Promise(r => setTimeout(r, 50));
    }
    ok(refusals.length >= 3,
      `every sender refusal is recorded in autonomy_events (${refusals.length} rows)`);
    ok(refusals.some(r => r.scope_key === 'sender_belongs_to_another_product'),
      'including the cross-tenant one, by reason');
    ok(refusals.every(r => r.action === 'REFUSED'), 'as REFUSED, not as a send');
    ok(refusals.every(r => r.detail && r.detail.what === 'email.send'),
      'filed against the capability that was attempted');
    ok(refusals.some(r => r.detail && r.detail.product === 'linkabl' && r.detail.ownedBy === 'abiozen'),
      'carrying both the product that tried and the product that owns the address');

    // ── 4. a declared product is bound; an undeclared one is unchanged ─────
    // THE OPT-IN CONTRACT. 55 existing callers declare no product. If declaring
    // nothing were refused, this change would re-create the eight-week silent
    // outage documented in mailer.js.
    const legacy = await assertSendAllowed({
      capability: 'email.send', from: 'anything@whatever.invalid',
      to: 'naren@abiozen.com',
    });
    ok(legacy.allowed === true,
      'a caller that declares NO product is unaffected — the check is opt-in');

    // THE TWO BOUNDARIES ARE INDEPENDENT. A correct sender does not buy an
    // external send: that still needs an approval. Asserted so a future change
    // to the sender gate cannot quietly become a way past the approval gate.
    const externalNoApproval = await assertSendAllowed({
      capability: 'email.send', product: 'abiozen', from: 'sales@abiozen.com',
      to: 'buyer@example.invalid',
    });
    ok(externalNoApproval.allowed === false
       && externalNoApproval.approvalRefusal === 'approval_required',
      'a CORRECT sender still cannot reach an external recipient without an approval');

    const declaredWrong = await assertSendAllowed({
      capability: 'email.send', product: 'abiozen', from: 'anything@whatever.invalid',
      to: 'naren@abiozen.com',
    });
    ok(declaredWrong.allowed === false,
      'but a caller that DOES declare one is bound absolutely');

    // ── 5. a hold also refuses, and the sender fault is surfaced first ─────
    await autonomy.stop({
      scope_type: 'capability', scope_key: 'email.send',
      reason: 'fixture hold for sender-boundary acceptance', actor: ACTOR,
    }, { deps: { query } });

    const heldCorrect = await assertSendAllowed({
      capability: 'email.send', product: 'abiozen', from: 'sales@abiozen.com',
      to: 'naren@abiozen.com',
    });
    ok(heldCorrect.allowed === false && /STOPPED_BY_POLICY/.test(heldCorrect.reason),
      'with a hold in force, a CORRECT sender is still refused by the hold');

    const heldWrong = await assertSendAllowed({
      capability: 'email.send', product: 'linkabl', from: 'sales@abiozen.com',
      to: 'prospect@example.invalid',
    });
    ok(heldWrong.allowed === false, 'and a wrong sender is refused too');
    // ORDERING, ASSERTED SO IT CANNOT DRIFT SILENTLY. A hold is a temporary
    // state the operator already knows about; a wrong sender is a latent defect
    // that fires the moment the hold lifts. The defect is reported first.
    ok(/SENDER_NOT_PERMITTED/.test(heldWrong.reason),
      'reporting the SENDER fault first — a hold is temporary, a wrong entity is a bug');

    // ── 6. idempotency: the verdict is stable, and refusing twice is not a change
    const twice = [];
    for (let i = 0; i < 3; i++) {
      twice.push((await assertSendAllowed({
        capability: 'email.send', product: 'linkabl', from: 'sales@abiozen.com',
        to: 'prospect@example.invalid',
      })).scope);
    }
    ok(twice.every(s => s === 'sender:sender_belongs_to_another_product'),
      'the same refused send refuses identically every time');

    const sent = (await query(
      `SELECT COUNT(*)::int c FROM email_log WHERE status = 'sent'`)).rows[0].c;
    ok(sent === 0, 'and NOTHING was sent on any path in this file');

    // ── 7. ingestion never reads the private inbox ─────────────────────────
    ok(MB.ingestionAllowed({ product: 'abiozen', mailbox: 'sales@abiozen.com' }).allowed === true,
      'Abiozen ingestion reads its own buyer mailbox');
    ok(MB.ingestionAllowed({ product: 'abiozen', mailbox: 'naren@abiozen.com' }).allowed === false,
      "and never the founder's mailbox, not even for its own product");
    ok(MB.ingestionAllowed({ product: 'linkabl', mailbox: 'naren@adificetechnologies.com' }).reason
       === 'no_inbound_mailbox_provisioned',
      'Linkabl has no inbound mailbox, and the empty list REFUSES rather than permitting');

  } finally {
    await pool.end();
    cluster.destroy();
  }

  console.log(`\n  ${pass} assertion(s) passed · ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
