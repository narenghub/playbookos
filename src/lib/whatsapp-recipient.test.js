// WhatsApp internal-recipient gate (founder approval, 8 Dec 2026).
//
// The spy is on global fetch: "sent" means Twilio was contacted, "refused" means it was not.
// The users table is a stand-in that answers the gate's query the way Postgres would, including
// the two conditions the gate depends on: an external account matches ONLY if the query forgot to
// exclude external roles, and a deactivated account matches ONLY if it forgot is_active = 1. So
// deleting either condition from whatsapp.js turns these tests red.
'use strict';
const test = require('node:test');
const assert = require('node:assert');

process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'ACtest';
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || 'test';
process.env.TWILIO_WHATSAPP_FROM = process.env.TWILIO_WHATSAPP_FROM || 'whatsapp:+10000000000';

const autonomy = require('./autonomy');
const db = require('./db');
const { sendWhatsApp } = require('./whatsapp');

const USERS = [
  { id: 'u-staff', role: 'sales_team', is_active: 1, whatsapp_number: '+1 (312) 555-0100' },
  { id: 'u-partner', role: 'partner', is_active: 1, whatsapp_number: '+13125550200' },
  { id: 'u-left', role: 'dev_team', is_active: 0, whatsapp_number: '+13125550300' },
];
const digits = (n) => String(n).replace(/\D/g, '');

async function harness({ stop = null, dbFails = false } = {}, fn) {
  const real = { check: autonomy.checkStopped, record: autonomy.recordRefusal, fetch: global.fetch, query: db.query };
  autonomy.checkStopped = async () => stop;
  autonomy.recordRefusal = () => {};
  let fetches = 0;
  global.fetch = async () => { fetches += 1; return { ok: true, json: async () => ({ status: 'queued', sid: 'SMtest' }) }; };
  const logged = [];
  db.query = async (sql, params = []) => {
    if (/INSERT INTO whatsapp_log/.test(sql)) { logged.push(params[5]); return { rows: [] }; }
    if (/FROM users/.test(sql)) {
      if (dbFails) throw new Error('connection refused');
      const excludesExternal = /NOT IN \('partner'\)/.test(sql);
      const requiresActive = /is_active = 1/.test(sql);
      const hit = USERS.find((u) => digits(u.whatsapp_number) === params[0]
        && (!requiresActive || u.is_active === 1)
        && (!excludesExternal || u.role !== 'partner'));
      return { rows: hit ? [{ id: hit.id }] : [] };
    }
    return { rows: [] };
  };
  try { await fn({ fetches: () => fetches, logged }); }
  finally { autonomy.checkStopped = real.check; autonomy.recordRefusal = real.record; global.fetch = real.fetch; db.query = real.query; }
}

test('W1 — an active internal user is messaged, whatever the number formatting', async () => {
  await harness({}, async ({ fetches }) => {
    const r = await sendWhatsApp('whatsapp:+13125550100', 'task', { message_type: 'meeting_task' });
    assert.strictEqual(r.success, true);
    assert.strictEqual(fetches(), 1);
  });
});

test('W2 — a number that belongs to no user is refused before Twilio', async () => {
  await harness({}, async ({ fetches, logged }) => {
    const r = await sendWhatsApp('+17735559999', 'hello');
    assert.strictEqual(r.refused_recipient, true);
    assert.strictEqual(fetches(), 0, 'Twilio was contacted for an unknown recipient');
    assert.match(logged[0], /^refused_recipient:/);
  });
});

test('W3 — an external (partner) account is refused even though it is active', async () => {
  await harness({}, async ({ fetches }) => {
    const r = await sendWhatsApp('+13125550200', 'hello');
    assert.strictEqual(r.refused_recipient, true);
    assert.strictEqual(fetches(), 0);
  });
});

test('W4 — a deactivated employee is refused', async () => {
  await harness({}, async ({ fetches }) => {
    const r = await sendWhatsApp('+13125550300', 'hello');
    assert.strictEqual(r.refused_recipient, true);
    assert.strictEqual(fetches(), 0);
  });
});

test('W5 — the operator-configured SALES_ALERT_WHATSAPP number is allowed', async () => {
  const prev = process.env.SALES_ALERT_WHATSAPP;
  process.env.SALES_ALERT_WHATSAPP = '+1 773 555 0400';
  try {
    await harness({}, async ({ fetches }) => {
      const r = await sendWhatsApp('+17735550400', 'HOT LEAD', { message_type: 'hot_lead' });
      assert.strictEqual(r.success, true);
      assert.strictEqual(fetches(), 1);
    });
  } finally { if (prev === undefined) delete process.env.SALES_ALERT_WHATSAPP; else process.env.SALES_ALERT_WHATSAPP = prev; }
});

test('W6 — the check fails closed: if the users lookup errors, nothing is sent', async () => {
  await harness({ dbFails: true }, async ({ fetches }) => {
    const r = await sendWhatsApp('+13125550100', 'task');
    assert.strictEqual(r.refused_recipient, true);
    assert.match(r.reason, /recipient check failed/);
    assert.strictEqual(fetches(), 0);
  });
});

test('W7 — the emergency stop still wins: an internal recipient is not messaged while whatsapp.send is stopped', async () => {
  const stop = { scope_type: 'capability', scope_key: 'whatsapp.send', reason: 'emergency stop' };
  await harness({ stop }, async ({ fetches }) => {
    const r = await sendWhatsApp('+13125550100', 'task');
    assert.strictEqual(r.stopped_by_policy, true);
    assert.strictEqual(fetches(), 0, 'Twilio was contacted while whatsapp.send was stopped');
  });
});
