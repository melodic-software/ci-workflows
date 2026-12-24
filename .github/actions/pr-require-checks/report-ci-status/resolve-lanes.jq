def lane_result($lane; $v):
  (if ($v | type) == "object" then $v.result else $v end) as $result
  | if (["success", "failure", "cancelled", "skipped"] | index([$result])) != null then $result
    else error("\($input) job \($lane | tojson) must have the result success, failure, cancelled or skipped, got \($result | tojson)") end;
def or_default($default): if . == null then $default else . end;
(."needs-status") as $needs
| if ($needs | type) != "object" or ($needs | length) == 0 then
    error("\($input) must be a non-empty JSON object")
  else . end
| ([$needs | keys[] | select(test("\\A[A-Za-z_][A-Za-z0-9_-]*\\z") | not)]) as $bad_names
| if ($bad_names | length) > 0 then
    error("\($input) job \($bad_names[0] | tojson) must be a job id: a letter or _, then letters, digits, _ or -")
  else . end
| (."scope-outputs") as $explicit_scope
| if $explicit_scope != null and ($explicit_scope | type) != "object" then
    error("scope-outputs must be a JSON object")
  else . end
| (."scope-map" | or_default({})) as $scope_map
| if ($scope_map | type) != "object" or ([$scope_map[] | type != "string"] | any) then
    error("scope-map must be a JSON object of string values")
  else . end
| (."event-sanctioned-skips" | or_default({})) as $event_skips
| if ($event_skips | type) != "object" or ([$event_skips[] | (type != "array") or ([.[] | type != "string"] | any)] | any) then
    error("event-sanctioned-skips must map event names to arrays of job names")
  else . end
| ((."scope-job" != null) and (."scope-job" != "")) as $scope_job_explicit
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
    elif $has_scope_job and ($needs[$scope_job] | type) == "object" and ($needs[$scope_job].outputs | type) == "object" then
      $needs[$scope_job].outputs
      | . + ((.results | strings | fromjson? | objects) // {})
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
          $scope_outputs[$scope_map[$lane]] == "false"
        else
          ($scope_outputs[$lane] == "false")
          or ($scope_outputs["run_" + ($lane | gsub("-"; "_"))] == "false")
        end
      ) then "not-needed"
      else "skipped" end
    else $res
    end |
    $lane + "=" + .
  ] | join(" ")
