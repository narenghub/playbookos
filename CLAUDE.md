# Working in this repo

## Release discipline — read the exit code, not the output

On 2026-09-30 production was down for hours. A syntax error in an inline `<script>` in
`public/index.html` meant the SPA rendered nothing: no nav, no pages, no data. `/health` returned 200
with `db: connected` the whole time and the container logs were **empty**, because a client-side parse
error leaves no server trace. Every monitor was green.

The checker that catches it already existed. It was run as `node spa-check.js | tail -1` — block 1 said
`Unexpected identifier 'outreachPage'`, block 6 said `OK`, and `tail -1` showed the `OK`. Later the same
day a commit went out with nine failing tests, because the suite and `git push` were one `&&` chain and
again only the last line was read.

**The rule, in order:**

1. **A checker's verdict is its exit status.** Every script under `scripts/` that verifies something exits
   non-zero on failure. Read `$?`. A multi-line report is diagnostics; the exit code is the answer.
2. **Never pipe a verification through `head`, `tail`, or `grep` and treat what you see as the result.**
   If you must filter output, run the command again bare, or check `${PIPESTATUS[0]}`.
3. **Never chain a verification and a push in one command.** No `test && push`, no `preflight && push`.
   The push is a separate decision, made after reading the result.

```sh
scripts/preflight.sh          # suite + SPA parse + nav parity. exit 0 = safe to push
echo $?                       # read it
git push                      # separate command, separate decision
scripts/smoke-deployed.sh     # separate command: is the APPLICATION alive, not just the server
echo $?
```

## The two checks that exist because of that outage

- **`scripts/check-spa-parse.js`** — parses every inline script in `public/index.html` and asserts the
  app's entry points are present (`API`, the load listener, `checkAuth`, `buildNav`, `pages`). Takes
  `--url` to check the **deployed** page, which a unit test cannot reach. Exit 1 on any failure.
  Mirrored as `src/lib/spa-parses.test.js` so it also runs on every commit.
- **`scripts/smoke-deployed.sh`** — waits for the expected commit (`wait-for-deploy.sh`), then checks
  `/health`, then parses the deployed page, then confirms `/api/auth/me` 401s anonymously. **`/health`
  proves the server is alive; this proves the application is.**

## Deploys

⚠️ **`main` IS NOT THE PRODUCTION BRANCH, AND HAS NOT BEEN SINCE 2026-12-05.** This section used to
say "Push to `main` auto-deploys on Railway." That is false, and it is dangerous in both directions:
a push to `main` deploys **nothing**, and anyone reviewing `main` is reading code that is **172
commits behind production**.

Measured 2026-12-09:

| | |
|---|---|
| Production branch | **`release/rc-2026-12-06-reconciled`** (`release/estatenex-on-rc-2026-12-06` shares the tip) |
| Deployed commit | `bd84506c` — *refactor(estatenex): keep the scheduled cycle inside EstateNex*, 2026-12-08 20:21 CST |
| `origin/main` tip | `89f7f0e`, 2026-12-05 20:33 CST |
| Divergence | production **+172** commits ahead of `main`, **0** behind |

**Do not merge those 172 commits into `main` without a coordinated reconciliation and release
review** (founder directive, 2026-12-09). `main` being stale is a known state, not a bug to tidy up
unilaterally.

**Release ownership is centralized.** Several uncoordinated deploys landed on 2026-12-08 from
different sessions. Confirm with the release owner before pushing anything that deploys, and note
that a doc-only push to the release branch still triggers a production rebuild — branch off it and
let the owner merge instead.

### Verify your checkout against production BEFORE reporting a defect

This is not optional, and it is cheap:

```sh
curl -s https://one.playnexa.ai/health        # the deployed commit, authoritative
git fetch --all --quiet
git log -1 --format=%H origin/release/rc-2026-12-06-reconciled
git show <deployed-sha>:path/to/file          # read what is ACTUALLY running
```

On 2026-12-09 a session read `src/lib/connectors/sam-sgs.js` from a checkout 172 commits stale,
found no PSC filtering, and reported it as a production gap. The deployed connector already had
`DEFAULT_PSC = ['6810','6850','6640','6550']`, `FILTER_PARAMS = ['naics','psc']`, and a documented
note that `psc` works while `pscCode` is silently ignored. The "finding" was an artifact of the
checkout, and acting on it would have reimplemented shipped work. **A clone is not a measurement of
production. `git show <deployed-sha>:<file>` is.**

Note also that `git ls-remote`/`git log` on a **shallow** clone will report commits and files as
absent when they exist — the same session concluded the monitor source "was never committed" for
exactly that reason. Run `git fetch --all` and check `.git/shallow` before concluding anything is
missing.

`/health` returns the deployed commit (`RAILWAY_GIT_COMMIT_SHA`), so `scripts/wait-for-deploy.sh
[sha]` is exact — do not use uptime as a readiness signal, because the container from the *previous*
deploy also has a low uptime.

## public/index.html

One file, several inline `<script>` blocks, no build step. It is the whole front end.

- **Never** do a multi-occurrence `str.replace` on it. Anchor every edit uniquely.
- A function used by an inline `onclick` must be reachable from the global scope. Annex B hoists a plain
  `function` out of a block but **not** an `async function` — assign those as `window.name = async
  function name(...)`. A block-scoped async handler throws `ReferenceError` on click and does nothing
  visible.
- `const pages = { ... }` is an object literal. Declare page functions **before** it and attach with
  `pages['x'] = fn`. A `function` declaration inside the literal is a syntax error that kills the app.

## Verifying against production

`railway ssh --service playbookos 'node /app/scripts/<name>.js'`.

**`--service` IS NOT OPTIONAL.** This line used to omit it. The CLI's linked service in this project
is **Postgres**, so a bare `railway ssh` opens a shell in the database container — where there is no
`node` and no `/app`, and the error is `node: command not found`. That reads as a broken deploy and
is nothing of the kind. On 2026-11-10 it cost a round of debugging before the PATH
(`/usr/lib/postgresql/18/bin`, no `/app`) gave it away. Use the absolute script path too: the
`verify-*` scripts resolve `require('../src/lib/...')` relative to themselves.

The live `verify-*.js` scripts are self-cleaning: they create
fixtures, assert, delete in a `finally`, and report leaks. They all exit non-zero on failure.

## Verification cleanup — delete only what you created, by id

These scripts run against **production**. Their cleanup is the most dangerous code in the repo, because
it is the part nobody reads.

1. **A verification script may only touch rows it created, by explicit id.** Never by timestamp, never
   by pattern, never by "recent". Record each id as you insert it and delete exactly those. This covers
   **writes as well as deletes**: build a fixture and act on that, never on a real account.

2. **Never assert a table is empty.** Assert *"my fixtures are gone"*.

3. **"It will be refused anyway" is a prediction, not a safeguard.** If a script writes somewhere real
   to prove the write is refused, then the one run where the guard does not fire is the run that mutates
   production — and that is exactly the run you will not be expecting.

```js
// NO — deletes a deal somebody just closed
await query(`DELETE FROM sitenex_deals WHERE created_at > NOW() - INTERVAL '10 minutes'`);
const n = (await query(`SELECT COUNT(*)::int n FROM sitenex_deals`)).rows[0].n;
if (n) fail++;                      // "the table is empty" — true only until the product is used

// YES — record what you made, remove exactly that, check only that
if (res.deal) dealIds.push(res.deal.id);
for (const id of dealIds) await query(`DELETE FROM sitenex_deals WHERE id = $1`, [id]);
const mine = (await query(`SELECT COUNT(*)::int n FROM sitenex_deals WHERE id = ANY($1)`, [dealIds])).rows[0].n;
if (mine) fail++;
```

**Why both halves matter.** On 2026-09-30 `verify-outreach-ui-live.js` cleaned up with that ten-minute
`DELETE`. Nothing of value was lost only because no real deals existed yet. It also silently swept a
leak in `verify-outreach-live.js` — which marked a prospect `won`, creating a deal by design, and never
cleaned it up — so one bug hid the other for as long as both were wrong.

Both scripts also asserted their tables end up empty. **That is a statement which becomes false the
moment the product is used**, and when it starts failing the obvious fix is to widen the `DELETE`. A
test that pressures the next person toward a more destructive cleanup is worse than no test. Where a
count has to be compared, compare a **delta** against what was already there, not an absolute.

**And the third rule, which cost more than the other two.** `verify-product-revocation-live.js` checked
"a super admin cannot narrow themselves" by PUTting a narrower product set onto **the live super admin**,
relying on the expected 403 to make it harmless. On 2026-09-30 it returned 200 and the write landed: the
account's 7 `user_products` rows had been deliberately removed the day before, so setting one product
*removed* nothing, which is a widening, which the guard allows by design. The guard was intact; the
script's expectation had encoded account state that a human had since changed. Nothing was lost only
because the `super_admin` role bypass makes those rows irrelevant to access.

Guards get verified against **fixtures you create**, including fixture privileged accounts. An
expectation built from live account state goes stale the moment somebody changes that account, and the
script finds out by writing.
