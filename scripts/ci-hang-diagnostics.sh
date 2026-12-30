#!/usr/bin/env bash
# Record why a test command stopped making progress, then kill its Node processes.
#
# Usage: ci-hang-diagnostics.sh PROCESS_GROUP_ID OUTPUT_DIR
#
# For every process in the group: its state, kernel wait channel and CPU time
# (a busy loop and a blocked syscall look different), and on Linux its threads,
# kernel stack (with passwordless sudo) and open descriptors. Then, per Node
# process, the JavaScript it is stuck in:
#   - idle event loop: a SIGUSR2 diagnostic report with its libuv handles, sent
#     only to processes that handle SIGUSR2 (Vitest workers, see
#     tests/support/ci-hang-report.ts); it would terminate any other Node process;
#   - busy event loop: reports never run, so scripts/ci-node-stack.mjs pauses
#     it through the inspector and prints its call frames;
#   - blocked in native code: neither answers; a gdb backtrace when available.
# Each Node process is killed after its capture, which also frees the inspector
# port for the next one. Every unavailable source is named, never skipped
# silently. Always exits 0: the caller owns the outcome.
set -uo pipefail
group=${1:?process group id required}
out=${2:?output directory required}
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
mkdir -p "$out"
note() { echo "ci-hang-diagnostics: $*" | tee -a "$out/summary.txt"; }

ps -eo pid,ppid,pgid,stat,wchan:32,etimes,time,rss,args --forest >"$out/ps.txt" 2>&1 ||
  ps -axo pid,ppid,pgid,stat,etime,time,rss,command >"$out/ps.txt" 2>&1 ||
  note "ps unavailable: $(head -c 200 "$out/ps.txt")"
pids=() node_pids=()
while read -r pid pgid comm; do
  [[ $pgid == "$group" ]] || continue
  pids+=("$pid")
  # Identify Node by its executable. On Linux CI, comm matched no Node process
  # (comm is a settable thread name); macOS ps prints the executable path.
  program=$(readlink "/proc/$pid/exe" 2>/dev/null || echo "$comm")
  [[ $(basename "$program") == node ]] && node_pids=("$pid" ${node_pids[@]+"${node_pids[@]}"})
done < <(ps -eo pid=,pgid=,comm= 2>/dev/null)
(( ${#pids[@]} )) || note "no processes found in group $group"
sudo_ok=false
sudo -n true 2>/dev/null && sudo_ok=true

for pid in ${pids[@]+"${pids[@]}"}; do
  [[ -d /proc/$pid ]] || { note "pid $pid: /proc unavailable (not Linux or already exited); see ps.txt"; continue; }
  dir="$out/pid-$pid"
  mkdir -p "$dir"
  tr '\0' ' ' <"/proc/$pid/cmdline" >"$dir/cmdline" 2>/dev/null
  cat "/proc/$pid/status" >"$dir/status" 2>&1
  cat "/proc/$pid/wchan" >"$dir/wchan" 2>&1
  for task in /proc/"$pid"/task/*; do
    echo "$(basename "$task") $(awk '{print $3, "utime=" $14, "stime=" $15}' "$task/stat" 2>/dev/null) wchan=$(cat "$task/wchan" 2>/dev/null)"
  done >"$dir/threads" 2>&1
  ls -l "/proc/$pid/fd" >"$dir/fd" 2>&1
  if [[ $sudo_ok == true ]]; then
    sudo -n cat "/proc/$pid/stack" >"$dir/kernel-stack" 2>&1
  else
    echo "kernel stack unavailable: passwordless sudo is not available" >"$dir/kernel-stack"
  fi
  note "pid $pid state=$(awk '/^State:/ { print $2 $3 }' "$dir/status" 2>/dev/null) wchan=$(cat "$dir/wchan" 2>/dev/null) cmd=$(cut -c1-160 "$dir/cmdline" 2>/dev/null)"
done

# SIGUSR2 terminates a Node process that has not installed a report handler, so
# only processes whose caught-signal mask includes it (bit 0x800, signal 12) get it.
catches_usr2() {
  local mask
  mask=$(awk '/^SigCgt:/ { print $2 }' "/proc/$1/status" 2>/dev/null)
  [[ -n $mask ]] && (( (16#$mask & 0x800) != 0 ))
}
signalled=()
for pid in ${node_pids[@]+"${node_pids[@]}"}; do
  if catches_usr2 "$pid"; then
    kill -USR2 "$pid" 2>/dev/null && signalled+=("$pid") ||
      note "pid $pid: report signal failed (already exited?)"
  fi
done
reported() { compgen -G "$out/report.*.$1.*.json" >/dev/null; }
for _ in 1 2 3 4 5; do
  missing=0
  for pid in ${signalled[@]+"${signalled[@]}"}; do reported "$pid" || missing=$((missing + 1)); done
  (( missing == 0 )) && break
  sleep 1
done

# Newest first: Vitest workers before their parent.
for pid in ${node_pids[@]+"${node_pids[@]}"}; do
  if reported "$pid"; then
    note "pid $pid: idle event loop; Node diagnostic report written"
  elif timeout 25 node "$here/ci-node-stack.mjs" "$pid" >"$out/node-stack-$pid.txt" 2>&1; then
    note "pid $pid: busy event loop; JavaScript stack:"
    grep -A20 '^Node JavaScript stack' "$out/node-stack-$pid.txt" | tee -a "$out/summary.txt"
  else
    note "pid $pid: no report or JavaScript stack ($(grep -m1 node_stack_unavailable "$out/node-stack-$pid.txt" || echo 'stack capture timed out')); likely blocked in native code"
    if ! command -v gdb >/dev/null; then
      note "pid $pid: gdb not installed; no native backtrace"
    elif [[ $sudo_ok != true ]]; then
      note "pid $pid: passwordless sudo unavailable; no native backtrace"
    else
      mkdir -p "$out/pid-$pid"
      timeout 60 sudo -n gdb -p "$pid" -batch -ex 'thread apply all bt' >"$out/pid-$pid/native-backtrace" 2>&1 ||
        note "pid $pid: gdb backtrace failed (see pid-$pid/native-backtrace)"
    fi
  fi
  kill -KILL "$pid" 2>/dev/null
done

# The JavaScript stack of each idle report, so the job log alone names the code.
for report in "$out"/report.*.json; do
  [[ -e $report ]] || break
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const stack = (r.javascriptStack?.stack ?? []).slice(0, 12).join("\n    ");
    const handles = (r.libuv ?? []).filter((h) => h.is_active).map((h) => h.type);
    console.log(`Node report pid ${r.header?.processId}: ${r.javascriptStack?.message ?? "no JavaScript stack"}\n    ${stack}\n    active handles: ${handles.join(", ") || "none"}`);
  ' "$report" 2>&1 | tee -a "$out/summary.txt"
done
exit 0
