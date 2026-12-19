#!/usr/bin/env node
// ── Does the SPA parse? THE VERDICT IS THE EXIT CODE. ─────────────────────────
//
// Exit 0 = every inline script parses. Exit 1 = at least one does not, and the app renders NOTHING.
//
// READ THE EXIT CODE, NOT THE OUTPUT. This script already printed the right answer on 2026-09-30 and
// production still went down for hours, because it was run as `node spa-check.js | tail -1`: block 1 said
// "Unexpected identifier 'outreachPage'", block 6 said OK, and tail showed the OK. A per-block report piped
// through tail is not a verdict. The verdict lives here, in the exit status, where truncation cannot reach
// it.
//
//   node scripts/check-spa-parse.js [file]     # default: public/index.html
//   node scripts/check-spa-parse.js --url https://app.playnexa.ai/
//
// The same logic is also a unit test (src/lib/spa-parses.test.js) so it runs on every commit. This script
// exists for the deployed case, which a test cannot reach.

const fs = require('fs');
const path = require('path');

// The app's entry points. A file can parse perfectly and still be the wrong file — an empty page, an error
// page, a CDN interstitial — so "it parsed" is not enough on its own.
const ENTRY_POINTS = [
  { re: /const API = \(path, opts=\{\}\) =>/, what: 'the API helper' },
  { re: /window\.addEventListener\('load'/, what: 'the boot listener' },
  { re: /async function checkAuth\(\)/, what: 'checkAuth (the auth gate)' },
  { re: /async function buildNav\(\)/, what: 'buildNav' },
  { re: /const pages = \{/, what: 'the pages object' },
];

function inlineBlocks(src) {
  // HTML COMMENTS ARE BLANKED FIRST, keeping the line count so reported line numbers stay right.
  // Writing the word <script> inside an explanatory comment made this checker treat the rest of the
  // comment as JavaScript and FAIL with "Unexpected identifier 'take'" — a false failure that points at
  // the wrong thing entirely. A commented-out script does not run, so skipping it is also correct.
  const scrubbed = src.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  return [...scrubbed.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => ({
    code: m[1], line: scrubbed.slice(0, m.index).split('\n').length, chars: m[1].length,
  }));
}

// LOCAL <script src> tags, which are now part of the application. A page can have every inline block
// parse perfectly and still be dead because a separate file 404s or throws a SyntaxError — and that file
// holds the handlers, so the symptom is buttons that do nothing rather than a blank screen. Protocol and
// absolute URLs are skipped: a CDN script is not ours to vouch for.
function externalSrcs(html) {
  const scrubbed = html.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  return [...scrubbed.matchAll(/<script[^>]*\ssrc=["']([^"']+)["']/g)]
    .map(m => m[1]).filter(u => !/^(https?:)?\/\//.test(u));
}

async function main() {
  const args = process.argv.slice(2);
  const urlIdx = args.indexOf('--url');
  let src, label, origin = null;
  if (urlIdx !== -1) {
    const url = args[urlIdx + 1];
    if (!url) { console.error('--url needs a URL'); process.exit(2); }
    const r = await fetch(url).catch(e => ({ ok: false, status: 0, statusText: e.message }));
    if (!r.ok) { console.error(`FAIL  could not fetch ${url}: ${r.status} ${r.statusText || ''}`); process.exit(1); }
    src = await r.text();
    label = url;
    origin = new URL(url).origin;
  } else {
    const file = args[0] || path.join(__dirname, '..', 'public', 'index.html');
    if (!fs.existsSync(file)) { console.error(`FAIL  no such file: ${file}`); process.exit(2); }
    src = fs.readFileSync(file, 'utf8');
    label = path.relative(process.cwd(), file);
  }

  const blocks = inlineBlocks(src);
  console.log(`${label} — ${src.length} bytes, ${blocks.length} inline script block(s)`);
  const failures = [];
  if (blocks.length < 5) failures.push(`only ${blocks.length} inline blocks — this does not look like the SPA`);
  for (const b of blocks) {
    try { new Function(b.code); console.log(`  ok    line ${String(b.line).padStart(5)}  ${b.chars} chars`); }
    catch (e) {
      console.log(`  FAIL  line ${String(b.line).padStart(5)}  ${b.chars} chars  — ${e.message}`);
      failures.push(`index.html:${b.line} — ${e.message}`);
    }
  }
  for (const ep of ENTRY_POINTS) {
    if (ep.re.test(src)) console.log(`  ok    entry point: ${ep.what}`);
    else { console.log(`  FAIL  MISSING entry point: ${ep.what}`); failures.push(`missing ${ep.what}`); }
  }

  // ── and every local script the page loads ──────────────────────────────────
  for (const rel of externalSrcs(src)) {
    let code = null, where = rel;
    if (origin) {
      // Fetched from the DEPLOYED origin, which is the only way to learn that the file is actually being
      // served. A unit test cannot: it reads the file off disk, where it always exists.
      where = origin + (rel.startsWith('/') ? rel : '/' + rel);
      const r = await fetch(where).catch(e => ({ ok: false, status: 0, statusText: e.message }));
      if (!r.ok) {
        console.log(`  FAIL  ${rel} — ${r.status} ${r.statusText || ''}`);
        failures.push(`${rel} is loaded by the page but not served (${r.status})`);
        continue;
      }
      code = await r.text();
      // A 200 is not enough: the SPA fallback returns index.html for an unknown path, so a typo'd src
      // yields HTML with a cheerful 200 and "parses" only because HTML is not JavaScript — it does not.
      if (/^\s*<(!doctype|html)/i.test(code)) {
        console.log(`  FAIL  ${rel} — served HTML, not JavaScript (the SPA fallback caught it)`);
        failures.push(`${rel} resolves to the SPA fallback, so the real file is not there`);
        continue;
      }
    } else {
      const f = path.join(__dirname, '..', 'public', rel.replace(/^\//, ''));
      if (!fs.existsSync(f)) {
        console.log(`  FAIL  ${rel} — no such file`);
        failures.push(`${rel} is loaded by index.html but does not exist`);
        continue;
      }
      code = fs.readFileSync(f, 'utf8');
    }
    try { new Function(code); console.log(`  ok    ${rel}  ${code.length} chars`); }
    catch (e) {
      console.log(`  FAIL  ${rel} — ${e.message}`);
      failures.push(`${rel} — ${e.message}`);
    }
  }

  // ── A RENDER HOST THAT DOES NOT EXIST (2026-12-18) ────────────────────────
  //
  // PARSING IS NOT RENDERING, and neither is REGISTRATION. The Commercial Workforce surface sat on
  // the shell's "Loading..." for an hour in front of the founder while every check above passed:
  // the script parsed, the page was registered, the entry points were present. It painted nothing
  // because `cwRender` and the page function both read `getElementById('page-content')`, an id that
  // exists NOWHERE in the document, and returned on their own null-host guard.
  //
  // index.html already records this exact failure for the Approvals screen on 2026-11-11. It
  // happened twice because nothing checked it — a null-host guard is indistinguishable from a quiet
  // success, and that is the 2026-09-30 shape one level up.
  //
  // So: every id a `const host = getElementById('…')` reaches for must be an id this document
  // actually contains. Scoped to that idiom on purpose — a blanket check over every
  // getElementById would flag elements legitimately created at runtime and become noise nobody
  // reads, which is the failure mode this is trying to prevent.
  const hostRefs = [...src.matchAll(/const\s+host\s*=\s*document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)]
    .map((m) => m[1]);
  const uniqueHosts = [...new Set(hostRefs)];
  if (!uniqueHosts.length) {
    console.log('  --    no `const host = getElementById(...)` render hosts found to check');
  }
  for (const id of uniqueHosts) {
    const present = new RegExp(`id=["']${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`).test(src);
    if (present) console.log(`  ok    render host #${id} exists in the document`);
    else {
      console.log(`  FAIL  render host #${id} is referenced but NO element has that id — `
        + 'whatever renders into it paints nothing and leaves the shell on "Loading..."');
      failures.push(`render host #${id} does not exist in the document`);
    }
  }

  if (failures.length) {
    console.error(`\nFAIL — ${failures.length} problem(s). The application will not render.`);
    failures.forEach(f => console.error(`  ${f}`));
    process.exit(1);
  }
  console.log('\nPASS — every script parses (inline and external) and every entry point is present');
  process.exit(0);
}
main().catch(e => { console.error('FAIL  ' + (e && e.message)); process.exit(1); });
