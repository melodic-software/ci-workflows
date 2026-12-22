# shellcheck shell=bash
# shellcheck disable=SC2034 # reserved_branch_result is read by the sourcing script (check-contract/run.sh).

check_reserved_branch_guard() {
  reserved_branch_result=skipped
  if [[ "${EVENT_NAME:-}" != pull_request && "${EVENT_NAME:-}" != pull_request_target ]]; then
    return 0
  fi

  local head_ref="${PR_HEAD_REF:-}"
  if [[ -z "${PR_HEAD_REF+x}" ]] && [[ -n "${GITHUB_EVENT_PATH:-}" && -f "${GITHUB_EVENT_PATH:-}" ]]; then
    head_ref="$(jq -r '.pull_request.head.ref // ""' "$GITHUB_EVENT_PATH" 2>/dev/null || true)"
  fi

  if [[ -z "$head_ref" ]]; then
    reserved_branch_result=fail
    echo '::error::check-contract: reserved-branch guard failed closed: pull request head branch ref is missing.'
    return 0
  fi

  local normalized="${head_ref#refs/heads/}"
  local lowered="${normalized,,}"
  if [[ "$lowered" == gh-readonly-queue || "$lowered" == gh-readonly-queue/* ]]; then
    reserved_branch_result=fail
    echo "::error::check-contract: pull requests from reserved merge-queue branch namespace 'gh-readonly-queue/' are disallowed (head.ref='$(escape_annotation "$head_ref")')."
    return 0
  fi

  reserved_branch_result=pass
}
