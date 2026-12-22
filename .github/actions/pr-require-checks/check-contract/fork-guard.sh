# shellcheck shell=bash
# shellcheck disable=SC2034 # fork_result is read by the sourcing script (check-contract/run.sh).

check_fork_pr_guard() {
  fork_result=skipped
  if [[ "${EVENT_NAME:-}" != pull_request && "${EVENT_NAME:-}" != pull_request_target ]]; then
    return 0
  fi
  if [[ "${ALLOW_FORKS:-false}" == true ]]; then
    return 0
  fi

  local head_id="${PR_HEAD_REPO_ID:-}"
  local head_name="${PR_HEAD_REPO_FULL_NAME:-}"
  local base_id="${PR_BASE_REPO_ID:-}"
  local base_name="${PR_BASE_REPO_FULL_NAME:-}"

  if [[ -z "${PR_HEAD_REPO_ID+x}" && -z "${PR_HEAD_REPO_FULL_NAME+x}" && -z "${PR_BASE_REPO_ID+x}" && -z "${PR_BASE_REPO_FULL_NAME+x}" ]] &&
    [[ -n "${GITHUB_EVENT_PATH:-}" && -f "${GITHUB_EVENT_PATH:-}" ]]; then
    head_id="$(jq -r 'if .pull_request.head.repo == null then "" else (.pull_request.head.repo.id // "" | tostring) end' "$GITHUB_EVENT_PATH" 2>/dev/null || true)"
    head_name="$(jq -r 'if .pull_request.head.repo == null then "" else (.pull_request.head.repo.full_name // "") end' "$GITHUB_EVENT_PATH" 2>/dev/null || true)"
    base_id="$(jq -r 'if .pull_request.base.repo == null then "" else (.pull_request.base.repo.id // "" | tostring) end' "$GITHUB_EVENT_PATH" 2>/dev/null || true)"
    base_name="$(jq -r 'if .pull_request.base.repo == null then "" else (.pull_request.base.repo.full_name // "") end' "$GITHUB_EVENT_PATH" 2>/dev/null || true)"
  fi

  if [[ -z "$head_id" || -z "$head_name" ]]; then
    fork_result=fail
    echo "::error::check-contract: cross-repo fork-PR guard failed closed: pull request head repository metadata is missing or deleted (head.repo is null); set allow-forks='true' to permit fork pull requests."
    return 0
  fi

  if [[ -z "$base_id" || -z "$base_name" ]]; then
    fork_result=fail
    echo "::error::check-contract: cross-repo fork-PR guard failed closed: pull request base repository metadata is missing; cannot verify same-repository origin."
    return 0
  fi

  local repo_pattern='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
  if [[ ! "$head_id" =~ ^[1-9][0-9]*$ || ! "$base_id" =~ ^[1-9][0-9]*$ ]] ||
    [[ ! "$head_name" =~ $repo_pattern || ! "$base_name" =~ $repo_pattern ]]; then
    fork_result=fail
    echo "::error::check-contract: cross-repo fork-PR guard failed closed: invalid repository metadata (head='$(escape_annotation "$head_name")' [id=$(escape_annotation "$head_id")], base='$(escape_annotation "$base_name")' [id=$(escape_annotation "$base_id")])."
    return 0
  fi

  if [[ "$head_id" != "$base_id" || "$head_name" != "$base_name" ]]; then
    fork_result=fail
    echo "::error::check-contract: cross-repo fork pull requests are disallowed by default (head='$(escape_annotation "$head_name")' [id=$(escape_annotation "$head_id")], base='$(escape_annotation "$base_name")' [id=$(escape_annotation "$base_id")]); set allow-forks='true' (or checks.prContract.allowForks=true in automation.json) to opt in."
    return 0
  fi

  fork_result=pass
}
