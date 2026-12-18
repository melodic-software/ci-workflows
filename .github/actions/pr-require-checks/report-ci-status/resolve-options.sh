#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

treat_skipped_as="${TREAT_SKIPPED_AS:-fail}"
draft="${DRAFT:-allow}"
exempt_authors="${EXEMPT_AUTHORS:-}"
enforce_hold_label="${ENFORCE_HOLD_LABEL:-false}"
rerun_contract_only_siblings="${RERUN_CONTRACT_ONLY_SIBLINGS:-true}"
yield_wait_seconds="${YIELD_WAIT_SECONDS:-0}"
step_name="${STEP_NAME:-}"
alias_jobs="${ALIAS_JOBS:-}"

if [[ -n "${OPTIONS_JSON:-}" ]]; then
  if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
    echo '::error::report-ci-status: options-json must be a JSON object'
    exit 1
  fi
  unknown_keys="$(jq -r 'keys - ["treat-skipped-as","draft","exempt-authors","enforce-hold-label","rerun-contract-only-siblings","yield-wait-seconds","step-name","alias-jobs"] | join(", ")' <<<"$OPTIONS_JSON")"
  if [[ -n "$unknown_keys" ]]; then
    echo "::error::report-ci-status: options-json contains unsupported key(s): ${unknown_keys}"
    exit 1
  fi
  read_report_option() {
    local key="$1" target="$2" val
    if jq -e --arg k "$key" 'has($k) and (.[$k] != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
      val="$(jq -r --arg k "$key" '.[$k] | tostring' <<<"$OPTIONS_JSON")"
      printf -v "$target" '%s' "$val"
    fi
  }
  read_report_option treat-skipped-as treat_skipped_as
  read_report_option draft draft
  read_report_option exempt-authors exempt_authors
  read_report_option enforce-hold-label enforce_hold_label
  read_report_option rerun-contract-only-siblings rerun_contract_only_siblings
  read_report_option yield-wait-seconds yield_wait_seconds
  read_report_option step-name step_name
  read_report_option alias-jobs alias_jobs
fi

for single_line in "$treat_skipped_as" "$draft" "$exempt_authors" "$enforce_hold_label"; do
  if [[ "$single_line" == *$'\n'* || "$single_line" == *$'\r'* ]]; then
    echo '::error::report-ci-status: scalar options must be single-line strings'
    exit 1
  fi
done

aggregate_base_json="$(
  jq -nc \
    --arg rerun "$rerun_contract_only_siblings" \
    --arg yield_wait "$yield_wait_seconds" \
    --arg step_name "$step_name" \
    --arg alias_jobs "$alias_jobs" \
    '{
      "rerun-contract-only-siblings": $rerun,
      "yield-wait-seconds": $yield_wait,
      "step-name": $step_name,
      "alias-jobs": $alias_jobs
    }'
)"

{
  printf 'treat-skipped-as=%s\n' "$treat_skipped_as"
  printf 'draft=%s\n' "$draft"
  printf 'exempt-authors=%s\n' "$exempt_authors"
  printf 'enforce-hold-label=%s\n' "$enforce_hold_label"
  printf 'aggregate-base-json=%s\n' "$aggregate_base_json"
} >>"$GITHUB_OUTPUT"
