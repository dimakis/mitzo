#!/usr/bin/env bash
# Keep compilation/native npm installation on the Ubuntu runner. Execute only
# the browser consumer in the same Ubuntu/architecture with its exact Node and
# job-local dependencies, plus digest-pinned preinstalled browser dependencies.
set -euo pipefail
: "${GITHUB_WORKSPACE:?CI workspace required}"
: "${RUNNER_TEMP:?CI temporary directory required}"
: "${RUNNER_TOOL_CACHE:?CI tool cache required}"
: "${GITHUB_RUN_ID:?CI run identity required}"
if [[ ${RUNNER_OS:-} != Linux ]]; then
  echo 'CI_BROWSER_CONTAINER_PLATFORM: this wrapper requires a Linux CI runner' >&2
  exit 1
fi
image='mcr.microsoft.com/playwright:v1.63.0-noble@sha256:eff16c30e6f3f4af0a03fa4b706120d5e9b0891c344a27d64559aff5900a4a27'
# actions/cache key for the saved image (.github/actions/ci-playwright): the pin and architecture.
if [[ ${1:-} == --image-cache-key ]]; then
  echo "key=ci-browser-image-${image##*@sha256:}-$(uname -m)-v1"
  exit 0
fi
# The archive directory actions/cache restores (main runs also fill it), and
# the image reference --prepare chose for this job's later container runs: the
# pinned reference after a pull, or the verified image ID after a cache load
# (a loaded image cannot carry a registry digest reference).
image_cache=${CI_BROWSER_IMAGE_CACHE:-}
run_ref_file="$RUNNER_TEMP/ci-browser-image.ref"
run_ref=$image
if [[ -s $run_ref_file ]]; then run_ref=$(<"$run_ref_file"); fi
node_directory=$(dirname "$(command -v node)")
case "$node_directory/" in
  "$RUNNER_TOOL_CACHE/"*) ;;
  *) echo 'CI_BROWSER_NODE_CUSTODY: Node must come from the selected runner tool cache' >&2; exit 1 ;;
esac
browser_temp="$RUNNER_TEMP/ci-browser"
mkdir -p "$browser_temp/home" "$browser_temp/tmp"
name="mitzo-browser-${GITHUB_RUN_ID}-$$"
docker_client_pid=''
args=(run --rm --init --pull=never --ipc=host --name "$name"
  --user "$(id -u):$(id -g)"
  --volume "$GITHUB_WORKSPACE:$GITHUB_WORKSPACE"
  --volume "$browser_temp:$browser_temp"
  --volume "$RUNNER_TOOL_CACHE:$RUNNER_TOOL_CACHE:ro"
  --workdir "$GITHUB_WORKSPACE"
  --env "PATH=$node_directory:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
  --env "HOME=$browser_temp/home"
  --env "RUNNER_TEMP=$browser_temp"
  --env "TMPDIR=$browser_temp/tmp")
if [[ -n ${S9_MGMT_PYTHON:-} ]]; then
  venv="$RUNNER_TEMP/telos-s9-python"
  if [[ $S9_MGMT_PYTHON != "$venv/bin/python" ]]; then
    echo 'CI_BROWSER_PYTHON_CUSTODY: unexpected canonical CLI environment' >&2
    exit 1
  fi
  args+=(--volume "$venv:$venv:ro")
fi
# Explicitly retain test/run attribution without forwarding tokens or credentials.
for variable in CI GITHUB_ACTIONS GITHUB_SHA GITHUB_RUN_ID GITHUB_RUN_ATTEMPT GITHUB_JOB GITHUB_WORKSPACE RUNNER_OS NODE_OPTIONS S9_MGMT_PYTHON S9_SUPPLEMENTAL_PORTABLE_CLI MITZO_CI_FAILURE_RECORDS; do
  args+=(--env "$variable")
done
cancel() {
  trap '' INT TERM
  local diagnostic="$RUNNER_TEMP/$name-cleanup.log"
  # Retire the client before reconciling the owned name: an unfinished `run`
  # could otherwise create/start the container after stop reports it absent.
  # jobs covers cancellation between background launch and PID assignment.
  local client_pid=${docker_client_pid:-$(jobs -pr)}
  if [[ -n $client_pid ]]; then
    if kill -0 "$client_pid" 2>/dev/null && ! kill -KILL "$client_pid" 2>"$diagnostic"; then
      echo "CI_BROWSER_CLIENT_CLEANUP: failed to retire Docker client $client_pid" >&2
      cat "$diagnostic" >&2
    fi
    local client_exit=0
    wait "$client_pid" 2>"$diagnostic" || client_exit=$?
    if [[ $client_exit == 127 ]]; then
      echo "CI_BROWSER_CLIENT_CLEANUP: Docker client $client_pid could not be joined" >&2
      cat "$diagnostic" >&2
    fi
  fi
  if ! docker stop --time 10 "$name" 2>"$diagnostic" && ! grep -Fq 'No such container' "$diagnostic"; then
    echo "CI_BROWSER_CONTAINER_CLEANUP: failed to stop $name after cancellation" >&2
    cat "$diagnostic" >&2
  fi
  # Stop alone leaves a created, unstarted container available to a pending start.
  if ! docker rm --force "$name" 2>"$diagnostic" && ! grep -Fq 'No such container' "$diagnostic"; then
    echo "CI_BROWSER_CONTAINER_CLEANUP: failed to remove $name after cancellation" >&2
    cat "$diagnostic" >&2
  fi
  exit "$1"
}
trap 'cancel 130' INT
trap 'cancel 143' TERM
run_container() {
  # Waiting on a background CLI lets the shell handle cancellation immediately.
  docker "${args[@]}" "$run_ref" "$@" &
  docker_client_pid=$!
  wait "$docker_client_pid"
  docker_client_pid=''
}
# The image is content-addressed, so a retried pull fetches exactly the same
# bytes; only registry transport failures (MCR connection timeouts) repeat.
# Each failed attempt stays visible in the log and the last one fails the job.
#
# One overall deadline covers every attempt and backoff (default 780 s, two
# minutes inside the step's 15-minute timeout), so the named failure is always
# logged. 14 Dec: MCR served the ~1 GB image at about 2.2 MiB/s, which needs
# over 7 minutes; usually it takes 20-40 s, and main's cached copy avoids MCR. A pull is never stopped while it progresses: a killed pull loses its
# layers (14 Dec: completed layers were downloaded again on every retry), so
# the first attempt may use the whole budget. A retry follows only a pull that
# failed by itself (a registry transport error) or stalled: no new output and
# no new bytes received for the stall window (default 120 s; a healthy pull
# takes about 20-40 s). Without a TTY, docker pull prints nothing while a large
# layer downloads, so the runner's received bytes show a slow pull is alive.
ms() { awk -v s="$1" 'BEGIN { printf "%d", s * 1000 }'; }
# "<complete output lines> <MiB received on every interface except loopback>",
# in one process per poll.
pull_progress() {
  local net_dev=${CI_BROWSER_NET_DEV:-/proc/net/dev}
  [[ -r $net_dev ]] || net_dev=/dev/null
  awk 'FILENAME == ARGV[1] { lines++; next }
    FNR > 2 { sub(/:/, " "); if ($1 != "lo") bytes += $2 }
    END { printf "%d %d\n", lines, bytes / 1048576 }' "$1" "$net_dev"
}
retire_pull() {
  kill -TERM "$docker_client_pid" 2>/dev/null || true
  wait "$docker_client_pid" 2>/dev/null || true
  docker_client_pid=''
}
# Stream the pull's new output to the step log: complete lines while it runs,
# everything once it has ended.
show_pull_output() {
  if [[ $2 == all ]]; then
    sed -n "$((shown + 1)),\$p" "$1"
  elif (($2 > shown)); then
    sed -n "$((shown + 1)),${2}p" "$1"
    shown=$2
  fi
}
# 0 pulled, 1 failed by itself, 2 stalled, 3 out of time.
watch_pull() {
  local log="$RUNNER_TEMP/$name-pull.log" progress last first_mib idle_ms=0 attempt_ms=0 status=0 shown=0
  : >"$log"
  # Backgrounded, as run_container does, so cancellation is handled at once.
  docker pull "$image" >>"$log" 2>&1 &
  docker_client_pid=$!
  last=$(pull_progress "$log")
  first_mib=${last#* }
  while kill -0 "$docker_client_pid" 2>/dev/null; do
    sleep "$poll" &
    wait $!
    spent_ms=$((spent_ms + poll_ms))
    attempt_ms=$((attempt_ms + poll_ms))
    idle_ms=$((idle_ms + poll_ms))
    progress=$(pull_progress "$log")
    show_pull_output "$log" "${progress%% *}"
    # A pull that ended during this poll keeps its own result, even at the deadline.
    kill -0 "$docker_client_pid" 2>/dev/null || break
    if [[ $progress != "$last" ]]; then
      last=$progress
      idle_ms=0
    fi
    # Evidence for the diagnostic: what arrived during this attempt. Unrelated
    # traffic on the runner also counts, so this shows whether stall detection
    # can fire on hosted runners.
    pull_evidence="received $((${progress#* } - first_mib)) MiB in $(awk -v ms="$attempt_ms" 'BEGIN { printf "%g", ms / 1000 }')s of attempt $attempt"
    if ((spent_ms >= deadline_ms || SECONDS - started >= deadline_s)); then
      retire_pull
      show_pull_output "$log" all
      return 3
    fi
    if ((idle_ms >= stall_ms)); then
      retire_pull
      show_pull_output "$log" all
      return 2
    fi
  done
  wait "$docker_client_pid" || status=$?
  docker_client_pid=''
  show_pull_output "$log" all
  ((status == 0)) || return 1
}
pull_image() {
  local attempt delay status started=$SECONDS spent_ms=0 pull_evidence=''
  local poll=${CI_BROWSER_PULL_POLL_SECONDS:-1} stall=${CI_BROWSER_PULL_STALL_SECONDS:-120}
  local deadline=${CI_BROWSER_PULL_DEADLINE_SECONDS:-780} backoff=${CI_BROWSER_PULL_BACKOFF_SECONDS:-15}
  local poll_ms stall_ms deadline_ms deadline_s
  poll_ms=$(ms "$poll")
  stall_ms=$(ms "$stall")
  deadline_ms=$(ms "$deadline")
  # Wall-clock backstop in whole seconds, in case polling overhead accumulates.
  deadline_s=$(((deadline_ms + 999) / 1000))
  for attempt in 1 2 3; do
    echo "CI_BROWSER_IMAGE_PULL: attempt $attempt of 3 for $image" >&2
    status=0
    watch_pull || status=$?
    case $status in
      0) return 0 ;;
      2) echo "CI_BROWSER_IMAGE_PULL_STALLED: attempt $attempt made no progress for ${stall}s ($pull_evidence)" >&2 ;;
      3)
        echo "CI_BROWSER_IMAGE_PULL_TIMEOUT: pull deadline of ${deadline}s reached during attempt $attempt; $pull_evidence" >&2
        break
        ;;
    esac
    ((attempt < 3)) || break
    delay=$((attempt * backoff))
    if ((spent_ms + delay * 1000 >= deadline_ms)); then
      echo "CI_BROWSER_IMAGE_PULL_TIMEOUT: pull deadline of ${deadline}s leaves no time to retry" >&2
      break
    fi
    echo "CI_BROWSER_IMAGE_PULL_RETRY: attempt $attempt failed; retrying in ${delay}s" >&2
    # Backgrounded so a cancellation is handled at once, not after the delay.
    sleep "$delay" &
    wait $!
    spent_ms=$((spent_ms + delay * 1000))
  done
  echo "CI_BROWSER_IMAGE_PULL_FAILED: $image after $attempt attempts" >&2
  return 1
}
docker_client() {
  # Backgrounded, as run_container does, so cancellation is handled at once.
  local status=0
  docker "$@" &
  docker_client_pid=$!
  wait "$docker_client_pid" || status=$?
  docker_client_pid=''
  return "$status"
}
# Use the cached archive only when loading it yields exactly the image ID that
# main recorded right after pulling the pinned digest (docker verifies the
# digest on pull, the cache key carries the digest, and only main writes the
# cache). Anything else is discarded and the image is pulled from MCR.
load_cached_image() {
  local archive="$image_cache/image.tar" expected loaded status=0 ref
  [[ -n $image_cache ]] || return 1
  if [[ ! -s $archive || ! -s $image_cache/image.id ]]; then
    echo "CI_BROWSER_IMAGE_CACHE_MISS: no cached archive for $image; pulling" >&2
    return 1
  fi
  expected=$(<"$image_cache/image.id")
  docker_client load -i "$archive" >"$image_cache/load.log" 2>&1 || status=$?
  loaded=$(sed -n 's/^Loaded image ID: //p; s/^Loaded image: //p' "$image_cache/load.log")
  if ((status == 0)) && [[ $loaded == "$expected" ]]; then
    echo "CI_BROWSER_IMAGE_CACHE_HIT: loaded $expected for $image" >&2
    run_ref=$expected
    return 0
  fi
  echo "CI_BROWSER_IMAGE_CACHE_MISMATCH: the archive for $image loaded '${loaded:-nothing}' (exit $status), expected $expected; discarding it and pulling" >&2
  cat "$image_cache/load.log" >&2
  for ref in $loaded; do docker rmi --force "$ref" >/dev/null 2>&1 || true; done
  rm -f "$archive" "$image_cache/image.id"
  return 1
}
# On main, after a successful pull, save the pinned image for later runs and
# tell the workflow (saved=true) so only a real archive is cached: the key is
# immutable, so caching an empty directory would disable the cache. A failed
# save leaves no directory behind; the pull itself already succeeded.
save_cached_image() {
  local id
  [[ -n $image_cache && ${CI_BROWSER_IMAGE_SAVE:-} == 1 ]] || return 0
  mkdir -p "$image_cache"
  if id=$(docker image inspect --format '{{.Id}}' "$image") && [[ -n $id ]] &&
    docker_client save -o "$image_cache/image.tar" "$id"; then
    printf '%s\n' "$id" >"$image_cache/image.id"
    echo "CI_BROWSER_IMAGE_CACHE_SAVED: $id for $image" >&2
    if [[ -n ${GITHUB_OUTPUT:-} ]]; then echo 'saved=true' >>"$GITHUB_OUTPUT"; fi
  else
    rm -rf "$image_cache"
    echo "CI_BROWSER_IMAGE_CACHE_SAVE_FAILED: $image stays uncached; this run pulled it" >&2
  fi
}
if [[ ${1:-} == --prepare ]]; then
  shift
  run_ref=$image
  if ! load_cached_image; then
    pull_image
    save_cached_image
  fi
  printf '%s\n' "$run_ref" >"$run_ref_file"
  run_container node -e '
    const fs = require("node:fs");
    const version = require("playwright-core/package.json").version;
    if (version !== "1.63.0" || process.env.PLAYWRIGHT_BROWSERS_PATH !== "/ms-playwright")
      throw new Error("CI_PLAYWRIGHT_IMAGE_MISMATCH: update the image alongside the Playwright lockfile");
    const playwright = require("playwright-core");
    for (const name of process.argv.slice(1)) {
      if (!["chromium", "webkit", "firefox"].includes(name)) throw new Error(`Unsupported browser: ${name}`);
      const executable = playwright[name].executablePath();
      fs.accessSync(executable, fs.constants.X_OK);
      console.log(`Using preinstalled ${name} ${version}: ${executable}`);
    }
  ' "$@"
else
  run_container "$@"
fi
