#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

case "${DRAFT_POLICY:-}" in
  allow)
    exit 0
    ;;
  refuse) ;;
  *)
    echo "::error::draft policy: draft must be refuse or allow, got '${DRAFT_POLICY:-}'. Fix: set the \`draft\` input of this step to refuse or allow. Not a fix: removing this step."
    exit 1
    ;;
esac

if [[ "${EVENT_DRAFT:-}" != true ]]; then
  exit 0
fi

next_step=" If it is already ready and no newer run exists, convert it to a draft and mark it ready again."
not_a_fix="rerunning this check, because a rerun reuses this run's draft event, or changing the draft policy"
if [[ "${CONTRACT_ONLY:-}" == true ]]; then
  next_step=" If this check does not start again by itself after that, re-run it."
  not_a_fix="changing the draft policy"
  if ! live_draft="$(gh api "${PR_URL:?}" --jq .draft)"; then
    echo "::error::draft policy: GitHub did not return this pull request's draft state. Fix: re-run this job. If it fails again, give its token pull-requests: read. Not a fix: changing the draft policy."
    exit 1
  fi
  if [[ "$live_draft" == false ]]; then
    echo "Ready for review now; this run's payload predates ready_for_review."
    exit 0
  fi
fi

echo "::error::draft policy: this pull request is a draft, and this check refuses drafts. Fix: finish the work, then mark the pull request ready for review.${next_step} Not a fix: ${not_a_fix}."
exit 1
