# Glowmarkt notes

What we know about the Glowmarkt API (the Bright app's backend) beyond its spec, and the quirks
the provider works around. Most of this came from the spec, the open source `glowmarkt-rs`
client and live testing (first live data checked 2026-12-11); items marked **unverified** haven't
been confirmed against a live account yet.

## Where the spec is

Swagger 2.0, rendered with swagger-ui (the JSON is the `swaggerDoc` inside `swagger-ui-init.js`):

- `https://api.glowmarkt.com/api-docs/v0-1/resourcesys/` (resources, readings, tariffs)
- `https://api.glowmarkt.com/api-docs/v0-1/vesys/` (virtual entities)

The API base is `https://api.glowmarkt.com/api/v0-1/`.

## Sign-in

Not in the spec.

- `POST auth` with `{ "username", "password" }` and an `applicationId` header. We use the Bright
  app's public application id (`BRIGHT_APPLICATION_ID` in `client.ts`, overridable with
  `GLOWMARKT_APPLICATION_ID`).
- Success: `{ "valid": true, "token", "exp" }`, `exp` in **seconds** since the epoch.
- Wrong password: `401` with `{ "valid": false }` (we also treat `403` and a `200` with
  `valid: false` as a rejection).
- Later calls send the token in a `token` header (not `Authorization`).

## Model

- A **virtual entity** (`virtualentity`) is a site; `virtualentity/{id}/resources` lists its
  **resources**.
- Each resource has a `classifier`. We expose `electricity.consumption` and `gas.consumption`,
  paired with `electricity.consumption.cost` and `gas.consumption.cost` when present.
- A site can list several resources with the same classifier as far as the spec goes. We list
  each energy resource as its own meter, with numbered names, and pair cost by
  `dataSourceUnitInfo.shid`. Without a unique match the meter has no cost, rather than possibly
  another meter's. **Unverified**: no account with two meters of one fuel has been tested.
- Our `meterId` is `<energyResourceId>` or `<energyResourceId>.<costResourceId>`. It's opaque to
  tools; `decodeMeterId` validates both parts as UUIDs before they go into a path.

## Endpoints we use

| Endpoint                                | Used for                          | Notes                                                       |
| --------------------------------------- | --------------------------------- | ----------------------------------------------------------- |
| `virtualentity`, `…/{id}/resources`     | `list_meters`                     |                                                             |
| `resource/{id}/readings`                | `get_readings`                    | `period`, `function=sum`, `from`, `to`, `offset`, `nulls=1` |
| `resource/{id}/first-time`, `last-time` | `get_data_status`, bounding reads | `data.firstTs` / `data.lastTs`                              |
| `resource/{id}/tariff`                  | `get_tariff`                      | via `tryGet`                                                |
| `resource/{id}/tariff-list`             | `get_tariff`                      | via `tryGet`; also fills in a `tariff` that looks flat      |
| `resource/{id}/meterread`               | `get_meter_reads`                 | via `tryGet`; needs a Glow IHD/CAD                          |

Not used: `catchup` (asks the DCC to pull fresh data; it changes state, so it's out of v1) and
`daily-consumption-log`.

## Quirks and how we handle them

- **One offset per request.** `readings` takes a single `offset` in minutes, so a day/week/month
  query across a clock change is wrong for part of the range. We always ask for `offset=0` at
  `PT30M` or `PT1H` and bucket locally. Never use `P1D`, `P1W` or `P1M`.
- **Range caps per period** (from `glowmarkt-rs`): about 10 days at `PT30M`, 31 at `PT1H`. We
  chunk at 10 and 30 days and fetch up to 4 chunks at a time. Live, 10- and 30-day chunks are
  accepted; the exact upper limits are **unverified**.
- **`to` is inclusive.** We send `to` one second before the chunk end and drop samples outside
  the chunk. Live: a day that spans a chunk edge sums to the same total as one fetched in a single
  chunk, so nothing is counted twice or lost.
- **Timestamps** come back as epoch seconds (sometimes strings). `toMs` handles both, and treats
  values that already look like milliseconds as such. Live: readings land on the right local half
  hours, and `last-time` is the start of the latest half hour (for example `23:30Z`).
- **Zeros for missing data.** Cost resources return `0`, not `null`, where nothing has arrived,
  both before the first reading and after the latest (confirmed live; energy returns `null`).
  Energy can do the same past `last-time`. So everything after the energy resource's `last-time`
  is treated as missing, and a cost interval only counts where the energy interval has data
  (cost queries fetch both). If a `last-time` call fails, `get_readings` fails too, because those
  zeros couldn't be told from real ones.
- **Half an hour at `PT1H`.** An hour is returned as soon as its first half hour is in, with about
  half the real usage. When `last-time` is on the hour, that hour is counted in `missingIntervals`.
- **`first-time` with no data** returns roughly "now". We only trust a first reading that is
  before the latest one. Live, electricity's `first-time` still didn't pass that check after data
  arrived (gas's did), so `firstReadingAt` can be `null` even when there is data.
- **Late data.** Electricity typically lands a day or so late, gas later. A new account can take
  about a day before meters or data appear.
- **Tariff units aren't stated.** Live values are pence: cost readings are kWh x the recorded
  rate. We report pence and say so in the result's `notes`. VAT inclusion is unknown.
- **`tariff` can leave out time of use rates.** Live, for a day and night tariff, `tariff` gave
  only the day rate (so it looked flat) while `tariff-list` had both rates and the night window,
  with the same start date. Cost readings use both rates. So when `tariff` looks flat we also read
  `tariff-list`, and use its entry if the start date and standing charge match and it includes the
  flat rate. If that list can't be read, `notes` says a rate may be missing.
- Which of `tariff` / `tariff-list` answers for energy vs cost resources isn't documented, so we
  try both resources. A `429`/`5xx` (after the retry) from either, with no tariff from the other,
  is `upstream`, not "no tariff".
- **`meterread` refuses without a CAD.** It answers a `4xx` or returns nothing; we report
  `not_supported`. A `429`/`5xx` (after the retry) or a body we can't parse is `upstream`, so an
  outage isn't reported as missing hardware. It goes through `tryGet` so a refusal can't count as
  a failed sign-in.
- **Session tokens can be revoked early.** On a `401` the client drops the cached token, signs in
  again once and retries. A `401` on the fresh token isn't a password problem (the sign-in just
  worked), so it's `not_found` for a `resource/...` path (likely an id from another account) and
  `upstream` otherwise, never `auth`. A `429` or `5xx` is retried once after a short pause.
- **Cost can lag energy.** If the cost resource has no data but the energy one does,
  `get_readings` with `metric: "cost"` says so (`not_supported`) instead of "no data yet".

## Still to confirm live

The exact range caps, VAT in tariff rates, and why electricity's `first-time` is rejected. Timestamp
units, the inclusive `to`, `nulls=1` behaviour and pence were confirmed on 2026-12-11.
