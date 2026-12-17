// WhatsApp messaging via Twilio's REST API. Used by the escalation workflow
// to send reminders / warnings to users whose performance score has dropped.
// Skips gracefully (returns { skipped, reason }) when Twilio env vars are
// unset so the rest of the system keeps working without a paid account.
const crypto = require('crypto');
const { query } = require('./db');

async function sendWhatsApp(to, message, { user_id = null, message_type = 'reminder' } = {}) {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  const from = process.env.TWILIO_WHATSAPP_FROM;
  if (!sid || !token || !from) {
    return { skipped: true, reason: 'TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_WHATSAPP_FROM must all be set' };
  }
  if (!to) return { skipped: true, reason: 'no recipient number provided' };

  // ── THE KILL SWITCH ──────────────────────────────────────────────────────
  // Returns a distinct `stopped_by_policy` shape rather than reusing `skipped`, which already means
  // "Twilio is not configured". Those are different facts and an escalation report that conflates
  // them would describe a deliberate halt as a missing integration.
  try {
    const { checkStopped, recordRefusal } = require('./autonomy');
    const blocked = await checkStopped({ capability: 'whatsapp.send' }, { consequential: true });
    if (blocked) {
      const reason = `${blocked.scope_type}${blocked.scope_key ? `:${blocked.scope_key}` : ''} — ${blocked.reason}`;
      console.warn(`[STOPPED_BY_POLICY] whatsapp to ${to}: ${reason}`);
      recordRefusal({ stop: blocked, what: 'whatsapp.send', detail: { to, message_type } });
      try {
        await query(
          `INSERT INTO whatsapp_log (id, user_id, to_number, message_type, message, status, sent_at)
           VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
          [crypto.randomUUID(), user_id, to, message_type, message, `stopped_by_policy: ${reason}`.slice(0, 200)],
        );
      } catch (_) { /* the refusal is already recorded in autonomy_events */ }
      return { stopped_by_policy: true, reason };
    }
  } catch (e) {
    const reason = `kill-switch check failed (${e.message})`;
    console.error(`[STOPPED_BY_POLICY] whatsapp to ${to}: ${reason}`);
    return { stopped_by_policy: true, reason };
  }

  // ── INTERNAL RECIPIENTS ONLY (founder approval, 8 Dec 2026) ─────────────────
  // WhatsApp is the team's internal channel: escalations, meeting tasks, hot-lead and inquiry alerts
  // to staff. A number may be messaged only if it belongs to an ACTIVE, NON-EXTERNAL user, or is the
  // operator-configured SALES_ALERT_WHATSAPP. Anything else (a customer, a supplier, a typo, a
  // deactivated employee) is refused before Twilio is contacted. Fails closed: if the check itself
  // cannot run, nothing is sent. The kill switch above still wins over this.
  let recipient;
  try { recipient = await internalRecipient(to); }
  catch (e) { recipient = { ok: false, reason: `recipient check failed (${e.message})` }; }
  if (!recipient.ok) {
    console.warn(`[WHATSAPP_REFUSED] ${message_type}: ${recipient.reason}`);
    try {
      await require('./db').query(
        `INSERT INTO whatsapp_log (id, user_id, to_number, message_type, message, status, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
        [crypto.randomUUID(), user_id, to, message_type, message, `refused_recipient: ${recipient.reason}`.slice(0, 200)],
      );
    } catch (_) { /* the console line is the fallback record */ }
    return { refused_recipient: true, reason: recipient.reason };
  }

  const normalize = n => {
    const s = String(n).trim();
    return s.startsWith('whatsapp:') ? s : 'whatsapp:' + s;
  };
  const toNumber = normalize(to);
  const fromNumber = normalize(from);

  const params = new URLSearchParams({ From: fromNumber, To: toNumber, Body: message });
  const auth = 'Basic ' + Buffer.from(sid + ':' + token).toString('base64');

  let status = 'pending', sid_msg = null, errorMsg = null;
  try {
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
      method: 'POST',
      headers: { 'Authorization': auth, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      status = 'error';
      errorMsg = data.message || `Twilio ${res.status}`;
    } else {
      status = data.status || 'queued';
      sid_msg = data.sid;
    }
  } catch (e) {
    status = 'error';
    errorMsg = e.message;
  }

  // Always log the attempt regardless of outcome
  try {
    await query(
      `INSERT INTO whatsapp_log (id, user_id, to_number, message_type, message, status, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [crypto.randomUUID(), user_id, to, message_type, message, status + (errorMsg ? ': ' + errorMsg.slice(0, 180) : '')]
    );
  } catch { /* logging errors must not break the agent */ }

  if (errorMsg) return { error: errorMsg, status };
  return { success: true, status, message_sid: sid_msg };
}

// Digits only, so "+1 (312) 555-0100", "whatsapp:+13125550100" and "13125550100" compare equal.
const digitsOf = (n) => String(n || '').replace(/^whatsapp:/, '').replace(/\D/g, '');

async function internalRecipient(to) {
  const digits = digitsOf(to);
  if (digits.length < 8) return { ok: false, reason: 'not a usable phone number' };
  const configured = digitsOf(process.env.SALES_ALERT_WHATSAPP);
  if (configured && configured === digits) return { ok: true, basis: 'SALES_ALERT_WHATSAPP' };
  const { excludeExternalSql } = require('./roles');
  // require('./db').query at call time (not the destructured binding) so the regression tests can
  // stand in a users table without a database.
  const r = await require('./db').query(
    `SELECT id FROM users
      WHERE is_active = 1${excludeExternalSql()}
        AND whatsapp_number IS NOT NULL
        AND regexp_replace(whatsapp_number, '[^0-9]', '', 'g') = $1
      LIMIT 1`, [digits]);
  return r.rows[0] ? { ok: true, basis: 'active internal user' } : { ok: false, reason: 'recipient is not an active internal user' };
}

module.exports = { sendWhatsApp, internalRecipient };
