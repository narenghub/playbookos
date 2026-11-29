// ── THE VERIFIED IDS OF THE SYNTHETIC-VALIDATION ENVIRONMENT ────────────────
//
// Owner directive 2026-11-29, Decision 3: *"Require independent agreement between the verified
// Railway project ID, the exact synthetic-validation environment ID, the expected database service
// identity …"* and *"Do not trust caller-supplied environment names, arbitrary environment
// variables or the database marker alone."*
//
// This file is the "pinned" leg of that three-way agreement: the ids as committed to the
// repository, against which both the database's own marker row and the Railway API's answers are
// compared. It is a source file and not a variable for exactly the reason the directive gives —
// a variable can be set by whoever starts the process, and a value in the repository cannot be
// changed without a commit and a diff.
//
// The project id is already verified: `playnexa-m7-dev`, confirmed against the Railway API with
// the development-scoped token, and distinct from the production project id, which that token is
// `Not Authorized` for.
//
// ── NULL IS THE PRE-PROVISIONING STATE, AND IT REFUSES ──────────────────────
//
// `environmentId` and `databaseServiceId` are null until the environment exists. `sv-identity.js`
// refuses on a null pin and says so, which is the behaviour wanted: before provisioning there is
// nothing to compare against, and a gate that passes when it has nothing to compare against is
// not a gate. These are filled in by the commit that provisions the environment, from ids read
// back out of the Railway API — never typed from a screenshot.

'use strict';

module.exports = Object.freeze({
  /** playnexa-m7-dev. Verified; the development-scoped token administers this and nothing else. */
  projectId: 'a3d1f2d7-cf15-4feb-a079-e1539eaad77f',

  /** The `synthetic-validation` environment. Null until it is provisioned and its id read back. */
  environmentId: null,

  /** That environment's own Postgres service. Null until provisioned. */
  databaseServiceId: null,

  /**
   * The Railway variable that carries the environment nonce. The NAME is pinned here; the VALUE is
   * never in this repository, is fetched from the API for the pinned environment id, and is
   * compared against the marker row. Naming the variable here is what stops a caller choosing
   * which variable gets to be the nonce.
   */
  nonceVariable: 'PLAYNEXA_SV_ENVIRONMENT_NONCE',

  /**
   * The production project id, pinned NEGATIVELY: every script that reads these pins refuses if it
   * finds itself pointed here, whatever the environment is called. Already load-bearing in
   * `scripts/railway-dev-usage-report.js`, repeated here so one file holds both halves.
   */
  // The first draft of this line had the right prefix and an INVENTED TAIL, taken from a
  // four-character abbreviation in a report rather than from the repository. A safety test now
  // asserts it against the value in `railway-dev-usage-report.js`: two files holding the same id
  // are two chances to hold it wrongly, and a NEGATIVE pin that is wrong fails open.
  refuseProjectId: 'c34fcdbe-c59e-4ffc-afde-a0770031b901',
});
