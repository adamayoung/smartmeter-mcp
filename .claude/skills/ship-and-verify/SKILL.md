---
name: ship-and-verify
description: Open a PR for smartmeter-mcp, merge it once CI is green, follow the Deploy workflow and live-test the deployed server. Also covers infrastructure changes via infra/setup.sh.
---

# Ship and verify

## 1. Before the PR

- `npm run format && npm run check` passes locally.
- New tools have the four kinds of test (see `add-tool`), and the README tools table and
  `CLAUDE.md` are up to date if behaviour or layout changed.
- No personal data in the diff: this repo is public. Use `mcp.example.com`, `user@example.com`.

## 2. PR and merge

- Open the PR against `main`. Checks: **CI** (`check` on Node 22 and 24, `image`), plus **Infra**
  when `infra/**` changed.
- Merge (squash) only when every check is green. Don't skip or weaken tests to get there.

## 3. Deploy

Merging to `main` runs CI on `main`, then **Deploy** (`deploy.yml`): build, push
`ghcr.io/adamayoung/smartmeter-mcp:<sha>`, point the web app at it, and wait until `/healthz`
reports `revision: <sha>`. Follow it:

```sh
gh api 'repos/adamayoung/smartmeter-mcp/actions/workflows/deploy.yml/runs?per_page=1' \
  --jq '.workflow_runs[0] | {status, conclusion, head_sha, html_url}'
```

If it fails at "Check the image is public", the package visibility was reset: make it public in
the package settings and re-run. Roll back by running Deploy by hand on an older commit.

## 4. Live test

After a deploy that changes tool behaviour:

1. `curl -fsS https://<public host>/healthz` shows `status: ok` and the merged sha.
2. Through a connected MCP client, call `list_meters`, then the changed tools with realistic
   arguments (a recent week of `get_readings` by day, `get_data_status`, `get_tariff`).
3. Check results against expectations (units, nulls for data not yet arrived, no zeros past
   `lastReadingAt`) and note anything new about the source in `docs/glowmarkt.md`.

Don't paste real readings, meter ids or account details into the repo, PRs or commits.

## Infrastructure changes

`infra/main.bicep` and `infra/setup.sh` are not deployed by CI (`infra.yml` only lints them). To
apply them, run `infra/setup.sh` from a clone of `main` on a machine signed in to the Azure CLI
as a subscription Owner and to the GitHub CLI as a repo admin (for this project, the maintainer's
Mac, reached through Remote Control). It needs `PLAN_ID` and normally `ALERT_EMAIL`;
a re-run keeps the deployed image, custom domain, `ALLOWED_USERS` and `OAUTH_REDIRECT_URIS`.
It waits for a running Deploy first, and re-runs one that overlapped if its image was replaced. See `docs/deploy.md` for the full flow, the custom domain
and key rotation.
