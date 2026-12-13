#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?}"
claude_outcome="${CLAUDE_OUTCOME:-}"
claude_class="${CLAUDE_CLASS:-}"
if [[ "$claude_outcome" == "success" && -z "$claude_class" &&
  -n "${JSON_SCHEMA_FILE:-}" && -z "${CLAUDE_STRUCTURED:-}" ]]; then
  claude_outcome="failure"
  claude_class="review-unposted"
fi
if [[ -n "$claude_outcome" && "$claude_outcome" != "skipped" ]]; then
  {
    echo "outcome=${claude_outcome:-failure}"
    echo "stage-class=${claude_class}"
    echo "handoff=${CLAUDE_HANDOFF:-false}"
    echo "handoff-reason=${CLAUDE_HANDOFF_REASON:-}"
    echo "stage-resets=${CLAUDE_RESETS:-}"
    echo "stage-turns=${CLAUDE_TURNS:-0}"
    echo "stage-models=${CLAUDE_MODELS:-}"
    echo "credential=${CLAUDE_CRED:-}"
    echo "execution-file=${CLAUDE_EXEC_FILE:-}"
    echo "execution-file-clean=${CLAUDE_EXEC_CLEAN:-false}"
    echo "otel-file=${CLAUDE_OTEL_FILE:-}"
    echo "log-file=${CLAUDE_LOG_FILE:-}"
    echo "structured-output-file=${CLAUDE_STRUCTURED:-}"
  } >>"$GITHUB_OUTPUT"
else
  effective_outcome="${ADAPTER_OUTCOME:-}"
  adapter_class="${ADAPTER_CLASS:-}"
  if [[ "${ADAPTER_STEP_OUTCOME:-}" != "success" || "$effective_outcome" != "success" ]]; then
    effective_outcome="failure"
  fi
  if [[ "$effective_outcome" == "success" && -z "$adapter_class" &&
    -n "${JSON_SCHEMA_FILE:-}" && -z "${ADAPTER_STRUCTURED:-}" ]]; then
    effective_outcome="failure"
    adapter_class="review-unposted"
  fi
  {
    echo "outcome=$effective_outcome"
    echo "stage-class=${adapter_class}"
    echo "handoff=${ADAPTER_HANDOFF:-false}"
    echo "handoff-reason=${ADAPTER_HANDOFF_REASON:-}"
    echo "stage-resets=${ADAPTER_RESETS:-}"
    echo "stage-turns=${ADAPTER_TURNS:-0}"
    echo "stage-models=${ADAPTER_MODELS:-}"
    echo "credential=${ADAPTER_CRED:-}"
    echo "execution-file=${ADAPTER_EXEC_FILE:-}"
    echo "execution-file-clean=${ADAPTER_EXEC_CLEAN:-false}"
    echo "otel-file=${ADAPTER_OTEL_FILE:-}"
    echo "log-file=${ADAPTER_LOG_FILE:-}"
    echo "structured-output-file=${ADAPTER_STRUCTURED:-}"
  } >>"$GITHUB_OUTPUT"
fi
