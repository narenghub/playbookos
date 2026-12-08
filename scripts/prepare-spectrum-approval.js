#!/usr/bin/env node
'use strict';

// ── PREPARE THE SPECTRUM CHEMICAL PARTNERSHIP ENQUIRY FOR APPROVAL ───────────
//
//   railway ssh --service playbookos 'node /app/scripts/prepare-spectrum-approval.js'
//   (or, in the Railway web console: /mise/installs/node/22.23.5/bin/node /app/scripts/…)
//
// `--service playbookos` IS NOT OPTIONAL — the CLI's linked service is Postgres, where there is no
// node and no /app.
//
// Founder authorization 2026-12-08:
//   "Prepare the actual Spectrum Chemical partnership inquiry. Verify the official recipient.
//    Freeze the exact transmission payload. Create the pending approval. Provide the direct
//    application approval link."
//
// ── THIS SCRIPT SENDS NOTHING. IT CANNOT. ────────────────────────────────────
//
// It calls prepareSupplierEmail, which calls office/approval.prepare, which performs NOTHING and
// returns an id. The only route to a provider is releaseSupplierEmail after a human decision, and
// that lives in a different script. Nothing here touches a transport.
//
// ── THE RECIPIENT, AND WHY IT IS THIS ONE ────────────────────────────────────
//
// sales@spectrumchemical.com is published on Spectrum's own contact page
// (https://www.spectrumchemical.com/about-us/contact-spectrum-chemical). It is NOT a data-broker
// address and NOT a guess.
//
// Their contact page carries no distributor, partner or government-sales address, and the Partners
// page carries no email at all — US sales is routed through a Sales Rep Territory Map. So the
// letter opens by ASKING to be routed to whoever owns distributor and government-reseller
// partnerships, which is the founder's instruction: "Request routing to the appropriate
// distributor or government-reseller representative."
//
// ── IDEMPOTENT BY CONSTRUCTION ───────────────────────────────────────────────
//
// The approval id contains the digest of the frozen bytes. Re-running this with an unchanged letter
// returns the SAME pending approval rather than queueing a second decision for the same letter.
// Changing one character produces a different id, which is a new decision — which is correct.

const crypto = require('crypto');
const { query } = require('../src/lib/db');
const SUP = require('../src/lib/agents/supplier-email-approval');
// run-ledger exports a FACTORY, not the methods. `require(...).createRun` is undefined, which
// would fail at the first call with a message that looks like a missing dependency rather than a
// construction mistake. Every real caller does it this way.
const LEDGER_RUNS = require('../src/lib/run-ledger').ledger({ query });
const { resolveCompanyContext, resolveObjectiveContext } = require('../src/lib/office/context');

const RECIPIENT = 'sales@spectrumchemical.com';
const SUPPLIER = {
  id: null, // no suppliers row yet; the frozen payload still names them correctly
  name: 'Spectrum Chemical',
  company: 'Spectrum Chemical Mfg Corp',
};

const SUBJECT = 'Distributor and government-reseller enquiry — Abiozen LLC (CAGE 0P2Q9)';

// The frozen artefact is the BYTES, not the inputs they were rendered from. Rendered once, here.
const HTML = `<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.55;color:#111">
<p>Dear Spectrum Chemical team,</p>

<p><strong>Could this message be routed to whoever handles distributor and government-reseller
partnerships?</strong> Your contact page lists no address for that team, so I am writing to general
sales.</p>

<p>Abiozen LLC is a US-registered supplier of research chemicals, reference standards and laboratory
consumables, based in Illinois. We are registered for federal contracting (UEI GW4MAZJHFV44,
CAGE 0P2Q9) and are building a government supply channel that requires verifiable
country-of-origin and traceability documentation at the individual product level.</p>

<p>We would like to understand:</p>

<ol>
  <li>Whether you operate an authorised distributor or government-reseller programme, and the
      qualification criteria.</li>
  <li>Wholesale and distributor pricing structures, and any volume discount schedule.</li>
  <li><strong>Product-level country-of-origin documentation</strong> — specifically which catalogue
      items are manufactured at your New Brunswick and Gardena facilities, and which are sourced
      from partner manufacturers. We understand these differ by item, and the distinction is
      material to federal procurement compliance.</li>
  <li>Whether you issue <strong>manufacturer authorisation letters</strong> for distributors quoting
      federal solicitations.</li>
  <li>Supply-chain traceability documentation you can provide to support DLA Procurement Note C03.</li>
  <li>Your small-business status as a manufacturer, for Small Business Administration
      nonmanufacturer-rule purposes.</li>
  <li>Lead times, stock availability, minimum order quantities, and payment and credit terms.</li>
  <li>Whether you support direct fulfilment to a government delivery address on a distributor's
      purchase order.</li>
</ol>

<p>We are at the start of this channel and are seeking the right long-term manufacturing partner
rather than a single transaction. I would welcome a conversation with whoever handles distributor
partnerships.</p>

<p>Kind regards,<br>
Naren B<br>
Director, Abiozen LLC<br>
naren@abiozen.com</p>
</div>`;

const BODY_TEXT = [
  'Dear Spectrum Chemical team,',
  '',
  'Could this message be routed to whoever handles distributor and government-reseller partnerships?',
  'Your contact page lists no address for that team, so I am writing to general sales.',
  '',
  'Abiozen LLC is a US-registered supplier of research chemicals, reference standards and laboratory',
  'consumables, based in Illinois. We are registered for federal contracting (UEI GW4MAZJHFV44,',
  'CAGE 0P2Q9) and are building a government supply channel that requires verifiable',
  'country-of-origin and traceability documentation at the individual product level.',
  '',
  'We would like to understand: (1) your authorised distributor / government-reseller programme and',
  'its qualification criteria; (2) wholesale and distributor pricing; (3) product-level',
  'country-of-origin documentation, specifically which catalogue items are made at New Brunswick and',
  'Gardena and which come from partner manufacturers; (4) whether you issue manufacturer',
  'authorisation letters for federal solicitations; (5) traceability documentation supporting DLA',
  'Procurement Note C03; (6) your small-business status as a manufacturer, for SBA',
  'nonmanufacturer-rule purposes; (7) lead times, stock, MOQs and payment terms; and (8) whether you',
  'support direct fulfilment to a government delivery address on a distributor PO.',
  '',
  'We are seeking the right long-term manufacturing partner rather than a single transaction.',
  '',
  'Kind regards,',
  'Naren B',
  'Director, Abiozen LLC',
  'naren@abiozen.com',
].join('\n');

const line = '─'.repeat(78);
const say = (m) => console.log(m);

async function main() {
  // ── THE COMPANY ───────────────────────────────────────────────────────────
  const co = (await query(
    `SELECT id, slug, display_name FROM companies WHERE slug = $1 OR display_name ILIKE $2 LIMIT 1`,
    ['abiozen', '%abiozen%'])).rows[0];
  if (!co) {
    console.error('REFUSED  no Abiozen company row; a supplier letter needs a company identity.');
    process.exit(2);
  }

  // ── THE ACCOUNTABLE SIGNATORY ─────────────────────────────────────────────
  //
  // office/approval.js release() revalidates this person and refuses if they are no longer active.
  // Resolved from `users` rather than hardcoded, so the letter cannot be signed by someone the
  // database does not know.
  const signer = (await query(
    `SELECT id, email, name FROM users WHERE lower(email) = lower($1) LIMIT 1`,
    ['naren@abiozen.com'])).rows[0];
  if (!signer) {
    console.error('REFUSED  no active user naren@abiozen.com; release() would refuse the payload.');
    process.exit(2);
  }

  // ── THE OBJECTIVE THIS LETTER SERVES ──────────────────────────────────────
  //
  // agent_runs carries `FOREIGN KEY (objective_id, company_id) REFERENCES objectives (id,
  // company_id) MATCH FULL`. MATCH FULL means BOTH columns null or BOTH set and matching — so a
  // run cannot name a company without naming the objective that company is pursuing. Supplying
  // only companyId fails with fk_agent_runs_objective_company, which is the constraint doing its
  // job: it refuses a run that belongs to a company but to no stated purpose.
  //
  // This is not a hoop to jump through. `obj-abiozen-first-governed-rfq` is literally "Obtain a
  // qualified supplier quotation through governed RFQ outreach" — which is what this letter is
  // for. Resolved by id and re-checked here rather than assumed, so a renamed or deactivated
  // objective stops this script instead of producing an approval attached to nothing meaningful.
  // Reached through resolveObjectiveContext, NOT a direct SELECT. check-office-scope-discipline.js
  // caught the direct query and refused the push, which is the scanner working: kernel tables are
  // reached only through src/lib/office/scope.js, so the table name lives in the accessor and any
  // query added later is caught rather than silently permitted.
  //
  // It is also the better call. The company is READ FROM the objective rather than supplied
  // alongside it, so the two cannot disagree, and the accessor already refuses an objective that
  // is not `active` — "an objective that is not active is not a licence to execute". My own
  // version re-implemented that check less well.
  const OBJECTIVE_ID = 'obj-abiozen-first-governed-rfq';
  let objCtx;
  try {
    objCtx = await resolveObjectiveContext({ objectiveId: OBJECTIVE_ID });
  } catch (e) {
    console.error(`REFUSED  ${e && e.message}`);
    process.exit(2);
  }
  if (objCtx.companyId !== co.id) {
    console.error(`REFUSED  objective ${OBJECTIVE_ID} belongs to ${objCtx.companyId}, not `
      + `${co.id}. A supplier letter must not be filed against another company's objective.`);
    process.exit(2);
  }

  // ── THE RUN THAT OWNS THE DECISION ────────────────────────────────────────
  const intentKey = `supplier-development:spectrum:${crypto.createHash('sha256')
    .update(HTML).digest('hex').slice(0, 16)}`;
  const created = await LEDGER_RUNS.createRun({
    trigger: 'manual',
    triggerDetail: 'founder directive 2026-12-08 — Spectrum Chemical partnership enquiry',
    workflow: 'supplier-development',
    agent: 'supplier-outreach',
    product: 'office',
    companyId: co.id,
    objectiveId: objCtx.objectiveId,
    intentKey,
    attempt: 1,
  });
  if (created.duplicate) {
    say(`note  intent ${intentKey} is already owned by an earlier run; reusing is not possible, `
      + 'so re-run only if that run did not produce an approval.');
  }
  const runId = created.runId;
  const ctx = await resolveCompanyContext({ runId });

  // ── PREPARE. SENDS NOTHING. ───────────────────────────────────────────────
  const prep = await SUP.prepareSupplierEmail(ctx, {
    supplier: SUPPLIER,
    to: RECIPIENT,
    from: 'Naren B · Abiozen LLC <naren@abiozen.com>',
    replyTo: 'naren@abiozen.com',
    subject: SUBJECT,
    body: BODY_TEXT,
    html: HTML,
    displayName: 'Naren B',
    signatory: { id: signer.id, email: signer.email, name: signer.name },
    reason: 'Supplier development — partnership and government-reseller enquiry to Spectrum '
      + 'Chemical. Asks only; claims no certification, capacity or past performance.',
    ownerUserId: signer.id,
  });

  say('');
  say(line);
  if (!prep.prepared) {
    console.error(`FAILED  ${prep.reason} — ${prep.detail || ''}`);
    process.exit(1);
  }
  say('PENDING APPROVAL CREATED — nothing has been transmitted');
  say(line);
  say(`  company          ${co.display_name || co.slug} (${co.id})`);
  say(`  objective        ${objCtx.objectiveId} (autonomy: ${objCtx.autonomyTier})`);
  say(`  run              ${runId}`);
  say(`  approval id      ${prep.approvalId}`);
  say(`  status           ${prep.status}${prep.alreadyPending ? ' (already waiting — idempotent)' : ''}`);
  say(`  recipient        ${RECIPIENT}`);
  say(`  signatory        ${signer.email}`);
  say(`  transport digest ${prep.transportDigest}`);
  say('');
  // ── THE ROUTE IS A CLICK, NOT A URL ───────────────────────────────────────
  //
  // Do NOT print https://one.playnexa.ai/#approvals. The SPA has NO hash routing: public/index.html
  // registers no `hashchange` handler and never calls navigate() from window.location, and the only
  // hash it reads at all is `accept-invite`. That link loads the dashboard and silently does
  // nothing — the worst kind of wrong, because it looks like it worked.
  //
  // So the honest instruction is the one a person can actually follow.
  say('  REVIEW AND RELEASE IT:');
  say('    1. open  https://one.playnexa.ai  and sign in');
  say("    2. click 'Approvals' in the left navigation");
  say(`    3. find approval  ${prep.approvalId}`);
  say('    4. read the frozen letter, then Approve');
  say('');
  say('  Nothing reaches Spectrum until that decision is recorded AND the release script runs.');
  say(line);
  process.exit(0);
}

main().catch((e) => { console.error(`ERROR  ${e && e.message}`); process.exit(1); });
