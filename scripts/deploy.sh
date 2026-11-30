#!/bin/bash
set -e
# Do not forward path overrides to the deployment guard.
enrollment_opt_out=()
if [ "$#" -gt 1 ] || { [ "$#" -eq 1 ] && [ "$1" != "--allow-knowledge-enrollment-change" ]; }; then
  echo '{"error":"unsupported_deployment_argument"}' >&2
  exit 2
fi
if [ "$#" -eq 1 ]; then enrollment_opt_out=("--allow-knowledge-enrollment-change"); fi
cd "$(dirname "$0")/.."

./scripts/assert-deployable.sh

LOCK_FILE="/tmp/com.mitzo.server.$(id -u).deploy.lock"
OWN_DEPLOY_LOCK=0
if [ -n "${MITZO_RELEASE_DEPLOY_LOCK_PID:-}" ]; then
  [ "$(cat "$LOCK_FILE" 2>/dev/null)" = "$MITZO_RELEASE_DEPLOY_LOCK_PID" ] && kill -0 "$MITZO_RELEASE_DEPLOY_LOCK_PID" 2>/dev/null || {
    echo "Release deployment lock owner changed" >&2; exit 1;
  }
else
  shlock -f "$LOCK_FILE" -p "$$" || { echo "Another deployment owns the server" >&2; exit 1; }
  OWN_DEPLOY_LOCK=1
fi
release_deploy_lock() {
  if [ "$OWN_DEPLOY_LOCK" -eq 1 ] && [ "$(cat "$LOCK_FILE" 2>/dev/null)" = "$$" ]; then rm -f "$LOCK_FILE"; fi
}
trap release_deploy_lock EXIT
trap 'exit 130' INT TERM HUP

MITZO_HOME="$(pwd)"
PLIST_DEST="$HOME/Library/LaunchAgents/com.mitzo.server.plist"

# Compare persisted daemon settings, not credentials inherited only by this shell.
node scripts/check-knowledge-enrollment.mjs \
  --candidate-env .env --candidate-plist com.mitzo.server.plist \
  --active-plist "$PLIST_DEST" "${enrollment_opt_out[@]}"

echo "Building packages + server..."
npm run build:server

echo "Preparing local runtime declarations for this accepted release..."
node scripts/release-runtime-declarations.mjs --prepare
node scripts/release-runtime-declarations.mjs --check

echo "Building frontend..."
npm run build

# Production validation inspects the pinned runtime image, so Podman must be
# available before the preflight runs.
if ! podman machine inspect --format '{{.State}}' 2>/dev/null | grep -qi '^running$'; then
  if ! podman machine inspect 2>/dev/null >/dev/null; then
    echo "Initializing podman machine..."
    podman machine init
  fi
  echo "Starting podman machine..."
  podman machine start ||
    podman machine inspect --format '{{.State}}' 2>/dev/null | grep -qi '^running$'
fi

echo "Validating OpenShell production bundle..."
NODE_ENV=production node scripts/verify-openshell-production.mjs .env --service-plist com.mitzo.server.plist

# Generate launchd plist from template (replaces __MITZO_HOME__ placeholder)
echo "Installing launchd plist..."
sed "s|__MITZO_HOME__|${MITZO_HOME}|g" com.mitzo.server.plist > "$PLIST_DEST"

# Install podman machine launchd agent
PODMAN_PLIST_DEST="$HOME/Library/LaunchAgents/com.mitzo.podman-machine.plist"
sed "s|__MITZO_HOME__|${MITZO_HOME}|g" infra/com.mitzo.podman-machine.plist > "$PODMAN_PLIST_DEST"
launchctl bootout "gui/$(id -u)/com.mitzo.podman-machine" 2>/dev/null || true
for _ in {1..50}; do
  if ! launchctl print "gui/$(id -u)/com.mitzo.podman-machine" >/dev/null 2>&1; then break; fi
  sleep 0.1
done
launchctl bootstrap "gui/$(id -u)" "$PODMAN_PLIST_DEST"

# Install the host dependency-store job: it seeds reviewed origin main and
# prunes the store on a schedule, so task setup can clone verified dependencies.
mkdir -p logs
DEPENDENCY_STORE_PLIST_DEST="$HOME/Library/LaunchAgents/com.mitzo.dependency-store.plist"
sed "s|__MITZO_HOME__|${MITZO_HOME}|g" infra/com.mitzo.dependency-store.plist > "$DEPENDENCY_STORE_PLIST_DEST"
launchctl bootout "gui/$(id -u)/com.mitzo.dependency-store" 2>/dev/null || true
for _ in {1..50}; do
  if ! launchctl print "gui/$(id -u)/com.mitzo.dependency-store" >/dev/null 2>&1; then break; fi
  sleep 0.1
done
launchctl bootstrap "gui/$(id -u)" "$DEPENDENCY_STORE_PLIST_DEST"

echo "Ensuring observability stack is running..."
./scripts/ensure-observability.sh

# Runtime defaults: MITZO_DISK_RETENTION=apply unless the operator set any value
# (report, off, ...). The first sweep after start is a dry run either way.
echo "Applying runtime defaults..."
if ! node scripts/runtime-env-defaults.mjs --runtime-env .env; then
  echo "Warning: runtime defaults not applied; disk retention keeps its configured mode (report when unset)" >&2
fi

# Move the knowledge builder out of release directories, enable its self-restoring
# source and repin the MGMT adapter (infra/knowledge-adapter-release.json). It runs
# just before the restart, so the old server never sees a half-applied enrollment.
# A failure keeps the working configuration and only warns: the current adapter
# keeps serving and Mitzo falls back to the last verified bundle. Exit 2 means a
# started swap could not be restored, so the deploy stops for the operator.
echo "Migrating knowledge adapter enrollment..."
set +e
node scripts/migrate-knowledge-adapter.mjs --release "$MITZO_HOME"
knowledge_migration_status=$?
set -e
case "$knowledge_migration_status" in
  0) ;;
  1) echo "Warning: knowledge adapter migration failed; configuration unchanged (see logs/deploy-checks.jsonl); deploy continues" >&2 ;;
  *)
    echo "ERROR: knowledge adapter migration could not restore its previous configuration; restore adapter.json and knowledge-store.json from their newest .bak-* copies (see logs/deploy-checks.jsonl)" >&2
    exit 1
    ;;
esac

echo "Restarting service..."
launchctl bootout "gui/$(id -u)/com.mitzo.server" 2>/dev/null || true
for _ in {1..50}; do
  if ! launchctl print "gui/$(id -u)/com.mitzo.server" >/dev/null 2>&1; then break; fi
  sleep 0.1
done
launchctl bootstrap "gui/$(id -u)" "$PLIST_DEST"

# The job seeds this release at load. Pass: loaded and seeded or seeding.
# A failure is reported here and in logs/deploy-checks.jsonl; it never rolls back.
echo "Checking dependency store..."
if ! node scripts/check-dependency-store.mjs --release "$MITZO_HOME"; then
  echo "Warning: dependency store check failed (see logs/deploy-checks.jsonl); deploy continues" >&2
fi

echo "Deployed and restarted."
