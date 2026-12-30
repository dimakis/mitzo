#!/usr/bin/env bash
# Run one CI test command with its output captured for scripts/ci-failure-report.mjs.
#
# Test output is not a channel for check annotations: a passing test that prints a
# workflow command (for example a negative-path test of an annotating CI script)
# would otherwise fill GitHub's ten-annotation step cap and hide the real failure.
# Command processing is suppressed for the test output only; the failure report
# re-emits real failures from the structured reports and collapses the rest.
#
# Usage: ci-test-step.sh LOG_FILE COMMAND [ARGS...]
# The exit status is exactly the command's.
#
# CI_TEST_STEP_DEADLINE_SECONDS arms a deadline. A test worker whose event loop
# is blocked never reaches its own Vitest timeout (a Linux unit shard sat silent
# for 47 minutes on 11 Dec 2026). At the deadline scripts/ci-hang-diagnostics.sh
# records the process tree and wait states and the JavaScript stack of each Node
# process; this script then kills the command and exits 124 with the stable code
# ci_test_step_deadline_exceeded.
# Evidence goes to CI_TEST_STEP_DIAGNOSTICS (default: hang-diagnostics beside LOG_FILE).
set -uo pipefail
log=${1:?log file required}
shift
(( $# )) || { echo 'ci-test-step.sh: command required' >&2; exit 2; }
mkdir -p "$(dirname "$log")"
deadline=${CI_TEST_STEP_DEADLINE_SECONDS:-}
if [[ -n $deadline && ! $deadline =~ ^[1-9][0-9]*$ ]]; then
  echo "ci-test-step.sh: CI_TEST_STEP_DEADLINE_SECONDS must be a positive integer, got '$deadline'" >&2
  exit 2
fi
diagnostics=${CI_TEST_STEP_DIAGNOSTICS:-$(dirname "$log")/hang-diagnostics}
token="ci-test-output-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
echo "::stop-commands::$token"
status=0
expired=false
if [[ -z $deadline ]]; then
  "$@" 2>&1 | tee "$log" || status=$?
else
  # The report directory must exist before a worker is asked to write into it.
  mkdir -p "$diagnostics"
  export MITZO_CI_NODE_REPORT_DIR
  MITZO_CI_NODE_REPORT_DIR=$(cd "$diagnostics" && pwd)
  # Job control gives the command its own process group, so the whole test tree
  # can be signalled and killed without touching this script.
  set -m
  ("$@" 2>&1 | tee "$log") &
  command_pid=$!
  set +m
  # Its own group no longer receives the runner's cancellation signals; forward them.
  trap 'kill -INT -- "-$command_pid" 2>/dev/null' INT
  trap 'kill -TERM -- "-$command_pid" 2>/dev/null' TERM
  started=$SECONDS
  while kill -0 "$command_pid" 2>/dev/null; do
    if (( SECONDS - started >= deadline )); then
      expired=true
      break
    fi
    sleep 0.2
  done
  if [[ $expired == true ]]; then
    bash "$(dirname "${BASH_SOURCE[0]}")/ci-hang-diagnostics.sh" "$command_pid" "$diagnostics"
    kill -TERM -- "-$command_pid" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$command_pid" 2>/dev/null || break
      sleep 1
    done
    kill -KILL -- "-$command_pid" 2>/dev/null
  fi
  wait "$command_pid" || status=$?
  # A forwarded signal interrupts wait before the command has exited.
  while kill -0 "$command_pid" 2>/dev/null; do
    status=0
    wait "$command_pid" || status=$?
  done
  if [[ $expired == true ]]; then status=124; fi
fi
echo "::$token::"
if [[ $expired == true ]]; then
  echo "::error title=ci_test_step_deadline_exceeded::The test command ran past its ${deadline} s deadline and was killed. Process states, stacks and Node reports are in ${diagnostics}."
fi
exit "$status"
