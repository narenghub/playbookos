'use strict';
// Proves what the MOUNTED wrapper injects.
//
// scripts/acceptance-supervised-pilot.js exercises the real handlers over real
// HTTP with two distinct admin identities, but it builds the router itself with
// its own deps. So it cannot show that src/api/supervised-inquiry.routes.js —
// the module server.js actually mounts — wires the real generator rather than a
// stub. This closes exactly that gap, without HTTP and without minting a token:
// it intercepts the factory, captures the deps the wrapper passes, and calls the
// captured generator against a spied inquiry-agent.
const test = require('node:test');
const assert = require('node:assert');
const Module = require('node:module');

function withWrapper(run) {
  const real = Module._load;
  const calls = { agent: [], built: null };
  Module._load = function (request, parent, isMain) {
    if (/supervised-inquiry-routes$/.test(request)) {
      return { buildSupervisedInquiryRouter: (deps) => { calls.built = deps; return (q, s, n) => n(); } };
    }
    if (/agents\/inquiry-agent$/.test(request)) {
      // If this is ever loaded again the test below fails: the supervised path
      // must not reach the model agent.
      calls.agent.push(['LOADED']);
      return { processInboundReply: async () => ({ reply_body: 'x' }) };
    }
    if (/lib\/core$/.test(request)) return { authMiddleware: (q, s, n) => n(), adminOnly: (q, s, n) => n() };
    if (/lib\/db$/.test(request)) return { query: async () => ({ rows: [{ molecule_name: 'Metformin HCl' }] }), connect: async () => ({}) };
    return real.apply(this, arguments);
  };
  try {
    delete require.cache[require.resolve('./supervised-inquiry.routes')];
    const wrapper = require('./supervised-inquiry.routes');
    return run(wrapper, calls);
  } finally {
    Module._load = real;
    delete require.cache[require.resolve('./supervised-inquiry.routes')];
  }
}

test('the wrapper builds nothing until a request arrives', () => {
  withWrapper((wrapper, calls) => {
    assert.equal(calls.built, null, 'the factory ran at import — boot must stay inert');
    wrapper({}, {}, () => {});
    assert.ok(calls.built, 'the first request did not build the router');
  });
});

test('the wrapper injects BOTH gates and a real pool connector', () => {
  withWrapper((wrapper, calls) => {
    wrapper({}, {}, () => {});
    const d = calls.built;
    assert.equal(typeof d.authMiddleware, 'function', 'mounted without an auth middleware');
    assert.equal(typeof d.adminOnly, 'function', 'mounted without an admin gate');
    assert.equal(typeof d.query, 'function');
    assert.equal(typeof d.pool.connect, 'function', 'the run needs its own connection');
  });
});

test('the injected generator is the fixed KYB template, and reaches NO model', async () => {
  await withWrapper(async (wrapper, calls) => {
    wrapper({}, {}, () => {});
    assert.equal(typeof calls.built.generateDraft, 'function', 'no generator injected — prepare_draft would spend a grant for nothing');
    const out = await calls.built.generateDraft({ inquiryId: 'inq-1', companyId: 'co-1', grantId: 'g-1' });
    assert.equal(calls.agent.length, 0, 'the supervised path loaded the model agent — it must not');
    assert.equal(out.intent, 'needs_kyb');
    assert.ok(out.reply_body.includes('Registered company name'), 'the body is not the KYB template');
    assert.ok(out.reply_body.includes('Metformin HCl'), 'the molecule was not read back from the record');
    const low = out.reply_body.toLowerCase();
    ['price', 'quote', 'gmp', '$'].forEach(b => assert.ok(!low.includes(b), `the draft contains "${b}"`));
  });
});
