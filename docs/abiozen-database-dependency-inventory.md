# The Abiozen/storefront production database — complete dependency inventory

**Owner directive 2026-12-05 item 5.** Read-only. No credential was read, printed, or changed.

> *"Counting direct `ABIOZEN_DATABASE_URL` reads alone does not establish the complete dependency
> inventory."*

That is correct, and my previous count was wrong twice over. On 2026-12-03 the record said "at least
seven consumers across three services". I re-counted and reported **eleven**, by counting every file
containing the string — including `src/lib/catalogue/abiozen-bridge.js:29`, whose comment says
*"`ABIOZEN_DATABASE_URL` is not read here and must not be."* I counted a file documenting its refusal
as a consumer. I then corrected to **five**, by counting `process.env` reads in this repository.

**Five was also wrong, for the opposite reason.** It measured one repository and one variable name.
The database has four names and consumers in two repositories.

---

## 1. One database, FOUR variable names

| Name | Where it is read | Note |
|---|---|---|
| `ABIOZEN_DATABASE_URL` | playbookos (4 files, below) · `abiozen/abiozen/settings.py:448` | **First choice** in settings.py |
| `DATABASE_URL` | `settings.py:448` fallback · AROS FastAPI `backend/app/database.py:43` via `settings.DATABASE_URL` | In playbookos this name means a **different** database |
| `DATABASE_PUBLIC_URL` | AROS `backend/run_migration.py:11` · `backend/scripts/capability_card_test.py:31` · `backend/tests/test_health_db_readiness.py:49` · two runbooks | The **public-proxy** route |
| `PROD_PGURL` | `abiozen/ops/dr/backup_db.sh:26` | Required; its header says *"NEVER rely on `$DATABASE_URL`"* |

### ⚠️ 1a. The priority order in `settings.py` is a rotation hazard

```py
_db_url = os.getenv("ABIOZEN_DATABASE_URL") or os.getenv("DATABASE_URL")
```

The storefront accepts the credential under **either** name, and `ABIOZEN_DATABASE_URL` **wins**. So
if both are set on that service and the rotation updates only `DATABASE_URL`, the service keeps
using the stale value and **nothing reports it** — it simply carries on connecting with the old
password until that password is actually revoked, and then fails.

**Before rotating, establish which of the two is set on the storefront service.** If both are, remove
one first. This is a configuration fact I cannot read.

### ⚠️ 1b. `DATABASE_URL` means different databases in different services

In playbookos it is PlaybookOS's own database. In the AROS backend and the storefront it is the
Abiozen database. A rotation runbook that says "update `DATABASE_URL`" is ambiguous across services,
and the ambiguity resolves differently depending on which service the reader is looking at.

### ⚠️ 1c. `run_migration.py` PREFERS the public proxy

```py
DATABASE_URL = os.environ.get("DATABASE_PUBLIC_URL") or os.environ.get("DATABASE_URL")
```

A migration runner whose **first** choice is the public internet rather than the private network.
Relevant to the standing instruction not to reopen the public proxy without authorization: while the
proxy is closed this falls back to the private URL, and while it is open, migrations run across it.

### ⚠️ 1d. A readiness TEST falls back to the public production URL

`backend/tests/test_health_db_readiness.py:49`:

```py
TEST_DB_URL = os.environ.get("TEST_DATABASE_URL") or os.environ.get("DATABASE_PUBLIC_URL")
```

With `TEST_DATABASE_URL` unset and `DATABASE_PUBLIC_URL` set, that test runs against **production**
over the public proxy. Nothing in the fallback says so.

---

## 2. The four playbookos readers, and when a missed rotation would surface

| File | Reached by |
|---|---|
| `src/lib/algolia-sync.js` | cron `weekly-mon-8utc-growth-agent/algolia-sync` |
| `src/lib/agents/seo-agent.js` | cron `weekly-mon-8utc-seo-agent` (`server.js:519`) |
| `scripts/api-catalogue-source-audit.js` | operator-run audit |
| `scripts/sku-listing-audit.js` | operator-run audit |

**Both runtime consumers are WEEKLY, Monday 08:00 UTC.** A rotation that misses them does not fail at
deploy time and does not fail on a user request — it fails in a cron, up to **seven days** later, and
is visible only if the cron-alert channel is working. Plan the rotation so these are verified
deliberately rather than discovered on a Monday.

---

## 3. What is NOT a consumer, checked rather than assumed

- **CI holds no production credential.** `.github/workflows/tests.yml` (3 jobs) and
  `abiozen/.github/workflows/ci-contract-tests.yml` all use a local throwaway Postgres
  (`postgresql://abiozen:abiozen@localhost:5432/...`).
- **`src/lib/catalogue/abiozen-bridge.js`** does not read it, and says so in a comment. This is the
  file my "eleven" miscount included.
- **`abiozen/ops/dr/restore_drill.sh`** needs no credential — it restores a dump into a throwaway
  cluster it starts itself.
- **`abz-backup-freshness-monitor.sh`** reads **S3**, not the database. It needs AWS credentials.

---

## 4. ⚠️ A backup-monitoring gap, found while inventorying the backup service

`ops/dr/backup_db.sh` encrypts its dump with **whichever recipient variable is set**:

- `BACKUP_AGE_RECIPIENT` → writes `*.dump.age`
- `BACKUP_GPG_RECIPIENT` → writes `*.dump.gpg`

`ops/monitors/abz-backup-freshness-monitor.sh` counts **only** `.dump.age`:

```sh
--query "sort_by(Contents[?ends_with(Key, '.dump.age')], &LastModified)[-1].LastModified"
```

**So if the backup runner is configured with `BACKUP_GPG_RECIPIENT`, backups succeed and the
freshness monitor reports "no prod/*.dump.age backup object found" forever.** It fails closed, so the
direction is safe — it alerts rather than going quiet. But a monitor that alerts every day while
backups are in fact fine is a monitor that gets muted, and a muted monitor is silent on the day it
matters.

**Owner action:** state which recipient variable is set on the backup runner. If it is the gpg one,
either switch to age or widen the monitor's pattern. This bears directly on the production-release
precondition *"confirm backup freshness before releasing"* — the monitor's verdict cannot currently
be trusted in one of the two supported configurations.

---

## 5. Rotation and public-proxy state — what I can and cannot establish

**Rotation: NOT VERIFIABLE FROM HERE.** It is a Railway variable value. I have no authorized Railway
access, and I would not read a credential's value even with it. Only you can confirm whether
`DATABASE_URL` and the Abiozen credential have been rotated.

**Public proxy: NOT VERIFIABLE FROM HERE, AND NOW PROVEN SO RATHER THAN ASSERTED.** My earlier note
said "containment inconclusive — my egress, not a finding". Measured:

| Target | Result |
|---|---|
| `1.1.1.1:53` (DNS over TCP — open on virtually every network) | **ECONNREFUSED** |
| `1.1.1.1:443` | **CONNECTED** |
| `1.1.1.1:5432` | ECONNREFUSED |

This sandbox reaches **443 only**. A refusal on 5432 therefore measures my own egress policy and says
nothing whatever about any host. **Any claim that the production proxy is closed, based on a probe
from this environment, would be reading my network for Railway's.** `1.1.1.1:53` is a usable
reference port for anyone re-testing this later.

---

## 6. The isolation audit could not see three of the four names

`scripts/audit-environment-isolation.js` iterates its own `CREDENTIALS` array, so **a variable absent
from that array is never checked and never mentioned.** Its PASS means "none of the names I know are
present", not "no cross-environment reach exists" — a known-names checklist standing in for the
property.

`DATABASE_PUBLIC_URL` and `PROD_PGURL` have been added, with the limitation of the list now stated in
the file itself. `DATABASE_URL` is deliberately **not** added: every environment legitimately has its
own, so its presence is not a finding and flagging it would make the audit useless.

**If this newly fails a non-production environment, the finding is real and belongs to the
environment, not to the list.** Neither added name is routine on an application service — Railway
injects `DATABASE_PUBLIC_URL` on the *database* service, so its presence on an app service means
somebody added a public route, and `PROD_PGURL` is production by its own definition.

**A better check exists and is deliberately not built here:** compare the *host* of
`DATABASE_PUBLIC_URL` with the host of `DATABASE_URL` and flag only when they differ. That tests the
property — reach to a database other than this environment's — rather than the name, and it does so
without printing a value. It is recorded rather than built because it is new behaviour in a release
that is meant to be freezing, and because it would newly fail environments nobody has looked at yet.

---

## 7. Rotation order, from the above

1. Establish which name(s) are set on the storefront service (**§1a** — the stale-value-wins trap).
2. Establish whether `DATABASE_PUBLIC_URL` is set anywhere, and on which service (**§1c**, **§1d**).
3. Rotate, then update **all** names that resolve to this database: `ABIOZEN_DATABASE_URL`,
   `DATABASE_URL` on the storefront and AROS services, `DATABASE_PUBLIC_URL` if present, `PROD_PGURL`
   on the backup runner.
4. Verify the two **weekly Monday 08:00 UTC** playbookos crons deliberately (**§2**) rather than
   waiting a week.
5. Take a backup and confirm the freshness monitor actually sees it (**§4**).
6. Re-run `node scripts/audit-environment-isolation.js` on each environment and **read the exit
   code**.
