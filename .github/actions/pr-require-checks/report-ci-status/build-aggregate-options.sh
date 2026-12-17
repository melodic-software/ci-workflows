#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
: "${AGGREGATE_BASE_JSON:?AGGREGATE_BASE_JSON is required}"

if ! jq -e 'type == "object"' <<<"$AGGREGATE_BASE_JSON" >/dev/null 2>&1; then
  echo '::error::report-ci-status: aggregate-base-json must be a JSON object'
  exit 1
fi

contract_only="${CONTRACT_ONLY:-false}"
job_status="${JOB_STATUS:-}"
contract_outcome="${CONTRACT_OUTCOME:-}"
draft_outcome="${DRAFT_OUTCOME:-}"
contract_read_at="${CONTRACT_READ_AT:-}"

rerun_created_after=""
if [[ "$contract_outcome" != success ]]; then
  rerun_created_after="$contract_read_at"
fi

drop_hold=false
if [[ "$contract_only" == true ]]; then
  if [[ "$job_status" == failure || "$contract_outcome" == failure || "$draft_outcome" == failure ]]; then
    drop_hold=true
  fi
fi

options_json="$(
  jq -nc \
    --argjson base "$AGGREGATE_BASE_JSON" \
    --arg rerun_created_after "$rerun_created_after" \
    --argjson drop_hold "$drop_hold" \
    '{
      "yield-to-full-run": "true",
      "carry-forward-wait-seconds": "0",
      "rerun-contract-only-siblings": ($base["rerun-contract-only-siblings"] // "true"),
      "rerun-created-after": $rerun_created_after,
      "step-name": ($base["step-name"] // ""),
      "alias-jobs": ($base["alias-jobs"] // ""),
      "yield-wait-seconds": (if $drop_hold then "0" else ($base["yield-wait-seconds"] // "0") end)
    }'
)"

printf 'options-json=%s\n' "$options_json" >>"$GITHUB_OUTPUT"
