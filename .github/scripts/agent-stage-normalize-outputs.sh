#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?}"
if [[ -n "${GITHUB_ENV:-}" ]]; then
  delimiter="LANE_ENV_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  {
    printf 'LANE_MESSAGES_FILE<<%s\n%s\n%s\n' "$delimiter" "${LANE_MESSAGES_FILE:-}" "$delimiter"
    printf 'LANE_LEG_JOB_ID<<%s\n%s\n%s\n' "$delimiter" "${LANE_LEG_JOB_ID:-}" "$delimiter"
    echo "LANE_RECORD=false"
  } >>"$GITHUB_ENV"
fi
claude_outcome="${CLAUDE_OUTCOME:-}"
if [[ -n "$claude_outcome" && "$claude_outcome" != "skipped" ]]; then
  effective_outcome="${claude_outcome:-failure}"
  failure_class="${CLAUDE_CLASS:-}"
  handoff="${CLAUDE_HANDOFF:-false}"
  handoff_reason="${CLAUDE_HANDOFF_REASON:-}"
  credential_resets="${CLAUDE_RESETS:-}"
  turns_used="${CLAUDE_TURNS:-0}"
  models_used="${CLAUDE_MODELS:-}"
  credential="${CLAUDE_CRED:-}"
  execution_file="${CLAUDE_EXEC_FILE:-}"
  execution_file_clean="${CLAUDE_EXEC_CLEAN:-false}"
  otel_file="${CLAUDE_OTEL_FILE:-}"
  log_file="${CLAUDE_LOG_FILE:-}"
  structured_output_file="${CLAUDE_STRUCTURED:-}"
  run_result_file=""
else
  effective_outcome="${ADAPTER_OUTCOME:-}"
  failure_class="${ADAPTER_CLASS:-}"
  if [[ "${ADAPTER_STEP_OUTCOME:-}" != "success" || "$effective_outcome" != "success" ]]; then
    effective_outcome="failure"
  fi
  handoff="${ADAPTER_HANDOFF:-false}"
  handoff_reason="${ADAPTER_HANDOFF_REASON:-}"
  credential_resets="${ADAPTER_RESETS:-}"
  turns_used="${ADAPTER_TURNS:-0}"
  models_used="${ADAPTER_MODELS:-}"
  credential="${ADAPTER_CRED:-}"
  execution_file="${ADAPTER_EXEC_FILE:-}"
  execution_file_clean="${ADAPTER_EXEC_CLEAN:-false}"
  otel_file="${ADAPTER_OTEL_FILE:-}"
  log_file="${ADAPTER_LOG_FILE:-}"
  structured_output_file="${ADAPTER_STRUCTURED:-}"
  run_result_file="${ADAPTER_RUN_RESULT:-}"
  if [[ -z "$run_result_file" && "$execution_file" == *run-result.v1.json ]]; then
    run_result_file="$execution_file"
  fi
fi

if [[ "$effective_outcome" == "success" && -z "$failure_class" &&
  -n "${JSON_SCHEMA_FILE:-}" && -z "$structured_output_file" ]]; then
  effective_outcome="failure"
  failure_class="review-unposted"
fi

if [[ -n "${GITHUB_ENV:-}" && -n "${execution_file:-}" ]]; then
  run_result_delimiter="LANE_RUN_RESULT_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  printf 'AUTOMATION_RUN_RESULT_FILE<<%s\n%s\n%s\n' \
    "$run_result_delimiter" "$execution_file" "$run_result_delimiter" >>"$GITHUB_ENV"
fi

{
  echo "outcome=${effective_outcome}"
  echo "failure-class=${failure_class}"
  echo "handoff=${handoff}"
  echo "handoff-reason=${handoff_reason}"
  echo "credential-resets=${credential_resets}"
  echo "turns-used=${turns_used}"
  echo "models-used=${models_used}"
  echo "credential=${credential}"
  echo "execution-file=${execution_file}"
  echo "execution-file-clean=${execution_file_clean}"
  echo "otel-file=${otel_file}"
  echo "log-file=${log_file}"
  echo "structured-output-file=${structured_output_file}"
  echo "run-result-file=${run_result_file}"
} >>"$GITHUB_OUTPUT"
