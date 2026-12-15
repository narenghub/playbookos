'use strict';
// Founder attestation (directive 2026-12-14) and what it unlocks. The property: an address counts
// as sendable through 'institution_published' only for the dataset's published, sendable contacts,
// only with the attestation recorded on the row, and the send gate checks that record itself.
const { test } = require('node:test');
const assert = require('node:assert');
const A = require('./first20-attest');
const bridge = require('../agents/demand-pipeline/campaign-bridge');
const RV = require('../office/recipient-verification');

function db(rows) {
  const calls = [];
  const query = async (sql, p) => {
    calls.push({ sql, p });
    if (/^\s*UPDATE research_contacts/.test(sql)) {
      const r = rows[p[0]];
      if (r && r.email === p[1] && r.email_status === 'unverified') {
        Object.assign(r, { email_status: p[2], email_attested_by: p[3], email_attested_at: p[4] });
        return { rows: [{ id: p[0] }] };
      }
      return { rows: [] };
    }
    if (/SELECT email, email_status FROM research_contacts/.test(sql)) return { rows: rows[p[0]] ? [rows[p[0]]] : [] };
    return { rows: [] };
  };
  return { query, calls };
}
const seeded = () => Object.fromEntries(A.attestableContacts('medchem')
  .map((c) => [c.id, { email: c.email, email_status: 'unverified' }]));

// 12, not 14. Two addresses were withheld on 2026-12-15 because their org-level `source` URL sat
// on a third party — a conference-hosted CV and a journal author-info tab — which the
// "published by the institution itself on its own pages" attestation cannot truthfully cover.
// attestableContacts requires sendable===true AND how==='published_plaintext', and both were
// changed, so each row is excluded twice over.
test('the medchem dataset yields exactly its 12 published, sendable contacts', () => {
  const list = A.attestableContacts('medchem');
  assert.equal(list.length, 12);
  assert.equal(new Set(list.map((c) => c.id)).size, 12);
});

test('without the exact attestation text, an actor and a known dataset, nothing is written', async () => {
  const { query, calls } = db(seeded());
  assert.equal((await A.attestInstitutionPublished({ query, dataset: 'medchem', attestedBy: 'naren@abiozen.com', confirm: 'yes' })).refusal, 'attestation_text_required');
  assert.equal((await A.attestInstitutionPublished({ query, dataset: 'medchem', confirm: A.ATTESTATION })).refusal, 'no_attesting_actor');
  assert.equal((await A.attestInstitutionPublished({ query, dataset: 'nope', attestedBy: 'n', confirm: A.ATTESTATION })).refusal, 'unknown_dataset');
  assert.equal(calls.length, 0);
});

test('attestation marks the 12 and records who and when; a repeat changes nothing', async () => {
  const rows = seeded();
  const { query, calls } = db(rows);
  const r = await A.attestInstitutionPublished({ query, dataset: 'medchem', attestedBy: 'naren@abiozen.com', confirm: A.ATTESTATION });
  assert.equal(r.attested.length, 12);
  for (const row of Object.values(rows)) {
    assert.equal(row.email_status, 'institution_published');
    assert.equal(row.email_attested_by, 'naren@abiozen.com');
    assert.ok(row.email_attested_at);
  }
  // Every write is by explicit id and still requires 'unverified'.
  for (const c of calls.filter((x) => /^\s*UPDATE/.test(x.sql))) {
    assert.match(c.sql, /WHERE id = \$1 AND lower\(email\) = \$2 AND email_status = 'unverified'/);
  }
  const again = await A.attestInstitutionPublished({ query, dataset: 'medchem', attestedBy: 'naren@abiozen.com', confirm: A.ATTESTATION });
  assert.equal(again.attested.length, 0);
  assert.equal(again.already_attested.length, 12);
});

test('a provider-verified row or a changed address is left alone and reported', async () => {
  const rows = seeded();
  const ids = Object.keys(rows);
  rows[ids[0]].email_status = 'verified';
  rows[ids[1]].email = 'someone.else@example.edu';
  const { query } = db(rows);
  const r = await A.attestInstitutionPublished({ query, dataset: 'medchem', attestedBy: 'n', confirm: A.ATTESTATION });
  // 10 = the 12 attestable minus the two this test deliberately disqualifies above. It was 12 when
  // the dataset had 14 attestable; the relationship, not the literal, is what this test is about.
  assert.equal(r.attested.length, 10);
  assert.equal(r.not_attested.length, 2);
  assert.equal(rows[ids[0]].email_status, 'verified');
});

const draft = (email_status) => ({ outreach_id: 'o1', subject: 's', body: 'b', email: 'a@uni.edu', email_status });

test('the bridge accepts verified and institution_published, and nothing else', () => {
  assert.equal(bridge.judgeDraft(draft('verified')).fit, true);
  assert.equal(bridge.judgeDraft(draft('institution_published')).fit, true);
  for (const s of ['unverified', 'likely_to_engage', null, 'Institution_Published']) {
    assert.equal(bridge.judgeDraft(draft(s)).fit, false, `status ${s} must not be sendable`);
  }
});

test('the bridge loads drafts that have no clinical study', () => {
  // An inner join on clinical_studies silently dropped every institution-originated draft.
  const src = require('fs').readFileSync(require.resolve('../agents/demand-pipeline/campaign-bridge'), 'utf8');
  assert.match(src, /LEFT JOIN clinical_studies cs ON cs\.id = ro\.study_id/);
  assert.doesNotMatch(src, /\n\s*JOIN clinical_studies/);
});

const rcRow = (over) => ({ query: async () => ({ rows: [{ id: 'rc_1', email: 'a@uni.edu', ...over }] }) });

test('the send gate accepts institution_published only with the attestation on the row', async () => {
  const ok = await RV.resolveResearchContact('rc_1', rcRow({ email_status: 'institution_published', email_attested_by: 'naren@abiozen.com', email_attested_at: '2026-12-14T17:00:00Z' }));
  assert.equal(ok.verified, true);
  const noWho = await RV.resolveResearchContact('rc_1', rcRow({ email_status: 'institution_published', email_attested_by: null, email_attested_at: '2026-12-14T17:00:00Z' }));
  assert.equal(noWho.verified, false);
  assert.equal(noWho.reason, 'record_address_unverified');
  const noWhen = await RV.resolveResearchContact('rc_1', rcRow({ email_status: 'institution_published', email_attested_by: 'n', email_attested_at: null }));
  assert.equal(noWhen.verified, false);
  const unverified = await RV.resolveResearchContact('rc_1', rcRow({ email_status: 'unverified', email_attested_by: 'n', email_attested_at: 'x' }));
  assert.equal(unverified.verified, false);
});
