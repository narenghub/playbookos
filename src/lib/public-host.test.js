'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { publicBaseUrl, corsOptionsFromEnv, hostRedirect } = require('./public-host');

function run(mw, { method = 'GET', hostname = 'app.playnexa.ai', path = '/', accept = 'text/html' } = {}) {
  let redirected = null;
  let nexted = false;
  const req = { method, hostname, path, originalUrl: path, headers: { accept } };
  const res = { set() {}, redirect(code, url) { redirected = { code, url }; } };
  mw(req, res, () => { nexted = true; });
  return { redirected, nexted };
}

const ON = { ONE_REDIRECT_MODE: 'browser', ONE_CANONICAL_HOST: 'one.playnexa.ai', ONE_REDIRECT_FROM: 'app.playnexa.ai, playbook.abiozen.com' };

test('publicBaseUrl keeps each call site\'s fallback until BASE_URL is set', () => {
  const prev = process.env.BASE_URL;
  try {
    delete process.env.BASE_URL;
    assert.equal(publicBaseUrl('https://playbook.abiozen.com'), 'https://playbook.abiozen.com');
    process.env.BASE_URL = '   ';
    assert.equal(publicBaseUrl('https://x'), 'https://x');
    process.env.BASE_URL = 'https://one.playnexa.ai';
    assert.equal(publicBaseUrl('https://playbook.abiozen.com'), 'https://one.playnexa.ai');
  } finally {
    if (prev === undefined) delete process.env.BASE_URL; else process.env.BASE_URL = prev;
  }
});

test('CORS: unset ALLOWED_ORIGINS keeps today\'s behaviour; set restricts to the list', () => {
  assert.equal(corsOptionsFromEnv({}), undefined);
  const o = corsOptionsFromEnv({ ALLOWED_ORIGINS: 'https://one.playnexa.ai, https://app.playnexa.ai/' });
  const ask = (origin) => new Promise((r) => o.origin(origin, (_e, ok) => r(ok)));
  return Promise.all([
    ask('https://one.playnexa.ai').then((ok) => assert.equal(ok, true)),
    ask('https://app.playnexa.ai').then((ok) => assert.equal(ok, true)),
    ask('https://evil.example').then((ok) => assert.equal(ok, false)),
    ask(undefined).then((ok) => assert.equal(ok, true)),
  ]);
});

test('redirect is off unless explicitly enabled', () => {
  assert.equal(run(hostRedirect({})).nexted, true);
  assert.equal(run(hostRedirect({ ...ON, ONE_REDIRECT_MODE: 'off' })).nexted, true);
  assert.equal(run(hostRedirect({ ONE_REDIRECT_MODE: 'browser' })).nexted, true, 'no target configured');
});

test('browser page loads on an old host get a temporary 302 to the same path on one.', () => {
  const r = run(hostRedirect(ON), { path: '/#dashboard?x=1' });
  assert.deepEqual(r.redirected, { code: 302, url: 'https://one.playnexa.ai/#dashboard?x=1' });
  assert.equal(run(hostRedirect(ON), { hostname: 'playbook.abiozen.com', path: '/approvals' }).redirected.code, 302);
});

test('webhooks, API, health, bot and intake are never redirected', () => {
  for (const [method, path] of [['POST', '/api/inquiry/stripe-webhook'], ['POST', '/api/orders/webhook'], ['POST', '/api/inquiry/receive'], ['GET', '/api/auth/me'], ['GET', '/health'], ['GET', '/bot'], ['GET', '/intake?token=abc'], ['POST', '/']]) {
    const r = run(hostRedirect(ON), { method, path });
    assert.equal(r.redirected, null, `${method} ${path} must be served, not redirected`);
    assert.equal(r.nexted, true);
  }
});

test('non-HTML requests and the canonical host itself are served', () => {
  assert.equal(run(hostRedirect(ON), { accept: 'application/json' }).redirected, null);
  assert.equal(run(hostRedirect(ON), { accept: 'image/png', path: '/img/logo.png' }).redirected, null);
  assert.equal(run(hostRedirect(ON), { hostname: 'one.playnexa.ai' }).redirected, null);
  assert.equal(run(hostRedirect(ON), { hostname: 'unrelated.example' }).redirected, null);
});
