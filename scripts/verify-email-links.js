#!/usr/bin/env node
// READ-ONLY. For every place the app builds a link that goes into an email, report the origin it
// will actually use with THIS process's environment, and whether that origin resolves in DNS.
// Writes nothing, sends nothing, makes no HTTP request. Exit 0 = every emailed link points at an
// https origin that resolves; exit 1 = at least one would be broken.
//
//   railway ssh --service playbookos 'node /app/scripts/verify-email-links.js'
//   echo $?
'use strict';

const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const { publicBaseUrl } = require('../src/lib/public-host');

const ROOT = path.join(__dirname, '..', 'src');
const CALL = /publicBaseUrl\(\s*'([^']+)'\s*\)/g;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js') && !e.name.endsWith('.test.js')) out.push(p);
  }
  return out;
}

(async () => {
  const sites = [];
  for (const f of walk(ROOT)) {
    const lines = fs.readFileSync(f, 'utf8').split('\n');
    lines.forEach((l, i) => {
      for (const m of l.matchAll(CALL)) sites.push({ where: `${path.relative(path.join(__dirname, '..'), f)}:${i + 1}`, fallback: m[1] });
    });
  }
  const resolved = new Map();
  async function resolves(host) {
    if (!resolved.has(host)) resolved.set(host, await dns.lookup(host).then(() => true, () => false));
    return resolved.get(host);
  }
  console.log(`BASE_URL ${process.env.BASE_URL ? 'is set' : 'is NOT set'}; ${sites.length} emailed-link call sites`);
  let bad = 0;
  const byOrigin = new Map();
  for (const s of sites) {
    const origin = publicBaseUrl(s.fallback);
    if (!byOrigin.has(origin)) byOrigin.set(origin, []);
    byOrigin.get(origin).push(s.where);
  }
  for (const [origin, where] of byOrigin) {
    let ok = true;
    let why = '';
    try {
      const u = new URL(origin);
      if (u.protocol !== 'https:') { ok = false; why = 'not https'; }
      else if (/^(localhost|127\.|\[::1\])/.test(u.hostname)) { ok = false; why = 'localhost'; }
      else if (!(await resolves(u.hostname))) { ok = false; why = 'does not resolve in DNS'; }
    } catch { ok = false; why = 'not a URL'; }
    if (!ok) bad += where.length;
    console.log(`${ok ? 'OK  ' : 'FAIL'}  ${origin}${why ? `  (${why})` : ''}  ← ${where.length} site(s)`);
    for (const w of where) console.log(`        ${w}`);
  }
  console.log(bad ? `\n${bad} emailed link(s) would be broken.` : '\nEvery emailed link points at a resolving https origin.');
  process.exit(bad ? 1 : 0);
})();
