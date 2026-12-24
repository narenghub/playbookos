// ── WHICH SUBMISSION IS THIS ALERT ABOUT? ONLY THE STOREFRONT CAN SAY ────────
//
// The storefront delivers each website enquiry twice: directly, with external_ref "abiozen:rfq:123", and as
// an alert email to sales@. The alert carries the same reference in one header, signed with the secret the
// two services already share (PLAYBOOKOS_WEBHOOK_SECRET):
//
//   X-Abiozen-Enquiry: v1 ref=abiozen:rfq:123 buyer=<base64url of the buyer's address> sig=<hex hmac>
//
// The signature covers the company, the reference and the buyer, so none of the three can be exchanged.
// Nothing else counts: not the From address, not the same buyer, product and quantity. Two genuine
// enquiries can be identical, and only the reference tells them apart.
'use strict';

const crypto = require('crypto');

const HEADER = 'X-Abiozen-Enquiry';
const COMPANY = 'abiozen';
const REF_RE = /^[a-z0-9-]{1,40}:[a-z]{1,20}:[A-Za-z0-9_.-]{1,100}$/;
const signed = (company, ref, buyer) => `enquiry-alert|v1|${company}|${ref}|${buyer}`;
const sign = ({ ref, buyer, secret, company = COMPANY }) => crypto.createHmac('sha256', secret)
  .update(signed(company, ref, String(buyer).trim().toLowerCase())).digest('hex');
const build = ({ ref, buyer, secret, company = COMPANY }) => `v1 ref=${ref} buyer=${Buffer.from(String(buyer).trim().toLowerCase()).toString('base64url')} sig=${sign({ ref, buyer, secret, company })}`;

/** { ok, ref, buyer } or { ok: false, reason }. `values` is every occurrence of the header. */
function verify(values, { secret = process.env.PLAYBOOKOS_WEBHOOK_SECRET, company = COMPANY } = {}) {
  const list = (values || []).filter((v) => String(v || '').trim());
  if (!list.length) return { ok: false, reason: 'no_reference' };
  if (list.length > 1) return { ok: false, reason: 'malformed_reference' };
  const m = /^v1\s+ref=(\S{1,170})\s+buyer=([A-Za-z0-9_-]{4,400})\s+sig=([0-9a-f]{64})$/.exec(String(list[0]).trim());
  if (!m || !REF_RE.test(m[1])) return { ok: false, reason: 'malformed_reference' };
  if (!secret) return { ok: false, reason: 'reference_cannot_be_checked' };
  const buyer = Buffer.from(m[2], 'base64url').toString('utf8');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyer)) return { ok: false, reason: 'malformed_reference' };
  if (!m[1].startsWith(`${company}:`)) return { ok: false, reason: 'reference_of_another_company' };
  const want = Buffer.from(sign({ ref: m[1], buyer, secret, company })); const got = Buffer.from(m[3]);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return { ok: false, reason: 'forged_reference' };
  return { ok: true, ref: m[1], buyer };
}
module.exports = { HEADER, COMPANY, REF_RE, build, verify };
