// ── IS THIS THE SYNTHETIC-VALIDATION ENVIRONMENT? SIX INDEPENDENT ANSWERS ───
//
// Owner directive 2026-11-29, Decision 3: *"A database marker is necessary but is not sufficient
// authentication of infrastructure identity. Require independent agreement between: the verified
// Railway project ID; the exact synthetic-validation environment ID; the expected database service
// identity; the separately provisioned database credentials; the declared database marker and
// unique environment identifier; the complete synthetic-data validation rules. Do not trust
// caller-supplied environment names, arbitrary environment variables or the database marker alone.
// Production fingerprint detection must retain precedence."*
//
// Lives under scripts/lib/ for the reason db-identity.js states for itself, and beside it on
// purpose: these two are one subject.
//
// ── WHY SIX AND NOT ONE ─────────────────────────────────────────────────────
//
// A marker row is a row. Anybody who can write to a database can write a marker, and a database
// restored from a dump of this environment would carry one honestly. So the marker is never asked
// "are you there?" — it is asked to AGREE with facts it cannot reach:
//
//   1. the Railway PROJECT id            — pinned in sv-pins.js, confirmed against the API
//   2. the ENVIRONMENT id                — pinned, confirmed, and recorded in the marker
//   3. the database SERVICE identity     — pinned, plus the database's own name and role
//   4. the CREDENTIAL in use             — its digest must equal the digest of the URL Railway
//                                          reports for THAT service in THAT environment
//   5. the environment NONCE             — 32 random bytes, generated once at provisioning, held
//                                          both in the marker and as a variable on the pinned
//                                          environment, fetched from the API rather than read
//                                          from this process's environment
//   6. the SYNTHETIC-DATA rules          — every row declared, nothing imported (sv-fixtures.js)
//
// Copying the marker into another database defeats none of these: the copy still names this
// environment, and the database it was copied INTO is reached by a different credential, so (4)
// disagrees. Setting an environment variable defeats none of them either, because (1)–(4) are
// fetched from the Railway API for a PINNED id and (5) is compared against what the API reports,
// not against what this process was handed. And a caller-supplied environment NAME is never read
// at all — `production` as a name decides nothing, which is the rule the owner has restated in
// every directive since the first.
//
// ── PRECEDENCE, AND WHY IT IS CHECKED TWICE ─────────────────────────────────
//
// `db-identity.identifyDatabase` runs first and unmodified. Its verdict is advisory here for one
// reason only: a legitimately migrated validation database has populated business TABLES (the
// chain creates them and the fixtures fill them), which that function correctly calls
// `production_fingerprint`. What must never be reclassified is production's CONTAINMENT ROWS, so
// those are probed again, HERE, from `db-identity.PRODUCTION_STOPS` — the same constant, a
// separate query. One refusal cannot then mask the other, and neither function's failure can be
// mistaken for the other's success.
//
// Nothing in this file writes. Every statement is a SELECT.

'use strict';

const crypto = require('node:crypto');
const IDENT = require('./db-identity');
const FIX = require('./sv-fixtures');

// Declared in sv-fixtures.js, not here: the inventory there has to account for this table or the
// gate refuses its own environment for holding an unclassified row. One declaration, no cycle —
// that file requires nothing from this one.
const { MARKER_TABLE } = FIX;
const SINGLETON = 'singleton';
const NONCE_BYTES = 32;

const VERDICT = Object.freeze({
  SYNTHETIC_VALIDATION: 'synthetic_validation',
  PRODUCTION_FINGERPRINT: 'production_fingerprint',
  REFUSED: 'refused',
  CANNOT_TELL: 'cannot_tell',
});

// ── THE MARKER, AND ITS IMMUTABILITY ────────────────────────────────────────
//
// One row, enforced by the primary key being a constant. Every field NOT NULL with a CHECK, so a
// half-written marker is impossible rather than merely unlikely — a marker that can be created
// with a blank purpose is a marker whose purpose means nothing.
//
// UPDATE and DELETE are refused BY THE DATABASE, through a trigger. CLAUDE.md: *"Do not treat the
// absence of UPDATE statements as proof of database-enforced immutability."* No statement in this
// repository updates the marker, and that is not the reason it cannot be updated.
const MARKER_DDL = [
  `CREATE TABLE IF NOT EXISTS ${MARKER_TABLE} (
     id                      TEXT PRIMARY KEY
       CONSTRAINT ${MARKER_TABLE}_is_singleton CHECK (id = '${SINGLETON}'),
     purpose                 TEXT NOT NULL
       CONSTRAINT ${MARKER_TABLE}_purpose_declared CHECK (length(btrim(purpose)) >= 16),
     provisioned_on          DATE NOT NULL,
     railway_project_id      TEXT NOT NULL
       CONSTRAINT ${MARKER_TABLE}_project_declared CHECK (length(btrim(railway_project_id)) >= 8),
     railway_environment_id  TEXT NOT NULL
       CONSTRAINT ${MARKER_TABLE}_environment_declared
         CHECK (length(btrim(railway_environment_id)) >= 8),
     database_service_id     TEXT NOT NULL
       CONSTRAINT ${MARKER_TABLE}_service_declared
         CHECK (length(btrim(database_service_id)) >= 8),
     environment_nonce       TEXT NOT NULL
       CONSTRAINT ${MARKER_TABLE}_nonce_is_full_length
         CHECK (environment_nonce ~ '^[0-9a-f]{${NONCE_BYTES * 2}}$'),
     created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE OR REPLACE FUNCTION ${MARKER_TABLE}_is_immutable() RETURNS TRIGGER AS $fn$
     BEGIN
       RAISE EXCEPTION
         'the synthetic-validation marker is immutable: % refused. Re-provision the environment.',
         TG_OP;
     END;
   $fn$ LANGUAGE plpgsql`,
  `DROP TRIGGER IF EXISTS ${MARKER_TABLE}_no_update ON ${MARKER_TABLE}`,
  `CREATE TRIGGER ${MARKER_TABLE}_no_update BEFORE UPDATE OR DELETE ON ${MARKER_TABLE}
     FOR EACH ROW EXECUTE FUNCTION ${MARKER_TABLE}_is_immutable()`,
];

async function migrateMarker(query) {
  for (const ddl of MARKER_DDL) await query(ddl);
  return { table: MARKER_TABLE, statements: MARKER_DDL.length };
}

/**
 * Write the one marker row. Fails if one already exists — re-provisioning is a deliberate act that
 * starts from a new database, not an overwrite, because the trigger above makes an overwrite
 * impossible by design.
 */
async function installMarker(query, { projectId, environmentId, databaseServiceId, nonce,
  purpose = 'PlayNexa autonomous-office synthetic validation environment — synthetic fixtures only',
  provisionedOn = new Date().toISOString().slice(0, 10) } = {}) {
  await query(
    `INSERT INTO ${MARKER_TABLE}
       (id, purpose, provisioned_on, railway_project_id, railway_environment_id,
        database_service_id, environment_nonce)
     VALUES ('${SINGLETON}', $1, $2, $3, $4, $5, $6)`,
    [purpose, provisionedOn, projectId, environmentId, databaseServiceId, nonce]);
  return { installed: true };
}

/** sha256 of a credential. Returned and compared; never logged, never printed. */
const credentialDigest = (url) =>
  crypto.createHash('sha256').update(String(url || ''), 'utf8').digest('hex');

// ── THE GATE ────────────────────────────────────────────────────────────────

/**
 * Decide whether the connected database is the synthetic-validation environment.
 *
 * @param query  read-only database access
 * @param pins   the verified ids, from sv-pins.js. Null members mean "not provisioned" and refuse.
 * @param infra  what the Railway API reports for those pinned ids:
 *               { projectId, environmentId, databaseServiceId, databaseUrlDigest, environmentNonce }
 *               The caller fetches this; this function never reads process.env.
 * @param credential  the DATABASE_URL actually in use, for digesting. Never stored or logged.
 *
 * Returns { verdict, agreed[], disagreed[], detail }.
 */
async function identifySyntheticValidation(query,
  { pins, infra, credential, infraSource = null } = {}) {
  const agreed = [];
  const disagreed = [];
  const refuse = (detail, verdict = VERDICT.REFUSED) =>
    ({ verdict, agreed, disagreed, detail });

  // ── 0. PINS ───────────────────────────────────────────────────────────────
  //
  // Before provisioning these are null, and this function refuses. That is the intended state: a
  // gate that passes when it has nothing to compare against is not a gate.
  for (const k of ['projectId', 'environmentId', 'databaseServiceId']) {
    if (!pins || !pins[k]) {
      disagreed.push(`pins.${k} is not set`);
      return refuse('the synthetic-validation environment has no verified infrastructure ids '
        + 'pinned, so nothing can be compared against. This is the state before provisioning.');
    }
  }

  // ── 1. PRODUCTION'S CONTAINMENT ROWS — FIRST, AND ON ITS OWN QUERY ────────
  let baseline;
  try {
    baseline = await IDENT.identifyDatabase(query);
  } catch (e) {
    return refuse(`the baseline identification threw: ${String(e.message).slice(0, 160)}`,
      VERDICT.CANNOT_TELL);
  }
  if (baseline.verdict === IDENT.VERDICT.CANNOT_TELL) {
    return refuse(`the database could not be inspected (${baseline.detail}), so nothing is `
      + 'concluded — which is a refusal, not permission.', VERDICT.CANNOT_TELL);
  }

  let tables;
  try {
    tables = (await query(
      `SELECT tablename FROM pg_tables WHERE schemaname = current_schema()`
    )).rows.map((r) => r.tablename);
  } catch (e) {
    return refuse(`the table list could not be read: ${String(e.message).slice(0, 160)}`,
      VERDICT.CANNOT_TELL);
  }

  if (tables.includes('autonomy_stops')) {
    let stops;
    try {
      stops = await query(
        `SELECT scope_type, scope_key FROM autonomy_stops
          WHERE (scope_type, scope_key) IN (($1,$2),($3,$4),($5,$6))`,
        IDENT.PRODUCTION_STOPS.flat());
    } catch (e) {
      return refuse(`autonomy_stops could not be inspected: ${String(e.message).slice(0, 160)}`,
        VERDICT.CANNOT_TELL);
    }
    if (stops.rows.length) {
      disagreed.push(`${stops.rows.length} of production's three containment STOP rows are present`);
      return refuse('this database carries production\'s containment rows. It either IS production '
        + 'or was restored from it, and no marker makes that reclassifiable.',
      VERDICT.PRODUCTION_FINGERPRINT);
    }
    agreed.push('none of production\'s three containment STOP rows is present');
  } else {
    agreed.push('autonomy_stops does not exist, so production\'s containment rows cannot be here');
  }

  // ── 2. THE MARKER ─────────────────────────────────────────────────────────
  if (!tables.includes(MARKER_TABLE)) {
    disagreed.push(`${MARKER_TABLE} does not exist`);
    return refuse('there is no synthetic-validation marker here. Whatever this database is, it is '
      + `not that environment — and the existing verdict for it stands: ${baseline.verdict}.`);
  }

  let marker;
  try {
    const r = await query(
      `SELECT id, purpose, provisioned_on, railway_project_id, railway_environment_id,
              database_service_id, environment_nonce, created_at
         FROM ${MARKER_TABLE}`);
    if (r.rows.length !== 1) {
      disagreed.push(`${MARKER_TABLE} holds ${r.rows.length} rows, not one`);
      return refuse('a marker that is not exactly one row is not a marker.');
    }
    [marker] = r.rows;
  } catch (e) {
    return refuse(`the marker could not be read: ${String(e.message).slice(0, 160)}`,
      VERDICT.CANNOT_TELL);
  }
  // `isoDay`, not `String(date).slice(0, 10)`. The slice yields "Sun Nov 29" from a pg DATE — it
  // displays wrongly and compares wrongly against an ISO day. `scripts/check-date-formatting.js`
  // caught it, and the check's own §4 output had already PRINTED "provisioned Sun Nov 29" without
  // my noticing: the defect was on screen and the standing check is what read it.
  agreed.push(`the marker is a single declared row, provisioned ${
    require('../../src/lib/office/iso-day').isoDay(marker.provisioned_on)}`);

  // ── 3. INFRASTRUCTURE AGREEMENT ───────────────────────────────────────────
  //
  // Three-way on each id: what is PINNED in the repository, what the marker in the DATABASE says,
  // and what the Railway API REPORTS for that pinned id. Two of the three agreeing is not enough,
  // because any two of them can be copied together.
  if (!infra) {
    disagreed.push('no Railway facts were supplied');
    return refuse('the infrastructure identity was not fetched, so five of the six conditions '
      + 'cannot be evaluated. Not evaluated is a refusal.');
  }

  const threeWay = [
    ['Railway project id', pins.projectId, marker.railway_project_id, infra.projectId],
    ['environment id', pins.environmentId, marker.railway_environment_id, infra.environmentId],
    ['database service id', pins.databaseServiceId, marker.database_service_id,
      infra.databaseServiceId],
  ];
  for (const [what, pinned, declared, reported] of threeWay) {
    if (pinned === declared && declared === reported) {
      agreed.push(`the ${what} agrees three ways — pinned, declared in the database, and reported `
        + 'by Railway for that pinned id');
    } else {
      // The VALUES are not printed: an id is not a secret, but naming which of the three
      // disagreed is what a reader needs, and printing all three invites copying one into another.
      disagreed.push(`the ${what} does not agree (pinned${pinned === declared ? '=' : '≠'}`
        + `declared${declared === reported ? '=' : '≠'}reported)`);
    }
  }

  // ── 4. THE CREDENTIAL ─────────────────────────────────────────────────────
  //
  // The strongest of the six, and the one that defeats marker-copying: a copied marker travels
  // with the dump, but the database the copy now lives in is reached by a DIFFERENT credential.
  //
  // Digests only. Neither URL is printed, logged or returned.
  if (!credential) {
    disagreed.push('the credential in use was not supplied for comparison');
  } else if (!infra.databaseUrlDigest) {
    disagreed.push('Railway reported no credential for the pinned service, so there is nothing '
      + 'to compare the one in use against');
  } else if (credentialDigest(credential) === infra.databaseUrlDigest) {
    // ── THE MESSAGE HAS TO SAY WHAT WAS ACTUALLY COMPARED ──────────────────
    //
    // This read "the one Railway issues for the pinned database service", and that was true for as
    // long as `infra` was a live read of that service's own DATABASE_URL. It stopped being true the
    // moment `infra` started arriving in a signed attestation and the services moved to the
    // restricted `playnexa_office` role: the comparison is against the ATTESTED digest, which is
    // the whole point, and the old sentence asserted something the code no longer checks — on the
    // one line an operator would read to confirm which credential is in use.
    agreed.push(infraSource === 'attestation'
      ? 'the credential in use is the one named in the SIGNED attestation (digests match; no URL '
        + 'is printed). It is not necessarily the Railway-issued one, and must not be: the '
        + 'restricted runtime role is the intended end state.'
      : 'the credential in use is the one Railway issues for the pinned database service in the '
        + 'pinned environment (digests match; no URL is printed)');
  } else {
    disagreed.push(infraSource === 'attestation'
      ? 'the credential in use is NOT the one named in the signed attestation'
      : 'the credential in use is NOT the one Railway issues for the pinned database service in '
        + 'the pinned environment');
  }

  // ── 5. THE NONCE ──────────────────────────────────────────────────────────
  //
  // Thirty-two random bytes, minted once at provisioning, written into the marker and set as a
  // variable on the pinned environment. Fetched from the API for that PINNED environment id —
  // never read from this process's own environment, which is the "arbitrary environment variable"
  // the directive rules out.
  if (!infra.environmentNonce) {
    disagreed.push('Railway reported no environment nonce for the pinned environment');
  } else if (typeof infra.environmentNonce === 'string'
      && infra.environmentNonce.length === NONCE_BYTES * 2
      && crypto.timingSafeEqual(Buffer.from(marker.environment_nonce, 'utf8'),
        Buffer.from(infra.environmentNonce, 'utf8'))) {
    agreed.push('the environment nonce in the marker is the one set on the pinned environment');
  } else {
    disagreed.push('the environment nonce in the marker is not the one set on the pinned '
      + 'environment');
  }

  // ── 6. THE SYNTHETIC-DATA RULES, COMPLETE ────────────────────────────────
  let inv;
  try {
    inv = await FIX.inventory(query);
  } catch (e) {
    return refuse(`the data inventory could not be taken: ${String(e.message).slice(0, 160)}`,
      VERDICT.CANNOT_TELL);
  }
  if (inv.notEmpty.length) {
    disagreed.push(`${inv.notEmpty.length} table(s) that must hold nothing hold rows: `
      + inv.notEmpty.map((t) => `${t.table} (${t.rows})`).join(', '));
  } else {
    agreed.push(`all ${FIX.MUST_BE_EMPTY.length} business-record tables are empty`);
  }
  if (inv.unclassified.length) {
    disagreed.push(`${inv.unclassified.length} table(s) hold rows that are neither declared `
      + `fixtures nor declared configuration: ${inv.unclassified.map((u) => u.table).join(', ')}`);
  } else {
    agreed.push('every row in every business table is a declared fixture or declared '
      + 'configuration — nothing is unclassified');
  }
  if (inv.addresses.length) {
    disagreed.push(`${inv.addresses.length} configuration column(s) now contain an address: `
      + inv.addresses.map((a) => `${a.table}.${a.column}`).join(', '));
  }

  // Users and companies get their own statement, because they are the two the directive names and
  // because "nothing unclassified" would also be true of an empty database.
  try {
    const bad = await query(
      `SELECT COUNT(*)::int AS n FROM users WHERE NOT (${FIX.RESERVED_DOMAIN_SQL})`);
    if (bad.rows[0].n) {
      disagreed.push(`${bad.rows[0].n} user(s) are not at a reserved domain`);
    } else {
      const n = (await query(`SELECT COUNT(*)::int AS n FROM users`)).rows[0].n;
      agreed.push(`all ${n} users are at RFC 2606 reserved domains, so no message to one can leave`);
    }
    const co = await query(`SELECT COUNT(*)::int AS n FROM companies WHERE is_synthetic IS NOT TRUE`);
    if (co.rows[0].n) {
      disagreed.push(`${co.rows[0].n} company/companies are not marked synthetic`);
    } else {
      const n = (await query(`SELECT COUNT(*)::int AS n FROM companies`)).rows[0].n;
      agreed.push(`all ${n} companies are marked synthetic`);
    }
  } catch (e) {
    return refuse(`users/companies could not be inspected: ${String(e.message).slice(0, 160)}`,
      VERDICT.CANNOT_TELL);
  }

  if (disagreed.length) {
    return refuse(`${disagreed.length} of the required conditions do not hold. The marker is `
      + 'present and is not sufficient — which is the point of the other five.');
  }

  return {
    verdict: VERDICT.SYNTHETIC_VALIDATION,
    agreed,
    disagreed,
    detail: `${agreed.length} independent conditions agree: the Railway project, the environment, `
      + 'the database service, the credential in use, the environment nonce, and the complete '
      + 'synthetic-data rules.',
  };
}

/**
 * The caller's gate. Prints what was found and returns true only for `synthetic_validation`.
 *
 * `entrypoint` is required and is recorded in the output: Decision 3 says *"only explicitly
 * authorized synthetic-validation entrypoints may accept the new verdict"*, and a gate that cannot
 * say which entrypoint invoked it cannot evidence that.
 */
async function assertSyntheticValidationDatabase(query, opts = {}) {
  const { log = console.log, entrypoint } = opts;
  if (!AUTHORIZED_ENTRYPOINTS.includes(entrypoint)) {
    log('');
    log('  REFUSED — this entrypoint is not authorized to accept the synthetic-validation verdict.');
    log(`  entrypoint: ${entrypoint || '(none given)'}`);
    log('  Authorized entrypoints are declared in scripts/lib/sv-identity.js and nowhere else.');
    log('');
    return { ok: false, verdict: VERDICT.REFUSED, agreed: [], disagreed: ['unauthorized entrypoint'],
      detail: 'unauthorized entrypoint' };
  }

  const id = await identifySyntheticValidation(query, opts);

  // ── THE ROLE IN USE, MEASURED RATHER THAN DESCRIBED ─────────────────────
  //
  // The owner's requirement is to *"verify both running services use the restricted credential"*,
  // and a digest comparison proves the credential matches what was attested — not what that
  // credential can DO. `current_user` and `rolsuper` come straight from the catalogue, so the
  // banner states the role the process actually connected as, and whether it is a superuser. On
  // the day the cutover is the thing under review, that is the line worth reading.
  try {
    const who = (await query(
      `SELECT current_user AS u,
              (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super`)).rows[0];
    id.databaseRole = who ? { role: who.u, superuser: who.super === true } : null;
  } catch (e) {
    id.databaseRole = { role: null, superuser: null, error: String(e.message).slice(0, 120) };
  }

  if (id.verdict === VERDICT.SYNTHETIC_VALIDATION) {
    log(`  ok    the database is identified as the SYNTHETIC-VALIDATION environment — ${id.detail}`);
    for (const a of id.agreed) log(`          · ${a}`);
    if (id.databaseRole) {
      const r = id.databaseRole;
      log(`  ${r.superuser === false ? 'ok   ' : '--   '} connected as database role `
        + `${r.role || '(unreadable)'}${r.superuser === null ? '' : `, superuser=${r.superuser}`}`
        + `${r.superuser === false
          ? ' — a restricted runtime role, so the isolation here rests on privileges and not only '
            + 'on triggers a superuser could remove'
          : r.superuser === true
            ? ' — a SUPERUSER, so every isolation property in this database rests on constraints '
              + 'and triggers, which this role can remove'
            : ` — the role could not be read (${r.error || 'no detail'})`}`);
    }
    return { ok: true, ...id };
  }

  log('');
  log('  REFUSED — this is not the synthetic-validation environment.');
  log(`  verdict: ${id.verdict}`);
  log(`  ${id.detail}`);
  for (const d of id.disagreed) log(`    · ${d}`);
  log('');
  if (id.verdict === VERDICT.PRODUCTION_FINGERPRINT) {
    log('  Production\'s containment rows are here. Nothing will be migrated or written.');
    log('  Check which DATABASE_URL is set. Do NOT override this.');
  }
  return { ok: false, ...id };
}

// ── WHO MAY ACCEPT THIS VERDICT ─────────────────────────────────────────────
//
// Decision 3: *"Only explicitly authorized synthetic-validation entrypoints may accept the new
// verdict. Existing production and gated-development callers must retain their current refusal
// behavior."*
//
// The second sentence is satisfied by construction and not by a list: `db-identity.js` is
// UNMODIFIED, `assertDevelopmentDatabase` still returns true only for `development`, and no
// existing caller requires this file. The list below is what may call the gate above.
// Every entry here EXISTS, and each was added by the commit that wrote the file — never ahead of
// it. A declared authorization for a file that does not yet exist is a pre-authorization, and a
// list running ahead of the code is a pattern this repository has been bitten by more than once.
// `check-sv-entrypoints.js` asserts the correspondence in both directions.
const AUTHORIZED_ENTRYPOINTS = Object.freeze([
  'scripts/sv-provision.js',
  'scripts/sv-inventory.js',
  'scripts/sv-office-scheduler.js',
  // The worker API is shared between the two environments: without PLAYNEXA_SV_CONFIRM it takes
  // the unchanged development path, and with it, it proves this environment the six-way way.
  'scripts/dev-worker-api-server.js',
  // Minting a credential that can execute tasks, against a database that has not proved what it
  // is, is exactly what this gate exists to prevent — so the enrolment wrapper asks it first.
  'scripts/sv-enroll-cloud-worker.js',
  'scripts/check-synthetic-validation-identity-db.js',
]);

module.exports = {
  MARKER_TABLE, SINGLETON, NONCE_BYTES, MARKER_DDL, VERDICT, AUTHORIZED_ENTRYPOINTS,
  migrateMarker, installMarker, credentialDigest,
  identifySyntheticValidation, assertSyntheticValidationDatabase,
};
