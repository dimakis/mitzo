# Parity scenarios

Black-box scenarios that drive a real Mitzo server only through its client
protocol, as the web and iOS apps do. They exist so the same scenarios can run
against a future kernel-backed server and show that nothing user-visible
regressed. They do not encode the kernel's design, and they are not the
kernel's conformance suite.

```bash
npm run test:parity
```

## What runs

- **Server.** Each scenario file starts its own Mitzo server process: the
  server's own `server/index.ts`, on a free loopback port (never 3100, 3101,
  3190 or 3191). Its home, data, temporary directories, Telos database,
  account profile and logs all live under one temporary root, deleted
  afterwards. Scenarios may kill it (SIGKILL of its process group: a crash),
  stop it (SIGTERM) and start it again on the same data. Nothing else in
  the server is reached directly.
- **Client.** Each device is the apps' own `@mitzo/client` store
  (`createMitzoStore`) over the SSE transport. A small fetch-based EventSource
  stands in for the browser's and can simulate a lost network. Scenarios act
  through store actions and observe the store's state and the raw frames the
  device received.
- **Model.** The real Claude Code CLI bundled with the Agent SDK, pointed at a
  scripted Messages API on loopback (`support/stub-model.ts`). No model is
  called and no credential is used. The prompt scripts each turn:
  `PARITY_TOOL <Tool> <json>` calls one tool, `PARITY_SLOW <ms>` holds the
  answer open. Tools write witness files under the temporary root, so their
  effects are observed outside the server.

## Test-only seams

All three are loaded only by `support/server-entry.mjs`. The suite's global
setup fails if anything outside `tests/parity` references them.

1. **Network fence** (`support/network-fence.mjs`). The server may open TCP
   connections only to its own port and the stub model's port. Live host
   services also listen on loopback, so loopback alone is not enough. The
   global setup proves the fence refuses other ports before any scenario runs.
2. **SDK stub** (`support/offline-claude-sdk.mjs`). The Agent SDK is wrapped
   so that every Claude Code process gets the stub's address and a placeholder
   key in place of the account's provider settings. The server's own options
   and process spawner are kept.
3. **No outer OS sandbox.** Mitzo runs Claude Code inside its macOS
   `sandbox-exec` boundary. That boundary refuses Linux and cannot nest inside
   another sandbox, so the parity server replaces `credentialSdkBoundary()`
   with none (`support/server-loader.mjs`), as the s9 portable CLI does on
   Linux CI. **This suite gives no OS-containment evidence.** Results about
   processes that outlive a crash were observed without that boundary.

## Assertions and known divergences

A scenario asserts today's behaviour only where it is plainly correct.
Where today's behaviour is wrong, or contradicts kernel-v1, the scenario is a
`knownDivergence`: its title states the correct behaviour and its note says
what happens today. The scenario must run cleanly up to its final check, and
that check must fail with an assertion. If the check starts passing, the test
fails and asks to be made a plain test.

## Process survivors

After every crash or Stop, `survivors()` reports, without asserting, whether
the server's process group or any Claude Code process it started is still
alive. It only probes (signal 0) and only kills processes the harness started.
A tool's command can leave its process group, which no group probe sees. Each
such command in these scenarios is a bounded sleep under 20 s that writes only
under the temporary root.

## Cost

Files run in parallel, one server each. Most files take 10–70 s; the approval
expiry scenario waits for the server's fixed two-minute expiry.
`PARITY_LOG_DIR=<dir>` keeps the server and CLI logs.
