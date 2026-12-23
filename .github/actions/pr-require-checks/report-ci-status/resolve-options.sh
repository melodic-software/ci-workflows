#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

treat_skipped_as="${TREAT_SKIPPED_AS:-fail}"
draft="${DRAFT:-allow}"
fail_on_draft="${FAIL_ON_DRAFT:-true}"
resolved_results="${RESULTS:-}"
event_name="${EVENT_NAME:-${GITHUB_EVENT_NAME:-}}"
max_options_chars=21000
supported_keys='["treat-skipped-as","draft","fail-on-draft","needs-status","scope-outputs","scope-job","scope-map","event-sanctioned-skips","event-name","earlier-pass-job"]'
lanes_input=needs-status

reject_input() {
  local problem="$1" fix="$2"
  echo "::error::CI Status: in the ci-status job's report-ci-status inputs, ${problem}. Fix: ${fix}. Not a fix: removing a job or this step."
  exit 1
}

reject_lanes() {
  local problem="${1#jq: error (at *): }"
  problem="${problem//'%'/%25}"
  reject_input "${problem//$'\n'/%0A}" "correct that input. To pass every job, set \`results: \${{ toJSON(needs) }}\` and remove \`needs-status\` from \`options-json\`"
}

if [[ -z "${OPTIONS_JSON:-}" ]]; then
  OPTIONS_JSON='{}'
fi
if ((${#OPTIONS_JSON} > max_options_chars)); then
  reject_input "options-json exceeds ${max_options_chars} characters (got ${#OPTIONS_JSON})" 'pass compact needs-status and scope-outputs maps'
fi
if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
  reject_input 'options-json must be a JSON object' 'correct its JSON syntax'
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
  not_needed="$(list_lanes not-needed)"
  passed_earlier="$(list_lanes passed-earlier)"
  not_for_event="$(list_lanes not-run-for-event)"
  if [[ -n "$not_needed" ]]; then
    line="${not_needed} (no changed file needs it)"
    summary="| ${not_needed} | No changed file needs it |"$'\n'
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
if [[ -n "$earlier_pass_job" ]]; then
  if [[ "$event_name" == merge_group ]]; then
    earlier_run_url="$(jq -r --arg job "$earlier_pass_job" --arg runs "${GITHUB_SERVER_URL:-}/${GITHUB_REPOSITORY:-}/actions/runs/" '
      ."needs-status"[$job]? // {} | objects | select(.result == "success") | .outputs."run-url"? // ""
      | strings | select(startswith($runs) and (ltrimstr($runs) | test("\\A[0-9]+\\z")))' <<<"$OPTIONS_JSON")"
  fi
  OPTIONS_JSON="$(jq -c --arg job "$earlier_pass_job" 'if (."needs-status" | type) == "object" then del(."needs-status"[$job]) else . end' <<<"$OPTIONS_JSON")"
fi

if jq -e 'has("needs-status") and (."needs-status" != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
  # shellcheck disable=SC2016 # jq variables, not shell expansion
  if ! resolved_results="$(
    jq -r --arg event "$event_name" --arg input "$lanes_input" '
      def lane_result($lane; $v):
        (if ($v | type) == "object" then $v.result else $v end) as $result
        | if (["success", "failure", "cancelled", "skipped"] | index([$result])) != null then $result
          else error("\($input) job \($lane | tojson) must have the result success, failure, cancelled or skipped, got \($result | tojson)") end;
      (."needs-status") as $needs
      | if ($needs | type) != "object" or ($needs | length) == 0 then
          error("\($input) must be a non-empty JSON object")
        else . end
      | ([$needs | keys[] | select(test("\\A[A-Za-z_][A-Za-z0-9_-]*\\z") | not)]) as $bad_names
      | if ($bad_names | length) > 0 then
          error("\($input) job \($bad_names[0] | tojson) must be a job id: a letter or _, then letters, digits, _ or -")
        else . end
      | (if has("scope-outputs") and (."scope-outputs" != null) then ."scope-outputs" else null end) as $explicit_scope
      | if $explicit_scope != null and ($explicit_scope | type) != "object" then
          error("scope-outputs must be a JSON object")
        else . end
      | (if has("scope-map") and (."scope-map" != null) then ."scope-map" else {} end) as $scope_map
      | if ($scope_map | type) != "object" or ([$scope_map[] | type != "string"] | any) then
          error("scope-map must be a JSON object of string values")
        else . end
      | (if has("event-sanctioned-skips") and (."event-sanctioned-skips" != null) then ."event-sanctioned-skips" else {} end) as $event_skips
      | if ($event_skips | type) != "object" or ([$event_skips[] | (type != "array") or ([.[] | type != "string"] | any)] | any) then
          error("event-sanctioned-skips must map event names to arrays of job names")
        else . end
      | (has("scope-job") and (."scope-job" != null) and (."scope-job" != "")) as $scope_job_explicit
      | (if $scope_job_explicit then (."scope-job" | tostring) else "select-tests" end) as $scope_job
      | ($needs | has($scope_job)) as $has_scope_job
      | (
          if $has_scope_job then (lane_result($scope_job; $needs[$scope_job]) == "success")
          elif $scope_job_explicit then false
          else ($explicit_scope != null)
          end
        ) as $scope_ok
      | (
          if $explicit_scope != null then $explicit_scope
          elif $has_scope_job and ($needs[$scope_job] | type) == "object" and (($needs[$scope_job].outputs // null) | type) == "object" then $needs[$scope_job].outputs
          else {}
          end
        ) as $scope_outputs
      | ($event_skips[$event] // []) as $event_lanes
      | [
          $needs | to_entries[] |
          .key as $lane |
          lane_result($lane; .value) as $res |
          if $res == "skipped" then
            if ($event_lanes | index($lane)) != null then "not-run-for-event"
            elif $scope_ok and (
              if ($scope_map | has($lane)) then
                ($scope_outputs[$scope_map[$lane]] // null) == "false"
              else
                (($scope_outputs[$lane] // null) == "false")
                or (($scope_outputs["run_" + ($lane | gsub("-"; "_"))] // null) == "false")
              end
            ) then "not-needed"
            else "skipped" end
          else $res
          end |
          $lane + "=" + .
        ] | join(" ")
    ' <<<"$OPTIONS_JSON" 2>&1
  )"; then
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
