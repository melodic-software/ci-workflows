#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

treat_skipped_as="${TREAT_SKIPPED_AS:-fail}"
draft="${DRAFT:-allow}"
fail_on_draft="${FAIL_ON_DRAFT:-true}"
resolved_results="${RESULTS:-}"
event_name="${EVENT_NAME:-${GITHUB_EVENT_NAME:-}}"
max_options_chars=21000

fail_unreadable_lanes() {
  echo "::error::CI Status: the ci-status job passes invalid lane results or skip rules; the jq error in this step's log says which. Fix: correct that input in the workflow. \`results: \${{ toJSON(needs) }}\` passes every lane. Not a fix: removing a lane."
  exit 1
}

if [[ -z "${OPTIONS_JSON:-}" ]]; then
  OPTIONS_JSON='{}'
fi
if ((${#OPTIONS_JSON} > max_options_chars)); then
  echo "::error::report-ci-status: options-json exceeds ${max_options_chars} characters (got ${#OPTIONS_JSON}); pass compact needs-status and scope-outputs maps."
  exit 1
fi
if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
  echo '::error::report-ci-status: options-json must be a JSON object'
  exit 1
fi
unknown_keys="$(jq -r 'keys - ["treat-skipped-as","draft","fail-on-draft","needs-status","scope-outputs","scope-job","scope-map","event-sanctioned-skips","event-name"] | join(", ")' <<<"$OPTIONS_JSON")"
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
read_report_option fail-on-draft fail_on_draft
read_report_option event-name event_name

if [[ "$resolved_results" =~ ^[[:space:]]*\{ ]]; then
  OPTIONS_JSON="$(
    jq -cs '
      if length != 2 then error("results must be one JSON object")
      elif .[0]."needs-status" == null then .[0] + {"needs-status": .[1]}
      else .[0] end
    ' <<<"$OPTIONS_JSON $resolved_results"
  )" || fail_unreadable_lanes
fi

if jq -e 'has("needs-status") and (."needs-status" != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
  # shellcheck disable=SC2016 # jq variables, not shell expansion
  resolved_results="$(
    jq -r --arg event "$event_name" '
      (."needs-status") as $needs
      | if ($needs | type) != "object" or ($needs | length) == 0 then
          error("the lanes must be a non-empty JSON object")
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
          error("event-sanctioned-skips must map event names to arrays of lane names")
        else . end
      | (has("scope-job") and (."scope-job" != null) and (."scope-job" != "")) as $scope_job_explicit
      | (if $scope_job_explicit then (."scope-job" | tostring) else "select-tests" end) as $scope_job
      | def lane_result($v):
          if ($v | type) == "string" then $v
          elif ($v | type) == "object" and (($v.result // "") | type) == "string" then $v.result
          else error("each lane must be a result string or an object with a string .result") end;
      ($needs | has($scope_job)) as $has_scope_job
      | (
          if $has_scope_job then (lane_result($needs[$scope_job]) == "success")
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
          lane_result(.value) as $res |
          if ($res | length) == 0 then error("empty lane result for " + $lane)
          elif $res == "skipped" then
            (
              if ($event_lanes | index($lane)) != null then true
              elif $scope_ok then
                if ($scope_map | has($lane)) then
                  ($scope_outputs[$scope_map[$lane]] // null) == "false"
                else
                  (($scope_outputs[$lane] // null) == "false")
                  or (($scope_outputs["run_" + ($lane | gsub("-"; "_"))] // null) == "false")
                end
              else false
              end
            ) as $authorized |
            if $authorized then "success" else "skipped" end
          else $res
          end |
          $lane + "=" + .
        ] | join(" ")
    ' <<<"$OPTIONS_JSON"
  )" || fail_unreadable_lanes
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
    echo '::error::report-ci-status: scalar options must be single-line strings'
    exit 1
  fi
done

case "$fail_on_draft" in
  true | false) ;;
  *)
    echo "::error::report-ci-status: fail-on-draft must be true or false, got '${fail_on_draft}'"
    exit 1
    ;;
esac

{
  printf 'treat-skipped-as=%s\n' "$treat_skipped_as"
  printf 'draft=%s\n' "$draft"
  printf 'fail-on-draft=%s\n' "$fail_on_draft"
  printf 'results=%s\n' "$resolved_results"
} >>"$GITHUB_OUTPUT"
