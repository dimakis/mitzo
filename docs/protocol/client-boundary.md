# Client boundary

The web app and the iOS app (the same bundle, run in Capacitor) reach the Mitzo
server only through `packages/client`. Then the server behind it can change, as
in the planned kernel migration, while the contract stays visible and checked.
The messages themselves are catalogued with recorded fixtures (`docs/protocol/wire-fixtures.md`, added by #1527).

## Rules (CI)

- **ESLint** (`eslint.config.js`, frontend block): `frontend/src` may not use `fetch`,
  `WebSocket` or `EventSource`, as globals or as `window`/`globalThis`/`self`
  properties, and may not import server code (`**/server/**`, `@mitzo/harness`).
  Tests, `test-utils` and the offline `preview` are exempt. A short list of
  justified uses (the `apiFetch` implementation, the socket factory injected into
  `packages/client`, the Yapper voice service) and a ratchet list of existing
  bypasses are named in the config. Do not add to either.
- **REST ratchet** (`scripts/__tests__/client-boundary.test.ts`): every `/api/...`
  route in `frontend/src` (bare, or built on a base URL such as `${getApiBaseUrl()}`;
  comment lines are ignored) is listed in `frontend/client-boundary-baseline.json`
  as `file|route`. A new pair fails CI. A listed pair that no longer exists also
  fails, so the baseline only shrinks.

## Moving a call behind packages/client

1. Add or reuse a method in `packages/client` (for example in `api-client.ts`),
   with a test there.
2. Call it from the frontend instead of `apiFetch('/api/...')`.
3. Run `npm run fix:client-boundary`. It removes the pairs that are gone and
   refuses to add new ones.

The kernel-relevant routes move first: session lifecycle, turns, Stop, approvals,
permission mode, state and replay.
