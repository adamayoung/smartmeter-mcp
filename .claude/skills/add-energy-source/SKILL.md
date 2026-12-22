---
name: add-energy-source
description: Add a new energy data source (provider) to smartmeter-mcp behind the EnergyProvider interface, with sign-in form, registry wiring and tests.
---

# Add an energy source

A source is a provider behind `EnergyProvider` (`src/providers/types.ts`). Tools don't change.
Use `src/providers/glowmarkt/` as the model throughout.

## Before writing code

- Confirm the source's API is HTTPS, signs in with a username and password (the OAuth tokens
  seal exactly `{ src, sub, pwd }`), and can be used read-only.
- Find out how it reports readings (step, time zone/offset, nulls vs zeros, range caps) and write
  it down in `docs/<source>.md` like `docs/glowmarkt.md`.
- Pick a source id matching `^[a-z][a-z0-9-]{1,31}$`. It's in `X-Energy-Source`, sealed tokens
  and `ALLOWED_USERS` entries (`<source>:<username>`), so it can't change later.

## Steps

1. **Client** `src/providers/<source>/client.ts`:
   - A `BASE_URL` constant; every request goes through one `#send` that checks the URL still
     starts with it, sets `redirect: 'error'` and a timeout.
   - Sign-in throws `ProviderError('auth')` on a rejected password, `upstream` otherwise.
   - Read `credentials.password` only where it's sent to the source. Log paths with ids replaced
     (see `pathLabel`), never headers, bodies or query strings.
   - If you cache the source's session token, follow `GlowmarktSessions`: token only, HMAC key,
     short TTL, small cap, and `verifyCredentials()` bypasses it unless `allowCached`. Mention it in `CLAUDE.md` rule 2
     (it's an exception to "no other caches").
2. **Provider** `src/providers/<source>/provider.ts`:
   - Implement every `EnergyProvider` method. Optional capabilities (like `getMeterReads`) can be
     left out.
   - Meter ids are opaque strings you own; validate them before they go into a URL path.
   - Readings: fetch at 30 min or 1 hour in UTC and let `planReadings`, `chunkRange` and
     `aggregate` (`src/providers/readings.ts`) do the bucketing. Treat anything after the source's
     latest reading as missing.
3. **Factory**: export a `ProviderFactory` with `source`, `displayName`, `loginForm` and
   `create(credentials, { fetch, logger })`.
4. **Register** it in `defaultRegistry` in `src/http/app.ts`. With two sources the sign-in page
   shows a picker automatically.
5. **Config**: any new env vars go in `src/config.ts` (zod), `.env.example` and the README table.
   Secrets go in Key Vault via `infra/`, never app settings in plain text.

## Tests

- A fake API over `fetch` in `test/providers/fake<Source>.ts`, like `fakeGlowmarkt.ts`.
- Provider tests: sign-in ok and rejected, each method's happy path, not found, upstream failure,
  a redirect is refused, a path can't escape the base URL.
- Run the existing tool tests against the new provider where it makes sense
  (`connect({ provider })` in `test/tools/harness.ts`).
- OAuth: login with the new source, refresh re-verifies, picker shows both sources.
- No password, username or token in any log line or result.

Then `npm run format && npm run check`, and the `ship-and-verify` skill.
