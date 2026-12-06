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

if [[ "$rerun_contract_only_siblings" == true ]]; then
  # shellcheck disable=SC2310 # errexit is off inside on purpose: the success is recorded, and a body jq cannot parse must not turn it red.
  rerun_failed_contract_only_siblings || true
fi
