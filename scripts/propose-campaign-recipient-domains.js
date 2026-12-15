#!/usr/bin/env node
'use strict';

// Derive the campaign policy's `recipient_domains` allowlist from contacts that the send path
// would actually accept, so the founder approves a list the gate will honour rather than one
// assembled by hand and refused at the first send.
//
// ── WHY THE DOMAIN COMES FROM THE EMAIL, NOT research_organizations.primary_domain ──────────
//
// `primary_domain` is the organization's marketing domain. The address that gets MAILED is
// research_contacts.email, and the two diverge constantly: a scientist at a teaching hospital
// publishes an address on a university domain while the org's primary_domain is the hospital's.
// An allowlist built from primary_domain would therefore refuse the very recipients it was
// derived from — `recipient_domains` is matched against the payload's addresses, nothing else.
// So the domain is taken from the email itself and primary_domain is reported only as context.
//
// ── WHY PROVENANCE IS SPLIT RATHER THAN SUMMED ──────────────────────────────────────────────
//
// campaign-bridge accepts two statuses and they are NOT the same kind of fact:
//
//   verified              — a data broker (Apollo) says the mailbox exists. A deliverability
//                           claim about an address, bought from a third party.
//   institution_published — the founder attested that the institution itself published the
//                           address on its own page, recorded on the row (email_attested_by /
//                           _at / email_attestation).
//
// A single "N verified recipients" total would let broker-sourced addresses ride in on the
// authority of founder-attested ones. They are counted and listed separately, and the script
// says which is which, because the decision to mail a bought address is the founder's to make
// knowingly.
//
// Read-only unless --apply is passed. --apply writes ONLY the recipient_domains array of the
// named policy in data/autonomy-policies-initial.json; it never proposes, approves or enacts
// anything, and it never sends.

const fs = require('fs');
const path = require('path');

const POLICY_FILE = path.join(__dirname, '..', 'data', 'autonomy-policies-initial.json');
const DEFAULT_POLICY_ID = 'abz-C-commercial-campaign';

// RFC 2606 / RFC 6761 reserved — can never resolve. `.invalid` is the one that matters here:
// the LinkedIn-capture path in a sibling product synthesizes `@…​.invalid` placeholders, and a
// single such domain in an allowlist is a guaranteed hard bounce against the campaign's own
// bounce threshold, which terminates the campaign for every other recipient.
const RESERVED_TLDS = Object.freeze(['invalid', 'test', 'example', 'localhost']);

// A free-mail domain in a B2B allowlist admits every stranger with that provider — the allowlist
// stops being an allowlist. Listed rather than pattern-matched: a guess here silently widens the
// permitted recipient set, which is the opposite of what this bound is for.
const FREE_MAIL = Object.freeze([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'hotmail.com', 'outlook.com',
  'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'mac.com', 'proton.me',
  'protonmail.com', 'gmx.com', 'gmx.net', 'mail.com', 'zoho.com', 'yandex.com', 'qq.com',
  '163.com', '126.com',
]);

const SENDABLE = Object.freeze(['verified', 'institution_published']);

function domainOf(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!s) return null;
  const angled = s.match(/<([^>]+)>\s*$/);
  const addr = (angled ? angled[1] : s).trim();
  if (/\s/.test(addr)) return null;
  const at = addr.lastIndexOf('@');
  if (at <= 0 || at === addr.length - 1) return null;
  if (addr.indexOf('@') !== at) return null;          // two @ — not an address
  const d = addr.slice(at + 1);
  if (!d.includes('.') || d.startsWith('.') || d.endsWith('.') || d.includes('..')) return null;
  if (d.includes('*')) return null;                   // would be refused as non-literal
  return d;
}

function classify(domain) {
  const tld = domain.slice(domain.lastIndexOf('.') + 1);
  if (RESERVED_TLDS.includes(tld)) return 'reserved_tld';
  if (FREE_MAIL.includes(domain)) return 'free_mail';
  return 'eligible';
}

async function main() {
  const argv = process.argv.slice(2);
  const apply = argv.includes('--apply');
  const idArg = argv.find((a) => a.startsWith('--policy='));
  const policyId = idArg ? idArg.slice('--policy='.length) : DEFAULT_POLICY_ID;

  const db = require('../src/lib/db');

  let rows;
  try {
    // One joined read so a contact and its organization cannot drift between two queries.
    const res = await db.query(
      `SELECT rc.email,
              rc.email_status,
              rc.email_attested_by,
              rc.email_attested_at,
              ro.display_name,
              ro.primary_domain
         FROM research_contacts rc
    LEFT JOIN research_organizations ro ON ro.id = rc.organization_id
        WHERE rc.email IS NOT NULL
          AND rc.email <> ''
          AND rc.email_status = ANY($1)
        ORDER BY rc.email_status, rc.email`,
      [SENDABLE],
    );
    rows = res.rows || [];
  } catch (e) {
    if (e && e.code === '42P01') {
      console.error('REFUSED: research_contacts does not exist in this database.');
      console.error('  This script reads prospect records; it cannot invent them.');
      process.exit(2);
    }
    if (e && e.code === '42703') {
      console.error(`REFUSED: a column this read needs does not exist (${e.message}).`);
      console.error('  The attestation columns arrive with the Cloud Office migration.');
      process.exit(2);
    }
    console.error(`REFUSED: the read failed (${(e && e.message) || 'unknown'}).`);
    process.exit(2);
  }

  // domain -> { verified:Set<addr>, institution_published:Set<addr>, orgs:Set, unattested:[] }
  const byDomain = new Map();
  const dropped = { reserved_tld: new Map(), free_mail: new Map(), unparseable: [] };

  for (const r of rows) {
    const d = domainOf(r.email);
    if (!d) { dropped.unparseable.push(r.email); continue; }
    const verdict = classify(d);
    if (verdict !== 'eligible') {
      const m = dropped[verdict];
      m.set(d, (m.get(d) || 0) + 1);
      continue;
    }
    if (!byDomain.has(d)) {
      byDomain.set(d, {
        verified: new Set(), institution_published: new Set(), orgs: new Set(), unattested: [],
      });
    }
    const e = byDomain.get(d);
    e[r.email_status].add(String(r.email).trim().toLowerCase());
    if (r.display_name) e.orgs.add(r.display_name);
    // An institution_published row with no recorded attestor is the status without the fact that
    // justifies it. Surfaced per-domain rather than dropped silently.
    if (r.email_status === 'institution_published' && !r.email_attested_by) {
      e.unattested.push(String(r.email).trim().toLowerCase());
    }
  }

  const domains = [...byDomain.keys()].sort();

  console.log('CAMPAIGN RECIPIENT DOMAINS — derived from sendable contacts');
  console.log(`  source rows (email_status IN ${JSON.stringify(SENDABLE)}): ${rows.length}`);
  console.log(`  eligible domains: ${domains.length}`);
  console.log('');

  if (!domains.length) {
    console.log('  No eligible domains. The campaign policy must stay HELD:');
    console.log('  bounds.recipient_domains is a mandatory commercial limit and an empty array');
    console.log('  is refused as recipient_domains_malformed, so no send can occur.');
  }

  let totalVerified = 0;
  let totalAttested = 0;
  let totalUnattested = 0;

  for (const d of domains) {
    const e = byDomain.get(d);
    const v = e.verified.size;
    const p = e.institution_published.size;
    totalVerified += v;
    totalAttested += p;
    totalUnattested += e.unattested.length;
    const orgs = [...e.orgs].sort().slice(0, 3).join(', ');
    console.log(`  ${d}`);
    console.log(`      broker-verified: ${v}    founder-attested: ${p}`);
    if (orgs) console.log(`      organizations: ${orgs}${e.orgs.size > 3 ? ` (+${e.orgs.size - 3})` : ''}`);
    if (e.unattested.length) {
      console.log(`      WARNING: ${e.unattested.length} marked institution_published with no recorded attestor`);
    }
    const pd = [...e.orgs].length && rows.find((r) => domainOf(r.email) === d && r.primary_domain);
    if (pd && pd.primary_domain && String(pd.primary_domain).toLowerCase() !== d) {
      console.log(`      note: organization primary_domain is ${pd.primary_domain} — the allowlist uses the mailed domain`);
    }
  }

  console.log('');
  console.log('  PROVENANCE SPLIT');
  console.log(`      broker-verified addresses (Apollo deliverability claim): ${totalVerified}`);
  console.log(`      founder-attested addresses (institution published it):   ${totalAttested}`);
  if (totalUnattested) {
    console.log(`      of those attested, WITHOUT a recorded attestor:          ${totalUnattested}`);
  }
  console.log('      These are different kinds of fact. Mailing a bought address is a');
  console.log('      founder decision; this script does not make it.');

  for (const kind of ['reserved_tld', 'free_mail']) {
    const m = dropped[kind];
    if (!m.size) continue;
    const label = kind === 'reserved_tld'
      ? 'EXCLUDED — reserved TLD, can never resolve (guaranteed bounce)'
      : 'EXCLUDED — free-mail provider, would admit every stranger at that provider';
    console.log('');
    console.log(`  ${label}`);
    for (const [d, n] of [...m.entries()].sort()) console.log(`      ${d}  (${n})`);
  }
  if (dropped.unparseable.length) {
    console.log('');
    console.log(`  EXCLUDED — not a well-formed address: ${dropped.unparseable.length}`);
    for (const a of dropped.unparseable.slice(0, 10)) console.log(`      ${JSON.stringify(a)}`);
  }

  console.log('');
  console.log('  POLICY BLOCK');
  console.log(`      "recipient_domains": ${JSON.stringify(domains)}`);

  if (!apply) {
    console.log('');
    console.log('  Read-only. Re-run with --apply to write this into');
    console.log(`  data/autonomy-policies-initial.json for policy ${policyId}.`);
    console.log('  --apply edits that file only. It does not propose, approve, enact or send.');
    await db.close?.();
    return;
  }

  if (!domains.length) {
    console.error('');
    console.error('REFUSED: --apply with zero eligible domains would write an empty allowlist,');
    console.error('  which withinBounds refuses as recipient_domains_malformed. Nothing written.');
    process.exit(3);
  }

  const raw = fs.readFileSync(POLICY_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  const list = Array.isArray(parsed) ? parsed : parsed.policies;
  if (!Array.isArray(list)) {
    console.error('REFUSED: could not locate the policy array in the file.');
    process.exit(3);
  }
  const target = list.find((p) => p && (p.id === policyId || p.policy_id === policyId));
  if (!target) {
    console.error(`REFUSED: no policy with id ${policyId} in ${POLICY_FILE}.`);
    process.exit(3);
  }

  const bounds = target.bounds || (target._limits && target._limits.bounds);
  if (!bounds || typeof bounds !== 'object') {
    console.error(`REFUSED: policy ${policyId} has no bounds object to write into.`);
    process.exit(3);
  }

  const before = JSON.stringify(bounds.recipient_domains);
  bounds.recipient_domains = domains;
  fs.writeFileSync(POLICY_FILE, `${JSON.stringify(parsed, null, 2)}\n`);
  console.log('');
  console.log(`  WROTE ${policyId}.bounds.recipient_domains`);
  console.log(`      before: ${before}`);
  console.log(`      after:  ${JSON.stringify(domains)}`);
  console.log('  Review the diff before committing — --apply reformats the file it writes.');

  await db.close?.();
}

main().catch((e) => {
  console.error(`REFUSED: ${(e && e.stack) || e}`);
  process.exit(1);
});
