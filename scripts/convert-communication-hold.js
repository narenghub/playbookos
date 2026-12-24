#!/usr/bin/env node
// ── FROM "NOTHING LEAVES" TO "ONLY SUPERVISED REPLIES LEAVE" ─────────────────
//
//   node scripts/convert-communication-hold.js                              report only; prints a digest
//   node scripts/convert-communication-hold.js --apply <digest> --by <person>
//   node scripts/convert-communication-hold.js --restore --by <person>      the full hold, at once
//
// Three stops block every Abiozen message: the company, the email capability and the inquiry agent's
// letters. Lifting them also wakes every other Abiozen job they were holding. So each of those jobs gets
// its own named stop FIRST, and only then are the three lifted. WhatsApp and the other named stops stay.
//
// This does not make anything automatic. A letter still needs a person's release, or an approved template
// under a policy the founder enacted, for an objective the founder set to on_approval.
'use strict';

const crypto = require('crypto');

const LIFT = [['company', 'abiozen'], ['capability', 'email.send'], ['workflow', 'legacy-inquiry-buyer-email']];
const MARK = 'Kept stopped when supervised replies were activated';
const ALSO_RUNS = ['daily-9cst-inquiry-agent', 'abiozen-commercial-manager-shift', 'daily-gmail-archive-retention'];
const key = (t, k) => `${t}:${k}`;

function targets({ autonomy, cron }) {
  const runs = new Set([...cron.PREPARATION_CRONS, ...cron.READ_ONLY_CRONS, ...ALSO_RUNS]);
  return Object.entries(autonomy.CRON_SCOPES).filter(([n, s]) => s.company === 'abiozen' && !runs.has(n)).map(([n]) => n).sort();
}
async function plan(deps = {}) {
  const autonomy = deps.autonomy || require('../src/lib/autonomy'); const cron = deps.cron || require('../src/lib/cron-alerts');
  const have = new Set((await autonomy.listStops({ deps })).map((s) => key(s.scope_type, s.scope_key)));
  const lift = LIFT.filter(([t, k]) => have.has(key(t, k)));
  const add = targets({ autonomy, cron }).filter((n) => !have.has(key('workflow', n)));
  const stay = [...have].filter((h) => !lift.some(([t, k]) => key(t, k) === h)).sort();
  const digest = crypto.createHash('sha256').update(JSON.stringify([lift, add, stay])).digest('hex').slice(0, 16);
  return { lift, add, stay, digest, runs: [...cron.PREPARATION_CRONS, ...ALSO_RUNS] };
}
async function apply(digest, by, deps = {}) {
  if (!by) throw new Error('--by <person> is required');
  const autonomy = deps.autonomy || require('../src/lib/autonomy');
  const p = await plan(deps);
  if (p.digest !== digest) throw new Error(`the stops changed: digest is now ${p.digest}. Review the report again`);
  if (!p.stay.includes('capability:whatsapp.send')) throw new Error('WhatsApp is not on hold. Put that stop back first');
  for (const n of p.add) await autonomy.stop({ scope_type: 'workflow', scope_key: n, reason: MARK, actor: by }, { deps });
  for (const [t, k] of p.lift) await autonomy.resume({ scope_type: t, scope_key: k, reason: 'Supervised replies activated by the founder', actor: by }, { deps });
  return { stopped: p.add.length, lifted: p.lift.length };
}
async function restore(by, deps = {}) {
  if (!by) throw new Error('--by <person> is required');
  const autonomy = deps.autonomy || require('../src/lib/autonomy');
  // The hold goes back BEFORE any narrow stop is removed, so there is no moment without either.
  for (const [t, k] of LIFT) await autonomy.stop({ scope_type: t, scope_key: k, reason: 'External communication put back on HOLD', actor: by }, { deps });
  const mine = (await autonomy.listStops({ deps })).filter((s) => s.scope_type === 'workflow' && s.reason === MARK);
  for (const s of mine) await autonomy.resume({ scope_type: 'workflow', scope_key: s.scope_key, reason: 'Covered by the restored hold', actor: by }, { deps });
  return { held: LIFT.length, removed: mine.length };
}
async function main() {
  const arg = (n) => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1]; };
  if (process.argv.includes('--restore')) console.log(await restore(arg('--by')));
  else if (process.argv.includes('--apply')) console.log(await apply(arg('--apply'), arg('--by')));
  else {
    const p = await plan();
    console.log(`WOULD LIFT\n  ${p.lift.map((x) => x.join(':')).join('\n  ') || 'nothing'}`);
    console.log(`WOULD STOP BY NAME FIRST (${p.add.length})\n  ${p.add.join('\n  ')}`);
    console.log(`STAYS STOPPED (${p.stay.length})\n  ${p.stay.join('\n  ')}`);
    console.log(`WILL RUN\n  ${p.runs.join('\n  ')}\ndigest ${p.digest}\nNothing was changed.`);
  }
}
module.exports = { plan, apply, restore, targets, LIFT, MARK };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.message); process.exit(1); });
