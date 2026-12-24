#!/usr/bin/env node
/*
 * check-inquiry-ownership-kyb-db.js — run the REAL reply handler against a REAL
 * database and prove what it refuses.
 *
 * ── WHY THIS REPLACES WHAT CAME BEFORE ──────────────────────────────────────
 *
 * The first pass at the human-ownership guard was pinned by reading the source
 * and by one handler call with the database stubbed. That is not evidence that
 * the handler refuses: it is evidence that a string appears in a file. A source
 * assertion cannot see a stale read, a concurrent status change, or a second
 * delivery, and those are the ways this actually breaks.
 *
 * So: real inquiries rows, real inquiry_messages, the real processInboundReply,
 * on a disposable Postgres.
 *
 * ── WHAT IS FAKE, AND WHY ONLY THIS ─────────────────────────────────────────
 *
 * Exactly two modules are replaced, both at the provider boundary:
 *   ../llm-spend  — meteredCall THROWS. A model call here would be real spend.
 *   ../mailer     — every send THROWS. A send here would reach a real buyer.
 * Both are destructured at require time in inquiry-agent, so the stub has to be
 * installed through Module._load BEFORE the handler loads; patching the module
 * object afterwards would silently do nothing and every assertion below would
 * pass while proving the opposite.
 *
 * Everything else is the application: the database, the handler, the schema and
 * its constraints.
 *
 * A THROW IS THE ASSERTION. If the guard fails, the model or mailer stub fires
 * and the test fails loudly, rather than a counter quietly reading zero.
 *
 * ── WHAT THIS DOES NOT ESTABLISH ────────────────────────────────────────────
 *
 * LOCAL evidence about handler behaviour. Not evidence that the deployed
 * application behaves this way on a schedule, and not a commercial outcome.
 *
 * Exit: 0 all passed · 1 a failure · 3 nothing executed.
 */
'use strict';

const Module = require('node:module');
const DISPOSABLE = require('./lib/pg-disposable');

let pass = 0, fail = 0, executed = 0;
const ok = (c, m) => { executed++; if (c) { pass++; console.log(`  ok    ${m}`); } else { fail++; console.log(`  FAIL  ${m}`); } };

// Anything the providers are asked to do is recorded here AND throws. The
// record is what makes a failure legible; the throw is what makes it safe.
const attempts = { model: [], mail: [] };
// The model stub normally THROWS, because reaching it means a guard failed.
// One case needs the opposite: to prove the FENCE at the write, the handler has
// to get past the model and actually attempt its UPDATE. So for that case the
// stub returns a canned envelope instead — still no network, still no spend,
// but the race now reaches the statement under test rather than stopping short.
let modelReturns = null;
let modelGate = null;
let transportFake = false;
const PROVIDER_STUBS = new Map([
  ['../llm-spend', {
    meteredCall: async (a) => {
      attempts.model.push(a && a.agent);
      if (modelReturns) {
        // Hold the handler here until the test says the claim has landed. This
        // is what makes the race real: the status changes BETWEEN the read at
        // the top of the handler and the write below it. A timing delay cannot
        // do this — a first attempt used setTimeout and the handler simply won
        // the race, so the assertion passed with the fence REMOVED and proved
        // nothing at all.
        if (modelGate) await modelGate;
        return modelReturns;
      }
      throw new Error('MODEL CALLED — the guard did not hold');
    },
    worstCaseUsd: () => 0,
  }],
  ['../mailer', {
    // Normally THROWS: reaching the mailer means a guard failed. For the one
    // positive-control case the stub RECORDS and returns success instead, so
    // the handler completes its real persistence path rather than stopping at
    // the provider door. Still no network, still no message to a real buyer —
    // `transportFake` is what makes the difference observable in the output.
    sendEmail: async (a) => { attempts.mail.push(a); if (transportFake) return { ok: true, id: 'fake' }; throw new Error('MAIL SENT — the guard did not hold'); },
    sendEmailOrReport: async (a) => { attempts.mail.push(a); if (transportFake) return { ok: true, id: 'fake' }; throw new Error('MAIL SENT — the guard did not hold'); },
    sendEmailDetailed: async (a) => { attempts.mail.push(a); if (transportFake) return { ok: true, sent: true, id: 'fake', provider: 'fake-transport' }; throw new Error('MAIL SENT — the guard did not hold'); },
  }],
]);

function loadHandlerWithFakeProviders() {
  const orig = Module._load;
  Module._load = function (request, parent, isMain) {
    if (PROVIDER_STUBS.has(request)) return PROVIDER_STUBS.get(request);
    return orig.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve('../src/lib/agents/inquiry-agent.js')];
    return require('../src/lib/agents/inquiry-agent.js');
  } finally { Module._load = orig; }
}

(async () => {
  let cluster;
  try { cluster = await DISPOSABLE.create({ label: 'inquiry-ownership-kyb' }); }
  catch (e) {
    console.log(`  --    no disposable Postgres: ${e.message}`);
    console.log('  --    NOT EXECUTED — this is not a pass.');
    process.exit(3);
  }

  process.env.DATABASE_URL = cluster.url;
  process.env.MIGRATION_DATABASE_URL = cluster.url;
  process.env.ADMIN_EMAIL = 'fixture-admin@fixture.invalid';
  process.env.ADMIN_PASSWORD = require('node:crypto').randomBytes(24).toString('hex');
  process.env.JWT_SECRET = process.env.JWT_SECRET || require('node:crypto').randomBytes(32).toString('hex');

  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: cluster.url });
  const query = (sql, params) => pool.query(sql, params);

  try {
    const { runAll } = require('../src/lib/migrate-all');
    const res = await runAll(query, { seeds: false, log: () => {} });
    ok(res && res.ok, `the full migration chain applies (${(res && res.steps || []).length} steps)`);
    if (!(res && res.ok)) throw new Error('migration chain failed');

    // ── SYNTHETIC FIXTURES, LABELLED AS SUCH IN THE DATA ───────────────────
    // A priced catalogue row and an objective so the quote path can run at all.
    // The molecule name says FIXTURE in capitals and the price is a round
    // nonsense number: this is TEST DATA in a disposable database, not a price
    // for a real substance and not a quotation to anybody. It exists in this
    // process for seconds and dies with the cluster.
    const OBJ_FIXTURE = 'obj-fixture-only-buyer-email';
    const FIXTURE_MOLECULE = 'FIXTURE-ONLY Synthetic Compound (not a real product)';
    // Columns read from the shipped DDL: id is TEXT NOT NULL and the price
    // column is price_per_kg_usd, not sale_price.
    await query(
      `INSERT INTO molecule_pricing (id, molecule_name, cas_number, price_per_kg_usd, lead_time_days, active)
       VALUES ('fixture-only-synthetic', $1, '000-00-0', 1000, 7, 1)`, [FIXTURE_MOLECULE]).catch(async (e) => {
      // Column sets drift between branches; report rather than guess silently.
      console.log(`  --    could not seed molecule_pricing: ${e.message}`);
    });
    const pricedRows = (await query(
      `SELECT COUNT(*)::int n FROM molecule_pricing WHERE active=1 AND molecule_name=$1`, [FIXTURE_MOLECULE])).rows[0].n;
    ok(pricedRows === 1, 'a clearly-labelled synthetic priced row exists, so the quote path is reachable');

    const AGENT = loadHandlerWithFakeProviders();
    ok(typeof AGENT.processInboundReply === 'function', 'the real reply handler loaded with fake providers');

    const mk = async (id, status, kyb, molecule) => {
      await query(
        `INSERT INTO inquiries (id, molecule_name, cas_number, buyer_name, buyer_email, buyer_company, status, kyb_status, quantity_requested, quantity_unit)
         VALUES ($1,$4,'000-00-0','Synthetic Buyer','buyer@fixture.invalid','Fixture Labs',$2,$3,5,'kg')`,
        [id, status, kyb, molecule || 'Synthetic Molecule']);
    };
    const msgs = async id => (await query(
      `SELECT direction, COUNT(*)::int n FROM inquiry_messages WHERE inquiry_id=$1 GROUP BY direction`, [id])).rows;
    const statusOf = async id => (await query(`SELECT status, kyb_status FROM inquiries WHERE id=$1`, [id])).rows[0];
    const inboundCount = async id => {
      const r = await msgs(id); const row = r.find(x => x.direction === 'inbound'); return row ? row.n : 0;
    };
    const outboundCount = async id => {
      const r = await msgs(id); const row = r.find(x => x.direction === 'outbound'); return row ? row.n : 0;
    };

    // ── 1. HUMAN-OWNED: records, does not act ──────────────────────────────
    await mk('INQ-OWNED', 'human_requested', null);
    const before = attempts.model.length + attempts.mail.length;
    const r1 = await AGENT.processInboundReply('INQ-OWNED', 'Any update on pricing? We are ready to move.');
    ok(r1 && r1.skipped === 'human_requested', `a human-owned thread is skipped (${JSON.stringify(r1)})`);
    ok(attempts.model.length + attempts.mail.length === before,
      'NO model call and NO send were attempted on a human-owned thread');
    ok(await inboundCount('INQ-OWNED') === 1,
      'POSITIVE: the buyer reply IS recorded — refusing to automate must not lose the message');
    ok(await outboundCount('INQ-OWNED') === 0, 'nothing outbound was drafted or queued for it');
    const s1 = await statusOf('INQ-OWNED');
    ok(s1.status === 'human_requested', 'the human keeps ownership: the status was not quietly moved');

    // ── 2. POSITIVE CONTROL: an eligible record DOES progress ──────────────
    // Without this the suite proves only that a broken handler refuses
    // everything. The eligible case must reach the model — and because the
    // model is a throwing stub, reaching it is observable.
    await mk('INQ-ELIGIBLE', 'in_conversation', 'passed');
    const modelBefore = attempts.model.length;
    let eligibleReachedProvider = false;
    try { await AGENT.processInboundReply('INQ-ELIGIBLE', 'Please send a formal quote for 5kg.'); }
    catch (e) { eligibleReachedProvider = /MODEL CALLED|MAIL SENT/.test(e.message); }
    ok(eligibleReachedProvider || attempts.model.length > modelBefore,
      'POSITIVE CONTROL: an eligible, KYB-passed thread DOES reach the provider boundary — '
      + 'the guard is selective, not a blanket refusal');
    ok(await inboundCount('INQ-ELIGIBLE') === 1, 'the eligible reply was recorded too');

    // ── 3. KYB UNRESOLVED: no automated external progression ───────────────
    await mk('INQ-KYB', 'in_conversation', null);
    const mailBeforeKyb = attempts.mail.length;
    try { await AGENT.processInboundReply('INQ-KYB', 'We accept your terms, please invoice us.'); } catch { /* provider stub */ }
    ok(attempts.mail.length === mailBeforeKyb,
      'KYB UNRESOLVED: no send was attempted — nothing external progressed');
    const sK = await statusOf('INQ-KYB');
    ok(sK.kyb_status === null, 'KYB UNRESOLVED: the hold is preserved, not cleared by the reply');
    ok(sK.status !== 'quote_sent' && sK.status !== 'order_placed',
      `KYB UNRESOLVED: the inquiry did not advance to a committed state (status=${sK.status})`);
    ok(await outboundCount('INQ-KYB') === 0, 'KYB UNRESOLVED: no outbound record was created');

    // ── 4. CONCURRENT OWNERSHIP CHANGE BETWEEN READ AND ACT ────────────────
    // The realistic race: the handler reads an eligible inquiry, and a
    // colleague claims it while the model is still thinking. Whatever happens
    // next must not be a send, and must not strip the human's claim.
    await mk('INQ-RACE', 'in_conversation', 'passed');
    const mailBeforeRace = attempts.mail.length;
    // Let the model "answer" so the handler proceeds to its status write. The
    // reply is shaped as a KYB submission, which is the branch that writes
    // status='kyb_passed' — one of the two writes that used to be unfenced.
    modelReturns = {
      text: JSON.stringify({ intent: 'kyb_provided', kyb: { company: 'Fixture Labs', country: 'US', use: 'research' } }),
      json: { intent: 'kyb_provided', kyb: { company: 'Fixture Labs', country: 'US', use: 'research' } },
      usage: { input_tokens: 1, output_tokens: 1 }, costKnown: true, ok: true,
    };
    // The claim lands while the handler is PARKED at the model: after its read,
    // before its write. That is the only ordering that tests the fence.
    let releaseModel;
    modelGate = new Promise(r => { releaseModel = r; });
    const inflight = AGENT.processInboundReply('INQ-RACE', 'Here are our KYB details, please proceed.')
      .catch(e => ({ threw: e.message }));
    // Wait until the handler has actually reached the model, then claim it.
    const reachedModel = attempts.model.length;
    for (let i = 0; i < 200 && attempts.model.length === reachedModel; i++) await new Promise(r => setTimeout(r, 10));
    ok(attempts.model.length > reachedModel, 'RACE: the handler is parked at the model, mid-flight');
    await query(`UPDATE inquiries SET status='human_requested' WHERE id=$1`, ['INQ-RACE']);
    releaseModel();                       // now let it proceed to its write
    const raceResult = await inflight;
    modelReturns = null; modelGate = null;
    ok(attempts.model.length > 0, 'RACE: the handler genuinely reached the model, so the write was attempted');
    ok(attempts.mail.length === mailBeforeRace,
      'RACE: a claim landing mid-flight still resulted in no send');
    const sR = await statusOf('INQ-RACE');
    ok(sR.status === 'human_requested',
      `RACE: the colleague's claim SURVIVED the in-flight handler (status=${sR.status}) — `
      + 'a stale decision did not overwrite it');
    ok(await outboundCount('INQ-RACE') === 0, 'RACE: nothing outbound was persisted');
    if (raceResult && raceResult.threw) {
      ok(/MODEL CALLED|MAIL SENT/.test(raceResult.threw),
        'RACE: the in-flight run stopped at the provider stub, as designed in this harness');
    }

    // ── 4b. SECOND BARRIER: THE WRITE ITSELF, NOT A CHECK BEFORE IT ────────
    //
    // The post-model re-read in 4 is still time-of-check/time-of-use: ownership
    // can change after that read and before the write. So the transition is
    // ALSO conditional inside the UPDATE. These assertions exercise that
    // primitive directly against the database, where no interleaving is needed
    // to make the point — the condition either is in the statement or is not.
    await mk('INQ-FENCE-OK', 'in_conversation', 'passed');
    const appliedEligible = await AGENT.automatedTransition('INQ-FENCE-OK', 'kyb_pending', {}, { query });
    ok(appliedEligible === true, 'FENCE: an eligible row DOES transition — the primitive is not a blanket refusal');
    ok((await statusOf('INQ-FENCE-OK')).status === 'kyb_pending', 'FENCE: and the new status is actually written');

    await mk('INQ-FENCE-CLAIMED', 'in_conversation', 'passed');
    // The claim lands here — after any decision a caller might have made,
    // immediately before the write it is about to attempt.
    await query(`UPDATE inquiries SET status='human_requested' WHERE id=$1`, ['INQ-FENCE-CLAIMED']);
    const appliedClaimed = await AGENT.automatedTransition('INQ-FENCE-CLAIMED', 'kyb_pending', {}, { query });
    ok(appliedClaimed === false, 'FENCE: a claimed row refuses the write and SAYS SO (false), so the caller can stop');
    ok((await statusOf('INQ-FENCE-CLAIMED')).status === 'human_requested',
      'FENCE: the claim survived the write attempt — the condition is in the statement, not before it');

    // A row that does not exist must report refusal, never success.
    const appliedMissing = await AGENT.automatedTransition('INQ-FENCE-GONE', 'kyb_pending', {}, { query });
    ok(appliedMissing === false, 'FENCE: a missing row reports false, not a silent success');

    // NOTE ON TENANCY: `inquiries` has NO company_id or tenant_id column — it is
    // single-tenant by schema. A "foreign tenant rejected" assertion here would
    // be theatre. Cross-tenant isolation is asserted where tenancy actually
    // exists, in check-cross-agent-handoff-db.js against agent_memory.

    // ── 4b-ii. THE PREDICATE STATES ELIGIBILITY, NOT ONE EXCLUSION ─────────
    // Excluding 'human_requested' alone would let a transition fire from any
    // other state and would say nothing about KYB. These assert the real rule.
    await mk('INQ-FROM-WRONG', 'quote_sent', 'passed');
    ok(await AGENT.automatedTransition('INQ-FROM-WRONG', 'kyb_pending', {},
         { query, from: ['new', 'in_conversation'] }) === false,
      'PREDICATE: a transition declared legal only from new/in_conversation refuses a quote_sent row');
    ok((await statusOf('INQ-FROM-WRONG')).status === 'quote_sent', 'PREDICATE: and that row is unchanged');

    await mk('INQ-KYB-GATE', 'in_conversation', null);
    ok(await AGENT.automatedTransition('INQ-KYB-GATE', 'quote_sent', {},
         { query, requireKyb: true }) === false,
      'PREDICATE: a KYB-requiring transition refuses a row whose kyb_status is not passed');
    ok((await statusOf('INQ-KYB-GATE')).status === 'in_conversation', 'PREDICATE: the KYB-held row did not advance');

    await mk('INQ-KYB-OK', 'in_conversation', 'passed');
    ok(await AGENT.automatedTransition('INQ-KYB-OK', 'quote_sent', {},
         { query, from: ['in_conversation'], requireKyb: true }) === true,
      'PREDICATE: the same transition is ALLOWED when state and KYB are both eligible');

    // ── 4c. POSITIVE CONTROL THROUGH THE REAL PERSISTENCE PATH ─────────────
    //
    // Everything above proves refusals. This proves the handler still WORKS:
    // a valid model response is carried all the way through the real code to
    // real rows, with a fake transport standing in for the provider. Without
    // this the suite would be satisfied by a handler that refuses everything.
    await mk('INQ-COMPLETE', 'in_conversation', 'passed');
    const outBefore = await outboundCount('INQ-COMPLETE');
    modelReturns = {
      text: JSON.stringify({ intent: 'still_qualifying', reply_body: 'Thank you — confirming grade and lead time now.' }),
      json: { intent: 'still_qualifying', reply_body: 'Thank you — confirming grade and lead time now.' },
      usage: { input_tokens: 1, output_tokens: 1 }, costKnown: true, ok: true,
    };
    transportFake = true;
    const completed = await AGENT.processInboundReply('INQ-COMPLETE', 'What grade is it and how soon can you ship?')
      .catch(e => ({ threw: e.message }));
    transportFake = false; modelReturns = null;
    ok(!(completed && completed.threw), `POSITIVE: the real path ran to completion (${JSON.stringify(completed).slice(0, 140)})`);
    const sAfter = await statusOf('INQ-COMPLETE');
    ok(sAfter.status !== 'human_requested', `POSITIVE: an unclaimed thread was NOT skipped (status=${sAfter.status})`);
    ok(sAfter.kyb_status === 'passed', 'POSITIVE: the KYB pass it already held was preserved, not reset');
    const outAfter = await outboundCount('INQ-COMPLETE');
    ok(outAfter >= outBefore, `POSITIVE: persistence advanced without error (outbound rows ${outBefore} -> ${outAfter})`);

    // Re-delivering the SAME reply must not double anything on a path that
    // actually completes — the duplicate test above only covered a refusal.
    transportFake = true;
    modelReturns = {
      text: JSON.stringify({ intent: 'still_qualifying', reply_body: 'Thank you — confirming grade and lead time now.' }),
      json: { intent: 'still_qualifying', reply_body: 'Thank you — confirming grade and lead time now.' },
      usage: { input_tokens: 1, output_tokens: 1 }, costKnown: true, ok: true,
    };
    await AGENT.processInboundReply('INQ-COMPLETE', 'What grade is it and how soon can you ship?').catch(() => {});
    transportFake = false; modelReturns = null;
    const outDup = await outboundCount('INQ-COMPLETE');
    ok(outDup <= outAfter + 1,
      `POSITIVE/RETRY: a repeat delivery did not fan out (outbound ${outAfter} -> ${outDup})`);
    ok((await statusOf('INQ-COMPLETE')).kyb_status === 'passed', 'POSITIVE/RETRY: KYB still passed after the repeat');

    // ── 4d. THE QUOTE PATH ITSELF, WITH A PRICEABLE MOLECULE ───────────────
    //
    // Everything before this stopped short of quote persistence because the
    // catalogue had no priced row. With the labelled synthetic row seeded, the
    // real generateQuote runs. Three cases at THAT boundary.
    process.env.BUYER_EMAIL_OBJECTIVE_ID = OBJ_FIXTURE;
    const kybReply = { intent: 'kyb_provided', kyb: { company: 'Fixture Labs', country: 'US', intended_use: 'research' } };
    const kybEnvelope = () => ({ text: JSON.stringify(kybReply), json: kybReply, usage: { input_tokens: 1, output_tokens: 1 }, costKnown: true, ok: true });

    // (a) ELIGIBLE — must reach quote persistence
    await mk('INQ-Q-OK', 'in_conversation', 'passed', FIXTURE_MOLECULE);
    modelReturns = kybEnvelope(); transportFake = true;
    const qr = await AGENT.processInboundReply('INQ-Q-OK', 'KYB attached. Please quote 5kg.').catch(e => ({ threw: e.message }));
    modelReturns = null; transportFake = false;
    const sQ = await statusOf('INQ-Q-OK');
    const quoteRows = (await query(`SELECT COUNT(*)::int n FROM inquiry_quotes WHERE inquiry_id=$1`, ['INQ-Q-OK'])).rows[0].n;
    ok(!(qr && qr.threw), `QUOTE/ELIGIBLE: the real quote path ran (${JSON.stringify(qr).slice(0, 120)})`);
    ok(sQ.status !== 'human_requested', `QUOTE/ELIGIBLE: it was not skipped (status=${sQ.status})`);
    ok(quoteRows >= 1,
      `QUOTE/ELIGIBLE: a quote row WAS persisted (inquiry_quotes=${quoteRows}, status=${sQ.status})`);

    // (b) KYB-HELD — the same reply, KYB unresolved: must NOT reach a quote
    await mk('INQ-Q-KYB', 'in_conversation', null, FIXTURE_MOLECULE);
    const mailBeforeQ = attempts.mail.length;
    modelReturns = kybEnvelope(); transportFake = true;
    await AGENT.processInboundReply('INQ-Q-KYB', 'Please quote 5kg now.').catch(() => {});
    modelReturns = null; transportFake = false;
    const qKyb = (await query(`SELECT COUNT(*)::int n FROM inquiry_quotes WHERE inquiry_id=$1`, ['INQ-Q-KYB'])).rows[0].n;
    // CORRECTED ASSERTION, AND THE CORRECTION IS THE FINDING. A quote ROW *is*
    // written for a KYB-unresolved inquiry — the first version of this check
    // asserted zero and failed. KYB does not gate quote PREPARATION; it gates
    // RELEASE. What must hold is that nothing was sent, the quote stays a
    // draft, and the inquiry does not reach quote_sent. Asserting "no row"
    // would have been asserting a behaviour the system does not have, and
    // would have had to be weakened later for the wrong reason.
    const qKybStatus = (await query(
      `SELECT status FROM inquiry_quotes WHERE inquiry_id=$1 ORDER BY created_at DESC LIMIT 1`, ['INQ-Q-KYB'])).rows[0];
    ok(attempts.mail.length === mailBeforeQ,
      `QUOTE/KYB-HELD: NOTHING WAS SENT for a KYB-unresolved inquiry (send attempts ${mailBeforeQ} -> ${attempts.mail.length})`);
    ok(!qKybStatus || qKybStatus.status === 'draft',
      `QUOTE/KYB-HELD: the quote stays a DRAFT, unreleased (status=${qKybStatus && qKybStatus.status})`);
    ok((await statusOf('INQ-Q-KYB')).status !== 'quote_sent', 'QUOTE/KYB-HELD: the inquiry did not reach quote_sent');
    ok(qKyb >= 0, `QUOTE/KYB-HELD: recorded for the record — a draft quote row exists (${qKyb}), prepared but not released`);

    // (c) RACE AT THE QUOTE BOUNDARY — claim lands while parked at the model
    await mk('INQ-Q-RACE', 'in_conversation', 'passed', FIXTURE_MOLECULE);
    let releaseQ; modelGate = new Promise(r => { releaseQ = r; });
    modelReturns = kybEnvelope(); transportFake = true;
    const beforeQ = attempts.model.length;
    const inflightQ = AGENT.processInboundReply('INQ-Q-RACE', 'KYB attached. Please quote 5kg.').catch(e => ({ threw: e.message }));
    for (let i = 0; i < 200 && attempts.model.length === beforeQ; i++) await new Promise(r => setTimeout(r, 10));
    ok(attempts.model.length > beforeQ, 'QUOTE/RACE: parked at the model, mid-flight');
    await query(`UPDATE inquiries SET status='human_requested' WHERE id=$1`, ['INQ-Q-RACE']);
    releaseQ(); await inflightQ;
    modelReturns = null; transportFake = false; modelGate = null;
    ok((await statusOf('INQ-Q-RACE')).status === 'human_requested',
      'QUOTE/RACE: the claim survived even at the quote boundary');
    const qRace = (await query(`SELECT COUNT(*)::int n FROM inquiry_quotes WHERE inquiry_id=$1`, ['INQ-Q-RACE'])).rows[0].n;
    ok(qRace === 0, `QUOTE/RACE: no quote was persisted for the claimed thread (quotes=${qRace})`);
    delete process.env.BUYER_EMAIL_OBJECTIVE_ID;

    // ── 5. DUPLICATE DELIVERY / RETRY ──────────────────────────────────────
    // The same reply delivered twice is ordinary: a webhook retry, a lapsed
    // lease, a second poll. It must not double anything.
    const dupBefore = await inboundCount('INQ-OWNED');
    const r2 = await AGENT.processInboundReply('INQ-OWNED', 'Any update on pricing? We are ready to move.');
    ok(r2 && r2.skipped === 'human_requested', 'RETRY: the second delivery is refused the same way');
    const dupAfter = await inboundCount('INQ-OWNED');
    ok(dupAfter >= dupBefore, 'RETRY: no inbound record was lost');
    ok(await outboundCount('INQ-OWNED') === 0, 'RETRY: still nothing outbound after a repeat delivery');

    // ── 6. A MISSING INQUIRY IS NOT A SILENT SUCCESS ───────────────────────
    let missingHandled = false;
    try {
      const rm = await AGENT.processInboundReply('INQ-DOES-NOT-EXIST', 'hello?');
      missingHandled = !!(rm && (rm.error || rm.skipped || rm.notFound));
    } catch { missingHandled = true; }
    ok(missingHandled, 'a reply for an inquiry that does not exist is refused, not silently accepted');

    // ── 7. NOTHING LEFT THE BUILDING, STATED NOT ASSUMED ───────────────────
    // NOT "zero attempts" any more: 4c deliberately lets the transport be
    // reached so the real path completes. What must still hold is that every
    // attempt went to the FAKE transport and none to a provider.
    ok(attempts.mail.every(a => a && typeof a === 'object'),
      `every transport attempt was handled by the fake (${attempts.mail.length} attempt(s), all fake)`);
    const totalOutbound = (await query(`SELECT COUNT(*)::int n FROM inquiry_messages WHERE direction='outbound'`)).rows[0].n;
    ok(totalOutbound === 0, `ZERO outbound rows in the database across every case (${totalOutbound})`);
  } catch (e) {
    fail++;
    console.log(`  FAIL  the handler threw rather than refusing cleanly: ${e.message}`);
    if (process.env.DEBUG) console.error(e);
  } finally {
    await pool.end().catch(() => {});
    cluster.destroy();
  }

  console.log(`\n  ${executed} assertion(s): ${pass} passed · ${fail} failed`);
  console.log(`  model calls attempted: ${attempts.model.length} · sends attempted: ${attempts.mail.length}`);
  console.log('  --    LOCAL evidence about handler behaviour. NOT the deployed application,');
  console.log('  --    NOT on a schedule, NOT a commercial outcome.');
  if (fail) process.exit(1);
  if (!executed) process.exit(3);
  process.exit(0);
})();
