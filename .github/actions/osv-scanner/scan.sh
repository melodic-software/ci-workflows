#!/usr/bin/env bash
set -euo pipefail

: "${ALLOW_NO_LOCKFILES:?ALLOW_NO_LOCKFILES is required}"
: "${OSV_BINARY:?OSV_BINARY is required}"
: "${OSV_RESULTS:?OSV_RESULTS is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
SCAN_ARGS="${SCAN_ARGS:-}"

case "$ALLOW_NO_LOCKFILES" in true | false) ;; *) exit 2 ;; esac
parsed_args=()
while IFS= read -r argument || [[ -n "$argument" ]]; do
  [[ -z "$argument" ]] && continue
  case "$argument" in
    --format | --format=* | --output | --output=* | --output-file | --output-file=*)
      echo "::error::scan-args cannot override the workflow-owned output contract."
      exit 2
      ;;
    *) ;;
  esac
  parsed_args+=("$argument")
done <<<"$SCAN_ARGS"
if ((${#parsed_args[@]} == 0)); then
  echo '::error::scan-args must contain at least one argument.'
  exit 2
fi
allow_args=()
if [[ "$ALLOW_NO_LOCKFILES" == true ]]; then
  allow_args+=(--allow-no-lockfiles)
fi
set +e
"$OSV_BINARY" scan source \
  --format=sarif \
  --output-file="$OSV_RESULTS" \
  "${allow_args[@]}" \
  "${parsed_args[@]}"
status=$?
set -e
echo "exit-code=$status" >>"$GITHUB_OUTPUT"
echo "OSV-Scanner exit code: $status"
