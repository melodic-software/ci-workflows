# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # Shared state variables and config are defined across run.sh and its sourced helpers.

own_gate_job=""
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
