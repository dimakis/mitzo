# Wire catalog and fixtures

The web app and the iOS app (the same bundle, run in Capacitor) talk to the
server only through the messages listed in
`packages/protocol/src/wire-catalog.ts`. Each message has at least one recorded
fixture in `packages/protocol/fixtures/wire/`. CI fails when either is missing
or stale.

## Layout

```
packages/protocol/fixtures/wire/<channel>/<direction>/<type>/<name>.json
```

- `channel`: `chat` (session stream: v2 WebSocket, SSE `/api/chat/events`, and the
  `POST /api/chat/*` command bodies) or `events` (named EventBus SSE broadcasts).
- `direction`: `client-to-server` or `server-to-client`.
- File body: `{ fixtureVersion: 1, channel, direction, type, source, capturedBy?,
description, message }`. `source` is `captured` when recorded from server code
  under test, otherwise `synthetic`. `events` messages are `{ event, data }`.

## Checks

- `packages/protocol/__tests__/wire-fixtures.test.ts`: every catalog entry has a
  fixture; every fixture validates against its schema and sits in the right
  directory; no fixture contains credential-, cookie-, home-path- or email-like
  values (`wire-fixture-scrub.ts`).
- `packages/client/__tests__/wire-catalog-coverage.test.ts`: every message type
  the client handles is in the catalog.

## Changing the protocol

A change to what a message carries or means needs, in the same PR:

1. **Schema**: update the entry in `wire-catalog.ts` (client → server schemas live in
   `ws-schemas-v2.ts`). A new message type gets a new entry.
2. **Fixture**: add or update a fixture for each affected type. Prefer a captured
   fixture. A synthetic fixture must be marked `synthetic`.
3. **Compatibility note**: in the PR description, say whether a client built
   before the change still works against the new server, and the reverse. The iOS
   app updates later than the server. A change that breaks an older client needs
   a server-side fallback or an explicit decision recorded in the PR.
4. **Removal**: delete a type only after no supported client handles it. Before
   then, mark it `legacy` in the catalog.

Never commit tokens, cookies, personal paths or personal content in a fixture.
Use `/tmp/mitzo-fixture/...` paths and `example.com` addresses.
