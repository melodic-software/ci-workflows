#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  _merged_opts="$(node "$_here/../../scripts/merge-action-options.mts" --shell \
    --forbid 'token' \
    --map 'policy=BUMP_POLICY=.github/version-bump/policy.yaml' \
    --map 'standards-ref=STANDARDS_REF=main' \
    --map 'out=BUMP_OUT=.work/version-bump' \
    --map 'only=BUMP_ONLY=' \
    --map 'dry-run=BUMP_DRY_RUN=false' \
    --map 'batch=BUMP_BATCH=' \
    --map 'app-slug=BUMP_APP_SLUG=' \
    --map 'pr-number=BUMP_PR_NUMBER=' \
    --map 'max-prs-per-run=BUMP_MAX_PRS_PER_RUN=0' \
    --map 'pr-delay-seconds=BUMP_PR_DELAY_SECONDS=0')"
  eval "$_merged_opts"
fi

: "${BUMP_COMMAND:?}"
: "${BUMP_OUT:?}"
: "${GITHUB_OUTPUT:?}"
: "${GITHUB_ACTION_PATH:?}"

engine="$GITHUB_ACTION_PATH/bump.py"

count_waiting() {
  jq '[.bumps[] | select(.outcome == "prepared" or .outcome == "stale-pr")] | length' \
    "$BUMP_OUT/results.json"
}

list_outside_line() {
  jq -c '.policy as $policy | [.tools[] | select(.outsideLinePastCooldown)
    | {tool, group, file, policy: $policy, current, outsideLinePastCooldown}]' "$BUMP_OUT/results.json"
}

list_unfinished_groups() {
  jq -c '[.tools[] | select(.outcome == "failed" or .outcome == "deferred") | .group] | unique' \
    "$BUMP_OUT/results.json"
}

set_publish_args() {
  : "${BUMP_APP_SLUG:?publish needs app-slug}"
  publish_args=(--out "$BUMP_OUT" --app-slug "$BUMP_APP_SLUG")
  if [[ -n "${BUMP_MAX_PRS_PER_RUN:-}" ]]; then
    publish_args+=(--max-prs-per-run "$BUMP_MAX_PRS_PER_RUN")
  fi
  if [[ -n "${BUMP_PR_DELAY_SECONDS:-}" ]]; then
    publish_args+=(--pr-delay-seconds "$BUMP_PR_DELAY_SECONDS")
  fi
}

finish() {
  local waiting publish_status=0 summary_status=0
  if [[ ! -f "$BUMP_OUT/results.json" ]]; then
    echo "::error::prepare did not write $BUMP_OUT/results.json, so there is nothing to publish or report." >&2
    return 1
  fi
  echo "results=$BUMP_OUT/results.json" >>"$GITHUB_OUTPUT"
  if [[ -n "${BUMP_APP_SLUG:-}" ]]; then
    set_publish_args
    python3 -B "$engine" publish "${publish_args[@]}" || publish_status=$?
  else
    waiting=$(count_waiting)
    if [[ "$waiting" != 0 ]]; then
      echo "::error::$waiting bump(s) wait to be published, but finish got no app-slug: mint an App token and pass both." >&2
      publish_status=1
    fi
  fi
  python3 -B "$engine" summary --out "$BUMP_OUT" || summary_status=$?
  return "$((publish_status ? publish_status : summary_status))"
}

case "$BUMP_COMMAND" in
  prepare)
    : "${BUMP_POLICY:?}"
    args=(--policy "$BUMP_POLICY")
    args+=(--out "$BUMP_OUT" --only "${BUMP_ONLY:-}")
    if [[ "${BUMP_DRY_RUN:-false}" == true ]]; then args+=(--dry-run); fi
    if [[ -n "${BUMP_BATCH:-}" ]]; then args+=(--batch "$BUMP_BATCH"); fi
    python3 -B "$engine" prepare "${args[@]}"
    count=$(count_waiting)
    outside_line=$(list_outside_line)
    unfinished_groups=$(list_unfinished_groups)
    {
      echo "prepared-count=$count"
      echo "outside-line=$outside_line"
      echo "unfinished-groups=$unfinished_groups"
    } >>"$GITHUB_OUTPUT"
    ;;
  publish)
    set_publish_args
    python3 -B "$engine" publish "${publish_args[@]}"
    ;;
  summary)
    python3 -B "$engine" summary --out "$BUMP_OUT"
    ;;
  finish)
    finish
    ;;
  arm)
    : "${BUMP_PR_NUMBER:?arm needs pr-number}"
    : "${BUMP_APP_SLUG:?arm needs app-slug}"
    python3 -B "$engine" arm --pr "$BUMP_PR_NUMBER" --app-slug "$BUMP_APP_SLUG"
    ;;
  *)
    echo "::error::unknown command: $BUMP_COMMAND" >&2
    exit 2
    ;;
esac
