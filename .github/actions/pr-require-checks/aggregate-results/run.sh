#!/usr/bin/env bash
set -euo pipefail

: "${TREAT_SKIPPED_AS:?TREAT_SKIPPED_AS is required}"

RESULTS="${RESULTS:-}"
CONTRACT_ONLY="${CONTRACT_ONLY:-}"
SAME_REPO="${SAME_REPO:-}"
RERUN_CONTRACT_ONLY_SIBLINGS="${RERUN_CONTRACT_ONLY_SIBLINGS:-}"
RECORD_PENDING="${RECORD_PENDING:-}"
YIELD_TO_FULL_RUN="${YIELD_TO_FULL_RUN:-}"
STATUS_CONTEXT="${STATUS_CONTEXT:-ci-lanes}"
REPOSITORY="${REPOSITORY:-}"
SHA="${SHA:-}"
STATUS_CREATOR="${STATUS_CREATOR:-github-actions[bot]}"
CARRY_FORWARD_WAIT_SECONDS="${CARRY_FORWARD_WAIT_SECONDS:-240}"
CARRY_FORWARD_POLL_SECONDS=15
RERUN_WAIT_SECONDS="${RERUN_WAIT_SECONDS:-90}"
RERUN_WAIT_POLL_SECONDS=10
YIELD_WRITER_WAIT_SECONDS=30
YIELD_WRITER_POLL_SECONDS=5
YIELD_WAIT_SECONDS="${YIELD_WAIT_SECONDS:-0}"
YIELD_WAIT_POLL_SECONDS=30
POLL_BACKOFF_CAP_SECONDS=40
INCOMPLETE_RUN_STATUSES='["queued","in_progress","waiting","pending","requested"]'

case "$TREAT_SKIPPED_AS" in
  pass | fail) ;;
  *)
    echo "::error::treat-skipped-as must be 'pass' or 'fail', got: ${TREAT_SKIPPED_AS}"
    exit 1
    ;;
esac

scratch="$(mktemp -d)"
trap 'declare -F gh_api_calls_report >/dev/null && gh_api_calls_report; rm -rf -- "$scratch"' EXIT
gh_stdout="$scratch/gh-stdout"
gh_stderr="$scratch/gh-stderr"
gh_headers="$scratch/gh-headers"
# shellcheck source=../gh-api.sh
source "${BASH_SOURCE[0]%/*}/../gh-api.sh"

read_boolean() {
  local name="$1" value="$2" fallback="$3"
  case "$value" in
    true | false) echo "$value" ;;
    '') echo "$fallback" ;;
    *)
      echo "::error::${name} must be 'true' or 'false', got: ${value}" >&2
      return 1
      ;;
  esac
}

# shellcheck disable=SC2310 # read_boolean reports a bad value through its status; the caller exits on it.
{
  contract_only="$(read_boolean contract-only "$CONTRACT_ONLY" false)" || exit 1
  same_repo="$(read_boolean same-repo "$SAME_REPO" true)" || exit 1
  rerun_contract_only_siblings="$(read_boolean rerun-contract-only-siblings "$RERUN_CONTRACT_ONLY_SIBLINGS" false)" || exit 1
  record_pending="$(read_boolean record-pending "$RECORD_PENDING" false)" || exit 1
  yield_to_full_run="$(read_boolean yield-to-full-run "$YIELD_TO_FULL_RUN" false)" || exit 1
}

escape_annotation() {
  local text="$1"
  text="${text//'%'/%25}"
  text="${text//$'\r'/%0D}"
  text="${text//$'\n'/%0A}"
  printf '%s' "$text"
}

require_pattern() {
  local name="$1" value="$2" pattern="$3" shape="$4"
  if [[ ! "$value" =~ $pattern ]]; then
    echo "::error::${name} must be ${shape}, got: $(escape_annotation "$value")"
    exit 1
  fi
}

require_pattern repository "$REPOSITORY" '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' 'OWNER/REPO'
require_pattern sha "$SHA" '^[0-9a-f]{40}$' 'a full 40-character lowercase commit SHA'
require_pattern carry-forward-wait-seconds "$CARRY_FORWARD_WAIT_SECONDS" '^[0-9]+$' 'a non-negative integer number of seconds'
require_pattern rerun-wait-seconds "$RERUN_WAIT_SECONDS" '^[0-9]+$' 'a non-negative integer number of seconds'
require_pattern yield-wait-seconds "$YIELD_WAIT_SECONDS" '^(0|[1-9][0-9]*)$' 'a non-negative integer number of seconds'
# At most an hour, the life of a GitHub App installation token:
# https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app
require_pattern rate-limit-wait-seconds "$RATE_LIMIT_WAIT_SECONDS" '^(0|[1-9][0-9]{0,2}|[1-2][0-9]{3}|3[0-5][0-9]{2}|3600)$' 'an integer number of seconds from 0 to 3600'

write_status() {
  local state="$1" description="$2"
  local GH_API_RESEND=true
  jq -n \
    --arg state "$state" \
    --arg context "$STATUS_CONTEXT" \
    --arg description "$description" \
    --arg target_url "${GITHUB_SERVER_URL:-https://github.com}/${REPOSITORY}/actions/runs/${GITHUB_RUN_ID:-0}" \
    '{state: $state, context: $context, description: $description, target_url: $target_url}' \
    >"$scratch/status-payload.json"
  # shellcheck disable=SC2310 # gh_api handles its own errexit; the status is classified below.
  if gh_api POST "repos/${REPOSITORY}/statuses/${SHA}" --input "$scratch/status-payload.json"; then
    return 0
  fi
  cat "$gh_stderr" >&2
  if [[ "$GH_FAILURE" == rate-limit ]]; then
    echo "::error::could not record ${STATUS_CONTEXT} on ${SHA} (HTTP ${GH_HTTP_STATUS}): rate limited past rate-limit-wait-seconds; re-run this job after the limit resets"
  else
    echo "::error::could not record ${STATUS_CONTEXT} on ${SHA} (${GH_HTTP_STATUS:-unknown}); the calling job needs statuses: write"
  fi
  return 1
}

if [[ "$record_pending" == true ]]; then
  if [[ "$contract_only" == true ]]; then
    echo "::notice::contract-only event: ${STATUS_CONTEXT} is not marked pending; only a full run marks its own verdict pending."
    exit 0
  fi
  if [[ "$same_repo" != true ]]; then
    echo "::notice::fork pull request: ${STATUS_CONTEXT} is not marked pending; a fork never carries a verdict forward."
    exit 0
  fi
  case "${GITHUB_EVENT_NAME:-}" in
    pull_request | pull_request_target) ;;
    *)
      echo "::notice::${GITHUB_EVENT_NAME:-unknown} event: ${STATUS_CONTEXT} is not marked pending; only a pull request has contract-only runs."
      exit 0
      ;;
  esac
  # shellcheck disable=SC2310 # write_status prints its own error; the caller exits on it.
  if ! write_status pending 'Full run in flight; lanes not yet aggregated.'; then
    exit 1
  fi
  echo "Recorded ${STATUS_CONTEXT}=pending on ${SHA}; a contract-only run fails until this run's gate records its verdict."
  exit 0
fi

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
  # The list endpoint, unlike the combined `commits/<sha>/status`, carries `.creator`:
  # https://docs.github.com/en/rest/commits/statuses#list-commit-statuses-for-a-reference
  # `--slurp` wraps every page in one array, so `max_by` below sees the whole list:
  # https://cli.github.com/manual/gh_api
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

own_gate_job=""
alias_jobs_json="$(printf '%s' "${ALIAS_JOBS:-}" | jq -Rsc 'split("\n") | map(gsub("^[ \t\r]+|[ \t\r]+$"; "")) | map(select(length > 0))')"
own_gate_job_id=""
own_gate_step=""
own_gate_endpoint=""
own_gate_looked_up=""
own_gate_warned=""
own_gate_cause=""
own_gate_lookup_failed=""

# A runner name may not be unique in a run, so a second RUNNER_NAME match fails closed:
# https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#runner-context
own_job_identity() {
  own_job_key_cause=""
  own_job_trusts_step_name=false
  if [[ -n "${JOB_CHECK_RUN_ID:-}" ]]; then
    own_job_key="$JOB_CHECK_RUN_ID"
    own_job_endpoint="repos/${REPOSITORY}/actions/jobs/${own_job_key}"
    own_job_query=""
    # shellcheck disable=SC2016 # `$key` and `$run` are jq variables.
    own_job_predicate='(.id | tostring) == $key and (.run_id | tostring) == $run'
    own_job_label="job.check_run_id ${own_job_key} in run ${GITHUB_RUN_ID}"
    own_job_noun=job
    own_job_trusts_step_name=true
    if [[ ! "$own_job_key" =~ ^[0-9]+$ ]]; then
      own_job_endpoint="repos/${REPOSITORY}/actions/jobs"
      own_job_key_cause="job.check_run_id is not a job id: $(escape_annotation "$own_job_key")."
    fi
  else
    own_job_key="${RUNNER_NAME:-}"
    own_job_endpoint="repos/${REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/jobs"
    own_job_query='?filter=latest&per_page=100'
    # shellcheck disable=SC2016 # `$key` is a jq variable.
    own_job_predicate='.status == "in_progress" and (.runner_name // "") == $key'
    own_job_label="runner '$(escape_annotation "$own_job_key")'"
    own_job_noun='in-progress job'
    if [[ -z "$own_job_key" ]]; then
      own_job_key_cause="job.check_run_id and RUNNER_NAME are both empty, so this run's own job has no key."
    fi
  fi
  if [[ ! "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ ]]; then
    own_job_key_cause="GITHUB_RUN_ID is not a run id: $(escape_annotation "${GITHUB_RUN_ID:-}")."
  fi
}

OWN_GATE_RETRY_DELAYS='1 2 4 8 15 30 30 30'

resolve_own_gate() {
  local need="$1" consequence="$2"
  if [[ -z "$own_gate_looked_up" ]]; then
    own_gate_looked_up=true
    # shellcheck disable=SC2310 # lookup_own_gate reports through its status and own_gate_cause.
    if lookup_own_gate "$consequence"; then
      return 0
    fi
  fi
  if [[ -n "$own_gate_step" || ("$need" == job && -n "$own_gate_job") ]]; then
    return 0
  fi
  if [[ -n "$own_gate_warned" ]]; then
    return 1
  fi
  own_gate_warned=true
  echo "::warning::could not identify this run's gate job and running step in ${own_gate_endpoint}: ${own_gate_cause} ${consequence}"
  return 1
}

lookup_own_gate() {
  local consequence="$1" endpoint
  local delay reads=0 own_gate_retries verdict job_name job_id step_name count cause=""
  local GH_API_RETRY_ERRORS=false
  own_job_identity
  endpoint="$own_job_endpoint"
  own_gate_endpoint="$endpoint"
  own_gate_retries=$(wc -w <<<"$OWN_GATE_RETRY_DELAYS")
  if [[ -n "$own_job_key_cause" ]]; then
    own_gate_cause="${own_job_key_cause}"
    return 1
  fi
  for delay in 0 $OWN_GATE_RETRY_DELAYS; do
    if [[ "$delay" -gt 0 ]]; then
      sleep "$delay"
    fi
    reads=$((reads + 1))
    # shellcheck disable=SC2310 # gh_api handles its own errexit; the retry loop classifies the status.
    if ! gh_api GET "${endpoint}${own_job_query}"; then
      if [[ "$GH_HTTP_STATUS" == 403 || "$GH_HTTP_STATUS" == 429 || "$GH_FAILURE" == rate-limit || "$reads" -gt "$own_gate_retries" ]]; then
        own_gate_cause="${endpoint} could not be read (HTTP ${GH_HTTP_STATUS:-unknown}) after ${reads} reads."
        warn_actions_failed "$endpoint" 'actions: read' "$consequence"
        return 1
      fi
      continue
    fi
    IFS=$'\x1f' read -r verdict job_name job_id step_name count < <(jq -r --arg key "$own_job_key" --arg run "$GITHUB_RUN_ID" --arg step "${STEP_NAME:-}" \
      --arg trust "$own_job_trusts_step_name" \
      "[ (if has(\"jobs\") then .jobs[]? else . end) | select(${own_job_predicate}) ]"' as $own
      | if ($own | length) != 1 then ["jobs", "", "", "", ($own | length)]
        else $own[0] as $job
        | [ $job.steps[]? | if $step == "" then select(.status == "in_progress") else select(.name == $step and .status == "in_progress") end ] as $steps
        | (($steps | length) == 1) as $listed
        | ($trust == "true" and $step != "" and ($steps | length) == 0 and all($job.steps[]?; .name != $step or .status != "completed")) as $given
        | [ (if $listed or $given then "ok" else "steps" end), ($job.name // "" | gsub("[\u0000-\u001f]"; "?")), ($job.id // ""),
            (if $listed then $steps[0].name // "" elif $given then $step else "" end | gsub("[\u0000-\u001f]"; "?")), ($steps | length) ]
        end
      | map(tostring) | join("\u001f")' <"$gh_stdout") || verdict=unreadable
    [[ "$count" =~ ^[0-9]+$ ]] || verdict=unreadable
    if [[ "$verdict" == ok || "$verdict" == steps ]] && [[ -n "$job_name" ]]; then
      own_gate_job="$job_name"
      own_gate_job_id="$job_id"
      if [[ "$verdict" == ok && -n "$step_name" ]]; then
        own_gate_step="$step_name"
      fi
      if [[ -n "$own_gate_step" ]]; then
        echo "This run's gate job is '${own_gate_job}' (REST id ${own_gate_job_id:-none}, job.check_run_id ${JOB_CHECK_RUN_ID:-empty}), found by ${own_job_label}."
        return 0
      fi
    fi
    case "$verdict" in
      jobs)
        if [[ "$count" -eq 0 ]]; then
          cause="no ${own_job_noun} matched ${own_job_label}"
        else
          cause="${count} ${own_job_noun}s matched ${own_job_label}"
        fi
        ;;
      steps)
        if [[ -n "${STEP_NAME:-}" && "$count" -eq 0 ]]; then
          cause="job '${job_name}' has no in-progress step named '$(escape_annotation "$STEP_NAME")'"
        elif [[ -n "${STEP_NAME:-}" ]]; then
          cause="job '${job_name}' has ${count} in-progress steps named '$(escape_annotation "$STEP_NAME")'"
        elif [[ "$count" -eq 0 ]]; then
          cause="job '${job_name}' has no in-progress step"
        else
          cause="job '${job_name}' has ${count} in-progress steps"
        fi
        ;;
      *) cause='its jobs listing could not be parsed' ;;
    esac
  done
  case "$cause" in
    *' jobs matched '*) cause="${cause} after ${reads} reads; a runner name is not unique." ;;
    *' in-progress steps') cause="${cause} after ${reads} reads; set step-name to the name of the step that runs this action." ;;
    *) cause="${cause} after ${reads} reads." ;;
  esac
  own_gate_cause="$cause"
  return 1
}

resolve_own_step() {
  resolve_own_gate step "$1"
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

gate_step_outcome() {
  jq -r --arg job "$own_gate_job" --arg step "$own_gate_step" --argjson aliases "$alias_jobs_json" \
    '[ .jobs[]? | select(.name == $job) ] as $gates
     | [ .jobs[]? | select(.name == $job or (.name as $n | $aliases | index($n))) | .steps[]? | select(.name == $step) ]
     | if length == 1 then .[0] | (if .status == "completed" then (.conclusion // "") else "running" end)
       elif length > 1 then "ambiguous"
       elif ($gates | length) == 1 and $gates[0].status == "completed" and $gates[0].conclusion == "success" and ($gates[0].steps // [] | length) == 0 then "success"
       else "absent" end' \
    <"$1"
}

job_shape() {
  jq -r --arg gate "$2" --argjson aliases "$alias_jobs_json" \
    '(.total_count // 0) as $total | [ .jobs[]? ] as $jobs
     | (if any($jobs[]; .name == $gate) then {gate: $gate, ignore: $aliases}
        else {gate: (first($jobs[] | .name | select(. as $n | $aliases | index($n))) // $gate), ignore: []} end) as $shape
     | ($jobs | map(select(.conclusion != "skipped" and (.name as $n | $shape.ignore | index($n) | not)) | .name)) as $ran
     | if ($jobs | length) < $total then "unknown"
       elif ($jobs | length) > 1 and $ran == [$shape.gate] then "contract"
       elif any($ran[]; . != $shape.gate) then "full"
       else "unknown" end' \
    <"$1" 2>/dev/null || echo unknown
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

warn_actions_failed() {
  local endpoint="$1" scope="$2" consequence="$3"
  if [[ "$GH_FAILURE" == permission ]]; then
    echo "::warning::${endpoint} returned HTTP ${GH_HTTP_STATUS}; the ci-status job needs '${scope}'. ${consequence}"
  elif [[ "$GH_FAILURE" == rate-limit ]]; then
    echo "::warning::${endpoint} is rate limited (HTTP ${GH_HTTP_STATUS}). ${consequence}"
  elif [[ -n "$GH_FAILURE" ]]; then
    echo "::warning::${endpoint} returned HTTP ${GH_HTTP_STATUS}: $(escape_annotation "$GH_MESSAGE"). ${consequence}"
  else
    echo "::warning::could not read ${endpoint} (HTTP ${GH_HTTP_STATUS:-unknown}). ${consequence}"
  fi
  cat "$gh_stderr" >&2
}

workflow_id=""
resolve_workflow_id() {
  local scope="$1" consequence="$2" run_id="${GITHUB_RUN_ID:-}"
  if [[ ! "$run_id" =~ ^[0-9]+$ ]]; then
    echo "::warning::GITHUB_RUN_ID is not a run id; cannot exclude this run from the runs on ${SHA}. ${consequence}"
    return 1
  fi
  if [[ "$workflow_id" =~ ^[0-9]+$ ]]; then
    return 0
  fi
  # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
  if ! gh_api POST graphql -f query="$run_workflow_query" -f url="${GITHUB_SERVER_URL:-https://github.com}/${REPOSITORY}/actions/runs/${run_id}"; then
    warn_actions_failed "graphql WorkflowRun ${run_id}" "$scope" "$consequence"
    return 1
  fi
  workflow_id="$(jq -r --arg run "$run_id" \
    '.data.run // {} | if .__typename == "WorkflowRun" and ((.databaseId // "") | tostring) == $run then (.workflow.databaseId // "" | tostring) else "" end' \
    <"$gh_stdout")" || workflow_id=""
  if [[ ! "$workflow_id" =~ ^[0-9]+$ ]]; then
    workflow_id=""
    echo "::warning::run ${run_id} reported no workflow_id. ${consequence}"
    return 1
  fi
}
# shellcheck disable=SC2016 # `$url` is a GraphQL variable.
run_workflow_query='query($url: URI!) { run: resource(url: $url) { __typename ... on WorkflowRun { databaseId workflow { databaseId } } } }'

poll_sleep=0
poll_interval() {
  local interval="$1" polls="$2" remaining="$3" seed=0
  while [[ "$polls" -gt 0 && "$interval" -lt "$POLL_BACKOFF_CAP_SECONDS" ]]; do
    interval=$((interval * 2))
    polls=$((polls - 1))
  done
  if [[ "$interval" -gt "$POLL_BACKOFF_CAP_SECONDS" ]]; then
    interval="$POLL_BACKOFF_CAP_SECONDS"
  fi
  if [[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]{1,18}$ ]]; then
    seed=$((10#$GITHUB_RUN_ID))
  fi
  interval=$((interval + seed % (interval / 4 + 1)))
  if [[ "$interval" -gt "$remaining" ]]; then
    interval="$remaining"
  fi
  poll_sleep="$interval"
}

carry_forward_waited=0
carry_forward_wait_note=""

set_wait_note() {
  if [[ "$carry_forward_waited" -gt 0 ]]; then
    carry_forward_wait_note=" (waited ${carry_forward_waited}s of ${CARRY_FORWARD_WAIT_SECONDS}s on in-flight run(s): $(printf '%s' "$1" | tr ' ' '\n' | sort -un | tr '\n' ' ' | sed 's/ *$//'))"
  fi
}

in_flight_sibling_ids() {
  jq -r --argjson incomplete "$INCOMPLETE_RUN_STATUSES" --argjson self "$GITHUB_RUN_ID" \
    '[ .workflow_runs[]? | select(.status as $s | $incomplete | index($s)) | select((.id // $self) != $self) | .id ] | sort | join(" ")' \
    <"$1"
}

run_attempt_of() {
  jq -r --arg id "$1" 'first(.workflow_runs[]? | select((.id | tostring) == $id) | .run_attempt // 1) // ""' <"$2"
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

if [[ "$contract_only" == true && ("$yield_to_full_run" == true || "$CARRY_FORWARD_WAIT_SECONDS" -gt 0) ]]; then
  contract_started="$(date +%s)"
  # shellcheck disable=SC2310 # resolve_own_gate warns itself; its callers below fail closed.
  resolve_own_gate step 'The yield listing and the writer check fail closed on it.' || true
fi

if [[ "$contract_only" == true && "$yield_to_full_run" == true ]]; then
  echo "Contract-only event: yielding to any full run in flight on ${SHA}, else reading the ${STATUS_CONTEXT} status."
  yield_started="$(date +%s)"
  yield_writer_polls=0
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
fi

if [[ "$contract_only" == true ]]; then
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
fi

# Unquoted expansion word-splits on all of IFS (space, tab, newline), so a YAML
# block scalar spanning lines is parsed in full. `read` would stop at the first
# newline and silently skip every later lane.
# shellcheck disable=SC2206
results=($RESULTS)
if [[ ${#results[@]} -eq 0 ]]; then
  echo '::error::results is required.'
  exit 1
fi

lanes_state=success
lanes_description=""
lane_number=0
for r in "${results[@]}"; do
  lane_number=$((lane_number + 1))
  case "$r" in
    success) ;;
    skipped)
      if [[ "$TREAT_SKIPPED_AS" == fail ]]; then
        lanes_state=failure
      fi
      ;;
    *) lanes_state=failure ;;
  esac
  if [[ "$lanes_state" == failure ]]; then
    echo "A lane did not pass (result: $r)."
    lanes_description="lane ${lane_number} of ${#results[@]} did not pass (result: ${r})"
    break
  fi
done

if [[ "$lanes_state" == success ]]; then
  if [[ "$TREAT_SKIPPED_AS" == fail ]]; then
    lanes_description='All lanes passed.'
  else
    lanes_description='All lanes passed or were skipped.'
  fi
  echo "$lanes_description"
fi

if [[ "$same_repo" != true ]]; then
  echo "::notice::fork pull request: lane state is not recorded; every event runs the full workflow"
  if [[ "$lanes_state" == failure ]]; then
    exit 1
  fi
  exit 0
fi

# shellcheck disable=SC2310 # write_status prints its own error; the caller exits on it.
if ! write_status "$lanes_state" "$lanes_description"; then
  exit 1
fi

echo "Recorded ${STATUS_CONTEXT}=${lanes_state} on ${SHA}."

if [[ "$lanes_state" == failure ]]; then
  exit 1
fi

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

if [[ "$rerun_contract_only_siblings" == true ]]; then
  # shellcheck disable=SC2310 # errexit is off inside on purpose: the success is recorded, and a body jq cannot parse must not turn it red.
  rerun_failed_contract_only_siblings || true
fi
