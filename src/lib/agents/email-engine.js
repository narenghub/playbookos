// ── AI Email Engine ───────────────────────────────────────────────────────────
// Turns weekly demand signals into per-segment A/B email campaigns, renders them
// into a fixed world-class HTML template, and packages each approved campaign as
// an Apollo sequence.
//
// Demand signals come from THREE sources, deduplicated and priority-ranked:
//   1. GSC search queries (seo_rankings) — buyers already searching. Highest.
//   2. molecule_history — the weekly 150-molecule market-intelligence feed.
//   3. Algolia abiozen_products — the live marketplace catalog.
//
// Design split (changed in the PART 2 upgrade): Claude no longer emits HTML. It
// returns COPY ONLY (subjects + a few body paragraphs) as JSON, and
// generateEmailHtml() assembles the deterministic template — text header, molecule
// hero, spec table, badges, CTAs, footer. This guarantees a consistent, on-brand
// design, guarantees the CTA/footer/unsubscribe are always present, and cuts the
// per-variant token spend by ~3KB of HTML the model used to write every time.
//
// Runs Monday 15:30 UTC, after market intelligence (15:00) writes molecule_history.
const crypto = require('crypto');
const { meteredCall } = require('../llm-spend');
const { query } = require('../db');
const { logAgentActivity, parseClaudeJSON, extractClaudeText } = require('../agent-core');
const { getAppId, getSearchKey } = require('../algolia-keys');

// ── APOLLO SEQUENCES ARE OUTBOUND EMAIL, AND GO THROUGH THE SAME GATE ───────
//
// Publishing a sequence and enrolling contacts in it makes APOLLO send commercial email to people
// outside the company, on its own schedule, with no further call from us. That is a transmission
// in every sense the sending hold cares about, and until 2026-12-13 it reached Apollo without
// consulting src/lib/email-gate.js at all: a global stop, a workflow stop and the external-recipient
// approval rule all stopped at our own mail transports while this road stayed open. Approving a
// campaign in the UI published it immediately.
//
// Both write paths now ask assertSendAllowed FIRST, before any request to Apollo, as an external
// send (the audience is Apollo's contact list, which is outside the company by definition). With no
// released approval bound to the exact payload, the gate refuses — so a campaign approval alone can
// never start Apollo sending. A refusal is returned, never thrown, and no Apollo request is made.
// Reads (sequence and message searches) are unaffected.
const APOLLO_WORKFLOW = 'apollo-sequence';
const APOLLO_AGENT = 'email-engine';
// Not an email address on purpose: classifyRecipients treats an unparseable recipient as EXTERNAL,
// which is the truth about an Apollo audience. A real address list is added where one is known.
const APOLLO_AUDIENCE = 'apollo-sequence-audience';
try { require('../autonomy').registerScopes({ agents: [APOLLO_AGENT], workflows: [APOLLO_WORKFLOW] }); } catch (_) { /* a stop can still name the capability */ }

/** Payload digest the approval must be bound to. Stable key order is not needed: the caller hashes the bytes it sends. */
function apolloDigest(body) {
  return crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
}

/**
 * May this Apollo write happen? Never throws; a failure to evaluate is a refusal.
 * @returns {Promise<{allowed:boolean, reason:string|null}>}
 */
async function authorizeApolloSend({ stage, recipients = [], approvalId = null, digest = null } = {}, deps = {}) {
  try {
    const gate = deps.gate || require('../email-gate').assertSendAllowed;
    const r = await gate({
      capability: 'email.send', workflow: APOLLO_WORKFLOW, agent: APOLLO_AGENT,
      to: [APOLLO_AUDIENCE, ...recipients], approvalId, digest,
    }, deps.gateDeps || {});
    if (!r || !r.allowed) {
      const why = (r && r.reason) || 'authorization undetermined';
      console.warn(`[email-engine] Apollo ${stage} REFUSED before any request: ${why}`);
      return { allowed: false, reason: why };
    }
    return { allowed: true, reason: null };
  } catch (e) {
    return { allowed: false, reason: `AUTHORIZATION_UNDETERMINED: ${e && e.message}` };
  }
}

const EMAIL_MODEL = 'claude-opus-4-8';
const MAX_TOKENS = 4000; // copy-only now, not full HTML — smaller budget suffices

// Brand palette (PART 2).
const C = { navy: '#1B3A6B', teal: '#0D7377', mint: '#9FE1CB', green: '#1D9E75', ink: '#1a202c', slate: '#4a5568', mute: '#718096', line: '#e2e8f0' };

// Buyer segments. `brief` steers Claude's copy; `emphasis` steers both the copy
// prompt and which spec rows the template surfaces (PART 2 per-segment emphasis).
const SEGMENTS = [
  { key: 'compounding_pharmacy', label: 'Compounding Pharmacy',
    brief: 'Independent and 503B compounding pharmacies. Buy small-to-mid quantities, care most about USP/NF grade, COA on every lot, reliable resupply, and fast US delivery. Regulatory exposure is their biggest fear.',
    emphasis: 'bulk pricing, COA on every lot, and fast US delivery' },
  { key: 'research_lab', label: 'Research Lab',
    brief: 'Academic and contract research labs. Buy gram-to-kilo quantities, care about purity spec, analytical documentation (COA/SDS), and fast quoting. Price-sensitive and grant-cycle driven.',
    emphasis: 'purity spec, COA and SDS documentation, and research applications' },
  { key: 'generic_manufacturer', label: 'Generic Manufacturer',
    brief: 'Generic drug manufacturers buying API at scale. Care about GMP status, DMF availability, audit history, regulatory compliance, capacity, and multi-year supply security. Long qualification cycles.',
    emphasis: 'GMP certification, DMF filing status, regulatory compliance, and market size' },
  { key: 'university', label: 'University',
    brief: 'University departments and core facilities. Small quantities, purchase-order driven, need clear SDS and safe-handling documentation and flexible payment terms. Value education and technical support over price.',
    emphasis: 'small minimum order quantity, NET-30 terms, and research-grade documentation' },
];

const DAY_MS = 86400000;
const isoDate = d => d.toISOString().slice(0, 10);
function mondayOf(date = new Date()) {
  const d = new Date(date);
  const utcDay = d.getUTCDay();
  const offset = utcDay === 0 ? -6 : 1 - utcDay;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + offset));
}
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Chemical-name matching. Plain substring containment is wrong: the GSC query
// "2-(1-aminocyclobutyl)-5-bromopyrimidine" contains "5-bromopyrimidine" but is a
// different compound. Hyphens count as token characters (they glue a chemical name
// together) while other punctuation collapses, so "4'-fluoroacetophenone" still
// matches "4-fluoroacetophenone" across the apostrophe, but a name welded into a
// longer name by a hyphen does not.
const chemNorm = s => String(s || '').toLowerCase()
  .replace(/['‘’"]/g, '')
  .replace(/[^a-z0-9-]+/g, ' ')
  .replace(/\s+/g, ' ').trim();
const isTokenChar = ch => !!ch && /[a-z0-9-]/.test(ch);
function containsMolecule(queryText, moleculeName) {
  const q = chemNorm(queryText), n = chemNorm(moleculeName);
  if (!n || n.length < 4) return false;
  let i = q.indexOf(n);
  while (i !== -1) {
    const before = i > 0 ? q[i - 1] : '';
    const after = i + n.length < q.length ? q[i + n.length] : '';
    if (!isTokenChar(before) && !isTokenChar(after)) return true;
    i = q.indexOf(n, i + 1);
  }
  return false;
}

// Defence in depth: Claude's copy is inserted into the template, so strip anything
// executable even though the copy is only paragraphs and the preview is sandboxed.
function sanitizeHtml(html) {
  return String(html || '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<iframe\b[\s\S]*?<\/iframe\s*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, '')
    .replace(/\son[a-z]+\s*=\s*'[^']*'/gi, '')
    .replace(/javascript:/gi, '');
}

// THE TRANSPORT IS llm.js, AND THE SPEND IS RECORDED. This was a direct fetch to
// api.anthropic.com — one of eight near-identical copies, every one of them outside the
// `llm.call` kill switch, outside the request timeout, and invisible to any spend figure.
// meteredCall is the one chokepoint; the return envelope below is unchanged so no caller moves.
async function callClaudeEmail(prompt) {
  const r = await meteredCall({ agent: 'email-engine', model: EMAIL_MODEL, prompt,
    maxTokens: MAX_TOKENS });
  if (r.error) return { data: null, error: r.error };
  const parsed = parseClaudeJSON(r.text);
  if (!parsed) return { data: null, error: 'unparseable JSON from Claude' };
  return { data: parsed };
}

// ── Step 1 — demand signals from three sources ────────────────────────────────
// PART 3: molecule_history + skus + Algolia, deduplicated. Priority is encoded in
// the score bands so GSC-backed molecules (real buyer search) win, then the
// market-intelligence feed, then the catalog. A molecule appearing in several
// sources accumulates score AND collects every source tag for the UI badge.
async function gatherDemandSignals(week) {
  const since = isoDate(new Date(Date.now() - 30 * DAY_MS));
  const seoRows = (await query(
    `SELECT query, SUM(impressions)::int AS impressions FROM seo_rankings
     WHERE recorded_date >= $1 GROUP BY query ORDER BY SUM(impressions) DESC LIMIT 20`, [since]
  )).rows;

  const mhRows = (await query(
    `SELECT molecule_name, cas_number, rank, estimated_value FROM molecule_history
     WHERE week_start = $1 ORDER BY COALESCE(rank, 9999) ASC, COALESCE(estimated_value,0) DESC LIMIT 40`, [week]
  )).rows;

  const skuRows = (await query(
    `SELECT name AS molecule_name, cas_number FROM skus WHERE is_active = 1`
  )).rows;

  const algoliaRows = await fetchAlgoliaCatalog();

  // Vocabulary for resolving free-text GSC queries → real molecule names. This
  // must be BROAD, not just the current sources: a buyer searching for a compound
  // that isn't in this week's feed or the catalog should STILL get a campaign
  // (GSC is the highest-priority signal). So the dictionary spans the trailing 12
  // weeks of molecule_history plus every SKU and every Algolia record. A GSC hit
  // then enters the candidate pool via add(...,'gsc') below even if no other
  // source carries it. (Narrowing this to the current week silently zeroed GSC
  // matching — the whole search half of the pipeline went dark.)
  const vocabRows = (await query(
    `SELECT DISTINCT molecule_name AS name, cas_number FROM molecule_history
       WHERE week_start >= $1`,
    [isoDate(new Date(Date.now() - 84 * DAY_MS))]
  )).rows;
  const vocab = [];
  const seenVocab = new Set();
  for (const r of [...vocabRows, ...skuRows, ...algoliaRows]) {
    const nm = r.name || r.molecule_name;
    const k = norm(nm);
    if (!k || !nm || nm.length < 4 || seenVocab.has(k)) continue;
    seenVocab.add(k);
    vocab.push({ name: nm, cas_number: r.cas_number });
  }
  vocab.sort((a, b) => b.name.length - a.name.length); // longest first

  const byMolecule = new Map();
  const add = (name, cas, score, src) => {
    const k = norm(name);
    if (!k) return;
    const cur = byMolecule.get(k) || { molecule_name: name, cas_number: cas || null, score: 0, sources: [] };
    cur.score += score;
    if (!cur.cas_number && cas) cur.cas_number = cas;
    if (!cur.sources.includes(src)) cur.sources.push(src);
    byMolecule.set(k, cur);
  };

  // GSC — buyers already searching. Band 100-160 (impression-scaled bonus on top
  // of a 100 floor) so any GSC-matched molecule outranks a pure feed/catalog hit.
  let seoMatched = 0;
  const maxImp = Math.max(1, ...seoRows.map(r => Number(r.impressions) || 0));
  for (const r of seoRows) {
    const hit = vocab.find(v => containsMolecule(r.query, v.name));
    if (!hit) continue;
    seoMatched++;
    add(hit.name, hit.cas_number, 100 + ((Number(r.impressions) || 0) / maxImp) * 60, 'gsc');
  }

  // molecule_history — band 40-83. rank is per-batch (not global: this week has 9
  // molecules at rank 1), so rank sets the band and estimated_value breaks ties.
  const maxVal = Math.max(1, ...mhRows.map(r => Number(r.estimated_value) || 0));
  for (const r of mhRows) {
    const rank = Number(r.rank) || 15;
    const band = Math.max(40, 100 - rank * 2);
    add(r.molecule_name, r.cas_number, band * 0.85 + ((Number(r.estimated_value) || 0) / maxVal) * 15, 'market_intelligence');
  }

  // Catalog (skus + Algolia) — floor band 20-30. On-catalog molecules with no
  // demand signal still get covered once the higher bands are exhausted.
  for (const r of skuRows) add(r.molecule_name, r.cas_number, 25, 'catalog');
  for (const r of algoliaRows) add(r.molecule_name, r.cas_number, 20, 'catalog');

  const ranked = [...byMolecule.values()].sort((a, b) => b.score - a.score);
  return {
    ranked, seo_queries: seoRows.length, seo_matched: seoMatched,
    mh_count: mhRows.length, sku_count: skuRows.length, algolia_count: algoliaRows.length,
    unique_molecules: ranked.length,
  };
}

// Pull the marketplace catalog from Algolia. Best-effort: a missing key or a
// down index returns [] and the engine runs on the DB sources alone.
async function fetchAlgoliaCatalog() {
  const appId = getAppId(), key = getSearchKey();
  if (!appId || !key) return [];
  const index = process.env.ALGOLIA_INDEX_NAME || 'abiozen_products';
  try {
    const res = await fetch(`https://${appId}-dsn.algolia.net/1/indexes/${encodeURIComponent(index)}/query`, {
      method: 'POST',
      headers: { 'X-Algolia-Application-Id': appId, 'X-Algolia-API-Key': key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: 'query=&hitsPerPage=1000&attributesToRetrieve=name,cas_number,purity,is_gmp,coa_status,sds_status,price' }),
    });
    if (!res.ok) return [];
    const j = await res.json();
    return (j.hits || []).filter(h => h.name).map(h => ({
      molecule_name: h.name, cas_number: h.cas_number || null,
      _algolia: { purity: h.purity, is_gmp: h.is_gmp, coa_status: h.coa_status, sds_status: h.sds_status, price: h.price },
    }));
  } catch { return []; }
}

// ── Step 2 — catalog validation ───────────────────────────────────────────────
// Every availability claim comes from here, never from the model. Falls back from
// skus → the molecule's Algolia record so marketplace-only molecules still carry
// real purity/COA/GMP facts.
async function validateAgainstCatalog(molecules, algoliaByKey) {
  const out = [];
  for (const m of molecules) {
    const sku = (await query(
      `SELECT purity, sale_price, currency, coa_status, sds_status, is_gmp, cas_number
       FROM skus WHERE is_active = 1 AND (LOWER(name) = LOWER($1) OR (cas_number IS NOT NULL AND cas_number = $2))
       LIMIT 1`, [m.molecule_name, m.cas_number]
    )).rows[0];
    const mh = (await query(
      `SELECT in_catalog FROM molecule_history WHERE LOWER(molecule_name) = LOWER($1)
       ORDER BY created_at DESC LIMIT 1`, [m.molecule_name]
    )).rows[0];
    const alg = algoliaByKey.get(norm(m.molecule_name))?._algolia || {};
    const coaOk = v => v === 'available' || v === 'complete';
    out.push({
      ...m,
      cas_number: m.cas_number || sku?.cas_number || null,
      in_catalog: !!sku || Number(mh?.in_catalog) === 1 || m.sources.includes('catalog'),
      has_coa: coaOk(sku?.coa_status) || coaOk(alg.coa_status),
      has_sds: coaOk(sku?.sds_status) || coaOk(alg.sds_status),
      purity: sku?.purity || (alg.purity != null ? String(alg.purity) : null),
      price: sku?.sale_price ? Number(sku.sale_price) : (alg.price != null ? Number(alg.price) : null),
      currency: sku?.currency || 'USD',
      is_gmp: Number(sku?.is_gmp) === 1 || alg.is_gmp === true,
    });
  }
  return out;
}

// ── Step 3a — the world-class HTML template (deterministic) ────────────────────
// Table-based, inline CSS, max-width 600px. Claude supplies only `copy` (an array
// of paragraph strings, already sanitised); everything structural is here so the
// design is identical across all 80 variants and the CTA/footer/unsubscribe can
// never go missing.
//
// FOOTER ADDRESS: CAN-SPAM requires a real physical postal address in commercial
// email. Rendered on its own line in the footer under the company name.
const SENDER_ADDRESS = '1333 Barclay Blvd, Suite 1333, Buffalo Grove, IL 60089';

function badge(text, bg, fg = '#ffffff') {
  return `<span style="display:inline-block;background:${bg};color:${fg};font-size:11px;font-weight:700;letter-spacing:.3px;padding:4px 10px;border-radius:12px;margin:0 6px 6px 0">${esc(text)}</span>`;
}

function specRow(label, value) {
  return `<tr>
    <td style="padding:9px 0;border-bottom:1px solid ${C.line};font-size:13px;color:${C.mute};width:42%">${esc(label)}</td>
    <td style="padding:9px 0;border-bottom:1px solid ${C.line};font-size:13px;color:${C.ink};font-weight:600">${esc(value)}</td>
  </tr>`;
}

function generateEmailHtml(mol, seg, copyParas) {
  const gradeLabel = mol.is_gmp ? 'GMP Grade' : 'Research Grade';
  const availLabel = mol.in_catalog ? 'In catalog — ready to quote' : 'Available via sourcing network';
  const docLabel = mol.has_coa && mol.has_sds ? 'COA + SDS available'
    : mol.has_coa ? 'COA available'
    : mol.has_sds ? 'SDS available'
    : 'On request';

  // Badges — never assert a purity or GMP fact we don't hold.
  const badges = [
    badge(gradeLabel, mol.is_gmp ? C.teal : C.navy),
    mol.purity ? badge(`${mol.purity}${/%/.test(String(mol.purity)) ? '' : '%'} purity`, C.mint, C.navy) : '',
    mol.has_coa ? badge('COA', C.teal) : '',
  ].filter(Boolean).join('');

  // Spec table — real facts where we have them, honest "On request" otherwise.
  const specs = [
    specRow('Purity', mol.purity ? `${mol.purity}${/%/.test(String(mol.purity)) ? '' : '%'}` : 'On request'),
    specRow('Grade', gradeLabel),
    specRow('Documentation', docLabel),
    specRow('Availability', availLabel),
    specRow('Lead time', 'Contact for quote'),
  ].join('');

  const quoteSubject = encodeURIComponent(`Quote request: ${mol.molecule_name}${mol.cas_number ? ' (CAS ' + mol.cas_number + ')' : ''}`);
  const bodyParas = (copyParas || []).map(p => `<p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:${C.slate}">${sanitizeHtml(p)}</p>`).join('');

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(mol.molecule_name)} — Abiozen</title></head>
<body style="margin:0;padding:0;background:#eef1f5;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef1f5"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid ${C.line}">

  <!-- BUG 3 — pure text header, ZERO images: no image tag, no logo, no data URI -->
  <tr><td style="padding:0">
    <table width="100%" cellpadding="0" cellspacing="0" border="0">
    <tr><td style="background:#1B3A6B;padding:28px 40px;text-align:center">
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:26px;font-weight:700;color:#ffffff;letter-spacing:2px">ABIOZEN</div>
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;color:#9FE1CB;letter-spacing:3px;margin-top:4px;text-transform:uppercase">Pharmaceutical API Marketplace</div>
    </td></tr>
    </table>
  </td></tr>

  <!-- Molecule hero -->
  <tr><td style="padding:28px 28px 8px">
    <div style="font-size:11px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:${C.teal}">${esc(seg.label)} · Sourcing Update</div>
    <h1 style="margin:8px 0 6px;font-size:26px;line-height:1.25;color:${C.navy};font-weight:800">${esc(mol.molecule_name)}</h1>
    ${mol.cas_number ? `<div style="font-size:13px;color:${C.mute};margin-bottom:12px">CAS ${esc(mol.cas_number)}</div>` : '<div style="height:6px"></div>'}
    <div>${badges}</div>
  </td></tr>

  <!-- Body copy -->
  <tr><td style="padding:12px 28px 4px">${bodyParas}</td></tr>

  <!-- Spec table -->
  <tr><td style="padding:8px 28px 4px">
    <div style="font-size:11px;font-weight:700;letter-spacing:.5px;text-transform:uppercase;color:${C.navy};margin-bottom:6px">Key specifications</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">${specs}</table>
  </td></tr>

  <!-- CTAs -->
  <tr><td style="padding:22px 28px 8px" align="center">
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto"><tr>
      <td style="padding:0 6px"><a href="mailto:sales@abiozen.com?subject=${quoteSubject}" style="display:inline-block;background:${C.green};color:#ffffff;font-size:15px;font-weight:700;text-decoration:none;padding:13px 28px;border-radius:6px">Request Quote</a></td>
      <td style="padding:0 6px"><a href="https://abiozen.com" style="display:inline-block;background:#ffffff;color:${C.navy};font-size:15px;font-weight:700;text-decoration:none;padding:12px 26px;border-radius:6px;border:1.5px solid ${C.navy}">View Full Catalog</a></td>
    </tr></table>
  </td></tr>

  <!-- Footer -->
  <tr><td style="padding:22px 28px 26px;border-top:1px solid ${C.line}">
    <div style="font-size:13px;font-weight:700;color:${C.navy}">Abiozen LLC</div>
    <div style="font-size:12px;color:${C.mute};line-height:1.6;margin-top:4px">
      US pharmaceutical API &amp; specialty chemical distribution<br>
      ${esc(SENDER_ADDRESS)}<br>
      <a href="mailto:sales@abiozen.com" style="color:${C.teal};text-decoration:none">sales@abiozen.com</a> · <a href="https://abiozen.com" style="color:${C.teal};text-decoration:none">abiozen.com</a>
    </div>
    <div style="font-size:11px;color:${C.mute};margin-top:12px">You are receiving this because Abiozen identified you as a potential sourcing partner. <a href="{{unsubscribe_url}}" style="color:${C.mute};text-decoration:underline">Unsubscribe</a></div>
  </td></tr>

</table>
</td></tr></table>
</body></html>`;
}

// ── Step 3b — the copy prompt (Claude writes words, not HTML) ──────────────────
function buildPrompt(mol, seg) {
  const facts = [
    `Molecule: ${mol.molecule_name}`,
    `CAS number: ${mol.cas_number || 'not available'}`,
    `Purity spec: ${mol.purity || 'not published'}`,
    `In Abiozen catalog right now: ${mol.in_catalog ? 'YES' : 'NO — frame as a sourcing enquiry, not a stock offer'}`,
    `COA available: ${mol.has_coa ? 'YES' : 'NO — do not promise a COA'}`,
    `SDS available: ${mol.has_sds ? 'YES' : 'NO — do not promise an SDS'}`,
    `GMP grade: ${mol.is_gmp ? 'YES' : 'NO / unconfirmed — do not claim GMP'}`,
    `Indicative price: ${mol.price ? `${mol.currency} ${mol.price} per kg` : 'not published — invite a quote instead of naming a price'}`,
  ].join('\n');

  return `You write B2B pharmaceutical sourcing email COPY for Abiozen LLC, a US API and specialty-chemical distributor. You are writing the body paragraphs only — a separate template supplies the header, spec table, buttons and footer, so do NOT write HTML structure, headers, greetings, logos, images, tables, buttons, or a signature. Just persuasive paragraphs.

VERIFIED FACTS — the only claims you may make about availability, documentation, GMP status or price. Never assert a fact marked "not available"/"NO".
${facts}

BUYER SEGMENT: ${seg.label}
${seg.brief}
For this segment, emphasise: ${seg.emphasis}.

Write the first two emails of a 3-email outreach SEQUENCE (a short final nudge is added separately by the template). These are sent to the SAME prospect in order — the second is a genuine follow-up to the first, NOT a second cold pitch.

Email 1 — Welcome / opener (variant_a): 2 short paragraphs. Lead with the molecule and its availability, then the documentation/quality posture and a nudge to request a quote. Procurement tone, no fluff.

Email 2 — Follow-up (variant_b), sent a few days later with no reply: 2 SHORT paragraphs. This is a real follow-up, not a fresh pitch — briefly reference the earlier note ("circling back on…", "following up on my note about…"), add ONE new reason to engage (a market/supply/regulatory angle, or a documentation point), and close with a softer, lower-friction CTA (a quick reply, a short call, or "happy to send specs"). Warmer and more concise than Email 1.

Each subject line: under 70 characters. Email 1 subject names the molecule; Email 2 subject reads like a follow-up (e.g. "Re: <molecule>" or "Following up on <molecule>"). No emoji, no ALL CAPS, no "!".

Paragraphs: plain sentences wrapped in nothing (the template wraps them in <p>). You may use <strong> for one key phrase per paragraph. Under 90 words per paragraph. Do not add email labels or headers, do not add "Dear...", do not sign off.

Return ONLY this JSON, no prose, no code fences:
{"variant_a":{"subject":"...","paragraphs":["...","..."]},"variant_b":{"subject":"...","paragraphs":["...","..."]}}`;
}

// ── Step 5 — Apollo sequence payload ──────────────────────────────────────────
function buildApolloPayload(campaign, mol, seg, week) {
  const nudge = mol.in_catalog
    ? `Following up on ${campaign.molecule_name}. We hold stock and can turn a quote around same day — worth a short call?`
    : `Following up on ${campaign.molecule_name}. We can run a sourcing check against our supplier network if it is still on your list.`;
  const nudgeHtml = generateEmailHtml(mol, seg, [nudge]);
  return {
    name: `${campaign.molecule_name} — ${seg.label} — Week of ${week}`,
    permissions: 'team_can_use',
    active: false,
    // Sequential 3-email cadence (NOT A/B) — each is sent to the same prospect in
    // order. Labels drive the publish log. (variant_a/variant_b are storage-slot
    // names only; semantically they are Welcome / Follow-up 1.)
    //   Step 1 / day 0 : Welcome        (variant_a — opener)
    //   Step 2 / day 4 : Follow-up 1    (variant_b — genuine follow-up to email 1)
    //   Step 3 / day 8 : Follow-up 2    (short nudge, template-generated)
    emailer_steps: [
      { position: 1, wait_days: 0, type: 'auto_email', label: 'Welcome', subject: campaign.variant_a_subject, body_html: campaign.variant_a_html },
      { position: 2, wait_days: 4, type: 'auto_email', label: 'Follow-up 1', subject: campaign.variant_b_subject, body_html: campaign.variant_b_html },
      { position: 3, wait_days: 8, type: 'auto_email', label: 'Follow-up 2 (nudge)', subject: `Re: ${campaign.variant_a_subject}`, body_html: nudgeHtml },
    ],
  };
}

/**
 * @param {string}  opts.weekStart      ISO Monday; defaults to the current week.
 * @param {boolean} opts.dryRun         Resolve the molecule list only; no Claude calls.
 * @param {number}  opts.topMolecules   Molecules to cover (default 10 → 40 campaigns).
 */
async function runEmailEngine({ weekStart, dryRun = false, topMolecules = 10 } = {}) {
  const week = weekStart || isoDate(mondayOf());
  const errors = [];

  const signals = await gatherDemandSignals(week);
  if (!signals.ranked.length) {
    return { week_start: week, generated: 0, skipped: 0, errors: ['no molecules resolved from any source'], ...signals };
  }
  const algoliaRaw = await fetchAlgoliaCatalog();
  const algoliaByKey = new Map(algoliaRaw.map(r => [norm(r.molecule_name), r]));
  const molecules = await validateAgainstCatalog(signals.ranked.slice(0, topMolecules), algoliaByKey);

  if (dryRun) {
    return {
      dryRun: true, week_start: week, model: EMAIL_MODEL,
      would_generate: molecules.length * SEGMENTS.length,
      sources: { seo_queries: signals.seo_queries, seo_matched: signals.seo_matched, mh_count: signals.mh_count, sku_count: signals.sku_count, algolia_count: signals.algolia_count, unique_molecules: signals.unique_molecules },
      molecules: molecules.map(m => ({ molecule_name: m.molecule_name, cas_number: m.cas_number, score: Math.round(m.score), sources: m.sources, in_catalog: m.in_catalog, has_coa: m.has_coa, purity: m.purity })),
    };
  }

  let generated = 0, skipped = 0;
  for (const mol of molecules) {
    for (const seg of SEGMENTS) {
      const existing = (await query(
        `SELECT id FROM email_campaigns WHERE week_start=$1 AND segment=$2 AND LOWER(molecule_name)=LOWER($3)`,
        [week, seg.key, mol.molecule_name]
      )).rows[0];
      if (existing) { skipped++; continue; }

      const { data, error } = await callClaudeEmail(buildPrompt(mol, seg));
      const va = data?.variant_a, vb = data?.variant_b;
      if (error || !Array.isArray(va?.paragraphs) || !va.paragraphs.length || !Array.isArray(vb?.paragraphs) || !vb.paragraphs.length) {
        errors.push(`${mol.molecule_name}/${seg.key}: ${error || 'incomplete copy'}`);
        continue;
      }
      const campaign = {
        id: crypto.randomUUID(),
        molecule_name: mol.molecule_name,
        cas_number: mol.cas_number,
        variant_a_subject: String(va.subject || `${mol.molecule_name} — sourcing`).slice(0, 300),
        variant_a_html: generateEmailHtml(mol, seg, va.paragraphs),
        variant_b_subject: String(vb.subject || `${mol.molecule_name} — market update`).slice(0, 300),
        variant_b_html: generateEmailHtml(mol, seg, vb.paragraphs),
      };
      const payload = buildApolloPayload(campaign, mol, seg, week);
      await query(
        `INSERT INTO email_campaigns
           (id, week_start, segment, molecule_name, cas_number,
            variant_a_subject, variant_a_html, variant_b_subject, variant_b_html,
            status, apollo_payload, sources, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'draft',$10,$11,NOW())
         ON CONFLICT (week_start, segment, molecule_name) DO NOTHING`,
        [campaign.id, week, seg.key, campaign.molecule_name, campaign.cas_number,
         campaign.variant_a_subject, campaign.variant_a_html,
         campaign.variant_b_subject, campaign.variant_b_html,
         JSON.stringify(payload), mol.sources.join(',')]
      );
      generated++;
    }
  }

  await logAgentActivity({
    agent_name: 'email-engine', action_type: 'email_campaigns_generated',
    reasoning: `Generated ${generated} campaigns (${generated * 2} variants) across ${SEGMENTS.length} segments for week ${week} from ${signals.unique_molecules} unique molecules (GSC ${signals.seo_matched}, MI ${signals.mh_count}, catalog ${signals.sku_count + signals.algolia_count}).`
      + (skipped ? ` Skipped ${skipped} existing.` : '') + (errors.length ? ` ${errors.length} failed.` : ''),
    confidence_score: errors.length ? 60 : 90,
    output_summary: `week=${week} generated=${generated} skipped=${skipped} errors=${errors.length}`,
  }).catch(e => console.error('[email-engine] audit failed:', e.message));

  return {
    week_start: week, model: EMAIL_MODEL, generated, skipped,
    molecules: molecules.length, segments: SEGMENTS.length,
    seo_matched: signals.seo_matched, mh_count: signals.mh_count,
    catalog_count: signals.sku_count + signals.algolia_count, unique_molecules: signals.unique_molecules,
    errors,
  };
}

// ── Apollo publishing ─────────────────────────────────────────────────────────
// Per-step flow, empirically reverse-engineered (Apollo returns HTTP 200 on wrong
// shapes that silently drop content, so we GET-and-verify at the end — never trust
// the bare 200s). Do not "simplify" this:
//
//   1. POST /emailer_campaigns                         -> sequence id     (once)
//   2. POST /emailer_steps {emailer_campaign_id, position, type, wait_time, wait_mode:'day'}
//        Apollo AUTO-CREATES one empty "new_thread" emailer_touch (+ template) here.
//   3. GET  /emailer_touches?emailer_step_id={id}      -> that auto touch's template id
//   4. PUT  /emailer_templates/{that id} {subject, body_html}  -> only shape content survives
//
// We REUSE the auto-minted touch (steps 3-4) instead of POSTing a second touch, so
// each step ends with exactly ONE content touch — no empty phantom variant. (A prior
// version POSTed an extra touch, leaving every step with a blank second variant that
// Apollo would treat as an A/B arm and could send empty on activation.)
//
// Still true: inline emailer_steps on campaign create, nested emailer_template on the
// touch, and subject/body_html at the touch top level all 200 and silently lose
// content; /sequences aliases /emailer_campaigns but its sub-routes 404.
async function publishSequenceToApollo(payload, apolloKey, opts = {}) {
  // THE GATE, FIRST. Nothing below runs, and Apollo is not called, unless it allows.
  const auth = await authorizeApolloSend({
    stage: 'sequence publish', approvalId: opts.approvalId || null,
    digest: opts.approvalId ? apolloDigest(payload) : null,
  }, opts.deps || {});
  if (!auth.allowed) {
    return { ok: false, refused: true, stage: 'authorization', status: 403, detail: auth.reason, stepsDone: [] };
  }
  const fetchFn = opts.fetchFn || fetch;
  const call = async (path, body, method = 'POST') => {
    const opts = { method, headers: { 'Content-Type': 'application/json', 'X-Api-Key': apolloKey } };
    if (body !== null && body !== undefined && method !== 'GET') opts.body = JSON.stringify(body);
    const r = await fetchFn('https://api.apollo.io/api/v1' + path, opts);
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: r.ok, status: r.status, text, json };
  };

  const created = await call('/emailer_campaigns', {
    name: payload.name, permissions: payload.permissions || 'team_can_use', active: false,
  });
  if (!created.ok) return { ok: false, stage: 'create', status: created.status, detail: created.text.slice(0, 400) };
  const sequenceId = created.json?.emailer_campaign?.id || created.json?.id || null;
  if (!sequenceId) return { ok: false, stage: 'create', status: created.status, detail: 'Apollo returned no sequence id' };

  console.log(`[email-engine] Apollo sequence ${sequenceId} created — publishing ${(payload.emailer_steps || []).length} steps`);
  const stepsDone = [];
  // BUG 2 — create steps strictly in ascending position order so the cadence is
  // never reversed regardless of how the payload array was assembled.
  const steps = [...(payload.emailer_steps || [])].sort((a, b) => (a.position || 0) - (b.position || 0));
  for (const step of steps) {
    const label = step.label || `step ${step.position}`;
    console.log(`[email-engine] → step ${step.position} (day ${step.wait_days || 0}) = ${label} | subject: "${String(step.subject || '').slice(0, 80)}"`);
    const s = await call('/emailer_steps', {
      emailer_campaign_id: sequenceId, position: step.position,
      type: step.type || 'auto_email', wait_time: step.wait_days || 0, wait_mode: 'day',
    });
    const stepId = s.json?.emailer_step?.id || null;
    if (!s.ok || !stepId) return { ok: false, stage: `step ${step.position}`, status: s.status, detail: s.text.slice(0, 400), sequenceId, stepsDone };

    // REUSE the touch Apollo auto-mints on step creation (type 'new_thread') — GET
    // it and PUT this step's content into ITS template. Do NOT POST a second touch:
    // that would leave an empty phantom variant on the step.
    const listed = await call(`/emailer_touches?emailer_step_id=${stepId}`, null, 'GET');
    const touches = listed.json?.emailer_touches || [];
    const auto = touches.find(t => t.type === 'new_thread') || touches[0];
    const templateId = auto?.emailer_template_id || null;
    if (!listed.ok || !templateId) return { ok: false, stage: `touch for step ${step.position}`, status: listed.status, detail: (listed.text || '').slice(0, 400), sequenceId, stepsDone };

    const tpl = await call(`/emailer_templates/${templateId}`, { subject: step.subject, body_html: step.body_html }, 'PUT');
    if (!tpl.ok) return { ok: false, stage: `content for step ${step.position}`, status: tpl.status, detail: tpl.text.slice(0, 400), sequenceId, stepsDone };
    console.log(`[email-engine]   ✓ step ${step.position} → apollo_step ${stepId} → reused touch ${auto.id} → template ${templateId} (${label})`);
    stepsDone.push(step.position);
  }

  // GET-and-verify — Apollo silently 200s on wrong shapes, so confirm the real
  // structure: expected number of steps, and EXACTLY ONE non-empty content touch
  // per step (no empty phantoms). Hard error on any mismatch.
  const verify = await call(`/emailer_campaigns/${sequenceId}`, null, 'GET');
  const vsteps = verify.json?.emailer_campaign?.emailer_steps || verify.json?.emailer_steps || [];
  if (!verify.ok || vsteps.length !== steps.length) {
    return { ok: false, stage: 'verify', status: verify.status, detail: `expected ${steps.length} steps, Apollo reports ${vsteps.length}`, sequenceId, stepsDone };
  }
  for (const vs of vsteps) {
    const lt = await call(`/emailer_touches?emailer_step_id=${vs.id}`, null, 'GET');
    const tarr = lt.json?.emailer_touches || [];
    if (!lt.ok || tarr.length !== 1) {
      return { ok: false, stage: 'verify', status: lt.status, detail: `step position ${vs.position} has ${tarr.length} touch(es), expected exactly 1 (empty phantom?)`, sequenceId, stepsDone };
    }
    const gt = await call(`/emailer_templates/${tarr[0].emailer_template_id}`, null, 'GET');
    const body = String(gt.json?.emailer_template?.body_html || gt.json?.body_html || '').replace(/<[^>]+>/g, '').trim();
    if (!body) {
      return { ok: false, stage: 'verify', status: gt.status, detail: `step position ${vs.position} content is empty`, sequenceId, stepsDone };
    }
  }
  console.log(`[email-engine] Apollo sequence ${sequenceId} published + verified — ${vsteps.length} steps, exactly 1 content touch each`);
  return { ok: true, sequenceId, stepsDone };
}

// ── Segment → Apollo contact source (FIX 4) ───────────────────────────────────
// Each buyer segment maps to a saved Apollo contact source S1–S4. Supply the
// Apollo contact ids to enroll per label via env, comma/space-separated, e.g.
//   APOLLO_CONTACTS_S1="5f3…,5f3…"   (compounding pharmacies)
// Best-effort: if the env var is unset the sequence still publishes with content,
// it just isn't auto-enrolled — nothing throws.
const SEGMENT_APOLLO_LABEL = {
  compounding_pharmacy: 'S1',
  research_lab: 'S2',
  generic_manufacturer: 'S3',
  university: 'S4',
};
// ── Per-company send cap ──────────────────────────────────────────────────────
// Sept 2026: S1–S4 queued 413 contacts at bms.com (334 emails to 242 people) —
// the pattern that gets a sending domain blocked by one recipient's filter. No
// company may have more than APOLLO_MAX_PER_COMPANY contacts in flight across ALL
// Apollo sequences (weekly campaigns each create a new sequence, so a
// per-sequence cap alone would multiply). "Company" = recipient email domain.
//
// ⚠️  THIS CAP ONLY GUARDS LISTS BUILT THROUGH PLAYBOOKOS. Read before relying on it:
//   - The only enrollment path it covers is addSequenceContacts() below, i.e. contacts
//     named in APOLLO_CONTACTS_S1–S4. Those env vars are UNSET in production, so as of
//     2026-09-17 this guard has never actually capped anything.
//   - Apollo's own UI has NO per-company limit. Every contact now in Apollo — all 2,902
//     across S1–S4, including the 413 at bms.com — was added that way and never passed
//     through here. Adding contacts in Apollo, importing a CSV, or using an Apollo
//     list/automation all bypass this code completely.
//   - So a rebuilt list is only capped if it is enrolled via APOLLO_CONTACTS_S1–S4 (or
//     another caller of addSequenceContacts). If the list is built in the Apollo UI, the
//     cap must be enforced before import — see docs/OUTREACH_RESTART.md.
const DEFAULT_MAX_PER_COMPANY = 3;
function maxPerCompany() {
  const n = parseInt(process.env.APOLLO_MAX_PER_COMPANY, 10);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_PER_COMPANY;
}
const emailDomain = (email) => (String(email || '').split('@')[1] || '').trim().toLowerCase();

// Pure. contacts: [{id, email}]; inFlight: {domain: count already queued elsewhere}.
// Contacts without an email are dropped — Apollo can't send to them anyway.
function capPerCompany(contacts, inFlight = {}, max = maxPerCompany()) {
  const used = { ...inFlight };
  const kept = [], dropped = [];
  for (const c of contacts) {
    const d = emailDomain(c.email);
    if (!d) { dropped.push({ ...c, reason: 'no_email' }); continue; }
    if ((used[d] || 0) >= max) { dropped.push({ ...c, reason: `company_cap:${d}` }); continue; }
    used[d] = (used[d] || 0) + 1;
    kept.push(c);
  }
  return { kept, dropped };
}

// Distinct contacts per domain with an email still scheduled in any active sequence.
async function inFlightByDomain(apolloKey, fetchFn = fetch) {
  const seen = new Set(), counts = {};
  for (let page = 1; page <= 50; page++) {
    const r = await fetchFn('https://api.apollo.io/api/v1/emailer_messages/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': apolloKey },
      body: JSON.stringify({ per_page: 100, page, emailer_message_stats: ['scheduled'] }),
    });
    if (!r.ok) throw new Error(`Apollo emailer_messages/search ${r.status}`);
    const msgs = (await r.json()).emailer_messages || [];
    for (const m of msgs) {
      const email = String(m.to_email || '').toLowerCase();
      if (!email || seen.has(email)) continue;
      seen.add(email);
      const d = emailDomain(email);
      if (d) counts[d] = (counts[d] || 0) + 1;
    }
    if (msgs.length < 100) return counts;
  }
  throw new Error('in-flight scan exceeded 50 pages — refusing to guess the per-company count');
}

async function addSequenceContacts(sequenceId, segment, apolloKey, fetchFn = fetch, opts = {}) {
  // THE GATE, FIRST: enrolling contacts is what makes Apollo start emailing them.
  const auth = await authorizeApolloSend({
    stage: 'contact enrollment', approvalId: opts.approvalId || null,
    digest: opts.approvalId ? apolloDigest({ sequenceId, segment }) : null,
  }, opts.deps || {});
  if (!auth.allowed) return { label: SEGMENT_APOLLO_LABEL[segment] || null, added: 0, refused: true, error: auth.reason };
  const label = SEGMENT_APOLLO_LABEL[segment] || null;
  if (!label) return { label: null, added: 0, skipped: `no S-label for segment ${segment}` };
  const raw = (process.env[`APOLLO_CONTACTS_${label}`] || '').trim();
  const contactIds = raw ? raw.split(/[\s,]+/).filter(Boolean) : [];
  if (!contactIds.length) return { label, added: 0, skipped: `APOLLO_CONTACTS_${label} not configured` };
  try {
    // Fail closed: if the cap can't be checked, enroll nobody.
    const inFlight = await inFlightByDomain(apolloKey, fetchFn);
    const contacts = [];
    for (const id of contactIds) {
      const cr = await fetchFn(`https://api.apollo.io/api/v1/contacts/${id}`, { headers: { 'X-Api-Key': apolloKey } });
      if (!cr.ok) return { label, added: 0, error: `Apollo contacts/${id} ${cr.status} — enrollment aborted, per-company cap unverifiable` };
      const cj = await cr.json();
      contacts.push({ id, email: cj.contact?.email || null });
    }
    const { kept, dropped } = capPerCompany(contacts, inFlight);
    if (!kept.length) return { label, added: 0, dropped: dropped.length, skipped: 'every contact was over the per-company cap or had no email' };
    const r = await fetchFn(`https://api.apollo.io/api/v1/emailer_campaigns/${sequenceId}/add_contact_ids`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Api-Key': apolloKey },
      body: JSON.stringify({ emailer_campaign_id: sequenceId, contact_ids: kept.map(c => c.id) }),
    });
    const text = await r.text();
    if (!r.ok) return { label, added: 0, error: `Apollo add_contact_ids ${r.status}: ${text.slice(0, 200)}` };
    return { label, added: kept.length, dropped: dropped.length };
  } catch (e) { return { label, added: 0, error: e.message }; }
}

module.exports = { runEmailEngine, SEGMENTS, buildApolloPayload, sanitizeHtml, generateEmailHtml, EMAIL_MODEL, publishSequenceToApollo, addSequenceContacts, SEGMENT_APOLLO_LABEL, capPerCompany, inFlightByDomain, maxPerCompany, authorizeApolloSend, APOLLO_WORKFLOW, APOLLO_AUDIENCE };
