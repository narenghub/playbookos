// ── THE ONLY WORDS AN AGENT MAY SEND WITHOUT A PERSON READING THEM FIRST ─────
//
// Founder, 23 Dec 2026: "Establish approved communication templates and clearly defined authorization
// limits before enabling automatic sending."
//
// A standing policy names templates as `id@digest`. The digest covers the exact wording, so changing a
// comma here withdraws the authorization until the founder approves the new text. Nothing a model wrote
// can pass: verify() renders the template again from its fields and compares the result, byte for byte,
// with the letter that is about to leave.
//
// The fields come from strangers (a web form), so they are reduced to plain words here. A name or a
// product carrying a link, an address or a phone number is replaced by neutral text: otherwise our own
// approved letter would deliver somebody else's message to whatever address they typed.
'use strict';

const crypto = require('crypto');

const SIGN = '\n\nKind regards,\nAbiozen Sales\n\nThis reply was prepared by our automated sales assistant. Reply with the word PERSON and a colleague will take over.';

const DETAILS = Object.freeze({
  organisation: 'Your organisation\'s registered name and address',
  website: 'Your organisation\'s website',
  end_user: 'The end user and manufacturing site, if different',
  intended_use: 'The intended use (research, development or manufacturing)',
  specification: 'The specification or purity you need',
  grade: 'Any pharmacopoeial grade you need',
  documents: 'The documents you need',
  quantity: 'The quantity, and whether this is a single or a repeat requirement',
  delivery_country: 'The delivery country and any import licence requirement',
  timeline: 'The date you need it',
});
const FIRST = ['organisation', 'website', 'intended_use', 'specification', 'documents', 'quantity', 'delivery_country', 'timeline'];

const SUBJECT = 'Your enquiry: {{product}}';
const TEMPLATES = Object.freeze({
  first_reply: { subject: SUBJECT, details: FIRST,
    body: `Dear {{name}},\n\nThank you for your enquiry about {{product}}.\n\nAbiozen supplies registered businesses and research institutions. So that we can check sourcing and documentation, could you please send us:\n\n{{details}}\n\nWe will confirm availability, documents, price and lead time only once we have checked them.${SIGN}` },
  missing_details: { subject: SUBJECT,
    body: `Dear {{name}},\n\nThank you for your reply about {{product}}. To take this further we still need:\n\n{{details}}${SIGN}` },
  details_received: { subject: SUBJECT,
    body: `Dear {{name}},\n\nThank you. We have your details for {{product}} and a colleague will review them. We will write to you once sourcing and documentation have been checked.${SIGN}` },
  handover: { subject: SUBJECT,
    body: 'Dear {{name}},\n\nThank you for your message about {{product}}. A colleague will read it and reply to you.\n\nKind regards,\nAbiozen Sales' },
  follow_up_1: { subject: SUBJECT,
    body: `Dear {{name}},\n\nDo you still need {{product}}? If so, please reply with any details you have not yet sent and we will continue.${SIGN}` },
  follow_up_2: { subject: SUBJECT,
    body: `Dear {{name}},\n\nI am following up on your enquiry about {{product}}. Has anything changed in the quantity, or in the date you need it?${SIGN}` },
  follow_up_3: { subject: SUBJECT,
    body: `Dear {{name}},\n\nThis is our last message about {{product}} unless we hear from you. You are welcome to reply at any time and we will pick it up again.${SIGN}` },
});

const digestOf = (id) => crypto.createHash('sha256')
  .update(JSON.stringify([id, TEMPLATES[id].subject, TEMPLATES[id].body, TEMPLATES[id].details || null, DETAILS])).digest('hex').slice(0, 16);
const ref = (id) => `${id}@${digestOf(id)}`;
const allRefs = () => Object.keys(TEMPLATES).map(ref);

// Anything that points somewhere: a link, an address, a domain, a long number that is not a CAS number.
const POINTS_ELSEWHERE = /https?:|www\.|@|\b[a-z0-9-]+\.(?:[a-z]{2,24})(?:\b|\/)|(?:\d[\s().-]?){8,}/i;
const CAS = /\b\d{2,7}-\d{2}-\d\b/g;
function plain(value, allowed, max, fallback) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (!s || s.length > max || !allowed.test(s) || POINTS_ELSEWHERE.test(s.replace(CAS, ''))) return fallback;
  return s;
}
const safeName = (v) => plain(v, /^[\p{L}\p{M}][\p{L}\p{M} .'’-]*$/u, 60, 'Customer');
const safeProduct = (v) => plain(v, /^[\p{L}\p{M}\p{N} ,.'’()[\]/+:-]+$/u, 100, 'your product');

function render(id, { name, product, details } = {}) {
  const t = TEMPLATES[id];
  if (!t) throw new Error(`no such template: ${id}`);
  const keys = (t.details || details || []).filter((k) => Object.prototype.hasOwnProperty.call(DETAILS, k));
  if (t.body.includes('{{details}}') && !keys.length) throw new Error(`${id} needs at least one detail to ask for`);
  const fields = { name: safeName(name), product: safeProduct(product), details: t.body.includes('{{details}}') ? [...new Set(keys)] : [] };
  const list = fields.details.map((k, i) => `${i + 1}. ${DETAILS[k]}`).join('\n');
  const fill = (s) => s.split('{{name}}').join(fields.name).split('{{product}}').join(fields.product).split('{{details}}').join(list);
  return { subject: fill(t.subject), body: fill(t.body), template: { ref: ref(id), id, fields } };
}

/** Is this frozen letter exactly an approved template, with nothing added? Pure. */
function verify(payload, allowedRefs) {
  const t = payload && payload.template;
  if (!t || !t.id || !TEMPLATES[t.id]) return { ok: false, reason: 'not_a_template_letter' };
  if (t.ref !== ref(t.id)) return { ok: false, reason: 'template_wording_changed' };
  if (!Array.isArray(allowedRefs) || !allowedRefs.includes(t.ref)) return { ok: false, reason: `template_not_authorized:${t.id}` };
  let again;
  try { again = render(t.id, t.fields); } catch { return { ok: false, reason: 'template_fields_unreadable' }; }
  if (again.subject !== payload.subject || again.body !== payload.body_text) return { ok: false, reason: 'letter_differs_from_template' };
  const html = String(payload.html || '');
  const links = [...html.matchAll(/href\s*=\s*["']?([^"'\s>]+)/gi)].map((m) => m[1]);
  if (links.some((l) => l !== 'mailto:sales@abiozen.com')) return { ok: false, reason: 'letter_carries_a_link' };
  const seen = html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;|&#\d+;/gi, ' ');
  const rest = seen.replace(/sales@abiozen\.com|abiozen\.com/gi, ' ').replace(CAS, ' ');
  if (/https?:|www\.|@/i.test(rest)) return { ok: false, reason: 'letter_carries_an_address' };
  if ((payload.attachments || []).length || payload.cc) return { ok: false, reason: 'letter_carries_a_copy_or_attachment' };
  return { ok: true, id: t.id };
}

module.exports = { TEMPLATES, DETAILS, render, verify, ref, allRefs, safeName, safeProduct };
