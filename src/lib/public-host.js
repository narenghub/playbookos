// PLAYNEXA One — host migration helpers (app.playnexa.ai → one.playnexa.ai).
//
// Everything here is OFF BY DEFAULT. With none of the variables below set, behaviour is identical
// to before this file existed — that is what makes it safe to deploy ahead of the migration, and
// each step of the plan is then a variable change in Railway that can be reverted in seconds.
//
//   BASE_URL             the public origin used in emailed links (invites, intake, reports).
//   ALLOWED_ORIGINS      comma-separated origins for CORS. Unset → today's behaviour (any origin).
//   ONE_REDIRECT_MODE    'off' (default) | 'browser'.
//   ONE_CANONICAL_HOST   the host browsers are sent to, e.g. one.playnexa.ai.
//   ONE_REDIRECT_FROM    comma-separated hosts to redirect FROM, e.g. app.playnexa.ai.
//
// WHY ONE SERVICE, TWO HOSTNAMES, AND NOT A SECOND DEPLOYMENT: the scheduled agents run inside
// this process (node-cron). A second deployment would run every agent twice — duplicate emails to
// customers, duplicate RFQs to suppliers. Both hostnames must reach THIS process.
//
// WHY ONLY BROWSER GETS ARE REDIRECTED: a 301/302 on a POST is commonly replayed as a GET or not
// followed at all, and Stripe treats any 3xx as a failed delivery. Webhooks, API calls, health
// checks and emailed intake links keep being SERVED on every hostname, indefinitely.

'use strict';

// Returns BASE_URL when set, else the caller's existing fallback — unchanged per call site, so
// introducing the helper changes nothing until BASE_URL is set.
function publicBaseUrl(fallback) {
  const v = process.env.BASE_URL;
  return v && v.trim() !== '' ? v : fallback;
}

function list(v) {
  return String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
}

// Options for the `cors` package. Unset ALLOWED_ORIGINS → undefined → cors()'s default (any origin),
// exactly as `app.use(cors())` behaved. Set → only those origins get CORS headers.
function corsOptionsFromEnv(env = process.env) {
  const allowed = list(env.ALLOWED_ORIGINS).map((o) => o.replace(/\/+$/, '').toLowerCase());
  if (allowed.length === 0) return undefined;
  return {
    origin(origin, cb) {
      // Same-origin and non-browser requests carry no Origin header; CORS does not apply to them.
      if (!origin) return cb(null, true);
      cb(null, allowed.includes(origin.replace(/\/+$/, '').toLowerCase()));
    },
  };
}

// Paths that are NEVER redirected, whatever the mode: machine endpoints and long-lived links.
const NEVER_REDIRECT = [/^\/api(\/|$)/, /^\/health(\/|$)/, /^\/bot(\/|$)/, /^\/intake/, /^\/\.well-known\//];

function hostRedirect(env = process.env) {
  return function hostRedirectMiddleware(req, res, next) {
    if ((env.ONE_REDIRECT_MODE || 'off') !== 'browser') return next();
    const target = String(env.ONE_CANONICAL_HOST || '').trim().toLowerCase();
    const from = list(env.ONE_REDIRECT_FROM).map((h) => h.toLowerCase());
    if (!target || from.length === 0) return next();
    const host = String(req.hostname || '').toLowerCase();
    if (!from.includes(host) || host === target) return next();
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (NEVER_REDIRECT.some((re) => re.test(req.path))) return next();
    // Browser navigations only: anything not asking for HTML (fetch/XHR, scripts, images) is served.
    if (!String(req.headers.accept || '').includes('text/html')) return next();
    // 302 (temporary) during the initial rollout, per the approved plan; becomes 301 only later.
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, `https://${target}${req.originalUrl}`);
  };
}

module.exports = { publicBaseUrl, corsOptionsFromEnv, hostRedirect, NEVER_REDIRECT };
