#!/bin/bash
# Give a new release the live runtime's TLS certificate directory.
#
# Usage: link-release-certs.sh RUNTIME_ROOT RELEASE_ROOT RELEASE_DIR
#
# The server serves HTTPS only when certs/cert.pem and certs/key.pem exist and
# silently falls back to plain HTTP otherwise, which clients pinned to https://
# cannot reach. So a runtime that has a certs entry must hand a working one on.
#
# Link the physical directory, never the previous release's certs path: that
# path may itself be a link into an older release, and release retention
# deletes older releases, which once left production on plain HTTP. For the
# same reason a certificate directory that lives inside the release root is
# refused; keep it in a durable directory outside every release.
set -euo pipefail

[ "$#" -eq 3 ] || { echo "usage: $0 RUNTIME_ROOT RELEASE_ROOT RELEASE_DIR" >&2; exit 2; }
RUNTIME_CERTS="$1/certs"
RELEASE_ROOT="$2"
RELEASE_DIR="$3"

# No certs entry at all: a plain-HTTP runtime stays plain HTTP.
if [ ! -e "$RUNTIME_CERTS" ] && [ ! -L "$RUNTIME_CERTS" ]; then exit 0; fi

refuse() {
  echo "Refusing release: $1" >&2
  exit 1
}

[ -d "$RUNTIME_CERTS" ] ||
  refuse "runtime certs $RUNTIME_CERTS do not resolve to a directory; the release would serve plain HTTP"
CERTS="$(cd "$RUNTIME_CERTS" && pwd -P)"
ROOT="$(cd "$RELEASE_ROOT" && pwd -P)"
case "$CERTS/" in
  "$ROOT"/*)
    refuse "runtime certs resolve inside the release root ($CERTS), where retention can delete them; move them to a durable directory and link the live release's certs to it"
    ;;
esac
for pem in cert.pem key.pem; do
  [ -f "$CERTS/$pem" ] ||
    refuse "runtime certs $CERTS have no $pem; the release would serve plain HTTP"
done

ln -s "$CERTS" "$RELEASE_DIR/certs"
