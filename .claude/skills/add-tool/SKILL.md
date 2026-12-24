---
name: add-tool
description: Add a new read-only MCP tool (or change an existing one) in smartmeter-mcp, with its provider method, fake API support and the required tests.
---

# Add a tool

Follow these steps in order. `CLAUDE.md` has the rules; `docs/architecture.md` explains why.

## 1. Decide the shape

- Name: generic snake_case verb phrase (`get_readings`, never `glowmarkt_get_readings`). Nothing
  in the name, title or description may mention a source.
- Read-only. If the tool would change state anywhere (including Glowmarkt `catchup`), stop and
  ask Adam first.
- Input: ids come from `list_meters` (`meterId`). Every field gets `.describe()`, and strings,
  arrays and numbers get bounds (`.max()`, `.min()`, enums).
- Output: a JSON object. Units in field names or a `unit` field (kWh, pence). Missing data is
  `null`, never `0`. Add `notes` for caveats the model should pass on.

## 2. Provider interface

If the data isn't reachable through `EnergyProvider` yet:

1. Add a method (or an optional capability method, like `getMeterReads?`) and any types to
   `src/providers/types.ts`. Keep types source-neutral.
2. Implement it in `src/providers/glowmarkt/provider.ts`:
   - `decodeMeterId(meterId)` first; it throws `not_found` for junk.
   - `this.#client.get(...)` for endpoints that must work; `this.#client.tryGet(...)` for ones
     that may legitimately refuse (so a 401 can't feed the failed-auth limiter).
   - Parse with zod `safeParse`; on failure `throw shapeError(endpoint, error)`.
   - Throw `ProviderError` with the right kind. Messages reach the model: no credentials, no raw
     upstream bodies.
3. Teach `test/providers/fakeGlowmarkt.ts` the new endpoint, and add provider tests in
   `test/providers/`.

## 3. The tool module

Add to an existing module in `src/tools/` or create one (and list it in `src/tools/index.ts`):

```ts
server.registerTool(
  'get_example',
  {
    title: 'Get example',
    description: 'What it returns, units, and when to call it.',
    inputSchema: z.object({
      meterId: z.string().min(1).max(200).describe('A meterId from list_meters.'),
    }),
    annotations: READ_ONLY,
  },
  ({ meterId }) =>
    runTool(context, 'get_example', async () => {
      const data = await context.provider.getExample(meterId);
      return jsonResult({ data }, { points: data.length });
    }),
);
```

- `runTool` maps every `ProviderError` kind in one place; don't catch them yourself.
- Audit `details` are counts, interval, fuel, range length in days. Never ids, readings, rates,
  exact dates or usernames.
- If the server instructions (`SERVER_INSTRUCTIONS` in `src/mcp/server.ts`) or the README tools
  table should mention the tool, update them.

## 4. Tests (all required)

Use `connect()` from `test/tools/harness.ts` (every tool over the fake Glowmarkt):

- **Registration:** listed, `annotations` has `readOnlyHint: true` and `destructiveHint: false`,
  no `glowmarkt` in the tool JSON.
- **Happy path:** through the fake; check `structuredContent` and the audit line's `details`, and
  that the audit line holds no meter id.
- **Auth failure:** `connect({ password: 'wrong-password' })`; result `isError`,
  `reportAuthFailure` called once, and neither the password nor `USERNAME` in the result or log
  lines.
- **Validation:** bad or oversized input is refused; an invalid `meterId` gives a `not_found`
  error result mentioning `list_meters`.

## 5. Check and ship

```sh
npm run format
npm run check
```

Then use the `ship-and-verify` skill.
