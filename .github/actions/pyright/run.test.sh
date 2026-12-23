#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
captured_arguments="$temporary_directory/arguments"

cat >"$temporary_directory/uvx" <<'FAKE'
#!/usr/bin/env bash
printf '%s\n' "$*" >"$CAPTURED_ARGUMENTS"
FAKE
chmod +x "$temporary_directory/uvx"

run() {
  exit_code=0
  output="$(PATH="$temporary_directory:$PATH" CAPTURED_ARGUMENTS="$captured_arguments" \
    CONFIG="$1" VERSION=1.1.414 WARNINGS_AS_ERRORS=true PATHS=src \
    env -C "$temporary_directory" bash "$action_directory/run.sh" 2>&1)" || exit_code=$?
}

run pyrightconfig.json
if [[ "$exit_code" -ne 2 || -f "$captured_arguments" ]]; then
  printf 'FAIL: a missing config must stop the check before Pyright runs (exit %s)\n' "$exit_code" >&2
  exit 1
fi
if [[ "$output" != *"::error::pyright: config path not found: pyrightconfig.json. Fix: "*"Not a fix: "* ]]; then
  printf 'FAIL: the missing config message gives no fix: %s\n' "$output" >&2
  exit 1
fi

printf '{}\n' >"$temporary_directory/pyrightconfig.json"
run pyrightconfig.json
arguments="$(<"$captured_arguments")"
if [[ "$exit_code" -ne 0 || "$arguments" != 'pyright@1.1.414 --warnings -p pyrightconfig.json src' ]]; then
  printf 'FAIL: committing the config must clear the message (exit %s, uvx %s)\n' "$exit_code" "$arguments" >&2
  exit 1
fi
echo 'All pyright run.sh tests passed.'
