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
set -uo pipefail
log=${1:?log file required}
shift
(( $# )) || { echo 'ci-test-step.sh: command required' >&2; exit 2; }
mkdir -p "$(dirname "$log")"
token="ci-test-output-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
echo "::stop-commands::$token"
status=0
"$@" 2>&1 | tee "$log" || status=$?
echo "::$token::"
exit "$status"
