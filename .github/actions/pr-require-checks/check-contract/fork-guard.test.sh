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
calls="$temporary_directory/calls"
shim_directory="$temporary_directory/bin"
mkdir -p "$fixtures" "$calls" "$shim_directory"

repository=melodic-software/ci-workflows
base_repo_id=1001
fork_repo=external-contributor/ci-workflows
fork_repo_id=2002
pr_number=7
pull_key="POST_graphql"
queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"

cat >"$shim_directory/gh" <<'SHIM'
#!/usr/bin/env bash
set -uo pipefail

printf '%s\n' "$*" >>"$GH_LOG"

method=GET
path=""
seen_api=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    api)
      seen_api=true
      shift
      ;;
    -X)
      method="$2"
      shift 2
      ;;
    -i | --include)
      shift
      ;;
    -f | -F)
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      if [[ "$seen_api" == true && -z "$path" ]]; then
        path="$1"
      fi
      shift
      ;;
  esac
done

path="${path%%\?*}"
key="${method}_${path//\//_}"
if [[ -f "$GH_FIXTURES/${key}.json" ]]; then
  cat "$GH_FIXTURES/${key}.json"
else
  echo '{}'
fi
SHIM
chmod +x "$shim_directory/gh"

conforming_body=$'Closes #42\n\n## Summary\n\nAdds the fork guard.\n\n## Fix\n\nRejects cross-repo forks by default.\n\n## Verification\n\nUnit tests pass.\n\n## Related\n\nRefs: #1\n'

set_pull_fixture() {
  local title="$1" body="$2" labels="$3" queue_json="${4:-}"
  if [[ -n "$queue_json" ]]; then
    jq -n \
      --arg title "$title" \
      --arg body "$body" \
      --arg labels "$labels" \
      --argjson queue "$queue_json" \
      '{
        data: {
          repository: {
            pullRequest: {
              title: $title,
              body: $body,
              author: {__typename: "User", login: "someone"},
              labels: ($labels | if . == "" then [] else split(",") end | {totalCount: length, nodes: map({name: .})}),
              comments: {totalCount: 0, nodes: []}
            },
            pullRequestTemplates: [],
            mergeQueue: $queue
          }
        }
      }' >"$fixtures/${pull_key}.json"
  else
    jq -n \
      --arg title "$title" \
      --arg body "$body" \
      --arg labels "$labels" \
      '{
        data: {
          repository: {
            pullRequest: {
              title: $title,
              body: $body,
              author: {__typename: "User", login: "someone"},
              labels: ($labels | if . == "" then [] else split(",") end | {totalCount: length, nodes: map({name: .})}),
              comments: {totalCount: 0, nodes: []}
            },
            pullRequestTemplates: []
          }
        }
      }' >"$fixtures/${pull_key}.json"
  fi
}

fail_case() {
  echo "FAIL: $1"
  shift
  [[ $# -eq 0 ]] || cat -- "$@"
  failures=$((failures + 1))
}

run_case() {
  local expected_status="$1"
  shift
  local actual_status
  : >"$gh_log"
  : >"$output_file"
  : >"$summary_file"
  rm -rf -- "$calls"
  mkdir -p "$calls"
  set +e
  env -u PR_HEAD_REPO_ID -u PR_HEAD_REPO_FULL_NAME -u PR_BASE_REPO_ID -u PR_BASE_REPO_FULL_NAME -u GITHUB_EVENT_PATH -u ALLOW_FORKS -u OPTIONS_JSON \
    PATH="$shim_directory:$PATH" \
    GH_LOG="$gh_log" \
    GH_FIXTURES="$fixtures" \
    GH_CALLS="$calls" \
    GH_TOKEN=fixture-token \
    GITHUB_OUTPUT="$output_file" \
    GITHUB_STEP_SUMMARY="$summary_file" \
    REPOSITORY="$repository" \
    PR_NUMBER="$pr_number" \
    EVENT_NAME=pull_request \
    TYPES='build,chore,ci,docs,feat,fix,perf,refactor,revert,security,style,test' \
    REQUIRE_SCOPE=false \
    DO_NOT_MERGE_LABEL=do-not-merge \
    ENFORCE_HOLD_LABEL=false \
    HOLD_LABEL=needs-human \
    EXEMPT_AUTHORS='' \
    LINKAGE_LABEL=needs-issue-linkage \
    LINKAGE_MODE=advisory \
    ISSUE_REF_PATTERN='' \
    GH_API_RETRY_BASE_SECONDS=0 \
    PR_HEAD_REF='feat/same-repo' \
    "$@" \
    bash "$script_directory/run.sh" >"$log_file" 2>&1
  actual_status=$?
  set -e
  if [[ "$actual_status" -ne "$expected_status" ]]; then
    fail_case "expected exit $expected_status, got $actual_status" "$log_file"
  fi
}

expect_output() {
  if ! grep -qxF -- "$1" "$output_file"; then
    fail_case "expected output '$1', got:" "$output_file" "$log_file"
  fi
}

expect_log() {
  if ! grep -qF -- "$1" "$log_file"; then
    fail_case "expected log to contain '$1', got:" "$log_file"
  fi
}

expect_no_gh_calls_at_all() {
  if [[ -s "$gh_log" ]]; then
    fail_case 'expected NO gh calls at all, got:' "$gh_log"
  fi
}

expect_graphql_call() {
  if ! grep -qF -- '-X POST graphql ' "$gh_log"; then
    fail_case 'expected GraphQL API call, got:' "$gh_log"
  fi
}

set_pull_fixture 'feat: same-repo change' "$conforming_body" ''

echo 'case: same-repo pull_request passes when allow-forks is default false'
run_case 0 \
  PR_HEAD_REPO_ID="$base_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$repository" \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=pass'
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=pass'
expect_output 'hold=skipped'
expect_graphql_call
if ! grep -qxF -- "| Fork PR Guard | \`pass\` |" "$summary_file"; then
  fail_case 'missing Fork PR Guard pass row in step summary' "$summary_file"
fi

echo 'case: same-repo pull_request still enforces existing contract checks (title, do-not-merge, hold)'
set_pull_fixture 'wip: bad title' "$conforming_body" 'do-not-merge,needs-human'
run_case 1 \
  ENFORCE_HOLD_LABEL=true \
  PR_HEAD_REPO_ID="$base_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$repository" \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=pass'
expect_output 'title=fail'
expect_output 'do-not-merge=fail'
expect_output 'hold=fail'
expect_graphql_call

set_pull_fixture 'feat: fork change' "$conforming_body" ''

echo 'case: fork PR with different head.repo.id and head.repo.full_name fails closed when allow-forks=false'
run_case 1 \
  ALLOW_FORKS=false \
  PR_HEAD_REPO_ID="$fork_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$fork_repo" \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=fail'
expect_output 'title=skipped'
expect_output 'do-not-merge=skipped'
expect_output 'linkage=skipped'
expect_output 'hold=skipped'
expect_log '::error::check-contract: cross-repo fork pull requests are disallowed by default'
expect_log "head='${fork_repo}' [id=${fork_repo_id}]"
expect_log "base='${repository}' [id=${base_repo_id}]"
expect_no_gh_calls_at_all
if ! grep -qxF -- "| Fork PR Guard | \`fail\` |" "$summary_file"; then
  fail_case 'missing Fork PR Guard fail row in step summary' "$summary_file"
fi

echo 'case: fork PR with different head.repo.id only fails closed'
run_case 1 \
  PR_HEAD_REPO_ID="$fork_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$repository" \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork pull requests are disallowed by default'
expect_no_gh_calls_at_all

echo 'case: fork PR with different head.repo.full_name only fails closed'
run_case 1 \
  PR_HEAD_REPO_ID="$base_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$fork_repo" \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork pull requests are disallowed by default'
expect_no_gh_calls_at_all

echo 'case: deleted or null head.repo (empty env values) fails closed when allow-forks=false'
run_case 1 \
  PR_HEAD_REPO_ID='' \
  PR_HEAD_REPO_FULL_NAME='' \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork-PR guard failed closed: pull request head repository metadata is missing or deleted (head.repo is null)'
expect_no_gh_calls_at_all

echo 'case: literal null head.repo strings fail closed'
run_case 1 \
  PR_HEAD_REPO_ID='null' \
  PR_HEAD_REPO_FULL_NAME='null' \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork-PR guard failed closed: invalid repository metadata'
expect_no_gh_calls_at_all

echo 'case: missing base.repo metadata fails closed'
run_case 1 \
  PR_HEAD_REPO_ID="$base_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$repository" \
  PR_BASE_REPO_ID='' \
  PR_BASE_REPO_FULL_NAME=''
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork-PR guard failed closed: pull request base repository metadata is missing'
expect_no_gh_calls_at_all

echo 'case: missing all repository metadata on pull_request event fails closed'
run_case 1
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork-PR guard failed closed: pull request head repository metadata is missing or deleted (head.repo is null)'
expect_no_gh_calls_at_all

echo 'case: GITHUB_EVENT_PATH fallback passes on same-repo PR and fails closed on fork or null head.repo'
event_same="$temporary_directory/event-same.json"
jq -n --arg repo "$repository" --argjson id "$base_repo_id" \
  '{pull_request: {head: {repo: {id: $id, full_name: $repo}}, base: {repo: {id: $id, full_name: $repo}}}}' >"$event_same"
run_case 0 GITHUB_EVENT_PATH="$event_same"
expect_output 'fork=pass'
expect_output 'title=pass'
expect_graphql_call

event_fork="$temporary_directory/event-fork.json"
jq -n --arg head "$fork_repo" --argjson head_id "$fork_repo_id" --arg base "$repository" --argjson base_id "$base_repo_id" \
  '{pull_request: {head: {repo: {id: $head_id, full_name: $head}}, base: {repo: {id: $base_id, full_name: $base}}}}' >"$event_fork"
run_case 1 GITHUB_EVENT_PATH="$event_fork"
expect_output 'fork=fail'
expect_log '::error::check-contract: cross-repo fork pull requests are disallowed by default'
expect_no_gh_calls_at_all

event_null_head="$temporary_directory/event-null-head.json"
jq -n --arg base "$repository" --argjson base_id "$base_repo_id" \
  '{pull_request: {head: {repo: null}, base: {repo: {id: $base_id, full_name: $base}}}}' >"$event_null_head"
run_case 1 GITHUB_EVENT_PATH="$event_null_head"
expect_output 'fork=fail'
expect_log 'head.repo is null'
expect_no_gh_calls_at_all

echo 'case: explicit empty PR_HEAD_REPO_* is never masked by GITHUB_EVENT_PATH'
run_case 1 \
  GITHUB_EVENT_PATH="$event_same" \
  PR_HEAD_REPO_ID='' \
  PR_HEAD_REPO_FULL_NAME='' \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=fail'
expect_log 'head.repo is null'
expect_no_gh_calls_at_all

echo 'case: attacker-controlled repository metadata is escaped in error annotations'
run_case 1 \
  PR_HEAD_REPO_ID="$fork_repo_id" \
  PR_HEAD_REPO_FULL_NAME=$'evil/100%\n::warning::injected' \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=fail'
expect_log 'evil/100%25%0A::warning::injected'
expect_no_gh_calls_at_all

echo 'case: pull_request_target event also enforces the fork guard'
run_case 1 \
  EVENT_NAME=pull_request_target \
  PR_HEAD_REPO_ID="$fork_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$fork_repo" \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=fail'
expect_no_gh_calls_at_all

echo 'case: fork PR passes when allow-forks=true'
run_case 0 \
  ALLOW_FORKS=true \
  PR_HEAD_REPO_ID="$fork_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$fork_repo" \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=skipped'
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=pass'
expect_graphql_call

echo 'case: fork PR passes when allow-forks is enabled via OPTIONS_JSON'
run_case 0 \
  OPTIONS_JSON='{"allow-forks":true}' \
  PR_HEAD_REPO_ID="$fork_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$fork_repo" \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=skipped'
expect_output 'title=pass'
expect_graphql_call

echo 'case: deleted head.repo passes when allow-forks=true'
run_case 0 \
  ALLOW_FORKS=true \
  PR_HEAD_REPO_ID='' \
  PR_HEAD_REPO_FULL_NAME='' \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_output 'fork=skipped'
expect_output 'title=pass'
expect_graphql_call

echo 'case: invalid allow-forks value fails closed before any API call'
run_case 1 \
  ALLOW_FORKS=True \
  PR_HEAD_REPO_ID="$base_repo_id" \
  PR_HEAD_REPO_FULL_NAME="$repository" \
  PR_BASE_REPO_ID="$base_repo_id" \
  PR_BASE_REPO_FULL_NAME="$repository"
expect_log "::error::check-contract: allow-forks must be 'true' or 'false', got: True"
expect_no_gh_calls_at_all

echo 'case: merge_group event passes cleanly with allow-forks=false and no PR repo env'
queue_json="$(jq -n --argjson number "$pr_number" '{entries: {totalCount: 1, nodes: [{position: 1, pullRequest: {number: $number, title: "feat: queued change", labels: {totalCount: 0, nodes: []}}}]}}')"
set_pull_fixture 'feat: queued change' "$conforming_body" '' "$queue_json"
run_case 0 \
  PR_NUMBER='' \
  EVENT_NAME=merge_group \
  MERGE_GROUP_HEAD_REF="$queue_ref" \
  ALLOW_FORKS=false
expect_output 'fork=skipped'
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_output 'hold=skipped'
expect_graphql_call

if [[ "$failures" -gt 0 ]]; then
  echo "$failures fork-guard test(s) failed."
  exit 1
fi
echo 'All check-contract fork-guard tests passed.'
