// PLAYNEXA One — rebrand of the app shell, OFF BY DEFAULT (BRAND=one turns it on).
//
// public/index.html is the whole front end, with no build step; CLAUDE.md forbids multi-occurrence
// replacement in it. So the rebrand is applied to the served HTML at request time, as a list of
// EXACT, UNIQUELY-ANCHORED substitutions. If any anchor is missing or appears more than once (the
// file changed under us), NOTHING is rewritten and the original shell is served. A half-rebranded
// page is worse than an unbranded one.
//
// The login lockup image (/img/playnexa-lockup.png) is a brand asset and is NOT swapped here — the
// PLAYNEXA One lockup has to be supplied by the owner. Its alt text is updated.

'use strict';

const ONE = 'PLAYNEXA One';

const REPLACEMENTS = [
  ['<title>PlayNexa</title>', `<title>${ONE}</title>`],
  ['alt="PlayNexa" width="280"', `alt="${ONE}" width="280"`],
  ['PlayNexa — the operating console for the whole group', `${ONE} — the operating console for the whole group`],
  ['subject=PlayNexa%20support', 'subject=PLAYNEXA%20One%20support'],
  ['placeholder="Search PlayNexa"', `placeholder="Search ${ONE}"`],
  ['`<span class="bc-link">PlayNexa</span>', `\`<span class="bc-link">${ONE}</span>`],
];

function count(hay, needle) {
  let n = 0;
  let i = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
  return n;
}

// Returns { html, applied, problems }. On any problem, html is the input unchanged.
function applyOneBrand(html) {
  const problems = [];
  for (const [from] of REPLACEMENTS) {
    const n = count(html, from);
    if (n !== 1) problems.push(`anchor ${JSON.stringify(from.slice(0, 40))} found ${n}×`);
  }
  if (problems.length) return { html, applied: false, problems };
  let out = html;
  for (const [from, to] of REPLACEMENTS) out = out.replace(from, () => to);
  return { html: out, applied: true, problems };
}

function brandEnabled(env = process.env) {
  return String(env.BRAND || '').toLowerCase() === 'one';
}

module.exports = { applyOneBrand, brandEnabled, REPLACEMENTS, ONE };
