#!/usr/bin/env bash
set -euo pipefail

: "${GITHUB_ACTION_PATH:?}" "${GITHUB_OUTPUT:?}" "${GITHUB_ENV:?}"

script_path="$GITHUB_ACTION_PATH/api-budget.bash"
rate_guard_path="$GITHUB_ACTION_PATH/rate-guard.mjs"
rate_limits_path="$GITHUB_ACTION_PATH/rate-limits.json"

{
  printf 'script-path=%s\n' "$script_path"
  printf 'rate-guard-path=%s\n' "$rate_guard_path"
  printf 'rate-limits-path=%s\n' "$rate_limits_path"
} >>"$GITHUB_OUTPUT"

printf 'API_BUDGET_SCRIPT=%s\n' "$script_path" >>"$GITHUB_ENV"
