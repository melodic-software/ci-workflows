#!/usr/bin/env bash
set -euo pipefail

: "${AUTOMATION_SCRIPT:?AUTOMATION_SCRIPT is required}"
here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

case "$AUTOMATION_SCRIPT" in
  agent-stage-apply-prior-patch.sh | \
    agent-stage-describe-shared-files.sh | \
    agent-stage-empty-workspace.sh | \
    agent-stage-exclude-context.sh | \
    agent-stage-export-patch.sh | \
    agent-stage-normalize-outputs.sh | \
    agent-stage-remove-unignored-setup-outputs.sh | \
    automation-investigation-plan-phases.sh | \
    automation-pr-diff-stage.sh | \
    automation-pr-switch-matrix.sh)
    exec bash "$here/../../scripts/$AUTOMATION_SCRIPT"
    ;;
  stage-workflow-payload:checks-outcome-payload | \
    stage-workflow-payload:work-push-payload | \
    stage-workflow-payload:investigation-push-payload | \
    stage-workflow-payload:simplify-eval-payload | \
    stage-workflow-payload:tidy-eval-payload | \
    stage-workflow-payload:unblock-stage-context | \
    stage-workflow-payload:diff-select-paths | \
    stage-workflow-payload:pr-partition-payload | \
    stage-workflow-payload:owner-threat-model | \
    stage-workflow-payload:review-prompts | \
    stage-workflow-payload:dependabot-tier-payload | \
    stage-workflow-payload:security-coverage | \
    stage-workflow-payload:pr-plan-stages | \
    stage-workflow-payload:pr-reduce-payload | \
    stage-workflow-payload:pr-verdict-comment-payload | \
    stage-workflow-payload:arch-context-payload | \
    stage-workflow-payload:arch-filter-payload | \
    stage-workflow-payload:mutation-resolve-payload | \
    stage-workflow-payload:mutation-partition-payload | \
    stage-workflow-payload:mutation-exec-payload | \
    stage-workflow-payload:mutation-triage-payload | \
    stage-workflow-payload:mutation-merge-payload)
    exec node "$here/../../scripts/stage-workflow-payload.mjs" "${AUTOMATION_SCRIPT#stage-workflow-payload:}"
    ;;
  *)
    echo "Unsupported automation shell script: $AUTOMATION_SCRIPT" >&2
    exit 1
    ;;
esac
