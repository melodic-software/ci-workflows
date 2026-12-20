#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

if [[ -n "${OPTIONS_JSON:-}" ]]; then
  if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
    echo '::error::options-json must be a JSON object'
    exit 1
  fi
  unknown_keys="$(jq -r 'keys - ["treat-skipped-as","contract-only","same-repo","status-context","carry-forward-wait-seconds","rerun-contract-only-siblings","rerun-wait-seconds","rerun-created-after","record-pending","yield-to-full-run","yield-wait-seconds","step-name","alias-jobs","rate-limit-wait-seconds","repository","sha"] | join(", ")' <<<"$OPTIONS_JSON")"
  if [[ -n "$unknown_keys" ]]; then
    echo "::error::options-json contains unsupported key(s): ${unknown_keys}"
    exit 1
  fi
  read_aggregate_option() {
    local key="$1" target="$2" val
    if jq -e --arg k "$key" 'has($k) and (.[$k] != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
      val="$(jq -r --arg k "$key" '.[$k] | tostring' <<<"$OPTIONS_JSON")"
      printf -v "$target" '%s' "$val"
    fi
  }
  read_aggregate_option treat-skipped-as TREAT_SKIPPED_AS
  read_aggregate_option contract-only CONTRACT_ONLY
  read_aggregate_option same-repo SAME_REPO
  read_aggregate_option status-context STATUS_CONTEXT
  read_aggregate_option carry-forward-wait-seconds CARRY_FORWARD_WAIT_SECONDS
  read_aggregate_option rerun-contract-only-siblings RERUN_CONTRACT_ONLY_SIBLINGS
  read_aggregate_option rerun-wait-seconds RERUN_WAIT_SECONDS
  read_aggregate_option rerun-created-after RERUN_CREATED_AFTER
  read_aggregate_option record-pending RECORD_PENDING
  read_aggregate_option yield-to-full-run YIELD_TO_FULL_RUN
  read_aggregate_option yield-wait-seconds YIELD_WAIT_SECONDS
  read_aggregate_option step-name STEP_NAME
  read_aggregate_option alias-jobs ALIAS_JOBS
  read_aggregate_option rate-limit-wait-seconds RATE_LIMIT_WAIT_SECONDS
  read_aggregate_option repository REPOSITORY
  read_aggregate_option sha SHA
fi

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
RATE_LIMIT_WAIT_SECONDS="${RATE_LIMIT_WAIT_SECONDS-60}"
POLL_BACKOFF_CAP_SECONDS=40
OWN_GATE_RETRY_DELAYS='1 2 4 8 15 30 30 30'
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

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.github/actions/pr-require-checks/gh-api.sh
source "$SCRIPT_DIR/../gh-api.sh"
# shellcheck source=.github/actions/pr-require-checks/aggregate-results/workflow-api.sh
source "$SCRIPT_DIR/workflow-api.sh"
# shellcheck source=.github/actions/pr-require-checks/aggregate-results/own-gate.sh
source "$SCRIPT_DIR/own-gate.sh"
# shellcheck source=.github/actions/pr-require-checks/aggregate-results/carry-forward.sh
source "$SCRIPT_DIR/carry-forward.sh"
# shellcheck source=.github/actions/pr-require-checks/aggregate-results/yield.sh
source "$SCRIPT_DIR/yield.sh"
# shellcheck source=.github/actions/pr-require-checks/aggregate-results/rerun-siblings.sh
source "$SCRIPT_DIR/rerun-siblings.sh"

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

alias_jobs_json="$(printf '%s' "${ALIAS_JOBS:-}" | jq -Rsc 'split("\n") | map(gsub("^[ \t\r]+|[ \t\r]+$"; "")) | map(select(length > 0))')"
if [[ "${RERUN_SIBLINGS_ONLY:-false}" == true ]]; then
  if [[ "$rerun_contract_only_siblings" == true ]]; then
    # shellcheck disable=SC2310 # errexit is off inside on purpose: the success is recorded, and a body jq cannot parse must not turn it red.
    rerun_failed_contract_only_siblings || true
  fi
  exit 0
fi
contract_started=""

if [[ "$contract_only" == true && ("$yield_to_full_run" == true || "$CARRY_FORWARD_WAIT_SECONDS" -gt 0) ]]; then
  contract_started="$(date +%s)"
  # shellcheck disable=SC2310 # resolve_own_gate warns itself; its callers below fail closed.
  resolve_own_gate step 'The yield listing and the writer check fail closed on it.' || true
fi

if [[ "$contract_only" == true && "$yield_to_full_run" == true ]]; then
  run_yield_to_full_run
fi

if [[ "$contract_only" == true ]]; then
  run_carry_forward
fi

results=()
read -r -d '' -a results <<<"$RESULTS" || true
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

if [[ "$rerun_contract_only_siblings" == true ]]; then
  if [[ "${RERUN_SIBLINGS_DEFER:-false}" == true ]]; then
    if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
      echo 'should-rerun=true' >>"$GITHUB_OUTPUT"
    fi
  else
    # shellcheck disable=SC2310 # errexit is off inside on purpose: the success is recorded, and a body jq cannot parse must not turn it red.
    rerun_failed_contract_only_siblings || true
  fi
fi
