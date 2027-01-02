# SSH host connections (spec)

Status: **decisions recorded 9 December 2026; implementation in slices S1 to S5.**
Telos feature `09e16e7c0f561379`. See [Decisions](#decisions).

## Why

An agent should be able to administer an operator-owned host, such as the Ubuntu
libvirt host that runs a Home Assistant VM, without the operator typing commands
relayed through chat. On 9 December 2026, a Zigbee outage and a HeishaMon outage were both
caused on that host: USB passthrough was pinned to a stale address, and the VM
used a NAT network. Every fix, including a password recovery, was typed by hand
at the host. The Claude SDK chat cannot reach the host: its outer OS sandbox
denies `~/.ssh` and Connections has no SSH type. Typing a public key by hand was
rejected as impractical.

This adds an **SSH host** type to the Apple Keychain service connections
([keychain-connections.md](../keychain-connections.md)). It uses the same custody
model as Home Assistant and Jira: the trusted controller holds the credential,
the agent never sees it, and access and commands go through Mitzo approval cards.

## Threat model

A credential that can run commands as root on a home host is the most dangerous
thing Mitzo will hold. On the first target, membership of the `libvirt` group alone
is root-equivalent: a VM definition can mount the host filesystem. The design
therefore treats the connection as **root on that host** and makes the approval
card, not the account's privileges, the primary control. Host-side restrictions
reduce damage if Mitzo is compromised.

| Asset         | Threat                                                                                                                                              | Control                                                                                                                                                                                                                                                                                                                                   |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Private key   | Read by an agent, tool, log, workspace, backup or OpenShell sandbox                                                                                 | Generated in the controller and stored only as a Mitzo-owned Keychain item. Read only in-process at execution time, after grant checks. Never returned by any tool, logged, or written to disk. The existing outer SDK sandbox denies Keychain and controller state.                                                                      |
| Host          | **Prompt-injected agent.** Host output, HA entity names, logs and web pages are untrusted text that can steer an agent toward a destructive command | Per-command card shows the exact bytes that will run, not the agent's summary. No heuristic "safe command" detection. Only operator-declared read-only entries may skip a card, and only in Auto (D2). Output is returned as data.                                                                                                        |
| Host          | Man-in-the-middle or DNS rebinding sends the credential and commands to the wrong host                                                              | Host key pinned at setup after fingerprint confirmation; a mismatch fails closed. DNS is resolved once and each address is checked; the controller opens the TCP socket to the checked address itself.                                                                                                                                    |
| Host          | Stolen key used from elsewhere                                                                                                                      | `authorized_keys` line carries `restrict` (no PTY, forwarding, agent or X11) and, by default, `from="<controller tailnet address>"` (D5). Optional host-side forced command (D3).                                                                                                                                                         |
| Host          | Pivot: port forwarding, agent forwarding, outbound tunnels through the host                                                                         | `restrict` on the key; the client requests no forwarding, agent or X11. Outbound network commands such as `curl` remain possible and need a card.                                                                                                                                                                                         |
| Approval      | Approval fatigue leads to rubber-stamping                                                                                                           | Read-only operator entries can proceed in Auto (D2). Cards highlight `sudo`, redirection and destructive verbs visually but never auto-approve. One card per command; no "allow all for session" for free-form commands.                                                                                                                  |
| Approval      | Hijacked Mitzo browser session approves commands                                                                                                    | **Residual.** Mitzo authentication is the boundary. Setup, re-pinning, policy widening and key export of the install line require a recent passphrase reauthorization, as for other Keychain connections.                                                                                                                                 |
| Controller    | Compromised same-user process on the Mac                                                                                                            | **Residual.** It can read the key, as with every Keychain connection. `from=` and host-side forced command limit its use. The only complete revocation is removing the `authorized_keys` line.                                                                                                                                            |
| Network scope | Connection used as a scanner or against cloud metadata or loopback services                                                                         | Private destinations only by default (see Network scope). Loopback, link-local, metadata, multicast and reserved addresses are never allowed.                                                                                                                                                                                             |
| Supply chain  | SSH client library compromise                                                                                                                       | One dependency (`ssh2`, D7), pinned to an exact version in `package.json` and the lockfile. Mitzo's own SSH handler sources are registered in `reviewed-handler-artifacts.ts`; that registry fingerprints repository sources, not npm packages. No shelling out to `/usr/bin/ssh`, so no `~/.ssh/config`, agent or known_hosts influence. |

Out of scope: interactive shells, file transfer (SCP/SFTP), port forwarding,
password authentication, importing an existing private key, and persistent
connections. Each would need its own reviewed addition.

## Connection record

The record lives in a new `ssh_host_connections` table, which holds SQLite metadata
only and no secret values. It sits beside the credential connection tables in the
same controller-private metadata directory.

- `kind: "ssh-host"`, `label`, `address` (IP or DNS name), `port` (default 22), `username`.
- `hostKey`: algorithm, SHA-256 fingerprint and public key blob, plus `pinnedAt`.
- `publicKey`: the generated OpenSSH public key line (not secret), plus `keyGeneration`
  (1, then incremented by each rotation).
- `commentTag`: `mitzo-<namespace>-<connectionId>-k<keyGeneration>`. It identifies
  one specific key line on the host, so a rotated key never collides with its predecessor.
- `commandPolicy`:
  - `mode`: `shell` (free-form command string), `allowlist` (argv must match an entry) or `forced-command`.
  - `entries`: `{ argv: string[], readOnly: boolean, label }`. These are set only by the operator
    in the setup UI and are never proposed or edited by an agent tool. Matching rules
    are in [Approvals and modes](#approvals-and-modes).
  - `defaultTimeoutSeconds` (30) and `maxTimeoutSeconds` (120; operator may raise to 600).
- `network`: `allowPublicNetwork` (default false) and `fromRestriction` (D5).
- `status`: `pending_install`, `active`, `disabled`, `host_key_changed` or `deleted`, plus `revision`.

The private key is a Mitzo-owned Keychain item. The record stores the exact vault
reference returned by `CredentialVault.save`: `mitzo.connection.<id>` for the first
key, and `mitzo.connection.<id>-k<keyGeneration>` after a rotation. Cleanup always
targets the stored reference, never a reconstructed name. The key is never linked
to an existing Keychain item and never imported.

Setup reuses `PrepareConnectionSetup` with a new `profile: "ssh-host"`. Setup
writes, re-pinning and policy changes go through the existing passphrase-gated
setup routes and increment the revision. An increment revokes all chat grants,
as the existing rotation and scope changes do.

## Keypair generation and private key custody

1. On setup completion, the controller generates an **Ed25519** keypair in-process.
2. The private key is serialized as OpenSSH PEM and passed directly to
   `vault.save`. Like every Keychain connection credential, it crosses the
   existing `CredentialVault` string interface to the Keychain helper. It exists
   only in controller memory for that call. It never enters a log field, a tool
   result, an error message, SQLite, a temporary file or a workspace.
   Sanitized structured logs record only the connection ID, stage and code.
3. The public key line is stored in metadata and shown to the operator.
4. At execution time, after grant, mode and revision checks, the controller reads
   the key from the vault and passes it to the in-process SSH client for that one
   connection. The key is held in no cache or long-lived reference.
   JavaScript cannot guarantee that memory is zeroed, so the controller process
   stays within the trusted host boundary, as for other Keychain credentials.

If `vault.save` fails after generation, the key is discarded and setup reports
`key_store_failed`; nothing is installable. If metadata persistence fails after
the save, the controller removes the item (existing `createVerified` pattern).
Regression tests assert that the private key bytes appear in no tool result,
error, log line or public record.

## Public-key install from a phone, with no typing

The operator should not need to type the key. The setup card (the existing
`ConnectionSetupCard`) shows a **host install script** with the following parts:

```bash
# Generated per connection. Run once on the host as an administrator.
sudo bash -euo pipefail <<'MITZO'
id mitzo >/dev/null 2>&1 || useradd --create-home --shell /bin/bash mitzo
usermod -p '*' mitzo                  # no usable password; key login still works with UsePAM no
install -d -m 700 -o mitzo -g mitzo ~mitzo/.ssh
LINE='restrict,from="<controller-tailnet-address>" ssh-ed25519 AAAA... mitzo-default-<id>-k1'
grep -qxF "$LINE" ~mitzo/.ssh/authorized_keys 2>/dev/null || echo "$LINE" >> ~mitzo/.ssh/authorized_keys
chown mitzo:mitzo ~mitzo/.ssh/authorized_keys; chmod 600 ~mitzo/.ssh/authorized_keys
# optional: sudoers drop-in chosen in setup (see Sudo strategy), checked with visudo -cf
for k in /etc/ssh/ssh_host_*_key.pub; do ssh-keygen -lf "$k"; done   # fingerprints to compare
MITZO
```

The script is idempotent: its guard matches the exact full key line, so a re-run
adds nothing and a rotated key (new tag `…-k2`) is appended. It only appends Mitzo's
own line. It prints every host key fingerprint, so the operator can compare whichever
algorithm was pinned. `usermod -p '*'` leaves the account with no usable password
(D1) without locking it. `passwd -l` would block public-key login on hosts running
sshd with `UsePAM no`. The script relays no password through chat: the operator's
own `sudo` password is typed locally.

Three ways to get it onto the host without typing the key (D4):

1. **Copy** on the phone, then paste into any shell on the host, such as a phone SSH
   app or a remote desktop session.
2. **Short enrollment URL** opened in the host's own browser. On 9 December the
   operator copied commands into a terminal from the host's browser. The URL is
   about 40 characters, for example `http://<mitzo-tailnet-name>/e/K7Q2-M9XD`. It
   shows only the script and a Copy button and needs no Mitzo login.
3. **Short command** typed on the host:
   `curl -fsS http://<mitzo-tailnet-name>/e/K7Q2-M9XD/install.sh | bash`. Per D4
   this route is built only if Dimitri asks for it, under the same rules as the URL.

The enrollment route is **tailnet-only**. The script it serves runs as root, so its
integrity matters more than its secrecy, which is low: it contains only the public key.

- **Integrity.** Plain HTTP is acceptable only because Tailscale's WireGuard tunnel
  authenticates and encrypts the path. The controller serves `/e/*` only on a
  listener bound to its own tailnet addresses (`100.64.0.0/10` or Tailscale ULA).
  It also checks that both the local and the peer address of each request are
  tailnet addresses. Requests arriving on a LAN, loopback or public interface get
  404, so a same-LAN attacker cannot tamper with or spoof the script. Without a
  tailnet address the route is unavailable and setup offers only Copy. An HTTPS
  listener with a Tailscale certificate is an allowed alternative and follows the
  same tailnet-only rule.
- **Token lifetime.** The token (8 random base32 characters, about 40 bits) expires
  after 15 minutes, or immediately when Verify succeeds or the setup is cancelled.
  Viewing it does not consume it. Link-preview bots and browser prefetches therefore
  cannot burn the token. They also cannot reach a tailnet-only listener. A prefetch
  learns only the public key. Failed lookups are rate-limited per peer address.

Password bootstrap, where Mitzo logs in once with the host password to install the
key, is **not** proposed. It would make Mitzo hold a host password and depends
on `PasswordAuthentication`.

After the script runs, the operator taps **Verify**. The controller connects, checks
the pinned host key (next section), authenticates with the new key and runs a fixed
`true`. It sets the connection `active` only after this succeeds.
Failures surface `authentication_failed` or `host_unreachable` on the card and
retain the install script.

## Host key pinning

- **Pinning at setup.** Before any credential is used, the controller performs a
  key exchange without authenticating and records the host key. The card shows the
  algorithm and SHA-256 fingerprint with the last characters emphasized. The
  install script prints all of the host's fingerprints, so the operator compares
  the matching line on one screen. The operator confirms explicitly; there is no
  automatic trust-on-first-use.
- **Algorithm pinning.** The probe offers Ed25519, then ECDSA, then RSA (SHA-2).
  After pinning, only the pinned algorithm is offered in the `serverHostKey` list,
  so algorithm negotiation cannot produce a false mismatch or a downgrade.
- **Mismatch fails closed.** Before authentication, the client compares the
  presented key with the pin. On mismatch, it disconnects without sending the
  key's signature or any command. The call returns `host_key_mismatch` with the
  expected and presented fingerprints. The connection moves to
  `host_key_changed`, which revokes all grants and cancels pending cards. An
  agent cannot override this.
- **Re-pinning** is an operator setup action behind a passphrase reauthorization. It shows
  the old and new fingerprints and why they may differ (reinstall, key rotation
  or interception), and increments the revision.

## Exec tool

New native connection tool **`SshExec`**, beside `ConnectionRequest`:

```ts
{ connectionId: string,
  argv?: string[],          // preferred; each element quoted exactly once
  command?: string,         // shell mode only; exactly one of argv/command
  timeoutSeconds?: number,  // ≤ connection maxTimeoutSeconds
  reason: string }          // shown on the card as agent-supplied
```

Bounds:

| Bound           | Value                                                                                                                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Commands        | One per call, over an SSH `exec` channel. No PTY is requested, and the key's `restrict` refuses one anyway. No shell channel, subsystem, forwarding, agent or env requests.                                                 |
| Input           | stdin is closed immediately (EOF), so prompts such as a `sudo` password fail fast instead of hanging.                                                                                                                       |
| Command size    | 4 KiB after quoting. NUL and other control characters except tab are rejected. Newlines are rejected, so the card shows exactly what runs.                                                                                  |
| argv quoting    | Each element is POSIX single-quoted by the controller. In `allowlist` mode only `argv` is accepted, so shell metacharacters cannot extend an approved prefix (`virsh list; rm …`).                                          |
| Connect timeout | 10 s, covering TCP, key exchange and authentication.                                                                                                                                                                        |
| Exec timeout    | Default 30 s, capped by `maxTimeoutSeconds`. On expiry the client sends `signal KILL`, closes the channel and returns `exec_timeout` with `mayHaveApplied: true`.                                                           |
| Output          | Each of stdout and stderr is captured to 256 KiB. Beyond that, data is drained and discarded and `truncated` is set. Results go through the existing tool-output projection (8 KiB preview, `ReadToolOutput` for the rest). |
| Sanitizing      | Output is UTF-8 with replacement characters. ANSI escapes and control characters except `\n` and `\t` are stripped before display.                                                                                          |
| Concurrency     | One running command per chat per connection and two per connection overall; extra calls return `busy`. Every call uses a fresh TCP connection; nothing persists between calls.                                              |
| Cancellation    | Chat Stop, mode downgrade, grant revocation or disable aborts the channel: `cancelled`, with `mayHaveApplied: true` once the exec request was sent.                                                                         |

A remote process can outlive a closed channel: without a PTY there is no SIGHUP.
The result says so. In `forced-command` mode the host gate wraps every command in
`timeout --kill-after=5 <n>`. In `shell` mode the agent is told to do the same for
long operations.

The result returns `exitCode` or `signal`, `durationMs`, `stdout`, `stderr`,
`truncated` and `auditId`. A non-zero exit is a successful call with that exit
code, not a tool error.

### Command policy modes

- **`shell`**: free-form command or argv, each with a card (below). This is required
  for troubleshooting like the 9 December incidents, which needed ad-hoc commands.
- **`allowlist`**: the call must use `argv`, and that argv must start with an operator
  entry's `argv`. Anything else returns `command_not_allowed` without a card. A prefix
  match only makes a command eligible; it still needs its card, unless it is an exact
  `readOnly` match (next section).
- **`forced-command`**: the key line becomes
  `restrict,command="/usr/local/lib/mitzo/ssh-gate",from=…`. A small gate script,
  installed by the setup script, reads `SSH_ORIGINAL_COMMAND`, matches it against a
  host-side allowlist file owned by root, applies `timeout` and logs to syslog. It
  enforces the allowlist on the host even if Mitzo is compromised. The Mitzo-side
  allowlist must mirror it, and setup verification checks that it does.

## Approvals and modes

Two approvals, each through the existing shared permission handler:

1. **Session access.** `RequestConnectionAccess` is unchanged: a forced card in every
   mode, bound to the exact chat and connection revision. The card shows host,
   user, address, command mode and allowlist summary. Grants survive reconnects and
   restarts and are revoked by any revision change.
2. **Per command.** Each `SshExec` call raises a forced card (pattern:
   `server/connections/capabilities/approval.ts`). The title is "Run on
   `<connection>`?". The card shows `user@address`, the exact quoted command in
   monospace, the timeout and the agent's reason labelled as agent-supplied. It
   shows badges for `sudo`, redirection or pipes, and operator-declared read-only.
   The only actions are **Allow once** and **Deny**: no session reuse for commands.
   An expired card does not run and returns `approval_expired`; the agent may ask
   again only when the user returns.

| Command                                                              | Ask  | Agent | Auto                                 |
| -------------------------------------------------------------------- | ---- | ----- | ------------------------------------ |
| `argv` exactly equal to an operator-declared `readOnly` entry        | card | card  | **proceed** with `policy` audit (D2) |
| Any other command: prefix match, extra arguments or `command` string | deny | card  | card                                 |

Nothing destructive skips a card in any mode. Policy admission without a card applies
only when all of these hold:

- the call uses structured `argv`, never a `command` string, and Mitzo does not
  tokenize free-form strings to look for a match;
- the argv is **element-for-element identical** to a `readOnly` entry: same
  length, no extra or reordered arguments;
- the chat is in Auto.

A prefix match is not enough, because appended arguments can change what a command
does: `find /var/log` plus `-delete`, or `journalctl …` plus `--vacuum-size`. Those
calls fall into the carded row. "Read-only" is never inferred from the command
text: `systemctl status` and `systemctl restart` differ by one word. Only the
operator's explicit entry counts. A variant such as `journalctl -u ha-mqtt-forward
-n 200` is declared as its own entry. Argument patterns are not supported, because
an exact list is the narrowest form that meets D2. This is a stricter reading of
the recommendation's "exact argv prefix" wording in D2 and narrows, never widens, what skips a card. Auto admission uses the
existing `hostPolicy` route (`server/mode-admission.ts`). It is re-observed at
admission; a mode drop re-decides through the card.

## Audit and failure codes

Every `SshExec` call, including denied, refused and failed calls, writes an
`ssh_exec_audit` row in the connection store:

`id, connection_id, connection_revision, session_id, tool_use_id, command (exact
quoted bytes, ≤ 4 KiB), approval (card | auto-policy:<entry> | denied | expired),
host_key_sha256, started_at, duration_ms, exit_code, signal, outcome_code,
stdout_bytes, stderr_bytes, truncated`.

Output content is **not** stored (D6); it remains in the chat transcript. Command
text is treated as **sensitive**, because an approved command can carry a token
(`curl -H 'Authorization: …'`):

- It is stored only in the controller-private metadata database. The outer SDK
  sandbox already denies agents access to that directory.
- It is never written to the pino log line (`module: ssh-exec`). That line carries
  the other fields, and its trace IDs correlate it with the permission audit.
- It is shown only in the authenticated Connections UI (Connections → SSH host →
  **Recent commands**, with session links).
- It is never returned by an agent tool.
- Known credential shapes (`Authorization:`/`Cookie:` header values,
  `password=`/`token=` parameters, `user:pass@` URL userinfo) are replaced with
  `[redacted]` before the row is written. The digest of the exact approved bytes
  is kept alongside for correlation.
- A daily sweep deletes rows older than 180 days, and Delete removes them with
  the connection's other metadata after the operator confirms.

Agents are instructed never to put secrets in commands. The per-command card shows
the exact text, so the operator can deny one that does.

Failures return structured results with `code`, `retry` hint and `mayHaveApplied`,
never empty output. They reuse `ConnectionRequestError` names where they match:

| Code                                      | Meaning                                                             | mayHaveApplied |
| ----------------------------------------- | ------------------------------------------------------------------- | -------------- |
| `access_denied`                           | No grant for this chat and revision                                 | no             |
| `mode_denied`                             | Ask ceiling or policy refusal                                       | no             |
| `command_not_allowed`                     | Outside the allowlist, or invalid characters or size                | no             |
| `approval_denied` / `approval_expired`    | Card denied or expired                                              | no             |
| `destination_blocked`                     | Address outside the network scope                                   | no             |
| `host_unreachable` / `connect_timeout`    | TCP failure or timeout                                              | no             |
| `host_key_mismatch` / `host_key_unpinned` | Pin check failed or the connection is not yet pinned                | no             |
| `authentication_failed`                   | Key refused: not installed, removed, or `from=` mismatch            | no             |
| `channel_failed`                          | Exec channel refused, for example by a forced-command gate          | no             |
| `exec_timeout`                            | Command exceeded its timeout                                        | yes            |
| `cancelled`                               | Stop, downgrade, revoke or disable during the call                  | yes, if sent   |
| `connection_lost`                         | Transport failed after the exec request                             | yes            |
| `busy`                                    | Concurrency limit                                                   | no             |
| `connection_disabled`                     | Disabled, `host_key_changed` or deleted                             | no             |
| `key_unavailable`                         | Keychain locked or item missing: "Unlock Apple Keychain on the Mac" | no             |

## Network scope

SSH inverts the HTTP default:

- **Allowed by default:** RFC1918 (`10/8`, `172.16/12`, `192.168/16`), Tailscale/CGNAT
  `100.64.0.0/10` and IPv6 ULA `fc00::/7`, which includes Tailscale's `fd7a:115c:a1e0::/48`.

The predicate is `isAllowedSshHostAddress(address, allowPublicNetwork)`. It returns
`allowPublicNetwork` for any canonical public unicast address
(`canonicalPublicDnsAddress`). Otherwise it returns
`isAllowedConnectionAddress(address, true)`. The second argument of that existing
function means "also allow private". Called alone it would admit public
addresses, so it is never used by itself here. Tests prove that a public address
is rejected by default and accepted only when widened.

- **Public unicast:** only when the operator sets `allowPublicNetwork` in setup
  (passphrase-gated, increments the revision, shown on the access card).
- **Never:** loopback, link-local (`169.254/16`, `fe80::/10`), cloud metadata,
  multicast and reserved ranges, as in the existing policy.

DNS names, for example a MagicDNS name, are resolved once per call. Every returned
address must pass, and the controller connects its own socket to a checked address
(no rebinding window). The test-only loopback allowance needed for a local `sshd`
is injected through the store's constructor and is unreachable from configuration.

## Sudo strategy

Passwords are never relayed through chat, setup cards or the agent.

**Decided (D1, Dimitri, 9 December 2026):** use a dedicated `mitzo` account with
a locked password, and sudo rules that name exact `virsh` and service commands.
There is no blanket sudo. "Locked password" is implemented as **no usable
password** (`usermod -p '*'`), not `passwd -l`. A `passwd -l` lock blocks key login
on hosts running sshd with `UsePAM no`.

The account is still **effectively root** on the first host, and this spec says
so openly. The 9 December fix required editing the VM's libvirt configuration.
Any route that allows that edit is root-equivalent: a `virsh define` rule, `virsh
edit` or `libvirt` group membership. A domain definition can attach host devices
and filesystems. Tight sudo rules narrow mistakes. They do not contain a hostile
or prompt-injected command sequence. The real controls are:

- a card for every command that is not an operator-declared read-only entry;
- the `ssh_exec_audit` record;
- the key restricted to the controller's address (D5).

- Connect as the **dedicated `mitzo` account**, not the operator's own account.
  It has no usable password (`usermod -p '*'`, see the install script), and its
  `authorized_keys` holds only Mitzo's lines.
- Use **group membership** only for routine reads, for example `systemd-journal`
  for `journalctl`. Do not add `mitzo` to `libvirt`. VM access goes through the
  named sudo rules below, so each privileged command appears explicitly in sudoers
  and on the card.
- Privileged actions use a **sudoers drop-in with exact commands**, `NOPASSWD`,
  validated with `visudo -cf`, for example `/etc/sudoers.d/mitzo`:

  ```sudoers
  # Exact argv only; no wildcards in arguments.
  mitzo ALL=(root) NOPASSWD: /usr/bin/virsh list --all
  mitzo ALL=(root) NOPASSWD: /usr/bin/virsh dumpxml haos
  mitzo ALL=(root) NOPASSWD: /usr/bin/virsh start haos, /usr/bin/virsh shutdown haos
  # VM configuration edits: root-equivalent by design (see above). The agent writes
  # the reviewed XML to a mitzo-owned staging path, then defines it.
  mitzo ALL=(root) NOPASSWD: /usr/bin/virsh define /var/lib/mitzo/staged/haos.xml
  mitzo ALL=(root) NOPASSWD: /usr/bin/systemctl restart ha-mqtt-forward.service
  ```

- Commands use `sudo -n`, which fails rather than prompting. With stdin closed,
  a missing rule returns a clear non-zero exit instead of hanging.
- The setup UI and the session access card state that this connection is
  root-equivalent whenever a configuration-editing rule such as `virsh define` is
  installed. A blanket `ALL` rule is not offered by the install script.

## Revocation

- **Revoke one chat**: existing per-session revoke; in-flight commands are cancelled.
- **Disable**: all grants revoked, in-flight channels closed, pending cards cancelled.
  The key is retained so the connection can be re-enabled.
- **Delete**: disables, then removes every Mitzo-owned Keychain item the record
  references, using the stored vault references. Mitzo can no longer authenticate.
  The record is retained as `deleted`. Audit rows are kept until the 180-day sweep,
  unless the operator chooses to purge them. The UI shows the removal command for
  the host. It matches every key generation of this connection by the tag prefix:

  ```bash
  sudo sed -i -E '/ mitzo-default-<id>-k[0-9]+$/d' ~mitzo/.ssh/authorized_keys
  sudo rm -f /etc/sudoers.d/mitzo   # if installed
  ```

  It also says that host-side removal is the only complete revocation if the Mac
  itself may be compromised.

- **Rotate**: generates a new keypair with the next `keyGeneration`. It saves the
  key under a new vault reference, issues a new install script whose line ends in
  `…-k<n+1>`, and increments the revision, which revokes grants. The script's
  exact-line guard appends the new line next to the old one. The new key becomes
  active after Verify succeeds with it. The old Keychain item is then removed. The
  UI shows the command that removes only the old generation:
  `sudo sed -i '/ mitzo-default-<id>-k<n>$/d' ~mitzo/.ssh/authorized_keys`. Until
  the operator runs it, the old line stays valid on the host, but Mitzo no longer
  holds its private key.

## Slices and acceptance mapping

The feature's acceptance criteria, as recorded on Telos item `09e16e7c0f561379`:

1. Connections offers an SSH host type with address, port, username and an optional
   allowlist or forced-command mode. Tailscale and RFC1918 destinations work, and
   loopback, metadata and link-local destinations stay blocked.
2. Mitzo generates a per-connection keypair. The private key is stored only in Mitzo
   secret storage and never appears in agent context, tool results, logs or workspace files.
3. The operator installs the public key without typing it, verified from a
   phone-driven flow.
4. The host key is pinned at setup after explicit fingerprint confirmation; a later
   mismatch fails closed with a clear diagnostic.
5. An agent tool runs one command per call, with an enforced timeout and output
   limit, only after session access approval. It honors Ask/Agent/Auto and command cards.
6. Every execution is audited (connection, command, exit code, duration, session).
   Failures produce structured, observable errors.
7. A documented sudo strategy relays no passwords through chat and includes a
   scoped `virsh` rule example.
8. Deleting the connection revokes Mitzo's use of the key, and the UI shows how to
   remove the `authorized_keys` line.
9. Automated tests cover key generation, pinning, success and failure paths and
   output limits against a local `sshd` target, and CI is green.
10. End to end, an agent in a Mitzo Claude SDK chat runs `virsh list --all` on the
    first host after approval, and the result is shown in chat.
11. Merged through the Centaur clean-LGTM merge gate on the exact head.

Each slice is one session and one PR, test-first, and merged through the Centaur
clean-LGTM gate (criterion 11 applies to every slice).

| Slice                                | Delivers                                                                                                                                                                                                          | Criteria |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| S1 Catalog and custody               | `ssh-host` record and setup profile, Ed25519 generation, Keychain save, public line rendering, network scope with tests, SSH library dependency (D7), reviewed-handler registration                               | 1, 2, 9  |
| S2 Install and pinning               | Install script and enrollment URL or command (D4), fingerprint probe and confirmation card, pin storage, Verify, mismatch fail-closed and re-pin; tests with an in-process SSH server and one real `sshd` journey | 3, 4, 9  |
| S3 Bounded exec, approvals and audit | `SshExec`, grants, per-command card, mode table, quoting, timeouts, output caps, cancellation, `ssh_exec_audit`, failure codes, Recent commands list                                                              | 5, 6, 9  |
| S4 Policy modes, sudo and revocation | Allowlist and read-only entries, forced-command gate, sudo setup options, delete and rotate with `authorized_keys` guidance, user documentation                                                                   | 1, 7, 8  |
| S5 End-to-end on the first host      | With the operator present: enroll from the phone, verify pin, run `virsh list --all` from a Claude SDK chat after approval; record the evidence                                                                   | 3, 10    |

Criterion 9 (CI green with `sshd` coverage) accrues across S1 to S4. Most cases use
an in-process SSH server fixture. One real OpenSSH `sshd` journey on an ephemeral
port proves interoperability; its availability on CI runners is checked in S2. No
slice touches a real host before S5.

## Decisions

Dimitri decided D1 directly on 9 December 2026 in the feature lead chat, with the
wording recorded under Sudo strategy. He decided D2 to D8 as recommended ("all as
recommended on ssh spec", about 13:57Z on 9 December, relayed by the Mitzo seat term).
The D5 `from=` lock is included. In D4, the typed `curl … | bash` route is not
built unless he asks for it.

| #   | Decision                                         | Decided                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Which host account and sudo policy?              | **Decided 9 Dec:** dedicated `mitzo` user with no usable password (`usermod -p '*'`, not `passwd -l`), exact-named `virsh` and service sudo rules, no blanket sudo. VM configuration edits are openly root-equivalent; the controls are per-command cards, the audit record and D5 (see Sudo strategy).   |
| D2  | May Auto run read-only commands without a card?  | **Decided 9 Dec:** **Yes, but only operator-declared `readOnly` allowlist entries**, matched as an exact, complete `argv` (see Approvals and modes), with a `policy` audit row. Ask and Agent still card them. This follows Dimitri's 7 Dec direction against Auto card noise. Nothing else skips a card. |
| D3  | Command mode for the first host?                 | **Decided 9 Dec:** `shell` mode with a card per command, plus read-only entries such as `virsh list --all`, `virsh dumpxml haos`, `journalctl -u … -n 200` and `lsusb`. Ad-hoc troubleshooting needs free-form commands. Offer `forced-command` for hosts that need a host-enforced allowlist.            |
| D4  | How do you get the install script onto the host? | **Decided 9 Dec:** The short enrollment URL opened in the host's browser (what worked on 9 Dec), plus copy-to-clipboard. Add the `curl … \| bash` command over Tailscale only if you want it. No password bootstrap.                                                                                      |
| D5  | Restrict the key to Mitzo's address (`from=`)?   | **Decided 9 Dec:** Yes, the controller Mac's Tailscale address, and connect over Tailscale rather than the LAN address. A stolen key is then useless elsewhere. The cost is that it stops working if the Mac's tailnet address changes, until re-installed.                                               |
| D6  | Store command output in the audit?               | **Decided 9 Dec:** No: metadata only (command, exit, duration, byte counts, session), kept 180 days. Output stays in the chat transcript. Storing output would copy host secrets into another store.                                                                                                      |
| D7  | Which SSH client implementation?                 | **Decided 9 Dec:** The `ssh2` npm library in-process: in-memory key, host-key callback, no PTY, and no influence from `~/.ssh`, agent or config. The alternative is `/usr/bin/ssh` with a per-call private agent socket, which adds a process boundary and a key-in-agent window.                         |
| D8  | Maximum command timeout?                         | **Decided 9 Dec:** Default 30 s and maximum 120 s per connection, raisable by the operator to 600 s for operations such as upgrades. Longer work should be a host-side systemd unit that the agent starts and then polls.                                                                                 |
