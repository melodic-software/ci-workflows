#!/usr/bin/env bash
set -euo pipefail

if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  _merged_opts="$(node "$_here/../../scripts/merge-action-options.mts" --shell \
    --forbid 'token' \
    --map 'policy=BUMP_POLICY=.github/version-bump/policy.yaml' \
    --map 'standards-ref=STANDARDS_REF=main' \
    --map 'out=BUMP_OUT=.work/version-bump' \
    --map 'only=BUMP_ONLY=' \
    --map 'dry-run=BUMP_DRY_RUN=false' \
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
case "$BUMP_COMMAND" in
  prepare)
    : "${BUMP_POLICY:?}"
    args=(--policy "$BUMP_POLICY")
    args+=(--out "$BUMP_OUT" --only "${BUMP_ONLY:-}")
    if [[ "${BUMP_DRY_RUN:-false}" == true ]]; then args+=(--dry-run); fi
    python3 -B "$engine" prepare "${args[@]}"
    count=$(jq '[.bumps[] | select(.outcome == "prepared" or .outcome == "stale-pr")] | length' \
      "$BUMP_OUT/results.json")
    echo "prepared-count=$count" >>"$GITHUB_OUTPUT"
    ;;
  publish)
    : "${BUMP_APP_SLUG:?publish needs app-slug}"
    args=(--out "$BUMP_OUT" --app-slug "$BUMP_APP_SLUG")
    if [[ -n "${BUMP_MAX_PRS_PER_RUN:-}" ]]; then
      args+=(--max-prs-per-run "$BUMP_MAX_PRS_PER_RUN")
    fi
    if [[ -n "${BUMP_PR_DELAY_SECONDS:-}" ]]; then
      args+=(--pr-delay-seconds "$BUMP_PR_DELAY_SECONDS")
    fi
    python3 -B "$engine" publish "${args[@]}"
    ;;
  summary)
    python3 -B "$engine" summary --out "$BUMP_OUT"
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
