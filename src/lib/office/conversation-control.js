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
  // Who can be reached. An address in the users table proves nothing: only the person saying "I received
  // that test" does. One row per employee, and it stops counting when their address changes.
  `CREATE TABLE IF NOT EXISTS communication_alert_routes (
     user_id         TEXT PRIMARY KEY,
     code_hash       TEXT,
     code_sent_at    TIMESTAMPTZ,
     code_attempts   INT NOT NULL DEFAULT 0,
     confirmed_at    TIMESTAMPTZ,
     confirmed_email TEXT,
     away_since      TIMESTAMPTZ
   )`,
  // Prepared is not sent: a follow-up counts in followups_sent only once the provider accepted it.
  `ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS followup_prepared INT NOT NULL DEFAULT 0`,
  // Which company's storefront or mailbox received this enquiry. Rows from before this column stay NULL, and
  // NULL means unknown: no automatic message may leave for them.
  `ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS company_id TEXT REFERENCES companies(id)`,
  // The mail thread, so that an answer is matched to the letter it answers and not to its sender.
  `ALTER TABLE communication_events ADD COLUMN IF NOT EXISTS thread_ref TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_communication_events_thread ON communication_events (thread_ref) WHERE thread_ref IS NOT NULL`,
  // The address the test number was sent to. Only that address can be confirmed by it.
  `ALTER TABLE communication_alert_routes ADD COLUMN IF NOT EXISTS code_email TEXT`,
  // Where procurement preparation stopped, so that the next run continues instead of starting again.
  `CREATE TABLE IF NOT EXISTS procurement_preparation_state (
     kind         TEXT PRIMARY KEY,
     last_subject TEXT NOT NULL,
     updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // This enquiry was read from our own storefront alert, so the storefront will also deliver it itself.
  `ALTER TABLE inquiries ADD COLUMN IF NOT EXISTS from_own_alert BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE OR REPLACE FUNCTION communication_events_append_only() RETURNS trigger AS $fn$
   BEGIN
     IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'communication_events is append-only'; END IF;
     IF (NEW.id, NEW.at, NEW.inquiry_id, NEW.direction, NEW.kind, NEW.counterparty, NEW.subject, NEW.excerpt,
         NEW.approval_id, NEW.automatic, NEW.actor, NEW.source_ref, NEW.thread_ref) IS DISTINCT FROM
        (OLD.id, OLD.at, OLD.inquiry_id, OLD.direction, OLD.kind, OLD.counterparty, OLD.subject, OLD.excerpt,
         OLD.approval_id, OLD.automatic, OLD.actor, OLD.source_ref, OLD.thread_ref) THEN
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

async function sendDecision({ inquiryId, resolvedBy, preparedAt = null }, deps = {}) {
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
    // A letter that had to wait may answer a message that is no longer the last one.
    if (preparedAt && (await lazy(deps)(`SELECT 1 FROM communication_events WHERE inquiry_id=$1 AND direction='in'
        AND kind='received' AND at > $2 LIMIT 1`, [inquiryId, preparedAt])).rows.length) {
      return { ok: false, automatic, reason: 'the_contact_has_written_since' };
    }
  } catch (e) { return { ok: false, automatic, reason: 'conversation_state_unreadable', detail: e.message }; }
  return { ok: true, automatic };
}

// ── RECORD, THEN TELL THE RESPONSIBLE PERSON ─────────────────────────────────
const LABEL = Object.freeze({
  received: 'New message received', enquiry: 'New enquiry', prepared: 'Letter waiting for your approval', sent: 'Message sent',
  sent_by_person: 'A colleague replied from the mailbox', send_failed: 'Message NOT sent', send_unknown: 'Message may or may not have been sent',
  held: 'Automatic message held for a person', sending: 'Automatic message being sent now',
  waiting_alert: 'Automatic message waiting: no employee could be told', take_over: 'A colleague took over', stop: 'Conversation stopped',
  return_to_agent: 'Returned to the agent', payment_instruction: 'PAYMENT INSTRUCTION RECEIVED: do not act on it',
  credential_request: 'SOMEONE ASKED FOR A PASSWORD OR CODE: do not answer', opt_out: 'Contact asked us to stop writing',
  asked_for_person: 'Contact asked for a person', auto_reply: 'Automatic reply received', supplier_message: 'Supplier message received',
  supplier_unverified: 'Supplier message received, sender not verified', supplier_auto_reply: 'Automatic reply from a supplier',
});
const URGENT = new Set(['payment_instruction', 'credential_request', 'send_failed', 'send_unknown']);

// ── WHO WORKS FOR WHICH COMPANY ──────────────────────────────────────────────
//
// The existing grant decides: a user_products row for the company's own product, given by a person in Team
// Management. A role is not a grant, so not even a super_admin is told about a company they were not given.
// An unknown or inactive company matches nobody, and there is no fallback to another one.
const WORKS_FOR = (company) => `EXISTS (SELECT 1 FROM user_products up JOIN companies uc ON uc.slug = up.product AND uc.status='active'
        WHERE up.user_id = u.id AND uc.id = ${company})`;

async function responsibleFor(inquiryId, kind, deps = {}) {
  const q = lazy(deps);
  if (inquiryId) {
    const a = (await q(`SELECT u.email, u.name FROM inquiries i JOIN users u ON u.id=i.assigned_to_user_id
        WHERE i.id=$1 AND u.is_active=1 AND u.email IS NOT NULL AND ${WORKS_FOR('i.company_id')}`, [inquiryId])).rows[0];
    if (a) return a;
  }
  const roles = /^supplier_/.test(kind) ? ['procurement_director', 'procurement_team'] : ['sales_director', 'account_manager', 'business_dev'];
  // An enquiry is announced inside its own company. Without an enquiry this is Abiozen's sales mailbox.
  const r = (await q(`SELECT u.email, u.name FROM users u WHERE u.is_active=1 AND u.email IS NOT NULL AND u.role = ANY($1)
      AND ${WORKS_FOR(inquiryId ? '(SELECT company_id FROM inquiries WHERE id=$2)' : '(SELECT id FROM companies WHERE slug=$2)')}
      ORDER BY array_position($1::text[], u.role), u.created_at LIMIT 1`, [roles, inquiryId || 'abiozen'])).rows[0];
  return r || null;
}

// ── NO EMPLOYEE TOLD, NO AUTOMATIC MESSAGE ───────────────────────────────────
//
// Founder's coordination, 23 Dec 2026: before an automatic message, a named and authorized employee must
// have a route they confirmed themselves, and the alert for THIS message must have been accepted.
// Provider acceptance is not delivery, which is why the confirmed test is required as well.
const ROUTE_VALID_DAYS = 30; const CODE_VALID_HOURS = 48; const CODE_TRIES = 5; const ALERT_FRESH_MINUTES = 30;
const HANDLES = 'revenue.inquiry.handling';
const RETRYABLE = Object.freeze(['no_confirmed_employee', 'staff_alert_failed']);
const codeHash = (userId, email, code) => crypto.createHash('sha256').update(`${userId}:${email}:${code}`).digest('hex');

async function mayHandle(user, deps = {}) {
  const resolve = deps.resolvePermission || require('../permissions/resolve').resolve;
  const r = await resolve({ id: user.id, role: user.role, email: user.email }, HANDLES, { query: lazy(deps) });
  return !!(r && r.allowed);
}

/** The employee who will be told, within the enquiry's own company: the assigned one first, otherwise by role. */
async function automaticResponsible(inquiryId, deps = {}) {
  const rows = (await lazy(deps)(`SELECT u.id, u.email, u.name, u.role FROM communication_alert_routes r
      JOIN users u ON u.id = r.user_id AND u.is_active = 1 AND LOWER(u.email) = r.confirmed_email
      JOIN inquiries i ON i.id = $1 AND ${WORKS_FOR('i.company_id')}
      WHERE r.confirmed_at > NOW() - INTERVAL '${ROUTE_VALID_DAYS} days' AND r.away_since IS NULL
      ORDER BY (u.id = i.assigned_to_user_id) DESC NULLS LAST,
        COALESCE(array_position(ARRAY['business_dev','account_manager','sales_team','sales_director','admin','super_admin'], u.role), 99),
        u.id`, [inquiryId])).rows;
  for (const u of rows) if (await mayHandle(u, deps)) return u;
  return null;
}

async function alertRoute(userId, deps = {}) {
  const r = (await lazy(deps)(`SELECT r.confirmed_at, r.away_since, r.code_sent_at, u.email,
      (r.confirmed_at > NOW() - INTERVAL '${ROUTE_VALID_DAYS} days' AND r.away_since IS NULL
        AND r.confirmed_email = LOWER(u.email)) AS working
      FROM users u LEFT JOIN communication_alert_routes r ON r.user_id = u.id WHERE u.id=$1`, [userId])).rows[0];
  return r ? { email: r.email, working: r.working === true, confirmed_at: r.confirmed_at, away_since: r.away_since, code_sent_at: r.code_sent_at } : null;
}

/** An employee's own three buttons: send me a test, I received it, I am away. Nobody can press them for another. */
async function setAlertRoute(user, { action, code = null }, deps = {}) {
  const q = lazy(deps); const bad = (status, error) => ({ ok: false, status, error });
  const u = user && user.id ? (await q('SELECT id, email, role FROM users WHERE id=$1 AND is_active=1', [user.id])).rows[0] : null;
  if (!u || !u.email) return bad(403, 'no active employee');
  if (!(await mayHandle(u, deps))) return bad(403, 'this role does not handle customer conversations');
  if (action === 'away') {
    await q(`UPDATE communication_alert_routes SET away_since=NOW(), confirmed_at=NULL WHERE user_id=$1`, [u.id]);
    return { ok: true, route: await alertRoute(u.id, deps) };
  }
  if (action === 'test') {
    const fresh = String(crypto.randomInt(100000, 1000000)); const address = u.email.toLowerCase();
    const mailer = deps.mailer || require('../mailer');
    const r = await mailer.sendEmailDetailed({ to: u.email, subject: 'PlayNexa: test of your customer alerts',
      html: `<p>This is a test. If you can read it, open PlayNexa, Inquiry Agent, and enter this number: <strong>${fresh}</strong></p>`
        + '<p>From then on you will be told by email about customer messages. Automatic replies are sent only while somebody can be told.</p>',
      workflow: 'communication-notice', agent: 'conversation-control' }).catch((e) => ({ ok: false, error: e.message }));
    if (!r || !r.ok) return bad(502, `the test could not be sent: ${(r && r.error) || 'unknown'}`);
    await q(`INSERT INTO communication_alert_routes (user_id, code_hash, code_email, code_sent_at, code_attempts) VALUES ($1,$2,$3,NOW(),0)
        ON CONFLICT (user_id) DO UPDATE SET code_hash=EXCLUDED.code_hash, code_email=EXCLUDED.code_email, code_sent_at=NOW(), code_attempts=0`,
    [u.id, codeHash(u.id, address, fresh), address]);
    return { ok: true, route: await alertRoute(u.id, deps) };
  }
  if (action === 'confirm') {
    // Counted before it is compared, so guessing in parallel gains nothing.
    const row = (await q(`UPDATE communication_alert_routes SET code_attempts=code_attempts+1
        WHERE user_id=$1 AND code_hash IS NOT NULL AND code_attempts < ${CODE_TRIES}
          AND code_sent_at > NOW() - INTERVAL '${CODE_VALID_HOURS} hours' RETURNING code_hash, code_email`, [u.id])).rows[0];
    if (!row) return bad(409, 'ask for a new test first');
    if (row.code_hash !== codeHash(u.id, row.code_email, String(code || '').trim())) return bad(400, 'that number is not the one in the email');
    // What is confirmed is the address the number was sent to, and only while it is still this person's
    // address and this is still the latest number. All three are decided in the one statement.
    const done = (await q(`UPDATE communication_alert_routes r SET confirmed_at=NOW(), confirmed_email=r.code_email, away_since=NULL, code_hash=NULL
        FROM users u WHERE u.id=$1 AND r.user_id=u.id AND u.is_active=1 AND LOWER(u.email)=r.code_email AND r.code_hash=$2 RETURNING r.user_id`,
    [u.id, row.code_hash])).rows.length;
    if (!done) return bad(409, 'your address changed after the test was sent; ask for a new test');
    return { ok: true, route: await alertRoute(u.id, deps) };
  }
  return bad(400, 'action must be test, confirm or away');
}

/**
 * Tell the responsible employee about one automatic message BEFORE it leaves. Recorded once per letter;
 * trying again announces the same record. Anything but an accepted email to that person is a refusal.
 */
async function alertBeforeSending({ inquiryId, approvalId, to, subject, body, actor }, deps = {}) {
  try {
    const q = lazy(deps);
    const person = await automaticResponsible(inquiryId, deps);
    if (!person) return { ok: false, reason: 'no_confirmed_employee', detail: 'no authorized employee of the company that owns this enquiry has a confirmed, current alert route' };
    const ref = `sending:${approvalId}`;
    const find = async () => (await q(`SELECT *, (notified_at > NOW() - INTERVAL '${ALERT_FRESH_MINUTES} minutes') AS fresh
        FROM communication_events WHERE kind='sending' AND source_ref=$1`, [ref])).rows[0];
    let ev = await find();
    if (ev && ev.notify_status === 'told_responsible' && ev.responsible === person.email && ev.fresh) return { ok: true, told: person.email };
    if (!ev) {
      await insertEvent({ inquiryId, direction: 'control', kind: 'sending', counterparty: to, subject, excerpt: body, approvalId,
        automatic: true, actor: actor || 'policy', sourceRef: ref }, deps);
      ev = await find();
    }
    if (!ev) return { ok: false, reason: 'staff_alert_failed', detail: 'the alert could not be recorded' };
    const status = await announce(ev, deps, person);
    return status === 'told_responsible' ? { ok: true, told: person.email }
      : { ok: false, reason: 'staff_alert_failed', detail: `the alert to ${person.email} was not accepted` };
  } catch (e) { return { ok: false, reason: 'staff_alert_failed', detail: e.message }; }
}

async function announce(ev, deps = {}, only = null) {
  const fields = { label: LABEL[ev.kind] || ev.kind, who: ev.counterparty, subject: ev.subject, excerpt: ev.excerpt,
    actor: ev.actor, automatic: ev.automatic ? 'yes' : 'no', reference: ev.inquiry_id || ev.approval_id || ev.id };
  const mailer = deps.mailer || require('../mailer');
  const { ALERT_TYPES, esc } = require('../alerts');
  const def = ALERT_TYPES.communication;
  let person = only;
  if (!person) try { person = await responsibleFor(ev.inquiry_id, ev.kind, deps); } catch { /* the operator is told instead */ }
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

async function insertEvent({ inquiryId, direction, kind, counterparty, subject, excerpt, approvalId, automatic, actor, sourceRef, threadRef = null }, deps = {}) {
  const cut = (v, n) => (v == null ? null : String(v).replace(/\s+/g, ' ').trim().slice(0, n) || null);
  return (await lazy(deps)(`INSERT INTO communication_events
      (id, inquiry_id, direction, kind, counterparty, subject, excerpt, approval_id, automatic, actor, source_ref, thread_ref)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING RETURNING *`,
  [crypto.randomUUID(), inquiryId, direction, kind, cut(counterparty, 200), cut(subject, 200), cut(excerpt, 500),
    approvalId, !!automatic, String(actor || 'unknown'), sourceRef, threadRef])).rows[0] || null;
}

/** Record one communication and announce it. Never throws: the caller is in the middle of real work. */
async function record({ inquiryId = null, direction, kind, counterparty = null, subject = null, excerpt = null,
  approvalId = null, automatic = false, actor, sourceRef = null, threadRef = null, alreadyTold = null }, deps = {}) {
  let ev;
  try {
    ev = await insertEvent({ inquiryId, direction, kind, counterparty, subject, excerpt, approvalId, automatic, actor, sourceRef, threadRef }, deps);
  } catch (e) {
    console.error(`[communication] ${kind} for ${inquiryId || counterparty} was NOT recorded: ${e.message}`);
    return null;
  }
  if (!ev) return null; // the same event was already recorded
  try {
    if (alreadyTold) {
      // This person was told by email immediately before it left; a second email would say the same.
      await lazy(deps)(`UPDATE communication_events SET notify_status='told_responsible', responsible=$2, notified_at=NOW() WHERE id=$1`, [ev.id, alreadyTold]);
      ev.notify_status = 'told_responsible';
    } else ev.notify_status = await announce(ev, deps);
    await require('../notify').notify({ product: 'abiozen', kind: 'communication', severity: URGENT.has(kind) ? 'error' : 'info',
      title: `${LABEL[kind] || kind}: ${ev.counterparty || ''}`.trim(), body: ev.subject || ev.excerpt, link_page: 'inquiry-agent' }, deps);
  } catch (e) { console.error(`[communication] ${ev.id} recorded but not announced: ${e.message}`); }
  return ev;
}

/** Announcements that did not get through are tried again; after ten tries the row stays 'failed', visibly. */
async function retryAnnouncements({ limit = 25 } = {}, deps = {}) {
  const rows = (await lazy(deps)(`SELECT * FROM communication_events WHERE notify_status IN ('pending','failed') AND kind <> 'sending'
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
  byPolicy, alertBeforeSending, automaticResponsible, alertRoute, setAlertRoute, RETRYABLE, record, announce, retryAnnouncements, listEvents, responsibleFor, MAX_AUTOMATIC_PER_DAY, MAX_AUTOMATIC_TOTAL };
