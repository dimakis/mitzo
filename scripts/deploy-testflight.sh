#!/usr/bin/env bash
# Mitzo iOS: build, archive and upload the current commit to TestFlight.
#
# Authentication is the App Store Connect API key only. No Apple ID,
# app-specific password or interactive prompt is used; Apple-ID variables in
# the environment are discarded.
#
# Operator config (never committed), read from $MITZO_ASC_CONFIG or
# ~/.config/mitzo/app-store-connect.env as KEY=VALUE lines; environment
# variables of the same name take precedence:
#   ASC_ISSUER_ID     App Store Connect issuer ID (required)
#   ASC_KEY_ID        API key ID (default: from the AuthKey_<ID>.p8 file name)
#   ASC_KEY_PATH      .p8 key path (default: the single
#                     ~/tools/mitzo/certs/AuthKey_*.p8)
#   DEVELOPMENT_TEAM  optional; the project already names its team
#
# The build number is the next TestFlight build (never below the project's),
# and the commit SHA is embedded in the web bundle and as MitzoBuildSHA in
# Info.plist. A JSON receipt (version, build number, SHA) is written to
# --receipt (default frontend/ios/build/testflight-receipt.json).
#
# Usage:
#   ./scripts/deploy-testflight.sh                 # build web assets, archive, upload
#   ./scripts/deploy-testflight.sh --check         # preflight + API key check; uploads nothing
#   ./scripts/deploy-testflight.sh --skip-build    # reuse the synced dist-ios assets
#   ./scripts/deploy-testflight.sh --commit SHA    # refuse unless HEAD is SHA, clean and on main;
#                                                  # always builds (not with --skip-build)
#
# Other options: --receipt FILE, --marketing-version X.Y.Z,
# --allow-non-main (with --commit), --allow-dirty (no --commit).

set -euo pipefail

usage() {
  echo "usage: $(basename "$0") [--check] [--skip-build] [--commit SHA] [--receipt FILE] [--marketing-version X.Y.Z] [--allow-non-main] [--allow-dirty]" >&2
  exit 2
}

check_only=0
skip_build=0
allow_non_main=0
allow_dirty=0
commit=""
receipt=""
marketing_override=""
while [ $# -gt 0 ]; do
  case "$1" in
    --check) check_only=1 ;;
    --skip-build) skip_build=1 ;;
    --allow-non-main) allow_non_main=1 ;;
    --allow-dirty) allow_dirty=1 ;;
    --commit) [ $# -ge 2 ] || usage; commit="$2"; shift ;;
    --receipt) [ $# -ge 2 ] || usage; receipt="$2"; shift ;;
    --marketing-version) [ $# -ge 2 ] || usage; marketing_override="$2"; shift ;;
    *) usage ;;
  esac
  shift
done
if [ -n "$commit" ] && [ $skip_build -eq 1 ]; then
  # Synced dist-ios assets may come from another commit, yet the archive and
  # receipt would name $commit.
  echo "deploy-testflight: --skip-build cannot be combined with --commit; the build must come from that commit" >&2
  exit 2
fi

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
ios_dir="$repo_root/frontend/ios"
project="$ios_dir/App/App.xcodeproj"
scheme_file="$project/xcshareddata/xcschemes/App.xcscheme"

stage="config"
sha=""
note() { echo "deploy-testflight: $*"; }
fail() { echo "deploy-testflight[$stage]: $*" >&2; exit 1; }

if [ $check_only -eq 0 ]; then
  if [ -z "$receipt" ]; then
    receipt="$ios_dir/build/testflight-receipt.json"
  fi
  mkdir -p "$(dirname "$receipt")"
  receipt="$(cd "$(dirname "$receipt")" && pwd)/$(basename "$receipt")"
fi

archived=0
cleanup() {
  local status=$?
  # Remove only the products of an archive this run started; a check or an
  # early refusal leaves existing DerivedData and archives alone.
  if [ $archived -eq 1 ] && [ "${MITZO_IOS_KEEP_BUILD:-0}" != 1 ]; then
    rm -rf "$ios_dir/build/DerivedData" "$ios_dir/build/Mitzo.xcarchive"
  fi
  if [ $status -ne 0 ] && [ $check_only -eq 0 ]; then
    printf '{\n  "kind": "ios-testflight",\n  "outcome": "failed",\n  "stage": "%s",\n  "buildSha": "%s",\n  "exitCode": %d\n}\n' \
      "$stage" "$sha" "$status" > "$receipt"
    echo "deploy-testflight: failed at stage '$stage'; receipt $receipt" >&2
  fi
}
trap cleanup EXIT

# Apple-ID authentication must never be attempted, and fastlane must not wait
# for input in a non-interactive runner.
unset FASTLANE_USER FASTLANE_PASSWORD FASTLANE_APPLE_APPLICATION_SPECIFIC_PASSWORD \
  FASTLANE_SESSION APPLE_ID SPACESHIP_2FA_SMS_DEFAULT_PHONE_NUMBER
export CI=1 FASTLANE_SKIP_UPDATE_CHECK=1 FASTLANE_HIDE_CHANGELOG=1 \
  FASTLANE_OPT_OUT_USAGE=1 FASTLANE_DISABLE_COLORS=1

# --- operator config -------------------------------------------------------
config_file="${MITZO_ASC_CONFIG:-$HOME/.config/mitzo/app-store-connect.env}"
if [ -f "$config_file" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line%"${line##*[![:space:]]}"}"
    case "$line" in ''|'#'*) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    value="${value%\"}"; value="${value#\"}"
    value="${value%\'}"; value="${value#\'}"
    case "$key" in
      ASC_KEY_ID|ASC_ISSUER_ID|ASC_KEY_PATH|DEVELOPMENT_TEAM)
        if [ -z "${!key:-}" ]; then
          printf -v "$key" '%s' "$value"
        fi
        ;;
      *) fail "unsupported key '$key' in $config_file" ;;
    esac
  done < "$config_file"
fi

if [ -z "${ASC_KEY_PATH:-}" ]; then
  key_dir="${MITZO_ASC_KEY_DIR:-$HOME/tools/mitzo/certs}"
  shopt -s nullglob
  keys=("$key_dir"/AuthKey_*.p8)
  shopt -u nullglob
  [ ${#keys[@]} -eq 1 ] || fail "set ASC_KEY_PATH in $config_file (found ${#keys[@]} AuthKey_*.p8 files in $key_dir)"
  ASC_KEY_PATH="${keys[0]}"
fi
ASC_KEY_PATH="${ASC_KEY_PATH/#\~/$HOME}"
[ -r "$ASC_KEY_PATH" ] || fail "API key file is missing or unreadable: $ASC_KEY_PATH"
if [ -z "${ASC_KEY_ID:-}" ]; then
  key_name="$(basename "$ASC_KEY_PATH")"
  case "$key_name" in
    AuthKey_*.p8) ASC_KEY_ID="${key_name#AuthKey_}"; ASC_KEY_ID="${ASC_KEY_ID%.p8}" ;;
    *) fail "set ASC_KEY_ID in $config_file (cannot infer it from $key_name)" ;;
  esac
fi
[[ "$ASC_KEY_ID" =~ ^[A-Z0-9]{8,12}$ ]] || fail "ASC_KEY_ID is not an App Store Connect key ID"
[ -n "${ASC_ISSUER_ID:-}" ] || fail "set ASC_ISSUER_ID in $config_file (App Store Connect > Users and Access > Integrations)"
[[ "$ASC_ISSUER_ID" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$ ]] \
  || fail "ASC_ISSUER_ID is not a UUID"
key_mode="$(stat -c %a "$ASC_KEY_PATH" 2>/dev/null || stat -f %Lp "$ASC_KEY_PATH")"
case "${key_mode: -2}" in
  00) ;;
  *) note "warning: $ASC_KEY_PATH is accessible to other users (mode $key_mode); chmod 600 it" ;;
esac
export ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_PATH
if [ -n "${DEVELOPMENT_TEAM:-}" ]; then export DEVELOPMENT_TEAM; fi

# --- source ---------------------------------------------------------------
stage="source"
sha="$(git rev-parse HEAD)"
dirty="$(git status --porcelain --untracked-files=no)"
if [ -n "$commit" ]; then
  expected="$(git rev-parse --verify --quiet "$commit^{commit}")" || fail "unknown commit $commit"
  [ "$expected" = "$sha" ] || fail "HEAD is $sha, not the requested $expected"
  [ -z "$dirty" ] || fail "tracked files differ from $sha; refusing to upload a build that does not match its SHA"
  if [ $allow_non_main -eq 0 ]; then
    main_ref="${MITZO_IOS_MAIN_REF:-origin/main}"
    git merge-base --is-ancestor "$sha" "$main_ref" 2>/dev/null \
      || fail "$sha is not on $main_ref (fetch first, or pass --allow-non-main)"
  fi
elif [ -n "$dirty" ] && [ $allow_dirty -eq 0 ] && [ $check_only -eq 0 ]; then
  fail "tracked files have uncommitted changes, so the embedded SHA would be wrong; commit them or pass --allow-dirty"
fi

pbxproj="$project/project.pbxproj"
marketing="${marketing_override:-$(grep -m1 'MARKETING_VERSION = ' "$pbxproj" | sed 's/.*= *\(.*\);/\1/')}"
project_build="$(grep -m1 'CURRENT_PROJECT_VERSION = ' "$pbxproj" | sed 's/.*= *\(.*\);/\1/')"
[[ "$marketing" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || fail "marketing version '$marketing' is not X.Y.Z"

# --- preflight -------------------------------------------------------------
stage="preflight"
command -v fastlane >/dev/null || fail "fastlane is not installed (brew install fastlane)"
command -v xcodebuild >/dev/null || fail "xcodebuild is not available (install Xcode)"
[ -f "$scheme_file" ] || fail "shared scheme missing: ${scheme_file#"$repo_root/"}"
min_free_gb="${MITZO_IOS_MIN_FREE_GB:-20}"
free_gb=$(( $(df -Pk "$repo_root" | awk 'NR==2 {print $4}') / 1024 / 1024 ))
[ "$free_gb" -ge "$min_free_gb" ] || fail "only ${free_gb} GB free; need ${min_free_gb} GB"
if ! schemes="$(xcodebuild -list -json -project "$project" 2>/dev/null)"; then
  # Repeat without -json so the real error reaches the log.
  xcodebuild -list -project "$project" 2>&1 | tail -20 >&2 || true
  fail "xcodebuild -list failed for ${project#"$repo_root/"}"
fi
printf '%s' "$schemes" | python3 -c 'import json, sys; sys.exit(0 if "App" in json.load(sys.stdin)["project"]["schemes"] else 1)' \
  || fail "xcodebuild -list did not report the App scheme"

note "commit $sha, version $marketing, project build $project_build, key $ASC_KEY_ID, ${free_gb} GB free"

if [ $check_only -eq 1 ]; then
  stage="api-key"
  (cd "$ios_dir" && fastlane api_key_check) || fail "App Store Connect rejected the API key check"
  note "preflight passed; nothing was built or uploaded"
  exit 0
fi

# --- build -----------------------------------------------------------------
export MITZO_BUILD_SHA="$sha"
if [ $skip_build -eq 0 ]; then
  stage="web-build"
  note "building web assets and syncing to iOS"
  (cd frontend && npm run build:ios) || fail "npm run build:ios failed"
fi

stage="archive-upload"
rm -f "$receipt"
archived=1
(
  cd "$ios_dir"
  MITZO_IOS_MARKETING_VERSION="$marketing" \
    MITZO_IOS_PROJECT_BUILD="$project_build" \
    MITZO_TESTFLIGHT_RECEIPT="$receipt" \
    fastlane beta
) || fail "fastlane beta failed"

stage="receipt"
[ -s "$receipt" ] || fail "fastlane finished without writing $receipt"
grep -q "\"buildSha\": \"$sha\"" "$receipt" || fail "receipt does not name $sha"
stage="complete"
note "uploaded; App Store Connect is processing the build"
cat "$receipt"
