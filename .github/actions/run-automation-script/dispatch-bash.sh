#!/usr/bin/env bash
set -euo pipefail

: "${AUTOMATION_SCRIPT:?AUTOMATION_SCRIPT is required}"
here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

case "$AUTOMATION_SCRIPT" in
  agent-stage-export-patch.sh | \
    agent-stage-normalize-outputs.sh | \
    automation-investigation-plan-phases.sh | \
    automation-pr-diff-stage.sh | \
    automation-pr-switch-matrix.sh)
    exec bash "$here/../../scripts/$AUTOMATION_SCRIPT"
    ;;
  stage-workflow-payload:checks-outcome-payload | \
    stage-workflow-payload:work-push-payload | \
    stage-workflow-payload:investigation-push-payload | \
    stage-workflow-payload:simplify-gate-payload | \
    stage-workflow-payload:simplify-open-pr-payload | \
    stage-workflow-payload:simplify-eval-payload | \
    stage-workflow-payload:tidy-eval-payload | \
    stage-workflow-payload:unblock-stage-context | \
    stage-workflow-payload:diff-select-paths | \
    stage-workflow-payload:pr-partition-payload | \
    stage-workflow-payload:pr-overlap-payload | \
    stage-workflow-payload:standards-opt-in | \
    stage-workflow-payload:owner-threat-model | \
    stage-workflow-payload:pr-trusted-base | \
    stage-workflow-payload:dependabot-tier-payload | \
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
    bash "$here/../setup-pinned-node/ensure-node.sh"
    exec node "$here/../../scripts/stage-workflow-payload.mjs" "${AUTOMATION_SCRIPT#stage-workflow-payload:}"
    ;;
  *)
    echo "Unsupported automation shell script: $AUTOMATION_SCRIPT" >&2
    exit 1
    ;;
esac
