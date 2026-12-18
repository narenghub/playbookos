#!/usr/bin/env node
// ── PlayNexa worker enrolment ────────────────────────────────────────────────
//
//   WORKER_ENROLL_TOKEN=wet_… node installer/macos/enroll.js --url <api-base-url> [existing-wkr-id]
//
// Exchanges a single-use enrollment token for a worker identity and stores the resulting secret in
// the LOGIN KEYCHAIN of the account this runs as. `workerctl enroll` is the intended caller.
//
// ── WHY THIS FILE EXISTS (2026-12-18) ───────────────────────────────────────
//
// It did not. `workerctl enroll` has called `node "$WORKER_DIR/installer/macos/enroll.js"` since the
// installer was written, and the file was never committed — so enrolment died on a missing module at
// the one step the whole execution chain depends on. `bash -n` cannot see a missing runtime path and
// neither can a plist parse, which is why the installer's own header ("written but not executed on
// Apple hardware") understated it: this was not untested, it was absent.
//
// `keychain.js::writeSecret` says of itself "Used once, by the enrolment step of the installer" —
// it was written for a caller that did not exist. This is that caller.
//
// ── THE SECRET IS NEVER PRINTED, LOGGED OR PUT IN AN ERROR ──────────────────
//
// The response body carries the only copy of the worker secret that will ever be issued. It goes
// straight to the Keychain and nowhere else: not to stdout, not into an exception message, not into
// a debug dump of the response. Every failure path below is built from the status code and the
// server's own `code`/`detail` fields, never from the body wholesale, because a body dumped "for
// diagnostics" is how a credential reaches a terminal scrollback and then a screenshot.
//
// The TOKEN arrives in the environment rather than argv so it stays out of `ps`. It is read once and
// deleted from `process.env` immediately, so an accidental later dump of the environment does not
// carry it either.

'use strict';

const os = require('os');
const path = require('path');

const KEYCHAIN = require(path.join(__dirname, '..', '..', 'src', 'worker-client', 'keychain.js'));

const TOKEN_SHAPE = /^wet_[A-Za-z0-9]{64}$/;
const WORKER_ID_SHAPE = /^wkr_[0-9a-f]{32}$/;

function die(message) {
  console.error(`enrol: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  let url = process.env.WORKER_API_BASE_URL || '';
  let expectedWorkerId = null;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--url') {
      url = argv[i + 1] || '';
      i += 1;
    } else if (a.startsWith('--url=')) {
      url = a.slice('--url='.length);
    } else if (a.startsWith('wkr_')) {
      expectedWorkerId = a;
    } else if (a.startsWith('-')) {
      die(`unknown argument: ${a}`);
    } else {
      die(`unexpected argument: ${a}. The worker id, if given, must look like wkr_…`);
    }
  }
  return { url: String(url).replace(/\/+$/, ''), expectedWorkerId };
}

/**
 * Identifies the machine to the server. Deliberately plain: hostname, platform and architecture.
 * No serial number, no hardware UUID, no username — the server stores this to tell one enrolled
 * machine from another, and nothing here needs to be more identifying than that.
 */
function hostFingerprint() {
  return `${os.hostname()} (${process.platform}/${process.arch})`;
}

async function main() {
  const { url, expectedWorkerId } = parseArgs(process.argv.slice(2));

  if (!url) {
    die('an API base URL is required: --url <api-base-url>, or WORKER_API_BASE_URL in the '
      + 'environment');
  }
  if (!/^https?:\/\//.test(url)) die(`the URL must start with http:// or https:// — got ${url}`);
  if (expectedWorkerId && !WORKER_ID_SHAPE.test(expectedWorkerId)) {
    die(`${expectedWorkerId} is not of the enrolled shape wkr_<32 hex>`);
  }

  // Read once, then remove it from the environment. Anything that dumps env after this point — a
  // crash reporter, a later child process — does not carry the token.
  const token = process.env.WORKER_ENROLL_TOKEN || '';
  delete process.env.WORKER_ENROLL_TOKEN;

  if (!token) die('WORKER_ENROLL_TOKEN is not set. Run this through `workerctl enroll`.');
  if (!TOKEN_SHAPE.test(token)) {
    // Length and shape only. The token itself is never echoed, even when it is the thing that is
    // wrong, because the commonest cause is a paste that carried adjacent screen text with it.
    die(`the token is ${token.length} characters and does not match wet_<64 alphanumerics>. `
      + 'Almost certainly a mangled paste. Nothing was sent, so it is unspent.');
  }

  // THE ACCOUNT CHECK, BEFORE THE TOKEN IS SPENT.
  //
  // The secret goes into the login Keychain of whoever runs this, and a login Keychain exists only
  // inside its own login session. Enrolling over `su` or `ssh admin@…` stores the credential where
  // the LaunchAgent will never find it, and the only symptom is a worker that authenticates in
  // testing and fails after reboot. Checked here rather than in `workerctl` because this is the
  // process that performs the write.
  if (process.platform !== 'darwin') {
    die(`this stores the credential in the macOS login Keychain and this is ${process.platform}. `
      + 'Run it on the worker machine, in the worker account\'s own login session.');
  }
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    die('refusing to enrol as root: the credential would land in root\'s Keychain, not the worker '
      + 'account\'s.');
  }

  const endpoint = `${url}/api/worker/enroll`;
  let res;
  let body;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, hostFingerprint: hostFingerprint() }),
    });
  } catch (e) {
    die(`could not reach ${endpoint} (${e.message}). The token was not spent.`);
  }

  try {
    body = await res.json();
  } catch (e) {
    die(`${endpoint} answered ${res.status} with a body that is not JSON. `
      + 'Not printing it: an enrolment response carries a credential.');
  }

  if (!res.ok || !body || body.ok !== true) {
    // `code` and `detail` only — chosen fields, never the whole body.
    const code = (body && body.code) || 'no_code';
    const detail = (body && body.detail) || 'no detail given';
    die(`enrolment refused (HTTP ${res.status}, ${code}): ${detail}`);
  }

  const { workerId, secret } = body;
  if (!WORKER_ID_SHAPE.test(String(workerId || ''))) {
    die('the server returned no usable worker id. Not printing the response: it carries a '
      + 'credential.');
  }
  if (!secret || typeof secret !== 'string') {
    die(`the server issued ${workerId} but returned no secret, so there is nothing to store. `
      + 'That identity is now enrolled and must be revoked rather than reused.');
  }

  // THE RE-ENROL GUARD. `workerctl` passes the existing id when an identity is being replaced; a
  // mismatch means the secret about to be written belongs to a DIFFERENT worker than the one the
  // LaunchAgent is configured for, which would install a credential that authenticates as something
  // nobody expected.
  if (expectedWorkerId && workerId !== expectedWorkerId) {
    die(`expected to enrol as ${expectedWorkerId} but the server issued ${workerId}. `
      + 'The secret has NOT been stored. Revoke the new identity, or re-run without the id argument '
      + 'and update the LaunchAgent to match.');
  }

  try {
    KEYCHAIN.writeSecret({ workerId, secret });
  } catch (e) {
    // writeSecret already builds its message from status and stderr only, never stdout.
    die(`${workerId} was enrolled but its secret could not be stored (${e.message}). `
      + 'The token is spent and the secret is not recoverable, so revoke this identity and enrol '
      + 'again rather than retrying.');
  }

  // Deliberately the only thing printed. `workerctl install` needs the id and nothing else.
  console.log(workerId);
}

main().catch((e) => die(e && e.message ? e.message : String(e)));
