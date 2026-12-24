// ── WHO IS HANDLING THIS CONVERSATION, WHO WAS TOLD, AND WHAT WAS SAID ───────
//
// Founder, 23 Dec 2026: every incoming and outgoing communication is recorded, visible to the
// responsible person and announced to them by email; authorized employees can take over or stop a
// conversation immediately; agents never act on payment instructions received in a message.
//
// This adds no sender and no scheduler. It is read by the existing executor (office/execute.js)
// immediately before a letter leaves, and by the inquiry agent before it prepares one.
//
//   handling = 'agent'    the agent may prepare; approved templates may go under a standing policy
//              'person'   an employee has it: the agent records and announces, and writes nothing
//              'stopped'  nothing goes to this contact, whoever approved it
'use strict';

const crypto = require('crypto');

const AGENT_HANDLES = 'agent';
const lazy = (deps) => (deps && deps.query) || require('../db').query;

const DDL = [
  `ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS handling TEXT NOT NULL DEFAULT 'agent'`,
  `ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS handling_by TEXT`,
  `ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS handling_at TIMESTAMPTZ`,
  `ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS handling_reason TEXT`,
  // Set only when the address itself has written to us and the mail was authenticated. An address typed
  // into a web form proves nothing about who owns it.
  `ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS email_confirmed_at TIMESTAMPTZ`,
  `ALTER TABLE inquiries DROP CONSTRAINT IF EXISTS inquiries_handling_check`,
  `ALTER TABLE inquiries ADD CONSTRAINT inquiries_handling_check CHECK (handling IN ('agent','person','stopped'))`,
  `CREATE TABLE IF NOT EXISTS communication_events (
     id             TEXT PRIMARY KEY,
     at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     inquiry_id     TEXT,
     direction      TEXT NOT NULL CHECK (direction IN ('in','out','control')),
     kind           TEXT NOT NULL,
     counterparty   TEXT,
     subject        TEXT,
     excerpt        TEXT,
     approval_id    TEXT,
     automatic      BOOLEAN NOT NULL DEFAULT FALSE,
     actor          TEXT NOT NULL,
     source_ref     TEXT,
     responsible    TEXT,
     notify_status  TEXT NOT NULL DEFAULT 'pending',
     notified_at    TIMESTAMPTZ,
     notify_attempts INT NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_communication_events_inquiry ON communication_events (inquiry_id, at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_communication_events_unsent ON communication_events (at) WHERE notify_status IN ('pending','failed')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_communication_events_source ON communication_events (kind, source_ref) WHERE source_ref IS NOT NULL`,
  `CREATE OR REPLACE FUNCTION communication_events_append_only() RETURNS trigger AS $fn$
   BEGIN
     IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'communication_events is append-only'; END IF;
     IF (NEW.id, NEW.at, NEW.inquiry_id, NEW.direction, NEW.kind, NEW.counterparty, NEW.subject, NEW.excerpt,
         NEW.approval_id, NEW.automatic, NEW.actor, NEW.source_ref) IS DISTINCT FROM
        (OLD.id, OLD.at, OLD.inquiry_id, OLD.direction, OLD.kind, OLD.counterparty, OLD.subject, OLD.excerpt,
         OLD.approval_id, OLD.automatic, OLD.actor, OLD.source_ref) THEN
       RAISE EXCEPTION 'a recorded communication cannot be changed';
     END IF;
     RETURN NEW;
   END; $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS trg_communication_events_append_only ON communication_events`,
  `CREATE TRIGGER trg_communication_events_append_only BEFORE UPDATE OR DELETE ON communication_events
     FOR EACH ROW EXECUTE FUNCTION communication_events_append_only()`,
];
async function migrate(query) { for (const s of DDL) await query(s); return { statements: DDL.length }; }

// ── WHAT A MESSAGE MAY NOT MAKE US DO ────────────────────────────────────────
//
// Deliberately broad. A false alarm costs a colleague a minute; a miss could cost a payment.
const PAYMENT_INSTRUCTION = new RegExp([
  '\\b(?:bank|account|beneficiary|remittance|payment|billing)\\s+(?:account\\s+)?(?:details?|information|instructions?|number|name)\\b',
  '\\b(?:new|updated|changed?|different|revised)\\s+(?:bank|account|beneficiary|iban)\\b',
  '\\b(?:iban|swift|bic|routing\\s+number|sort\\s+code|aba\\s+number|ifsc)\\b',
  '\\bwire\\s+(?:transfer|the|to|payment)\\b', '\\b(?:bitcoin|btc|usdt|crypto\\w*|gift\\s+cards?|western\\s+union|moneygram)\\b',
  '\\b(?:pay|payment)\\s+(?:link|portal|here|now)\\b', '\\brefund\\s+(?:to|the|via)\\b',
  '\\b(?:paypal\\.me|paypal\\.com|buy\\.stripe\\.com|checkout\\.stripe\\.com|venmo|zelle|cash\\s?app)\\b',
].join('|'), 'i');
const CREDENTIAL_REQUEST = /\b(?:passwords?|passcode|one[- ]time (?:code|password)|otp|verification code|2fa|api key|access token|secret key|login (?:details|credentials)|log ?in credentials)\b/i;
const OPT_OUT = /\b(?:unsubscribe|stop (?:emailing|contacting|writing to|messaging) (?:me|us)|do not (?:contact|email|write to) (?:me|us)|remove (?:me|us) from)\b/i;
const WANTS_PERSON = /^\s*(?:subject:[^\n]*\n+)?\s*person\b|\b(?:speak|talk|write) (?:to|with) (?:a |an )?(?:person|human|colleague|someone)\b/i;

/** Only the words the sender added: quoted history would repeat our own footer back to us. */
function newWords(text) {
  const lines = String(text || '').split(/\r?\n/);
  const cut = lines.findIndex((l) => /^\s*(?:>|on .+ wrote:|-{2,}\s*original message|from:\s.+@)/i.test(l));
  return (cut >= 0 ? lines.slice(0, cut) : lines).join('\n');
}
function inboundAlarm(text) {
  // The payment check reads EVERYTHING, quoted text included. The two others read only new words.
  const all = String(text || ''); const fresh = newWords(all);
  let m = all.match(PAYMENT_INSTRUCTION);
  if (m) return { kind: 'payment_instruction', handling: 'person', urgent: true, matched: m[0] };
  m = all.match(CREDENTIAL_REQUEST);
  if (m) return { kind: 'credential_request', handling: 'person', urgent: true, matched: m[0] };
  m = fresh.match(OPT_OUT);
  if (m) return { kind: 'opt_out', handling: 'stopped', urgent: false, matched: m[0] };
  m = fresh.match(WANTS_PERSON);
  if (m) return { kind: 'asked_for_person', handling: 'person', urgent: false, matched: m[0].trim() };
  return null;
}

/** Why an agent's letter may not even be prepared, or null. `allowUrl` is the one link our own code made. */
function outboundViolation(body, { ctaUrl = null, allowUrl = null } = {}) {
  const text = String(body || '');
  if (/\b(?:iban|swift(?:\s+code)?|bic|routing\s+(?:number|no)|sort\s+code|ifsc|account\s+(?:number|no\.?))\b/i.test(text)) return 'bank_details';
  if (/\b(?:password|passcode|api key|access token|secret key)\b/i.test(text)) return 'credentials';
  const urls = [...text.matchAll(/https?:\/\/[^\s)>\]]+|www\.[^\s)>\]]+/gi)].map((m) => m[0]);
  if (ctaUrl && !/^mailto:sales@abiozen\.com$/i.test(ctaUrl)) urls.push(ctaUrl);
  const bad = urls.find((u) => u !== allowUrl && !/^(?:https?:\/\/)?(?:www\.)?abiozen\.com(?:[/?#]|$)/i.test(u));
  return bad ? 'unapproved_link' : null;
}

// ── STATE ────────────────────────────────────────────────────────────────────
/** An enquiry the agent already handed back counts as a person's until somebody returns it. */
const effective = (row) => (row.handling === 'agent' && row.status === 'human_requested' ? 'person' : row.handling || 'agent');

async function stateOf(inquiryId, deps = {}) {
  const r = (await lazy(deps)(`SELECT id, status, handling, handling_by, handling_at, handling_reason, email_confirmed_at,
      buyer_email, buyer_name, buyer_company, assigned_to_user_id FROM inquiries WHERE id=$1`, [inquiryId])).rows[0];
  return r ? { ...r, handling: effective(r) } : null;
}

const ACTIONS = Object.freeze({ take_over: 'person', stop: 'stopped', return_to_agent: AGENT_HANDLES });
async function setHandling(inquiryId, { action, by, userId = null, reason = null }, deps = {}) {
  const to = ACTIONS[action];
  if (!to) return { ok: false, status: 400, error: `action must be one of ${Object.keys(ACTIONS).join(', ')}` };
  if (!by) return { ok: false, status: 400, error: 'a named person is required' };
  const why = String(reason || '').trim().slice(0, 300) || null;
  if (action !== 'take_over' && !why) return { ok: false, status: 400, error: 'a reason is required' };
  const before = await stateOf(inquiryId, deps);
  if (!before) return { ok: false, status: 404, error: 'inquiry not found' };
  await lazy(deps)(`UPDATE inquiries SET handling=$2, handling_by=$3, handling_at=NOW(), handling_reason=$4,
      assigned_to_user_id=CASE WHEN $2='person' AND $5::text IS NOT NULL THEN $5 ELSE assigned_to_user_id END,
      status=CASE WHEN $2='agent' AND status='human_requested' THEN 'in_conversation' ELSE status END, updated_at=NOW()
    WHERE id=$1`, [inquiryId, to, by, why, userId]);
  await record({ inquiryId, direction: 'control', kind: action, actor: by, counterparty: before.buyer_email,
    excerpt: `${before.handling} -> ${to}${why ? `: ${why}` : ''}` }, deps);
  return { ok: true, handling: to, was: before.handling };
}

// ── MAY THIS LETTER LEAVE NOW? ───────────────────────────────────────────────
const MAX_AUTOMATIC_PER_DAY = 3; const MAX_AUTOMATIC_TOTAL = 8;
const byPolicy = (resolvedBy) => /^policy:/.test(String(resolvedBy || ''));

async function sendDecision({ inquiryId, resolvedBy }, deps = {}) {
  const automatic = byPolicy(resolvedBy);
  let s;
  try { s = inquiryId ? await stateOf(inquiryId, deps) : null; } catch (e) {
    return { ok: false, automatic, reason: 'conversation_state_unreadable', detail: e.message };
  }
  if (!s) return automatic ? { ok: false, automatic, reason: 'no_such_conversation' } : { ok: true, automatic };
  if (s.handling === 'stopped') return { ok: false, automatic, reason: 'conversation_stopped', detail: s.handling_reason };
  if (!automatic) return { ok: true, automatic };
  if (s.handling !== 'agent') return { ok: false, automatic, reason: 'handled_by_a_person', detail: s.handling_by };
  if (!s.email_confirmed_at) return { ok: false, automatic, reason: 'address_not_confirmed' };
  try {
    const n = (await lazy(deps)(`SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE at > NOW() - INTERVAL '24 hours')::int AS "day"
        FROM communication_events WHERE inquiry_id=$1 AND automatic AND kind IN ('sent','send_unknown')`, [inquiryId])).rows[0];
    if (n.day >= MAX_AUTOMATIC_PER_DAY) return { ok: false, automatic, reason: 'conversation_daily_limit' };
    if (n.total >= MAX_AUTOMATIC_TOTAL) return { ok: false, automatic, reason: 'conversation_total_limit' };
  } catch (e) { return { ok: false, automatic, reason: 'conversation_state_unreadable', detail: e.message }; }
  return { ok: true, automatic };
}

// ── RECORD, THEN TELL THE RESPONSIBLE PERSON ─────────────────────────────────
const LABEL = Object.freeze({
  received: 'New message received', enquiry: 'New enquiry', prepared: 'Letter waiting for your approval', sent: 'Message sent',
  sent_by_person: 'A colleague replied from the mailbox', send_failed: 'Message NOT sent', send_unknown: 'Message may or may not have been sent',
  held: 'Automatic message held for a person', take_over: 'A colleague took over', stop: 'Conversation stopped',
  return_to_agent: 'Returned to the agent', payment_instruction: 'PAYMENT INSTRUCTION RECEIVED: do not act on it',
  credential_request: 'SOMEONE ASKED FOR A PASSWORD OR CODE: do not answer', opt_out: 'Contact asked us to stop writing',
  asked_for_person: 'Contact asked for a person', auto_reply: 'Automatic reply received', supplier_message: 'Supplier message received',
});
const URGENT = new Set(['payment_instruction', 'credential_request', 'send_failed', 'send_unknown']);

async function responsibleFor(inquiryId, kind, deps = {}) {
  const q = lazy(deps);
  if (inquiryId) {
    const a = (await q(`SELECT u.email, u.name FROM inquiries i JOIN users u ON u.id=i.assigned_to_user_id
        WHERE i.id=$1 AND u.is_active=1 AND u.email IS NOT NULL`, [inquiryId])).rows[0];
    if (a) return a;
  }
  const roles = kind === 'supplier_message' ? ['procurement_director', 'procurement_team'] : ['sales_director', 'account_manager', 'business_dev'];
  const r = (await q(`SELECT email, name FROM users WHERE is_active=1 AND email IS NOT NULL AND role = ANY($1)
      ORDER BY array_position($1::text[], role), created_at LIMIT 1`, [roles])).rows[0];
  return r || null;
}

async function announce(ev, deps = {}) {
  const fields = { label: LABEL[ev.kind] || ev.kind, who: ev.counterparty, subject: ev.subject, excerpt: ev.excerpt,
    actor: ev.actor, automatic: ev.automatic ? 'yes' : 'no', reference: ev.inquiry_id || ev.approval_id || ev.id };
  const mailer = deps.mailer || require('../mailer');
  const { ALERT_TYPES, esc } = require('../alerts');
  const def = ALERT_TYPES.communication;
  let person = null;
  try { person = await responsibleFor(ev.inquiry_id, ev.kind, deps); } catch { /* the operator is told instead */ }
  let told = false;
  if (person) {
    const r = await mailer.sendEmailDetailed({ to: person.email, subject: def.subject(fields), html: def.render(fields, esc),
      workflow: 'communication-notice', agent: 'conversation-control' }).catch((e) => ({ ok: false, error: e.message }));
    told = !!(r && r.ok);
  }
  // While sending is on hold, ordinary mail to staff is held too. The operator alert channel is not,
  // so nothing is ever announced to nobody. Urgent matters always reach the operator as well.
  let operator = false;
  if (!told || URGENT.has(ev.kind)) {
    const r = await mailer.sendOperatorAlert({ type: 'communication', fields }).catch((e) => ({ ok: false, error: e.message }));
    operator = !!(r && r.ok);
  }
  const status = told ? 'told_responsible' : operator ? 'told_operator' : 'failed';
  await lazy(deps)(`UPDATE communication_events SET notify_status=$2, responsible=$3, notify_attempts=notify_attempts+1,
      notified_at=CASE WHEN $2='failed' THEN NULL ELSE NOW() END WHERE id=$1`, [ev.id, status, person ? person.email : null]);
  return status;
}

/** Record one communication and announce it. Never throws: the caller is in the middle of real work. */
async function record({ inquiryId = null, direction, kind, counterparty = null, subject = null, excerpt = null,
  approvalId = null, automatic = false, actor, sourceRef = null }, deps = {}) {
  const cut = (s, n) => (s == null ? null : String(s).replace(/\s+/g, ' ').trim().slice(0, n) || null);
  let ev;
  try {
    ev = (await lazy(deps)(`INSERT INTO communication_events
        (id, inquiry_id, direction, kind, counterparty, subject, excerpt, approval_id, automatic, actor, source_ref)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING *`,
    [crypto.randomUUID(), inquiryId, direction, kind, cut(counterparty, 200), cut(subject, 200), cut(excerpt, 500),
      approvalId, !!automatic, String(actor || 'unknown'), sourceRef])).rows[0];
  } catch (e) {
    console.error(`[communication] ${kind} for ${inquiryId || counterparty} was NOT recorded: ${e.message}`);
    return null;
  }
  if (!ev) return null; // the same event was already recorded
  try {
    ev.notify_status = await announce(ev, deps);
    await require('../notify').notify({ product: 'abiozen', kind: 'communication', severity: URGENT.has(kind) ? 'error' : 'info',
      title: `${LABEL[kind] || kind}: ${ev.counterparty || ''}`.trim(), body: ev.subject || ev.excerpt, link_page: 'inquiry-agent' }, deps);
  } catch (e) { console.error(`[communication] ${ev.id} recorded but not announced: ${e.message}`); }
  return ev;
}

/** Announcements that did not get through are tried again; after ten tries the row stays 'failed', visibly. */
async function retryAnnouncements({ limit = 25 } = {}, deps = {}) {
  const rows = (await lazy(deps)(`SELECT * FROM communication_events WHERE notify_status IN ('pending','failed')
      AND notify_attempts < 10 AND at < NOW() - INTERVAL '1 minute' ORDER BY at LIMIT $1`, [limit])).rows;
  let ok = 0;
  for (const ev of rows) if (await announce(ev, deps).catch(() => 'failed') !== 'failed') ok += 1;
  return { tried: rows.length, announced: ok };
}

async function listEvents({ inquiryId = null, limit = 100 } = {}, deps = {}) {
  return (await lazy(deps)(`SELECT * FROM communication_events WHERE ($1::text IS NULL OR inquiry_id=$1) ORDER BY at DESC LIMIT $2`,
    [inquiryId, Math.min(500, limit)])).rows;
}

module.exports = { DDL, migrate, ACTIONS, LABEL, inboundAlarm, outboundViolation, newWords, stateOf, setHandling, sendDecision,
  byPolicy, record, announce, retryAnnouncements, listEvents, responsibleFor, MAX_AUTOMATIC_PER_DAY, MAX_AUTOMATIC_TOTAL };
