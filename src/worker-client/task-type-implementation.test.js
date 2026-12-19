'use strict';

// The registry says which task types exist. The executor says which ones can actually run. Nothing
// tied the two together, so `synthetic.sleep` and `desktop.capture_once` sat in the API's
// ENQUEUEABLE list — read-only, no handler — where either could be queued and would end in
// `no_handler` on the first claim. The same shape as the cycle's unreadable payload: work that
// cannot execute, waiting for somebody to ask for it.
//
// `implemented: false` in the registry is now what the API filters on, and this file is what stops
// that flag from becoming a comment. A handler added without clearing the flag fails here; a type
// marked implemented with no handler fails here.

const test = require('node:test');
const assert = require('node:assert/strict');

const TYPES = require('../lib/worker/task-types');
const { HANDLERS } = require('./executor');

const handlerFor = (t) => Object.prototype.hasOwnProperty.call(HANDLERS, t);
const declaredImplemented = (t) => TYPES.TASK_TYPES[t].implemented !== false;

test('every task type the registry calls implemented has a handler', () => {
  const lying = Object.keys(TYPES.TASK_TYPES)
    .filter((t) => declaredImplemented(t) && !handlerFor(t));
  assert.deepEqual(lying, [],
    'these types are offered as runnable and would end in no_handler on the first claim');
});

test('every task type with a handler is NOT marked unimplemented', () => {
  const stale = Object.keys(TYPES.TASK_TYPES)
    .filter((t) => handlerFor(t) && !declaredImplemented(t));
  assert.deepEqual(stale, [],
    'a handler exists for these, so the flag is stale and is hiding working capability');
});

test('the flag is actually load-bearing, not decorative', () => {
  // A control: if the flag meant nothing, the first test above would pass on an empty filter.
  const unimplemented = Object.keys(TYPES.TASK_TYPES).filter((t) => !declaredImplemented(t));
  assert.ok(unimplemented.length > 0,
    'no type is marked unimplemented, so these assertions are vacuous — if every type really is '
    + 'implemented, delete this control rather than leaving a test that proves nothing');
  for (const t of unimplemented) {
    assert.equal(handlerFor(t), false, `${t} is marked unimplemented but has a handler`);
  }
});

test('an unimplemented type is still KNOWN, so a worker refuses it by name', () => {
  // Marking a type unimplemented must not delete it. `unknown_task_type` and `no_handler` are
  // different diagnoses and the worker reports them differently.
  for (const t of Object.keys(TYPES.TASK_TYPES)) {
    assert.equal(TYPES.isKnown(t), true, `${t} fell out of the allowlist`);
  }
});
