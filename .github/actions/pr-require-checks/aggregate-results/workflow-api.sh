# shellcheck shell=bash
# shellcheck disable=SC2034,SC2154 # Shared state variables and config are defined across run.sh and its sourced helpers.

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

in_flight_sibling_ids() {
  jq -r --argjson incomplete "$INCOMPLETE_RUN_STATUSES" --argjson self "$GITHUB_RUN_ID" \
    '[ .workflow_runs[]? | select(.status as $s | $incomplete | index($s)) | select((.id // $self) != $self) | .id ] | sort | join(" ")' \
    <"$1"
}

run_attempt_of() {
  jq -r --arg id "$1" 'first(.workflow_runs[]? | select((.id | tostring) == $id) | .run_attempt // 1) // ""' <"$2"
}
