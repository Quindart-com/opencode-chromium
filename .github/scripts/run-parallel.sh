#!/usr/bin/env bash
# Run independent check commands concurrently, print each log as a group, and fail
# if any command fails. Usage: run-parallel.sh <max-parallel> "label::command" ...
set -u
limit="${1:?usage: run-parallel.sh <max-parallel> <label::command>...}"
shift
if ! [[ "$limit" =~ ^[1-9][0-9]*$ ]]; then
  echo "run-parallel.sh: max-parallel must be a positive integer" >&2
  exit 2
fi

dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/run-parallel.XXXXXX")"
trap 'rm -rf "$dir"' EXIT

index=0
for spec in "$@"; do
  index=$((index + 1))
  label="${spec%%::*}"
  command="${spec#*::}"
  if [[ "$label" == "$spec" || -z "$command" ]]; then
    echo "run-parallel.sh: expected label::command, got: $spec" >&2
    exit 2
  fi
  printf '%s\n' "$label" > "$dir/$index.label"
  printf 'set -eo pipefail\n%s\n' "$command" > "$dir/$index.cmd"
done
total=$index
if (( total == 0 )); then
  echo "run-parallel.sh: no commands supplied" >&2
  exit 2
fi

pids=()
running=0
for i in $(seq 1 "$total"); do
  (
    bash "$dir/$i.cmd" > "$dir/$i.log" 2>&1
    printf '%s\n' "$?" > "$dir/$i.status"
  ) &
  pids+=("$!")
  running=$((running + 1))
  if (( running >= limit )); then
    wait -n 2>/dev/null || true
    running=$((running - 1))
  fi
done
wait 2>/dev/null || true

failed=0
for i in $(seq 1 "$total"); do
  label="$(cat "$dir/$i.label")"
  status="$(cat "$dir/$i.status" 2>/dev/null || echo 1)"
  if [[ "$status" == "0" ]]; then
    echo "::group::${label} (ok)"
  else
    echo "::group::${label} (failed: exit ${status})"
    failed=1
  fi
  cat "$dir/$i.log"
  echo "::endgroup::"
done
exit "$failed"
