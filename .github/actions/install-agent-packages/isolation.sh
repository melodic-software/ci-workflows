# shellcheck shell=bash

: "${RUNNER_TEMP:?}"
home=$(mktemp -d "$RUNNER_TEMP/locked-packages.XXXXXXXX")
trap 'rm -rf "$home"' EXIT

stop() {
  local problem
  problem="The locked packages are not installed. $(tr -s '[:space:]' ' ' <<<"$1" | cut -c1-400)"
  mkdir -p .automation-context
  printf '%s\n' "$problem" >>.automation-context/harness-problems.jsonl
  echo "::error::$problem"
  exit 1
}

isolate() {
  # shellcheck disable=SC2034 # false-positive: npm.sh and nuget.sh, which source this file, read it
  isolated=(env -i "PATH=$PATH" "HOME=$home" "TMPDIR=$home" timeout --kill-after=10 "$1"
    bwrap --die-with-parent --ro-bind / / --dev /dev --ro-bind-try /dev/shm /dev/shm
    --bind "$home" "$home" "${@:2}")
}
