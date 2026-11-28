#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

case "${DRAFT_POLICY:-}" in
  allow)
    exit 0
    ;;
  refuse) ;;
  *)
    echo "::error::ci-status: draft must be refuse or allow, got '${DRAFT_POLICY:-}'"
    exit 1
    ;;
esac

if [[ "${EVENT_DRAFT:-}" != true ]]; then
  exit 0
fi

if [[ "${CONTRACT_ONLY:-}" == true ]]; then
  live_draft="$(gh api "${PR_URL:?}" --jq .draft)"
  if [[ "$live_draft" == false ]]; then
    echo "Ready for review now; this run's payload predates ready_for_review."
    exit 0
  fi
fi

echo "::error::ci-status: draft pull request; mark it ready for review to pass"
exit 1
