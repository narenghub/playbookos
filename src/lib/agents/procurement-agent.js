const { publicBaseUrl } = require('../public-host');
// Procurement Agent — daily sourcing briefing (v1) + automated supplier outreach (v2).
// v1: pulls market-intelligence demand and has Claude propose sourcing tasks, routed
// to the approval queue for the CEO.
// v2: takes APPROVED sourcing tasks, matches suppliers, generates + sends RFQ emails
// from the active procurement signatory, and scores the responses logged against them.
const crypto = require('crypto');
const { meteredCall } = require('../llm-spend');
const { query } = require('../db');
const { runClaudeAnalysis } = require('../core');
const { sendEmail, sendEmailOrReport } = require('../mailer');
const { logAgentActivity, enqueueApproval, getCEOUser, parseClaudeJSON, extractClaudeText } = require('../agent-core');
const rfqClaim = require('../idempotency/supplier-rfq');
// The send-time identity guard. Runs BEFORE the claim; see src/lib/procurement/rfq-identity-guard.js
// for why a checksum is insufficient at a supplier boundary.
const rfqGuard = require('../procurement/rfq-identity-guard');

const AGENT = 'procurement-agent';
const PROC_MODEL = 'claude-opus-4-8';
const BASE_URL = () => publicBaseUrl('https://playbook.abiozen.com');

function mondayOf(date = new Date()) {
  const d = new Date(date);
  const off = d.getUTCDay() === 0 ? -6 : 1 - d.getUTCDay();
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + off)).toISOString().slice(0, 10);
}
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Direct Claude call. json:true returns parsed JSON (or null); else raw text.
// THE TRANSPORT IS llm.js, AND THE SPEND IS RECORDED. This was a direct fetch to
// api.anthropic.com — one of eight near-identical copies, every one of them outside the
// `llm.call` kill switch, outside the request timeout, and invisible to any spend figure.
// meteredCall is the one chokepoint; the return envelope below is unchanged so no caller moves.
async function callClaude(prompt, { maxTokens = 1500, json = false } = {}) {
  const r = await meteredCall({ agent: 'procurement-agent', model: PROC_MODEL, prompt, maxTokens });
  if (r.error) return { data: null, text: null, error: r.error };
  return { data: json ? parseClaudeJSON(r.text) : null, text: r.text };
}

// ── WHO THIS AGENT SENDS AS, AND WHY IT IS NOT A CONSTANT ───────────────────
//
// THIS FUNCTION USED TO END IN A HARDCODED PERSON:
//
//     )).rows[0] || { name: 'Palash Das', email: 'palash@abiozen.com', id: null };
//
// Palash Das left the organization. The query above filters `is_active=1`, so once he was
// deactivated it returned NOTHING and the fallback took over — meaning the departure made the
// hardcoded identity MORE likely to be used, not less. This cron would have sent real supplier
// RFQs from, signed by, and reply-to a departed Procurement Director, every Tuesday, indefinitely.
// Nothing would have failed. The only thing stopping it was that `abiozen.com` is unauthorized in
// Resend, and a provider rejection is not a control.
//
// THE RESOLVER IS THE GOVERNED ONE. `office/procurement-rfq.js` resolveSignatory is already
// production-validated for exactly this question — active procurement_director, then
// procurement_team, then an admin/super_admin fallback, and NULL when there is nobody. Reusing it
// means the legacy weekly cron and the governed kernel path cannot disagree about who speaks for
// Abiozen procurement, which two separate resolvers would eventually do.
//
// IT FAILS CLOSED. No authorized signatory → no sender → nothing is sent. Defaulting to a name,
// any name, is how a departed employee ends up writing to suppliers.
const { resolveSignatory } = require('../office/procurement-rfq');

// ── THE COMPANY IS NOW STATED, NOT INHERITED ────────────────────────────────
//
// Owner policy 2026-12-05 (Option B) made the resolver company-scoped: an authorization belongs to
// a company, and `resolveSignatory` REQUIRES a company id. This is a PRE-KERNEL cron with no run
// and therefore no company context of its own, so it has to say which company it speaks for.
//
// ⚠️ IT FAILED CLOSED BY ACCIDENT FOR ONE REVISION. The call was `resolveSignatory({ query })` —
// the old one-argument shape — so once the signature changed, the DEPS OBJECT was being passed as
// the COMPANY ID. It matched no row, the resolution refused, nothing was sent: the right outcome
// reached for entirely the wrong reason, and it would have stopped being the right outcome the
// moment that argument coerced differently. "Fails closed by accident" is the defect class this
// project keeps finding, so the scoping is stated rather than left to a coincidence.
//
// If the company row cannot be resolved there is no signatory and nothing is sent — the same
// fail-closed posture as the rest of this path, for the same reason: a supplier letter with no
// established sender is worse than no letter.
const COMPANY_SLUG = process.env.PRPA_COMPANY_SLUG || 'abiozen';

async function getSignatory() {
  const co = (await query('SELECT id FROM companies WHERE slug = $1', [COMPANY_SLUG])).rows[0];
  if (!co) return null;
  return resolveSignatory(co.id, { query });
}
// Naresh gets the weekly brief.
async function getNaresh() {
  const r = (await query(
    `SELECT id, name, email FROM users WHERE is_active=1 AND role IN ('admin','super_admin')
     ORDER BY CASE WHEN LOWER(email) LIKE 'naren%' THEN 0 ELSE 1 END, created_at LIMIT 1`
  )).rows[0];
  return r || (await getCEOUser());
}

async function runProcurementBriefing({ dryRun = false } = {}) {
  const today = new Date().toISOString().slice(0, 10);
  const ceo = await getCEOUser();

  // Latest growth-intelligence analysis — molecules buyers search for but we lack.
  let topMolecules = [];
  const gi = (await query(
    `SELECT content FROM ai_analyses WHERE analysis_type='growth_intelligence' ORDER BY created_at DESC LIMIT 1`
  )).rows[0];
  if (gi) {
    try { topMolecules = (JSON.parse(gi.content).top_molecules || []).slice(0, 10); } catch {}
  }

  const pendingCoa = (await query(
    `SELECT name, COALESCE(coa_status,'pending') coa_status FROM skus
     WHERE is_active=1 AND COALESCE(coa_status,'pending') <> 'approved'
     ORDER BY name LIMIT 15`
  )).rows;
  const activeSkus = parseInt((await query(
    `SELECT COUNT(*) c FROM skus WHERE is_active=1`)).rows[0].c, 10);

  const demandText = topMolecules.length
    ? topMolecules.map((m, i) => `  ${i + 1}. ${m.molecule || m.name || '?'} — demand ${m.demand_signal || m.demand || '?'}, ${m.rationale || ''}`).join('\n')
    : '  (no growth-intelligence demand signals available yet)';
  const coaText = pendingCoa.length
    ? pendingCoa.map(c => `  - ${c.name} (COA: ${c.coa_status})`).join('\n')
    : '  (none)';

  const prompt = `You are the Procurement Agent for Abiozen LLC, a US pharmaceutical API distributor. Generate today's sourcing plan for the procurement team.

CATALOG: ${activeSkus} active SKUs.
BUYER DEMAND — molecules searched for but not yet sourced:
${demandText}
SKUs WITH PENDING COA (cannot be listed until resolved):
${coaText}

Return EXACTLY a JSON array of 5 sourcing tasks, no other text:
[{"molecule":"name","cas":"CAS number or empty","task":"specific sourcing action","rationale":"why this matters for revenue","estimated_value":1500,"priority":"HIGH|MEDIUM|LOW","confidence":80}]
estimated_value is the approximate USD spend to source the molecule. Prioritise high-demand molecules we do not yet carry. Do not invent CAS numbers — leave empty if unknown.`;

  let tasks = [];
  if (!dryRun) {
    const raw = await runClaudeAnalysis(prompt);
    const j = parseClaudeJSON(raw);
    if (Array.isArray(j)) tasks = j.slice(0, 5);
  }

  const queued = [];
  if (!dryRun) {
    for (const t of tasks) {
      const payload = {
        molecule: t.molecule || '', cas: t.cas || '',
        task: t.task || '', rationale: t.rationale || '',
        estimated_value: Number(t.estimated_value) || 0,
        amount: Number(t.estimated_value) || 0,
      };
      const approvalId = await enqueueApproval({
        agent_name: AGENT, action_type: 'procurement_sourcing_task',
        action_payload: payload, requested_for_user_id: ceo ? ceo.id : null,
        priority: ['HIGH', 'MEDIUM', 'LOW'].includes(String(t.priority).toUpperCase())
          ? String(t.priority).toUpperCase() : 'MEDIUM',
      });
      await logAgentActivity({
        agent_name: AGENT, action_type: 'procurement_sourcing_task',
        user_id: ceo ? ceo.id : null,
        reasoning: t.rationale || `Source ${t.molecule} based on buyer demand signals.`,
        source_kpi: 'kpi-sg-procurement',
        confidence_score: Number(t.confidence) || 70,
        output_summary: `Sourcing task queued for approval: ${t.task || t.molecule} (~$${payload.estimated_value}).`,
        requires_approval: true,
      });
      queued.push({ approval_id: approvalId, ...payload, priority: t.priority });
    }
  }

  return {
    generated_at: new Date().toISOString(), date: today,
    demand_molecules: topMolecules.length, pending_coa: pendingCoa.length,
    tasks_queued: queued.length, queued,
    note: 'All sourcing tasks were placed in the approval queue for CEO review before assignment.',
  };
}

// ── Function 1 — supplier database seed ───────────────────────────────────────
// 50 real pharmaceutical-raw-material suppliers (20 India, 20 China, 10 US/EU).
// IMPORTANT: contact_email values are PLAUSIBLE FORMATS for each company's public
// business-development inbox, NOT verified RFQ addresses. Verify (and correct) each
// address in the Supplier Database tab before enabling real outbound sends — an RFQ
// to a guessed address may bounce or reach the wrong desk.
const SUPPLIER_SEED = [
  // ── 20 Indian API manufacturers / CDMOs ──
  { name: 'Divi\'s Laboratories', country: 'India', region: 'india', contact_email: 'bd@divislabs.com', website: 'divislabs.com', specialties: ['GMP API', 'custom synthesis', 'nutraceuticals'], reliability_score: 90, gmp_certified: 1 },
  { name: 'Laurus Labs', country: 'India', region: 'india', contact_email: 'business@lauruslabs.com', website: 'lauruslabs.com', specialties: ['GMP API', 'ARV APIs', 'contract manufacturing'], reliability_score: 88, gmp_certified: 1 },
  { name: 'Aurobindo Pharma', country: 'India', region: 'india', contact_email: 'info@aurobindo.com', website: 'aurobindo.com', specialties: ['GMP API', 'generic APIs', 'intermediates'], reliability_score: 85, gmp_certified: 1 },
  { name: 'Hetero Drugs', country: 'India', region: 'india', contact_email: 'apis@heteroworld.com', website: 'heteroworld.com', specialties: ['GMP API', 'ARV APIs', 'oncology APIs'], reliability_score: 84, gmp_certified: 1 },
  { name: 'Dr. Reddy\'s Laboratories', country: 'India', region: 'india', contact_email: 'api@drreddys.com', website: 'drreddys.com', specialties: ['GMP API', 'custom pharma services'], reliability_score: 89, gmp_certified: 1 },
  { name: 'Cadila / Zydus', country: 'India', region: 'india', contact_email: 'api@zyduslife.com', website: 'zyduslife.com', specialties: ['GMP API', 'intermediates'], reliability_score: 83, gmp_certified: 1 },
  { name: 'Granules India', country: 'India', region: 'india', contact_email: 'sales@granulesindia.com', website: 'granulesindia.com', specialties: ['GMP API', 'PFI', 'paracetamol/metformin'], reliability_score: 82, gmp_certified: 1 },
  { name: 'Neuland Laboratories', country: 'India', region: 'india', contact_email: 'marketing@neulandlabs.com', website: 'neulandlabs.com', specialties: ['GMP API', 'peptide building blocks', 'CDMO'], reliability_score: 84, gmp_certified: 1 },
  { name: 'Sequent Scientific', country: 'India', region: 'india', contact_email: 'info@sequent.in', website: 'sequent.in', specialties: ['GMP API', 'veterinary APIs'], reliability_score: 78, gmp_certified: 1 },
  { name: 'Shilpa Medicare', country: 'India', region: 'india', contact_email: 'api@vbshilpa.com', website: 'shilpamedicare.com', specialties: ['GMP API', 'oncology APIs'], reliability_score: 80, gmp_certified: 1 },
  { name: 'MSN Laboratories', country: 'India', region: 'india', contact_email: 'bd@msnlabs.com', website: 'msnlabs.com', specialties: ['GMP API', 'intermediates'], reliability_score: 81, gmp_certified: 1 },
  { name: 'Vasudha Pharma Chem', country: 'India', region: 'india', contact_email: 'sales@vasudhapharma.com', website: 'vasudhapharma.com', specialties: ['intermediates', 'fine chemicals'], reliability_score: 74, gmp_certified: 0 },
  { name: 'Anthem Biosciences', country: 'India', region: 'india', contact_email: 'contact@anthembio.com', website: 'anthembio.com', specialties: ['custom synthesis', 'CRDMO', 'peptide building blocks'], reliability_score: 82, gmp_certified: 1 },
  { name: 'Syngene International', country: 'India', region: 'india', contact_email: 'business.development@syngeneintl.com', website: 'syngeneintl.com', specialties: ['custom synthesis', 'CRDMO', 'research chemicals'], reliability_score: 86, gmp_certified: 1 },
  { name: 'Sai Life Sciences', country: 'India', region: 'india', contact_email: 'bd@sailife.com', website: 'sailife.com', specialties: ['custom synthesis', 'CDMO', 'intermediates'], reliability_score: 83, gmp_certified: 1 },
  { name: 'Suven Pharmaceuticals', country: 'India', region: 'india', contact_email: 'info@suvenpharm.com', website: 'suvenpharm.com', specialties: ['custom synthesis', 'CDMO'], reliability_score: 80, gmp_certified: 1 },
  { name: 'Aarti Pharmalabs', country: 'India', region: 'india', contact_email: 'sales@aartipharmalabs.com', website: 'aartipharmalabs.com', specialties: ['intermediates', 'GMP API', 'xanthine derivatives'], reliability_score: 78, gmp_certified: 1 },
  { name: 'Optimus Drugs', country: 'India', region: 'india', contact_email: 'marketing@optimusdrugs.com', website: 'optimusdrugs.com', specialties: ['GMP API', 'generic APIs'], reliability_score: 72, gmp_certified: 1 },
  { name: 'Metrochem API', country: 'India', region: 'india', contact_email: 'sales@metrochemapi.com', website: 'metrochemapi.com', specialties: ['GMP API', 'intermediates'], reliability_score: 70, gmp_certified: 1 },
  { name: 'Honour Lab', country: 'India', region: 'india', contact_email: 'bd@honourlab.com', website: 'honourlab.com', specialties: ['GMP API', 'CNS APIs'], reliability_score: 71, gmp_certified: 1 },
  // ── 20 Chinese suppliers ──
  { name: 'Zhejiang Hisun Pharmaceutical', country: 'China', region: 'china', contact_email: 'export@hisunpharm.com', website: 'hisunpharm.com', specialties: ['GMP API', 'fermentation APIs'], reliability_score: 80, gmp_certified: 1 },
  { name: 'Zhejiang Huahai Pharmaceutical', country: 'China', region: 'china', contact_email: 'api@huahaipharm.com', website: 'huahaipharm.com', specialties: ['GMP API', 'sartans', 'intermediates'], reliability_score: 79, gmp_certified: 1 },
  { name: 'North China Pharmaceutical (NCPC)', country: 'China', region: 'china', contact_email: 'export@ncpc.com', website: 'ncpc.com', specialties: ['GMP API', 'antibiotics', 'vitamins'], reliability_score: 77, gmp_certified: 1 },
  { name: 'Zhejiang Jiuzhou Pharmaceutical', country: 'China', region: 'china', contact_email: 'sales@jiuzhou.com.cn', website: 'jiuzhoupharm.com', specialties: ['GMP API', 'custom synthesis', 'CDMO'], reliability_score: 78, gmp_certified: 1 },
  { name: 'Porton Pharma Solutions', country: 'China', region: 'china', contact_email: 'bd@porton.cn', website: 'porton.cn', specialties: ['CDMO', 'custom synthesis', 'intermediates'], reliability_score: 82, gmp_certified: 1 },
  { name: 'Asymchem Laboratories (Tianjin)', country: 'China', region: 'china', contact_email: 'marketing@asymchem.com', website: 'asymchem.com', specialties: ['CDMO', 'cross-coupling reagents', 'custom synthesis'], reliability_score: 84, gmp_certified: 1 },
  { name: 'Pharmaron', country: 'China', region: 'china', contact_email: 'bd@pharmaron.com', website: 'pharmaron.com', specialties: ['CRO/CDMO', 'research chemicals', 'building blocks'], reliability_score: 85, gmp_certified: 1 },
  { name: 'WuXi AppTec', country: 'China', region: 'china', contact_email: 'service@wuxiapptec.com', website: 'wuxiapptec.com', specialties: ['CRDMO', 'building blocks', 'custom synthesis'], reliability_score: 88, gmp_certified: 1 },
  { name: 'Shanghai Desano Chemical', country: 'China', region: 'china', contact_email: 'info@desano.com', website: 'desano.com', specialties: ['GMP API', 'ARV APIs', 'intermediates'], reliability_score: 75, gmp_certified: 1 },
  { name: 'Shanghai Aladdin Biochemical', country: 'China', region: 'china', contact_email: 'sales@aladdin-e.com', website: 'aladdin-e.com', specialties: ['research chemicals', 'reagents', 'building blocks'], reliability_score: 72, gmp_certified: 0 },
  { name: 'Bide Pharmatech (Shanghai)', country: 'China', region: 'china', contact_email: 'sales@bidepharm.com', website: 'bidepharm.com', specialties: ['research chemicals', 'building blocks', 'heterocycles'], reliability_score: 70, gmp_certified: 0 },
  { name: 'Wuhan Fortuna Chemical', country: 'China', region: 'china', contact_email: 'sales@whfortuna.com', website: 'whfortuna.com', specialties: ['fine chemicals', 'intermediates', 'fluorinated building blocks'], reliability_score: 66, gmp_certified: 0 },
  { name: 'Wuhan Senwayer Century Chemical', country: 'China', region: 'china', contact_email: 'sales@senwayer.com', website: 'senwayer.com', specialties: ['research chemicals', 'pharma intermediates'], reliability_score: 62, gmp_certified: 0 },
  { name: 'Hangzhou Dayangchem', country: 'China', region: 'china', contact_email: 'sales@dayangchem.com', website: 'dayangchem.com', specialties: ['fine chemicals', 'cross-coupling reagents', 'catalysts'], reliability_score: 65, gmp_certified: 0 },
  { name: 'Hangzhou Hyper Chemicals', country: 'China', region: 'china', contact_email: 'info@hyperchem.com', website: 'hyperchem.com', specialties: ['fluorine chemistry', 'building blocks'], reliability_score: 64, gmp_certified: 0 },
  { name: 'Jiangsu Yongan Pharmaceutical', country: 'China', region: 'china', contact_email: 'export@yonganpharm.com', website: 'yonganpharm.com', specialties: ['GMP API', 'intermediates'], reliability_score: 68, gmp_certified: 1 },
  { name: 'Nanjing Chemlin Chemical', country: 'China', region: 'china', contact_email: 'sales@chemlin.com.cn', website: 'chemlin.com.cn', specialties: ['research chemicals', 'building blocks', 'boronic acids'], reliability_score: 63, gmp_certified: 0 },
  { name: 'Shandong Xinhua Pharmaceutical', country: 'China', region: 'china', contact_email: 'export@xhzy.com', website: 'xinhuapharm.com', specialties: ['GMP API', 'analgesics', 'caffeine'], reliability_score: 74, gmp_certified: 1 },
  { name: 'Chengdu Boc Sciences (partner)', country: 'China', region: 'china', contact_email: 'sales@bocsci.com', website: 'bocsci.com', specialties: ['research chemicals', 'peptide building blocks', 'reagents'], reliability_score: 67, gmp_certified: 0 },
  { name: 'Zhejiang Tianyu Pharmaceutical', country: 'China', region: 'china', contact_email: 'bd@zjtianyu.com', website: 'tianyupharm.com', specialties: ['GMP API', 'sartans', 'intermediates'], reliability_score: 73, gmp_certified: 1 },
  // ── 10 US/EU distributors ──
  { name: 'Sigma-Aldrich (MilliporeSigma)', country: 'US', region: 'us', contact_email: 'techservice@sial.com', website: 'sigmaaldrich.com', specialties: ['research chemicals', 'reagents', 'reference standards'], reliability_score: 95, gmp_certified: 1 },
  { name: 'TCI America', country: 'US', region: 'us', contact_email: 'sales@tciamerica.com', website: 'tcichemicals.com', specialties: ['research chemicals', 'building blocks', 'reagents'], reliability_score: 92, gmp_certified: 0 },
  { name: 'Oakwood Chemical', country: 'US', region: 'us', contact_email: 'sales@oakwoodchemical.com', website: 'oakwoodchemical.com', specialties: ['building blocks', 'fluorinated reagents', 'heterocycles'], reliability_score: 86, gmp_certified: 0 },
  { name: 'Combi-Blocks', country: 'US', region: 'us', contact_email: 'sales@combi-blocks.com', website: 'combi-blocks.com', specialties: ['building blocks', 'boronic acids', 'cross-coupling reagents'], reliability_score: 87, gmp_certified: 0 },
  { name: 'AK Scientific', country: 'US', region: 'us', contact_email: 'sales@aksci.com', website: 'aksci.com', specialties: ['research chemicals', 'building blocks', 'intermediates'], reliability_score: 82, gmp_certified: 0 },
  { name: 'Fisher Scientific (Thermo)', country: 'US', region: 'us', contact_email: 'custserv@fishersci.com', website: 'fishersci.com', specialties: ['research chemicals', 'reagents', 'lab supply'], reliability_score: 90, gmp_certified: 0 },
  { name: 'Alfa Aesar (Thermo)', country: 'US', region: 'us', contact_email: 'info@alfa.com', website: 'alfa.com', specialties: ['research chemicals', 'metals', 'catalysts'], reliability_score: 88, gmp_certified: 0 },
  { name: 'Enamine (US/EU)', country: 'US', region: 'us', contact_email: 'order@enamine.net', website: 'enamine.net', specialties: ['building blocks', 'screening compounds', 'peptide building blocks'], reliability_score: 89, gmp_certified: 0 },
  { name: 'Fluorochem', country: 'Europe', region: 'europe', contact_email: 'sales@fluorochem.co.uk', website: 'fluorochem.co.uk', specialties: ['fluorine chemistry', 'building blocks', 'reagents'], reliability_score: 84, gmp_certified: 0 },
  { name: 'Carbosynth / Biosynth', country: 'Europe', region: 'europe', contact_email: 'enquiries@biosynth.com', website: 'biosynth.com', specialties: ['carbohydrates', 'nucleosides', 'building blocks'], reliability_score: 83, gmp_certified: 0 },
];

async function seedSupplierDatabase() {
  const existing = (await query('SELECT COUNT(*)::int c FROM suppliers')).rows[0].c;
  if (existing > 0) return { seeded: 0, skipped: existing, note: 'suppliers already populated' };
  let seeded = 0;
  for (const s of SUPPLIER_SEED) {
    await query(
      // provenance='seed' marks these rows as invented. The addresses are
      // plausible in format and belong to nobody; without this a recruiter
      // cannot tell them from a contact built out of a real email.
      // The early return above means an already-populated table is never
      // touched, so this can never relabel a real supplier row.
      `INSERT INTO suppliers (id, name, country, region, contact_email, website, specialties,
         reliability_score, avg_response_days, gmp_certified, total_orders, created_at, updated_at,
         provenance)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,NOW(),NOW(),'seed')`,
      [crypto.randomUUID(), s.name, s.country, s.region, s.contact_email, s.website,
       JSON.stringify(s.specialties), s.reliability_score,
       s.region === 'india' || s.region === 'china' ? 4 : 2, s.gmp_certified]
    );
    seeded++;
  }
  await logAgentActivity({ agent_name: AGENT, action_type: 'supplier_db_seeded',
    reasoning: `Seeded ${seeded} suppliers (20 India, 20 China, 10 US/EU).`, source_kpi: 'kpi-sg-procurement',
    output_summary: `seeded=${seeded}` }).catch(() => {});
  return { seeded, skipped: 0 };
}

// Pull molecule + CAS + targets out of an approval payload (structured fields first,
// then regex over the free-text `task` string).
function parseApproval(payload, actionType) {
  let p = {};
  try { p = typeof payload === 'string' ? JSON.parse(payload) : (payload || {}); } catch {}
  const task = String(p.task || '');
  const casM = task.match(/CAS:?\s*([0-9]{2,7}-[0-9]{2}-[0-9])/i);
  const nameM = task.match(/Source\s+(.+?)\s*\(CAS/i);
  const qtyM = task.match(/Target:?\s*([0-9]+\s*kg)/i);
  const purM = task.match(/([0-9]{2,3}(?:\.[0-9]+)?%\+?)\s*purity/i);
  const category = (task.match(/—\s*([^—]+?)\s*—/) || [])[1] || p.category || null;
  // Strip a leading category prefix that some approval payloads embed in the name
  // (e.g. "GMP API: Tacrolimus Monohydrate" → "Tacrolimus Monohydrate") so the RFQ
  // subject/email names the molecule cleanly.
  const cleanName = n => String(n || '').replace(/^\s*(GMP\s*API|Research\s*Chemical|API|Intermediate)\s*:\s*/i, '').trim();
  return {
    molecule_name: cleanName(p.molecule_name || (nameM && nameM[1]) || '') || null,
    cas_number: p.cas_number || (casM && casM[1]) || null,
    target_quantity: p.target_quantity || (qtyM && qtyM[1]) || '25kg',
    target_purity: p.target_purity || (purM && purM[1]) || '99%',
    category: category ? category.trim() : null,
    gmp_required: actionType === 'source_gmp_api' ? 1 : 0,
  };
}

// Match the best N suppliers for a molecule. Score = specialty overlap + GMP fit +
// cost-region preference (India/China first). Deterministic, no LLM.
async function matchSuppliers(mol, n = 3) {
  const suppliers = (await query('SELECT * FROM suppliers')).rows;
  const cat = String(mol.category || '').toLowerCase();
  const wantGmp = mol.gmp_required === 1;
  const scored = suppliers.map(s => {
    let specs = [];
    try { specs = JSON.parse(s.specialties || '[]'); } catch {}
    const specText = specs.join(' ').toLowerCase();
    let score = (Number(s.reliability_score) || 50) * 0.4; // reliability baseline
    // specialty overlap with the molecule category
    if (cat) for (const w of cat.split(/[^a-z]+/).filter(x => x.length > 3)) if (specText.includes(w)) score += 8;
    if (wantGmp) score += s.gmp_certified ? 25 : -30; else if (specText.includes('research') || specText.includes('building block')) score += 8;
    // cost-region preference for non-GMP; GMP tilts less aggressively
    if (s.region === 'india') score += wantGmp ? 12 : 15;
    else if (s.region === 'china') score += wantGmp ? 8 : 12;
    else score += 3;
    return { supplier: s, matchScore: score };
  }).filter(x => !(wantGmp && !x.supplier.gmp_certified) || true) // GMP handled via score penalty
   .sort((a, b) => b.matchScore - a.matchScore);
  return scored.slice(0, n).map(x => x.supplier);
}

// ── Function 2 — RFQs from approved sourcing tasks ────────────────────────────
async function generateRFQsFromApprovals({ weekStart } = {}) {
  const week = weekStart || mondayOf();
  const approvals = (await query(
    `SELECT id, action_type, action_payload, priority, requested_for_user_id FROM approval_queue
     WHERE action_type IN ('source_molecule','source_gmp_api') AND status='approved'
     ORDER BY created_at DESC`
  )).rows;

  // The RFQ's assignee. NULL rather than a departed person: an unassigned RFQ is visible as
  // unassigned, whereas one owned by somebody who has left looks handled and is not.
  const sig = await getSignatory();
  const created = [];
  for (const a of approvals) {
    const m = parseApproval(a.action_payload, a.action_type);
    if (!m.molecule_name) continue;
    // Dedup: one RFQ per approval, and unique on (week, molecule).
    const exists = (await query(
      `SELECT id FROM rfq_requests WHERE approval_id=$1 OR (week_start=$2 AND LOWER(molecule_name)=LOWER($3))`,
      [a.id, week, m.molecule_name]
    )).rows[0];
    if (exists) continue;
    const rfqId = crypto.randomUUID();
    await query(
      `INSERT INTO rfq_requests (id, molecule_name, cas_number, target_quantity, target_purity,
         gmp_required, week_start, status, priority, assigned_to_user_id, approval_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,NOW())
       ON CONFLICT (week_start, molecule_name) DO NOTHING`,
      [rfqId, m.molecule_name, m.cas_number, m.target_quantity, m.target_purity, m.gmp_required,
       week, String(a.priority || 'medium').toLowerCase(), sig ? sig.id : null, a.id]
    );
    const suppliers = await matchSuppliers(m, 3);
    created.push({ rfq_id: rfqId, ...m, suppliers });
  }
  return { week_start: week, rfqs: created };
}

// ── Function 3 — RFQ email copy (Claude) ──────────────────────────────────────
// ── THE GENERATOR CONSUMES AN APPROVED DECISION, IT DOES NOT RE-DERIVE IDENTITY ──
//
// `mol` must be the approved facts produced by rfqGuard.guardSend — carrying __approvedByDecision —
// and NOT the rfq_requests row. Without this check the sequence that reached three suppliers stays
// available: the guard approves the canonical identity, the renderer reads the stale filed CAS from
// the RFQ row, and the wrong number leaves the system anyway with a clean decision record behind it.
// Throwing rather than falling back, because a renderer handed unapproved identity has no safe
// default. A dry run passes `{ ...mol, __approvedByDecision: 'dry-run' }` so previews still work
// without claiming or sending.
async function generateRFQEmail(mol, supplier, rfqId, sig) {
  if (!mol || mol.__approvedByDecision === undefined || mol.__approvedByDecision === null) {
    throw new Error('generateRFQEmail requires identity facts approved by rfq-identity-guard; '
      + 'it must not re-derive identity from the RFQ row');
  }
  // The signatory is REQUIRED and is never defaulted here. The same reasoning as the approved
  // identity above: a renderer that can invent who the letter is from is a renderer that will.
  if (!sig || !sig.name || !sig.email || !sig.title) {
    throw new Error('generateRFQEmail requires a resolved active signatory: no supplier letter may '
      + 'be written without an authorized person to send it from');
  }
  const gmpBlock = mol.gmp_required
    ? '- GMP certificate and DMF availability (this is a GMP-grade requirement)\n' : '';
  const prompt = `Write a professional pharmaceutical procurement RFQ email from a US API distributor to a supplier. Return ONLY the email body as plain text with line breaks (no subject line, no markdown, no preamble).

Supplier: ${supplier.name}${supplier.contact_name ? ' (attn: ' + supplier.contact_name + ')' : ''}
Molecule: ${mol.molecule_name}${mol.cas_number ? ' (CAS ' + mol.cas_number + ')' : ''}

Request, professionally worded, asking the supplier to quote:
- Price per kg for ${mol.target_quantity || '25kg'}
- Purity specification (target ${mol.target_purity || '99%'})
${gmpBlock}- COA format / availability
- Lead time
- Minimum order quantity
- Sample availability (5-10 g for evaluation)

Tone: concise, courteous, industry-standard B2B pharma procurement. Open with a brief line about Abiozen sourcing this molecule for its US customers. Do NOT invent prices, volumes beyond those stated, or commitments. Close with the signature block exactly:

${sig.name}
${sig.title}
Abiozen LLC
${sig.email}`;
  const { text, error } = await callClaude(prompt, { maxTokens: 900 });
  const subject = `RFQ — ${mol.molecule_name}${mol.cas_number ? ' (' + mol.cas_number + ')' : ''} — Abiozen LLC`;
  return { subject, body: text || null, error };
}

// ── Function 4 — send RFQ emails ──────────────────────────────────────────────
// dryRun=true (default is caller's choice) logs the email without sending. Real
// sends go FROM the RESOLVED ACTIVE SIGNATORY to the supplier's contact_email. NOTE: these
// reach REAL external companies — verify contact_email accuracy before enabling.
async function sendRFQEmails(rfqIds, dryRun = false) {
  const out = { sent: 0, failed: 0, skipped: 0, dryRun, details: [] };

  // ── NO INVARIANT, NO CONSEQUENTIAL ACTION ─────────────────────────────────
  //
  // Claim-before-act is only a guarantee while the UNIQUE index exists: without it the claim INSERT
  // simply succeeds twice and the duplicate send is back. The index cannot be created while the
  // table holds historical duplicate (rfq_id, supplier_id) pairs, and choosing which of those to
  // keep is a human decision about real correspondence — so boot reports it rather than guessing.
  //
  // Until it is resolved, this refuses to send. Emailing a supplier twice is worse than emailing
  // them late, and this is the same rule the kill switch applies to an unreadable kill-state.
  if (!dryRun && !(await rfqClaim.isEnforced(query))) {
    out.details.push('REFUSED: supplier_outreach_log has no UNIQUE (rfq_id, supplier_id) index, so a '
      + 'duplicate RFQ to a real supplier cannot be prevented. Resolve the duplicate rows reported '
      + 'at boot, then re-run.');
    out.blocked = true;
    return out;
  }

  // ── FAIL CLOSED BEFORE ANY SUPPLIER IS CONTACTED ──────────────────────────
  const sig = await getSignatory();
  if (!sig) {
    // `details` is this function's channel — runProcurementAgent maps it onto `errors`. The
    // idempotency refusal above uses the same one; a second channel here would be a message
    // nobody reads.
    out.details.push('REFUSED: no active procurement signatory could be resolved, so no supplier RFQ was '
      + 'sent: there is nobody these letters could honestly be from. Fill procurement_director or '
      + 'procurement_team in Team Management.');
    out.blocked = true;
    return out;
  }
  const fromLine = `${sig.name} <${sig.email}>`;

  for (const rfqId of rfqIds) {
    const rfq = (await query('SELECT * FROM rfq_requests WHERE id=$1', [rfqId])).rows[0];
    if (!rfq) { out.skipped++; continue; }

    // ── IDENTITY BEFORE CLAIM, BEFORE GENERATION, BEFORE SEND ──────────────
    //
    // One decision per RFQ, because identity is a property of the request and not of the
    // supplier pair. It is taken here, ahead of matchSuppliers and ahead of every claim, so a
    // refusal leaves NO pending supplier_outreach_log row, no Claude call and no email attempt.
    //
    // The guard applies to rows that predate it. An RFQ is not grandfathered by its created_at:
    // the invariant is about the moment of the consequential action, so the four existing
    // unresolved RFQs become unsendable until their identities are established. That is intended.
    //
    // A dry run does not take a decision, because it performs no consequential action and a
    // persisted `allow` for a send that never happened would be false evidence. It still reports
    // what the guard WOULD say, so a preview surfaces refusals.
    const identityCols = { id: rfq.id, molecule_name: rfq.molecule_name, cas_number: rfq.cas_number };
    let approvedMol;
    if (dryRun) {
      const preview = await rfqGuard.decide(query, identityCols);
      if (preview.decision !== 'allow') {
        out.details.push(`${rfq.molecule_name}: would be REFUSED (${preview.refusal_reason}) — dry run, nothing claimed`);
        out.refused = (out.refused || 0) + 1;
        continue;
      }
      approvedMol = { molecule_name: preview.approved_name, cas_number: preview.approved_cas,
        __approvedByDecision: 'dry-run' };
    } else {
      const verdict = await rfqGuard.guardSend(query, identityCols);
      if (!verdict.allow) {
        // The RFQ is preserved and is NOT marked sent. It is durably classified as requiring
        // identity review by the decision row itself; no new ruling surface is invented here.
        out.details.push(`${rfq.molecule_name}: REFUSED — ${verdict.reason}`
          + (verdict.persistError ? ` (${verdict.persistError})` : '')
          + (verdict.decisionId ? ` [decision ${verdict.decisionId}]` : ' [NO DECISION PERSISTED — failed closed]'));
        out.refused = (out.refused || 0) + 1;
        continue;
      }
      approvedMol = verdict.approved;
    }

    // Commercial, non-identity fields travel with the approved identity. The identity fields come
    // ONLY from the decision.
    const mol = { ...approvedMol, target_quantity: rfq.target_quantity,
      target_purity: rfq.target_purity, gmp_required: rfq.gmp_required };
    const suppliers = await matchSuppliers({ ...mol, category: null }, 3);
    let anySent = false;
    for (const s of suppliers) {
      // ── CLAIM BEFORE ACT ─────────────────────────────────────────────────
      //
      // The claim row goes in BEFORE the email is generated or sent, and a UNIQUE violation on
      // (rfq_id, supplier_id) means another execution already owns this send. This replaces a
      // SELECT-then-send check whose window allowed two real duplicates: a send whose record was
      // lost, and two overlapping runs both reading "not contacted".
      //
      // Claiming before generateRFQEmail also means a concurrent run does not pay for a Claude call
      // it is about to discard.
      //
      // A DRY RUN MUST NOT CLAIM. The first draft of this claimed first and checked dryRun after,
      // which would have let a dry run take the claim and make the next REAL run skip the supplier
      // — a preview silently cancelling the work it was previewing.
      if (dryRun) {
        out.details.push(`${rfq.molecule_name}/${s.name}: would send (dry run, nothing claimed)`);
        continue;
      }

      const claimId = await rfqClaim.claim(query, {
        rfqId, supplierId: s.id, email: s.contact_email,
      });
      if (!claimId) { out.skipped++; continue; }   // another execution holds it

      const { subject, body, error } = await generateRFQEmail(mol, s, rfqId, sig);
      if (!body) {
        // The claim is kept and marked failed rather than deleted. Deleting it would reopen the
        // window; a kept row says "this pair was attempted and did not send", which is a fact.
        await rfqClaim.markFailed(query, claimId, error || 'no body generated');
        out.failed++; out.details.push(`${rfq.molecule_name}/${s.name}: ${error || 'no body'}`);
        continue;
      }
      const html = `<div style="font-family:Arial;font-size:14px;line-height:1.6;color:#222;white-space:pre-wrap">${esc(body)}</div>`;

      // Declares an explicit kill-switch identity for the same reason the inquiry path does: this
      // is an external send on a pre-kernel path, and `workflow:legacy-supplier-rfq-email` can now
      // stop it alone. The fail-closed signatory guard above is the primary control; this is the
      // operator's handle on the workflow itself.
      // `product` binds the sender: fromLine must resolve to a registered Abiozen
      // identity (palash@abiozen.com for procurement), and the gate refuses the
      // send if it does not. A supplier receiving an Abiozen RFQ from another
      // company's domain is the failure mailer.js already describes in prose;
      // this is the part that enforces it.
      const ok = await sendEmail({ to: s.contact_email, subject, html, from: fromLine,
        replyTo: sig.email, product: 'abiozen',
        workflow: 'legacy-supplier-rfq-email', agent: 'procurement-agent' });
      if (!ok) {
        await rfqClaim.markFailed(query, claimId, 'send refused by the mail provider');
        out.failed++; out.details.push(`${rfq.molecule_name}/${s.name}: send failed`);
        continue;
      }
      await rfqClaim.confirm(query, claimId, { subject, body });
      out.sent++; anySent = true;
    }
    if (anySent) await query(`UPDATE rfq_requests SET status='sent' WHERE id=$1 AND status='pending'`, [rfqId]);
  }
  return out;
}

// ── Function 5 — score + rank supplier responses ──────────────────────────────
async function scoreAndRankSuppliers(rfqId, { notify = true } = {}) {
  const rfq = (await query('SELECT * FROM rfq_requests WHERE id=$1', [rfqId])).rows[0];
  if (!rfq) return { error: 'RFQ not found' };
  const responses = (await query('SELECT * FROM rfq_responses WHERE rfq_id=$1', [rfqId])).rows;
  if (!responses.length) return { error: 'no responses to score', scored: 0 };

  const prices = responses.map(r => Number(r.price_per_kg)).filter(x => x > 0);
  const leads = responses.map(r => Number(r.lead_time_days)).filter(x => x > 0);
  const minPrice = prices.length ? Math.min(...prices) : 0;
  const minLead = leads.length ? Math.min(...leads) : 0;

  for (const r of responses) {
    let score = 0;
    // Price competitiveness — 30 pts (lowest = 30, scaled inversely)
    if (minPrice > 0 && Number(r.price_per_kg) > 0) score += 30 * (minPrice / Number(r.price_per_kg));
    // Lead time — 20 pts (fastest = 20)
    if (minLead > 0 && Number(r.lead_time_days) > 0) score += 20 * (minLead / Number(r.lead_time_days));
    // GMP/COA — 25 pts
    let doc = 0;
    if (r.coa_available) doc += 12;
    if (/available|yes|gmp|dmf/i.test(String(r.gmp_status || ''))) doc += 13;
    score += Math.min(25, doc);
    // Sample — 10 pts
    if (r.sample_available) score += 10;
    // Supplier reliability — 15 pts
    const rel = r.supplier_id ? (await query('SELECT reliability_score FROM suppliers WHERE id=$1', [r.supplier_id])).rows[0] : null;
    score += 15 * ((rel ? Number(rel.reliability_score) : 60) / 100);
    await query('UPDATE rfq_responses SET score=$1, recommended=0 WHERE id=$2', [Math.round(score), r.id]);
  }
  // Mark the winner
  const ranked = (await query('SELECT * FROM rfq_responses WHERE rfq_id=$1 ORDER BY score DESC', [rfqId])).rows;
  if (ranked[0]) await query('UPDATE rfq_responses SET recommended=1 WHERE id=$1', [ranked[0].id]);
  await query(`UPDATE rfq_requests SET status='compared' WHERE id=$1 AND status IN ('sent','responded')`, [rfqId]);

  // The Claude comparison summary + Palash email are only produced when notifying —
  // per-response re-scoring calls this with notify:false to stay fast/cheap.
  let summary = null;
  if (notify) {
    const table = ranked.map((r, i) => `${i + 1}. ${r.supplier_name}: $${r.price_per_kg}/kg, ${r.lead_time_days}d lead, GMP:${r.gmp_status || '?'}, COA:${r.coa_available ? 'Y' : 'N'}, sample:${r.sample_available ? 'Y' : 'N'}, score ${r.score}`).join('\n');
    summary = (await callClaude(
      `You are a pharmaceutical procurement analyst. In 3-4 sentences, summarise this supplier comparison for ${rfq.molecule_name} and justify the recommended supplier (highest score). Be specific about the price/lead-time/quality trade-off. Do not invent data.\n\n${table}`,
      { maxTokens: 400 })).text;
    const sig = await getSignatory();
    const rows = ranked.map((r, i) => `<tr style="background:${i === 0 ? '#f0fdf4' : '#fff'}">
      <td style="padding:6px 10px;border:1px solid #e2e8f0">${i === 0 ? '⭐ ' : ''}${esc(r.supplier_name)}</td>
      <td style="padding:6px 10px;border:1px solid #e2e8f0">$${esc(r.price_per_kg)}/kg</td>
      <td style="padding:6px 10px;border:1px solid #e2e8f0">${esc(r.lead_time_days)}d</td>
      <td style="padding:6px 10px;border:1px solid #e2e8f0">${esc(r.gmp_status || '—')}</td>
      <td style="padding:6px 10px;border:1px solid #e2e8f0">${r.coa_available ? 'Yes' : 'No'}</td>
      <td style="padding:6px 10px;border:1px solid #e2e8f0;font-weight:700">${esc(r.score)}</td></tr>`).join('');
    // Skipped rather than defaulted when nobody holds the role. An internal notification that
    // cannot be addressed is not a reason to invent an addressee.
    if (sig) await sendEmailOrReport({
      to: sig.email,
      subject: `Supplier comparison ready — ${rfq.molecule_name}`,
      html: `<div style="font-family:Arial;max-width:640px">
        <h2 style="color:#1B3A6B">Supplier comparison — ${esc(rfq.molecule_name)}</h2>
        <p style="font-size:14px;color:#333">${esc(summary || 'Scored ' + ranked.length + ' responses.')}</p>
        <table style="border-collapse:collapse;font-size:13px;width:100%">
          <tr style="background:#1B3A6B;color:#fff"><th style="padding:6px 10px;text-align:left">Supplier</th><th style="padding:6px 10px">Price</th><th style="padding:6px 10px">Lead</th><th style="padding:6px 10px">GMP</th><th style="padding:6px 10px">COA</th><th style="padding:6px 10px">Score</th></tr>
          ${rows}
        </table>
        <p style="margin-top:14px"><a href="${BASE_URL()}/#procurement-agent" style="background:#0D7377;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none">Review & approve →</a></p>
      </div>`,
    }, 'procurement-agent: Supplier comparison ready — rfq.molecule_name').catch(e => console.error('[procurement] comparison email failed:', e.message));
  }

  await logAgentActivity({ agent_name: AGENT, action_type: 'suppliers_scored', user_id: rfq.assigned_to_user_id || null,
    reasoning: `Scored ${ranked.length} responses for ${rfq.molecule_name}; recommended ${ranked[0]?.supplier_name}.`,
    source_kpi: 'kpi-sg-procurement', output_summary: `rfq=${rfqId} scored=${ranked.length} winner=${ranked[0]?.supplier_name}` }).catch(() => {});
  return { rfq_id: rfqId, scored: ranked.length, recommended: ranked[0]?.supplier_name, summary, ranked };
}

// ── Function 6 — orchestration ────────────────────────────────────────────────
async function runProcurementAgent({ dryRun = false, weekStart } = {}) {
  const week = weekStart || mondayOf();
  const { rfqs } = await generateRFQsFromApprovals({ weekStart: week });
  const out = { week_start: week, rfqs_created: rfqs.length, emails_sent: 0, suppliers_contacted: 0, molecules_covered: rfqs.length, dryRun, errors: [] };

  if (rfqs.length) {
    const send = await sendRFQEmails(rfqs.map(r => r.rfq_id), dryRun);
    out.emails_sent = send.sent;
    out.suppliers_contacted = send.sent;
    out.errors = send.details;
  }

  const sig = await getSignatory();
  const naresh = await getNaresh();
  if (!dryRun && rfqs.length) {
    const molList = rfqs.map(r => `${r.molecule_name}${r.cas_number ? ' (' + r.cas_number + ')' : ''}`).join(', ');
    if (sig) await sendEmailOrReport({ to: sig.email, subject: `${out.emails_sent} RFQ emails dispatched this week`,
      html: `<div style="font-family:Arial;max-width:600px"><h2 style="color:#1B3A6B">Procurement Agent — RFQs sent</h2>
        <p style="font-size:14px">Sent <strong>${out.emails_sent}</strong> RFQ emails to suppliers for <strong>${rfqs.length}</strong> molecules this week.</p>
        <p style="font-size:13px;color:#555">Molecules: ${esc(molList)}</p>
        <p><a href="${BASE_URL()}/#procurement-agent" style="background:#0D7377;color:#fff;padding:10px 20px;border-radius:6px;text-decoration:none">Open Procurement Agent →</a></p></div>` }, 'procurement-agent: out.emails_sent RFQ emails dispatched this we').catch(() => {});
    if (naresh && naresh.email && (!sig || naresh.email !== sig.email)) {
      await sendEmailOrReport({ to: naresh.email, subject: `Procurement Agent: ${rfqs.length} RFQs dispatched this week`,
        html: `<div style="font-family:Arial"><p>Procurement Agent dispatched <strong>${out.emails_sent}</strong> RFQ emails across <strong>${rfqs.length}</strong> molecules this week (${esc(week)}).</p></div>` }, 'procurement-agent: Procurement Agent: rfqs.length RFQs dispatche').catch(() => {});
    }
  }

  await logAgentActivity({ agent_name: AGENT, action_type: 'procurement_agent_run', user_id: null,
    reasoning: `Created ${out.rfqs_created} RFQs, sent ${out.emails_sent} supplier emails${dryRun ? ' (dryRun)' : ''} for week ${week}.`,
    source_kpi: 'kpi-sg-procurement', confidence_score: out.errors.length ? 60 : 90,
    output_summary: `rfqs=${out.rfqs_created} emails=${out.emails_sent} dryRun=${dryRun}` }).catch(() => {});
  return out;
}

// Thursday follow-up: flag RFQ outreach with no supplier response after 48h.
async function checkNoResponse({ hours = 48 } = {}) {
  const cutoff = new Date(Date.now() - hours * 3600000).toISOString();
  const stale = await query(
    `UPDATE supplier_outreach_log SET status='no_response'
     WHERE status='sent' AND replied_at IS NULL AND sent_at < $1 RETURNING id, rfq_id`, [cutoff]
  );
  return { flagged_no_response: stale.rowCount };
}

// parseApproval is exported so scripts/gate2-approval-provenance.js can show what PRODUCTION
// derives from an approval payload. A pure function, exported only; reimplementing it in the
// provenance script would answer a different question than the one that was asked.
module.exports = {
  parseApproval,
  runProcurementBriefing, seedSupplierDatabase, generateRFQsFromApprovals, generateRFQEmail,
  sendRFQEmails, scoreAndRankSuppliers, runProcurementAgent, checkNoResponse, matchSuppliers,
};
