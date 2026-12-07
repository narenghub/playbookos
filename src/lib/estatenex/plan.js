// ── ESTATENEX — the operating plan, as data ──────────────────────────────────
//
// Source: "EstateNex Master Product Strategy, Business Architecture and Development Directive",
// v1.0, 7 December 2026. Every value here is a PLANNING value from that document: a screening
// target, a stage name, a roadmap phase. None of it is a measured result, and the overview route
// labels it as such so the screen can never present a target as an outcome.
//
// This module is deliberately pure (no db, no I/O) so the lifecycle and the gates can be unit
// tested and reused by the acquisition CRM when it lands, rather than re-typed there.

'use strict';

// The six-action operating interface (§9).
const WORKFLOW = [
  { key: 'find',     label: 'Find Deals' },
  { key: 'analyze',  label: 'Analyze Deal' },
  { key: 'contact',  label: 'Contact Seller' },
  { key: 'contract', label: 'Secure Contract' },
  { key: 'exit',     label: 'Find Buyers or Develop' },
  { key: 'close',    label: 'Close & Collect' },
];

// The controlled acquisition lifecycle (§11). `approval: true` marks a stage that may only be
// ENTERED by an authorised human — the CRM enforces this in code when it is built; it is recorded
// here so there is one definition of where the gates sit.
const LIFECYCLE = [
  { key: 'discovered',          label: 'Discovered' },
  { key: 'ownership_research',  label: 'Ownership Research' },
  { key: 'owner_verified',      label: 'Owner Verified' },
  { key: 'contact_verification', label: 'Contact Verification' },
  { key: 'underwriting',        label: 'Underwriting' },
  { key: 'compliance_review',   label: 'Compliance Review' },
  { key: 'outreach_approved',   label: 'Outreach Approved',           approval: true },
  { key: 'contacted',           label: 'Contacted' },
  { key: 'interested_seller',   label: 'Interested Seller' },
  { key: 'offer_prepared',      label: 'Offer Prepared' },
  { key: 'offer_approved',      label: 'Offer Approved',              approval: true },
  { key: 'negotiation',         label: 'Negotiation' },
  { key: 'under_contract',      label: 'Under Contract' },
  { key: 'title_payoff_verification', label: 'Title and Payoff Verification' },
  { key: 'financing_or_buyer',  label: 'Financing or Buyer Confirmed' },
  { key: 'closing_approved',    label: 'Closing Approved',            approval: true },
  { key: 'closed',              label: 'Closed' },
];
const TERMINAL = ['rejected', 'declined', 'expired', 'cancelled', 'withdrawn', 'postponed', 'archived'];

// Investment strategies (§4).
const STRATEGIES = [
  { key: 'wholesale',      label: 'Contract assignment / wholesale' },
  { key: 'direct_resale',  label: 'Direct acquisition and resale' },
  { key: 'fix_and_flip',   label: 'Local fix-and-flip' },
  { key: 'rental',         label: 'Buy-and-hold rental' },
  { key: 'brrrr',          label: 'BRRRR / capital recycling' },
  { key: 'joint_venture',  label: 'Joint venture / regional development' },
];

// Proposed initial screening criteria. Dollar figures are whole US dollars. TARGETS, not results.
const SCREENING = [
  { label: 'Available investment capital', value: '$100K–$200K' },
  { label: 'Initial property type',        value: 'Single-family houses' },
  { label: 'Additional property type',     value: 'Verified legal four-unit buildings' },
  { label: 'Target purchase price',        value: '$60K–$120K' },
  { label: 'Target renovation',            value: '$25K–$50K' },
  { label: 'Minimum projected flip profit', value: '$30K' },
  { label: 'Target local project duration', value: '90–120 days' },
  { label: 'Initial assignment fee target', value: '$5K–$15K' },
  { label: 'Completed flips by Dec 2027',  value: '5' },
  { label: 'Initial regional buyer network', value: '20–30 verified buyers' },
];

// Phase 1 markets (§5). Candidates, not approvals.
const MARKETS = {
  phase1: ['Cook', 'Lake', 'DuPage', 'Will'],
  phase1_additional: ['Kane', 'McHenry', 'Winnebago'],
  phase2_states: ['Indiana', 'Wisconsin', 'Michigan', 'Ohio'],
};

// Roadmap (§26). `status` is the only field that changes as work lands; it is edited here, in a
// reviewed commit, rather than set from the UI — a roadmap that anyone can tick is not a record.
const ROADMAP = [
  { phase: 0, label: 'Architecture and feasibility',      target: 'Days 1–3',     status: 'in_progress' },
  { phase: 1, label: 'Property intelligence foundation',  target: 'Weeks 1–2',    status: 'not_started' },
  { phase: 2, label: 'Underwriting and acquisition',      target: 'Weeks 3–4',    status: 'not_started' },
  { phase: 3, label: 'Buyer matching and closing',        target: 'Weeks 5–6',    status: 'not_started' },
  { phase: 4, label: 'Construction and capital',          target: 'Months 2–3',   status: 'not_started' },
  { phase: 5, label: 'Rental and regional expansion',     target: 'Months 3–6',   status: 'not_started' },
  { phase: 6, label: 'Institutional operations',          target: 'Months 6–12+', status: 'not_started' },
];
const ROADMAP_STATUSES = ['not_started', 'in_progress', 'awaiting_approval', 'done'];

// Actions no agent or automation may take on its own (§11, §17, §24). The approval layer enforces
// these; the list exists so the screen states them and a test can pin that it does.
const HUMAN_ONLY = [
  'Sign a contract',
  'Submit a binding bid or offer',
  'Purchase property',
  'Transfer money',
  'Borrow, accept financing or pledge assets',
  'Approve a contractor payment',
  'Send outreach to a property owner',
];

function overview() {
  return {
    product: 'estatenex',
    name: 'EstateNex',
    tagline: 'Discover. Acquire. Develop. Invest.',
    internal_only: true,
    plan_version: '1.0 (2026-12-07)',
    basis: 'planning targets — not measured results',
    workflow: WORKFLOW,
    lifecycle: LIFECYCLE,
    terminal_states: TERMINAL,
    strategies: STRATEGIES,
    screening: SCREENING,
    markets: MARKETS,
    roadmap: ROADMAP,
    human_only: HUMAN_ONLY,
  };
}

module.exports = { WORKFLOW, LIFECYCLE, TERMINAL, STRATEGIES, SCREENING, MARKETS, ROADMAP,
  ROADMAP_STATUSES, HUMAN_ONLY, overview };
