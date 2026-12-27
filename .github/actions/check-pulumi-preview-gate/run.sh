#!/usr/bin/env bash
set -euo pipefail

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
    next="Review the preview, then dispatch an apply operation if it is correct"
    ;;
  up)
    allowed='["same","create","update","read","import"]'
    finding="deletes or replaces ${resource_label}, or has an unknown step"
    passed="Pulumi deletes and replaces nothing in ${resource_label}."
    if [[ "${allow_destructive}" == true ]]; then
      allowed="$(jq -c --argjson d "${destructive_ops}" '. + $d' <<<"${allowed}")"
      passed="allow-destructive permits deletes and replacements for this run."
    fi
    next="If each delete and replacement is correct, re-dispatch with allow_destructive=true after reviewing the diff"
    ;;
  *)
    echo "::error::check-pulumi-preview-gate: mode must be 'up' or 'no-changes' (got '${mode}')"
    exit 2
    ;;
esac

if [[ -n "${runbook_hint}" ]]; then
  next="${next} ${runbook_hint}"
fi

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
  local reason="$1" table="${2:-}" count="${3:-0}"
  write_output "false" "${count}"
  echo "::error title=Deploy blocked::${reason} ${next}."
  [[ -z "${table}" ]] || printf '%s\n' "${table}"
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
      echo "${next}."
    } >>"${GITHUB_STEP_SUMMARY}"
  fi
  exit 1
}

if [[ ! -f "${PREVIEW_FILE}" || ! -s "${PREVIEW_FILE}" ]]; then
  block "The preview output file is missing or empty: ${PREVIEW_FILE}."
fi

if ! command -v jq >/dev/null 2>&1; then
  block 'jq is required to evaluate Pulumi preview JSON.'
fi

if [[ "${require_non_empty_steps}" == true ]]; then
  jq -e 'type == "object" and (.steps | type == "array" and length > 0)' "${PREVIEW_FILE}" >/dev/null 2>&1 ||
    block 'The preview output is not readable JSON with a non-empty steps array.'
else
  jq -e 'type == "object" and (.steps | type == "array")' "${PREVIEW_FILE}" >/dev/null 2>&1 ||
    block 'The preview output is not readable JSON with a steps array.'
fi

step_destructive_count="$(jq -r --argjson ops "${destructive_ops}" '
  [.steps[] | select(type == "object" and (.op as $op | $ops | index($op) != null))] | length
' "${PREVIEW_FILE}")" || block 'The preview destructive step count could not be read.'

summary_destructive_count="$(jq -r --argjson ops "${destructive_ops}" '
  [(.changeSummary // {}) | to_entries[] | select((.key as $k | $ops | index($k) != null) and (.value | type) == "number" and .value > 0) | .value]
  | add // 0
' "${PREVIEW_FILE}")" || block 'The preview destructive summary count could not be read.'

destructive_count="${step_destructive_count}"
if ((summary_destructive_count > destructive_count)); then
  destructive_count="${summary_destructive_count}"
fi

blocking="$(jq -r --argjson allowed "${allowed}" '
  [.steps[] | select((type != "object") or (.op as $op | $allowed | index($op) == null))]
  | .[] | "| \(if type == "object" then (.op // "missing" | tostring) else "malformed step" end) | \(if type == "object" then (.urn // "unknown") else "unknown" end) |"
' "${PREVIEW_FILE}")" || block 'The preview steps could not be read.' "" "${destructive_count}"
[[ -z "${blocking}" ]] || block "The preview ${finding}." "${blocking}" "${destructive_count}"

summary="$(jq -r --argjson allowed "${allowed}" '
  if .maybeCorrupt == true then "| maybeCorrupt | stack state |"
  elif (.changeSummary // {} | type) != "object" then "| changeSummary | unreadable |"
  else (.changeSummary // {}) | to_entries[] | select(.key as $key | $allowed | index($key) == null) | select(.value != 0) | "| \(.key) (\(.value)) | changeSummary |"
  end
' "${PREVIEW_FILE}")" || block 'The preview change summary could not be read.' "" "${destructive_count}"
[[ -z "${summary}" ]] || block "The preview change summary reports a change that mode=${mode} does not allow." "${summary}" "${destructive_count}"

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
