// ── INQUIRY TRIAGE: CLASSIFY, LABEL, AND DRAFT. NEVER SEND. ─────────────────
//
// Owner decision, 2026-11-09. Asked for an auto-responder on sales@abiozen.com, shown that
// inquiry-agent.js already does exactly that and has been stopped since 2026-11-03, the owner
// chose the narrower thing: every inbound message is classified, labelled and answered with a
// DRAFT sitting in its own thread. A human opens Gmail, reads it, edits it, and presses send.
//
// ── WHY NOT AUTO-SEND, IN ONE EXAMPLE ────────────────────────────────────────
//
// On the morning this was written a purchasing manager at a Chinese fine-chemicals manufacturer
// asked Abiozen to quote 1 kg of a chiral auxiliary, CIF Shanghai. An auto-responder would have
// answered it as an ordinary RFQ. The correct reply turned on knowing the compound is a catalogue
// item made cheaply in China, which made the inquiry most likely price benchmarking — and the
// right move was a qualifying question, not a quote. No classifier was going to see that, and the
// cost of getting it wrong is handing your pricing to a competitor.
//
// ── THIS MODULE CANNOT SEND EMAIL, AND THAT IS STRUCTURAL ───────────────────
//
// It does not import the mailer. It touches exactly three Gmail endpoints — labels, modify, and
// drafts — and never /messages/send or /drafts/*/send. inquiry-triage.test.js asserts that by
// reading this file's own source, so the guarantee survives somebody adding a convenience later.
//
// The holds stay up. capability:email.send and the two legacy workflow stops are untouched; this
// module does not check them because it never attempts the thing they stop.

'use strict';

const { getGoogleAccessToken, SCOPES } = require('../google-auth');
const { meteredCall } = require('../llm-spend');
const LEDGER = require('./triage-ledger');

// EVERY TRIAGE CALL IS METERED. This module called llm.callClaude directly, so its spend appeared
// nowhere in llm_spend_log — and on 4 Dec 2026 it was the one confirmed runaway on the PlaybookOS1
// key (see docs/AI_COST_AUDIT_2026-12-04.md). meteredCall returns callClaude's result untouched.
const callClaude = (spec) => meteredCall({ agent: 'inquiry-triage', ...spec });

// THE MAILBOX QUERY EXCLUDES WHAT TRIAGE ITSELF WRITES. Without -in:drafts, every run found the
// replies it drafted fifteen minutes earlier as the newest unlabelled messages, classified them and
// drafted replies to its own drafts: checked=25 labelled=24 drafted=24 on every run, 96 runs a day.
const DEFAULT_QUERY = 'newer_than:2d -in:chats -in:drafts -in:sent';

/** A message triage must never classify or answer: its own drafts and anything the mailbox sent. */
function isOwnMessage(full) {
  const ids = (full && full.labelIds) || [];
  return ids.includes('DRAFT') || ids.includes('SENT');
}

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users';
const MODEL = 'claude-haiku-4-5-20251001';

const SALES_MAILBOX = () => process.env.SALES_MAILBOX_EMAIL || 'sales@abiozen.com';

// The categories the owner asked for. `spam` is included because a triage that cannot say "this is
// junk" ends up drafting polite replies to junk, which is worse than doing nothing.
const CATEGORIES = Object.freeze(['inquiry', 'rfq', 'buyer', 'supplier', 'spam']);

// Gmail label names. Nested under one parent so they can be collapsed, coloured or filtered as a
// group, and so they never collide with a label somebody already made.
const LABEL_PREFIX = 'PlayNexa';
const labelFor = (category) => `${LABEL_PREFIX}/${category}`;

// What the drafts may and may not contain. These are the terms the owner has actually stated; a
// draft that invents a price or a lead time is worse than no draft, because it reads as checked.
const DRAFTING_RULES = `
You are drafting a reply for a human at Abiozen LLC to review, edit and send. You are NOT sending.

ABOUT ABIOZEN
- Pharmaceutical CRO and e-commerce marketplace. Procures, repackages, stores and distributes
  research chemicals and generic active pharmaceutical ingredients (APIs).
- Has NO certification that may be stated in an email. Do not mention ISO 9001 or ISO/IEC 27001:
  the certificates have not been verified (founder directive, 21 Dec 2026).
- Does NOT hold ISO/IEC 17025, GLP or GCP. Never say or imply that a partner, supplier or
  manufacturer holds GMP, a DMF, or any accreditation: that is the partner's, never Abiozen's, and
  is stated only by a person who has the document in hand.
- Does NOT hold FDA establishment registration, DEA registration, or a state wholesale drug
  distributor licence.

HARD RULES
- NEVER state a price, a discount, or a lead time. Abiozen sources to order and no price list
  exists. Ask what is needed to quote; do not quote.
- NEVER claim a certification, accreditation, licence, GMP status or DMF, for Abiozen or for anyone
  else. If a buyer asks, say the manufacturer's documents will be confirmed with the quotation.
- NEVER ask the sender to confirm something "with the customer" unless the email shows that the
  sender has a customer of their own. If the sender is quoting TO Abiozen, thank them and ask only
  for what is missing from their quotation.
- NEVER promise a delivery date, a batch, or stock on hand.
- Batch-specific COA and SDS are issued on lot allocation against a confirmed order; say that
  rather than attaching or promising documents.
- First orders from new overseas counterparties are 100% advance payment by T/T.
- Do not invent a signatory. End with "Naren B / Abiozen LLC" and nothing else.
- If the message is spam, a marketing blast, or an attempt to sell TO Abiozen, draft nothing of
  substance: return a one-line note saying no reply is needed.

WHAT A GOOD DRAFT DOES
- Answers what was actually asked.
- Asks the specific questions needed before a quotation is possible: exact specification and
  purity, quantity and whether it recurs, destination and incoterms, required documentation.
- Is short. Six sentences is usually enough.
`.trim();

// ── Gmail helpers, deliberately small ───────────────────────────────────────

async function token() {
  // gmailModify covers reading, applying labels and creating drafts. gmailSend is NOT requested:
  // a token that cannot send is a stronger guarantee than code that chooses not to.
  return getGoogleAccessToken({
    subject: SALES_MAILBOX(),
    scopes: [SCOPES.gmailReadonly, SCOPES.gmailModify],
  });
}

async function gapi(path, { accessToken, method = 'GET', body, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${GMAIL}/${encodeURIComponent(SALES_MAILBOX())}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    throw new Error(`Gmail ${method} ${path} → ${res.status}: ${text}`);
  }
  return res.json();
}

/** RFC 2047 encoding: a raw non-ASCII Subject arrives garbled ("—" as "â€”", 19 and 21 Dec 2026). */
function encodeHeader(value) {
  const v = String(value || '').replace(/[\r\n]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  // 75-character limit per encoded word (RFC 2047 §2); split on code points, never inside one.
  const words = [];
  let chunk = '';
  for (const ch of v) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 42) { words.push(chunk); chunk = ''; }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

function header(payload, name) {
  const h = ((payload || {}).headers || []).find(
    (x) => String(x.name).toLowerCase() === name.toLowerCase());
  return h ? h.value : '';
}

/** Depth-first for the first text/plain part; falls back to text/html stripped. */
function bodyText(payload) {
  const decode = (d) => Buffer.from(String(d).replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    .toString('utf8');
  const walk = (p, mime) => {
    if (!p) return '';
    if (p.mimeType === mime && p.body && p.body.data) return decode(p.body.data);
    for (const part of p.parts || []) {
      const got = walk(part, mime);
      if (got) return got;
    }
    return '';
  };
  const plain = walk(payload, 'text/plain');
  if (plain) return plain;
  const html = walk(payload, 'text/html');
  return html ? html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : '';
}

/** Ensure every category label exists; returns name → labelId. */
async function ensureLabels(accessToken, { fetchImpl = fetch } = {}) {
  const existing = await gapi('/labels', { accessToken, fetchImpl });
  const byName = new Map((existing.labels || []).map((l) => [l.name, l.id]));
  const ids = {};
  for (const c of CATEGORIES) {
    const name = labelFor(c);
    if (byName.has(name)) { ids[c] = byName.get(name); continue; }
    const made = await gapi('/labels', {
      accessToken, method: 'POST', fetchImpl,
      body: { name, labelListVisibility: 'labelShow', messageListVisibility: 'show' },
    });
    ids[c] = made.id;
  }
  return ids;
}

// ── Classification ──────────────────────────────────────────────────────────

/**
 * A cheap, deterministic first pass. It exists so the obvious cases never cost an LLM call and
 * never depend on one being available — and so a classifier outage degrades to "unlabelled",
 * not to "everything is an inquiry".
 *
 * Returns a category or null when it is genuinely unsure, which is most of the time.
 */
function heuristicCategory({ from = '', subject = '', body = '' }) {
  const text = `${subject}\n${body}`.toLowerCase();
  const sender = String(from).toLowerCase();

  if (/\b(unsubscribe|viagra|crypto|seo services|guest post|backlink|loan offer)\b/.test(text)) {
    return 'spam';
  }
  // Someone selling TO Abiozen. "We are a manufacturer of…" is the giveaway, and it is the
  // category most often mislabelled as a buyer inquiry because it is full of product nouns.
  if (/\b(we are a (leading )?(manufacturer|supplier|factory|exporter)|our company (produces|manufactures)|we can supply you|offer you our products)\b/.test(text)) {
    return 'supplier';
  }
  if (/\b(rfq|request for quotation|quotation request|please quote|kindly quote|pricelist|price list)\b/.test(text)) {
    return 'rfq';
  }
  if (/\b(purchase order|p\.?o\.? number|proforma|pro forma invoice|payment (made|sent)|order confirmation)\b/.test(text)) {
    return 'buyer';
  }
  if (/@(abiozen|adificetechnologies)\.com$/.test(sender)) return null; // internal, leave alone
  return null;
}

/**
 * Classify with Claude when the heuristics abstain. Returns { category, confidence, why }.
 * A failed or unparseable call returns category null — unlabelled and undrafted, never guessed.
 */
async function classify(msg, { model = MODEL, claude = callClaude } = {}) {
  const quick = heuristicCategory(msg);
  if (quick) return { category: quick, confidence: 'heuristic', why: 'matched a deterministic rule' };

  const r = await claude({
    workflow: 'classify',
    model,
    system: 'You classify inbound business email for a pharmaceutical CRO and chemical '
      + 'distributor. Answer with JSON only.',
    prompt: `Classify this email into exactly one category: ${CATEGORIES.join(', ')}.

- inquiry  : a general question about products, services or capabilities
- rfq      : a specific request to quote a named product or service
- buyer    : an existing or committed customer — orders, POs, payments, shipping
- supplier : someone selling TO Abiozen
- spam     : bulk marketing, irrelevant, or fraudulent

From: ${msg.from}
Subject: ${msg.subject}

${String(msg.body || '').slice(0, 4000)}

Reply with JSON: {"category":"...","why":"one short sentence"}`,
    maxTokens: 200,
    expectJson: true,
  });

  if (!r || r.error) return { category: null, confidence: 'failed', why: (r && r.error) || 'no response' };
  const parsed = r.json || (() => { try { return JSON.parse(r.text); } catch { return null; } })();
  const category = parsed && CATEGORIES.includes(parsed.category) ? parsed.category : null;
  return { category, confidence: category ? 'model' : 'unparsed', why: (parsed && parsed.why) || '' };
}

// ── Drafting ────────────────────────────────────────────────────────────────

// ── WHAT A DRAFT MAY NEVER CONTAIN, CHECKED IN CODE ─────────────────────────
//
// 19 Dec 2026: a draft told a buyer that Abiozen holds ISO 9001 and ISO 27001 and that "our partner
// manufacturer holds GMP and DMF". None of it was verified, and it was sent unedited. A prompt rule
// is a request; this is the check. A draft that ASSERTS a status is discarded. Asking a buyer which
// documents they need is allowed, so the patterns match claims, not the bare words.
const HOLDER = '(?:we|abiozen(?: llc)?|our (?:company|partners?|suppliers?|manufacturers?|facility|facilities|partner manufacturers?)|(?:the|a|their) (?:partner )?(?:manufacturer|supplier))';
const STATUS = '(?:iso(?:\\/iec)?\\s*\\d{4,5}|c?gmp|glp|gcp|dmf|cep|fda|dea|ich|who[- ]gmp|written confirmation)';
const CLAIM_PATTERNS = Object.freeze([
  new RegExp(`\\b${HOLDER}\\b[^.?\\n]{0,60}\\b(?:holds?|have|has|maintains?|(?:is|are)\\s+(?:\\w+[- ])?(?:certified|accredited|registered|approved|compliant|inspected))\\b[^.?]{0,80}\\b${STATUS}`, 'i'),
  new RegExp(`\\b${HOLDER}\\b[^.?\\n]{0,30}\\b(?:is|are)\\b[^.?\\n]{0,30}\\b${STATUS}[^.?\\n]{0,20}\\b(?:certified|accredited|registered|approved|compliant|inspected)`, 'i'),
  new RegExp(`\\b${STATUS}[- ](?:certified|accredited|registered|approved|compliant|inspected)\\b`, 'i'),
  new RegExp(`\\b(?:our|abiozen's)\\s+${STATUS}`, 'i'),
]);

/** The matched claim, or null. Whitespace is normalised so a wrapped line cannot hide one. */
function unverifiedClaim(text) {
  const t = String(text || '').replace(/\s+/g, ' ');
  for (const re of CLAIM_PATTERNS) { const m = t.match(re); if (m) return m[0].slice(0, 160); }
  return null;
}

/** Mail nobody should answer by reply: our own staff and domains, and no-reply senders. */
function noDraftSender(from) {
  const m = String(from || '').toLowerCase().match(/([a-z0-9._%+-]+)@([a-z0-9.-]+)/);
  if (!m) return null;
  if (/^(abiozen|adificetechnologies)\.com$/.test(m[2])) return 'internal sender';
  if (/^(no-?reply|do-?not-?reply|mailer-daemon|postmaster)$/.test(m[1])) return 'no-reply sender';
  return null;
}

/** RFC 2822 for a reply, base64url for the Gmail drafts endpoint. `to` is optional: see run(). */
function buildRawReply({ to, subject, inReplyTo, references, bodyTextOut }) {
  const subj = /^re:/i.test(subject || '') ? subject : `Re: ${subject || '(no subject)'}`;
  const lines = [
    ...(to ? [`To: ${to}`] : []),
    `Subject: ${encodeHeader(subj)}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${references || inReplyTo}`] : []),
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    bodyTextOut,
  ];
  return Buffer.from(lines.join('\r\n'), 'utf8')
    .toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function draftReply(msg, category, { model = MODEL, claude = callClaude } = {}) {
  if (category === 'spam') return { skip: true, reason: 'spam — no reply drafted' };
  const barred = noDraftSender(msg.from);
  if (barred) return { skip: true, reason: `${barred} — no reply drafted` };
  const r = await claude({
    workflow: 'draft',
    model,
    system: DRAFTING_RULES,
    prompt: `Draft a reply to this ${category} email. Plain text only, no subject line, no
markdown. End with "Best regards,\n\nNaren B\nAbiozen LLC".

From: ${msg.from}
Subject: ${msg.subject}

${String(msg.body || '').slice(0, 6000)}`,
    maxTokens: 900,
  });
  if (!r || r.error) return { skip: true, reason: `draft failed: ${(r && r.error) || 'no response'}` };
  const text = (r.text || '').trim();
  if (!text) return { skip: true, reason: 'model returned nothing' };
  // The prompt asks for a one-line "no reply is needed" note; that note is not a draft. One was sent
  // on 21 Dec 2026.
  if (/\bno (?:reply|response) (?:is |was )?(?:needed|required|necessary)\b/i.test(text)) {
    return { skip: true, reason: 'model judged that no reply is needed' };
  }
  const claim = unverifiedClaim(text);
  if (claim) return { skip: true, reason: `unverified claim in draft, discarded: "${claim}"` };
  return { text };
}

// ── The run ─────────────────────────────────────────────────────────────────

/**
 * Poll, classify, label and draft.
 *
 * @returns {{ok, checked, labelled, drafted, skipped, errors, samples}}
 */
async function run({
  maxMessages = 25, query: q = DEFAULT_QUERY, dryRun = false,
  // HARD PER-RUN DRAFT LIMIT (engineering requirements §1). A human-paced inbox never needs more;
  // on 4 Dec the loop produced 24 per run. Messages past the limit stay unclaimed for the next run.
  maxDrafts = require('./triage-anomaly').limits().perRun,
  fetchImpl = fetch, claude = callClaude, log = () => {},
  ledger = LEDGER, tokenFn = token, holder = `triage-${process.pid}-${Date.now()}`,
} = {}) {
  const out = {
    ok: true, checked: 0, labelled: 0, drafted: 0, skipped: 0, already: 0, own: 0, errors: [], samples: [],
    mailbox: SALES_MAILBOX(), dry_run: dryRun,
  };

  // ONE RUN AT A TIME. A slow run (Gmail or model latency) must not overlap the next cron tick and
  // triage the same messages twice. If the ledger is unreachable the run does nothing: see
  // triage-ledger.js, FAIL CLOSED.
  let release = null;
  if (!dryRun) {
    try {
      await ledger.ensureSchema();
      release = await ledger.acquireLease(holder);
    } catch (e) {
      out.ok = false;
      out.errors.push(`triage ledger unavailable — nothing triaged: ${e.message}`);
      return out;
    }
    if (!release) { out.skipped_run = 'another triage run holds the lease'; return out; }
  }
  try {
    return await runLocked({ maxMessages, maxDrafts, q, dryRun, fetchImpl, claude, log, ledger, tokenFn, out, fence: release && release.token });
  } finally {
    if (release) await release();
  }
}

async function runLocked({ maxMessages, maxDrafts = Infinity, q, dryRun, fetchImpl, claude, log, ledger, tokenFn, out, fence = null }) {
  const tok = await tokenFn();
  if (!tok || tok.error || !tok.access_token) {
    out.ok = false;
    out.errors.push(`google auth: ${(tok && tok.error) || 'no token'} — the service account must be `
      + `able to impersonate ${SALES_MAILBOX()} with gmail.modify`);
    return out;
  }
  const accessToken = tok.access_token;

  const labelIds = dryRun ? {} : await ensureLabels(accessToken, { fetchImpl });

  // C9: settle what earlier crashed runs left ambiguous BEFORE taking new work (triage-ledger.js).
  if (!dryRun && ledger.reconcileAmbiguous) {
    const findDraftInThread = async (threadId, sinceMs) => {
      if (!threadId) return null;
      const t = await gapi(`/threads/${encodeURIComponent(threadId)}?format=minimal`, { accessToken, fetchImpl });
      const d = (t.messages || []).find((m) => (m.labelIds || []).includes('DRAFT') && Number(m.internalDate) >= sinceMs - 60_000);
      return d ? d.id : null;
    };
    out.reconciled = await ledger.reconcileAmbiguous({ findDraftInThread, token: fence });
  }

  const list = await gapi(
    `/messages?q=${encodeURIComponent(q)}&maxResults=${maxMessages}`, { accessToken, fetchImpl });
  const refs = list.messages || [];
  log(`  ${refs.length} message(s) in scope`);

  for (const ref of refs) {
    if (out.drafted >= maxDrafts) {
      // Checked BEFORE claiming, so the untouched messages are picked up by the next run.
      out.draft_limit_reached = true;
      log(`  draft limit ${maxDrafts} reached — remaining messages left for the next run`);
      break;
    }
    try {
      const full = await gapi(`/messages/${ref.id}?format=full`, { accessToken, fetchImpl });
      const msg = {
        id: ref.id,
        threadId: full.threadId,
        from: header(full.payload, 'From'),
        subject: header(full.payload, 'Subject'),
        messageId: header(full.payload, 'Message-ID'),
        references: header(full.payload, 'References'),
        body: bodyText(full.payload) || full.snippet || '',
      };
      out.checked += 1;
      if (isOwnMessage(full)) { out.skipped += 1; out.own += 1; continue; }

      // A message this run already has our label on has been triaged before. Re-drafting it would
      // pile duplicate drafts into the thread every fifteen minutes.
      const already = (full.labelIds || []).some((id) => Object.values(labelIds).includes(id));
      // A labelled message is finished UNLESS the ledger holds it as 'retry' (a reconciled crash
      // before its draft existed); only then is it taken again, so a real inquiry is not lost.
      const retrying = already && !dryRun && ledger.reclaimRetry && await ledger.reclaimRetry(msg.id, {}, fence);
      if (already && !retrying) { out.skipped += 1; continue; }

      // DURABLE IDEMPOTENCY: only the run that claims this Gmail message id may classify and draft
      // it. Labels can be removed or fail to apply; this row cannot be skipped by either.
      if (!retrying && !dryRun && !(await ledger.claim(msg.id, msg.threadId, {}, fence))) { out.skipped += 1; out.already += 1; continue; }

      const { category, confidence, why } = await classify(msg, { claude });
      if (!category) {
        // No draft exists, so a bounded retry is safe and keeps a real inquiry from being lost to
        // one transient classifier failure.
        if (!dryRun) await ledger.mark(msg.id, 'retry', { reason: String(why || 'unclassified').slice(0, 200) }, {}, fence);
        out.skipped += 1;
        out.samples.push({ subject: msg.subject.slice(0, 60), category: null, note: why });
        continue;
      }

      if (!dryRun) {
        await gapi(`/messages/${msg.id}/modify`, {
          accessToken, method: 'POST', fetchImpl, body: { addLabelIds: [labelIds[category]] },
        });
      }
      out.labelled += 1;
      if (!dryRun) await ledger.mark(msg.id, 'labelled', { category }, {}, fence);

      const draft = await draftReply(msg, category, { claude });
      if (draft.skip) {
        if (!dryRun) await ledger.mark(msg.id, 'no_draft', { category, reason: String(draft.reason).slice(0, 200) }, {}, fence);
        out.samples.push({ subject: msg.subject.slice(0, 60), category, note: draft.reason });
        continue;
      }

      let draftId = null;
      if (!dryRun) {
        const created = await gapi('/drafts', {
          accessToken, method: 'POST', fetchImpl,
          body: {
            message: {
              threadId: msg.threadId,
              // NO RECIPIENT, DELIBERATELY. Gmail refuses to send a message with an empty To, so a
              // draft cannot leave on one click: a person must open it, read it and address it.
              // On 19 and 21 Dec 2026 drafts from this job were sent exactly as written.
              raw: buildRawReply({
                subject: msg.subject,
                inReplyTo: msg.messageId,
                references: msg.references,
                bodyTextOut: draft.text,
              }),
            },
          },
        });
        draftId = (created && created.id) || null;
      }
      out.drafted += 1;
      if (!dryRun) await ledger.mark(msg.id, 'drafted', { category, draftId }, {}, fence);
      out.samples.push({
        subject: msg.subject.slice(0, 60), category, confidence, note: 'draft created',
      });
    } catch (e) {
      out.errors.push(`${ref.id}: ${e.message}`);
      if (e && e.code === 'FENCED_OUT') {
        // Another runner holds the lease now: stop at once, take no further action.
        out.ok = false;
        out.fenced_out = true;
        break;
      }
    }
  }
  return out;
}

module.exports = {
  DEFAULT_QUERY, isOwnMessage,
  run, classify, heuristicCategory, draftReply, ensureLabels, buildRawReply,
  bodyText, header, encodeHeader, unverifiedClaim, noDraftSender, CATEGORIES, labelFor, SALES_MAILBOX, DRAFTING_RULES,
};
