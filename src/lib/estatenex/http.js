// ── ESTATENEX — the only way a connector may fetch anything ───────────────────
//
// Directive 002 §4: identifying User-Agent, robots and access-policy checks, conservative intervals,
// no access-control bypass, bounded retries and collection limits. Every connector gets one of these
// per run and may not use fetch directly (estatenex.test.js sweeps for it).
//
//   • robots.txt is read once per origin. A Disallow covering the path refuses the request. A missing
//     robots.txt (404) allows it — and is RECORDED as "none published", because the absence of a
//     robots file is not permission (that decision is the source's access review, not this file's).
//   • 401, 403 and a CAPTCHA-looking body STOP THE RUN. They are never retried, never worked around.
//   • 429 and 5xx are retried at most `maxRetries` times with growing delay; anything else is final.
//   • `maxRequests` bounds the whole run, retries included.
'use strict';

// Identifying, with a real contact. The address comes from configuration (ESTATENEX_CONTACT_EMAIL),
// never a placeholder: a run refuses to start without it, so no request ever goes out anonymous.
function userAgent(env = process.env) {
  // Tolerates the address pasted as <name@example.com> or with surrounding quotes or a mailto: prefix.
  const contact = String(env.ESTATENEX_CONTACT_EMAIL || '').trim().replace(/^[<"']+|[>"']+$/g, '').trim().replace(/^mailto:/i, '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) return null;
  return `PlayNexaOne-EstateNex/1.0 (internal property research; contact: ${contact})`;
}

class AccessRefused extends Error {
  constructor(msg, detail) { super(msg); this.name = 'AccessRefused'; this.detail = detail; }
}
class LimitReached extends Error {
  constructor(msg) { super(msg); this.name = 'LimitReached'; }
}

// Minimal robots.txt reader: the groups for "*" and for our product token; longest matching rule wins.
function robotsRules(text, token = 'playnexaone-estatenex') {
  const groups = []; let cur = null;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [k, ...rest] = line.split(':'); const v = rest.join(':').trim(); const key = k.trim().toLowerCase();
    if (key === 'user-agent') {
      if (!cur || cur.rules.length) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
    } else if (cur && (key === 'disallow' || key === 'allow')) {
      cur.rules.push({ allow: key === 'allow', path: v });
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== '*' && token.startsWith(a)));
  return (mine.length ? mine : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules);
}
function robotsAllows(rules, pathAndQuery) {
  let best = null;
  for (const r of rules) {
    if (!r.path) continue;                                  // "Disallow:" (empty) allows everything
    if (pathAndQuery.startsWith(r.path) && (!best || r.path.length > best.path.length)) best = r;
  }
  return !best || best.allow;
}

function politeClient({ env = process.env, accessMethod = 'html', minIntervalMs = 3000, maxRequests = 200, maxRetries = 2, timeoutMs = 20000,
  fetchImpl = (...a) => fetch(...a), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now() } = {}) {
  const USER_AGENT = userAgent(env);
  if (!USER_AGENT) throw new AccessRefused('ESTATENEX_CONTACT_EMAIL is not set: collection requires an identifying User-Agent with a real contact');
  let last = 0; let count = 0; const robots = new Map(); const cookies = new Map();
  const notes = [];

  async function raw(url, opts = {}) {
    if (count >= maxRequests) throw new LimitReached(`request limit of ${maxRequests} reached for this run`);
    const wait = last + minIntervalMs - now();
    if (wait > 0) await sleep(wait);
    last = now(); count++;
    const u = new URL(url);
    const headers = { 'User-Agent': USER_AGENT, Accept: opts.accept || 'text/html,application/json;q=0.9' };
    const jar = cookies.get(u.host); if (jar) headers.Cookie = jar;
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { method: opts.method || 'GET', headers: { ...headers, ...(opts.headers || {}) },
        body: opts.body, redirect: 'manual', signal: ctl.signal });
      const set = res.headers.get && res.headers.get('set-cookie');
      if (set) cookies.set(u.host, set.split(/,(?=[^;]+=)/).map((c) => c.split(';')[0].trim()).join('; '));
      const text = await res.text();
      return { status: res.status, text, location: res.headers.get && res.headers.get('location') };
    } finally { clearTimeout(t); }
  }

  // robots.txt governs CRAWLING web pages (access_method 'html'). For a documented API ('api',
  // 'bulk_download') the access basis is the recorded terms of use, not robots.txt — ArcGIS hosted
  // services, for one, answer 403 "Invalid URL" for every non-service path including /robots.txt.
  // That is recorded as a note on every run, not silently skipped.
  async function checkRobots(u) {
    if (accessMethod !== 'html') {
      if (!robots.has(u.origin)) { robots.set(u.origin, []); notes.push(`${u.origin}: documented API — access governed by the recorded terms of use; robots.txt not applicable`); }
      return;
    }
    if (!robots.has(u.origin)) {
      const r = await raw(`${u.origin}/robots.txt`, { accept: 'text/plain' });
      if (r.status === 404 || r.status === 410) { robots.set(u.origin, []); notes.push(`${u.origin}: no robots.txt published`); }
      else if (r.status >= 200 && r.status < 300) robots.set(u.origin, robotsRules(r.text));
      else throw new AccessRefused(`robots.txt for ${u.origin} returned ${r.status}; not proceeding`, { status: r.status });
    }
    if (!robotsAllows(robots.get(u.origin), u.pathname + u.search)) {
      throw new AccessRefused(`robots.txt disallows ${u.pathname}`, { url: u.href });
    }
  }

  async function get(url, opts = {}) {
    const u = new URL(url);
    if (u.protocol !== 'https:') throw new AccessRefused('only https is used');
    await checkRobots(u);
    for (let attempt = 0; ; attempt++) {
      const r = await raw(url, opts);
      if (r.status === 401 || r.status === 403) throw new AccessRefused(`${u.host} refused access (${r.status}); not retried`, { status: r.status });
      if (/captcha|are you a robot|verify you are human/i.test(r.text.slice(0, 20000))) {
        throw new AccessRefused(`${u.host} presented a human-verification challenge; stopping`, { status: r.status });
      }
      if ((r.status === 429 || r.status >= 500) && attempt < maxRetries) { await sleep(minIntervalMs * (attempt + 2)); continue; }
      return r;
    }
  }

  return { get, requests: () => count, notes: () => notes.slice(), USER_AGENT };
}

module.exports = { politeClient, robotsRules, robotsAllows, userAgent, AccessRefused, LimitReached };
