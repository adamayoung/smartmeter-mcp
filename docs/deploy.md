# Deploying to Azure App Service

The server runs as a Linux container on Azure App Service, on an **existing** Linux App Service
plan (Basic or higher, for Always On and managed certificates). Everything else lives in its own
resource group. App Service does the public HTTPS (with a free managed certificate for a custom
domain), restarts the container if `/healthz` fails, and keeps it warm with Always On.

```
Claude / MCP client ──HTTPS──▶ App Service front end ──HTTP──▶ container :3000
                               https://smartmeter.example.com/mcp
```

Nothing secret is stored in the repo, the workflows or app settings:

- **Energy account credentials** stay with the caller: sent as HTTP Basic on every request, or
  (OAuth) sealed inside tokens only the client holds.
- **The OAuth token key**, the server's one secret, lives in Key Vault. The app setting is a Key
  Vault reference that App Service resolves with the app's own managed identity.
- **GitHub → Azure** uses OpenID Connect. The Deploy job runs in the `production` environment
  (limited to `main`), and the Azure app registration trusts only that environment's
  immutable-ID subject, `repo:<owner>@<owner id>/smartmeter-mcp@<repo id>:environment:production`.
  Its only role is **Website Contributor on the web app**: it can swap the image and restart,
  nothing else.
- **App Service → ghcr.io** pulls a **public** image, so it needs no registry credentials.

## What gets created

| Resource                                                                   | Created by                     |
| -------------------------------------------------------------------------- | ------------------------------ |
| Resource group `rg-smartmeter-mcp`                                         | `infra/setup.sh`               |
| App registration + service principal + federated credential (GitHub)       | `infra/setup.sh`               |
| Web app on the existing plan, HTTPS only, TLS 1.2+, FTP/SCM basic auth off | `infra/main.bicep`             |
| User-assigned identity for the app; Key Vault (RBAC) + `oauth-token-key`   | `infra/main.bicep`, `setup.sh` |
| Website Contributor for the GitHub principal, scoped to the web app        | `infra/main.bicep`             |
| Log Analytics (console + platform logs, 30 days, 0.15 GB/day cap)          | `infra/main.bicep`             |
| Application Insights availability test on `/healthz`, 3 regions, 15 min    | `infra/main.bicep`             |
| Action group + "server down" email alert (2+ regions failing)              | `infra/main.bicep`             |
| GitHub `production` environment, Actions secrets and variables             | `infra/setup.sh`               |
| Custom domain binding + managed certificate                                | `infra/custom-domain.sh`       |

The audit log is the app's JSON stdout, so it lands in the `AppServiceConsoleLogs` table.

## Deploys

`.github/workflows/deploy.yml` runs after **CI passes on `main`**, or by hand (**Actions → Deploy
→ Run workflow**). It builds the image, pushes `ghcr.io/<owner>/smartmeter-mcp:<sha>` and
`:latest`, checks the image is public, signs in to Azure with OIDC, sets the web app's image, and
waits until `/healthz` reports the new revision.

Rolling back means re-running Deploy on an older commit. Every commit's image stays on ghcr.io.

Infrastructure changes (`infra/main.bicep`) are not deployed by CI. Re-run `infra/setup.sh`;
it keeps the image CI last deployed, the custom domain, `ALLOWED_USERS` and
`OAUTH_REDIRECT_URIS`. If it can't read one of those from the live app, it stops without changing
the app. Setting a variable to an empty string clears it (`CUSTOM_DOMAIN= ./infra/setup.sh`).

Deploy and `setup.sh` both write the web app, so the script waits for queued and running Deploys
first. If one starts while it's working and ends up with its image replaced by the older one, the
script re-runs that Deploy and prints its link: check that it passes.

`infra/test/setup.test.sh` runs `setup.sh` against fake `az` and `gh` commands (no Azure needed);
the Infra workflow runs it too.

## One-time setup

Signed in to the Azure CLI as a subscription Owner and the GitHub CLI as a repo admin, from a
clone of the repo:

```bash
PLAN_ID=$(az appservice plan show -g <plan rg> -n <plan name> --query id -o tsv) \
ALERT_EMAIL=you@example.com \
ALLOWED_USERS=glowmarkt:you@example.com \
CUSTOM_DOMAIN=smartmeter.example.com \
  ./infra/setup.sh
```

| Setting                 | Where                   | Notes                                      |
| ----------------------- | ----------------------- | ------------------------------------------ |
| `AZURE_CLIENT_ID`       | Actions secret          | the GitHub app registration                |
| `AZURE_TENANT_ID`       | Actions secret          |                                            |
| `AZURE_SUBSCRIPTION_ID` | Actions secret          |                                            |
| `AZURE_RESOURCE_GROUP`  | Actions variable        | `rg-smartmeter-mcp`                        |
| `AZURE_APP_NAME`        | Actions variable        | `smartmeter-mcp-<hash>`                    |
| `ALLOWED_USERS`         | web app setting (setup) | `source:username` entries; kept on re-runs |
| `OAUTH_REDIRECT_URIS`   | web app setting (setup) | extra OAuth redirect URIs; kept on re-runs |
| `CUSTOM_DOMAIN`         | `setup.sh` environment  | kept on re-runs once added to the web app  |

The uptime alert is only created once the app exists (a re-run of `setup.sh`), so a fresh setup
doesn't email about a container that hasn't been pushed yet.

### First deploy and making the image public

Merge to `main` (or run Deploy by hand). New ghcr.io packages start private, so the first run
stops at **Check the image is public**. Once: open the package settings link in the error,
**Change visibility → Public**, and re-run the job.

### Custom domain

`setup.sh` prints the two DNS records. At the DNS provider add, **not proxied** (Cloudflare "DNS
only", grey cloud), so the managed certificate can be issued and renewed:

| Type  | Name               | Content                                |
| ----- | ------------------ | -------------------------------------- |
| CNAME | `smartmeter`       | `<app>.azurewebsites.net`              |
| TXT   | `asuid.smartmeter` | the app's `customDomainVerificationId` |

Then:

```bash
./infra/custom-domain.sh smartmeter.example.com
CUSTOM_DOMAIN=smartmeter.example.com PLAN_ID=... ./infra/setup.sh   # switches PUBLIC_URL and the uptime test
```

## Rotating the token key

`ROTATE=1 PLAN_ID=... ./infra/setup.sh` keeps the live settings, writes a new key, asks App Service to fetch Key Vault
references again (it caches them for up to 24 hours) and restarts the app. Every OAuth client
has to sign in again.

## Logs

```kusto
AppServiceConsoleLogs
| where TimeGenerated > ago(1d)
| project TimeGenerated, ResultDescription
```
