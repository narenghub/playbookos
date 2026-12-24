/*
 * A thread a colleague has claimed is not answered by the automation.
 *
 * THE DEFECT THIS PINS. escalateToHuman() sets status='human_requested' because
 * a person has taken the conversation. matchReplyInquiry() then includes that
 * same status in its candidate list, which it must — the buyer's reply has to
 * reach the human. Before the guard, those two correct behaviours combined into
 * a wrong one: the reply was matched, routed, and fell through to the
 * Claude-driven qualify -> KYB -> quote path, composing a fresh draft and
 * spending model budget on a thread somebody had explicitly claimed.
 *
 * Nothing was sent, because capability:email.send has been stopped since
 * 2026-12-17. That stop is a global kill switch, not a per-record rule, and a
 * kill switch is not a policy about whose conversation this is. The guard is.
 *
 * WHAT THESE TESTS DO NOT CLAIM. They exercise processInboundReply's decision
 * with an injected query, not a live mailbox. They establish the refusal and
 * that the reply is still recorded. They do not establish delivery behaviour,
 * which is the send gate's job and is covered by inquiry-approval-e2e.
 */
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

// Load the agent with its database and model dependencies replaced. Nothing
// here reaches Postgres, a provider, or a model: a test that could spend money
// is not a test anybody should run on a laptop.
function loadAgent({ inquiry, onQuery }) {
  const calls = [];
  const fakeQuery = async (sql, params) => {
    calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    if (onQuery) {
      const hit = onQuery(sql, params);
      if (hit !== undefined) return hit;
    }
    const s = String(sql);
    if (/FROM inquiries WHERE id/i.test(s)) return { rows: inquiry ? [inquiry] : [] };
    if (/COUNT\(\*\) FILTER \(WHERE direction='inbound'\)/i.test(s)) return { rows: [{ c: 1 }] };
    if (/FROM inquiry_messages/i.test(s)) return { rows: [] };
    return { rows: [] };
  };

  const origResolve = Module._resolveFilename;
  const origLoad = Module._load;
  const stubs = new Map([
    ['../db', { query: fakeQuery }],
    ['../core', {
      runClaudeAnalysis: async () => { throw new Error('MODEL CALLED — the guard did not hold'); },
      meteredCall: async () => { throw new Error('MODEL CALLED — the guard did not hold'); },
    }],
  ]);
  Module._load = function (request, parent, isMain) {
    for (const [k, v] of stubs) if (request === k || request.endsWith(k.replace('../', '/'))) return v;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve('./inquiry-agent.js')];
    const mod = require('./inquiry-agent.js');
    return { mod, calls };
  } finally {
    Module._load = origLoad;
    Module._resolveFilename = origResolve;
  }
}

test('a reply on a human-owned thread is refused by the automation', async () => {
  let agent;
  try {
    agent = loadAgent({ inquiry: { id: 'inq-1', status: 'human_requested', buyer_email: 'b@example.test', buyer_name: 'B', molecule_name: 'X', kyb_status: null } });
  } catch (e) {
    // The module graph is large; if it cannot be loaded with stubs in this
    // environment, say so rather than reporting a pass that never ran.
    assert.fail('could not load inquiry-agent with stubbed dependencies: ' + e.message);
  }
  const fn = agent.mod.processInboundReply;
  assert.equal(typeof fn, 'function', 'processInboundReply is exported');

  const r = await fn('inq-1', 'Any update on pricing?', { dryRun: true });
  assert.equal(r.skipped, 'human_requested',
    'a claimed thread is skipped, not qualified — got ' + JSON.stringify(r));
  assert.match(String(r.reason || ''), /colleague/i, 'the refusal says why, so an operator can act on it');
});

test('the refusal is a refusal to act, not to record', async () => {
  const src = require('node:fs').readFileSync(require.resolve('./inquiry-agent.js'), 'utf8');
  const guard = src.indexOf("if (inq.status === 'human_requested')");
  const logged = src.indexOf('direction: \'inbound\'');
  assert.ok(guard > 0, 'the guard exists');
  assert.ok(logged > 0 && logged < guard,
    'the inbound message is logged BEFORE the refusal — refusing to automate must not lose the buyer reply');
});

test('spam and human_requested are refused for different reasons, and both are refused', async () => {
  const src = require('node:fs').readFileSync(require.resolve('./inquiry-agent.js'), 'utf8');
  assert.match(src, /if \(inq\.status === 'spam'\) return \{ skipped: 'spam' \}/,
    'the spam refusal is unchanged');
  assert.match(src, /if \(inq\.status === 'human_requested'\)/,
    'the ownership refusal is present');
  // REVIEWED_REFUSED_STATUSES governs quote PREPARATION, a different decision.
  // Asserting it is untouched keeps a future reader from merging the two.
  assert.match(src, /REVIEWED_REFUSED_STATUSES = new Set\(\['spam', 'test_data'\]\)/,
    'quote preparation still refuses exactly spam and test_data — this change did not widen it');
});

test('kyb_pending is handled as a field, not as an automation refusal — deliberately', async () => {
  const src = require('node:fs').readFileSync(require.resolve('./inquiry-agent.js'), 'utf8');
  assert.match(src, /kybDone = inq\.kyb_status === 'passed'/,
    'KYB gates what the quote may say, via kyb_status');
  assert.ok(!/if \(inq\.status === 'kyb_pending'\) return/.test(src),
    'kyb_pending is NOT refused outright: the buyer is mid-verification and still expects '
    + 'a reply. If that judgement ever changes it should change here, visibly, with a reason.');
});
