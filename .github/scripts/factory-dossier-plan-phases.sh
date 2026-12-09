#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_OUTPUT:?}"
issue_number="${ISSUE_NUMBER:-}"
command_label="${COMMAND_LABEL:-}"
stage_enabled="${STAGE_ENABLED:-}"
dossier_enabled="${DOSSIER_ENABLED:-}"
branch_prefix="${BRANCH_PREFIX:-}"

if [[ ! "$issue_number" =~ ^[1-9][0-9]*$ ]]; then
  echo "issue-number must be a positive integer." >&2
  exit 1
fi

enabled="false"
if [[ "$stage_enabled" == "true" || "$dossier_enabled" == "true" ]]; then
  enabled="true"
fi

run_explore="false"
run_research="false"
run_prune="false"
if [[ "$enabled" == "true" ]]; then
  case "$command_label" in
    needs-exploration) run_explore="true" ;;
    needs-research) run_research="true" ;;
    all | needs-prototype)
      run_explore="true"
      run_research="true"
      ;;
    prune) run_prune="true" ;;
    *)
      echo "Unsupported command-label: $command_label" >&2
      exit 1
      ;;
  esac
fi

{
  echo "enabled=$enabled"
  echo "dossier-branch=${branch_prefix}${issue_number}"
  echo "run-explore=$run_explore"
  echo "run-research=$run_research"
  echo "run-prune=$run_prune"
} >>"$GITHUB_OUTPUT"
