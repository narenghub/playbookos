'use strict';

//
// A SCHEDULE'S NAME AND LABEL MUST AGREE WITH WHEN IT ACTUALLY FIRES
//
// Owner directive 2026-12-06 (15:59) item 3: "Reconcile the reported UTC versus Chicago scheduler
// discrepancy."
//
// WHAT THE DISCREPANCY ACTUALLY WAS. Not the schedules — those were right. The dashboard said:
//
//     "No briefing generated yet — fires daily at 7am UTC."
//
// and the cron is `cron.schedule('0 7 * * 1-5', …, { timezone: 'America/Chicago' })`. Two errors in
// one sentence: the wrong timezone (seven hours out in winter, six in summer), and "daily" for a
// weekdays-only schedule. Somebody waiting on a Saturday morning briefing at 07:00 UTC would have
// been wrong twice and had no way to find out from the screen.
//
// A label is a claim about behaviour, and this project's recurring defect is a claim nothing
// checks. So the claim is checked here, against the schedule itself.
//

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');

/**
 * Every cron.schedule in server.js, with whether it declares America/Chicago.
 *
 * Split on the call rather than matched with one regex: a single pattern spanning the callback body
 * either stops at the first `})` inside it or runs past the end of the block into the next
 * declaration. My first attempt did both — it parsed 1 of 45 schedules, and when loosened it
 * reported a false disagreement by matching a `const CST = …` line AFTER the schedule it was
 * judging. The bug was in the detector, not the code it was judging, which is the failure mode a
 * loose parser produces: a confident wrong answer.
 */
function schedules() {
  const parts = server.split('cron.schedule(').slice(1);
  const out = [];
  for (const p of parts) {
    const expr = p.match(/^\s*'([^']+)'/);
    const name = p.match(/withAlerts\(\s*'([^']+)'/);
    if (!expr || !name) continue;
    // Only the text BEFORE the next schedule, so a neighbouring timezone constant cannot be
    // attributed to this one.
    const scope = p;
    // The call's own terminator: `}), { timezone: … });` or `}), CST);` or `}));`.
    const tail = scope.match(/\}\)\s*,\s*(\{[^}]*\}|CST)\s*\)?\s*;/);
    const tz = tail ? tail[1] : null;
    out.push({
      expr: expr[1],
      name: name[1],
      chicago: !!tz && /America\/Chicago|^CST$/.test(tz),
    });
  }
  return out;
}

test('every cron is parsed — a detector that finds one schedule proves nothing', () => {
  const all = schedules();
  assert.ok(all.length >= 40,
    `expected the whole scheduler, parsed ${all.length}. A loose parser reporting "0 problems" `
    + 'across 1 of 45 schedules is the exact false negative this test exists to avoid.');
});

test('a cron named *cst* declares America/Chicago, and a cron named *utc* does not', () => {
  const bad = schedules().filter((s) => {
    const claimsCst = /cst/i.test(s.name);
    const claimsUtc = /utc/i.test(s.name);
    return (claimsCst && !s.chicago) || (claimsUtc && s.chicago);
  });
  assert.deepEqual(bad, [],
    'these schedules are named for one timezone and run in another:\n'
    + bad.map((s) => `  ${s.name} — '${s.expr}', chicago=${s.chicago}`).join('\n'));
});

test('THE BRIEFING LABEL ON THE PAGE MATCHES THE BRIEFING CRON', () => {
  const brief = schedules().find((s) => /command-center-briefing/.test(s.name));
  assert.ok(brief, 'the command-center briefing cron must exist');

  // Derive what the label must say from the schedule, rather than asserting a fixed string: if the
  // cron moves, this test tells the next person what the page now has to say.
  const [, hour, , , dow] = brief.expr.split(/\s+/);
  const weekdaysOnly = dow === '1-5';
  const zone = brief.chicago ? 'America/Chicago' : 'UTC';

  assert.equal(hour, '7', 'the briefing is expected at hour 7');
  assert.equal(zone, 'America/Chicago',
    'the briefing cron declares America/Chicago — if that changed, the page label must change with it');
  assert.equal(weekdaysOnly, true, "the briefing runs '1-5', so the page must not say \"daily\"");

  // The page must name the real zone...
  assert.match(page, /7:00 AM America\/Chicago/,
    'the page must state the briefing time in the timezone the cron actually uses');
  // ...and must not claim a daily UTC schedule.
  assert.equal(/fires daily at 7am UTC/.test(page), false,
    'the page said "fires daily at 7am UTC" while the cron was 7am Chicago, weekdays only');
  assert.match(page, /weekdays only/,
    'a weekdays-only schedule must not be described as daily');
});

test('the page states the cron expression itself, so the claim is checkable from the screen', () => {
  // A reader who doubts the label should not have to read server.js to settle it.
  assert.match(page, /cron '0 7 \* \* 1-5'/);
});
