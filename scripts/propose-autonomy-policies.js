#!/usr/bin/env node
// ── PROPOSE THE FIRST AUTONOMOUS OPERATING POLICIES ──────────────────────────
//
//   railway ssh --service playbookos 'node /app/scripts/propose-autonomy-policies.js'
//
// `--service playbookos` IS NOT OPTIONAL — the CLI's linked service is Postgres, where there is no
// node and no /app, and the error reads like a broken deploy and is nothing of the kind.
//
// ── WHAT THIS DOES, AND WHAT IT DELIBERATELY CANNOT DO ───────────────────────
//
// Founder directive 2026-12-09 §5 asks for founder-enactable operating policies in a conservative
// initial configuration. This script:
//
//   1. PROPOSES each policy from data/autonomy-policies-initial.json. A proposed policy is inert:
//      withinBounds() refuses a non-active policy on its first line.
//   2. PREPARES the enactment approval for each — an approval of kind `autonomy.policy.enact`
//      whose frozen payload carries the policy id and the sha256 of its exact terms. That is what
//      §2's "explicitly bound to that exact policy and its immutable terms" requires, and it means
//      enacting autonomy is itself an approved action.
//
// IT NEVER ENACTS. Enactment records a human's decision, and recording the founder's decision from
// a script I run would be impersonating it — the standing instruction is to "use the authorized
// application workflow instead". So the founder approves in the app, and then either the app or
// `--enact`, RUN BY HIM, turns the approval into an active policy.
//
// Nothing here sends anything, to anybody, under any flag.
//
// ── FLAGS ────────────────────────────────────────────────────────────────────
//
//   (none)              dry run. Prints exactly what would be written and writes nothing.
//   --apply             propose the policies and prepare their enactment approvals.
//   --migrate           create the three policy tables first. ADDITIVE ONLY (CREATE TABLE IF NOT
//                       EXISTS, one trigger). A production migration is separately authorized
//                       work, so this is an explicit flag and never implied by --apply.
//   --enact --actor ID  FOR THE FOUNDER. Enacts every proposed policy whose enactment approval is
//                       already approved, recording ID as the enacting human. Refuses anything
//                       whose approval is missing, pending, of the wrong kind, or bound to
//                       different terms.
//   --company SLUG      default: abiozen
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { query } = require('../src/lib/db');
// run-ledger exports a FACTORY, not the methods. `require(...).createRun` is undefined, which
// fails at the first call with a message that looks like a missing dependency rather than a
// construction mistake. Every real caller does it this way.
const LEDGER_RUNS = require('../src/lib/run-ledger').ledger({ query });
const { resolveCompanyContext } = require('../src/lib/office/context');
const approval = require('../src/lib/office/approval');
const policyApi = require('../src/lib/office/autonomy-policy');

const ARGV = process.argv.slice(2);
const has = (f) => ARGV.includes(f);
const val = (f, d) => { const i = ARGV.indexOf(f); return i >= 0 && ARGV[i + 1] ? ARGV[i + 1] : d; };

const APPLY = has('--apply');
const MIGRATE = has('--migrate');
const ENACT = has('--enact');
const ACTOR = val('--actor', null);
const SLUG = val('--company', 'abiozen');
const OBJECTIVE = val('--objective', process.env.BUYER_EMAIL_OBJECTIVE_ID || null);

// --file NAME reads another file in data/ (for example supervised-replies-policy.json).
const DATA = path.join(__dirname, '..', 'data', path.basename(val('--file', 'autonomy-policies-initial.json')));

const say = (m) => console.log(m);
let problems = 0;
const refuse = (m) => { problems++; console.error(`REFUSED  ${m}`); };

// A policy that authorizes sending must name the domains it may send to. An empty allowlist makes
// `withinBounds` refuse everything, which looks identical to a policy nobody needed — so this
// script refuses to propose it rather than creating a policy that silently does nothing.
function sendingWithoutRecipients(p) {
  const kinds = p.terms.actionKinds || [];
  if (!kinds.includes('email.send') && !kinds.includes('whatsapp.send')) return false;
  const dom = (p.terms.bounds || {}).recipient_domains;
  // Who may be written to is also stated by 'confirmed_correspondent': only somebody who wrote to us.
  if ((p.terms.bounds || {}).recipient_rule === 'confirmed_correspondent') return false;
  return !Array.isArray(dom) || dom.length === 0;
}

async function main() {
  const doc = JSON.parse(fs.readFileSync(DATA, 'utf8'));
  const all = doc.policies || [];

  const co = (await query(
    `SELECT id, slug, display_name FROM companies WHERE slug = $1 OR display_name ILIKE $2 LIMIT 1`,
    [SLUG, `%${SLUG}%`]
  )).rows[0];
  if (!co) { refuse(`no company matches "${SLUG}" — a policy must belong to a real company`); return; }

  say('');
  say(`company   ${co.display_name || co.slug} (${co.id})`);
  say(`source    ${path.relative(path.join(__dirname, '..'), DATA)}`);
  say(`mode      ${ENACT ? 'ENACT' : APPLY ? 'APPLY' : 'DRY RUN — nothing will be written'}`);
  say('');

  if (MIGRATE) {
    if (!APPLY && !ENACT) { refuse('--migrate needs --apply or --enact: it is not a dry-run action'); return; }
    const r = await policyApi.migrateAutonomyPolicy({ query });
    say(`migrated  ${r.statements} additive statement(s)`);
    say('');
  }

  // ── which policies can honestly be proposed ────────────────────────────────
  const ready = [];
  for (const p of all) {
    if (sendingWithoutRecipients(p)) {
      say(`HOLD      ${p.id} (${p.letter}. ${p.title})`);
      say('            authorizes sending but names no recipient domains. Supply the qualified');
      say('            supplier domains in data/autonomy-policies-initial.json first — an empty');
      say('            allowlist would refuse every action while looking like an active policy.');
      continue;
    }
    // ── MANDATORY COMMERCIAL LIMITS ──────────────────────────────────────────
    //
    // Judged by the SAME function the authorization path uses
    // (autonomy-policy.missingCommercialLimits), so this script cannot propose a policy that would
    // then refuse every action for being incomplete. One definition, enforced here and at
    // authorization; a second copy of the rule is a second thing to drift.
    //
    // Held rather than refused outright: the policy is a draft in a config file, and naming what is
    // missing is more use than a non-zero exit.
    // ── A POLICY MAY NOT PROMISE MORE SPEND THAN THE ENVIRONMENT PERMITS ────
    //
    // Every policy in this file declared max_ai_spend_usd_per_day: 20 against a production aggregate
    // ceiling of $18/day. Not a safety hole — aiSpendGate enforces BOTH and the tighter one binds —
    // but a stated allowance above the environment's own is a number that becomes real the moment
    // the aggregate ceiling is raised, and until then it misdescribes what the policy can do.
    //
    // Read from the environment rather than hard-coded, so staging's $2 governs staging. Unset is
    // not treated as unlimited: poolCapState already refuses every metered call in a deployed
    // environment with no ceiling, so there is nothing to compare against and nothing to hold.
    // Number('') is 0, NOT NaN — so an unset ceiling read as zero and would have held every policy
    // in the file. Caught by probing the comparison before trusting it.
    const aggRaw = process.env.LLM_AGGREGATE_DAILY_CAP_USD;
    const aggregate = (aggRaw === undefined || aggRaw === null || String(aggRaw).trim() === '')
      ? NaN : Number(aggRaw);
    const declared = Number((p.terms.bounds || {}).max_ai_spend_usd_per_day);
    if (Number.isFinite(aggregate) && Number.isFinite(declared) && declared > aggregate) {
      // REPORTED, NOT HELD. The $20/day per-policy figure is the founder's own Phase B number,
      // recorded in _founder_phase_b_limits and asserted by autonomy-policies-config.test.js; the
      // $18/day aggregate came later. Holding every policy against a figure he set would block the
      // flow over a reconciliation that is his to make, and the aggregate gate binds first in any
      // case — so the policy simply cannot reach its own number. Said plainly, once, per policy.
      say(`NOTE      ${p.id} declares $${declared}/day AI spend; this environment's aggregate`);
      say(`            ceiling is $${aggregate}/day, so the aggregate binds first and the policy`);
      say('            cannot reach its own figure. Both numbers are the founder\'s, set at'); 
      say('            different times — reconciling them is his decision.');
    }

    const incomplete = policyApi.missingCommercialLimits({ ...p.terms, expires_at: p.terms.expiresAt || p.terms.expires_at });
    if (incomplete.length) {
      say(`HOLD      ${p.id} (${p.letter}. ${p.title})`);
      say(`            missing mandatory limits: ${incomplete.join(', ')}`);
      say('            An unbounded policy authorizes nothing — authorization refuses it by name.');
      say('            Supply these in data/autonomy-policies-initial.json; there is no default.');
      continue;
    }
    ready.push(p);
  }
  for (const b of doc.blocked_pending_capability || []) {
    say(`BLOCKED   ${b.letter}. ${b.title}`);
    say(`            ${b.why_not_proposed.split('. ')[0]}.`);
  }
  say('');
  if (!ready.length) { say('Nothing is ready to propose.'); return; }

  // ── the run that owns these proposals ──────────────────────────────────────
  const intentKey = `autonomy-policy-proposal:${crypto.createHash('sha256')
    .update(JSON.stringify(ready.map((p) => [p.id, policyApi.termsDigest(policyApi.termsOf(p.terms))])))
    .digest('hex').slice(0, 16)}`;

  if (!APPLY && !ENACT) {
    for (const p of ready) {
      const terms = policyApi.termsOf(p.terms);
      say(`WOULD PROPOSE  ${p.id}  (${p.letter}. ${p.title})`);
      say(`                 kinds   ${terms.action_kinds.join(', ')}`);
      say(`                 agents  ${terms.agents ? terms.agents.join(', ') : '(any)'}`);
      say(`                 expires ${terms.expires_at || '(never)'}`);
      say(`                 bounds  ${JSON.stringify(terms.bounds)}`);
      say(`                 digest  ${policyApi.termsDigest(terms)}`);
    }
    say('');
    say(`intent key     ${intentKey}`);
    say('');
    say('Re-run with --apply to propose these and prepare their enactment approvals.');
    say('Nothing was written.');
    return;
  }

  if (!OBJECTIVE) { refuse('--objective <id> is required (or BUYER_EMAIL_OBJECTIVE_ID): the proposal must belong to an objective'); return; }
  const created = await LEDGER_RUNS.createRun({
    trigger: 'manual',
    triggerDetail: 'founder directive 2026-12-09 §5 — first autonomous operating policies',
    workflow: 'policy-authorization',
    agent: 'autonomy-policy',
    product: 'office',
    companyId: co.id,
    // A run names its company AND its objective or neither (fk_agent_runs_objective_company). Without this
    // the insert is refused and no policy could be proposed at all.
    objectiveId: OBJECTIVE,
    intentKey,
    attempt: 1,
  });
  const runId = created.runId;
  const ctx = await resolveCompanyContext({ runId });
  say(`run       ${runId}`);
  say('');

  // ── ENACT: the founder's path ──────────────────────────────────────────────
  if (ENACT) {
    if (!ACTOR) { refuse('--enact requires --actor <userId>: an enacted policy must name the human whose authority it runs on'); return; }
    for (const p of all) {
      const apId = `ap-enact-${p.id}`;
      const r = await policyApi.enactPolicy(ctx, { policyId: p.id, approvalId: apId, actorUserId: ACTOR }, { query });
      if (r.enacted) say(`ENACTED   ${p.id}  v${r.version}  terms ${r.termsDigest.slice(0, 12)}…`);
      else say(`held      ${p.id}  — ${r.reason}${r.detail ? ` (${r.detail})` : ''}`);
    }
    say('');
    say('Every enacted policy can be withdrawn at any time with revokePolicy(), and halted');
    say('immediately with `stop agent=autonomy-policy`.');
    return;
  }

  // ── APPLY: propose, and prepare the enactment approvals ────────────────────
  for (const p of ready) {
    const terms = policyApi.termsOf(p.terms);
    const digest = policyApi.termsDigest(terms);

    let prop;
    try {
      prop = await policyApi.proposePolicy(ctx, {
        id: p.id,
        actionKinds: p.terms.actionKinds,
        agents: p.terms.agents || null,
        bounds: p.terms.bounds || {},
        expiresAt: p.terms.expiresAt || null,
        version: 1,
        reason: p.reason,
        proposedBy: 'script:propose-autonomy-policies',
      }, { query });
    } catch (e) {
      refuse(`${p.id} was not proposed: ${e.message}`);
      continue;
    }
    if (!prop.created) {
      say(`exists    ${p.id} (already proposed; terms digest ${prop.termsDigest.slice(0, 12)}…)`);
    } else {
      say(`PROPOSED  ${p.id}  (${p.letter}. ${p.title})  digest ${digest.slice(0, 12)}…`);
    }

    // The enactment approval. Its payload is frozen on creation, so the digest the founder
    // approves is the digest enactPolicy will demand.
    const prep = await approval.prepare(ctx, {
      id: `ap-enact-${p.id}`,
      actionKind: policyApi.ENACT_ACTION_KIND,
      actionPayload: {
        policy_id: p.id,
        terms_digest: digest,
        title: `${p.letter}. ${p.title}`,
        action_kinds: terms.action_kinds,
        agents: terms.agents,
        bounds: terms.bounds,
        expires_at: terms.expires_at,
        governance: p.governance || null,
      },
      reason: `Enact autonomy policy ${p.id} — ${p.title}. ${p.reason} `
        + `Approving this authorizes the office to take these actions without a per-item approval, `
        + `within these terms, until ${terms.expires_at || 'revoked'}. It can be revoked at any time.`,
    }, { query });
    say(`            enactment approval ${prep.approvalId} (${prep.status})`);
  }

  say('');
  say('WHAT HAPPENS NEXT');
  say('  1. Each policy is PROPOSED and therefore inert. Nothing is authorized yet.');
  say('  2. Review and approve the `autonomy.policy.enact` approvals in the app. The approval');
  say('     text states the exact terms, and the payload is frozen — so the terms you read are');
  say('     the terms that get enforced.');
  say('  3. Then enact, either from the app or by running this script yourself with');
  say('     --enact --actor <your user id>. I do not run that step: recording your decision');
  say('     from my side would be impersonating it.');
  say('');
  say('At any point: revokePolicy() withdraws one, and `stop agent=autonomy-policy` halts every');
  say('policy decision immediately without a deploy.');
}

main()
  .then(() => process.exit(problems ? 1 : 0))
  .catch((e) => { console.error(`FAILED  ${e.message}`); process.exit(1); });
