
## Verifying `BASE_URL` in production without exposing other variables

**Do not open the Railway Variables page or run a bare `railway variables`.** Both list every secret. Run one of these instead. Each prints `BASE_URL` and nothing else.

**Before PR #2 is merged.** The verify script isn't deployed yet.

```sh
railway ssh --service playbookos 'printenv BASE_URL'
echo $?            # 0 = set (value printed); 1 = unset
```

`--service playbookos` is required. A bare `railway ssh` opens the Postgres container. See `CLAUDE.md`.

**After PR #2 is merged.**

```sh
railway ssh --service playbookos 'node /app/scripts/verify-base-url.js'
echo $?            # 0 = BASE_URL is an https origin; 1 = unset or wrong
```

How to read the result:

- **Unset.** Six email templates currently fall back to `http://localhost:3000`:
  - `briefing-agent.js:276`
  - `revenue-agent.js:227` and `:290`
  - `seo-agent.js:104`
  - `jobs.js:37` and `:146`
  
  Setting `BASE_URL=https://app.playnexa.ai` is a production variable change. It needs the owner's explicit approval, and it triggers a redeploy.
- **`https://app.playnexa.ai`.** Correct for now. Change it to `https://one.playnexa.ai` only at the DNS cutover step.
- **Anything else.** Record the value and decide before the cutover.
