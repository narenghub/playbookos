// ── RETRIEVE AND READ A SOLICITATION'S ATTACHMENTS ──────────────────────────
//
// The impure half of solicitation-documents.js: network, text extraction, and the database. One
// implementation, used by both the cron and scripts/fetch-solicitation-documents.js, for the same
// reason the SAM harvest has one — a scheduled job that drifts from the command an operator runs
// by hand is a job nobody can reproduce when it misbehaves.
//
// Returns a result object. It does not print, exit, or decide what a failure means.
//
// ── NOTHING HERE IS REIMPLEMENTED ───────────────────────────────────────────
//
// `pdfToText` comes from src/lib/catalogue/pdf-text.js and `readZipMember`/`readXlsx` from
// src/lib/dmf/fda-file.js. Both carry lessons that cost real debugging: pdf-text records a
// three-page supplier list that reported ZERO products because inserted spaces broke
// "205393 - 21 - 1" into a non-CAS, and that same spacing behaviour is exactly what a solicitation
// PDF does to a CAS number in a line item. Writing a second extractor here would reacquire that
// bug at the moment it matters most.

'use strict';

const crypto = require('node:crypto');

const S = require('./solicitation-documents');

// ── ONE ATTACHMENT AT A TIME, AND NEVER A STAMPEDE ──────────────────────────
//
// Measured: ten attachments on one notice, 1.9 MB in total. A board of 199 notices is therefore
// potentially ~2,000 requests against an undocumented route. These ceilings exist so a backlog
// cannot become a stampede, and so that the first run of a newly-corrected harvest does not look
// like an attack.
const DEFAULT_MAX_NOTICES = 25;
const DEFAULT_MAX_ATTACHMENTS_PER_NOTICE = 20;
const DEFAULT_PAUSE_MS = 400;
const FETCH_TIMEOUT_MS = 45_000;

class DocumentFetchError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'DocumentFetchError';
    this.detail = detail || null;
  }
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** Fetch with a timeout, because a hung request on an undocumented route stalls the whole run. */
async function getBuffer(url, { fetchImpl = fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { headers: S.HEADERS, signal: ac.signal, redirect: 'follow' });
    const buf = Buffer.from(await res.arrayBuffer());
    if (!res.ok) {
      throw new DocumentFetchError(`HTTP ${res.status} for ${url}`,
        { status: res.status, bytes: buf.length });
    }
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url, opts = {}) {
  const buf = await getBuffer(url, opts);
  const text = buf.toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new DocumentFetchError(`${url} did not return JSON`, { head: text.slice(0, 200) });
  }
}

// ── TEXT EXTRACTION, PER FORMAT ─────────────────────────────────────────────

const XML_ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" };
const unescapeXml = (s) => String(s).replace(/&(amp|lt|gt|quot|apos|#39);/g, (_, e) => XML_ENT[e]);

/**
 * A .docx is a zip holding word/document.xml.
 *
 * Paragraph and table-cell boundaries are turned into whitespace BEFORE the tags are stripped.
 * Stripping first concatenates every cell of a table into one token, and the NIEHS technical
 * evaluation criteria — the document that decides that bid — is almost entirely a list of
 * paragraphs. Read without boundaries it becomes a single unreadable run, and the extractor would
 * report plenty of text while having destroyed its structure.
 */
function docxToText(buf, { readZipMember }) {
  const xml = readZipMember(buf, 'word/document.xml').toString('utf8');
  const spaced = xml
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tc>/g, '\t')
    .replace(/<w:br\b[^>]*\/?>/g, '\n');
  return unescapeXml(spaced.replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * An .xlsx becomes tab-separated rows.
 *
 * The pricing schedule is the reason. USGS Attachment B carries the year-one quantities — 1,150
 * library preps, 6 AVITI medium flow cells — and those numbers are the bid. Flattened without row
 * boundaries, a quantity detaches from its line item and attaches to the next one, which is the
 * same class of defect pdf-text.js exists to record.
 */
function xlsxToText(buf, { readXlsx }) {
  const rows = readXlsx(buf);
  return rows
    .map((r) => (Array.isArray(r) ? r : Object.values(r || {})).join('\t'))
    .filter((line) => line.replace(/[\t\s]/g, '').length > 0)
    .join('\n')
    .trim();
}

/**
 * Extract text, or say why not.
 *
 * NEVER THROWS past the caller's loop. A scanned PDF with no text layer is an ordinary outcome and
 * must not end a run over the other nine attachments — but it is recorded as an error rather than
 * as empty text, because `extracted_text IS NULL AND extraction_error IS NULL` is a silent gap and
 * a silent gap in coverage is what makes a thin board look complete.
 */
async function extractText(buf, attachment, deps = {}) {
  const ext = attachment.extension;
  try {
    if (ext === '.pdf') {
      const { pdfToText } = deps.pdf || require('../catalogue/pdf-text');
      // Returns {text, pages, chars, empty} — NOT a string. The first version of this treated it
      // as one and every PDF failed with "text.trim is not a function", which is the whole reason
      // to run an extractor against the real documents before trusting it.
      //
      // `empty` is the library's own scanned-document heuristic — a handful of characters across
      // forty pages is a page-number layer, not a document — and it is better than a trim check,
      // which a scanned PDF carrying one header passes.
      const out = await pdfToText(buf);
      if (!out || out.empty || !out.text || !out.text.trim()) {
        return {
          text: null,
          method: 'pdfjs',
          error: `the PDF carries no usable text layer (${(out && out.chars) || 0} characters `
            + `across ${(out && out.pages) || 0} pages) — almost certainly a scanned image. OCR `
            + 'would be needed and is not available here; the document must be read by a person.',
        };
      }
      return { text: out.text, method: `pdfjs (${out.pages} pages)`, error: null };
    }
    if (ext === '.docx') {
      const fda = deps.fda || require('../dmf/fda-file');
      return { text: docxToText(buf, fda), method: 'docx-xml', error: null };
    }
    if (ext === '.xlsx') {
      const fda = deps.fda || require('../dmf/fda-file');
      return { text: xlsxToText(buf, fda), method: 'xlsx-sheet1', error: null };
    }
    if (ext === '.txt' || ext === '.rtf') {
      return { text: buf.toString('utf8'), method: 'utf8', error: null };
    }
    // .doc and .xls are the legacy binary formats. Named explicitly rather than attempted, so the
    // reason is a format gap and not a parse failure somebody has to diagnose.
    return {
      text: null,
      method: null,
      error: `no extractor for ${ext || 'a file with no extension'} — the legacy binary Office `
        + 'formats are not readable here; the document must be read by a person',
    };
  } catch (e) {
    return { text: null, method: null, error: `extraction failed: ${e.message}` };
  }
}

/**
 * Retrieve, read and persist every attachment on one notice.
 *
 * @returns {{notice_id, attachments, documents, coverage, deadline_sources, errors}}
 */
async function fetchNoticeDocuments(noticeId, {
  fetchImpl = fetch,
  maxAttachments = DEFAULT_MAX_ATTACHMENTS_PER_NOTICE,
  pauseMs = DEFAULT_PAUSE_MS,
  log = () => {},
  deps = {},
} = {}) {
  const payload = await getJson(S.resourceListUrl(noticeId), { fetchImpl });
  const { attachments, empty_is_genuine: genuinelyEmpty } =
    S.parseAttachmentList(payload, noticeId);

  const ordered = S.readingOrder(attachments);
  const documents = [];
  const errors = [];
  let fetched = 0;

  for (const att of ordered) {
    if (fetched >= maxAttachments) {
      errors.push({ name: att.name, reason: `per-notice ceiling of ${maxAttachments} reached` });
      continue;
    }
    if (!S.isReadable(att)) {
      // Recorded, not skipped. An unreadable attachment is part of coverage.
      documents.push({
        ...att,
        text: null,
        extraction_method: null,
        error: att.bytes !== null && att.bytes > S.MAX_BYTES
          ? `${att.bytes} bytes exceeds the ${S.MAX_BYTES}-byte ceiling`
          : `${att.extension || 'no extension'} is not a text-extractable format`,
        sha256: null,
      });
      continue;
    }

    try {
      const buf = await getBuffer(S.resourceFileUrl(att.resource_id), { fetchImpl });
      fetched += 1;
      const { text, method, error } = await extractText(buf, att, deps);
      documents.push({
        ...att,
        bytes: buf.length,
        sha256: sha256(buf),
        text,
        extraction_method: method,
        error,
      });
      log(`    ${att.name}: ${buf.length} bytes, ${text ? `${text.length} chars` : error}`);
    } catch (e) {
      // ONE ATTACHMENT, NOT THE RUN. Nine documents that read are worth more than a clean failure.
      errors.push({ name: att.name, reason: e.message });
      documents.push({
        ...att, text: null, extraction_method: null, sha256: null, error: e.message,
      });
      log(`    ${att.name}: FAILED ${e.message}`);
    }
    if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
  }

  const coverage = S.documentCoverage(attachments, documents.map((d) => ({
    resource_id: d.resource_id, text: d.text, error: d.error,
  })));

  return {
    notice_id: noticeId,
    genuinely_empty: genuinelyEmpty,
    attachments,
    documents,
    coverage,
    // Ready for deadline-evidence.assembleDeadlineEvidence(). The amendment sequence comes from
    // the filename and the date from the text; neither alone can tell a superseded date from a
    // current one.
    deadline_sources: S.deadlineSources(documents.filter((d) => d.text)),
    errors,
  };
}

/**
 * Persist one notice's documents.
 *
 * A re-fetch whose digest differs SUPERSEDES rather than overwrites. Agencies replace attachments
 * in place without issuing an amendment, and the version a bid decision was taken against has to
 * survive that — an audit of the decision needs the document as it was, not as it is now.
 */
async function persistDocuments(q, {
  companyId, opportunityId, noticeId, documents = [], now = new Date(),
}) {
  if (!companyId) throw new Error('persistDocuments requires a companyId: every kernel table is company-welded');
  if (!opportunityId) throw new Error('persistDocuments requires an opportunityId');

  let inserted = 0;
  let unchanged = 0;
  let superseded = 0;

  for (const d of documents) {
    if (!d.sha256) continue;      // never retrieved; there is nothing to record a digest for

    const existing = await q(
      `SELECT id, sha256 FROM opportunity_documents
        WHERE company_id = $1 AND resource_id = $2 AND superseded_at IS NULL`,
      [companyId, d.resource_id]);

    if (existing.rows.some((r) => r.sha256 === d.sha256)) { unchanged += 1; continue; }

    if (existing.rows.length) {
      await q(
        `UPDATE opportunity_documents SET superseded_at = $3
          WHERE company_id = $1 AND resource_id = $2 AND superseded_at IS NULL`,
        [companyId, d.resource_id, now]);
      superseded += existing.rows.length;
    }

    await q(
      `INSERT INTO opportunity_documents
         (id, company_id, opportunity_id, notice_id, resource_id, filename, document_kind,
          amendment_sequence, mime_type, byte_size, sha256, extracted_text, extraction_method,
          extraction_error, retrieved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       ON CONFLICT (company_id, resource_id, sha256) DO NOTHING`,
      [
        `doc-${d.sha256.slice(0, 24)}`,
        companyId, opportunityId, noticeId, d.resource_id, d.name, d.kind,
        // The schema refuses a sequence on anything but an amendment — the '_0001'
        // revision-suffix misread — so this is sent as NULL for every other kind rather than
        // trusting the classifier twice.
        d.kind === 'amendment' && Number.isFinite(d.sequence) ? d.sequence : null,
        d.mime_type, d.bytes, d.sha256, d.text,
        d.extraction_method,
        // The CHECK requires one of text or error. A document that extracted cleanly has no
        // error, so an empty-but-present text still needs a reason recorded.
        d.text ? null : (d.error || 'extraction produced no text and gave no reason'),
        now,
      ]);
    inserted += 1;
  }

  return { inserted, unchanged, superseded };
}

module.exports = {
  DEFAULT_MAX_NOTICES, DEFAULT_MAX_ATTACHMENTS_PER_NOTICE, DEFAULT_PAUSE_MS, FETCH_TIMEOUT_MS,
  DocumentFetchError,
  getBuffer, getJson, extractText, docxToText, xlsxToText,
  fetchNoticeDocuments, persistDocuments,
};
