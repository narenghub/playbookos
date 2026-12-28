// One's dry run of a Think proposal (local, not wired). Pure: reads the stored proposal, returns what One
// WOULD create, and creates nothing. No database write, no message, no network, no model call.
//
// Rules:
//  - everything One would create is a draft or task awaiting a person's approval;
//  - anything that would act outside One, or that only a person may decide, is listed as BLOCKED and is
//    never planned as a step: sending messages, deploying, purchasing, signing, approving supplier quality,
//    regulatory decisions, payments;
//  - open points from Think are carried forward as questions for the approver, never dropped;
//  - a record that claims execution, or comes from another organisation, is refused.
'use strict';
const { decide } = require('../auth/org-pin');
const { ONE_CONSUMER, ONE_PURPOSE } = require('./think-intake');

const BLOCKED = [
  { kind: 'send-message', re: /\b(send|email|e-mail|message|notify|reply to|text)\b/i, why: 'sending anything is done by a person' },
  { kind: 'deploy', re: /\b(deploy|release to production|go live|push to prod)\b/i, why: 'deployment belongs to Studio, behind its approvals' },
  { kind: 'purchase', re: /\b(purchase|buy|order|procure|place an order)\b/i, why: 'purchasing is a person\'s decision' },
  { kind: 'payment', re: /\b(pay|payment|invoice|refund|wire|transfer funds)\b/i, why: 'payments are a person\'s decision' },
  { kind: 'sign', re: /\b(sign|signature|execute the (contract|agreement))\b/i, why: 'signing is a person\'s decision' },
  { kind: 'supplier-quality-approval', re: /\b(approve|qualify|release)\b.*\b(supplier|vendor|batch|lot|coa)\b/i, why: 'supplier quality approval is a person\'s decision' },
  { kind: 'regulatory-decision', re: /\b(regulatory|fda|ema|submission|21 cfr|gmp)\b.*\b(decide|decision|approve|submit|file)\b|\b(decide|approve|submit|file)\b.*\b(regulatory|fda|ema|submission)\b/i, why: 'regulatory decisions are a person\'s' },
];

const refuse = (reason) => ({ ok: false, reason, actionsTaken: [], executionAuthorized: false, sideEffects: 0 });

function dryRun(pin, record) {
  if (!record || record.consumer !== ONE_CONSUMER || record.purpose !== ONE_PURPOSE) return refuse('not a One operations-intake proposal');
  if (record.executionAuthorized !== false || !Array.isArray(record.actionsTaken) || record.actionsTaken.length !== 0) return refuse('a proposal that claims execution is not dry-run');
  const pinned = decide(pin, { org_id: record.tenantId });
  if (!pinned.allow) return refuse(pinned.status === 503 ? 'organisation pin not configured' : 'not this workspace\'s organisation');
  const text = String(record.decisionText || '');
  const blocked = BLOCKED.filter((b) => b.re.test(text)).map((b) => ({ kind: b.kind, why: b.why }));
  const ref = `one.proposal:${record.handoffId}`;
  const wouldCreate = [
    { type: 'task', title: 'Review the approved decision from PLAYNEXA', status: 'awaiting-approval', source: ref, assignee: 'approver' },
    ...(blocked.length ? [{ type: 'draft', title: 'Prepare the steps a person must take (blocked for One)', status: 'awaiting-approval', source: ref, steps: blocked.map((b) => b.kind) }] : []),
    ...record.unresolved.map((q, i) => ({ type: 'question', title: `Open point ${i + 1} from PLAYNEXA`, status: 'awaiting-answer', source: ref, text: q })),
  ];
  return { ok: true, handoffId: record.handoffId, wouldCreate, blocked, actionsTaken: [], executionAuthorized: false, sideEffects: 0 };
}

module.exports = { dryRun, BLOCKED };
