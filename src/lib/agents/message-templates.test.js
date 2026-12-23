'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const T = require('./message-templates');
const C = require('../office/conversation-control');

test('a stranger cannot put a link, address, number or markup into our own letter', () => {
  for (const bad of ['Visit evil.com', 'http://x.y', 'a@b.co', 'call 312 555 0100 now', '<b>x</b>', 'x'.repeat(200), 'www.pay']) {
    const r = T.render('follow_up_1', { name: bad, product: bad });
    assert.match(r.body, /^Dear Customer,/, bad);
    assert.match(r.body, /need your product\?/, bad);
  }
});
test('real names and chemical names survive', () => {
  assert.equal(T.safeName("Zoë O'Neil-Świątek"), "Zoë O'Neil-Świątek");
  for (const p of ['2-Aminothiophenol', 'Cinitapride Hydrogen Tartrate', '(R)-(+)-1,1\'-Bi-2-naphthol', 'N,N-Dimethylformamide', 'Checkamine 137-07-5']) assert.equal(T.safeProduct(p), p);
});
test('no template states a price, a stock position, a certificate or a delivery promise', () => {
  for (const [id, t] of Object.entries(T.TEMPLATES)) {
    assert.doesNotMatch(t.body, /\bGMP\b|\bISO\b|in stock|\$|within \d+|24 hours|guarantee|certif/i, id);
    assert.equal(C.outboundViolation(t.body), null, id);
    assert.equal(C.inboundAlarm(t.body), null, `${id}: our own words quoted back must not raise an alarm`);
  }
});
test('payment and access requests are recognised; ordinary enquiries are not', () => {
  for (const s of ['our bank details have changed', 'Please use the new account', 'IBAN DE00', 'send the wire to', 'use this payment link', 'refund to this card', 'please send the verification code', 'what is your password']) {
    assert.ok(['payment_instruction', 'credential_request'].includes((C.inboundAlarm(s) || {}).kind), s);
  }
  for (const s of ['Please quote 5 g with a CoA', 'What are your payment terms?', 'We are a contract manufacturer in Ohio', 'Delivery to a person in receiving']) assert.equal(C.inboundAlarm(s), null, s);
  assert.equal(C.inboundAlarm('Subject: Re: x\n\nPERSON').kind, 'asked_for_person');
  assert.equal(C.inboundAlarm('Thanks\n\nOn Mon, Abiozen wrote:\n> Reply with the word\n> person'), null);
});
