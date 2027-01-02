# Work items for the new application's gateway

The new application (`mitzo-core`) shows work items in its Work tab. Its gateway
forwards the owner's reads and edits to this server, which holds them in Telos.
`server/work-items-gateway.ts` serves the six operations it forwards:

| Operation        | What it does                                                 |
| ---------------- | ------------------------------------------------------------ |
| `items/list`     | List and search                                              |
| `items/get`      | Read an item                                                 |
| `items/edit`     | Edit the brief against a revision                            |
| `items/update`   | Add an update and change the state, against a revision       |
| `artifacts/find` | List an item's documents                                     |
| `artifacts/read` | Read a document by range, at most 512 KiB of it in an answer |

Each is `POST http://127.0.0.1:3103/work-items/{operation}` with a JSON body. The
shapes are the new application's contract, in `mitzo-core`'s
`apps/client/src/data/work/types.ts`. Do not extend them here: a separate service
is planned to serve the same contract later.

The operations use the existing Telos stores in this process, with their revision
checks, request-ID receipts and children-before-parent rule. Updates from the
gateway carry the writer `mitzo-core-gateway`.

## Who can reach it

- It is a listener of its own on `127.0.0.1`. The main application does not serve
  these paths, so its local-network and tailnet addresses never carry them.
- It takes one credential, in `X-Internal-Token`, read at start-up from a file
  that only its owner can read. That credential opens nothing else. The internal
  token and a sign-in are refused here, and the route stays off if the file holds
  the internal token.
- A caller from another address, or one relayed by a proxy, is refused. Do not
  put this port behind `tailscale serve` or another proxy.

## Settings

| Setting                            | Meaning                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------ |
| `MITZO_WORK_ITEMS_CREDENTIAL_FILE` | Absolute path of the credential file, mode 600. Unset, the route is off. |
| `MITZO_WORK_ITEMS_PORT`            | The port on `127.0.0.1`. Default `3103`.                                 |

## Refusals and failures

An error answer is `{"ok": false, "error": "…"}`.

| Status | When                                                                                                                        |
| ------ | --------------------------------------------------------------------------------------------------------------------------- |
| 400    | Input the operation does not take                                                                                           |
| 401    | No credential, or a wrong one                                                                                               |
| 403    | The caller is not on this machine                                                                                           |
| 404    | No such item, document or operation                                                                                         |
| 409    | A stale revision, unfinished children, a request ID reused with other input, archived work, or a document kept private here |
| 503    | The store cannot be used. Never an empty list in its place                                                                  |

The log (`module` `work-items-gateway`) names each failure with a stable `code`,
and never the credential or an item's content:

| Code                             | Meaning                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `work_items_route_on`            | The listener started                                                                                                     |
| `work_items_route_not_started`   | The route is off; `reason` says why, for example `credential_file_open_to_others` or `port_in_use`. Mitzo itself runs on |
| `work_items_listener_failed`     | The listener reported an error after it started                                                                          |
| `work_items_credential_refused`  | A caller had no credential or a wrong one                                                                                |
| `work_items_caller_not_loopback` | A caller from another address, or through a proxy                                                                        |
| `work_items_store_unavailable`   | An operation could not use the store                                                                                     |
| `work_items_answer_too_large`    | A read was longer than the 4 MiB the gateway takes                                                                       |
| `work_items_store_close_failed`  | The store did not close cleanly after an operation                                                                       |

## Switch it on

Run these on the Mac. Each block stops at its first failure, can be run again,
and never prints the credential.

Both this and switching it off change the runtime `.env`, the one that
`scripts/create-release.sh` copies into each release. Name its directory first; a
change to the running release's own copy is lost at the next update:

```bash
export MITZO_RUNTIME_ROOT=/path/to/the/runtime/root
```

**1. Before updating Mitzo**, make the credential and add the setting:

```bash
bash <<'SH'
set -euo pipefail
ENV_FILE="${MITZO_RUNTIME_ROOT:?set it to the directory of the runtime .env}/.env"
TOKEN="$HOME/.mitzo/work-items-gateway-token"
[ -f "$ENV_FILE" ] || { echo "STOP: $ENV_FILE does not exist"; exit 1; }
[ -s "$TOKEN" ] || (umask 077; openssl rand -hex 32 > "$TOKEN")
chmod 600 "$TOKEN"
if grep -q '^MITZO_WORK_ITEMS_CREDENTIAL_FILE=' "$ENV_FILE"; then
  echo "OK: the setting was already there"
else
  printf '\nMITZO_WORK_ITEMS_CREDENTIAL_FILE=%s\n' "$TOKEN" >> "$ENV_FILE"
  echo "OK: setting added"
fi
echo "Now update Mitzo, then run block 2."
SH
```

**2. After updating Mitzo**, check that the route answers, back up
`gateway.json`, add its `work_items` block and restart the gateway. If the gateway
does not come back, the backup is restored:

```bash
bash <<'SH'
set -euo pipefail
GW="$HOME/.mitzo-app/gateway/gateway.json"
TOKEN="$HOME/.mitzo/work-items-gateway-token"
URL="http://127.0.0.1:3103/work-items"
AGENT="gui/$(id -u)/dev.mitzo.app.gateway"
CODE="$(printf 'X-Internal-Token: %s\n' "$(cat "$TOKEN")" |
  curl -sS -o /dev/null -w '%{http_code}' -H @- -H 'Content-Type: application/json' \
    -d '{"limit":1}' "$URL/items/list")"
[ "$CODE" = 200 ] || { echo "STOP: Mitzo answered $CODE; nothing was changed"; exit 1; }
echo "OK: Mitzo serves work items"
BACKUP="$GW.before-work-items.$(date +%Y%m%d-%H%M%S)"
cp -p "$GW" "$BACKUP"
echo "OK: backup at $BACKUP"
LISTEN="$(python3 - "$GW" "$URL" "$TOKEN" <<'PY'
import json, os, sys
path, url, token = sys.argv[1:]
with open(path) as f:
    config = json.load(f)
listen = config["listen"]
config["work_items"] = {"url": url, "credential_file": token}
new = path + ".new"
fd = os.open(new, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(config, f, indent=2)
    f.write("\n")
os.replace(new, path)
print(listen)
PY
)"
launchctl kickstart -k "$AGENT"
for _ in $(seq 20); do
  sleep 1
  CODE="$(curl -sk -o /dev/null -w '%{http_code}' "https://$LISTEN/api/me" || true)"
  [ "$CODE" = 401 ] && { echo "OK: the gateway is back. Open Work in the new app."; exit 0; }
done
cp -p "$BACKUP" "$GW"
launchctl kickstart -k "$AGENT"
echo "STOP: the gateway did not come back; the old gateway.json is restored"
exit 1
SH
```

The block it adds to `gateway.json`:

```json
"work_items": {
  "url": "http://127.0.0.1:3103/work-items",
  "credential_file": "/Users/YOU/.mitzo/work-items-gateway-token"
}
```

## Switch it off

This takes effect in the new application at once. The listener itself stops at
Mitzo's next update, and until then nobody holds its credential:

```bash
bash <<'SH'
set -euo pipefail
GW="$HOME/.mitzo-app/gateway/gateway.json"
ENV_FILE="${MITZO_RUNTIME_ROOT:?set it to the directory of the runtime .env}/.env"
[ -f "$ENV_FILE" ] || { echo "STOP: $ENV_FILE does not exist"; exit 1; }
BACKUP="$GW.with-work-items.$(date +%Y%m%d-%H%M%S)"
cp -p "$GW" "$BACKUP"
echo "OK: backup at $BACKUP"
python3 - "$GW" <<'PY'
import json, os, sys
path = sys.argv[1]
with open(path) as f:
    config = json.load(f)
config.pop("work_items", None)
new = path + ".new"
fd = os.open(new, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as f:
    json.dump(config, f, indent=2)
    f.write("\n")
os.replace(new, path)
PY
launchctl kickstart -k "gui/$(id -u)/dev.mitzo.app.gateway"
sed -i '' '/^MITZO_WORK_ITEMS_CREDENTIAL_FILE=/d' "$ENV_FILE"
rm -f "$HOME/.mitzo/work-items-gateway-token"
echo "OK: off. The Work tab now says the service cannot be reached."
SH
```
