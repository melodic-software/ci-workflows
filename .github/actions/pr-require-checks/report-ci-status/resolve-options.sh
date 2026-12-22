#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"

treat_skipped_as="${TREAT_SKIPPED_AS:-fail}"
draft="${DRAFT:-allow}"
exempt_authors="${EXEMPT_AUTHORS:-}"
enforce_hold_label="${ENFORCE_HOLD_LABEL:-false}"
resolved_results="${RESULTS:-}"
event_name="${EVENT_NAME:-${GITHUB_EVENT_NAME:-}}"
max_options_chars=21000

if [[ -n "${OPTIONS_JSON:-}" ]]; then
  if ((${#OPTIONS_JSON} > max_options_chars)); then
    echo "::error::report-ci-status: options-json exceeds ${max_options_chars} characters (got ${#OPTIONS_JSON}); pass compact needs-status and scope-outputs maps."
    exit 1
  fi
  if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
    echo '::error::report-ci-status: options-json must be a JSON object'
    exit 1
  fi
  unknown_keys="$(jq -r 'keys - ["treat-skipped-as","draft","exempt-authors","enforce-hold-label","rerun-contract-only-siblings","yield-wait-seconds","step-name","alias-jobs","needs-status","scope-outputs","scope-job","scope-map","event-sanctioned-skips","event-name"] | join(", ")' <<<"$OPTIONS_JSON")"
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
  read_report_option event-name event_name

  if jq -e 'has("needs-status") and (."needs-status" != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
    # shellcheck disable=SC2016 # jq variables, not shell expansion
    resolved_results="$(
      jq -r --arg event "$event_name" '
        (."needs-status") as $needs
        | if ($needs | type) != "object" or ($needs | length) == 0 then
            error("needs-status must be a non-empty JSON object")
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
            else error("each needs-status entry must be a result string or object with string .result") end;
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
            end
          ] | join(" ")
      ' <<<"$OPTIONS_JSON"
    )" || {
      echo '::error::report-ci-status: invalid scope-aware needs-status configuration'
      exit 1
    }
  fi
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

for single_line in "$treat_skipped_as" "$draft" "$exempt_authors" "$enforce_hold_label" "$resolved_results"; do
  if [[ "$single_line" == *$'\n'* || "$single_line" == *$'\r'* ]]; then
    echo '::error::report-ci-status: scalar options must be single-line strings'
    exit 1
  fi
done

{
  printf 'treat-skipped-as=%s\n' "$treat_skipped_as"
  printf 'draft=%s\n' "$draft"
  printf 'exempt-authors=%s\n' "$exempt_authors"
  printf 'enforce-hold-label=%s\n' "$enforce_hold_label"
  printf 'results=%s\n' "$resolved_results"
} >>"$GITHUB_OUTPUT"
