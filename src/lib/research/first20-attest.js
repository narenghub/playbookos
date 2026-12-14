'use strict';
// ── FOUNDER ATTESTATION: "THE INSTITUTION PUBLISHED THIS ADDRESS" ─────────────
//
// Founder directive 2026-12-14 (fix both, then deploy). The first-20 import writes every contact
// as email_status 'unverified' on purpose: published-by-the-institution is better than a broker's
// guess, but it is not a provider's deliverability check. The campaign bridge and the send gate
// accepted only 'verified', so the medicinal-chemistry campaign could never reach approval.
//
// This module records the founder's attestation, per contact, and nothing more:
//   - only contacts in the named dataset that the dataset marks sendable AND obtained as
//     'published_plaintext' (re-read on the institution's own page);
//   - only rows still 'unverified' whose recorded address equals the dataset's address — a row
//     whose address changed, or that a provider already verified, is left alone and reported;
//   - who, when and the words attested are written onto the row the status governs.
// It sends nothing and prepares nothing.
const crypto = require('crypto');

const STATUS = 'institution_published';
const ATTESTATION = 'I attest that each address was published by the institution itself on its own pages';
const DATASETS = Object.freeze({
  medchem: () => require('./first20-medchem-dataset'),
  metabolomics: () => require('./first20-dataset'),
});
// Same derivation as first20-import — the id is the address, so a different address is a different row.
const contactIdOf = (email) => `rc_${crypto.createHash('sha1').update(email.toLowerCase()).digest('hex').slice(0, 20)}`;

function attestableContacts(dataset) {
  const load = DATASETS[dataset];
  if (!load) return null;
  const data = load();
  const orgs = data.ORGANIZATIONS || data.organizations || data.ORGS || data;
  const out = [];
  for (const org of Array.isArray(orgs) ? orgs : []) {
    for (const c of org.contacts || []) {
      if (c && c.email && c.sendable === true && c.how === 'published_plaintext') {
        out.push({ id: contactIdOf(c.email), email: c.email.toLowerCase(), organization: org.name });
      }
    }
  }
  return out;
}

async function attestInstitutionPublished({ query, dataset, attestedBy, confirm, now = new Date() }) {
  if (!attestedBy) return { ok: false, refusal: 'no_attesting_actor' };
  if (confirm !== ATTESTATION) {
    return { ok: false, refusal: 'attestation_text_required', required: ATTESTATION };
  }
  const list = attestableContacts(dataset);
  if (!list) return { ok: false, refusal: 'unknown_dataset', permitted: Object.keys(DATASETS) };
  if (!list.length) return { ok: false, refusal: 'dataset_has_no_attestable_contacts' };

  const at = new Date(now).toISOString();
  const report = { ok: true, dataset, status: STATUS, attested_by: attestedBy, attested_at: at,
    attested: [], already_attested: [], not_attested: [] };
  for (const c of list) {
    const u = await query(
      `UPDATE research_contacts
          SET email_status = $3, email_attested_by = $4, email_attested_at = $5, email_attestation = $6
        WHERE id = $1 AND lower(email) = $2 AND email_status = 'unverified'
        RETURNING id`,
      [c.id, c.email, STATUS, attestedBy, at, ATTESTATION]);
    if (u.rows.length === 1) { report.attested.push(c.email); continue; }
    const r = (await query(`SELECT email, email_status FROM research_contacts WHERE id = $1`, [c.id])).rows[0];
    if (r && r.email_status === STATUS) report.already_attested.push(c.email);
    else report.not_attested.push({ email: c.email, reason: r ? `email_status is '${r.email_status}'` : 'not imported' });
  }
  return report;
}

module.exports = { attestInstitutionPublished, attestableContacts, ATTESTATION, STATUS };
