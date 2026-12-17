// What a buyer email may claim — founder directive 2026-12-12 §3.
//
// On 2026-12-12 the first-response draft to a generic manufacturer carried an "✓ Available" badge,
// a "GMP API" label, a promise of GMP documentation, a 30-day lead time and a free sample, for a
// molecule nobody had sourced; its footer said "ISO 9001 Certified" and "ISO 27001 Certified" with
// no certificate checked. These tests exercise the SHIPPED renderer and prompt text, not copies.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test';
delete process.env.ABZ_VERIFIED_CERTIFICATIONS;
const AGENT = require('./inquiry-agent');

const html = AGENT.renderEmail({ moleculeName: 'Cinitapride Hydrogen Tartrate', bodyHtml: '<p>x</p>' });

test('the email shell no longer claims availability', () => {
  assert.doesNotMatch(html, /Available/);
  assert.match(html, /Enquiry received/);
});

test('an unlabelled email is not called GMP, or an API', () => {
  // 2026-12-16: an unclassified product is labelled neutrally. "Pharmaceutical API" was printed on
  // research and industrial chemicals (2-Aminothiophenol), and the header called every enquiry a
  // "Pharmaceutical API Marketplace" one.
  assert.doesNotMatch(html, /GMP/);
  assert.doesNotMatch(html, /Pharmaceutical API/);
  assert.match(html, /Product enquiry/);
});

test('no certification prints unless someone has configured a verified one', () => {
  assert.doesNotMatch(html, /ISO|17025|Certified/i);
});

test('the footer separates the corporate office from the facility', () => {
  assert.match(html, /Corporate office: 155 N Michigan Ave, Suite 334, Chicago, IL 60601/);
  assert.match(html, /US warehouse: 1333 Barclay Blvd, Buffalo Grove, IL 60089/);
});

test('GMP is a label only when a staff-entered pricing row says so', () => {
  // No staff-entered row: unclassified, neutral (2026-12-16). Not "Pharmaceutical API", not GMP.
  assert.equal(AGENT.productTypeLabelFor(null, 'Cinitapride Hydrogen Tartrate'), 'Product enquiry');
  assert.equal(AGENT.productTypeLabelFor(null, '2-Aminothiophenol'), 'Product enquiry');
  assert.equal(AGENT.productTypeLabelFor(null, 'Fmoc-Gly-OH'), 'Research Chemical');
  assert.equal(AGENT.productTypeLabelFor({ gmp_certified: true }, 'Metformin'), 'GMP API');
  assert.equal(AGENT.productTypeLabelFor({ gmp_certified: false }, 'Metformin'), 'Research Chemical');
});

test('the prompts carry no certification or capability proof points', () => {
  const src = fs.readFileSync(path.join(__dirname, 'inquiry-agent.js'), 'utf8');
  assert.doesNotMatch(src, /draw on Abiozen's real proof points/);
  assert.doesNotMatch(src, /Confirms availability and the grade we supply/);
  assert.doesNotMatch(src, /1-5 g evaluation sample first/);
  assert.doesNotMatch(src, /`We supply this GMP-grade\$\{/);
});

test('a reviewed reply goes through the approval prepare step and never a transport', () => {
  const src = fs.readFileSync(path.join(__dirname, 'inquiry-agent.js'), 'utf8');
  const body = src.slice(src.indexOf('async function prepareReviewedReply'),
    src.indexOf('async function sendFirstResponse'));
  assert.match(body, /await sendAndLog\(inq,/);
  assert.doesNotMatch(body, /sendEmail|sendApprovedBuyerEmail|releaseQuote|gmail|mailer/i);
  assert.match(body, /sent: false/);
});
