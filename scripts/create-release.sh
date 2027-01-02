#!/bin/bash
set -euo pipefail

SOURCE_ROOT="${MITZO_SOURCE_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
RUNTIME_ROOT="${MITZO_RUNTIME_ROOT:-$SOURCE_ROOT}"
RELEASE_SEED="${MITZO_RELEASE_SEED:-}"
SOURCE_REF="${1:-origin/main}"
RELEASE_ROOT="${MITZO_RELEASE_ROOT:-$HOME/tools/mitzo-releases}"
LOCK_FILE="/tmp/com.mitzo.server.$(id -u).deploy.lock"
RELEASE_TEMP=""

mkdir -p "$RELEASE_ROOT"
if ! shlock -f "$LOCK_FILE" -p "$$"; then
  echo "Refusing release: another Mitzo deployment is active" >&2
  exit 1
fi
cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  if [ -n "$RELEASE_TEMP" ] && [ -d "$RELEASE_TEMP" ]; then rm -rf -- "$RELEASE_TEMP"; fi
  rm -f -- "$LOCK_FILE"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

git -C "$SOURCE_ROOT" fetch --quiet --prune origin \
  '+refs/heads/main:refs/remotes/origin/main'
SOURCE_COMMIT="$(git -C "$SOURCE_ROOT" rev-parse --verify "$SOURCE_REF^{commit}")"
MAIN_COMMIT="$(git -C "$SOURCE_ROOT" rev-parse --verify origin/main)"
if [ "$SOURCE_COMMIT" != "$MAIN_COMMIT" ]; then
  echo "Refusing release: $SOURCE_COMMIT is not current origin/main $MAIN_COMMIT" >&2
  exit 1
fi
REMOTE_REF="origin/main"

[ -f "$RUNTIME_ROOT/.env" ] || {
  echo "Refusing release: canonical runtime .env is missing" >&2
  exit 1
}
if [ -n "$RELEASE_SEED" ]; then
  [ -d "$RELEASE_SEED" ] || {
    echo "Refusing release: MITZO_RELEASE_SEED is not a directory: $RELEASE_SEED" >&2
    exit 1
  }
  [ -f "$RELEASE_SEED/../baseline.json" ] || {
    echo "Refusing release: MITZO_RELEASE_SEED has no sibling baseline.json: $RELEASE_SEED" >&2
    exit 1
  }
  # Keep the private publisher's stable current pointer. Consumers resolve and
  # snapshot it per selection; resolving it here would freeze all future turns.
  RELEASE_SEED="$(cd "$RELEASE_SEED" && pwd -L)"
  if node -e 'const m=require(process.argv[1]); process.exit(m.runtime.knowledgeSchemaVersion===1 ? 0 : 1)' \
      "$SOURCE_ROOT/infra/openshell/production-stack.lock.json"; then
    [ -f "$RELEASE_SEED/../publication.json" ] || {
      echo 'Refusing release: dynamic seed has no publisher record; after merging the runtime lock, run the accepted MGMT publisher and select its current/mgmt view' >&2
      exit 1
    }
  fi
fi
SHORT_COMMIT="$(printf '%s' "$SOURCE_COMMIT" | cut -c1-12)"
REF_SLUG="$(printf '%s' "$REMOTE_REF" | sed 's|^origin/||; s|[^A-Za-z0-9._-]|-|g')"
RELEASE_DIR="$RELEASE_ROOT/${REF_SLUG}-${SHORT_COMMIT}"
[ ! -e "$RELEASE_DIR" ] || {
  echo "Refusing release: target already exists: $RELEASE_DIR" >&2
  exit 1
}
RELEASE_TEMP="$(mktemp -d "$RELEASE_ROOT/.build.XXXXXX")"
BUILD_DIR="$RELEASE_TEMP/release"
FINAL_RELEASE_DIR="$RELEASE_ROOT/${REF_SLUG}-${SHORT_COMMIT}"
git clone --no-local --no-checkout "$SOURCE_ROOT" "$BUILD_DIR"
ORIGIN_URL="$(git -C "$SOURCE_ROOT" remote get-url origin)"
git -C "$BUILD_DIR" remote set-url origin "$ORIGIN_URL"
git -C "$BUILD_DIR" fetch --no-tags origin \
  '+refs/heads/main:refs/remotes/origin/main'
git -C "$BUILD_DIR" checkout --detach "$SOURCE_COMMIT"
# The source checkout may itself only have origin/main as a remote-tracking ref,
# which a local clone does not copy. Pin the already-fetched main commit into the
# release so the deploy-time ancestry guard remains self-contained.
git -C "$BUILD_DIR" update-ref refs/remotes/origin/main "$MAIN_COMMIT"
RELEASE_DIR="$BUILD_DIR"
cp "$RUNTIME_ROOT/.env" "$RELEASE_DIR/.env"
chmod 600 "$RELEASE_DIR/.env"

rewrite_env_value() {
    local key="$1"
    local value="$2"
    local next_env="$RELEASE_DIR/.env.next"
    awk -v key="$key" -v value="$value" \
      'index($0, key "=") == 1 { $0 = key "=" value; found = 1 } { print } END { if (!found) print key "=" value }' \
      "$RELEASE_DIR/.env" > "$next_env"
    mv "$next_env" "$RELEASE_DIR/.env"
    chmod 600 "$RELEASE_DIR/.env"
}

STACK_MANIFEST="$RELEASE_DIR/infra/openshell/production-stack.lock.json"
manifest_value() {
    node -e 'const value = process.argv[2].split(".").reduce((item, key) => item[key], require(process.argv[1])); process.stdout.write(Array.isArray(value) ? value.join(",") : String(value))' \
      "$STACK_MANIFEST" "$1"
}

rewrite_env_value MITZO_OPENSHELL_STACK_MANIFEST "$RELEASE_DIR/infra/openshell/production-stack.lock.json"
if [ -n "$RELEASE_SEED" ]; then
  rewrite_env_value MITZO_OPENSHELL_SEED "$RELEASE_SEED"
fi
rewrite_env_value MITZO_OPENSHELL_POLICY "$RELEASE_DIR/docs/spikes/openshell-codex/openshell-openai-api-policy.yaml"
rewrite_env_value MITZO_CONNECTIONS_JIRA_PROFILE_PATH "$RELEASE_DIR/infra/openshell/providers/mitzo-jira-readonly.yaml"
rewrite_env_value MITZO_CONNECTIONS_PROBE_POLICY "$RELEASE_DIR/infra/openshell/providers/mitzo-jira-probe-policy.yaml"
# The GitHub probe policy is optional; rewrite it only when the operator selects it.
GITHUB_PROBE_SELECTED=0
if grep -q '^MITZO_CONNECTIONS_GITHUB_PROBE_POLICY=' "$RELEASE_DIR/.env"; then
  GITHUB_PROBE_SELECTED=1
  rewrite_env_value MITZO_CONNECTIONS_GITHUB_PROBE_POLICY "$RELEASE_DIR/infra/openshell/providers/mitzo-github-probe-policy.yaml"
fi
rewrite_env_value MITZO_OPENSHELL_IMAGE "$(manifest_value runtime.image)"
rewrite_env_value OPENSHELL_WORKSPACE "$(manifest_value defaults.workspace)"
rewrite_env_value MITZO_OPENSHELL_WEB_SEARCH "$(manifest_value defaults.webSearch)"
rewrite_env_value MITZO_OPENSHELL_SERVICE_PROVIDERS "$(manifest_value providerPolicy.automatic)"
rewrite_env_value MITZO_OPENSHELL_GRANTABLE_SERVICE_PROVIDERS "$(manifest_value providerPolicy.grantable)"
bash "$RELEASE_DIR/scripts/link-release-certs.sh" "$RUNTIME_ROOT" "$RELEASE_ROOT" "$RELEASE_DIR"

cat > "$RELEASE_DIR/release.txt" <<EOF
source_commit=$SOURCE_COMMIT
source_ref=$REMOTE_REF
base_main=$MAIN_COMMIT
source_tree=$(git -C "$SOURCE_ROOT" rev-parse "$SOURCE_COMMIT^{tree}")
created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
EOF

(
  cd "$RELEASE_DIR"
  npx --yes --package=npm@11.18.0 npm ci
  node scripts/verify-openshell-production.mjs .env --service-plist com.mitzo.server.plist
)

rewrite_env_value MITZO_OPENSHELL_STACK_MANIFEST "$FINAL_RELEASE_DIR/infra/openshell/production-stack.lock.json"
rewrite_env_value MITZO_OPENSHELL_POLICY "$FINAL_RELEASE_DIR/docs/spikes/openshell-codex/openshell-openai-api-policy.yaml"
rewrite_env_value MITZO_CONNECTIONS_JIRA_PROFILE_PATH "$FINAL_RELEASE_DIR/infra/openshell/providers/mitzo-jira-readonly.yaml"
rewrite_env_value MITZO_CONNECTIONS_PROBE_POLICY "$FINAL_RELEASE_DIR/infra/openshell/providers/mitzo-jira-probe-policy.yaml"
if [ "$GITHUB_PROBE_SELECTED" = 1 ]; then
  rewrite_env_value MITZO_CONNECTIONS_GITHUB_PROBE_POLICY "$FINAL_RELEASE_DIR/infra/openshell/providers/mitzo-github-probe-policy.yaml"
fi
mv "$RELEASE_DIR" "$FINAL_RELEASE_DIR"
rmdir "$RELEASE_TEMP"
RELEASE_TEMP=""
RELEASE_DIR="$FINAL_RELEASE_DIR"

# The release being replaced becomes the rollback kept by release retention.
PREVIOUS_RELEASE=""
ACTIVE_PLIST="$HOME/Library/LaunchAgents/com.mitzo.server.plist"
if [ -f "$ACTIVE_PLIST" ]; then
  PREVIOUS_RELEASE="$(plutil -extract WorkingDirectory raw -o - "$ACTIVE_PLIST" 2>/dev/null || true)"
fi

(
  cd "$RELEASE_DIR"
  MITZO_RELEASE_DEPLOY_LOCK_PID="$$" ./scripts/deploy.sh
)

echo "Released $SOURCE_COMMIT from $REMOTE_REF to $RELEASE_DIR"

# The next release renews its runtime declarations from the files the canonical
# .env selects. Select this live release's, which retention keeps. Failure only
# warns: retention also keeps any release the canonical still selects.
node "$RELEASE_DIR/scripts/select-release-declarations.mjs" --release "$RELEASE_DIR" \
  --runtime-env "$RUNTIME_ROOT/.env" ||
  echo "Warning: canonical runtime declarations still select an older release" >&2

# Release retention: keep the live release and one rollback, prune older ones.
# MITZO_RELEASE_RETENTION=off in this shell or in the runtime .env disables it.
# Failure is reported and never fails an otherwise successful release.
node "$RELEASE_DIR/scripts/prune-releases.mjs" --root "$RELEASE_ROOT" --live "$RELEASE_DIR" \
  --env-file "$RUNTIME_ROOT/.env" ${PREVIOUS_RELEASE:+--previous "$PREVIOUS_RELEASE"} ||
  echo "Warning: release retention failed; older releases were kept" >&2
