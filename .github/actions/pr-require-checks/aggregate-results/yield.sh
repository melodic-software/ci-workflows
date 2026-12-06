# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # Shared state variables and config are defined across run.sh and its sourced helpers.

yield_full_runs=""
list_in_flight_full_runs() {
  local closed='Cannot tell whether a full run is in flight on this SHA, so this run fails closed; re-run it.'
  local ids id shape gate=""
  yield_full_runs=""
  # shellcheck disable=SC2310 # resolve_workflow_id warns itself; the caller fails closed.
  if ! resolve_workflow_id 'actions: read' "$closed"; then
    return 1
  fi
  # shellcheck disable=SC2310 # gh_api handles its own errexit and its retries; the caller fails closed.
  if ! gh_api GET "repos/${REPOSITORY}/actions/workflows/${workflow_id}/runs?head_sha=${SHA}&per_page=100"; then
    warn_actions_failed "repos/${REPOSITORY}/actions/workflows/${workflow_id}/runs" 'actions: read' "$closed"
    return 1
  fi
  # shellcheck disable=SC2310 # in_flight_sibling_ids returns jq's status; a body it cannot parse fails closed here.
  ids="$(in_flight_sibling_ids "$gh_stdout")" || return 1
  cp -- "$gh_stdout" "$scratch/runs.json"
  if [[ -z "$ids" ]]; then
    return 0
  fi
  # shellcheck disable=SC2310 # resolve_own_gate warns itself; no gate name counts every sibling as a full run.
  if resolve_own_gate job 'Counting every run in flight as a full run.'; then
    gate="$own_gate_job"
  fi
  for id in $ids; do
    read_sibling_shape "$id" "$gate"
    if [[ "$sibling_shape" != contract ]]; then
      yield_full_runs="${yield_full_runs}${yield_full_runs:+ }${id}"
    fi
  done
}

sibling_shape=unknown
contract_sibling_attempts=" "
read_sibling_shape() {
  local id="$1" gate="$2" attempt
  sibling_shape=unknown
  # shellcheck disable=SC2310 # run_attempt_of returns jq's status; an unparsable listing leaves the attempt unknown.
  attempt="$(run_attempt_of "$id" "$scratch/runs.json")" || attempt=""
  if [[ -n "$attempt" && "$contract_sibling_attempts" == *" ${id}:${attempt}:${gate} "* ]]; then
    sibling_shape=contract
    return 0
  fi
  # shellcheck disable=SC2310 # gh_api handles its own errexit; an unreadable sibling counts as a full run.
  if gh_api GET "repos/${REPOSITORY}/actions/runs/${id}/jobs?filter=latest&per_page=100"; then
    sibling_shape="$(job_shape "$gh_stdout" "$gate")"
  else
    warn_actions_failed "repos/${REPOSITORY}/actions/runs/${id}/jobs" 'actions: read' "Counting run ${id} as a full run in flight."
  fi
  if [[ "$sibling_shape" != contract ]] &&
    [[ "$(jq -r --arg id "$id" '[ .workflow_runs[]? | select((.id | tostring) == $id and (.run_attempt // 1) > 1) ] | length > 0' <"$scratch/runs.json")" == true ]]; then
    # shellcheck disable=SC2310 # gh_api handles its own errexit; an unreadable first attempt leaves the run full.
    if gh_api GET "repos/${REPOSITORY}/actions/runs/${id}/attempts/1/jobs?per_page=100"; then
      sibling_shape="$(job_shape "$gh_stdout" "$gate")"
    else
      warn_actions_failed "repos/${REPOSITORY}/actions/runs/${id}/attempts/1/jobs" 'actions: read' "Counting run ${id} as a full run in flight."
    fi
  fi
  if [[ "$sibling_shape" == contract && -n "$attempt" ]]; then
    contract_sibling_attempts="${contract_sibling_attempts}${id}:${attempt}:${gate} "
  fi
}

yield_held_ids=""
yield_started=0
yield_hold_polls=0
yield_hold() {
  local waiting="$1" remaining id
  for id in $waiting; do
    if [[ " ${yield_held_ids} " != *" ${id} "* ]]; then
      yield_held_ids="${yield_held_ids}${yield_held_ids:+ }${id}"
    fi
  done
  while :; do
    remaining=$((YIELD_WAIT_SECONDS - ($(date +%s) - yield_started)))
    if [[ "$remaining" -le 0 ]]; then
      return 0
    fi
    poll_interval "$YIELD_WAIT_POLL_SECONDS" "$yield_hold_polls" "$remaining"
    yield_hold_polls=$((yield_hold_polls + 1))
    echo "Holding ${poll_sleep}s for full run(s) ${waiting} in flight on ${SHA} (${remaining}s left of ${YIELD_WAIT_SECONDS}s)."
    sleep "$poll_sleep"
    # The next poll is this read's retry, so `gh_api` sends it once.
    # shellcheck disable=SC2310 # gh_api handles its own errexit; a failed read holds for one more poll.
    if GH_API_RETRY_ERRORS=false gh_api GET "repos/${REPOSITORY}/actions/workflows/${workflow_id}/runs?head_sha=${SHA}&per_page=100"; then
      waiting="$(jq -r --argjson incomplete "$INCOMPLETE_RUN_STATUSES" --arg ids " ${waiting} " \
        '[ .workflow_runs[]? | select(.status as $s | $incomplete | index($s)) | .id | tostring | select(. as $id | $ids | contains(" \($id) ")) ] | join(" ")' \
        <"$gh_stdout")" || waiting=""
      if [[ -z "$waiting" ]]; then
        return 0
      fi
    elif [[ "$GH_FAILURE" == rate-limit ]]; then
      return 0
    fi
    # shellcheck disable=SC2310 # read_newest_entry reports a failed read through its status.
    if read_newest_entry; then
      if [[ "$newest_entry" != "$carried_entry" ]]; then
        return 0
      fi
    elif [[ "$GH_FAILURE" == rate-limit ]]; then
      return 0
    fi
  done
}

carried_postdates() {
  local since
  since="$(jq -r --arg ids " ${1} " \
    '[ .workflow_runs[]? | select(. as $run | $ids | contains(" \($run.id) ")) | .run_started_at // "" ] | if length == 0 or any(. == "") then "" else max end' \
    <"$scratch/runs.json")" || since=""
  [[ -n "$since" && ! "$carried_created_at" < "$since" ]]
}

held_success_carries() {
  local id kept=""
  # shellcheck disable=SC2310 # carried_postdates reports through its status.
  if carried_postdates "$yield_held_ids"; then
    return 0
  fi
  for id in $yield_held_ids; do
    read_sibling_shape "$id" "$own_gate_job"
    if [[ "$sibling_shape" != contract ]]; then
      kept="${kept}${kept:+ }${id}"
    fi
  done
  # shellcheck disable=SC2310 # carried_postdates reports through its status.
  [[ -z "$kept" ]] || carried_postdates "$kept"
}

fail_superseded() {
  local runs="" id closing
  for id in $1; do
    runs="${runs}${runs:+, }${GITHUB_SERVER_URL:-https://github.com}/${REPOSITORY}/actions/runs/${id}"
  done
  if [[ "$rerun_contract_only_siblings" == true ]]; then
    closing="It re-runs this run once it records ${STATUS_CONTEXT}=success; re-run this run yourself only if it stays red after that."
  else
    closing="Once ${STATUS_CONTEXT} on ${SHA} is success, re-run this run."
  fi
  echo "::error::superseded by full run ${runs} in flight on ${SHA}: its own ci-status check run is newer than this one and decides the merge gate. ${closing}"
  exit 1
}

writer_attempt_wrote() {
  [[ "$1" == "$carried_writer_run_id" && -n "$carried_created_at" ]] &&
    [[ "$(jq -r --arg id "$1" --arg since "$carried_created_at" \
      '[ .workflow_runs[]? | select((.id | tostring) == $id and (.run_started_at // "") != "" and .run_started_at <= $since) ] | length > 0' \
      <"$scratch/runs.json")" == true ]]
}

retried_cancelled_runs=" "
retried_cancelled_run_id=""
rerun_cancelled_full_gate() {
  local candidates="" id gate_check pr_number="" pr_state="" pr_head_sha=""
  retried_cancelled_run_id=""
  if [[ "$rerun_contract_only_siblings" != true || -z "$own_gate_job" || -z "$own_gate_step" ]]; then
    return 1
  fi
  if [[ "$carried_state" == success ]]; then
    # shellcheck disable=SC2310 # held_success_carries reports through its status.
    if [[ -z "$yield_held_ids" ]] || held_success_carries; then
      return 1
    fi
  elif [[ "$carried_state" =~ ^(failure|error)$ ]]; then
    # shellcheck disable=SC2310 # carried_postdates reports through its status.
    if [[ -z "$yield_held_ids" ]] || carried_postdates "$yield_held_ids"; then
      return 1
    fi
  fi

  if [[ -n "$yield_held_ids" ]]; then
    candidates="$(jq -r --arg ids " ${yield_held_ids} " \
      '[ .workflow_runs[]? | select(.status == "completed" and .conclusion == "cancelled" and (.run_attempt // 1) == 1)
         | select(. as $r | $ids | contains(" \($r.id) ")) ]
       | sort_by(.run_started_at // .created_at // "") | reverse | map(.id) | join(" ")' \
      <"$scratch/runs.json")" || candidates=""
  else
    candidates="$(jq -r --argjson self "$GITHUB_RUN_ID" \
      '[ .workflow_runs[]? | select(.status == "completed" and (.id // $self) != $self) ]
       | sort_by(.run_started_at // .created_at // "") | reverse | .[0]
       | if . != null and .conclusion == "cancelled" and (.run_attempt // 1) == 1 then (.id | tostring) else "" end' \
      <"$scratch/runs.json")" || candidates=""
  fi

  for id in $candidates; do
    if [[ "$retried_cancelled_runs" == *" ${id} "* ]]; then
      continue
    fi
    # shellcheck disable=SC2310 # gh_api handles its own errexit; an unreadable run is skipped.
    if ! gh_api GET "repos/${REPOSITORY}/actions/runs/${id}/jobs?filter=latest&per_page=100"; then
      warn_actions_failed "repos/${REPOSITORY}/actions/runs/${id}/jobs" 'actions: read' "Not re-running cancelled run ${id}."
      continue
    fi
    gate_check="$(jq -r --arg gate "$own_gate_job" --arg step "$own_gate_step" --argjson aliases "$alias_jobs_json" \
      '(.total_count // 0) as $total | [ .jobs[]? ] as $jobs
       | (if any($jobs[]; .name == $gate) then {gate: $gate, ignore: $aliases}
          else {gate: (first($jobs[] | .name | select(. as $n | $aliases | index($n))) // $gate), ignore: []} end) as $shape
       | [ $jobs[] | select(.name == $shape.gate) ] as $gates
       | [ $jobs[] | select(.name != $shape.gate and (.name as $n | $shape.ignore | index($n) | not)) ] as $others
       | ($jobs | length) >= $total
         and ($gates | length) == 1
         and $gates[0].status == "completed"
         and $gates[0].conclusion == "cancelled"
         and (all($gates[0].steps[]?; .name != $step))
         and ($others | length) > 0
         and (any($others[]; .conclusion != "skipped"))
         and (all($others[]; .status == "completed" and ((.conclusion // "") | IN("success", "skipped", "neutral"))))' \
      <"$gh_stdout")" || gate_check=false
    if [[ "$gate_check" != true ]]; then
      continue
    fi
    if [[ -n "${GITHUB_EVENT_PATH:-}" && -f "$GITHUB_EVENT_PATH" ]]; then
      pr_number="$(jq -r '.pull_request.number // empty' <"$GITHUB_EVENT_PATH" 2>/dev/null)" || pr_number=""
    fi
    if [[ ! "$pr_number" =~ ^[0-9]+$ ]]; then
      echo "Not re-running cancelled full run ${id} on ${SHA}: cannot verify live pull-request head without a pull_request event payload."
      return 1
    fi
    # shellcheck disable=SC2310 # gh_api handles its own errexit; failing closed prevents cancelling a newer head's run.
    if ! gh_api GET "repos/${REPOSITORY}/pulls/${pr_number}"; then
      warn_actions_failed "repos/${REPOSITORY}/pulls/${pr_number}" 'pull-requests: read' "Not re-running cancelled full run ${id}."
      return 1
    fi
    pr_state="$(jq -r '.state // ""' <"$gh_stdout" 2>/dev/null)" || pr_state=""
    pr_head_sha="$(jq -r '.head.sha // ""' <"$gh_stdout" 2>/dev/null)" || pr_head_sha=""
    if [[ "$pr_state" != open || "$pr_head_sha" != "$SHA" ]]; then
      echo "Not re-running cancelled full run ${id} on ${SHA}: pull request #${pr_number} is ${pr_state:-unknown} on ${pr_head_sha:-unknown}."
      return 1
    fi
    # shellcheck disable=SC2310 # gh_api handles its own errexit; refusal warns and fails closed.
    if ! gh_api POST "repos/${REPOSITORY}/actions/runs/${id}/rerun-failed-jobs"; then
      if [[ "$GH_FAILURE" == permission ]]; then
        echo "::warning::re-running cancelled full run ${id} returned HTTP ${GH_HTTP_STATUS}; rerun-contract-only-siblings needs 'actions: write' on the ci-status job."
      elif [[ "$GH_FAILURE" == rate-limit ]]; then
        echo "::warning::re-running cancelled full run ${id} is rate limited (HTTP ${GH_HTTP_STATUS}); not re-running it."
      elif [[ -n "$GH_FAILURE" ]]; then
        echo "::warning::re-running cancelled full run ${id} returned HTTP ${GH_HTTP_STATUS}: $(escape_annotation "$GH_MESSAGE")."
      else
        echo "::warning::could not re-run cancelled full run ${id} (HTTP ${GH_HTTP_STATUS:-unknown})."
      fi
      cat "$gh_stderr" >&2
      retried_cancelled_runs="${retried_cancelled_runs}${id} "
      continue
    fi
    retried_cancelled_runs="${retried_cancelled_runs}${id} "
    retried_cancelled_run_id="$id"
    echo "Re-running cancelled gate job of full run ${id} (attempt 1) on ${SHA}: all other jobs passed and its gate concluded cancelled before '${own_gate_step:-the gate step}' ran."
    return 0
  done
  return 1
}

run_yield_to_full_run() {
  local yield_writer_polls=0 superseding id yield_waited yield_remaining
  echo "Contract-only event: yielding to any full run in flight on ${SHA}, else reading the ${STATUS_CONTEXT} status."
  yield_started="$(date +%s)"
  yield_hold_polls=0
  while :; do
    # shellcheck disable=SC2310 # list_in_flight_full_runs warns itself; the caller fails closed.
    if ! list_in_flight_full_runs; then
      echo "::error::could not list this workflow's runs on ${SHA}, so a full run in flight cannot be ruled out; re-run this run."
      exit 1
    fi
    # shellcheck disable=SC2310 # read_carried_state handles its own errexit; the caller classifies the status.
    if ! read_carried_state listed; then
      cat "$gh_stderr" >&2
      fail_carry_forward
    fi
    superseding=""
    for id in $yield_full_runs; do
      # shellcheck disable=SC2310 # writer_attempt_wrote reports through its status; false keeps the run superseding.
      if [[ "$carried_state" == success || ("$YIELD_WAIT_SECONDS" -gt 0 && "$carried_state" =~ ^(failure|error)$) ]] && writer_attempt_wrote "$id"; then
        continue
      fi
      superseding="${superseding}${superseding:+ }${id}"
    done
    if [[ -z "$superseding" ]]; then
      # shellcheck disable=SC2310 # rerun_cancelled_full_gate reports through its status.
      if rerun_cancelled_full_gate; then
        if [[ $(($(date +%s) - yield_started)) -lt "$YIELD_WAIT_SECONDS" ]]; then
          yield_hold "$retried_cancelled_run_id"
          continue
        fi
      fi
      break
    fi
    # shellcheck disable=SC2310 # writer_attempt_wrote reports through its status; false fails superseded.
    if [[ "$carried_writer_running" == true && "$superseding" == "$carried_writer_run_id" ]] && writer_attempt_wrote "$superseding"; then
      yield_waited=$(($(date +%s) - yield_started))
      yield_remaining=$((YIELD_WRITER_WAIT_SECONDS - yield_waited))
      if [[ "$yield_remaining" -gt 0 ]]; then
        poll_interval "$YIELD_WRITER_POLL_SECONDS" "$yield_writer_polls" "$yield_remaining"
        yield_writer_polls=$((yield_writer_polls + 1))
        echo "Run ${superseding} recorded ${STATUS_CONTEXT}=success on ${SHA} and its step is still finishing; waiting ${poll_sleep}s (waited ${yield_waited}s of ${YIELD_WRITER_WAIT_SECONDS}s)."
        sleep "$poll_sleep"
        continue
      fi
      yield_remaining=$((YIELD_WAIT_SECONDS - yield_waited))
      if [[ "$yield_remaining" -gt 0 ]]; then
        poll_interval "$YIELD_WAIT_POLL_SECONDS" "$yield_hold_polls" "$yield_remaining"
        yield_hold_polls=$((yield_hold_polls + 1))
        echo "Run ${superseding} recorded ${STATUS_CONTEXT}=success on ${SHA} and its step is still finishing; holding ${poll_sleep}s (waited ${yield_waited}s of ${YIELD_WAIT_SECONDS}s)."
        sleep "$poll_sleep"
        continue
      fi
      echo "::warning::the step of run ${superseding} that recorded ${STATUS_CONTEXT}=success on ${SHA} was still running after ${yield_waited}s."
    fi
    if [[ $(($(date +%s) - yield_started)) -lt "$YIELD_WAIT_SECONDS" ]]; then
      yield_hold "$superseding"
      continue
    fi
    fail_superseded "$superseding"
  done
  # shellcheck disable=SC2310 # held_success_carries reports through its status.
  if [[ "$carried_state" == success && -n "$yield_held_ids" ]] && ! held_success_carries; then
    echo "::error::the full run(s) this run held for ended without recording ${STATUS_CONTEXT} on ${SHA}, so the older success is not carried; re-run the full workflow."
    exit 1
  fi
  finish_carry_forward
}
