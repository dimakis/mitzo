#!/usr/bin/env bash
# Mitzo iOS: build the current checkout and install it on a paired device over
# the local network (or USB) with devicectl. No TestFlight round trip.
#
# Needs frontend/.env.ios (VITE_API_BASE_URL); the web build refuses without it.
# Signing uses the project's team with automatic provisioning.
#
# Usage:
#   ./scripts/install-ios-device.sh                    # the single reachable iPhone/iPad
#   ./scripts/install-ios-device.sh --device Dorian    # by name or UDID
#   ./scripts/install-ios-device.sh --skip-web         # reuse the synced dist-ios assets
#   ./scripts/install-ios-device.sh --release          # Release configuration (default Debug)

set -euo pipefail

usage() {
  echo "usage: $(basename "$0") [--device NAME|UDID] [--skip-web] [--release]" >&2
  exit 2
}

device=""
skip_web=0
configuration=Debug
while [ $# -gt 0 ]; do
  case "$1" in
    --device) [ $# -ge 2 ] || usage; device="$2"; shift ;;
    --skip-web) skip_web=1 ;;
    --release) configuration=Release ;;
    *) usage ;;
  esac
  shift
done

root="$(cd "$(dirname "$0")/.." && pwd)"
build_dir="$root/frontend/ios/build"
mkdir -p "$build_dir"

# Resolve the target: a paired physical iOS device, preferring one whose tunnel
# is already up. Ambiguity is an error rather than a guess.
devices_json="$build_dir/devices.json"
xcrun devicectl list devices --json-output "$devices_json" >/dev/null
udid="$(node -e '
  const [file, wanted] = process.argv.slice(1);
  const all = require(file).result.devices.map((d) => ({
    name: d.deviceProperties?.name, udid: d.hardwareProperties?.udid,
    physical: d.hardwareProperties?.reality === "physical" && d.hardwareProperties?.platform === "iOS",
    paired: d.connectionProperties?.pairingState === "paired",
    tunnel: d.connectionProperties?.tunnelState,
  }));
  const reachable = (d) => d.physical && d.paired && d.tunnel !== "unavailable";
  let pool = all.filter(reachable);
  if (wanted) {
    // Fail before the web and Xcode builds if the named device cannot take the install.
    const named = all.filter((d) => d.physical && (d.name === wanted || d.udid === wanted));
    const unreachable = named.filter((d) => !reachable(d));
    if (named.length === 1 && unreachable.length === 1) {
      const d = unreachable[0];
      console.error(`${d.name} is ${d.paired ? `not reachable (tunnel ${d.tunnel})` : "not paired"}; pair it and connect it to this Mac first.`);
      process.exit(1);
    }
    pool = named.filter(reachable);
  } else if (pool.some((d) => d.tunnel === "connected")) pool = pool.filter((d) => d.tunnel === "connected");
  if (pool.length !== 1) {
    const names = all.filter((d) => d.physical).map((d) => `${d.name} (${d.tunnel})`).join(", ");
    console.error(`Choose one device with --device; physical iOS devices: ${names || "none"}`);
    process.exit(1);
  }
  process.stdout.write(pool[0].udid);
' "$devices_json" "$device")"

if [ "$skip_web" -eq 0 ]; then
  echo "→ Building web assets and syncing to iOS..."
  (cd "$root/frontend" && npm run build:ios)
fi

echo "→ Building $configuration for $udid..."
xcodebuild -project "$root/frontend/ios/App/App.xcodeproj" -scheme App \
  -configuration "$configuration" -destination "id=$udid" \
  -derivedDataPath "$build_dir/DerivedData" -allowProvisioningUpdates \
  -quiet build

echo "→ Installing..."
xcrun devicectl device install app --device "$udid" \
  "$build_dir/DerivedData/Build/Products/$configuration-iphoneos/App.app"
echo "Installed. Force-quit Mitzo on the device to load the new build."
