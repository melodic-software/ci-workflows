# shellcheck shell=bash

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT
failures=0
log_file="$temporary_directory/log"
output_file="$temporary_directory/github-output"
gh_log="$temporary_directory/gh-calls.log"
fixtures="$temporary_directory/fixtures"
calls="$temporary_directory/calls"
shim_directory="$temporary_directory/bin"
mkdir -p "$fixtures" "$calls" "$shim_directory"

repository=melodic-software/ci-workflows
pr_number=7
pull_key="POST_graphql"
comments_key="repos_melodic-software_ci-workflows_issues_${pr_number}_comments"

cat >"$shim_directory/gh" <<'SHIM'
#!/usr/bin/env bash
set -uo pipefail

printf '%s\n' "$*" >>"$GH_LOG"

method=GET
path=""
input=""
slurp=false
include=false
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
    --input)
      input="$2"
      shift 2
      ;;
    --slurp)
      slurp=true
      shift
      ;;
    -i | --include)
      include=true
      shift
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
if [[ -n "$input" && -f "$input" ]]; then
  cp -- "$input" "$GH_CALLS/${key}.input.json"
elif [[ "$input" == "-" ]]; then
  cat >"$GH_CALLS/${key}.input.json"
fi

count_file="$GH_CALLS/${key}.count"
call_number=1
if [[ -f "$count_file" ]]; then
  call_number="$(($(cat "$count_file") + 1))"
fi
printf '%s\n' "$call_number" >"$count_file"

if [[ "$include" == true ]]; then
  for headers in "$GH_FIXTURES/${key}.${call_number}.headers" "$GH_FIXTURES/${key}.headers"; do
    if [[ -f "$headers" ]]; then
      cat "$headers"
      printf '\r\n'
      break
    fi
  done
fi

if [[ -f "$GH_FIXTURES/${key}.${call_number}.err" ]]; then
  cat "$GH_FIXTURES/${key}.${call_number}.err" >&2
  exit 1
fi

fail_times="$GH_FIXTURES/${key}.fail-times"
if [[ -f "$fail_times" ]]; then
  remaining="$(cat "$fail_times")"
  if [[ "$remaining" -gt 0 ]]; then
    printf '%s\n' "$((remaining - 1))" >"$fail_times"
    echo "gh: Internal Server Error (HTTP 500)" >&2
    exit 1
  fi
fi

if [[ -f "$GH_FIXTURES/${key}.err" ]]; then
  cat "$GH_FIXTURES/${key}.err" >&2
  exit 1
fi

if [[ -f "$GH_FIXTURES/${key}.pages.json" ]]; then
  if [[ "$slurp" == true ]]; then
    cat "$GH_FIXTURES/${key}.pages.json"
  else
    jq -c '.[]' "$GH_FIXTURES/${key}.pages.json"
  fi
  exit 0
fi

body='{}'
if [[ -f "$GH_FIXTURES/${key}.${call_number}.json" ]]; then
  body="$(cat "$GH_FIXTURES/${key}.${call_number}.json")"
elif [[ -f "$GH_FIXTURES/${key}.json" ]]; then
  body="$(cat "$GH_FIXTURES/${key}.json")"
fi
if [[ "$slurp" == true ]]; then
  printf '[%s]\n' "$body"
else
  printf '%s\n' "$body"
fi
if [[ ! -f "$GH_FIXTURES/${key}.exit0" ]] && jq -e 'type == "object" and ((.errors // []) | length > 0)' <<<"$body" >/dev/null 2>&1; then
  printf 'gh: %s\n' "$(jq -r '.errors[0].message // ""' <<<"$body")" >&2
  exit 1
fi
SHIM
chmod +x "$shim_directory/gh"

sleep_log="$temporary_directory/sleep.log"
cat >"$shim_directory/sleep" <<'SLEEP_SHIM'
#!/usr/bin/env bash
printf '%s\n' "$1" >>"$SLEEP_LOG"
SLEEP_SHIM
chmod +x "$shim_directory/sleep"
cat >"$shim_directory/date" <<'DATE_SHIM'
#!/usr/bin/env bash
if [[ "$*" != '+%s' ]]; then
  echo "date shim: only +%s is supported, got: $*" >&2
  exit 1
fi
echo 0
DATE_SHIM
chmod +x "$shim_directory/date"

standards_directory="$temporary_directory/standards"
standards_sha=0123456789abcdef0123456789abcdef01234567
organization_convention="$standards_directory/$standards_sha/components/commit-convention/commit-convention.yml"
mkdir -p "$(dirname "$organization_convention")"
organization_pattern='^((build|chore|ci|docs|feat|fix|perf|refactor|revert|security|style|test)(\(.+\))?!?: .+|Merge .+|Revert ".+)'
set_organization_convention() {
  printf "dialect: posix-ere\nsubject_pattern: '%s'\npr_title_pattern: Same as \`subject_pattern\`.\n" "$1" >"$organization_convention"
}
set_organization_convention "$organization_pattern"

policy_file="$standards_directory/$standards_sha/components/pr-convention-policy/policy.json"
manifest_file="$standards_directory/$standards_sha/components/preflight-providers/manifest.json"
mkdir -p "$(dirname "$policy_file")" "$(dirname "$manifest_file")"
set_section_aliases() {
  jq -n --argjson aliases "$1" '{schemaVersion: 2, body: {requiredSections: ["Summary", "Fix", "Verification"], sectionAliases: $aliases}}' >"$policy_file"
}
set_section_aliases '{"Fix": ["Changes"]}'
printf '{"schemaVersion":"preflight.provider.v1","prContractPolicy":"../pr-convention-policy/policy.json","providers":[]}\n' >"$manifest_file"

export RUNNER_TEMP="$temporary_directory/runner-temp" RUNNER_OS=Linux ASSET_CACHE_DIR="$temporary_directory/asset-cache"
export GITHUB_PATH="$temporary_directory/github-path"
RUNNER_ARCH=X64
[[ "$(uname -m)" != aarch64 ]] || RUNNER_ARCH=ARM64
export RUNNER_ARCH
mkdir -p "$RUNNER_TEMP"
bash "$script_directory/install-gh-preflight.sh" >/dev/null

own_automation=null
set_own_automation() {
  own_automation="$(jq -n --arg text "$1" '{text: $text}')"
}

own_convention=null
set_own_convention() {
  own_convention="$(jq -n --arg text "$1" '{text: $text}')"
}

graphql_pull="$fixtures/graphql-pull.json"
graphql_comments="$fixtures/graphql-comments.json"
graphql_queue="$fixtures/graphql-queue.json"
compose_pull_read() {
  local queue='{}'
  if [[ -f "$graphql_queue" ]]; then
    queue="$(jq '{mergeQueue: .}' "$graphql_queue")"
  fi
  jq -n --slurpfile pr "$graphql_pull" --slurpfile comments "$graphql_comments" --argjson queue "$queue" --argjson automation "$own_automation" --argjson convention "$own_convention" \
    '{data: {repository: ({pullRequest: ($pr[0] + {comments: $comments[0]}), automation: $automation, convention: $convention} + $queue)}}' >"$fixtures/${pull_key}.json"
}

set_queue() {
  if [[ "$1" == null ]]; then
    printf 'null' >"$graphql_queue"
  else
    printf '%s\n' "$@" | jq -R 'split(":") | {position: (.[0] | tonumber), pullRequest: {number: (.[1] | tonumber), title: (.[3:] | join(":") | if . == "" then "feat: queued change" else . end), labels: ((.[2] // "") | if . == "" then [] else split(",") end | {totalCount: length, nodes: map({name: .})})}}' |
      jq -s '{entries: {totalCount: length, nodes: .}}' >"$graphql_queue"
  fi
  compose_pull_read
}

clear_queue() {
  rm -f -- "${graphql_queue:?}"
  compose_pull_read
}

truncate_read() {
  jq "$1 = 101" <"$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
  mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
}

printf '{"totalCount":0,"nodes":[]}' >"$graphql_comments"

set_pull() {
  local title="$1" body="$2" author="$3" labels="$4"
  jq -n \
    --arg title "$title" \
    --arg body "$body" \
    --arg author "$author" \
    --arg labels "$labels" \
    '{
      title: $title,
      body: $body,
      author: (if ($author | endswith("[bot]")) then {__typename: "Bot", login: ($author | rtrimstr("[bot]"))} else {__typename: "User", login: $author} end),
      labels: ($labels | if . == "" then [] else split(",") end | {totalCount: length, nodes: map({name: .})})
    }' >"$graphql_pull"
  compose_pull_read
}

set_comments() {
  printf '%s' "$1" >"$fixtures/GET_${comments_key}.json"
  jq '{totalCount: length, nodes: map({databaseId: .id, body, author: {__typename: .user.type}})}' <<<"$1" >"$graphql_comments"
  if [[ -f "$graphql_pull" ]]; then
    compose_pull_read
  fi
}

comments_beyond_one_page() {
  jq '.totalCount = 101' <"$graphql_comments" >"$graphql_comments.tmp"
  mv -- "$graphql_comments.tmp" "$graphql_comments"
  compose_pull_read
}

bot_comment() {
  printf '{"id":%s,"user":{"type":"Bot"},"body":"%s"}' "$1" "$2"
}

user_comment() {
  printf '{"id":%s,"user":{"type":"User"},"body":"%s"}' "$1" "$2"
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
  : >"$sleep_log"
  rm -rf -- "$calls"
  mkdir -p "$calls"
  set +e
  env \
    PATH="$shim_directory:$PATH" \
    GH_LOG="$gh_log" \
    GH_FIXTURES="$fixtures" \
    GH_CALLS="$calls" \
    SLEEP_LOG="$sleep_log" \
    GH_TOKEN=fixture-token \
    GITHUB_OUTPUT="$output_file" \
    REPOSITORY="$repository" \
    PR_NUMBER="$pr_number" \
    STANDARDS_DIR="$standards_directory" \
    STANDARDS_REF="$standards_sha" \
    REQUIRE_SCOPE=false \
    DO_NOT_MERGE_LABEL=do-not-merge \
    EXEMPT_AUTHORS='' \
    LINKAGE_MODE=advisory \
    ISSUE_REF_PATTERN='' \
    GH_API_RETRY_BASE_SECONDS=0 \
    "$@" \
    bash "$script_directory/run.sh" >"$log_file" 2>&1
  actual_status=$?
  set -e
  if [[ "$actual_status" -ne "$expected_status" ]]; then
    fail_case "expected exit $expected_status, got $actual_status" "$log_file"
  fi
}

run_queue_case() {
  local expected_status="$1"
  shift
  run_case "$expected_status" PR_NUMBER='' EVENT_NAME=merge_group \
    MERGE_GROUP_HEAD_REF="refs/heads/gh-readonly-queue/${queue_base:-main}/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567" "$@"
}

expect_output() {
  if ! grep -qxF -- "$1" "$output_file"; then
    fail_case "expected output '$1', got:" "$output_file" "$log_file"
  fi
}

expect_no_output() {
  if grep -qxF -- "$1" "$output_file"; then
    fail_case "expected NO output '$1', got:" "$output_file" "$log_file"
  fi
}

expect_log() {
  if ! grep -qF -- "$1" "$log_file"; then
    fail_case "expected log to contain '$1', got:" "$log_file"
  fi
}

expect_no_log() {
  if grep -qF -- "$1" "$log_file"; then
    fail_case "expected log NOT to contain '$1', got:" "$log_file"
  fi
}

expect_gh_call() {
  if ! grep -qF -- "$1" "$gh_log"; then
    fail_case "expected a gh call matching '$1', got:" "$gh_log"
  fi
}

expect_no_gh_call() {
  if grep -qF -- "$1" "$gh_log"; then
    fail_case "expected NO gh call matching '$1', got:" "$gh_log"
  fi
}

expect_no_gh_calls_at_all() {
  if [[ -s "$gh_log" ]]; then
    fail_case 'expected NO gh calls at all, got:' "$gh_log"
  fi
}

expect_comment_body() {
  local key="$1" expected="$2"
  local payload="$calls/${key}.input.json"
  if [[ ! -f "$payload" ]]; then
    fail_case "expected a recorded request body for ${key}, none written" "$gh_log"
  elif ! grep -qF -- "$expected" < <(jq -r '.body' <"$payload"); then
    fail_case "expected the ${key} body to contain '$expected', got:"
    jq -r '.body' <"$payload"
  fi
}

export conforming_body=$'No related issue: melodic-software/github-iac#396 tracks the phase\n\n## Summary\n\nAdds the check-contract composite.\n\n## Fix\n\nPorts three gates into one step.\n\n## Verification\n\nBoth harnesses pass locally.\n\n## Related\n\nRefs: melodic-software/github-iac#378\n'

set_comments '[]'

report_contract_tests() {
  if [[ "$failures" -gt 0 ]]; then
    echo "$failures $1 test(s) failed."
    exit 1
  fi
  echo "All $1 tests passed."
}
