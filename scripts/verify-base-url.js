#!/usr/bin/env node
// READ-ONLY. Reports the public-host configuration the running service will use, and exits non-zero
// if emailed links would point somewhere wrong. Writes nothing, sends nothing.
//
//   railway ssh --service playbookos 'node /app/scripts/verify-base-url.js'
//   echo $?
//
// Exit 0 = BASE_URL is set to an https origin this service answers on.
// Exit 1 = BASE_URL is unset (links fall back per call site — six email templates to
//          http://localhost:3000) or is not an https origin.
'use strict';

const { publicBaseUrl } = require('../src/lib/public-host');

const v = process.env.BASE_URL;
const set = typeof v === 'string' && v.trim() !== '';
const KNOWN = ['one.playnexa.ai', 'app.playnexa.ai', 'playbook.abiozen.com', 'playbookos-production.up.railway.app'];

console.log(`BASE_URL           ${set ? v : '(unset)'}`);
console.log(`ALLOWED_ORIGINS    ${process.env.ALLOWED_ORIGINS || '(unset — CORS allows any origin, as today)'}`);
console.log(`ONE_REDIRECT_MODE  ${process.env.ONE_REDIRECT_MODE || '(unset — off)'}`);
console.log(`BRAND              ${process.env.BRAND || '(unset — current branding)'}`);
console.log(`email footer link  ${publicBaseUrl('http://localhost:3000')}`);

let ok = true;
if (!set) {
  console.log('FAIL  BASE_URL is unset: six email templates would link to http://localhost:3000.');
  ok = false;
} else {
  let u = null;
  try { u = new URL(v); } catch { /* invalid */ }
  if (!u || u.protocol !== 'https:') { console.log('FAIL  BASE_URL is not an https URL.'); ok = false; }
  else if (!KNOWN.includes(u.hostname)) console.log(`WARN  ${u.hostname} is not one of the known hosts (${KNOWN.join(', ')}).`);
  else console.log(`OK    links point to ${u.origin}`);
}
process.exit(ok ? 0 : 1);
