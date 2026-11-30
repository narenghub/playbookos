// ── IS THIS ARTIFACT THE ONE THAT WAS VERIFIED? ─────────────────────────────
//
// Owner directive 2026-11-29 (second): *"Use the verified clean schema and reviewed configuration
// artifact prepared from disposable infrastructure."*
//
// `sv-build-schema-artifact.js` produces the artifact and writes a manifest saying whether it
// passed. This decides whether the thing on disk now is still that artifact. It is a separate
// module, and not three paragraphs inside `sv-provision.js`, for a reason I learned the hard way
// earlier in the same session: those checks sat behind an unrelated refusal that fired first, so
// they could not be exercised at all before provisioning — and a guard whose order means it never
// runs is a guard nobody has tested. Here they are reachable, and
// `check-synthetic-validation-identity-db.js` exercises every one of them against real files.
//
// Read-only. Touches no database and no network.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FILES = Object.freeze({
  manifest: 'MANIFEST.json',
  schema: 'schema.sql',
  configuration: 'configuration.json',
});

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// ── THE APPROVAL RECORD, AND WHY THE MANIFEST IS NOT ENOUGH ─────────────────
//
// Owner directive 2026-11-29 (third), point 2: *"Bind the schema and configuration artifact digests
// to the reviewed source commit through an independently trusted approval record. A rewritten
// artifact and rewritten manifest must not be accepted merely because their digests agree."*
//
// That is the exact hole I reported in my own gate: rewrite `schema.sql`, recompute the digest,
// write it into `MANIFEST.json`, and the two agree. A self-consistent artifact is self-consistent
// whoever wrote it, so a manifest sitting beside the files it describes can only prove they have
// not drifted from EACH OTHER — never that anybody reviewed them.
//
// So the digests are pinned in a file that is COMMITTED TO GIT, outside the artifact and outside
// anything the artifact's author controls at provisioning time. The trust root is the repository's
// history: changing the approved digest requires a commit, which is a diff, a review and a full
// preflight run. An attacker who can rewrite the artifact on disk still cannot rewrite the commit
// that approved it.
//
// `builtFromCommit` is checked to be a REAL commit reachable from HEAD, which is the "reviewed
// source commit" half — a record naming a commit nobody has ever seen approves nothing.
const APPROVAL_PATH = 'docs/office/sv-artifact-approval.json';

/**
 * @returns {{ok: boolean, reason: string|null, manifest: object|null, paths: object}}
 *
 * `ok: false` always carries a reason naming which condition failed. Nothing throws for an
 * ordinary failure — an artifact that cannot be read is a refusal, not an exception for a caller
 * to decide about.
 *
 * `approval` is the parsed committed approval record. Omitting it is allowed ONLY for the build
 * script's own self-check, which runs before any record can exist; every provisioning path passes
 * it, and `requireApproval: true` makes its absence a refusal rather than a silent downgrade.
 */
function verifyArtifact(dir, {
  declaredConfigurationTables = null, approval = null, requireApproval = false,
} = {}) {
  const paths = {
    manifest: path.join(dir || '', FILES.manifest),
    schema: path.join(dir || '', FILES.schema),
    configuration: path.join(dir || '', FILES.configuration),
  };
  const fail = (reason) => ({ ok: false, reason, manifest: null, paths });

  if (!dir) return fail('no artifact directory was given');
  for (const [k, p] of Object.entries(paths)) {
    if (!fs.existsSync(p)) return fail(`the artifact is incomplete: ${FILES[k]} is missing`);
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(paths.manifest, 'utf8'));
  } catch (e) {
    return fail(`the manifest could not be parsed: ${String(e.message).slice(0, 120)}`);
  }

  // The manifest's own verdict first. An artifact whose build failed is marked `verified: false`
  // rather than deleted, so the failure can be inspected — which only helps if this refuses it.
  if (manifest.verified !== true) {
    return fail('the artifact\'s manifest says it is NOT verified — rebuild it and fix what failed');
  }

  // Then the digests, RE-COMPUTED rather than trusted. A manifest and the files beside it can
  // drift, and the manifest is the half somebody would edit: trusting it to describe them is the
  // same mistake as trusting `--schema-only` to mean no data.
  for (const [k, field] of [['schema', 'schemaSha256'], ['configuration', 'configurationSha256']]) {
    if (!manifest[field]) return fail(`the manifest records no ${field}`);
    if (sha256(paths[k]) !== manifest[field]) {
      return fail(`${FILES[k]} does not match the digest in its own manifest — it has been `
        + 'modified since it was verified');
    }
  }

  // And the configuration set may hold only declared tables. The caller supplies the declared
  // list, so this module needs no opinion about the schema.
  if (declaredConfigurationTables) {
    let configuration;
    try {
      configuration = JSON.parse(fs.readFileSync(paths.configuration, 'utf8'));
    } catch (e) {
      return fail(`configuration.json could not be parsed: ${String(e.message).slice(0, 120)}`);
    }
    const declared = new Set(declaredConfigurationTables);
    const stray = Object.keys(configuration).filter((t) => !declared.has(t));
    if (stray.length) {
      return fail(`configuration.json holds undeclared table(s): ${stray.join(', ')} — only `
        + 'reviewed configuration may be introduced');
    }
  }

  // ── THE COMMITTED APPROVAL RECORD ────────────────────────────────────────
  //
  // Checked LAST, so a malformed artifact is reported as malformed rather than as unapproved, and
  // checked against the FILES rather than against the manifest — the manifest has already been
  // shown to agree with the files, and the question here is whether anybody approved those bytes.
  if (requireApproval && !approval) {
    return fail(`no approval record was supplied. ${APPROVAL_PATH} is the committed record that `
      + 'binds these digests to a reviewed commit, and without it a self-consistent artifact '
      + 'would be accepted on its own word');
  }
  if (approval) {
    for (const k of ['schemaSha256', 'configurationSha256', 'builtFromCommit']) {
      if (!approval[k]) return fail(`the approval record has no ${k}`);
    }
    const schemaNow = sha256(paths.schema);
    const configNow = sha256(paths.configuration);
    if (schemaNow !== approval.schemaSha256) {
      return fail('schema.sql does not match the digest in the COMMITTED approval record. Its own '
        + 'manifest agrees with it, which is exactly the case that proves nothing: a rewritten '
        + 'artifact and a rewritten manifest are self-consistent. Rebuild from the approved commit '
        + 'or approve this artifact in a commit of its own.');
    }
    if (configNow !== approval.configurationSha256) {
      return fail('configuration.json does not match the digest in the COMMITTED approval record.');
    }
    // The manifest should agree with the record about provenance. A mismatch is not fatal on its
    // own — the digests above are what bind the bytes — but it means the record was written for a
    // different build and is worth refusing rather than explaining away.
    if (manifest.builtFromCommit && manifest.builtFromCommit !== approval.builtFromCommit) {
      return fail(`the approval record approves an artifact built from `
        + `${String(approval.builtFromCommit).slice(0, 7)}, and this one says it was built from `
        + `${String(manifest.builtFromCommit).slice(0, 7)}`);
    }
  }

  return { ok: true, reason: null, manifest, approval, paths };
}

/**
 * Read the committed approval record, and confirm the commit it names is really in this history.
 *
 * A record naming a commit nobody has ever seen approves nothing, so `git cat-file -e` is the
 * second half of "reviewed source commit". `gitRoot` is injectable so the tests can point it at a
 * fixture without needing a repository.
 *
 * ── WHERE THIS CHECK CAN AND CANNOT MEAN ANYTHING ───────────────────────────
 *
 * It fired for real on 2026-11-30, refusing a provisioning run inside Railway with *"the approval
 * record names commit 66e6c3c5236d, which is not a commit in this repository"*. The refusal was
 * correct and it exposed a gap in my reasoning rather than a tampered artifact: the deployment is
 * an uploaded TARBALL WITH NO `.git`, so there was no history to look in.
 *
 * The deeper point is that inside that container the approval record is not anchored at all. It is
 * one more uploaded file, editable by whoever assembled the upload, exactly like the artifact and
 * its manifest. "Committed" is a property of a repository, and there is no repository there.
 *
 * So the anchoring has to happen BEFORE the upload, where the repository exists — and it does:
 * `scripts/sv-verify-upload.js` runs this with the commit check enforced, against the real tree,
 * and refuses to stage an upload that fails. What the deployed run can still do honestly is
 * re-compute the DIGESTS against the record it carries, which catches an artifact that drifted
 * from its record in transit.
 *
 * `allowUnverifiedCommit` permits exactly that case, and only that case: NO REPOSITORY PRESENT. A
 * repository that exists and does not contain the commit is still a refusal — that is the forged
 * record this check was written for, and it must not become reachable by deleting `.git`. The
 * caller is told which happened through `commitVerified`, and sv-provision.js prints it, because a
 * check that silently downgrades is worse than one that is absent.
 *
 * ── AND THE FLAG ALONE IS STILL NOT ENOUGH ─────────────────────────────────
 *
 * Owner, 2026-11-29 (point 2): *"The allowUnverifiedCommit option must not become a production or
 * synthetic-validation runtime bypass. Where Git history is unavailable in the deployed artifact,
 * require independently trusted build provenance."*
 *
 * That is correct, and the version before this one did not meet it. Everything the deployed run
 * could check lived INSIDE the upload — the artifact, its manifest, the approval record — so all of
 * it moves together when the upload is reassembled. The only thing a rewritten tarball cannot
 * rewrite is state held by the PLATFORM, outside the tarball: a service's environment variables are
 * set with the project token and arrive from Railway, not from the archive.
 *
 * So `attestation` is now REQUIRED whenever the commit cannot be verified. It carries two facts
 * from outside the tree:
 *
 *   • `artifact` — the digest the deployer recorded for the tree it uploaded. The caller passes the
 *     digest this process MEASURED of its own files; the two must agree. A rewritten tree changes
 *     the measurement and not the variable, so a mismatch is the tamper signal.
 *   • `commit` — the commit the deployer labelled the service with. It must equal the one the
 *     approval record names, which is how the record's provenance survives the loss of history.
 *
 * Absent or unevaluable attestation is a REFUSAL, not a downgrade: an attestation that is skipped
 * when it is missing is the same defect as a monitor pin that passes when its field is absent, and
 * this repository has now shipped that mistake twice. `requireAttestation: false` exists only for
 * the pre-upload path, where the real commit check is enforced instead and is strictly stronger.
 */
function readApproval(gitRoot, {
  exec = null, allowUnverifiedCommit = false, attestation = null, requireAttestation = true,
} = {}) {
  const p = path.join(gitRoot, APPROVAL_PATH);
  if (!fs.existsSync(p)) {
    return { ok: false, reason: `${APPROVAL_PATH} does not exist`, approval: null };
  }
  let approval;
  try {
    approval = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {
    return { ok: false, reason: `${APPROVAL_PATH} could not be parsed: ${String(e.message).slice(0, 120)}`, approval: null };
  }
  const run = exec || ((args) => require('node:child_process')
    .execFileSync('git', args, { cwd: gitRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));

  // Is there a repository here at all? Asked BEFORE the lookup, so the two failures can never be
  // confused: "no history to look in" and "looked, and the commit is not there" are different
  // facts, and only the first may ever be tolerated.
  const hasRepo = fs.existsSync(path.join(gitRoot, '.git'));

  try {
    run(['cat-file', '-e', `${approval.builtFromCommit}^{commit}`]);
  } catch {
    if (!hasRepo) {
      if (!allowUnverifiedCommit) {
        return { ok: false, approval, commitVerified: false,
          reason: `there is no git repository at ${gitRoot}, so the commit the approval record `
            + 'names cannot be checked. Run this where the repository is, or pass '
            + 'allowUnverifiedCommit for a deployed context that is anchored before upload.' };
      }
      // ── OUT-OF-TREE PROVENANCE, OR NOTHING ──────────────────────────────
      if (requireAttestation) {
        const a = attestation || {};
        const want = String(a.expectedArtifact || '').trim();
        const measured = String(a.measuredArtifact || '').trim();
        const label = String(a.commit || '').trim();
        const named = String(approval.builtFromCommit || '').trim();

        if (!want || !measured || !label) {
          return { ok: false, approval, commitVerified: false,
            reason: 'this tree carries no git history, so the approval record is not anchored by '
              + 'anything inside it. Independently trusted provenance is required and was not '
              + `supplied: ${[!want && 'the expected artifact digest', !measured && 'a measured '
                + 'artifact digest', !label && 'the deployed commit label'].filter(Boolean).join(', ')}`
              + ' is missing. These come from the service\'s environment, which the upload cannot '
              + 'rewrite — an absent attestation is a refusal, never a downgrade.' };
        }
        if (want !== measured) {
          return { ok: false, approval, commitVerified: false,
            reason: `the artifact digest this process measured of its own files `
              + `(${measured.slice(0, 16)}…) is not the digest recorded for the uploaded tree `
              + `(${want.slice(0, 16)}…). The tree and the platform's record of it disagree, which `
              + 'is what a rewritten upload looks like.' };
        }
        if (label !== named && label.slice(0, 7) !== named.slice(0, 7)) {
          return { ok: false, approval, commitVerified: false,
            reason: `the approval record names commit ${named.slice(0, 12)} and this service is `
              + `labelled ${label.slice(0, 12)}. Without history to check against, the label is the `
              + 'only external witness to which commit was approved, and it does not agree.' };
        }
        return { ok: true, reason: null, approval, commitVerified: false, attested: true,
          note: 'the commit was not verified against history — this tree carries none — but the '
            + 'measured artifact digest matches the digest recorded for the upload, and the '
            + 'deployed commit label matches the one the approval record names. Both of those come '
            + 'from the service environment, which the upload cannot rewrite.' };
      }
      return { ok: true, reason: null, approval, commitVerified: false, attested: false,
        note: 'the commit named by the approval record was NOT verified: this tree carries no git '
          + 'history. The digests below still bind these bytes to that record; the record itself '
          + 'was anchored to the repository before this upload was staged.' };
    }
    // A repository IS present and the commit is not in it. This is the forged-record case, and
    // `allowUnverifiedCommit` deliberately does not reach it.
    return { ok: false, approval, commitVerified: false,
      reason: `the approval record names commit ${String(approval.builtFromCommit).slice(0, 12)}, `
        + 'which is not a commit in this repository. A record naming a commit nobody has seen '
        + 'approves nothing.' };
  }
  return { ok: true, reason: null, approval, commitVerified: true };
}

module.exports = { FILES, APPROVAL_PATH, verifyArtifact, readApproval, sha256 };
