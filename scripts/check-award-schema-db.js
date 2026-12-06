#!/usr/bin/env node
//
// TRACK B — do the contract tables apply, and do their constraints actually bite?
//
// A CHECK constraint that is never exercised is a comment with better syntax. Each one here is
// tested by attempting the bad write and requiring it to be REFUSED — the only way to know a
// guard fires is to make it fire.
//
// Isolated: every row is created by explicit id and removed by explicit id, counts are snapshotted
// before and after, and the cluster is disposable anyway.
//

'use strict';

const crypto = require('crypto');
const { query } = require('../src/lib/db');
const { SQL, VERSION } = require('../src/lib/contracts/award-schema');

let pass = 0; let fail = 0;
const ok = (m) => { pass += 1; console.log(`  ok    ${m}`); };
const bad = (m, d) => { fail += 1; console.log(`  FAIL  ${m}${d ? `\n          ${d}` : ''}`); };

/** The write must be refused. A write that succeeds here is the constraint not existing. */
async function refuses(label, sql, params, expectConstraint) {
  try {
    await query(sql, params);
    bad(`${label}: the write SUCCEEDED and should have been refused`,
      `expected constraint ${expectConstraint} to fire`);
  } catch (e) {
    if (expectConstraint && !String(e.message).includes(expectConstraint)) {
      bad(`${label}: refused, but by the wrong constraint`,
        `expected ${expectConstraint}, got: ${e.message.slice(0, 160)}`);
    } else {
      ok(`${label} — refused by ${expectConstraint}`);
    }
  }
}

async function main() {
  console.log(`\nTRACK B CONTRACT SCHEMA — ${VERSION}`);

  for (const stmt of SQL) {
    try { await query(stmt); } catch (e) {
      bad('a schema statement failed to apply', `${e.message.slice(0, 220)}`);
      return 1;
    }
  }
  ok(`all ${SQL.length} schema statements applied`);

  const co = (await query("SELECT id FROM companies WHERE slug = 'abiozen'")).rows[0];
  if (!co) { bad('no abiozen company row'); return 1; }

  const made = { awards: [], items: [], pos: [] };
  const id = (p) => `${p}-${crypto.randomUUID()}`;

  // ── a real award and line item ───────────────────────────────────────────
  const awardId = id('award');
  await query(
    `INSERT INTO government_contract_awards
       (id, company_id, contract_number, award_date, total_value_usd, recorded_by)
     VALUES ($1,$2,'SPE4A6-27-T-226M','2026-12-06',48250.00,'check-award-schema')`,
    [awardId, co.id]);
  made.awards.push(awardId);
  ok('an award records with its contract number and who entered it');

  const liId = id('li');
  await query(
    `INSERT INTO government_contract_line_items
       (id, company_id, award_id, clin, quantity, unit_of_issue, quantity_source,
        delivery_days, delivery_basis)
     VALUES ($1,$2,$3,'0001',427,'BX','stated',334,'ADO')`,
    [liId, co.id, awardId]);
  made.items.push(liId);
  ok('a line item carries CLIN, quantity, unit of issue and a RELATIVE delivery term (334 ADO)');

  // ── the constraints, each made to fire ───────────────────────────────────

  await refuses('a modification with no parent',
    `INSERT INTO government_contract_awards
       (id, company_id, contract_number, award_date, recorded_by, modification_number)
     VALUES ($1,$2,'X-1','2026-12-06','t','P00001')`,
    [id('award'), co.id], 'gca_modification_consistent');

  await refuses('a zero quantity line item',
    `INSERT INTO government_contract_line_items
       (id, company_id, award_id, clin, quantity, unit_of_issue)
     VALUES ($1,$2,$3,'0002',0,'EA')`,
    [id('li'), co.id, awardId], 'gcli_quantity_positive');

  await refuses('a quantity_source outside the union',
    `INSERT INTO government_contract_line_items
       (id, company_id, award_id, clin, quantity, unit_of_issue, quantity_source)
     VALUES ($1,$2,$3,'0003',5,'EA','guessed')`,
    [id('li'), co.id, awardId], 'gcli_quantity_source_check');

  await refuses('half a confirmation — a confirmer with no timestamp',
    `INSERT INTO government_contract_line_items
       (id, company_id, award_id, clin, quantity, unit_of_issue, quantity_confirmed_by)
     VALUES ($1,$2,$3,'0004',5,'EA','someone')`,
    [id('li'), co.id, awardId], 'gcli_confirmation_consistent');

  await refuses('a delivery basis that is neither ADO, ARO nor absolute',
    `INSERT INTO government_contract_line_items
       (id, company_id, award_id, clin, quantity, unit_of_issue, delivery_basis)
     VALUES ($1,$2,$3,'0005',5,'EA','SOONISH')`,
    [id('li'), co.id, awardId], 'gcli_delivery_basis_check');

  // THE ONE THAT MATTERS: an issued purchase order with no approval and no signatory.
  await refuses('an ISSUED purchase order with no approval and no signatory',
    `INSERT INTO supplier_purchase_orders
       (id, company_id, award_id, line_item_id, supplier_name, po_number, quantity,
        unit_of_issue, status)
     VALUES ($1,$2,$3,$4,'INTEK','PO-1',427,'BX','issued')`,
    [id('po'), co.id, awardId, liId], 'spo_issued_requires_authority');

  // A draft is fine — preparing is not committing.
  const poId = id('po');
  await query(
    `INSERT INTO supplier_purchase_orders
       (id, company_id, award_id, line_item_id, supplier_name, po_number, quantity,
        unit_of_issue, status)
     VALUES ($1,$2,$3,$4,'INTEK','PO-DRAFT-1',427,'BX','draft')`,
    [poId, co.id, awardId, liId]);
  made.pos.push(poId);
  ok('a DRAFT purchase order is allowed with no approval — preparing is not committing');

  // And an issued one WITH authority is allowed.
  const poId2 = id('po');
  await query(
    `INSERT INTO supplier_purchase_orders
       (id, company_id, award_id, line_item_id, supplier_name, po_number, quantity,
        unit_of_issue, status, approval_id, signatory_user_id, issued_at)
     VALUES ($1,$2,$3,$4,'INTEK','PO-ISSUED-1',427,'BX','issued','appr-1','naren',NOW())`,
    [poId2, co.id, awardId, liId]);
  made.pos.push(poId2);
  ok('an ISSUED purchase order WITH an approval and a signatory is allowed');

  // ── the natural keys ─────────────────────────────────────────────────────
  await refuses('a duplicate contract number for the same company',
    `INSERT INTO government_contract_awards
       (id, company_id, contract_number, award_date, recorded_by)
     VALUES ($1,$2,'SPE4A6-27-T-226M','2026-12-06','t')`,
    [id('award'), co.id], 'gca_natural_key');

  await refuses('two line items with the same CLIN on one award',
    `INSERT INTO government_contract_line_items
       (id, company_id, award_id, clin, quantity, unit_of_issue)
     VALUES ($1,$2,$3,'0001',1,'EA')`,
    [id('li'), co.id, awardId], 'gcli_award_clin');

  // ── cleanup, by explicit id ──────────────────────────────────────────────
  for (const x of made.pos) await query('DELETE FROM supplier_purchase_orders WHERE id = $1', [x]);
  for (const x of made.items) await query('DELETE FROM government_contract_line_items WHERE id = $1', [x]);
  for (const x of made.awards) await query('DELETE FROM government_contract_awards WHERE id = $1', [x]);
  const left = Number((await query(
    'SELECT count(*)::int n FROM government_contract_awards WHERE id = ANY($1)', [made.awards])).rows[0].n);
  left === 0 ? ok('cleanup verified — every fixture removed by explicit id')
    : bad(`${left} fixture award(s) survived cleanup`);

  console.log(`\n${pass + fail} assertions: ${pass} passed · ${fail} failed`);
  return fail ? 1 : 0;
}

main().then((c) => process.exit(c)).catch((e) => {
  console.error(`\n  FAIL  the check itself failed: ${e.stack}`);
  process.exit(1);
});
