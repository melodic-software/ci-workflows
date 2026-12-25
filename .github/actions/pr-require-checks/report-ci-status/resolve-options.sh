#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../_shared/workflow-command.sh
source "$script_directory/../../_shared/workflow-command.sh"
treat_skipped_as="${TREAT_SKIPPED_AS:-fail}"
draft="${DRAFT:-allow}"
fail_on_draft="${FAIL_ON_DRAFT:-true}"
resolved_results="${RESULTS:-}"
event_name="${EVENT_NAME:-${GITHUB_EVENT_NAME:-}}"
event_draft="${EVENT_DRAFT:-false}"
max_options_chars=21000
supported_keys='["treat-skipped-as","draft","fail-on-draft","needs-status","scope-outputs","scope-job","scope-map","event-sanctioned-skips","event-name","earlier-pass-job"]'
lanes_input=needs-status
pass_every_job="set \`results: \${{ toJSON(needs) }}\` and remove \`needs-status\` from \`options-json\`"

reject_input() {
  local problem="$1" fix="$2"
  echo "::error::CI Status: in the ci-status job's report-ci-status inputs, ${problem}. Fix: ${fix}. Not a fix: removing a job or this step."
  exit 1
}

reject_lanes() {
  local problem="${1#jq: error (at *): }"
  reject_input "$(escape_data "$problem")" "correct that input. To pass every job, ${pass_every_job}"
}

if [[ -z "${OPTIONS_JSON:-}" ]]; then
  OPTIONS_JSON='{}'
fi
if ((${#OPTIONS_JSON} > max_options_chars)); then
  reject_input "options-json exceeds ${max_options_chars} characters (got ${#OPTIONS_JSON})" 'pass compact needs-status and scope-outputs maps'
fi
if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
  reject_input 'options-json must be a JSON object' "correct its JSON syntax. If \`scope-outputs\` reads an output of a job that failed, that output is empty: remove \`scope-outputs\`, ${pass_every_job}, then fix the failed job that CI Status names"
fi
unknown_keys="$(jq -r --argjson supported "$supported_keys" 'keys - $supported | join(", ")' <<<"$OPTIONS_JSON")"
if [[ -n "$unknown_keys" ]]; then
  reject_input "options-json contains unsupported key(s): ${unknown_keys}" "use only $(jq -r 'join(", ")' <<<"$supported_keys")"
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
read_report_option fail-on-draft fail_on_draft
read_report_option event-name event_name

if [[ "$resolved_results" =~ ^[[:space:]]*\{ ]]; then
  if ! results_object="$(jq -cs 'if length == 1 then .[0] else error("more than one JSON value") end' <<<"$resolved_results" 2>&1)"; then
    reject_lanes "results must be one JSON object (${results_object})"
  fi
  if jq -e '."needs-status" == null' <<<"$OPTIONS_JSON" >/dev/null; then
    lanes_input=results
    OPTIONS_JSON="$(jq -cs '.[0] + {"needs-status": .[1]}' <<<"$OPTIONS_JSON $results_object")"
  fi
fi

list_lanes() {
  local wanted="$1" lane names=""
  for lane in $resolved_results; do
    if [[ "${lane#*=}" == "$wanted" ]]; then
      names+="${names:+, }${lane%%=*}"
    fi
  done
  printf '%s' "$names"
}

report_lanes_not_run() {
  local not_needed not_for_event passed_earlier line="" summary=""
  local not_needed_reason="no changed file needs it"
  if [[ "$draft" == refuse && "$event_draft" == true ]]; then
    not_needed_reason="the pull request is a draft"
  fi
  not_needed="$(list_lanes not-needed)"
  passed_earlier="$(list_lanes passed-earlier)"
  not_for_event="$(list_lanes not-run-for-event)"
  if [[ -n "$not_needed" ]]; then
    line="${not_needed} (${not_needed_reason})"
    summary="| ${not_needed} | ${not_needed_reason^} |"$'\n'
  fi
  if [[ -n "$not_for_event" ]]; then
    line+="${line:+; }${not_for_event} (does not run on ${event_name})"
    summary+="| ${not_for_event} | Does not run on \`${event_name}\` |"$'\n'
  fi
  if [[ -n "$passed_earlier" ]]; then
    line+="${line:+; }${passed_earlier} (passed on the same files in ${earlier_run_url})"
    summary+="| ${passed_earlier} | Passed on the same files in ${earlier_run_url} |"$'\n'
  fi
  [[ -n "$line" ]] || return 0
  echo "::notice title=CI Status::Did not run: ${line}"
  [[ -n "${GITHUB_STEP_SUMMARY:-}" ]] || return 0
  printf '### Jobs that did not run\n\n| Job | Reason |\n| --- | --- |\n%s' "$summary" >>"$GITHUB_STEP_SUMMARY"
}

earlier_run_url=""
earlier_pass_job="$(jq -r '."earlier-pass-job" // "" | tostring' <<<"$OPTIONS_JSON")"
scope_job_option="$(jq -r '."scope-job" // "" | tostring' <<<"$OPTIONS_JSON")"
if [[ -n "$earlier_pass_job" ]]; then
  if [[ "$event_name" == merge_group ]]; then
    earlier_run_url="$(jq -r --arg job "$earlier_pass_job" --arg runs "${GITHUB_SERVER_URL:-}/${GITHUB_REPOSITORY:-}/actions/runs/" '
      ."needs-status"[$job]? // {} | objects | select(.result == "success") | .outputs."run-url"? // ""
      | strings | select(startswith($runs) and (ltrimstr($runs) | test("\\A[0-9]+\\z")))' <<<"$OPTIONS_JSON")"
  fi
  if [[ -n "$scope_job_option" && "$earlier_pass_job" == "$scope_job_option" ]]; then
    if jq -e --arg job "$earlier_pass_job" '(."needs-status" | type) == "object" and (."needs-status" | del(.[$job]) | length) == 0' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
      OPTIONS_JSON="$(jq -c --arg job "$earlier_pass_job" 'del(."needs-status"[$job])' <<<"$OPTIONS_JSON")"
    fi
  else
    OPTIONS_JSON="$(jq -c --arg job "$earlier_pass_job" 'if (."needs-status" | type) == "object" then del(."needs-status"[$job]) else . end' <<<"$OPTIONS_JSON")"
  fi
fi

if jq -e 'has("needs-status") and (."needs-status" != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
  if ! resolved_results="$(jq -r --arg event "$event_name" --arg input "$lanes_input" \
    -f "$script_directory/resolve-lanes.jq" <<<"$OPTIONS_JSON" 2>&1)"; then
    reject_lanes "$resolved_results"
  fi
  if [[ -n "$earlier_run_url" ]]; then
    resolved_results="${resolved_results//=skipped/=passed-earlier}"
  fi
  report_lanes_not_run
  resolved_results="${resolved_results//=not-needed/=success}"
  resolved_results="${resolved_results//=not-run-for-event/=success}"
  resolved_results="${resolved_results//=passed-earlier/=success}"
fi

normalize_results_whitespace() {
  local raw="$1"
  local collapsed="${raw//[[:space:]]/ }"
  local -a tokens=()
  IFS=' ' read -r -a tokens <<<"$collapsed"
  if ((${#tokens[@]} > 0)); then
    local IFS=' '
    printf '%s' "${tokens[*]}"
  fi
}

resolved_results="$(normalize_results_whitespace "$resolved_results")"

for single_line in "$treat_skipped_as" "$draft" "$fail_on_draft" "$resolved_results"; do
  if [[ "$single_line" == *$'\n'* || "$single_line" == *$'\r'* ]]; then
    reject_input 'treat-skipped-as, draft and fail-on-draft must be single-line strings' 'remove the line break from that value'
  fi
done

case "$fail_on_draft" in
  true | false) ;;
  *)
    reject_input "fail-on-draft must be true or false, got '${fail_on_draft}'" 'set it to true or false'
    ;;
esac

{
  printf 'treat-skipped-as=%s\n' "$treat_skipped_as"
  printf 'draft=%s\n' "$draft"
  printf 'fail-on-draft=%s\n' "$fail_on_draft"
  printf 'results=%s\n' "$resolved_results"
} >>"$GITHUB_OUTPUT"
