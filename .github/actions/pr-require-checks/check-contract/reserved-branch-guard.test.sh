#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

failures=0
log_file="$temporary_directory/log"
output_file="$temporary_directory/github-output"
summary_file="$temporary_directory/step-summary"
gh_log="$temporary_directory/gh-calls.log"
fixtures="$temporary_directory/fixtures"
shim_directory="$temporary_directory/bin"
mkdir -p "$fixtures" "$shim_directory"

repository=melodic-software/ci-workflows
base_repo_id=1001
pr_number=7
pull_key="POST_graphql"
queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"

cat >"$shim_directory/gh" <<'SHIM'
#!/usr/bin/env bash
set -uo pipefail
printf '%s\n' "$*" >>"$GH_LOG"
cat "$FIXTURES/POST_graphql.body"
SHIM
chmod +x "$shim_directory/gh"

conforming_body=$'## Summary\n\nChange.\n\n## Fix\n\nFix.\n\n## Related\n\nNo linked issue\n\n## Verification\n\nVerified.\n'

set_pull_fixture() {
  local queue_json="${1:-null}"
  jq -n \
    --arg title 'feat: valid change' \
    --arg body "$conforming_body" \
    --argjson queue "$queue_json" \
    '{data: {repository: {
      pullRequest: {
        title: $title, body: $body,
        author: {__typename: "User", login: "octocat"},
        labels: {totalCount: 0, nodes: []},
        comments: {totalCount: 0, nodes: []}
      },
      pullRequestTemplates: [],
      mergeQueue: $queue
    }}}' >"$fixtures/${pull_key}.body"
}

fail_case() {
  printf 'FAIL: %s\n' "$1" >&2
  shift
  for f in "$@"; do
    [[ -f "$f" ]] && cat "$f" >&2
  done
  failures=$((failures + 1))
}

run_case() {
  local expected_status="$1"
  shift
  : >"$log_file"
  : >"$output_file"
  : >"$summary_file"
  : >"$gh_log"
  local actual_status=0
  set +e
  env -i \
    PATH="$shim_directory:$PATH" \
    FIXTURES="$fixtures" \
    GH_LOG="$gh_log" \
    GITHUB_OUTPUT="$output_file" \
    GITHUB_STEP_SUMMARY="$summary_file" \
    GH_TOKEN=test-token \
    REPOSITORY="$repository" \
    PR_NUMBER="$pr_number" \
    EVENT_NAME=pull_request \
    PR_HEAD_REPO_ID="$base_repo_id" \
    PR_HEAD_REPO_FULL_NAME="$repository" \
    PR_BASE_REPO_ID="$base_repo_id" \
    PR_BASE_REPO_FULL_NAME="$repository" \
    TYPES=feat \
    GH_API_RETRY_BASE_SECONDS=0 \
    "$@" \
    bash "$script_directory/run.sh" >"$log_file" 2>&1
  actual_status=$?
  set -e
  if [[ "$actual_status" -ne "$expected_status" ]]; then
    fail_case "expected exit $expected_status, got $actual_status" "$log_file"
  fi
}

expect_output() {
  grep -qxF -- "$1" "$output_file" || fail_case "expected output '$1'" "$output_file" "$log_file"
}

expect_log() {
  grep -qF -- "$1" "$log_file" || fail_case "expected log to contain '$1'" "$log_file"
}

expect_no_gh_calls() {
  [[ ! -s "$gh_log" ]] || fail_case 'expected zero gh API calls' "$gh_log"
}

set_pull_fixture

echo 'case: normal branch passes reserved-branch guard'
run_case 0 PR_HEAD_REF='feat/legit-change'
expect_output 'reserved-branch=pass'
grep -qxF -- "| Reserved Branch Guard | \`pass\` |" "$summary_file" || fail_case 'missing summary row' "$summary_file"

echo 'case: gh-readonly-queue/main/pr-* head branch is rejected before any API call'
run_case 1 PR_HEAD_REF='gh-readonly-queue/main/pr-42-deadbeef'
expect_output 'reserved-branch=fail'
expect_log "reserved merge-queue branch namespace 'gh-readonly-queue/'"
expect_no_gh_calls

echo 'case: uppercase GH-READONLY-QUEUE/ and refs/heads/ prefix are rejected'
run_case 1 PR_HEAD_REF='GH-READONLY-QUEUE/main/pr-1'
expect_output 'reserved-branch=fail'
expect_no_gh_calls

run_case 1 PR_HEAD_REF='refs/heads/gh-readonly-queue/main/pr-1'
expect_output 'reserved-branch=fail'
expect_no_gh_calls

echo 'case: allow-forks=true does NOT bypass reserved-branch guard'
run_case 1 ALLOW_FORKS=true PR_HEAD_REF='gh-readonly-queue/main/pr-99'
expect_output 'fork=skipped'
expect_output 'reserved-branch=fail'
expect_no_gh_calls

echo 'case: missing PR_HEAD_REF fails closed on pull_request'
run_case 1 PR_HEAD_REF=''
expect_output 'reserved-branch=fail'
expect_log 'pull request head branch ref is missing'
expect_no_gh_calls

echo 'case: GITHUB_EVENT_PATH fallback rejects gh-readonly-queue/ head.ref'
event_file="$temporary_directory/event.json"
jq -n --arg head "$repository" --argjson id "$base_repo_id" \
  '{pull_request: {head: {ref: "gh-readonly-queue/main/pr-evil", repo: {id: $id, full_name: $head}}, base: {repo: {id: $id, full_name: $head}}}}' >"$event_file"
run_case 1 GITHUB_EVENT_PATH="$event_file"
expect_output 'reserved-branch=fail'
expect_no_gh_calls

echo 'case: merge_group event on gh-readonly-queue/main/pr-* passes cleanly'
queue_json="$(jq -n --argjson number "$pr_number" '{entries: {totalCount: 1, nodes: [{position: 1, pullRequest: {number: $number, title: "feat: valid change", labels: {totalCount: 0, nodes: []}}}]}}')"
set_pull_fixture "$queue_json"
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_output 'reserved-branch=skipped'
expect_output 'title=pass'

if [[ "$failures" -gt 0 ]]; then
  echo "$failures reserved-branch-guard test(s) failed."
  exit 1
fi
echo 'All check-contract reserved-branch-guard tests passed.'
