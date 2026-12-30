#!/usr/bin/env bash
# Install Linux CI prerequisites from Ubuntu's own archive only.
#
# Usage: ci-apt-install.sh PACKAGE [PACKAGE...]
#
# Hosted runners also list third-party apt sources. On 11 and 14 Dec 2026
# packages.microsoft.com answered 403 for its InRelease, so `apt-get update`
# exited 100 and every Linux unit shard failed before a test ran, although no
# package we install comes from it. Source files that do not point at Ubuntu's
# archive (directly or through the runner's mirror list) are set aside first.
# A real failure names its stage: linux_apt_index_unavailable or
# linux_prerequisite_unavailable.
set -euo pipefail
(( $# )) || { echo 'ci-apt-install.sh: packages required' >&2; exit 2; }

for source in "${CI_APT_SOURCES_DIR:-/etc/apt/sources.list.d}"/*; do
  [[ -f $source ]] || continue
  if ! grep -qE 'ubuntu\.com|apt-mirrors\.txt' "$source"; then
    echo "Setting aside third-party apt source $source"
    sudo mv "$source" "$source.ci-disabled"
  fi
done

if ! sudo apt-get update -y; then
  echo "::error title=linux_apt_index_unavailable::apt-get update failed against Ubuntu's archive; prerequisites $* cannot be installed"
  exit 1
fi
if ! sudo DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"; then
  echo "::error title=linux_prerequisite_unavailable::apt-get install failed for: $*"
  exit 1
fi
missing=()
for package in "$@"; do
  dpkg-query -W -f='${Status}' "$package" 2>/dev/null | grep -q 'install ok installed' || missing+=("$package")
done
if (( ${#missing[@]} )); then
  echo "::error title=linux_prerequisite_unavailable::Not installed after apt-get install: ${missing[*]}"
  exit 1
fi
