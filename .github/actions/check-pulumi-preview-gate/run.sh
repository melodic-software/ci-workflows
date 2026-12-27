#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=../_shared/workflow-command.sh
# shellcheck disable=SC1091 # false-positive: sibling shared helper resolved via BASH_SOURCE at runtime
source "${BASH_SOURCE[0]%/*}/../_shared/workflow-command.sh"

: "${PREVIEW_FILE:?PREVIEW_FILE is required}"

mode="${MODE:-up}"
allow_destructive="${ALLOW_DESTRUCTIVE:-false}"
require_non_empty_steps="${REQUIRE_NON_EMPTY_STEPS:-true}"
resource_label="${RESOURCE_LABEL:-stack resources}"
runbook_hint="${RUNBOOK_HINT:-}"

for flag_name in allow_destructive require_non_empty_steps; do
  flag_val="${!flag_name}"
  if [[ "${flag_val}" != true && "${flag_val}" != false ]]; then
    echo "::error::check-pulumi-preview-gate: ${flag_name} must be 'true' or 'false' (got '${flag_val}')"
    exit 2
  fi
done

destructive_ops='["delete","replace","create-replacement","delete-replaced","read-replacement","import-replacement","discard","discard-replaced","remove-pending-replace"]'

case "${mode}" in
  no-changes)
    allowed='["same"]'
    finding="changes ${resource_label}"
    passed="Pulumi changes nothing in ${resource_label}."
    ;;
  up)
    allowed='["same","create","update","read","import"]'
    finding="deletes or replaces ${resource_label}, or has an unknown step"
    passed="Pulumi deletes and replaces nothing in ${resource_label}."
    if [[ "${allow_destructive}" == true ]]; then
      allowed="$(jq -c --argjson d "${destructive_ops}" '. + $d' <<<"${allowed}")"
      passed="allow-destructive permits deletes and replacements for this run."
    fi
    ;;
  *)
    echo "::error::check-pulumi-preview-gate: mode must be 'up' or 'no-changes' (got '${mode}')"
    exit 2
    ;;
esac

format_guidance() {
  local base="$1"
  if [[ -n "${runbook_hint}" ]]; then
    printf '%s %s' "${base}" "${runbook_hint}"
  else
    printf '%s' "${base}"
  fi
}

write_output() {
  local ok_val="$1" count_val="$2"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    {
      printf 'ok=%s\n' "${ok_val}"
      printf 'destructive-count=%s\n' "${count_val}"
    } >>"${GITHUB_OUTPUT}"
  fi
}

block() {
  local reason="$1" guidance="$2" table="${3:-}" count="${4:-0}"
  local next_text table_file
  next_text="$(format_guidance "${guidance}")"
  write_output "false" "${count}"
  printf '::error title=Deploy blocked::%s\n' "$(escape_data "${reason} ${next_text}.")"
  if [[ -n "${table}" ]]; then
    table_file="$(mktemp)"
    printf '%s\n' "${table}" >"${table_file}"
    print_without_commands "${table_file}"
    rm -f "${table_file}"
  fi
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    {
      echo '## Deploy blocked'
      echo
      echo "${reason}"
      echo
      if [[ -n "${table}" ]]; then
        echo '| Op | Resource |'
        echo '|---|---|'
        printf '%s\n' "${table}"
        echo
      fi
      echo "${next_text}."
    } >>"${GITHUB_STEP_SUMMARY}"
  fi
  exit 1
}

if [[ ! -f "${PREVIEW_FILE}" || ! -s "${PREVIEW_FILE}" ]]; then
  block "The preview output file is missing or empty: ${PREVIEW_FILE}." \
    "Regenerate the preview output and retry"
fi

if ! command -v jq >/dev/null 2>&1; then
  block 'jq is required to evaluate Pulumi preview JSON.' \
    "Install jq on the runner and retry"
fi

if [[ "${require_non_empty_steps}" == true ]]; then
  jq -e 'type == "object" and (.steps | type == "array" and length > 0)' "${PREVIEW_FILE}" >/dev/null 2>&1 ||
    block 'The preview output is not readable JSON with a non-empty steps array.' \
      "Regenerate the preview output and retry"
else
  jq -e 'type == "object" and (.steps | type == "array")' "${PREVIEW_FILE}" >/dev/null 2>&1 ||
    block 'The preview output is not readable JSON with a steps array.' \
      "Regenerate the preview output and retry"
fi

step_destructive_count="$(jq -r --argjson ops "${destructive_ops}" '
  [.steps[] | select(type == "object" and (.op | type) == "string" and (.op | IN($ops[])))] | length
' "${PREVIEW_FILE}")" || block 'The preview destructive step count could not be read.' \
  "Regenerate the preview output and retry"

summary_destructive_count="$(jq -r --argjson ops "${destructive_ops}" '
  [(.changeSummary // {}) | to_entries[] | select((.key | IN($ops[])) and (.value | type) == "number" and .value > 0) | .value]
  | add // 0
' "${PREVIEW_FILE}")" || block 'The preview destructive summary count could not be read.' \
  "Regenerate the preview output and retry"

destructive_count="${step_destructive_count}"
if ((summary_destructive_count > destructive_count)); then
  destructive_count="${summary_destructive_count}"
fi

blocking="$(jq -r --argjson allowed "${allowed}" '
  def cell: tostring | gsub("[\\r\\n]+"; " ") | gsub("\\|"; "\\|");
  [.steps[] | select((type != "object") or ((.op | type) != "string") or ((.op | IN($allowed[])) | not))]
  | .[] | "| \(if type == "object" then ((.op // "missing") | cell) else "malformed step" end) | \(if type == "object" then ((.urn // "unknown") | cell) else "unknown" end) |"
' "${PREVIEW_FILE}")" || block 'The preview steps could not be read.' \
  "Regenerate the preview output and retry" "" "${destructive_count}"

if [[ -n "${blocking}" ]]; then
  if [[ "${mode}" == no-changes ]]; then
    step_guidance="Review the preview, then dispatch an apply operation if it is correct"
  elif [[ "${allow_destructive}" == false ]] && jq -e --argjson allowed "${allowed}" --argjson ops "${destructive_ops}" '
    [.steps[] | select((type != "object") or ((.op | type) != "string") or ((.op | IN($allowed[])) | not))]
    | all(type == "object" and (.op | type) == "string" and (.op | IN($ops[])))
  ' "${PREVIEW_FILE}" >/dev/null 2>&1; then
    step_guidance="If each delete and replacement is correct, re-dispatch with allow_destructive=true after reviewing the diff"
  else
    step_guidance="Inspect the unexpected or malformed preview operation(s) before retrying"
  fi
  block "The preview ${finding}." "${step_guidance}" "${blocking}" "${destructive_count}"
fi

if jq -e '.maybeCorrupt == true' "${PREVIEW_FILE}" >/dev/null 2>&1; then
  block "The preview reports maybeCorrupt stack state." \
    "Inspect and repair the Pulumi stack state before retrying" \
    "| maybeCorrupt | stack state |" "${destructive_count}"
fi

if ! jq -e '(.changeSummary // {} | type) == "object"' "${PREVIEW_FILE}" >/dev/null 2>&1; then
  block "The preview change summary is unreadable." \
    "Regenerate the preview output and retry" \
    "| changeSummary | unreadable |" "${destructive_count}"
fi

summary="$(jq -r --argjson allowed "${allowed}" '
  def cell: tostring | gsub("[\\r\\n]+"; " ") | gsub("\\|"; "\\|");
  (.changeSummary // {}) | to_entries[] | select((.key | IN($allowed[])) | not) | select(.value != 0) | "| \(.key | cell) (\(.value | cell)) | changeSummary |"
' "${PREVIEW_FILE}")" || block 'The preview change summary could not be read.' \
  "Regenerate the preview output and retry" "" "${destructive_count}"

if [[ -n "${summary}" ]]; then
  if [[ "${mode}" == no-changes ]]; then
    summary_guidance="Review the preview, then dispatch an apply operation if it is correct"
  elif [[ "${allow_destructive}" == false ]] && jq -e --argjson allowed "${allowed}" --argjson ops "${destructive_ops}" '
    [(.changeSummary // {}) | to_entries[] | select((.key | IN($allowed[])) | not) | select(.value != 0)]
    | all(.key | IN($ops[]))
  ' "${PREVIEW_FILE}" >/dev/null 2>&1; then
    summary_guidance="If each delete and replacement is correct, re-dispatch with allow_destructive=true after reviewing the diff"
  else
    summary_guidance="Inspect the unexpected changeSummary entry before retrying"
  fi
  block "The preview change summary reports a change that mode=${mode} does not allow." \
    "${summary_guidance}" "${summary}" "${destructive_count}"
fi

echo "Preview gate passed: ${passed} (${destructive_count} destructive operation(s))."
if [[ "${allow_destructive}" == true && "${destructive_count}" -gt 0 && -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
  {
    echo '## Destructive preview allowed'
    echo
    echo "Proceeding with ${destructive_count} destructive operation(s) because \`allow-destructive=true\` was set."
    echo
  } >>"${GITHUB_STEP_SUMMARY}"
fi
write_output "true" "${destructive_count}"
