# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # Shared state variables and config are defined across run.sh and its sourced helpers.

carried_state=""
carried_created_at=""
carried_writer_run_id=""
carried_writer_running=false
carried_state_read=false
carried_runs_listed=""
carried_entry=""
read_carried_state() {
  carried_runs_listed="${1:-}"
  carried_state=""
  carried_created_at=""
  carried_writer_run_id=""
  carried_writer_running=false
  carried_state_read=false
  own_gate_lookup_failed=""
  # shellcheck disable=SC2310 # read_newest_entry reports a failed read through its status.
  if ! read_newest_entry; then
    return 1
  fi
  carried_entry="$newest_entry"
  IFS='|' read -r carried_state carried_created_at carried_writer_run_id _ <<<"$carried_entry"
  if [[ "$carried_state" == success ]]; then
    # shellcheck disable=SC2310 # verify_carried_writer reports a failed lookup through its status.
    if ! verify_carried_writer; then
      return 1
    fi
  fi
  carried_state_read=true
}

newest_entry=""
read_newest_entry() {
  newest_entry=""
  # List endpoint carries .creator (https://docs.github.com/en/rest/commits/statuses#list-commit-statuses-for-a-reference) and --slurp combines pages (https://cli.github.com/manual/gh_api).
  # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
  if ! gh_api GET "repos/${REPOSITORY}/commits/${SHA}/statuses?per_page=100" --paginate --slurp; then
    return 1
  fi
  newest_entry="$(jq -r --arg context "$STATUS_CONTEXT" --arg creator "$STATUS_CREATOR" \
    --arg runs_prefix "${GITHUB_SERVER_URL:-https://github.com}/${REPOSITORY}/actions/runs/" \
    '[ .[][] | select(.context == $context and (.creator.login // "") == $creator and (.creator.type // "") == "Bot") ] | (max_by(.id) // {})
     | [(.state // ""), (.created_at // ""), ((.target_url // "") | if startswith($runs_prefix) and (ltrimstr($runs_prefix) | test("\\A[0-9]+\\z")) then ltrimstr($runs_prefix) else "" end), (.id // "" | tostring)] | join("|")' \
    <"$gh_stdout")" || return 1
}

carried_writer_started_at=""
carried_writer_attempt=1
verify_carried_writer() {
  local writer writer_workflow_id writer_head_sha
  local unverified='Cannot verify which workflow wrote the carried status, so this run fails closed.'
  if [[ -z "$carried_writer_run_id" ]]; then
    echo "::warning::the newest ${STATUS_CONTEXT} success on ${SHA} names no run of ${REPOSITORY} in its target_url; ignoring it."
    carried_state=""
    return 0
  fi
  # shellcheck disable=SC2310 # resolve_workflow_id warns itself; the caller fails closed.
  if ! resolve_workflow_id 'actions: read' "$unverified"; then
    return 1
  fi
  if [[ "$carried_runs_listed" != listed ]]; then
    # shellcheck disable=SC2310 # resolve_own_step warns itself; the caller fails closed.
    if ! resolve_own_step 'Cannot verify the step that wrote the carried status, so this run fails closed.'; then
      own_gate_lookup_failed=true
      return 1
    fi
    # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
    if ! gh_api GET "repos/${REPOSITORY}/actions/workflows/${workflow_id}/runs?head_sha=${SHA}&per_page=100"; then
      warn_actions_failed "repos/${REPOSITORY}/actions/workflows/${workflow_id}/runs" 'actions: read' "$unverified"
      return 1
    fi
    cp -- "$gh_stdout" "$scratch/runs.json"
    carried_runs_listed=listed
    # shellcheck disable=SC2310 # read_newest_entry reports a failed read through its status.
    if ! read_newest_entry || [[ "$newest_entry" != "$carried_entry" ]]; then
      echo "::warning::the newest ${STATUS_CONTEXT} status on ${SHA} changed while its writer was verified, or could not be read again; this run fails closed."
      carried_state=""
      return 1
    fi
  fi
  writer="$(jq -r --arg writer "$carried_writer_run_id" \
    'first(.workflow_runs[]? | select((.id | tostring) == $writer and .workflow_id != null and .head_sha != null)) // empty
     | "\(.workflow_id)|\(.head_sha)|\(.run_started_at // "")|\(.run_attempt // 1)"' \
    <"$scratch/runs.json")" || return 1
  if [[ -z "$writer" ]]; then
    # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
    if ! gh_api GET "repos/${REPOSITORY}/actions/runs/${carried_writer_run_id}"; then
      warn_actions_failed "repos/${REPOSITORY}/actions/runs/${carried_writer_run_id}" 'actions: read' "$unverified"
      return 1
    fi
    writer="$(jq -r '"\(.workflow_id // "")|\(.head_sha // "")|\(.run_started_at // "")|\(.run_attempt // 1)"' <"$gh_stdout")" || return 1
  fi
  IFS='|' read -r writer_workflow_id writer_head_sha carried_writer_started_at carried_writer_attempt <<<"$writer"
  if [[ "$writer_workflow_id" != "$workflow_id" ]]; then
    echo "::warning::the newest ${STATUS_CONTEXT} success on ${SHA} was written by run ${carried_writer_run_id} of workflow ${writer_workflow_id:-unknown}, not this workflow (${workflow_id}); ignoring it."
    carried_state=""
  elif [[ "$writer_head_sha" != "$SHA" ]]; then
    echo "::warning::the newest ${STATUS_CONTEXT} success on ${SHA} names run ${carried_writer_run_id}, which ran on ${writer_head_sha:-an unknown commit}; ignoring it."
    carried_state=""
  else
    # shellcheck disable=SC2310 # verify_writer_step warns itself; the caller fails closed.
    if ! verify_writer_step; then
      return 1
    fi
  fi
}

verify_writer_step() {
  local outcome unverified='Cannot verify the step that wrote the carried status, so this run fails closed.'
  # shellcheck disable=SC2310 # resolve_own_step warns itself; the caller fails closed.
  if ! resolve_own_step "$unverified"; then
    own_gate_lookup_failed=true
    return 1
  fi
  # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
  if ! gh_api GET "repos/${REPOSITORY}/actions/runs/${carried_writer_run_id}/jobs?filter=latest&per_page=100"; then
    warn_actions_failed "repos/${REPOSITORY}/actions/runs/${carried_writer_run_id}/jobs" 'actions: read' "$unverified"
    return 1
  fi
  cp -- "$gh_stdout" "$scratch/writer-jobs.json"
  # shellcheck disable=SC2310 # gate_step_outcome returns jq's status; a body it cannot parse is handled here.
  outcome="$(gate_step_outcome "$scratch/writer-jobs.json")" || return 1
  case "$outcome" in
    success)
      # shellcheck disable=SC2310 # verify_writer_shape warns itself; the caller fails closed.
      if ! verify_writer_shape "$unverified"; then
        return 1
      fi
      if [[ "$carried_state" == success ]]; then
        # shellcheck disable=SC2310 # verify_no_newer_verdict warns itself; the caller fails closed.
        if ! verify_no_newer_verdict; then
          return 1
        fi
      fi
      ;;
    running | absent)
      echo "Run ${carried_writer_run_id} has not finished step '${own_gate_step}' of job '${own_gate_job}'; its ${STATUS_CONTEXT} success is not carried yet."
      carried_state=pending
      carried_writer_running=true
      ;;
    *)
      echo "::warning::the newest ${STATUS_CONTEXT} success on ${SHA} names run ${carried_writer_run_id}, whose step '${own_gate_step}' of job '${own_gate_job}' did not succeed (${outcome:-no conclusion}); ignoring it."
      carried_state=""
      ;;
  esac
}

verify_writer_shape() {
  local consequence="$1" shape
  shape="$(job_shape "$scratch/writer-jobs.json" "$own_gate_job")"
  if [[ "$shape" == full && "$carried_writer_attempt" != 1 ]]; then
    # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
    if ! gh_api GET "repos/${REPOSITORY}/actions/runs/${carried_writer_run_id}/attempts/1/jobs?per_page=100"; then
      warn_actions_failed "repos/${REPOSITORY}/actions/runs/${carried_writer_run_id}/attempts/1/jobs" 'actions: read' "$consequence"
      return 1
    fi
    shape="$(job_shape "$gh_stdout" "$own_gate_job")"
  fi
  if [[ "$shape" != full ]]; then
    echo "::warning::the newest ${STATUS_CONTEXT} success on ${SHA} names run ${carried_writer_run_id}, which is not a full run of this workflow (its jobs read ${shape}); ignoring it."
    carried_state=""
  fi
}

verify_no_newer_verdict() {
  local rivals rival id attempt shape outcome
  rivals="$(jq -r --arg self "$GITHUB_RUN_ID" --arg writer "$carried_writer_run_id" --arg since "$carried_writer_started_at" \
    '[ .workflow_runs[]? | select(.status == "completed" and (.id | type) == "number")
       | select((.id | tostring) != $self and (.id | tostring) != $writer)
       | select($since == "" or (.run_started_at // "") == "" or .run_started_at >= $since)
       | "\(.id):\(.run_attempt // 1)" ] | join(" ")' \
    <"$scratch/runs.json")" || return 1
  for rival in $rivals; do
    id="${rival%%:*}"
    attempt="${rival#*:}"
    # shellcheck disable=SC2310 # gh_api handles its own errexit; an unreadable run discards the status.
    if ! gh_api GET "repos/${REPOSITORY}/actions/runs/${id}/jobs?filter=latest&per_page=100"; then
      warn_actions_failed "repos/${REPOSITORY}/actions/runs/${id}/jobs" 'actions: read' "Cannot rule out a newer verdict from run ${id}; ignoring the ${STATUS_CONTEXT} success that names run ${carried_writer_run_id}."
      carried_state=""
      return 0
    fi
    cp -- "$gh_stdout" "$scratch/rival-jobs.json"
    shape="$(job_shape "$scratch/rival-jobs.json" "$own_gate_job")"
    if [[ "$shape" != contract && "$attempt" != 1 ]]; then
      # shellcheck disable=SC2310 # gh_api handles its own errexit; an unreadable first attempt leaves the run full.
      if gh_api GET "repos/${REPOSITORY}/actions/runs/${id}/attempts/1/jobs?per_page=100"; then
        shape="$(job_shape "$gh_stdout" "$own_gate_job")"
      else
        warn_actions_failed "repos/${REPOSITORY}/actions/runs/${id}/attempts/1/jobs" 'actions: read' "Counting run ${id} as a full run."
      fi
    fi
    if [[ "$shape" == contract ]]; then
      continue
    fi
    # shellcheck disable=SC2310 # gate_step_outcome returns jq's status; a body it cannot parse is handled here.
    outcome="$(gate_step_outcome "$scratch/rival-jobs.json")" || outcome=unreadable
    case "$outcome" in
      success | skipped | absent | running) ;;
      *)
        echo "::warning::the newest ${STATUS_CONTEXT} success on ${SHA} names run ${carried_writer_run_id}, but newer full run ${id} on this SHA ended step '${own_gate_step}' of job '${own_gate_job}' with ${outcome:-no conclusion}; ignoring it."
        carried_state=""
        return 0
        ;;
    esac
  done
}

carry_forward_waited=0
carry_forward_wait_note=""

set_wait_note() {
  if [[ "$carry_forward_waited" -gt 0 ]]; then
    carry_forward_wait_note=" (waited ${carry_forward_waited}s of ${CARRY_FORWARD_WAIT_SECONDS}s on in-flight run(s): $(printf '%s' "$1" | tr ' ' '\n' | sort -un | tr '\n' ' ' | sed 's/ *$//'))"
  fi
}

wait_for_sibling_runs() {
  local ids all_ids="" remaining wait_started now polls=0
  local no_wait='Reading the recorded status without waiting.'
  wait_started="${contract_started:-$(date +%s)}"
  # shellcheck disable=SC2310 # resolve_workflow_id warns itself; the caller degrades to one read.
  if ! resolve_workflow_id 'actions: read' "$no_wait"; then
    return 0
  fi
  while :; do
    # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
    if ! GH_API_RETRY_ERRORS=false gh_api GET "repos/${REPOSITORY}/actions/workflows/${workflow_id}/runs?head_sha=${SHA}&per_page=100"; then
      warn_actions_failed "repos/${REPOSITORY}/actions/workflows/${workflow_id}/runs" 'actions: read' "$no_wait"
      carried_state_read=false
      break
    fi
    ids="$(in_flight_sibling_ids "$gh_stdout")"
    cp -- "$gh_stdout" "$scratch/runs.json"
    now="$(date +%s)"
    carry_forward_waited=$((now - wait_started))
    # shellcheck disable=SC2310 # read_carried_state handles its own errexit; the caller classifies the status.
    if ! GH_API_RETRY_ERRORS=false read_carried_state listed; then
      all_ids="${all_ids}${all_ids:+ }${ids}"
      carried_state_read=false
      echo "::warning::could not read repos/${REPOSITORY}/commits/${SHA}/statuses (HTTP ${GH_HTTP_STATUS:-unknown}); taking one fresh read of the recorded status."
      cat "$gh_stderr" >&2
      break
    fi
    if [[ "$carried_state" == failure || "$carried_state" == error ]]; then
      ids="$(jq -r --argjson incomplete "$INCOMPLETE_RUN_STATUSES" --arg writer "$carried_writer_run_id" --arg since "$carried_created_at" \
        '[ .workflow_runs[]? | select(.status as $s | $incomplete | index($s)) | select($since != "" and (.id | tostring) == $writer and (.run_started_at // "") > $since) | .id ] | join(" ")' \
        <"$scratch/runs.json")"
    fi
    if [[ "$carried_state" == success || ("$carried_state" =~ ^(failure|error)$ && -z "$ids") ]]; then
      if [[ "$carry_forward_waited" -gt 0 ]]; then
        echo "The ${STATUS_CONTEXT} status on ${SHA} settled after ${carry_forward_waited}s."
      fi
      break
    fi
    if [[ -z "$ids" ]]; then
      if [[ "$carry_forward_waited" -gt 0 ]]; then
        echo "No run on ${SHA} is still in flight after ${carry_forward_waited}s; using the ${STATUS_CONTEXT} status."
      fi
      break
    fi
    all_ids="${all_ids}${all_ids:+ }${ids}"
    remaining=$((CARRY_FORWARD_WAIT_SECONDS - carry_forward_waited))
    if [[ "$remaining" -le 0 ]]; then
      echo "::warning::reached the ${CARRY_FORWARD_WAIT_SECONDS}s carry-forward-wait-seconds ceiling with in-flight run(s) ${ids} still incomplete on ${SHA}."
      set_wait_note "$all_ids"
      return 1
    fi
    poll_interval "$CARRY_FORWARD_POLL_SECONDS" "$polls" "$remaining"
    polls=$((polls + 1))
    echo "Waiting ${poll_sleep}s for in-flight run(s) ${ids} on ${SHA} to finish (waited ${carry_forward_waited}s of ${CARRY_FORWARD_WAIT_SECONDS}s)."
    sleep "$poll_sleep"
  done
  set_wait_note "$all_ids"
}

fail_carry_forward() {
  local writer="" remedy closing
  if [[ -n "$carried_writer_run_id" ]]; then
    writer="${GITHUB_SERVER_URL:-https://github.com}/${REPOSITORY}/actions/runs/${carried_writer_run_id}"
  fi
  case "$carried_state" in
    pending)
      remedy="full run ${writer:-on this SHA} is still in flight, and its own ci-status check supersedes this one when it finishes. Re-run that run only if it was cancelled"
      ;;
    failure | error)
      remedy="the lanes verdict is ${carried_state}${writer:+ (${writer})}; fix the failing lane, or re-run that run's failed jobs if the failure was transient"
      ;;
    *)
      remedy="if a full run on this SHA is in flight, its ci-status check supersedes this one; otherwise re-run the full workflow"
      ;;
  esac
  if [[ "$rerun_contract_only_siblings" == true ]]; then
    closing="A full run that records ${STATUS_CONTEXT}=success on ${SHA} re-runs this run; re-run it yourself only if it stays red after that."
  else
    closing="Once ${STATUS_CONTEXT} on ${SHA} is success, re-run this run instead."
  fi
  if [[ -n "$own_gate_lookup_failed" ]]; then
    echo "::error::the own-job lookup failed, so the ${STATUS_CONTEXT} success on ${SHA} could not be verified: ${own_gate_cause} ${closing}"
    exit 1
  fi
  echo "::error::no successful ${STATUS_CONTEXT} status on ${SHA}; ${remedy}${carry_forward_wait_note}. ${closing}"
  exit 1
}

finish_carry_forward() {
  if [[ "$carried_state" == success ]]; then
    echo "Carried forward: ${STATUS_CONTEXT} is success on ${SHA} (recorded by ${STATUS_CREATOR})."
    exit 0
  fi
  fail_carry_forward
}

run_carry_forward() {
  echo "Contract-only event: reading the ${STATUS_CONTEXT} status on ${SHA} instead of aggregating skipped lanes."
  # shellcheck disable=SC2310 # wait_for_sibling_runs reports the ceiling through its status; the caller exits on it.
  if [[ "$CARRY_FORWARD_WAIT_SECONDS" -gt 0 ]] && ! wait_for_sibling_runs; then
    fail_carry_forward
  fi
  if [[ "$carried_state_read" != true ]]; then
    # shellcheck disable=SC2310 # read_carried_state handles its own errexit; the caller classifies the status.
    if ! read_carried_state; then
      cat "$gh_stderr" >&2
      fail_carry_forward
    fi
  fi
  finish_carry_forward
}
