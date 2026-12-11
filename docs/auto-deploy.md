# Auto-deploy on merge

Carrel deploys itself when a pull request merges to main. The mechanism is a `deploy` job in GitHub Actions, not Cloudflare Workers Builds.

## Why a GitHub Actions job and not Workers Builds

- Workers Builds cannot be gated on GitHub CI. It starts a build on every push to the production branch by itself; Cloudflare's docs describe GitHub check runs it reports back, but no setting that makes it wait for GitHub Actions or other checks. The only gate would be a branch protection rule on main (which a merge already satisfies), or running the tests again inside the Cloudflare build command. https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/ and https://developers.cloudflare.com/workers/ci-cd/builds/configuration/
- Workers Builds' automatic API token has no D1 permission (Workers Scripts, KV, R2 and Workers Routes edit only), so it needs a custom token anyway, held in Cloudflare instead of GitHub.
- A GitHub job uses `needs:` to run only after `check` passes (the typecheck, the tests with every migration applied, the migrations check and the MCP conformance suite), on main only, while the accessibility scan runs beside it (ci.yml says why), and a failed migration step fails the job visibly in the same place as the tests. Cloudflare's own GitHub Actions page documents this setup with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` secrets: https://developers.cloudflare.com/workers/ci-cd/external-cicd/github-actions/
- Cost: one scoped API token stored as a GitHub secret.

## What the job runs

The `deploy` job in `.github/workflows/ci.yml` calls devkit's shared workflow, `worker-deploy.yml` at a pinned devkit sha. Its inputs, secrets and limits are in devkit's README, "The shared deploy". It has two jobs.

`deploy`, with Carrel's guard first. The `pre-deploy` input runs `scripts/deploy.mjs --prepare`, and every step stops the run on a nonzero exit:

1. Check `CARREL_D1_DATABASE_ID`, `CARREL_KV_OAUTH_ID` and `CARREL_ALERT_EMAIL` are set and not placeholders.
2. Check the ids against the account: the D1 database named `carrel` and the one KV namespace titled `carrel-desk-oauth` (or, until Dustin renames it, its old title `carrel-oauth`) must have exactly those ids.
3. Build, with `CARREL_DEPLOY=1`, which makes `cloudflare.config.ts` take the real ids and email from those variables and turn both custom domains on. The build's own config is read back to confirm all of it.
4. `devkit-migrations drizzle --apply carrel --cf` (devkit's shared step): it applies the pending migrations that only add, after reading the D1 Time Travel bookmark, and then the database must have none pending. A drop, rename, row delete or `-- contract:` migration is refused with the command to run it by hand, so it waits for Dustin.

Then devkit's workflow runs `cf deploy --prebuilt` on the build step 3 left (the build read the commit for `DEPLOY_SHA` from `GITHUB_SHA`), with the repository's own cf. It deploys at once, with no gradual rollout, because Cloudflare does not offer one for a Worker that declares Durable Objects in `exports`.

`live gate`. It polls `https://carrel-mcp.dustinedwards.info/health`, the same `/health` the browser host serves behind Access, until its `sha` is the commit just deployed. Then it runs `scripts/verify-live.mjs`, which needs no secret and no install:

- the AI door's `/health` names the commit;
- its OAuth metadata is served with Carrel's issuer;
- its `/mcp` refuses a request with no token;
- an unknown path there is a 404;
- the browser host answers someone who has not signed in with Access (a redirect to the team's sign-in, or 401 or 403), never with Carrel.

Exit 1 is a refusal, and the step "Roll back the deploy this run shipped" puts the previous version back. Exit 3 is "could not run" and rolls nothing back. A rollback swaps code and bindings only: it is refused when D1 or KV resources changed between the versions, and it never undoes a migration. Data recovery is D1 Time Travel, by hand.

`scripts/check-deploy.mjs` and `scripts/check-verify-live.mjs` (run by `npm test`) drive both scripts against stubs and pin each refusal and the order.

Secrets set with `wrangler secret put` live in the Worker and survive deploys.

## Settings

GitHub repository, Settings, Secrets and variables, Actions:

- Secrets: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`. devkit's workflow takes these two secrets and no others.
- Variables: `CARREL_D1_DATABASE_ID` (07402005-1960-4bf3-9532-5e28aebacaa5), `CARREL_KV_OAUTH_ID` (16485b7142b949a1bb9e242da6b9177f), and `CARREL_ALERT_EMAIL`, the address health alerts go to. `CARREL_MANUSCRIPTS_FOLDER_ID` is optional: the Drive folder shared with the service account, rendered as `GOOGLE_MANUSCRIPTS_FOLDER_ID` (empty leaves the manuscripts index off). They are variables, not a secret, because the workflow passes the guard no third secret.
- The R2 bucket `carrel-backups` (binding `BACKUPS`) must exist before the first deploy that carries it: `npx wrangler r2 bucket create carrel-backups`. A missing bucket fails `wrangler deploy`, after the migrations.

Token (Cloudflare dashboard, Manage Account, Account API tokens): the "Edit Cloudflare Workers" template plus Account, D1, Edit, scoped to this one account and the dustinedwards.info zone. The KV list in step 3 is covered by the template's Workers KV Storage permission, and `wrangler rollback` by Workers Scripts, Edit.

`npm run deploy` runs `scripts/deploy.mjs` without `--prepare`, which deploys at the end with the repository's own cf, for a deploy by hand from a machine that has the variables.

## Record of hand-run migration 0034

`0034_google_token_sealed.sql` is a `-- contract:` migration, so the deploy step refuses it and it was run by hand before the deploy that ships the sealed token format. It ran, so the file stays as it is: a migration already applied cannot be edited or turned into an ordinary tracked one without changing its hash in `drizzle/manifest.json`, and an `--apply` that sees it as new would run `DELETE FROM google_tokens` again. What it did:

- It deleted every row of `google_tokens`. The table held one grant, Dustin's own Drive refresh token, which a migration cannot reseal (the crypto runs in the Worker). One "Connect Google" on the home page makes the grant again.
- It dropped the `iv` column, because the sealed value (`v1:keyId:ivHex:cipherHex`) keeps its iv inside `refresh_token`.

The table is excluded from the nightly dump (`EXCLUDED_TABLES` in `app/lib/backup-checks.ts`), so there is no dump of it to restore: a lost grant is made again, not recovered. A fresh database built from `drizzle/` runs 0034 against an empty table, where the delete does nothing, so the order is safe there.

## Record of dropped tables

`0046_drop_unused_tables.sql` dropped `mcp_sessions`, `voice_cuts`, `mcp_calls` and `ai_publications` by hand, after Dustin approved it and the Time Travel bookmark was read. It ran, so the file is not edited. What the drop gave up, so nobody looks for it:

- `mcp_calls` held 111 rows of the old tool-call log. The log now lives in the ToolCallLog Durable Object, which starts empty; the 111 rows were not copied. They survive only in `mcp_calls.json` of a nightly dump taken before 0046 ran (the `carrel-backups` bucket, and the off-account copy in capsid-backups), for as long as those dumps are kept.
- `ai_publications` held the older publication history. 0045 moved the rows onto `changes` without `emailed_at` and `email_error`, so those two columns are empty for every row from before 0045.
- `mcp_sessions` and `voice_cuts` were empty.

The tables are not recreated: nothing reads or writes them, and a history table kept only to hold old rows would be a table nobody owns. If the 111 `mcp_calls` rows are ever wanted, read them from that older dump; do not restore the dump into the live database.
