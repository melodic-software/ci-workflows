#!/usr/bin/env bash
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GITHUB_ENV=/dev/null GITHUB_OUTPUT=/dev/null GITHUB_PATH=/dev/null GITHUB_STEP_SUMMARY=/dev/null
unset STANDARDS_DIR
[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0
[[ "${GITHUB_ACTIONS:-}" == true ]] || exec "$@"
run_without_workflow_commands() {
  local resume_token status
  resume_token="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  printf '::stop-commands::%s\n' "$resume_token"
  "$@" 2>&1
  status=$?
  printf '\n::%s::\n' "$resume_token"
  return "$status"
}
run_without_workflow_commands "$@"
