# Smart Meter MCP

A read-only [MCP](https://modelcontextprotocol.io) server for UK smart meter data: electricity and
gas consumption and cost, tariffs and meter reads. Data comes from an energy **source**; the first
is [Glowmarkt](https://glowmarkt.com) (the Bright app), and others can be added behind the same
tools.

It speaks the Streamable HTTP transport on a single URL, `/mcp`, and stores no credentials: each
request carries them, either as HTTP Basic or inside an encrypted OAuth token the server issued.

## Tools

| Tool              | What it does                                                                                                |
| ----------------- | ----------------------------------------------------------------------------------------------------------- |
| `list_meters`     | Electricity and gas meters on the account, with a `meterId` for the other tools.                            |
| `get_readings`    | kWh or cost (pence) summed into half-hour, hour, day, week or month buckets in a time zone (Europe/London). |
| `get_data_status` | First and latest reading per meter and how many hours behind it is, to tell "no usage" from "not arrived".  |
| `get_tariff`      | Current tariff (rates, standing charge, type), or every recorded tariff with `history: true`.               |
| `get_meter_reads` | Cumulative register reads, where the meter supports them (Bright needs a Glow IHD/CAD).                     |

Notes on the data:

- `get_readings` fetches half-hourly or hourly data in UTC and builds buckets in the caller's
  time zone, so days, weeks (Monday start) and months follow local midnight through clock
  changes. A call returns at most 1000 points and covers at most 731 days. Half-hourly and hourly
  results are grouped by day (`days[].points` are `[local time, value]` pairs) to keep long
  ranges small.
- Smart meter data arrives late (often a day or more, gas later). Intervals with no data are
  `null` and counted in `missingIntervals`, never reported as zero. A value with
  `missingIntervals` is a partial sum. When a range starts before the meter has any data,
  `firstReadingAt` says when the data starts.
- Tariffs are what the meter records. The source doesn't state units; rates are taken as pence
  per kWh and standing charges as pence per day, and whether VAT is included is unknown.

## Endpoints

| Path                                                 | Purpose                                         |
| ---------------------------------------------------- | ----------------------------------------------- |
| `POST /mcp`                                          | MCP (stateless, JSON responses)                 |
| `GET /healthz`                                       | Health check: `{ status, version, revision? }`  |
| `/.well-known/oauth-*`, `/register`, `/authorize`, … | OAuth 2.1 server (when `PUBLIC_URL` is set)     |
| `GET /login`, `POST /login`                          | Sign-in page: source picker and per-source form |

## Connecting

**Claude.ai, Desktop and mobile:** add a custom connector with the URL
`https://mcp.example.com/mcp`. You'll be sent to this server's sign-in page, where you choose your
source and sign in with that source's account (for Glowmarkt, your Bright app email and password).

**Claude Code:** OAuth works the same way, or send Basic auth on every request:

```sh
claude mcp add --transport http smartmeter https://mcp.example.com/mcp \
  --header "Authorization: Basic $(printf '%s' 'user@example.com:password' | base64)" \
  --header "X-Energy-Source: glowmarkt"
```

`X-Energy-Source` defaults to `glowmarkt`.

## How credentials are handled

- Nothing is stored server-side. OAuth client ids, codes and tokens are AES-256-GCM envelopes
  sealed with `OAUTH_TOKEN_KEY`; they carry the source, username and password.
- Passwords are checked with the source at sign-in and again at every token refresh.
- To avoid signing in to Glowmarkt on every tool call, the server keeps Glowmarkt's own session
  token in memory for up to 30 minutes, keyed by an HMAC of the credentials. It never keeps a
  password.
- Logs hold metadata only: no usernames, passwords, tokens, readings or meter ids. One `audit`
  line is written per tool call and per sign-in event.

## Configuration

See [`.env.example`](.env.example). The main settings:

| Variable                                 | Purpose                                                           |
| ---------------------------------------- | ----------------------------------------------------------------- |
| `PUBLIC_URL` + `OAUTH_TOKEN_KEY`         | Turn on OAuth. The key is 32 random bytes, base64.                |
| `ALLOWED_USERS`                          | `source:username` entries allowed in, e.g. `glowmarkt:u@x.y`.     |
| `ALLOWED_HOSTS`                          | Host headers accepted on `/mcp`.                                  |
| `CORS_ALLOWED_ORIGINS`                   | Extra origins whose pages may call `/mcp` (loopback built in).    |
| `OAUTH_REDIRECT_URIS`                    | Extra exact https redirect URIs (Claude's and loopback built in). |
| `READ_CALLS_PER_MINUTE` / `_HOUR`        | Per-account tool call limits.                                     |
| `AUTH_FAILURE_LIMIT` / `_WINDOW_SECONDS` | Failed sign-ins allowed per IP (IPv6: per /56).                   |
| `TRUST_PROXY`                            | `loopback` or a hop count (`1` on Azure App Service).             |

## Development

```sh
npm ci
npm run check   # typecheck, lint, format check, tests
npm run dev     # http://localhost:3000
```

The image is built from the `Dockerfile` and published as `ghcr.io/adamayoung/smartmeter-mcp`.
