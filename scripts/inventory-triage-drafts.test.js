'use strict';
const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { categorise } = require('./inventory-triage-drafts');

const MB = 'sales@abiozen.com';
const at = (iso) => String(Date.parse(iso));

test('a draft addressed to the sales mailbox itself is the self-loop', () => {
  assert.equal(categorise({ to: 'Sales <sales@abiozen.com>', snippet: '', internalDate: at('2026-12-04T15:03:20Z') }, MB), 'self-loop');
});
test('a signed draft to an outside address at a triage minute is a triage reply; anything else is other', () => {
  assert.equal(categorise({ to: 'buyer@x.com', snippet: 'Thank you … Best regards, Naren B Abiozen LLC', internalDate: at('2026-12-04T15:19:00Z') }, MB), 'triage-reply');
  assert.equal(categorise({ to: 'buyer@x.com', snippet: 'Best regards, Naren B Abiozen LLC', internalDate: at('2026-12-04T15:10:00Z') }, MB), 'other');
  assert.equal(categorise({ to: 'buyer@x.com', snippet: 'Hi, see attached quote', internalDate: at('2026-12-04T15:03:00Z') }, MB), 'other');
});
test('the inventory can only read: it requests gmail.readonly alone and never a write method', () => {
  const src = fs.readFileSync(path.join(__dirname, 'inventory-triage-drafts.js'), 'utf8').replace(/\/\/[^\n]*/g, '');
  assert.match(src, /scopes:\s*\[SCOPES\.gmailReadonly\]/);
  assert.doesNotMatch(src, /gmailModify|gmailSend|method:\s*'(POST|PUT|DELETE|PATCH)'|\/send|\/trash|DELETE/);
});
