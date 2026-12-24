# Architecture

How a request moves through the server, and why it's built this way. `CLAUDE.md` has the rules;
this is the background behind them.

## Shape

```
MCP client ──POST /mcp──▶ Express (src/http/app.ts)
                            │  host check, request log (metadata only)
                            ▼
                          mcpAuth (src/auth/middleware.ts)
                            │  Basic + X-Energy-Source, or bearer from our OAuth server
                            │  failed-auth limiter (per IP), ALLOWED_USERS
                            ▼
                          ProviderRegistry.get(source).create(credentials)
                            │  one EnergyProvider per request, bound to the caller
                            ▼
                          createMcpServer(context) (src/mcp/server.ts)
                            │  wraps registerTool: tool call limiter + one audit line per call
                            ▼
                          tool modules (src/tools/) ──▶ context.provider ──▶ source API
```

Everything below `mcpAuth` is built fresh for each HTTP request: `McpServer`, transport,
`ToolContext` and provider. `serveMcp` (`src/http/serveMcp.ts`) answers both kinds of MCP client
from the same tools: those on protocol revision 2026-07-28 (each request describes itself) and
those on the 2025 revisions (`initialize` first). The transport is stateless (no MCP session ids) with JSON responses,
so any instance can answer any request and nothing about the caller survives the request,
except the few in-memory structures listed under "Server memory".

## Two ways in

| Scheme | Who uses it                     | Where credentials come from                                            |
| ------ | ------------------------------- | ---------------------------------------------------------------------- |
| Basic  | Claude Code, scripts, tests     | `Authorization: Basic` on every request; source from `X-Energy-Source` |
| Bearer | Claude.ai, Desktop, mobile apps | An access token this server issued; source sealed inside the token     |

Both end in the same `SourceCredentials` (source, username, password). The values live in
private fields and the object redacts itself in `JSON.stringify`, `util.inspect` and template
strings, so it's hard to log by accident.

### OAuth without a database

The OAuth 2.1 server (`src/oauth/`) uses `mcpAuthRouter` (from
`@modelcontextprotocol/server-legacy/auth`, a frozen copy: SDK v2 has no authorization server of
its own) for discovery, dynamic client
registration, `/authorize` and `/token`, with `EnergyOAuthProvider` behind it. Nothing is stored:

- **Client ids** are sealed envelopes holding the client's registration (redirect URIs, name).
- **Sign-in requests** (`/authorize` → `/login`) are sealed so the login form can't be tampered
  with.
- **Codes, access tokens and refresh tokens** are sealed `{ src, sub, pwd }` plus expiry.

`TokenSealer` is AES-256-GCM with the AAD `smartmeter-mcp/<kind>/v1`, so an envelope of one kind
can't be replayed as another. The key is `OAUTH_TOKEN_KEY` (Key Vault in production); rotating it
signs every client out. Codes and refresh tokens are single use: their ids go into `UsedTokens`
until they expire. A refresh re-checks the password with the source (`verifyCredentials()`), so a
changed password ends the session within one access-token lifetime. If the source can't be reached, the refresh answers
`503 temporarily_unavailable` with `Retry-After` and the refresh token stays good.

Redirect URIs are an exact allow-list: Claude's callback, loopback (any port, for Claude Code) and
`OAUTH_REDIRECT_URIS`. `/authorize` responses carry the RFC 9207 `iss` parameter.

The client's `state` comes back exactly as sent. If it's too long to fit the sealed sign-in request
(`MAX_SEALED_LENGTH`, about 5,000 characters of `state`), `/authorize` answers `invalid_request`
instead of cutting it. The login page's CSP lists the redirect's origin in `form-action`, except
for `[::1]`, where it allows `http:` because CSP can't name an IPv6 host.

The login page (`loginPage.ts`) shows a source picker when more than one source is registered and
the chosen source's form (labels from its `ProviderFactory.loginForm`). "Not allowed" and "wrong
password" show the same message, and get the same `401` over Basic. "Not allowed" is answered
without asking the source, so it's quicker: response time can still tell the two apart.

## Server memory

The server is stateless apart from:

| Structure           | Keyed by                              | Why                                              |
| ------------------- | ------------------------------------- | ------------------------------------------------ |
| `UsedTokens`        | token id                              | single-use codes and refresh tokens              |
| `FailedAuthLimiter` | client IP (IPv6: its /56)             | slows password guessing over Basic and `/login`  |
| `ToolCallLimiter`   | hash of `source:username`             | safety net against a looping agent               |
| `GlowmarktSessions` | HMAC of source, username and password | reuse Glowmarkt's session token, max 30 min, 100 |

`FailedAuthLimiter` also counts checks in progress (`begin()`/`release()`), so parallel guesses
can't pass the limit before the first failure lands. Requests with the same credentials (compared by
an HMAC with a random per-process key) share one slot.

All of it is lost on restart, which is fine: the worst case is one extra sign-in per caller.

## Providers

`EnergyProvider` (`src/providers/types.ts`) is the only thing tools see. A `ProviderFactory`
gives the registry a source id, display name and login form, and builds a provider per request
from `SourceCredentials` plus `{ fetch, logger }` (injected so tests can fake the network).

Providers report failures as `ProviderError` with a kind; `runTool` (`src/tools/result.ts`) turns
each kind into a tool result the model can act on:

| Kind            | Tool result                                     | Side effect                    |
| --------------- | ----------------------------------------------- | ------------------------------ |
| `auth`          | "ask the user to reconnect and sign in again"   | `reportAuthFailure()`          |
| `not_found`     | message + "call list_meters for valid meterIds" |                                |
| `not_supported` | the provider's message                          |                                |
| `invalid`       | the provider's message                          |                                |
| `upstream`      | generic "could not reach" message               | logged (error, no credentials) |

Provider messages reach the model, so they must never contain credentials or raw upstream bodies.

## Readings pipeline

Shared, source-independent code turns a request into buckets:

1. `planReadings` (`src/providers/readings.ts`) validates the range (at most 731 days, at most
   1000 points), picks the base step (30 min for `half_hour`, 1 hour otherwise) and the local
   bucket boundaries (`bucketsFor` in `time.ts`, Intl only, no tz library).
2. The provider fetches UTC samples at that base step, in chunks (`chunkRange`).
3. `aggregate` sums samples into local buckets. A bucket with no samples is `null`; samples that
   should exist but don't are counted in `missingIntervals`. Anything after the source's latest
   reading is missing, never zero. An hour with only its first half in (the latest reading is on the hour)
   keeps its partial value and is counted in `missingIntervals`. If the source can't say when its
   latest reading is, the call fails instead of guessing.

Fetching at a fixed fine step and bucketing locally is deliberate: a single UTC offset per request
(what most energy APIs offer) puts day boundaries in the wrong place for half the year.

## Audit and logging

`src/util/logger.ts` writes one JSON line per event to stdout (Log Analytics in production).
`src/audit/audit.ts` adds:

- one `tool_call` line per tool call: tool, outcome, error class, duration, source, client
  (auth scheme, OAuth client fingerprint) and `details` from `jsonResult(data, details)`;
- one `auth` line per sign-in event (`login`, `login_failed`, `login_not_allowed`,
  `login_rate_limited`, `refresh`, `refresh_failed`, `not_allowed`).

No usernames, passwords, tokens, meter ids, readings, rates or exact dates. Tests check this.

## CI and deploy

| Workflow     | Owns                  | Runs                                                                                                                        |
| ------------ | --------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `ci.yml`     | the app, `Dockerfile` | typecheck, lint, format, tests, build (Node 22 and 24); builds and starts the image                                         |
| `infra.yml`  | `infra/`              | `az bicep lint/build`, `bash -n` and shellcheck                                                                             |
| `deploy.yml` | shipping              | after CI passes on `main`: build, push to ghcr.io, swap the web app's image, wait for `/healthz` to report the new revision |

CI never pushes or deploys; deploy never changes infrastructure. Infrastructure changes go
through `infra/setup.sh`, run by a subscription Owner (see [deploy.md](deploy.md)).

## Browser clients

`/mcp` answers CORS preflights and adds CORS headers for loopback origins (the MCP Inspector, a
local web app) and the origins in `CORS_ALLOWED_ORIGINS` (`src/http/cors.ts`). Other origins get
no CORS headers, so a browser won't let another site's page set `Authorization` or read a reply.
Requests are never refused by `Origin`: credentials are an explicit header, not a cookie.
