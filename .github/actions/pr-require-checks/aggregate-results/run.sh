#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${OPTIONS_JSON:-}" ]]; then
  if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
    echo '::error::options-json must be a JSON object'
    exit 1
  fi
  unknown_keys="$(jq -r 'keys - ["treat-skipped-as","contract-only","same-repo","status-context","carry-forward-wait-seconds","rerun-contract-only-siblings","rerun-wait-seconds","rerun-created-after","record-pending","yield-to-full-run","yield-wait-seconds","step-name","alias-jobs","rate-limit-wait-seconds","repository","sha"] | join(", ")' <<<"$OPTIONS_JSON")"
  if [[ -n "$unknown_keys" ]]; then
    echo "::error::options-json contains unsupported key(s): ${unknown_keys}"
    exit 1
  fi
  read_aggregate_option() {
    local key="$1" target="$2" val
    if jq -e --arg k "$key" 'has($k) and (.[$k] != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
      val="$(jq -r --arg k "$key" '.[$k] | tostring' <<<"$OPTIONS_JSON")"
      printf -v "$target" '%s' "$val"
    fi
  }
  read_aggregate_option treat-skipped-as TREAT_SKIPPED_AS
  read_aggregate_option record-pending RECORD_PENDING
fi

: "${TREAT_SKIPPED_AS:?TREAT_SKIPPED_AS is required}"
RESULTS="${RESULTS:-}"
RECORD_PENDING="${RECORD_PENDING:-false}"

case "$TREAT_SKIPPED_AS" in
  pass | fail) ;;
  *)
    echo "::error::treat-skipped-as must be 'pass' or 'fail', got: ${TREAT_SKIPPED_AS}"
    exit 1
    ;;
esac

case "$RECORD_PENDING" in
  true)
    echo '::notice::record-pending is retired; standalone PR Check Contract replaces ci-lanes carry-forward.'
    exit 0
    ;;
  false | '') ;;
  *)
    echo "::error::record-pending must be 'true' or 'false', got: ${RECORD_PENDING}"
    exit 1
    ;;
esac

results=()
read -r -d '' -a results <<<"$RESULTS" || true
if [[ ${#results[@]} -eq 0 ]]; then
  echo '::error::results is required.'
  exit 1
fi

lane_number=0
for r in "${results[@]}"; do
  lane_number=$((lane_number + 1))
  case "$r" in
    success) ;;
    skipped)
      if [[ "$TREAT_SKIPPED_AS" == fail ]]; then
        echo "A lane did not pass (lane ${lane_number} of ${#results[@]}, result: ${r})."
        exit 1
      fi
      ;;
    *)
      echo "A lane did not pass (lane ${lane_number} of ${#results[@]}, result: ${r})."
      exit 1
      ;;
  esac
done

if [[ "$TREAT_SKIPPED_AS" == fail ]]; then
  echo 'All lanes passed.'
else
  echo 'All lanes passed or were skipped.'
fi
