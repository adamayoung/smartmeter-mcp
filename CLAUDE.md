# CLAUDE.md

Read-only MCP server for UK smart meter data (electricity and gas consumption and cost, tariffs,
meter reads), served over the MCP Streamable HTTP transport. TypeScript, ESM, Node >= 22, official
MCP TypeScript SDK v2 (`@modelcontextprotocol/server`, `node`, `express`), Express 5, zod 4, vitest. Data comes from an energy **source** behind
the `EnergyProvider` interface; v1 has one source, Glowmarkt (the Bright app).

| Doc                                            | What's in it                                             |
| ---------------------------------------------- | -------------------------------------------------------- |
| `README.md`                                    | user-facing: tools, connecting, configuration            |
| [`docs/architecture.md`](docs/architecture.md) | request flow, auth and stateless OAuth, providers, audit |
| [`docs/glowmarkt.md`](docs/glowmarkt.md)       | Glowmarkt API, endpoints, quirks, what's unverified      |
| [`docs/deploy.md`](docs/deploy.md)             | Azure resources, Deploy workflow, `infra/setup.sh`       |
| `.claude/skills/add-tool`, `add-energy-source` | step-by-step recipes with the required tests             |
| `.claude/skills/ship-and-verify`               | PR, merge, follow Deploy, live test, infra changes       |

## Commands

```sh
npm ci
npm run check        # typecheck + lint + format:check + tests. THE gate: run before every commit/PR
npm test             # vitest only; `npx vitest run test/oauth` for one area
npm run format       # prettier --write (format:check fails otherwise)
npm run dev          # tsx watch src/index.ts, listens on 0.0.0.0:3000
npm run build        # tsc -> dist/ (src only)
```

## CI and deploy

- `ci.yml` (workflow name `CI`, required for merge): the `check` steps plus `npm run build` on
  Node 22 and 24, and an `image` job that builds the Dockerfile and checks `/healthz` reports
  the `GIT_SHA` revision. It never pushes.
- `infra.yml` (`Infra`, only when `infra/**` changes): `az bicep lint/build`, `bash -n`,
  shellcheck, `infra/test/setup.test.sh`.
- `deploy.yml` (`Deploy`): runs after CI passes on a push to `main` (or by hand). Builds and
  pushes `ghcr.io/adamayoung/smartmeter-mcp:<sha>` and `:latest`, swaps the web app's image via
  OIDC (its Azure identity is Website Contributor on the one web app, nothing else) and waits for
  `/healthz` to report the new sha. Rollback is re-running Deploy on an older commit.
- Infrastructure (`infra/main.bicep`, app settings, Key Vault, alerts) is never changed by CI.
  Apply it by running `infra/setup.sh` as a subscription Owner with the Azure and GitHub CLIs
  signed in (for this project, on Adam's Mac via Remote Control). It's idempotent, keeps the
  deployed image, custom domain, `ALLOWED_USERS` and `OAUTH_REDIRECT_URIS`, and waits for a
  running Deploy. `infra/test/setup.test.sh` tests it against fake CLIs.
- The app and its workflow (`ci.yml`, `Dockerfile`) and the infra side (`deploy.yml`, `infra/`,
  `docs/deploy.md`) are kept apart: an app change shouldn't need an infra change, and the other
  way round. If one does, say so in the PR.
- The app runs on an App Service plan shared with the other MCP servers (`asp-mcp-uksouth` in
  `rg-mcp-shared`). The plan belongs to the `adamayoung/mcp-platform` repo: change its size or
  settings there, never here. Everything else this app uses is in its own resource group.
- Deploy only swaps the container image. The plan is set by `PLAN_ID` when an Owner runs
  `infra/setup.sh`. Moving to a plan made in another resource group means recreating the web app:
  read the `mcp-platform` README first.
- After a deploy that changes tool behaviour, live-test the tools against the deployed server.

## Non-negotiable rules

1. **Read-only.** Every tool registers with `READ_ONLY` (`src/tools/result.ts`). Providers only
   send `GET`s for data; the one `POST` is the source's own sign-in. Glowmarkt `catchup` (asks the
   DCC to fetch new data) is out of v1. Anything that changes state needs Adam's say-so first.
2. **Credentials are per request and never stored or logged.** Callers send HTTP Basic
   `username:password` (plus `X-Energy-Source`, default `glowmarkt`) on every `POST /mcp`, or a
   bearer token from our OAuth server (`src/oauth/`). A new `McpServer`, transport and provider
   per HTTP request.
   - OAuth is stateless: client ids, sign-in requests, codes and tokens are AES-256-GCM envelopes
     (`TokenSealer`, AAD `smartmeter-mcp/<kind>/v1`) sealed with `OAUTH_TOKEN_KEY` (Key Vault in
     prod). Codes and tokens carry `{ src, sub, pwd }`: source, username, password. No token
     store or database.
   - Server memory is limited to: used-token ids (`UsedTokens`), the failed-auth limiter (per IP,
     or IPv6 /56, plus checks in progress keyed by a credentials HMAC), the tool call limiter (per hash of `source:username`) and `GlowmarktSessions`.
   - `GlowmarktSessions` is the one deliberate cache keyed by account: Glowmarkt's own session
     token only (never a password), keyed by an HMAC of source, username and password (key derived
     from the OAuth key), at most 30 minutes and 100 entries. Sign-in checks (OAuth login and
     refresh) bypass it via `verifyCredentials()`; the per-request Basic check uses it. Don't add other caches.
   - Credentials reach tools only as `context.credentials` (`SourceCredentials`, redacted in JSON,
     inspect and string interpolation) and, in practice, only through `context.provider`. Read
     `.password` only where it's handed to the source.
   - Never log headers, bodies, query strings, the password or the username (personal data).
     Never put credentials in a tool result or error message. `no-console` is a lint error.
   - Tests assert logs and results hold neither the password, the username, the auth header,
     codes nor tokens. Keep those passing and add the same assertion for new tools.
3. **Credentials only go to the source's own API over HTTPS.** Glowmarkt: `GLOWMARKT_BASE_URL`
   (`https://api.glowmarkt.com/api/v0-1/`), `redirect: 'error'`, every URL checked to stay under
   the base. Ids from callers are validated (`decodeMeterId`) before they go into a path.
4. **Check Basic passwords first, and report source auth rejections.** `mcpAuth` checks a Basic
   password with the source before the MCP server is built, so only the account's owner can spend
   its tool call limit. Any password check goes between `limiter.begin()` and `release()`. A tool that gets `ProviderError('auth')` goes through
   `runTool`, which calls `context.reportAuthFailure()`: it feeds the per-IP failed-auth limiter
   for Basic callers (only logs for bearer, since Claude's traffic shares IPs).
5. **Tools never know the source.** Tool names and descriptions are generic (`get_readings`, not
   `glowmarkt_get_readings`); tools call `context.provider` only. Source-specific code lives in
   `src/providers/<source>/`.
6. **Allow-list.** `ALLOWED_USERS` entries are `source:username` (bare usernames refused at
   startup). Checked on Basic, at OAuth login, at refresh and on every bearer use. The login form
   and Basic auth give the same answer for "not allowed" and "wrong password".

## Layout

```
src/index.ts                 entry: loadConfig, logger, listen, graceful shutdown
src/config.ts                env vars, validated with zod
src/http/app.ts              Express: /healthz (with GIT_SHA revision), POST /mcp, request log,
                             provider registry wiring
src/http/serveMcp.ts         one POST /mcp in the client's protocol: 2026-07-28 or the 2025 revisions
src/http/cors.ts             CORS on /mcp for loopback origins and CORS_ALLOWED_ORIGINS
src/auth/                    credentials.ts (SourceCredentials + Basic parser), middleware.ts
                             (mcpAuth: Basic + X-Energy-Source or bearer), rateLimiter.ts
                             (FailedAuthLimiter), callLimiter.ts (ToolCallLimiter), allowList.ts
src/oauth/                   sealer.ts, provider.ts (EnergyOAuthProvider), router.ts (SDK
                             mcpAuthRouter + GET/POST /login), loginPage.ts (source picker and
                             per-source form), verify.ts (provider sign-in check), replay.ts
src/mcp/context.ts           ToolContext { credentials, provider, logger, reportAuthFailure, client }
src/mcp/sdkLogger.ts         sends the SDK's own diagnostics to our logger, not the console
src/mcp/server.ts            createMcpServer + SERVER_INSTRUCTIONS; wraps registerTool so every call
                             is rate limited and audited
src/audit/audit.ts           audit lines: one per tool call, one per sign-in event
src/providers/types.ts       EnergyProvider, ProviderFactory, Meter/Reading/Tariff types,
                             ProviderError (auth | not_found | not_supported | invalid | upstream)
src/providers/registry.ts    ProviderRegistry: source id -> factory
src/providers/glowmarkt/     client.ts (HTTP + sign-in + 401 retry), sessions.ts (token cache),
                             provider.ts (GlowmarktProvider, meter ids)
src/providers/time.ts        Intl-only zone maths: parseInstant, bucketsFor (local days/weeks/months)
src/providers/readings.ts    planReadings (limits: 1000 points, 731 days), chunkRange, aggregate
src/tools/                   index.ts (module list), meters.ts (list_meters), readings.ts
                             (get_readings, get_data_status), compactReadings.ts (sub-daily
                             points grouped by day), tariff.ts, meterReads.ts, result.ts
                             (jsonResult, errorResult, runTool, READ_ONLY)
test/                        mirrors src; test/providers/fakeGlowmarkt.ts fakes the API over fetch
```

## How tools are built

- A tool module registers tools in `register(server, context)` with a generic snake_case name, a
  `title`, a `description`, a `z.object` `inputSchema` (`.describe()` every field, bound sizes) and
  `annotations: READ_ONLY`. List it in `src/tools/index.ts`.
- Wrap the body in `runTool(context, name, async () => ...)` and return `jsonResult(data, details)`;
  `details` are audit facts (counts, interval, range length in days, fuel). Never meter or
  resource ids, readings, rates, exact dates or usernames in audit details.
- Errors the model can act on are tool results, not thrown protocol errors. Providers throw
  `ProviderError`; `runTool` maps it in one place.
- Readings are fetched in UTC (offset 0) at PT30M/PT1H and bucketed locally; never use Glowmarkt's
  `offset` or P1D/P1W/P1M (one fixed offset per request breaks across clock changes). Data after
  `last-time` is missing, even if the source says 0.
- Endpoints that may legitimately refuse (`meterread`, `tariff`) use `client.tryGet`, so a 401
  there can't feed the failed-auth limiter.
- Ids returned by `list_meters` are what other tools accept. They're opaque and provider-owned.
- Every tool needs: a registration/annotation check, a happy path through the fake, the auth
  failure path (asserts `reportAuthFailure` and no password in logs) and input validation cases.

## Adding a source

Add `src/providers/<source>/` with a `ProviderFactory` (display name, login form labels, `create`),
register it in `defaultRegistry` (`src/http/app.ts`). The sign-in page shows a picker once there's
more than one source. No tool changes.

## Glowmarkt quirks (details in `docs/glowmarkt.md`)

- Sign-in is `POST auth` with the Bright `applicationId` header; the token goes in a `token`
  header and `exp` is in seconds. Wrong password is `401 {"valid":false}`.
- Cost resources return `0`, not `null`, where nothing has arrived, so cost is bounded by the
  energy resource's `last-time`. `first-time` with no data returns about "now": ignore it unless
  it's before `last-time`.
- `readings` `to` looks inclusive; send one second before the chunk end. Chunk at 10 days
  (PT30M) and 30 days (PT1H).
- Tariff units aren't stated (they look like pence) and VAT is unknown: say so in `notes`.
- `meterread` needs a Glow IHD/CAD; without one it's `not_supported`.
- Unverified until an account with data is tested: timestamp units everywhere, inclusive `to`,
  `nulls=1` edges, range caps.

## Style

- Prettier (single quotes, 100 cols) and typescript-eslint `recommendedTypeChecked`. Use
  `import type` for type-only imports and `.js` extensions on relative imports (NodeNext).
- `strict` + `noUncheckedIndexedAccess`: handle `undefined` from indexing instead of using `!`.
- Private class state uses `#fields`. Short doc comments explain why, not what.
- `McpServer` sets `tools.listChanged: false`. Keep it: on 2026-07-28, `true` lets every client hold a
  `subscriptions/listen` stream open. The SDK's error messages can quote headers, so log their name
  and code only.
- The `@modelcontextprotocol/*` packages are pinned exactly and bumped together: each pins one
  version of `@modelcontextprotocol/core`. `/authorize`, `/token` and `/register` come from
  `server-legacy/auth`, the SDK's frozen copy of its v1 authorization server. It only recognises
  its own error classes: throw `InvalidGrantError` and friends from there, never v2's `OAuthError`
  (it would answer 500, and clients would stop asking the user to sign in again).
- TypeScript is pinned to `~6.0` because typescript-eslint doesn't support 7 yet. Don't bump it.
- Public repo: no personal data. Use placeholders such as `mcp.example.com` and
  `user@example.com`.
