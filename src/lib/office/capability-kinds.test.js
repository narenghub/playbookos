'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const K = require('./capability-kinds');
const CONNECTORS = require('../connectors/schema');

/**
 * The kinds `verified_capabilities` can actually hold, read out of the live DDL.
 *
 * Parsed rather than hard-coded a second time: a second copy of the list is how the consumer and
 * the producer drifted in the first place.
 */
function schemaKinds() {
  const ddl = CONNECTORS.DDL.find((st) =>
    /CREATE TABLE IF NOT EXISTS verified_capabilities\b/.test(st));
  assert.ok(ddl, 'the verified_capabilities DDL must be findable');
  const m = ddl.match(/verified_capabilities_kind_check[\s\S]*?CHECK\s*\(\s*kind IN \(([^)]*)\)/);
  assert.ok(m, 'the kind CHECK must be findable in the DDL');
  return m[1].split(',').map((x) => x.trim().replace(/^'|'$/g, '')).filter(Boolean);
}

const TODAY = '2026-12-06';

const accreditation = (o = {}) => ({
  id: o.id || 'vc-1',
  kind: 'accreditation',
  code: o.code || 'ISO 9001',
  name: o.name || 'Quality management system',
  verification_status: o.verification_status || 'verified',
  evidence_source: o.evidence_source === undefined ? 'certificate 300626010114 (ARS Assessment)' : o.evidence_source,
  valid_to: o.valid_to === undefined ? '2029-06-29' : o.valid_to,
  ...o,
});

const capability = (o = {}) => ({
  id: 'vc-cap-1',
  kind: 'capability',
  code: 'SIL-SYNTHESIS',
  name: 'Stable isotope-labelled compound supply',
  verification_status: 'verified',
  evidence_source: 'supplier agreement',
  valid_to: null,
  ...o,
});

// A real quotation row, shaped as federal_supplier_quotations stores one.
const quotation = (o = {}) => ({
  id: 'fsq-1',
  supplier_name: 'Some Chemical Co',
  unit_price: 300,
  unit_of_issue: 'BX',
  quantity_quoted: 427,
  quoted_at: '2026-12-05',
  evidence_kind: 'written_quotation',
  verified_by: 'naren@abiozen.com',
  ...o,
});

// ── THE SCHEMA AGREEMENT — the defect this module closes ────────────────────────────────────────

test('REGISTRY_KINDS matches the kinds verified_capabilities can actually hold', () => {
  // The whole reason this module exists: the old filter listed 'certification' and
  // 'regulatory_authorization', which the table's CHECK makes unrepresentable. If somebody widens
  // or narrows the CHECK, this fails rather than the consumer silently matching nothing.
  assert.deepEqual([...K.REGISTRY_KINDS].sort(), schemaKinds().sort());
});

test('the two kinds are distinguished, not conflated', () => {
  assert.equal(K.isAccreditation(accreditation()), true);
  assert.equal(K.isCapability(accreditation()), false);
  assert.equal(K.isCapability(capability()), true);
  assert.equal(K.isAccreditation(capability()), false);
});

// ── A SUPPLIER QUOTATION CAN SATISFY NEITHER — item 4's explicit requirement ─────────────────────

test('A SUPPLIER QUOTATION CANNOT SUBSTITUTE FOR A CERTIFICATION', () => {
  const v = K.satisfiesCertificationRequirement(quotation(), { today: TODAY });
  assert.equal(v.ok, false);
  assert.match(v.because, /supplier quotation, not an accreditation/);
  assert.match(v.because, /what we can buy at/);
});

test('an approval-grade, verified quotation still cannot substitute', () => {
  // The strongest quotation the system can hold — written, verified by the Director — is still not
  // an attestation about what this company is authorized to do.
  const v = K.satisfiesCertificationRequirement(
    quotation({ evidence_kind: 'written_quotation', verified_by: 'naren@abiozen.com' }),
    { today: TODAY });
  assert.equal(v.ok, false);
});

test('a quotation dressed up with an accreditation kind is still refused', () => {
  // Quotation shape is checked BEFORE kind, so relabelling does not launder it.
  const v = K.satisfiesCertificationRequirement(
    quotation({ kind: 'accreditation', verification_status: 'verified' }), { today: TODAY });
  assert.equal(v.ok, false);
  assert.match(v.because, /supplier quotation/);
});

// ── A SELF-DECLARED CAPABILITY CANNOT SUBSTITUTE EITHER ─────────────────────────────────────────

test('a verified CAPABILITY does not satisfy a certification requirement', () => {
  const v = K.satisfiesCertificationRequirement(capability(), { today: TODAY });
  assert.equal(v.ok, false);
  assert.match(v.because, /third party attesting/);
});

// ── WHAT DOES SATISFY ───────────────────────────────────────────────────────────────────────────

test('a verified, in-date accreditation with evidence satisfies', () => {
  const v = K.satisfiesCertificationRequirement(accreditation(), { today: TODAY });
  assert.equal(v.ok, true);
  assert.match(v.because, /ISO 9001/);
});

test('a PENDING accreditation is an intention, not a qualification', () => {
  // ISO/IEC 27001 is exactly this today: cited, pending documentary verification.
  const v = K.satisfiesCertificationRequirement(
    accreditation({ verification_status: 'pending' }), { today: TODAY });
  assert.equal(v.ok, false);
  assert.match(v.because, /not verified/);
});

test('a PLANNED accreditation does not qualify', () => {
  // ISO/IEC 17025 for the Buffalo Grove laboratory is an approved target, not a holding.
  const v = K.satisfiesCertificationRequirement(
    accreditation({ code: 'ISO/IEC 17025', verification_status: 'planned' }), { today: TODAY });
  assert.equal(v.ok, false);
});

test('an EXPIRED accreditation does not qualify, and says when it lapsed', () => {
  const v = K.satisfiesCertificationRequirement(
    accreditation({ valid_to: '2026-11-30' }), { today: TODAY });
  assert.equal(v.ok, false);
  assert.match(v.because, /expired on 2026-11-30/);
});

test('an accreditation with no expiry is open-ended, not expired', () => {
  const v = K.satisfiesCertificationRequirement(accreditation({ valid_to: null }), { today: TODAY });
  assert.equal(v.ok, true);
});

test('verified with no evidence source names the constraint that should have stopped it', () => {
  const v = K.satisfiesCertificationRequirement(
    accreditation({ evidence_source: null }), { today: TODAY });
  assert.equal(v.ok, false);
  assert.match(v.because, /verified_capabilities_verified_requires_evidence/);
});

test('a kind the registry cannot hold is refused by name', () => {
  for (const kind of ['certification', 'regulatory_authorization']) {
    const v = K.satisfiesCertificationRequirement(
      { kind, verification_status: 'verified', evidence_source: 'x' }, { today: TODAY });
    assert.equal(v.ok, false, `${kind} must be refused`);
    assert.match(v.because, /not a kind the capability registry can hold/);
  }
});

test('nothing at all satisfies nothing', () => {
  for (const x of [null, undefined, 'ISO 9001', 42]) {
    assert.equal(K.satisfiesCertificationRequirement(x, { today: TODAY }).ok, false);
  }
});

// ── THE EVIDENCE SUMMARY KEEPS THE REJECTIONS ───────────────────────────────────────────────────

test('rejections are returned, because "none on record" and "expired" need different work', () => {
  const e = K.certificationEvidence([
    accreditation({ id: 'ok' }),
    accreditation({ id: 'old', valid_to: '2026-01-01' }),
    capability(),
    quotation(),
  ], { today: TODAY });
  assert.equal(e.satisfying.length, 1);
  assert.equal(e.satisfying[0].row.id, 'ok');
  assert.equal(e.rejected.length, 3);
  assert.equal(e.registry_empty, false);
  assert.match(e.rejected.find((r) => r.row.id === 'old').because, /expired/);
});

test('an empty registry is reported as empty, distinctly from nothing qualifying', () => {
  const e = K.certificationEvidence([], { today: TODAY });
  assert.equal(e.registry_empty, true);
  assert.equal(e.satisfying.length, 0);
  assert.equal(e.rejected.length, 0);
});

// ── THE INTEGRATION — feasibility actually reads this now ───────────────────────────────────────

test('feasibility blocks a certification requirement the registry cannot meet', () => {
  const FF = require('./fulfillment-feasibility');
  const r = FF.assessFeasibility(
    { title: 'Analytical testing services, ISO 17025 accredited laboratory required',
      description: 'Sample analysis under ISO 17025.', psc_code: '6810', naics_code: '325199', status: 'Yes' },
    { capabilities: [], verification: {}, supplierQuotes: [], today: TODAY });
  assert.equal(r.checks.required_certifications.status, 'blocked');
  assert.match(r.checks.required_certifications.detail, /no verified certification or accreditation is on record/);
});

test('A SUPPLIER QUOTATION DOES NOT UNBLOCK A CERTIFICATION REQUIREMENT', () => {
  // Item 4's requirement, exercised through the real assessor rather than the helper: handing
  // feasibility every quotation in the world leaves the certification check blocked.
  const FF = require('./fulfillment-feasibility');
  const opp = { title: 'Analytical testing services, ISO 17025 accredited laboratory required',
    description: 'Sample analysis under ISO 17025.', psc_code: '6810', naics_code: '325199', status: 'Yes' };
  const withQuotes = FF.assessFeasibility(opp, {
    capabilities: [], verification: {},
    supplierQuotes: { 'ISO 17025': quotation(), any: quotation() },
    today: TODAY,
  });
  assert.equal(withQuotes.checks.required_certifications.status, 'blocked',
    'a quotation must never move the certification check');
});

test('a registered CAPABILITY does not unblock a certification requirement either', () => {
  const FF = require('./fulfillment-feasibility');
  const r = FF.assessFeasibility(
    { title: 'Analytical testing services, ISO 17025 accredited laboratory required',
      description: 'Sample analysis under ISO 17025.', psc_code: '6810', naics_code: '325199', status: 'Yes' },
    { capabilities: [capability()], verification: {}, supplierQuotes: [], today: TODAY });
  assert.equal(r.checks.required_certifications.status, 'blocked');
});

test('a verified accreditation DOES move the certification check off blocked', () => {
  // The other half: the integration has to actually work, or "nothing unblocks it" is trivially
  // true and the test above proves nothing.
  const FF = require('./fulfillment-feasibility');
  const r = FF.assessFeasibility(
    { title: 'Analytical testing services, ISO 9001 quality system required',
      description: 'Work under a documented quality system.', psc_code: '6810', naics_code: '325199', status: 'Yes' },
    { capabilities: [accreditation()], verification: {}, supplierQuotes: [], today: TODAY });
  assert.notEqual(r.checks.required_certifications.status, 'blocked');
});
