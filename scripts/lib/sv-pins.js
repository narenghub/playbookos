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
  // ── A SEPARATE PROJECT, NOT AN ENVIRONMENT INSIDE THE DEVELOPMENT ONE ─────
  //
  // Decision 1 of 2026-11-29 put this inside `playnexa-m7-dev` as a second environment. That turned
  // out to be unavailable: the owner's Railway dashboard offers no way to add an environment to
  // that project — the New Token environment dropdown lists only one, and so does the API, across
  // three reads eight seconds apart.
  //
  // So it is a project of its own. The cost is identical and no plan change was needed, because
  // NOTHING HERE READS AN ENVIRONMENT NAME. The gate pins a project id, an environment id, a
  // database-service id, a credential digest and a nonce, all by id — which is why a constraint
  // that would otherwise have forced a redesign cost three lines in this file instead.
  //
  // Isolation is STRONGER this way, and measured rather than assumed. A project token cannot cross
  // projects in either direction (verified: the development token created this project and then
  // could neither read it nor add a service to it). Railway's private DNS is project-scoped, so
  // `postgres.railway.internal` here and `postgres-pq2k.railway.internal` in the development
  // project cannot resolve one another at all.
  //
  // Read back from the API after provisioning, never typed from a screenshot.
  /** playnexa-synthetic-validation. */
  projectId: 'cc23c4f0-df20-4383-8d70-c434248b1a84',

  /**
   * Its only environment. Railway named it `production`, and it is the SYNTHETIC-VALIDATION one.
   * That is survivable for exactly the reason stated above: the name decides nothing, anywhere.
   */
  environmentId: 'dfb4c5a7-d7c3-41fb-a30a-6972c9d42fd7',

  /** That environment's own Postgres service. Credential digest begins 113a0e0e21e9cb26. */
  databaseServiceId: 'f1de107a-e58c-4813-bb05-627a46d1471a',

  // ── THE GATED DEVELOPMENT PROJECT, PINNED FOR CONTRAST ────────────────────
  //
  // Read back from the API, not typed. These exist so provisioning can assert that the validation
  // database's credential is a DIFFERENT one — if those two digests ever matched, the two would be
  // one database wearing two names and every isolation claim in this exercise would be void. A
  // comparison that is skipped is not a comparison that passed, so the ids are pinned rather than
  // discovered at the moment of asking.
  //
  // Measured 2026-11-29: gated `2786a6517ba35e4a`, synthetic-validation `113a0e0e21e9cb26`.
  //
  // Note the name here too: the gated environment is called `production` and it is the DEVELOPMENT
  // one. Pinned by id for that reason.
  gatedProjectId: 'a3d1f2d7-cf15-4feb-a079-e1539eaad77f',
  gatedEnvironment: '8853dbfa-8807-4d0a-88e2-c0d44b1f8daa',
  gatedDatabaseServiceId: '704ceb93-e44e-4e01-93d5-631d26e929f3',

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
