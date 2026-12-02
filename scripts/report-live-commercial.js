#!/usr/bin/env node
/*
 * report-live-commercial.js — the actionable commercial board, read LIVE from SAM.gov.
 *
 *   node scripts/report-live-commercial.js
 *   node scripts/report-live-commercial.js --pages 3 --descriptions 40
 *
 * READ ONLY, and DATABASE-FREE. It touches no table, writes nothing, and needs no credential.
 *
 * ── WHY A SECOND REPORT, WHEN report-business-scope.js ALREADY EXISTS ───────
 *
 * That one reads the stored board, which is the right thing when you want to know what the
 * system believes. This one answers a different question: what can actually be bid on TODAY.
 *
 * Three reasons the stored board cannot answer it:
 *
 *  1. STORED TEXT IS THIN. Most stored descriptions are a title and little else, so the scope
 *     classifier finds no category and the record reads as out of scope. The advisory it raises
 *     says "fetch the notice" — so this fetches the notice, for the relevant ones only, and
 *     classifies against the real text.
 *
 *  2. A DEADLINE IS A MOMENT, NOT A DAY. The board stores a date. SAM carries
 *     responseDateActual with an offset — and on 2026-12-02 the Propylene Glycol notice, the
 *     highest-scoring commercial record we had, closed at 06:00 Central. By the time anyone read
 *     a report saying "closes 2026-12-02" it had been shut for seven hours. A date told the
 *     reader it was open. The timestamp was the fact.
 *
 *  3. SOME NOTICES CANNOT BE BID AT ALL, AND SAY SO IN THEIR OWN TITLE. A Notice of Intent to
 *     award sole-source is an announcement, not a competition. Counting one as an opportunity is
 *     the same error as counting a research grant as a sale.
 *
 * Exit status: 0 when a report was produced, 1 when SAM could not be read. A zero exit says the
 * report ran — never that anything is worth bidding.
 */
'use strict';

const SGS = require('../src/lib/connectors/sam-sgs');
const { assessRelevance } = require('../src/lib/office/opportunity-relevance');
const { classifyScope } = require('../src/lib/office/business-scope');

const argv = process.argv.slice(2);
const argOf = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const PAGES = Number(argOf('--pages', 3));
const MAX_DESC = Number(argOf('--descriptions', 40));

const log = (s) => process.stdout.write(`${s}\n`);
const bar = (c = '─') => c.repeat(94);

// A notice that announces an award rather than inviting one. Matched on the title because that is
// where contracting officers put it, and treated as a hard exclusion: it is not a near-miss
// opportunity, it is not an opportunity.
const NOT_A_COMPETITION = [
  [/\bnotice of intent\b/i, 'a Notice of Intent announces an intended award; it is not a competition'],
  [/^\s*NOI\b/i, 'NOI — a Notice of Intent, not a competition'],
  [/\bsole[- ]source\b/i, 'sole source — the award is already directed at a named vendor'],
  [/\bintent to (?:sole[- ]?source|award)\b/i, 'an announced intent to award'],
  [/\bsources sought\b/i, 'Sources Sought is market research, not a solicitation'],
  [/\brequest for information\b|\bRFI\b/, 'an RFI gathers information; no award follows it'],
  [/\baward notice\b|\bjustification and approval\b|\bJ&A\b/i, 'an award or justification notice'],
];

function notACompetition(title) {
  for (const [re, why] of NOT_A_COMPETITION) if (re.test(title || '')) return why;
  return null;
}

// The deadline as a MOMENT. Returns {iso, closed, hoursLeft} — never a bare day.
function deadlineState(raw, now = new Date()) {
  if (!raw) return { iso: null, closed: null, hoursLeft: null, note: 'no deadline published' };
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return { iso: String(raw), closed: null, hoursLeft: null, note: 'unparseable deadline' };
  const hours = (d.getTime() - now.getTime()) / 3_600_000;
  return {
    iso: d.toISOString(),
    closed: hours <= 0,
    hoursLeft: hours,
    note: hours <= 0
      ? `CLOSED ${Math.abs(hours) < 48 ? `${Math.abs(hours).toFixed(1)}h ago` : `${(Math.abs(hours) / 24).toFixed(0)} days ago`}`
      : (hours < 72 ? `closes in ${hours.toFixed(1)}h` : `closes in ${(hours / 24).toFixed(0)} days`),
  };
}

// An attachment set that is only links into an authenticated portal means the requirement is not
// readable from an authorized source. That is a human task, not a retrieval failure — and the
// repository already has a name for it: access_mode = manual_assisted.
const PORTAL_HOSTS = [
  [/piee\.eb\.mil/i, 'PIEE — the DoD Procurement Integrated Enterprise Environment'],
  [/fedconnect\.net/i, 'FedConnect'],
  [/ebuy\.gsa\.gov/i, 'GSA eBuy'],
  [/sbcx\.hhs\.gov|sbcx/i, 'HHS SBCX'],
];

async function attachmentPosture(noticeId, fetchImpl) {
  try {
    const r = await fetchImpl(
      `https://sam.gov/api/prod/opps/v3/opportunities/${noticeId}/resources`,
      { headers: { Accept: 'application/hal+json' } });
    if (!r.ok) return { documents: null, note: `attachment list unavailable (HTTP ${r.status})` };
    const body = await r.json();
    const groups = (body._embedded && body._embedded.opportunityAttachmentList) || [];
    const all = groups.flatMap((g) => g.attachments || []);
    const files = all.filter((a) => a.type !== 'link');
    const links = all.filter((a) => a.type === 'link');
    const portals = new Set();
    for (const l of links) {
      for (const [re, name] of PORTAL_HOSTS) if (re.test(l.uri || '')) portals.add(name);
    }
    return {
      documents: files.length,
      links: links.length,
      portals: [...portals],
      note: files.length
        ? `${files.length} document(s) attached`
        : (portals.size
          ? `NO documents on SAM — the requirement is behind ${[...portals].join(', ')}`
          : 'no documents attached'),
    };
  } catch (e) {
    return { documents: null, note: `attachment list could not be read: ${e.message}` };
  }
}

async function main() {
  const now = new Date();
  log(`\n${bar()}`);
  log('LIVE COMMERCIAL BOARD — read from SAM.gov, nothing stored');
  log(`as of ${now.toISOString()}`);
  log(bar());

  const res = await SGS.harvest({ maxPagesPerNaics: PAGES, log: () => {} });
  const rows = res.rows || res;
  log(`  harvested      : ${rows.length} open biddable notices`);

  const scored = rows.map((o) => ({
    o,
    a: assessRelevance({
      title: o.Title, description: o.Description, psc_code: o.ClassificationCode,
      naics_code: o.NaicsCode, agency: o['Department/Ind.Agency'],
    }),
  }));
  const relevant = scored.filter((s) => s.a.verdict === 'RELEVANT');
  log(`  relevant       : ${relevant.length}`);

  // The notice fetch, for the relevant ones only. This is the step the stored board's advisory
  // asks for, and the reason this report can classify what that one cannot.
  const target = relevant.slice(0, MAX_DESC).map((s) => s.o);
  const dstats = await SGS.fetchDescriptions(target, { max: MAX_DESC, log: () => {} });
  log(`  descriptions   : ${dstats.fetched} fetched, ${dstats.empty} empty, ${dstats.failed} failed`);

  const judged = [];
  for (const s of relevant) {
    const excluded = notACompetition(s.o.Title);
    const scope = classifyScope({
      title: s.o.Title, text: s.o.Description, psc: s.o.ClassificationCode,
      naics: s.o.NaicsCode,
    });
    const dl = deadlineState(s.o.ResponseDeadLine, now);
    judged.push({ ...s, scope, dl, excluded });
  }

  const open = judged.filter((j) => !j.dl.closed && !j.excluded);
  const commercial = open.filter((j) => j.scope.genuine_commercial);
  const needNotice = open.filter((j) => !j.scope.genuine_commercial && j.scope.needs_notice);
  const closed = judged.filter((j) => j.dl.closed);
  const announcements = judged.filter((j) => !j.dl.closed && j.excluded);

  log('');
  log(`  BIDDABLE NOW        : ${commercial.length}`);
  log(`  need the notice     : ${needNotice.length}`);
  log(`  already closed      : ${closed.length}`);
  log(`  not a competition   : ${announcements.length}  (NOI, sole source, sources sought, RFI)`);

  const show = async (title, list, note) => {
    log(`\n${bar('━')}`);
    log(`${title}  —  ${list.length}`);
    if (note) log(note);
    log(bar('━'));
    if (!list.length) { log('  (none)'); return; }
    for (const j of list.sort((x, y) => (x.dl.hoursLeft ?? 1e9) - (y.dl.hoursLeft ?? 1e9))) {
      log(`\n  ${String(j.o.Title).slice(0, 86)}`);
      log(`    ${j.o['Sol#']}  ·  ${String(j.o['Department/Ind.Agency']).slice(0, 44)}`);
      log(`    PSC ${j.o.ClassificationCode || '—'}  NAICS ${j.o.NaicsCode || '—'}  `
        + `·  relevance ${j.a.score}  ·  ${j.scope.commercial_character}`);
      log(`    DEADLINE ${j.dl.iso || '—'}  →  ${j.dl.note}`);
      if (j.excluded) log(`    NOT A COMPETITION: ${j.excluded}`);
      if (j.scope.category_labels.length) log(`    scope: ${j.scope.category_labels.join(' · ')}`);
      const att = await attachmentPosture(j.o.NoticeId, fetch);
      log(`    documents: ${att.note}`);
      if (att.portals && att.portals.length) {
        log('      → an authenticated portal. The requirement cannot be retrieved automatically');
        log('        and must not be: this is a human task, not a scraping target.');
      }
    }
  };

  await show('BIDDABLE NOW — open, a named category, and an actual competition', commercial);
  await show('NEED THE NOTICE — open, supplies-coded, nothing readable yet', needNotice,
    '  These are where a genuine chemical purchase hides. Pull the document, then judge.');
  await show('NOT A COMPETITION — announcements, not opportunities', announcements);

  log(`\n${bar()}`);
  log('REPORT COMPLETE — nothing was written, no database was touched');
  log(bar());
}

main().then(() => process.exit(0)).catch((e) => {
  process.stderr.write(`FAIL  ${e.message}\n`);
  process.exit(1);
});
