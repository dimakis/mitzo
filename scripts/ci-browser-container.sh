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
node_directory=$(dirname "$(command -v node)")
case "$node_directory/" in
  "$RUNNER_TOOL_CACHE/"*) ;;
  *) echo 'CI_BROWSER_NODE_CUSTODY: Node must come from the selected runner tool cache' >&2; exit 1 ;;
esac
browser_temp="$RUNNER_TEMP/ci-browser"
mkdir -p "$browser_temp/home" "$browser_temp/tmp"
name="mitzo-browser-${GITHUB_RUN_ID}-$$"
docker_client_pid=''
pull_watchdog_pid=''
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
  # A pending pull watchdog has nothing to clean up; just retire it.
  if [[ -n $pull_watchdog_pid ]]; then kill -TERM "$pull_watchdog_pid" 2>/dev/null || true; fi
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
  docker "${args[@]}" "$image" "$@" &
  docker_client_pid=$!
  wait "$docker_client_pid"
  docker_client_pid=''
}
# The image is content-addressed, so a retried pull fetches exactly the same
# bytes; only registry transport failures (MCR connection timeouts) repeat.
# Each failed attempt stays visible in the log and the last one fails the job.
#
# Each attempt is bounded. A healthy pull takes about 20-40 s; a stalled one
# (one layer took 8 min on 14 Dec) would otherwise use up the step's 8-minute
# timeout without logging why. Three bounded attempts plus backoff
# (3 x 120 + 15 + 30 = 405 s) end before that timeout, and completed layers are
# kept, so a retry resumes on a fresh connection.
pull_attempt() {
  local limit=${CI_BROWSER_PULL_ATTEMPT_SECONDS:-120} status=0 watchdog=0
  # Background the client, as run_container does, so cancellation is handled at once.
  docker pull "$image" &
  docker_client_pid=$!
  # Exits 3 only if it fired. Its stdio is detached so it can never hold the
  # step's output open.
  (
    trap 'kill "${sleeper:-}" 2>/dev/null; exit 0' TERM
    sleep "$limit" &
    sleeper=$!
    wait "$sleeper"
    trap '' TERM
    kill -TERM "$docker_client_pid" 2>/dev/null
    exit 3
  ) </dev/null >/dev/null 2>&1 &
  pull_watchdog_pid=$!
  wait "$docker_client_pid" || status=$?
  docker_client_pid=''
  kill -TERM "$pull_watchdog_pid" 2>/dev/null || true
  wait "$pull_watchdog_pid" 2>/dev/null || watchdog=$?
  pull_watchdog_pid=''
  if ((status != 0 && watchdog == 3)); then
    echo "CI_BROWSER_IMAGE_PULL_TIMEOUT: attempt $attempt exceeded ${limit}s" >&2
  fi
  return "$status"
}
pull_image() {
  local attempt delay
  for attempt in 1 2 3; do
    echo "CI_BROWSER_IMAGE_PULL: attempt $attempt of 3 for $image" >&2
    if pull_attempt; then return 0; fi
    if ((attempt == 3)); then
      echo "CI_BROWSER_IMAGE_PULL_FAILED: $image after $attempt attempts" >&2
      return 1
    fi
    delay=$((attempt * ${CI_BROWSER_PULL_BACKOFF_SECONDS:-15}))
    echo "CI_BROWSER_IMAGE_PULL_RETRY: attempt $attempt failed; retrying in ${delay}s" >&2
    # Backgrounded so a cancellation is handled at once, not after the delay.
    sleep "$delay" &
    wait $!
  done
}
if [[ ${1:-} == --prepare ]]; then
  shift
  pull_image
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
