#!/usr/bin/env bash
set -euo pipefail
# Why: `wait "$!"` after `< <(...)` sometimes loses the status of a command that already ended.
shopt -s lastpipe

: "${REPORT?}" "${EXTRA_ARGS?}" "${FILE_GLOBS?}" "${GITHUB_OUTPUT?}"

mkdir -p -- "$(dirname -- "$REPORT")"
args=(--no-progress --verbose --format json --output "$REPORT")
if [[ -n "$STANDARDS_PATH" ]]; then args+=(--config "${STANDARDS_PATH}/lychee.toml"); fi
if [[ -n "$CALLER_CONFIG" ]]; then args+=(--config "$CALLER_CONFIG"); fi
args+=(--host-concurrency 4 --host-request-interval 250ms --max-retries 4 --retry-wait-time 5 --timeout 40)
split_quoted() {
  printf '%s\n' "$2" | xargs -r printf -- '%s\0' | mapfile -d '' -t "$1" || {
    printf 'exit-code=2\n' >>"$GITHUB_OUTPUT"
    exit 1
  }
}
extra=()
files=()
split_quoted extra "$EXTRA_ARGS"
split_quoted files "$FILE_GLOBS"
rc=0
lychee "${args[@]}" "${extra[@]}" "${files[@]}" || rc=$?
printf 'exit-code=%s\n' "$rc" >>"$GITHUB_OUTPUT"
