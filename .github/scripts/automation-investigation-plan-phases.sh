#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?}"
issue_number="${ISSUE_NUMBER:-}"
command_label="${COMMAND_LABEL:-}"
stage_enabled="${STAGE_ENABLED:-}"
investigation_enabled="${INVESTIGATION_ENABLED:-}"
branch_prefix="${BRANCH_PREFIX:-investigation/item-}"

if [[ ! "$issue_number" =~ ^[1-9][0-9]*$ ]]; then
  echo "issue-number must be a positive integer." >&2
  exit 1
fi

enabled="false"
if [[ "$stage_enabled" == "true" || "$investigation_enabled" == "true" ]]; then
  enabled="true"
fi

run_explore="false"
run_research="false"
run_prune="false"
if [[ "$enabled" == "true" ]]; then
  case "$command_label" in
    needs-exploration) run_explore="true" ;;
    needs-research) run_research="true" ;;
    all)
      run_explore="true"
      run_research="true"
      ;;
    prune) run_prune="true" ;;
    *)
      echo "::error::Unsupported command-label for _commit-investigation: '${command_label}' (silent needs-prototype no-op is disabled; map to needs-exploration, needs-research, all, or prune)." >&2
      exit 1
      ;;
  esac
fi

{
  echo "enabled=$enabled"
  echo "investigation-branch=${branch_prefix}${issue_number}"
  echo "run-explore=$run_explore"
  echo "run-research=$run_research"
  echo "run-prune=$run_prune"
} >>"$GITHUB_OUTPUT"
