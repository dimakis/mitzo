#!/usr/bin/env bash
# Operator-action adapter: upload an exact main commit to TestFlight.
#
# Run by the host operator runner (launchd user agent) after Dimitri approves
# the action. It never takes shell from the caller: the only inputs are the
# subcommand, a commit SHA and a receipt path.
#
#   ios-testflight.sh plan    --commit SHA [--receipt FILE]
#       Dry run. Fetches origin/main, checks the commit is on main and carries
#       the shared App scheme and API-key Fastfile, checks the operator's API
#       key config and free disk, and prints one JSON plan object to stdout,
#       also when a check fails early (failedChecks names it). Builds and
#       uploads nothing. Exit 0 when ready, 1 when not.
#   ios-testflight.sh execute --commit SHA [--receipt FILE]
#       Repeats the plan checks, moves a dedicated build worktree to the
#       commit, installs dependencies from the shared store when the lockfile
#       changed, then runs that commit's scripts/deploy-testflight.sh. Progress
#       streams to stdout/stderr; the JSON receipt (outcome, stage, version,
#       buildNumber, buildSha) is written to --receipt. Exit 0 only on upload.
#
# Environment (all optional):
#   MITZO_SOURCE_ROOT     git checkout whose objects the build worktree shares (~/tools/mitzo)
#   MITZO_IOS_BUILD_ROOT  runner-owned build worktree (~/tools/mitzo-ios-build); an
#                         existing path is reused only if this runner created it
#   MITZO_IOS_MAIN_REF    accepted ref (origin/main)
#   MITZO_ASC_CONFIG, MITZO_ASC_KEY_DIR, MITZO_IOS_MIN_FREE_GB: see deploy-testflight.sh

set -euo pipefail

usage() {
  echo "usage: $(basename "$0") plan|execute --commit SHA [--receipt FILE]" >&2
  exit 2
}

mode="${1:-}"
case "$mode" in plan|execute) ;; *) usage ;; esac
shift
commit=""
receipt=""
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) [ $# -ge 2 ] || usage; commit="$2"; shift ;;
    --receipt) [ $# -ge 2 ] || usage; receipt="$2"; shift ;;
    *) usage ;;
  esac
  shift
done
[[ "$commit" =~ ^[0-9a-f]{7,40}$ ]] || { echo "ios-testflight: --commit must be a hex commit SHA" >&2; exit 2; }

source_root="${MITZO_SOURCE_ROOT:-$HOME/tools/mitzo}"
build_root="${MITZO_IOS_BUILD_ROOT:-$HOME/tools/mitzo-ios-build}"
main_ref="${MITZO_IOS_MAIN_REF:-origin/main}"
config_file="${MITZO_ASC_CONFIG:-$HOME/.config/mitzo/app-store-connect.env}"
key_dir="${MITZO_ASC_KEY_DIR:-$HOME/tools/mitzo/certs}"
min_free_gb="${MITZO_IOS_MIN_FREE_GB:-20}"
# Archive, DerivedData and IPA peak; deploy-testflight.sh removes the first two.
estimated_gb=3
if [ -n "$receipt" ]; then
  mkdir -p "$(dirname "$receipt")"
  receipt="$(cd "$(dirname "$receipt")" && pwd)/$(basename "$receipt")"
fi

stage="plan"
full_sha=""
handed_off=0
lock_dir="${TMPDIR:-/tmp}/mitzo-ios-testflight.$(id -u).lock"
lock_held=0
# Written into the build worktree's private git dir when this runner creates
# it; checkout and clean never touch it, and no other checkout carries it.
owner_marker="mitzo-ios-build-root"

json_string() {
  python3 -c 'import json, sys; print(json.dumps(sys.argv[1]))' "$1"
}

on_exit() {
  local status=$?
  if [ $lock_held -eq 1 ]; then rm -rf "$lock_dir" 2>/dev/null || true; fi
  # deploy-testflight.sh owns the receipt once it starts.
  if [ $status -ne 0 ] && [ "$mode" = execute ] && [ $handed_off -eq 0 ] && [ -n "$receipt" ]; then
    printf '{\n  "kind": "ios-testflight",\n  "outcome": "failed",\n  "stage": "%s",\n  "buildSha": "%s",\n  "exitCode": %d\n}\n' \
      "$stage" "$full_sha" "$status" > "$receipt"
  fi
}
trap on_exit EXIT

fail() { echo "ios-testflight[$stage]: $*" >&2; exit 1; }

# A check that stops planning early. `plan` still prints its one JSON object.
not_ready() { # check, message
  echo "ios-testflight[$stage]: $2" >&2
  if [ "$mode" = plan ]; then
    printf '{"kind":"ios-testflight","ok":false,"commit":%s,"failedChecks":["%s"],"error":%s}\n' \
      "$(json_string "${full_sha:-$commit}")" "$1" "$(json_string "$2")"
  fi
  exit 1
}

# --- checks shared by plan and execute ---------------------------------------
failures=()
check() { # name, command...
  local name="$1"; shift
  if ! "$@" >/dev/null 2>&1; then failures+=("$name"); fi
}

git -C "$source_root" rev-parse --git-dir >/dev/null 2>&1 \
  || not_ready source_not_git "$source_root is not a git checkout"
if git -C "$source_root" remote get-url origin >/dev/null 2>&1; then
  git -C "$source_root" fetch --quiet origin main || not_ready fetch_failed "git fetch origin main failed"
fi
full_sha="$(git -C "$source_root" rev-parse --verify --quiet "$commit^{commit}")" \
  || not_ready unknown_commit "unknown commit $commit"

check "commit_on_main" git -C "$source_root" merge-base --is-ancestor "$full_sha" "$main_ref"
check "shared_app_scheme" git -C "$source_root" cat-file -e \
  "$full_sha:frontend/ios/App/App.xcodeproj/xcshareddata/xcschemes/App.xcscheme"
check "api_key_fastfile" bash -c 'git -C "$1" show "$2:frontend/ios/fastlane/Fastfile" | grep -q app_store_connect_api_key' \
  _ "$source_root" "$full_sha"

has_issuer() {
  [ -n "${ASC_ISSUER_ID:-}" ] || grep -Eq '^[[:space:]]*ASC_ISSUER_ID=[^[:space:]]' "$config_file" 2>/dev/null
}
has_key() {
  [ -n "${ASC_KEY_PATH:-}" ] && [ -r "${ASC_KEY_PATH/#\~/$HOME}" ] && return 0
  grep -Eq '^[[:space:]]*ASC_KEY_PATH=' "$config_file" 2>/dev/null && return 0
  compgen -G "$key_dir/AuthKey_*.p8" >/dev/null
}
check "asc_issuer_configured" has_issuer
check "asc_key_present" has_key
check "fastlane_installed" command -v fastlane
check "xcode_installed" command -v xcodebuild

disk_path="$build_root"
[ -d "$disk_path" ] || disk_path="$(dirname "$build_root")"
free_gb=$(( $(df -Pk "$disk_path" | awk 'NR==2 {print $4}') / 1024 / 1024 ))
[ "$free_gb" -ge $((min_free_gb + estimated_gb)) ] || failures+=("disk_floor")

version="$(git -C "$source_root" show "$full_sha:frontend/ios/App/App.xcodeproj/project.pbxproj" 2>/dev/null \
  | grep -m1 'MARKETING_VERSION = ' | sed 's/.*= *\(.*\);/\1/' || true)"
subject="$(git -C "$source_root" log -1 --format=%s "$full_sha")"

ok=true
[ ${#failures[@]} -eq 0 ] || ok=false
failures_json="[]"
if [ ${#failures[@]} -gt 0 ]; then
  failures_json="[$(printf '"%s",' "${failures[@]}")"
  failures_json="${failures_json%,}]"
fi

if [ "$mode" = plan ]; then
  printf '{"kind":"ios-testflight","ok":%s,"commit":"%s","subject":%s,"mainRef":%s,"version":%s,"buildNumber":"next TestFlight build","appIdentifier":"com.mitzo.app","buildRoot":%s,"runs":["scripts/deploy-testflight.sh","--commit","%s"],"disk":{"freeGb":%d,"minFreeGb":%d,"estimatedGb":%d},"failedChecks":%s}\n' \
    "$ok" "$full_sha" "$(json_string "$subject")" "$(json_string "$main_ref")" "$(json_string "$version")" \
    "$(json_string "$build_root")" "$full_sha" "$free_gb" "$min_free_gb" "$estimated_gb" "$failures_json"
  [ "$ok" = true ] || exit 1
  exit 0
fi

# --- execute -------------------------------------------------------------------
stage="preflight"
[ "$ok" = true ] || fail "plan checks failed: ${failures[*]}"

# One upload at a time. The lock names its holder so a runner that was killed
# or a host that rebooted does not block every later upload.
take_lock() {
  local holder
  for _ in 1 2; do
    if mkdir "$lock_dir" 2>/dev/null; then
      lock_held=1
      printf '%s\n' "$$" > "$lock_dir/pid"
      return 0
    fi
    holder="$(cat "$lock_dir/pid" 2>/dev/null || true)"
    # The lock is per user, so kill -0 can only fail here because the holder exited.
    if [[ "$holder" =~ ^[0-9]+$ ]] && ! kill -0 "$holder" 2>/dev/null; then
      echo "ios-testflight: reclaiming the lock of dead upload $holder" >&2
      rm -rf "$lock_dir"
      continue
    fi
    fail "another TestFlight upload (pid ${holder:-starting}) holds $lock_dir"
  done
  fail "could not take $lock_dir"
}
take_lock

canonical() { (cd "$1" 2>/dev/null && pwd -P); }

# Only the linked worktree this runner created may be force-checked-out and
# cleaned: never the source checkout, a subdirectory, or another agent's worktree.
owned_build_root() {
  local top git_dir common
  top="$(git -C "$build_root" rev-parse --show-toplevel 2>/dev/null)" || return 1
  [ "$(canonical "$top")" = "$(canonical "$build_root")" ] || return 1
  git_dir="$(canonical "$(git -C "$build_root" rev-parse --absolute-git-dir)")" || return 1
  common="$(canonical "$(git -C "$build_root" rev-parse --path-format=absolute --git-common-dir)")" || return 1
  [ "$common" = "$(canonical "$(git -C "$source_root" rev-parse --path-format=absolute --git-common-dir)")" ] \
    || return 1
  [ "$git_dir" != "$common" ] || return 1
  [ -f "$git_dir/$owner_marker" ]
}

stage="prepare-worktree"
if [ ! -e "$build_root" ]; then
  echo "ios-testflight: creating build worktree $build_root"
  git -C "$source_root" worktree add --detach "$build_root" "$full_sha" || fail "git worktree add failed"
  printf '%s\n' "$source_root" > "$(git -C "$build_root" rev-parse --absolute-git-dir)/$owner_marker"
else
  owned_build_root \
    || fail "$build_root is not the runner-owned build worktree; refusing to reset it (remove it to let the runner recreate it)"
  git -C "$build_root" checkout --quiet --force --detach "$full_sha" || fail "checkout $full_sha failed"
  # Remove stray untracked files; ignored dependencies and build caches stay.
  git -C "$build_root" clean -fdq || fail "git clean failed"
fi
[ "$(git -C "$build_root" rev-parse HEAD)" = "$full_sha" ] || fail "build worktree is not at $full_sha"

stage="dependencies"
lock_hash="$(shasum -a 256 "$build_root/package-lock.json" | awk '{print $1}')"
stamp="$build_root/node_modules/.mitzo-ios-lock.sha256"
if [ "$(cat "$stamp" 2>/dev/null || true)" != "$lock_hash" ]; then
  echo "ios-testflight: installing dependencies from the shared store"
  (cd "$build_root" && npm run setup:dev -- --install) || fail "npm run setup:dev -- --install failed"
  printf '%s\n' "$lock_hash" > "$stamp"
fi

stage="deploy-testflight"
handed_off=1
args=(--commit "$full_sha")
[ -z "$receipt" ] || args+=(--receipt "$receipt")
# The worktree shares the source checkout's refs, so the script re-verifies
# main membership against the ref fetched above without a second fetch.
MITZO_IOS_MAIN_REF="$main_ref" "$build_root/scripts/deploy-testflight.sh" "${args[@]}"
