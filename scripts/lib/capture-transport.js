// ── A CONTROLLED CAPTURE TRANSPORT, PRELOADED INTO A SPAWNED SERVER ────────
//
//   node -r ./scripts/lib/capture-transport.js server.js
//
// Founder directive 2026-12-12 §6: operational acceptance runs against "the real application,
// migrated disposable database and controlled capture transport without live external provider
// credentials." §40: "No external transmission is authorized by this directive."
//
// The acceptance script cannot capture the provider by replacing globalThis.fetch in its own
// process, because the sends happen in the SERVER it spawns. scripts/check-legacy-email-
// containment-db.js establishes the in-process pattern (placeholder key + a fetch override); this
// is the same idea made preloadable, the way scripts/lib/test-clock.js is.
//
// ── WHAT IT DOES AND DOES NOT INTERCEPT ────────────────────────────────────
//
// ONLY the provider host. Everything else — the database, the application's own HTTP, anything the
// acceptance script asks the server to do — goes through the real fetch untouched. An override
// that swallowed every request would make the whole run meaningless while looking thorough.
//
// It returns a SYNTHETIC provider response, so a send that reaches the provider is observable as a
// line in the capture log and as a provider id in the application's own tables. That is what makes
// "nothing was transmitted" a measurement rather than an absence of evidence: a prohibited step is
// proven by the log being unchanged across it, not by nobody having looked.

'use strict';

const fs = require('fs');

const HOSTS = new Set(['api.resend.com']);

// ── IT REFUSES TO INSTALL WHERE A SEND WOULD BE REAL ──────────────────────
//
// Not because a capture would cause harm in production — the opposite. A silent capture in a
// deployed environment would make real mail vanish while every surface reported success, which is
// the worst failure in this file's reach. Same signals scripts/lib/test-clock.js refuses on.
function refuseIfDeployed() {
  const e = process.env;
  if (e.RAILWAY_ENVIRONMENT_NAME || e.RAILWAY_ENVIRONMENT || e.RAILWAY_PROJECT_ID
      || e.RAILWAY_SERVICE_ID || e.NODE_ENV === 'production') {
    throw new Error('capture-transport: refusing to install in a deployed or production environment');
  }
}

// A live key must not be present either: if one is, the operator intended a real transport and
// something is configured wrong. Refusing is louder than quietly capturing.
function refuseIfLiveKey() {
  const k = String(process.env.RESEND_API_KEY || '');
  if (k && !/placeholder|capture|test/i.test(k)) {
    throw new Error('capture-transport: RESEND_API_KEY looks like a real credential — refusing to '
      + 'install a capture over a live transport. Unset it, or set a placeholder.');
  }
}

function install() {
  refuseIfDeployed();
  refuseIfLiveKey();

  // The application refuses before the request when there is no key at all, which would mean a
  // prohibited send and a permitted one both end as 'refused_before_request' and the acceptance
  // could not tell them apart. A placeholder gets past that and into the transport, where this
  // capture is.
  process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 'PLACEHOLDER-capture-not-a-key';

  const logPath = process.env.CAPTURE_TRANSPORT_LOG || null;
  const mode = String(process.env.CAPTURE_TRANSPORT_MODE || 'accept').toLowerCase();
  const realFetch = globalThis.fetch;

  let seq = 0;
  globalThis.fetch = async function capturedFetch(url, opts = {}) {
    let host = null;
    try { host = new URL(String(url)).host; } catch (_) { host = null; }
    if (!host || !HOSTS.has(host)) return realFetch(url, opts);

    seq += 1;
    let body = null;
    try { body = JSON.parse(String(opts.body || '{}')); } catch (_) { body = { unparsed: true }; }

    const record = {
      seq,
      at: new Date().toISOString(),
      host,
      // The recipients and the subject, which is what an acceptance assertion is about. The HTML
      // body is recorded by LENGTH and digest rather than in full: the acceptance needs to know
      // that the released bytes were the approved bytes, and a log full of message bodies is a
      // disclosure risk for no gain.
      to: body.to ?? null,
      cc: body.cc ?? null,
      from: body.from ?? null,
      subject: body.subject ?? null,
      html_length: typeof body.html === 'string' ? body.html.length : null,
      html_sha256: typeof body.html === 'string'
        ? require('crypto').createHash('sha256').update(body.html).digest('hex') : null,
      mode,
    };
    if (logPath) {
      try { fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`); } catch (_) { /* best effort */ }
    }
    console.log(`[capture-transport] ${mode} #${seq} to=${JSON.stringify(record.to)} subject=${JSON.stringify(record.subject)}`);

    if (mode === 'fail') {
      // A provider that accepted the request and refused the message. The application must
      // reconcile this as a failed attempt, not retry it as if nothing had happened.
      return new Response(JSON.stringify({ name: 'validation_error', message: 'capture-transport: synthetic provider refusal' }),
        { status: 422, headers: { 'content-type': 'application/json' } });
    }
    if (mode === 'network') {
      // The provider never answered. The attempt is UNRESOLVED, which is the state the ledger
      // exists to record — and the one a naive retry turns into a duplicate send.
      throw new TypeError('capture-transport: synthetic network failure');
    }
    return new Response(JSON.stringify({ id: `capture-${seq}-${Date.now()}` }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };

  console.log(`[capture-transport] installed (mode=${mode}, log=${logPath || 'none'}) — `
    + `intercepting ${[...HOSTS].join(', ')} only`);
}

install();

module.exports = { HOSTS, install };
