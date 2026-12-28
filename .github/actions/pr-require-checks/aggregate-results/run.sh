#!/usr/bin/env bash
set -euo pipefail

supported_keys='["treat-skipped-as","contract-only","same-repo","status-context","carry-forward-wait-seconds","rerun-contract-only-siblings","rerun-wait-seconds","rerun-created-after","record-pending","yield-to-full-run","yield-wait-seconds","step-name","alias-jobs","rate-limit-wait-seconds","repository","sha"]'

reject_input() {
  local problem="$1" fix="$2"
  echo "::error::CI Status: in the ci-status job's aggregation inputs, ${problem}. Fix: ${fix}. Not a fix: removing this step."
  exit 1
}

if [[ -n "${OPTIONS_JSON:-}" ]]; then
  if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
    reject_input 'options-json must be a JSON object' 'correct its JSON syntax'
  fi
  unknown_keys="$(jq -r --argjson supported "$supported_keys" 'keys - $supported | join(", ")' <<<"$OPTIONS_JSON")"
  if [[ -n "$unknown_keys" ]]; then
    reject_input "options-json contains unsupported key(s): ${unknown_keys}" 'remove those keys; treat-skipped-as is the only option still in use'
  fi
  read_aggregate_option() {
    local key="$1" target="$2" val
    if jq -e --arg k "$key" 'has($k) and (.[$k] != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
      val="$(jq -r --arg k "$key" '.[$k] | tostring' <<<"$OPTIONS_JSON")"
      printf -v "$target" '%s' "$val"
    fi
  }
  read_aggregate_option treat-skipped-as TREAT_SKIPPED_AS
  read_aggregate_option record-pending RECORD_PENDING
fi

: "${TREAT_SKIPPED_AS:?TREAT_SKIPPED_AS is required}"
RESULTS="${RESULTS:-}"
RECORD_PENDING="${RECORD_PENDING:-false}"

case "$TREAT_SKIPPED_AS" in
  pass | fail) ;;
  *)
    reject_input "treat-skipped-as must be 'pass' or 'fail', got: ${TREAT_SKIPPED_AS}" 'set it to pass or fail'
    ;;
esac

case "$RECORD_PENDING" in
  true)
    echo '::notice::record-pending is retired; standalone PR Check Contract replaces ci-lanes carry-forward.'
    exit 0
    ;;
  false | '') ;;
  *)
    reject_input "record-pending must be 'true' or 'false', got: ${RECORD_PENDING}" 'remove this retired option'
    ;;
esac

lanes=()
read -r -d '' -a lanes <<<"$RESULTS" || true
if [[ ${#lanes[@]} -eq 0 ]]; then
  reject_input 'results is empty, so no job was checked' "list every job to check in the ci-status job's \`needs\` and pass \`results: \${{ toJSON(needs) }}\`"
fi

declare -A lanes_by_outcome=()
lane_number=0
not_passed_count=0
for lane in "${lanes[@]}"; do
  lane_number=$((lane_number + 1))
  name="job ${lane_number} of ${#lanes[@]}"
  outcome="$lane"
  if [[ "$lane" == ?*=* ]]; then
    name="${lane%%=*}"
    outcome="${lane#*=}"
  fi
  if [[ "$outcome" == success || ("$outcome" == skipped && "$TREAT_SKIPPED_AS" == pass) ]]; then
    continue
  fi
  not_passed_count=$((not_passed_count + 1))
  case "$outcome" in
    failure | cancelled | skipped) ;;
    *)
      name+=" (${outcome})"
      outcome=unknown
      ;;
  esac
  lanes_by_outcome[$outcome]+="${lanes_by_outcome[$outcome]:+, }${name}"
done

add_guidance() {
  local outcome="$1" label="$2" guidance="$3"
  if [[ -n "${lanes_by_outcome[$outcome]:-}" ]]; then
    message+="%0A${label}: ${lanes_by_outcome[$outcome]//'%'/%25}. ${guidance}"
  fi
}

if ((not_passed_count > 0)); then
  rule='every job must succeed'
  if [[ "$TREAT_SKIPPED_AS" == pass ]]; then
    rule='every job must succeed or be skipped'
  fi
  run_url="${GITHUB_SERVER_URL:?}/${GITHUB_REPOSITORY:?}/actions/runs/${GITHUB_RUN_ID:?}/attempts/${GITHUB_RUN_ATTEMPT:?}"
  message="CI Status: ${not_passed_count} of ${#lanes[@]} jobs did not pass. Rule: ${rule}. Logs: ${run_url}"
  add_guidance failure 'Failed' "Fix: open the job's log and correct the cause of the error it reports."
  add_guidance cancelled 'Cancelled' "The job ran past its timeout-minutes, or its run was stopped. Fix: if it timed out, correct what made it slow or hang. If a newer run replaced this one, read that run. If a person stopped it, run it again once."
  skipped_guidance="The job's \`if:\` was false, or another job that it needs did not succeed. Fix: correct that condition or that other job, so that the skipped job runs."
  if [[ "${DRAFT_REFUSED:-false}" == true ]]; then
    skipped_guidance="A refused draft can skip jobs. Fix: finish the work, then mark the pull request ready for review, which starts a new run. If that run skips the job too, correct the job's \`if:\` or the other job that it needs."
  fi
  add_guidance skipped 'Skipped but required' "$skipped_guidance"
  add_guidance unknown 'Not a job result' "Fix: pass \`results: \${{ toJSON(needs) }}\` in the ci-status job."
  message+="%0ANot a fix: re-running until it passes, blindly raising a timeout without checking for a hang or regression, removing or skipping a job, or making it advisory."
  echo "::error::${message}"
  exit 1
fi

if [[ "$TREAT_SKIPPED_AS" == fail ]]; then
  echo 'All jobs passed.'
else
  echo 'All jobs passed or were skipped.'
fi
