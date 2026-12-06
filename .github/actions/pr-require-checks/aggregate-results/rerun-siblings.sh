# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # Shared state variables and config are defined across run.sh and its sourced helpers.

rerun_failed_contract_only_siblings() {
  local skip='Not re-running failed contract-only runs.' candidates id contract_shaped rerun_count=0
  local runs="$scratch/rerun-runs.json" in_flight waiting wait_started waited remaining ran polls=0 attempt full_runs=" "
  local wait_for_in_flight=false created_after="${RERUN_CREATED_AFTER:-}" skipped
  if [[ -n "$created_after" && ! "$created_after" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]; then
    echo "::warning::rerun-created-after must be YYYY-MM-DDTHH:MM:SSZ, got: $(escape_annotation "$created_after"); re-running every failed contract-only run."
    created_after=""
  fi
  if [[ "$RERUN_WAIT_SECONDS" -gt 0 && "$YIELD_WAIT_SECONDS" -eq 0 && ("$yield_to_full_run" == true || "$CARRY_FORWARD_WAIT_SECONDS" -eq 0) ]]; then
    wait_for_in_flight=true
  fi
  # shellcheck disable=SC2310 # resolve_workflow_id warns itself; a refusal only skips the re-run.
  if ! resolve_workflow_id 'actions: write' "$skip"; then
    return 0
  fi
  wait_started="$(date +%s)"
  while :; do
    # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
    if ! gh_api GET "repos/${REPOSITORY}/actions/workflows/${workflow_id}/runs?head_sha=${SHA}&per_page=100"; then
      warn_actions_failed "repos/${REPOSITORY}/actions/workflows/${workflow_id}/runs" 'actions: write' "$skip"
      return 0
    fi
    cp -- "$gh_stdout" "$runs"
    if [[ "$wait_for_in_flight" != true ]]; then
      break
    fi
    in_flight="$(in_flight_sibling_ids "$runs")"
    waiting=""
    for id in $in_flight; do
      # shellcheck disable=SC2310 # run_attempt_of returns jq's status; an unparsable listing leaves the attempt unknown.
      attempt="$(run_attempt_of "$id" "$runs")" || attempt=""
      if [[ -n "$attempt" && "$full_runs" == *" ${id}:${attempt} "* ]]; then
        continue
      fi
      ran=0
      # The next poll is this read's retry, so `gh_api` sends it once.
      # shellcheck disable=SC2310 # gh_api handles its own errexit; an unreadable sibling is waited for.
      if GH_API_RETRY_ERRORS=false gh_api GET "repos/${REPOSITORY}/actions/runs/${id}/jobs?filter=latest&per_page=100"; then
        ran="$(jq -r --arg gate "$own_gate_job" --argjson aliases "$alias_jobs_json" \
          '[ .jobs[]? ] as $jobs | (if $gate == "" or any($jobs[]; .name == $gate) then $aliases else [] end) as $ignore
           | [ $jobs[] | select(.name as $n | $ignore | index($n) | not)
               | select(.status == "in_progress" or ((.conclusion // "skipped") != "skipped")) ] | length' <"$gh_stdout")" || ran=0
      fi
      if [[ ! "$ran" =~ ^[0-9]+$ || "$ran" -lt 2 ]]; then
        waiting="${waiting}${waiting:+ }${id}"
      elif [[ -n "$attempt" ]]; then
        full_runs="${full_runs}${id}:${attempt} "
      fi
    done
    if [[ -z "$waiting" ]]; then
      break
    fi
    waited=$(($(date +%s) - wait_started))
    remaining=$((RERUN_WAIT_SECONDS - waited))
    if [[ "$remaining" -le 0 ]]; then
      echo "::warning::contract-only run(s) ${waiting} still in flight on ${SHA} after ${waited}s; not waiting longer to re-run them."
      break
    fi
    poll_interval "$RERUN_WAIT_POLL_SECONDS" "$polls" "$remaining"
    polls=$((polls + 1))
    echo "Waiting ${poll_sleep}s for in-flight run(s) ${waiting} on ${SHA} to finish before re-running failed contract-only runs."
    sleep "$poll_sleep"
  done
  candidates="$(jq -r --argjson self "$GITHUB_RUN_ID" \
    '[ .workflow_runs[]? | select(.status == "completed" and .conclusion == "failure" and (.id // $self) != $self) | .id ] | sort | join(" ")' \
    <"$runs")"
  echo "Failed run(s) of this workflow on ${SHA} to consider for a re-run: ${candidates:-none}."
  if [[ -n "$created_after" ]]; then
    skipped="$(jq -r --argjson self "$GITHUB_RUN_ID" --arg after "$created_after" \
      '($after | try (fromdateiso8601 - 60) catch null) as $cutoff
       | [ .workflow_runs[]? | select($cutoff != null and .status == "completed" and .conclusion == "failure" and (.id // $self) != $self)
           | ((.created_at // "") | try fromdateiso8601 catch null) as $c
           | ((.run_started_at // "") | try fromdateiso8601 catch null) as $s
           | select($c != null and ([$c, ($s // $c)] | max) < $cutoff) | .id ]
       | sort | join(" ")' <"$runs")"
    if [[ -n "$skipped" ]]; then
      echo "Not re-running run(s) ${skipped} on ${SHA}: started before this run's failed contract read at ${created_after}, so they would fail it again."
      candidates="$(jq -rn --arg all "$candidates" --arg skip "$skipped" '($skip | split(" ")) as $s | $all | split(" ") | map(select(. as $id | $s | index($id) | not)) | join(" ")')"
    fi
  fi
  for id in $candidates; do
    # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
    if ! gh_api GET "repos/${REPOSITORY}/actions/runs/${id}/jobs?filter=latest&per_page=100"; then
      warn_actions_failed "repos/${REPOSITORY}/actions/runs/${id}/jobs" 'actions: write' "Not re-running run ${id}."
      continue
    fi
    contract_shaped="$(jq -r --argjson aliases "$alias_jobs_json" '[ .jobs[]? | select(.name as $n | $aliases | index($n) | not) | .conclusion ] | ((map(select(. != "skipped")) == ["failure"]) and (length > 1))' <"$gh_stdout")"
    if [[ "$contract_shaped" != true ]]; then
      echo "Not re-running failed run ${id} on ${SHA}: its latest attempt is not contract-only (more than its gate ran, or the gate did not fail)."
      continue
    fi
    # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
    if ! gh_api POST "repos/${REPOSITORY}/actions/runs/${id}/rerun-failed-jobs"; then
      if [[ "$GH_FAILURE" == permission ]]; then
        echo "::warning::re-running run ${id} returned HTTP ${GH_HTTP_STATUS}; rerun-contract-only-siblings needs 'actions: write' on the ci-status job."
      elif [[ "$GH_FAILURE" == rate-limit ]]; then
        echo "::warning::re-running run ${id} is rate limited (HTTP ${GH_HTTP_STATUS}); not re-running it."
      elif [[ -n "$GH_FAILURE" ]]; then
        echo "::warning::re-running run ${id} returned HTTP ${GH_HTTP_STATUS}: $(escape_annotation "$GH_MESSAGE")."
      else
        echo "::warning::could not re-run run ${id} (HTTP ${GH_HTTP_STATUS:-unknown})."
      fi
      cat "$gh_stderr" >&2
      continue
    fi
    echo "Re-running failed contract-only run ${id} on ${SHA}."
    rerun_count=$((rerun_count + 1))
  done
  echo "Re-ran ${rerun_count} failed contract-only run(s) on ${SHA}."
}
