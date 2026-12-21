#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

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
labels_key="repos_melodic-software_ci-workflows_issues_${pr_number}_labels"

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

# Fixture keys ignore the query string, so a paginated read does not need a
# fixture of its own.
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

# Pagination as `gh` does it: `<key>.pages.json` holds an array of pages, which
# `--slurp` prints as one array and a bare `--paginate` prints one page after
# another. A one-page fixture is wrapped the same way under `--slurp`.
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
# A GraphQL body with an `errors` array, as gh 2.102.0 prints one: the body on
# stdout, `gh: <first message>` with no "(HTTP nnn)" on stderr, and exit 1.
# `<key>.exit0` serves it with exit 0 instead, so a case can show the runner
# fails on the `errors` entry itself, not on gh's exit status.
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

graphql_pull="$fixtures/graphql-pull.json"
graphql_comments="$fixtures/graphql-comments.json"
graphql_queue="$fixtures/graphql-queue.json"
compose_pull_read() {
  local queue='{}'
  if [[ -f "$graphql_queue" ]]; then
    queue="$(jq '{mergeQueue: .}' "$graphql_queue")"
  fi
  jq -n --slurpfile pr "$graphql_pull" --slurpfile comments "$graphql_comments" --argjson queue "$queue" \
    '{data: {repository: ({pullRequest: ($pr[0] + {comments: $comments[0]})} + $queue)}}' >"$fixtures/${pull_key}.json"
}

set_queue() {
  if [[ "$1" == null ]]; then
    printf 'null' >"$graphql_queue"
  else
    printf '%s\n' "$@" | jq -R 'split(":") | {position: (.[0] | tonumber), pullRequest: {number: (.[1] | tonumber), labels: ((.[2] // "") | if . == "" then [] else split(",") end | {totalCount: length, nodes: map({name: .})})}}' |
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
    TYPES='build,chore,ci,docs,feat,fix,perf,refactor,revert,security,style,test' \
    REQUIRE_SCOPE=false \
    DO_NOT_MERGE_LABEL=do-not-merge \
    EXEMPT_AUTHORS='' \
    LINKAGE_LABEL=needs-issue-linkage \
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

conforming_body=$'No related issue: melodic-software/github-iac#396 tracks the phase\n\n## Summary\n\nAdds the check-contract composite.\n\n## Fix\n\nPorts three gates into one step.\n\n## Verification\n\nBoth harnesses pass locally.\n\n## Related\n\nRefs: melodic-software/github-iac#378\n'

set_comments '[]'

echo 'case: an event with no pull request skips every check'
set_pull 'feat: something' "$conforming_body" someone ''
run_case 0 PR_NUMBER=''
expect_log '::notice::check-contract: no pull request in this event; nothing to check'
expect_output 'title=skipped'
expect_output 'do-not-merge=skipped'
expect_output 'linkage=skipped'
expect_no_gh_calls_at_all

queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"

echo 'case: a merge group fails when the queued pull request carries do-not-merge'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do-not-merge'
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_output 'do-not-merge=fail'
expect_output 'title=pass'
expect_output 'linkage=skipped'
expect_log "this PR carries the 'do-not-merge' label"
expect_log "queued pull request #${pr_number} fails the contract"
expect_gh_call "-F number=${pr_number} -i"

echo 'case: a merge group with a good title passes, skips linkage, and writes nothing'
set_pull 'feat: add check-contract' 'no linkage' someone ''
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_output 'title=pass'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_no_gh_call '-X POST repos/'
expect_no_gh_call '-X DELETE'

echo 'case: a merge group with a non-conventional title fails and writes nothing'
set_pull 'wip: no conventional title' 'no linkage' someone ''
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_output 'title=fail'
expect_output 'do-not-merge=pass'
expect_output 'linkage=skipped'
expect_log 'does not follow Conventional Commits: "wip: no conventional title"'
expect_no_gh_call '-X POST repos/'
expect_no_gh_call '-X DELETE'

echo 'case: a merge group with an unparsable head ref fails closed'
for bad_ref in '' refs/heads/main 'refs/heads/gh-readonly-queue/main/pr-x-0123456789abcdef0123456789abcdef01234567' 'gh-readonly-queue/main/pr-7-abc'; do
  run_case 1 PR_NUMBER="$pr_number" EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$bad_ref"
  expect_output 'do-not-merge=fail'
  expect_log 'cannot read a pull request number from the merge-group head ref'
  expect_no_gh_calls_at_all
done

echo 'case: a merge group whose pull request cannot be read fails closed'
printf '%s\n' 'gh: Not Found (HTTP 404)' >"$fixtures/${pull_key}.err"
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref"
expect_log "could not read pull request ${repository}#${pr_number} (HTTP 404)"
rm -f -- "$fixtures/${pull_key}.err"

echo 'case: every configured type is accepted, including security'
for type in build chore ci docs feat fix perf refactor revert security style test; do
  set_pull "${type}: do the thing" "$conforming_body" someone ''
  run_case 0
  expect_output 'title=pass'
done

echo 'case: an unknown type fails and the error names the allowed types'
set_pull 'wip: do the thing' "$conforming_body" someone ''
run_case 1
expect_output 'title=fail'
expect_log 'does not follow Conventional Commits: "wip: do the thing"'
expect_log 'allowed types: build, chore, ci, docs, feat, fix, perf, refactor, revert, security, style, test'

echo 'case: a missing colon fails the title check'
set_pull 'feat do the thing' "$conforming_body" someone ''
run_case 1
expect_output 'title=fail'

echo 'case: an empty subject fails the title check'
set_pull 'feat: ' "$conforming_body" someone ''
run_case 1
expect_output 'title=fail'

echo 'case: the breaking-change marker is accepted with and without a scope'
set_pull 'feat!: drop the legacy input' "$conforming_body" someone ''
run_case 0
expect_output 'title=pass'
set_pull 'feat(api)!: drop the legacy input' "$conforming_body" someone ''
run_case 0
expect_output 'title=pass'

echo 'case: more than one space after the colon is accepted'
set_pull 'feat:  two spaces' "$conforming_body" someone ''
run_case 0
expect_output 'title=pass'

echo 'case: a scope is optional when require-scope is false'
set_pull 'feat(actions): add check-contract' "$conforming_body" someone ''
run_case 0
expect_output 'title=pass'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 0
expect_output 'title=pass'

echo 'case: a scope is mandatory when require-scope is true'
set_pull 'feat(actions): add check-contract' "$conforming_body" someone ''
run_case 0 REQUIRE_SCOPE=true
expect_output 'title=pass'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 1 REQUIRE_SCOPE=true
expect_output 'title=fail'
expect_log 'a scope is REQUIRED'

echo 'case: the do-not-merge label fails the step'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do-not-merge'
run_case 1
expect_output 'do-not-merge=fail'
expect_log "::error::check-contract: this PR carries the 'do-not-merge' label; remove it to merge."

echo 'case: an unrelated label does not block'
set_pull 'feat: add check-contract' "$conforming_body" someone 'documentation,do-not-merge-later'
run_case 0
expect_output 'do-not-merge=pass'

echo 'case: the blocking label name is configurable'
set_pull 'feat: add check-contract' "$conforming_body" someone 'hold'
run_case 1 DO_NOT_MERGE_LABEL=hold
expect_output 'do-not-merge=fail'

echo 'case: every closing-keyword form satisfies linkage'
for keyword in Close Closes Closed Fix Fixes Fixed Resolve Resolves Resolved; do
  body="${keyword} #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n'
  set_pull 'feat: add check-contract' "$body" someone ''
  run_case 0
  expect_output 'linkage=pass'
done

echo 'case: a cross-repository closing reference satisfies linkage'
set_pull 'feat: add check-contract' "Closes melodic-software/github-iac#396"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: a keyword embedded in a longer word does not satisfy linkage'
set_pull 'feat: add check-contract' "This prefixes #12 nothing"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Missing a native closing keyword'

echo 'case: both no-issue markers satisfy linkage'
for marker in 'No linked issue' 'No related issue: nothing to close'; do
  set_pull 'feat: add check-contract' "${marker}"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
  run_case 0
  expect_output 'linkage=pass'
done

echo 'case: a Refs marker satisfies linkage without counting as a closer'
set_pull 'feat: add check-contract' "Refs: #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'
set_pull 'feat: add check-contract' "Relates to: melodic-software/github-iac#396"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: a Refs marker without a colon does not satisfy linkage'
set_pull 'feat: add check-contract' "Refs #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Missing a native closing keyword'

echo 'case: a Refs marker with trailing prose does not satisfy linkage'
set_pull 'feat: add check-contract' "Refs: #12 and some prose"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'

echo 'case: a bulleted Refs or Relates to marker satisfies linkage'
for bullet_ref in '- Refs: #12' '* Relates to: #12' '+ Refs: melodic-software/github-iac#396' '  - Refs: #12'; do
  set_pull 'feat: add check-contract' "${bullet_ref}"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
  run_case 0
  expect_output 'linkage=pass'
done

echo 'case: a bulleted Refs marker with trailing prose or missing bullet space does not satisfy linkage'
for bad_bullet_ref in '- Refs: #12 trailing prose' '* Relates to: #12 and some prose' '-Refs: #12'; do
  set_pull 'feat: add check-contract' "${bad_bullet_ref}"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
  run_case 0
  expect_output 'linkage=fail'
done

echo 'case: a negated closing reference fails linkage outright'
set_pull 'feat: add check-contract' "This does not close #12."$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n\nNo linked issue\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Negated closing reference ("close #12" (trigger "not"))'

echo 'case: a correlative "not only ... but" closer is affirmative'
set_pull 'feat: add check-contract' "This not only documents but fixes #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: a negation before a sentence break does not reach the keyword'
set_pull 'feat: add check-contract' "There is no ambiguity. This closes #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: a contracted negation is detected'
set_pull 'feat: add check-contract' "It doesn't close #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n\nNo linked issue\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'trigger "doesn'"'"'t"'

typographic_apostrophe=$'\xe2\x80\x99'
for locale in C.UTF-8 C; do
  echo "case: a contracted negation with a typographic apostrophe is detected (LC_ALL=${locale})"
  set_pull 'feat: add check-contract' "It doesn${typographic_apostrophe}t in any way really close #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n\nNo linked issue\n' someone ''
  run_case 0 LC_ALL="$locale"
  expect_output 'linkage=fail'
  expect_log 'trigger "doesn'"'"'t"'
done

echo 'case: a negation five words before the keyword is detected'
set_pull 'feat: add check-contract' "Not one two three four closes #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n\nNo linked issue\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'trigger "Not"'

echo 'case: a negation six words before the keyword is not detected'
set_pull 'feat: add check-contract' "Not one two three four five closes #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

time_repeats() {
  local repeats="$1" body elapsed started
  printf -v body '%*s' "$repeats" ''
  body="${body// /closes #1 }"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n'
  set_pull 'feat: add check-contract' "$body" someone ''
  best_time=''
  for _ in 1 2; do
    started="$EPOCHREALTIME"
    run_case 0
    elapsed="$(awk -v a="$started" -v b="$EPOCHREALTIME" 'BEGIN { printf "%.3f", b - a }')"
    expect_output 'linkage=pass'
    if [[ -z "$best_time" ]] || awk -v a="$elapsed" -v b="$best_time" 'BEGIN { exit !(a < b) }'; then
      best_time="$elapsed"
    fi
  done
}
echo "case: a long line of closing keywords scans in linear time ($(awk -W version 2>&1 | head -n 1))"
time_repeats 4000
time_4000="$best_time"
time_repeats 8000
time_8000="$best_time"
echo "  4000 repeats: ${time_4000} s; 8000 repeats: ${time_8000} s"
if ! awk -v t="$time_4000" 'BEGIN { exit !(t < 5) }'; then
  fail_case "4000 repeats took ${time_4000} s, expected under 5 s"
fi
if ! awk -v a="$time_4000" -v b="$time_8000" 'BEGIN { exit !(b < 3 * a) }'; then
  fail_case "8000 repeats took ${time_8000} s, at least 3x the ${time_4000} s for 4000"
fi

sections=$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n'
tracker_pattern='[a-z][a-z0-9]*-[0-9]+'

echo 'case: the default pattern rejects a tracker id and keeps the #N message'
set_pull 'feat: add check-contract' "Closes ENG-123${sections}" someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Missing a native closing keyword (Closes/Fixes/Resolves #N).'
run_case 0 ISSUE_REF_PATTERN=''
expect_output 'linkage=fail'
set_pull 'feat: add check-contract' "Closes #12${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN=''
expect_output 'linkage=pass'

echo 'case: a custom pattern accepts its own ids as closers and Refs markers'
set_pull 'feat: add check-contract' "Closes ENG-123${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'
set_pull 'feat: add check-contract' "Refs: SW2-1${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'

echo 'case: a custom pattern replaces #N and names itself in the message'
set_pull 'feat: add check-contract' "Closes #12${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'
expect_log 'Missing a recognized closing keyword (Closes/Fixes/Resolves <ref>).'
expect_log "issue-ref-pattern \`${tracker_pattern}\`"
set_pull 'feat: add check-contract' "Refs: #12${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'

echo 'case: a custom pattern does not match inside a hyphenated word'
set_pull 'feat: add check-contract' "Uses fixture-1 and the resolver-3 module.${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'
set_pull 'feat: add check-contract' "Fixes: ENG-7${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'

echo 'case: a POSIX case class in a custom pattern still matches'
set_pull 'feat: add check-contract' "Closes ENG-123${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN='[[:upper:]]+-[0-9]+'
expect_output 'linkage=pass'
set_pull 'feat: add check-contract' "Refs: ENG-123${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN='[[:upper:]]+-[0-9]+'
expect_output 'linkage=pass'

echo 'case: a custom id followed by more hyphenated text is not a match'
set_pull 'feat: add check-contract' "Closes ENG-123-extra${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'
set_pull 'feat: add check-contract' "Closes ENG-123.${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'
set_pull 'feat: add check-contract' "Closes #12-followup${sections}" someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: the default negation message is unchanged'
set_pull 'feat: add check-contract' "This does not close #12.${sections}"$'\nNo linked issue\n' someone ''
run_case 0
expect_log "GitHub's linkage parser ignores the surrounding words"
expect_log 'use "Refs: #N" (or "Relates to: #N") on its own line instead.'

echo 'case: negation handling applies to a custom pattern'
set_pull 'feat: add check-contract' "This does not close ENG-123.${sections}"$'\nNo linked issue\n' someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'
expect_log 'Negated closing reference ("close ENG-123" (trigger "not"))'

echo 'case: the no-issue opt-out still passes with a custom pattern'
set_pull 'feat: add check-contract' "No related issue: tooling only${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'

echo 'case: an invalid or empty-matching pattern is rejected before any API call'
for bad_pattern in '([a-z' 'a)|(b'; do
  run_case 1 ISSUE_REF_PATTERN="$bad_pattern"
  expect_log 'issue-ref-pattern is not a valid extended regex'
  expect_no_gh_calls_at_all
done
for bad_pattern in '.*' '(#[0-9]+)?'; do
  run_case 1 ISSUE_REF_PATTERN="$bad_pattern"
  expect_log 'issue-ref-pattern matches the empty string'
  expect_no_gh_calls_at_all
done
for bad_pattern in '^[a-z]+-[0-9]+' '[a-z]+-[0-9]+$'; do
  run_case 1 ISSUE_REF_PATTERN="$bad_pattern"
  expect_log 'issue-ref-pattern must not be anchored'
  expect_no_gh_calls_at_all
done
run_case 1 ISSUE_REF_PATTERN=$'#[0-9]+\n.*'
expect_log 'issue-ref-pattern must be a single line'
expect_no_gh_calls_at_all

echo 'case: a pattern carrying awk code is data, not code'
injected="$temporary_directory/injected"
set_pull 'feat: add check-contract' "Closes #12${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="x\" ~ system(\"touch ${injected}\") ~ \"x"
if [[ -e "$injected" ]]; then
  fail_case 'the issue-ref-pattern input executed as awk code'
fi

echo 'case: a closing keyword only inside an HTML comment does not satisfy linkage'
set_pull 'feat: add check-contract' "<!-- Closes #12 -->"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Missing a native closing keyword'

echo 'case: a closing keyword only inside a fenced code block does not satisfy linkage'
set_pull 'feat: add check-contract' '```'$'\nCloses #12\n''```'$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'

echo 'case: a closing keyword only inside an inline code span does not satisfy linkage'
# shellcheck disable=SC2016 # the backticks are the Markdown code span under test.
set_pull 'feat: add check-contract' 'Write `Closes #12` in the body.'$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'

echo 'case: each missing contract section is reported by name'
for section in Summary Fix Verification Related; do
  body='Closes #12'$'\n'
  for present in Summary Fix Verification Related; do
    if [[ "$present" == "$section" ]]; then
      continue
    fi
    body+=$'\n## '"$present"$'\n\ncontent\n'
  done
  set_pull 'feat: add check-contract' "$body" someone ''
  run_case 0
  expect_output 'linkage=fail'
  expect_log "Missing a \"## ${section}\" section."
done

echo 'case: an empty contract section is reported as empty, not missing'
set_pull 'feat: add check-contract' 'Closes #12'$'\n\n## Summary\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'The "## Summary" section is empty.'

echo 'case: a nested subsection counts as its parent section content'
set_pull 'feat: add check-contract' 'Closes #12'$'\n\n## Summary\n\n### Detail\n\nnested content\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: an exempt author skips the linkage check entirely'
set_pull 'build: bump a dependency' 'Bumps a thing.' 'dependabot[bot]' ''
run_case 0 'EXEMPT_AUTHORS=dependabot[bot]'
expect_output 'linkage=exempt'
expect_log 'matches an exempt-authors entry'

echo 'case: a non-listed author is not exempt'
set_pull 'build: bump a dependency' 'Bumps a thing.' 'renovate[bot]' ''
run_case 0 'EXEMPT_AUTHORS=dependabot[bot]'
expect_output 'linkage=fail'

echo 'case: the last entry of a multi-author exempt list still matches'
set_pull 'build: bump a dependency' 'Bumps a thing.' 'renovate[bot]' ''
run_case 0 'EXEMPT_AUTHORS=dependabot[bot],renovate[bot]'
expect_output 'linkage=exempt'

echo 'case: an advisory failure creates the marker comment and adds the label'
set_comments '[]'
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_output 'linkage=fail'
expect_gh_call "POST repos/${repository}/issues/${pr_number}/comments"
expect_comment_body "POST_${comments_key}" '<!-- check-contract:linkage -->'
expect_comment_body "POST_${comments_key}" 'Missing a "## Summary" section.'
expect_gh_call "POST repos/${repository}/issues/${pr_number}/labels"
expect_log '::warning::check-contract: Missing a native closing keyword'

echo 'case: a second advisory failure edits the existing marker comment'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstale text')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_gh_call "PATCH repos/${repository}/issues/comments/1001"
expect_no_gh_call "POST repos/${repository}/issues/${pr_number}/comments"

echo 'case: a 403 on the comment write leaves the exit code unchanged'
set_comments '[]'
printf '%s\n' 'gh: Forbidden (HTTP 403)' >"$fixtures/POST_${comments_key}.err"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_log '::notice::check-contract: upserting the linkage comment was refused (HTTP 403); continuing without it'
rm -f -- "$fixtures/POST_${comments_key}.err"

echo 'case: a 403 on the label write leaves the exit code unchanged'
printf '%s\n' 'gh: Forbidden (HTTP 403)' >"$fixtures/POST_${labels_key}.err"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_log '::notice::check-contract: adding the linkage label was refused (HTTP 403); continuing without it'
rm -f -- "$fixtures/POST_${labels_key}.err"

expect_sends() {
  local actual=0
  if [[ -f "$calls/${1}.count" ]]; then
    actual="$(cat "$calls/${1}.count")"
  fi
  if [[ "$actual" != "$2" ]]; then
    fail_case "expected $2 send(s) of ${1}, got ${actual}" "$gh_log"
  fi
}

echo 'case: a pull-request read that fails with a 5xx is sent again'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '1\n' >"$fixtures/${pull_key}.fail-times"
run_case 0
expect_output 'linkage=pass'
expect_sends "$pull_key" 2
expect_log "POST graphql failed (HTTP 500); sending it again in 0s (attempt 2 of 3)."
rm -f -- "$fixtures/${pull_key}.fail-times"

echo 'case: a pull-request read is sent at most three times'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '99\n' >"$fixtures/${pull_key}.fail-times"
run_case 1
expect_sends "$pull_key" 3
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 500)"
rm -f -- "$fixtures/${pull_key}.fail-times"

echo 'case: a comment create that fails with a 5xx is sent once'
set_comments '[]'
set_pull 'feat: add check-contract' 'nothing here' someone ''
printf '1\n' >"$fixtures/POST_${comments_key}.fail-times"
run_case 0
expect_sends "POST_${comments_key}" 1
expect_log '::notice::check-contract: upserting the linkage comment was refused (HTTP 500); continuing without it'
rm -f -- "$fixtures/POST_${comments_key}.fail-times"

echo 'case: an advisory comment edit that fails with a 5xx is sent once'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstale text')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
printf '1\n' >"$fixtures/PATCH_repos_melodic-software_ci-workflows_issues_comments_1001.fail-times"
run_case 0
expect_sends PATCH_repos_melodic-software_ci-workflows_issues_comments_1001 1
expect_log '::notice::check-contract: upserting the linkage comment was refused (HTTP 500); continuing without it'
rm -f -- "$fixtures/PATCH_repos_melodic-software_ci-workflows_issues_comments_1001.fail-times"

echo 'case: a GraphQL mutation that fails with a 5xx is sent once, a query again'
for query in 'mutation { addLabelsToLabelable { clientMutationId } }' 'query { viewer { login } }'; do
  rm -rf -- "$calls"
  mkdir -p "$calls"
  printf '1\n' >"$fixtures/${pull_key}.fail-times"
  # shellcheck disable=SC2016 # The inner script expands its own variables.
  env PATH="$shim_directory:$PATH" GH_LOG="$gh_log" GH_FIXTURES="$fixtures" GH_CALLS="$calls" SLEEP_LOG="$sleep_log" \
    GH_API_RETRY_BASE_SECONDS=0 QUERY="$query" GH_API_SH="$script_directory/../gh-api.sh" \
    bash -c 'set -euo pipefail
      scratch="$(mktemp -d)"
      gh_stdout="$scratch/out" gh_stderr="$scratch/err" gh_headers="$scratch/headers"
      escape_annotation() { printf "%s" "$1"; }
      source "$GH_API_SH"
      gh_api POST graphql -f query="$QUERY" || true
      rm -rf -- "$scratch"' >"$log_file" 2>&1
  case "$query" in
    mutation*) expect_sends "$pull_key" 1 ;;
    *) expect_sends "$pull_key" 2 ;;
  esac
  rm -f -- "$fixtures/${pull_key}.fail-times"
done

echo 'case: a linkage pass removes the label and rewrites the marker comment'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstale failure text')]"
set_pull 'feat: add check-contract' "$conforming_body" someone 'needs-issue-linkage'
run_case 0
expect_output 'linkage=pass'
expect_gh_call "PATCH repos/${repository}/issues/comments/1001"
expect_comment_body 'PATCH_repos_melodic-software_ci-workflows_issues_comments_1001' 'conforms to the issue-linkage contract'
expect_gh_call "DELETE repos/${repository}/issues/${pr_number}/labels/needs-issue-linkage"

echo 'case: a linkage pass with no label present issues no label delete'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 0
expect_no_gh_call 'DELETE'

echo 'case: linkage-mode enforce fails the step on a linkage failure'
set_comments '[]'
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 1 LINKAGE_MODE=enforce
expect_output 'linkage=fail'
expect_log '::error::check-contract: Missing a native closing keyword'

echo 'case: all three outputs are emitted even when the title check fails'
set_pull 'wip: no type here' "$conforming_body" someone 'do-not-merge'
run_case 1
expect_output 'title=fail'
expect_output 'do-not-merge=fail'
expect_output 'linkage=pass'

echo 'case: an unreadable pull request fails loudly'
mv -- "$fixtures/${pull_key}.json" "$fixtures/${pull_key}.json.bak"
printf '%s\n' 'gh: Not Found (HTTP 404)' >"$fixtures/${pull_key}.err"
run_case 1
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 404)"
rm -f -- "$fixtures/${pull_key}.err"
mv -- "$fixtures/${pull_key}.json.bak" "$fixtures/${pull_key}.json"

primary_limit_message='gh: API rate limit exceeded for installation ID 1 (HTTP 403)'

echo 'case: a rate-limited pull request read reports its headers, waits until the reset, and retries once'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '%s\n' "$primary_limit_message" >"$fixtures/${pull_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 20\r\n' >"$fixtures/${pull_key}.1.headers"
run_case 0
expect_log "::warning::POST graphql returned HTTP 403 (rate-limit): API rate limit exceeded for installation ID 1; x-ratelimit-remaining=0 x-ratelimit-reset=20 retry-after=absent"
expect_log 'waiting 20s, then retrying once.'
expect_output 'title=pass'
if [[ "$(cat "$sleep_log")" != 20 ]]; then
  fail_case "expected one 20s sleep, got: $(cat "$sleep_log")"
fi
rm -f -- "$fixtures/${pull_key}.1.err" "$fixtures/${pull_key}.1.headers"

echo 'case: a pull request read whose reset is beyond the cap fails closed at once'
printf '%s\n' "$primary_limit_message" >"$fixtures/${pull_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 900\r\n' >"$fixtures/${pull_key}.1.headers"
run_case 1 RATE_LIMIT_WAIT_SECONDS=60
expect_log 'needs a 900s wait, more than the 60s left of rate-limit-wait-seconds (60); not waiting. The limit resets at 900 (1970-01-01T00:15:00Z).'
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 403): rate limited past rate-limit-wait-seconds"
if [[ -s "$sleep_log" ]]; then
  fail_case "expected no sleep, got: $(cat "$sleep_log")"
fi
rm -f -- "$fixtures/${pull_key}.1.err" "$fixtures/${pull_key}.1.headers"

echo 'case: a permission 403 on an advisory write names no rate limit and keeps the exit code'
set_pull 'feat: add check-contract' 'no linkage here' someone ''
printf '%s\n' 'gh: Resource not accessible by integration (HTTP 403)' >"$fixtures/POST_${labels_key}.1.err"
printf 'HTTP/2.0 403 Forbidden\r\nX-Accepted-Github-Permissions: issues=write; pull_requests=write\r\n' >"$fixtures/POST_${labels_key}.1.headers"
run_case 0
expect_log 'returned HTTP 403 (permission): Resource not accessible by integration; x-ratelimit-remaining=absent x-ratelimit-reset=absent retry-after=absent x-accepted-github-permissions=issues=write; pull_requests=write'
expect_log '::notice::check-contract: adding the linkage label was refused (HTTP 403); continuing without it'
rm -f -- "$fixtures/POST_${labels_key}.1.err" "$fixtures/POST_${labels_key}.1.headers"

echo 'case: a rate-limited marker comment read on a conforming pull request posts nothing'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
set_comments '[]'
comments_beyond_one_page
printf '%s\n' "$primary_limit_message" >"$fixtures/GET_${comments_key}.1.err"
run_case 0
expect_log "::warning::GET repos/${repository}/issues/${pr_number}/comments returned HTTP 403 (rate-limit)"
expect_log 'is rate limited; waiting 60s, then retrying once.'
expect_no_gh_call "-X POST repos/${repository}/issues/${pr_number}/comments"
expect_no_gh_call '-X PATCH'
if [[ "$(cat "$sleep_log")" != 60 ]]; then
  fail_case "expected one 60s sleep, got: $(cat "$sleep_log")"
fi
rm -f -- "$fixtures/GET_${comments_key}.1.err"

echo 'case: the marker comment read and write share one rate-limit-wait-seconds budget'
set_pull 'feat: add check-contract' 'no linkage here' someone ''
printf '%s\n' "$primary_limit_message" >"$fixtures/GET_${comments_key}.1.err"
printf '%s\n' "$primary_limit_message" >"$fixtures/POST_${comments_key}.1.err"
run_case 0
expect_log 'needs a 60s wait, more than the 0s left of rate-limit-wait-seconds (60); not waiting.'
expect_log '::notice::check-contract: upserting the linkage comment was refused (HTTP 403); continuing without it'
if [[ "$(cat "$sleep_log")" != 60 ]]; then
  fail_case "expected one 60s sleep, got: $(cat "$sleep_log")"
fi
rm -f -- "$fixtures/GET_${comments_key}.1.err" "$fixtures/POST_${comments_key}.1.err"
set_comments '[]'

echo 'case: a GraphQL RATE_LIMITED error on HTTP 200 is reported as a rate limit, waited out, and retried'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '{"data":null,"errors":[{"type":"RATE_LIMITED","message":"API rate limit already exceeded for installation ID 1."}]}' >"$fixtures/${pull_key}.1.json"
printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 20\r\nX-Ratelimit-Resource: graphql\r\n' >"$fixtures/${pull_key}.1.headers"
run_case 0
expect_log '::warning::POST graphql returned HTTP 200 with GraphQL error RATE_LIMITED (rate-limit): API rate limit already exceeded for installation ID 1.; x-ratelimit-remaining=0 x-ratelimit-reset=20'
expect_log 'waiting 20s, then retrying once.'
expect_output 'title=pass'
expect_output 'linkage=pass'
if [[ "$(cat "$sleep_log")" != 20 ]]; then
  fail_case "expected one 20s sleep, got: $(cat "$sleep_log")"
fi

echo 'case: a GraphQL RATE_LIMITED error beyond the cap fails closed as a rate limit'
printf 'HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 900\r\n' >"$fixtures/${pull_key}.1.headers"
run_case 1
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 200): rate limited past rate-limit-wait-seconds"
rm -f -- "$fixtures/${pull_key}".1.*

echo 'case: a GraphQL label page that does not hold every label fails closed'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
jq '.data.repository.pullRequest.labels.totalCount = 101' "$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
run_case 1
expect_log "::error::check-contract: pull request ${repository}#${pr_number} read over GraphQL lacks its title, body or complete label list; failing closed"
expect_no_output 'do-not-merge=pass'

echo 'case: a GraphQL read missing its label nodes fails closed'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do-not-merge'
jq 'del(.data.repository.pullRequest.labels.nodes)' "$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
run_case 1
expect_log 'read over GraphQL lacks its title, body or complete label list; failing closed'
expect_no_output 'do-not-merge=pass'

echo 'case: a GraphQL read with no pull request in its data fails closed'
printf '{"data":{"repository":{"pullRequest":null}}}' >"$fixtures/${pull_key}.json"
run_case 1
expect_log 'read over GraphQL lacks its title, body or complete label list; failing closed'
expect_no_log 'does not follow Conventional Commits'

echo 'case: a GraphQL FORBIDDEN error beside a complete pull request fails closed'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
jq '.errors = [{"type":"FORBIDDEN","message":"Resource not accessible by integration"}]' "$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
printf 'HTTP/2.0 200 OK\r\n' >"$fixtures/${pull_key}.headers"
: >"$fixtures/${pull_key}.exit0"
run_case 1
expect_log 'POST graphql returned HTTP 200 with GraphQL error FORBIDDEN (permission)'
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP 200)"
expect_no_output 'title=pass'
rm -f -- "$fixtures/${pull_key}.headers" "$fixtures/${pull_key}.exit0"
set_pull 'feat: add check-contract' "$conforming_body" someone ''

echo 'case: a GraphQL error under a malformed status line reports an unknown status'
jq '.errors = [{"type":"INTERNAL","message":"Something went wrong."}]' "$fixtures/${pull_key}.json" >"$fixtures/${pull_key}.json.tmp"
mv -- "$fixtures/${pull_key}.json.tmp" "$fixtures/${pull_key}.json"
printf 'HTTP/2.0 2OO-bogus\r\n' >"$fixtures/${pull_key}.headers"
run_case 1
expect_log "::error::check-contract: could not read pull request ${repository}#${pr_number} (HTTP unknown): Something went wrong."
expect_no_log '2OO-bogus'
rm -f -- "$fixtures/${pull_key}.headers"
set_pull 'feat: add check-contract' "$conforming_body" someone ''

echo 'case: a Bot author read over GraphQL matches its REST login in exempt-authors'
set_pull 'build: bump a dependency' 'Bumps a thing.' 'dependabot[bot]' ''
run_case 0 'EXEMPT_AUTHORS=dependabot[bot]'
expect_output 'linkage=exempt'

echo 'case: a conforming pull request makes no REST read'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstale failure text')]"
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 0
expect_gh_call "PATCH repos/${repository}/issues/comments/1001"
if [[ "$(grep -c -- '-X GET ' "$gh_log" || true)" -ne 0 || "$(grep -c -- '-X POST graphql ' "$gh_log" || true)" -ne 1 ]]; then
  fail_case 'expected no REST read and one GraphQL read, got:' "$gh_log"
fi

echo 'case: a failing pull request reads its marker comment from the GraphQL read'
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_gh_call "PATCH repos/${repository}/issues/comments/1001"
expect_no_gh_call '-X GET '
set_comments '[]'

echo 'case: a planted marker comment from a user account does not capture the upsert'
set_comments "[$(user_comment 900 '<!-- check-contract:linkage -->\nplanted by a stranger')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_gh_call "POST repos/${repository}/issues/${pr_number}/comments"
expect_no_gh_call 'PATCH repos/'

echo 'case: the newest bot marker comment is the one edited'
set_comments "[$(bot_comment 900 '<!-- check-contract:linkage -->\nold'),$(user_comment 950 '<!-- check-contract:linkage -->\nplanted'),$(bot_comment 1200 '<!-- check-contract:linkage -->\nnewer')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_gh_call "PATCH repos/${repository}/issues/comments/1200"

echo 'case: the newest bot marker comment is selected across pages'
comments_beyond_one_page
rm -f -- "$fixtures/GET_${comments_key}.json"
printf '[[%s],[%s]]' "$(bot_comment 900 '<!-- check-contract:linkage -->\nold')" "$(bot_comment 1200 '<!-- check-contract:linkage -->\nnewer')" \
  >"$fixtures/GET_${comments_key}.pages.json"
run_case 0
expect_gh_call "PATCH repos/${repository}/issues/comments/1200 "
expect_no_gh_call 'comments/900'
rm -f -- "$fixtures/GET_${comments_key}.pages.json"

echo 'case: an attacker-controlled title is escaped inside the annotation'
set_comments '[]'
set_pull 'wip: 100% broken'$'\n''::set-output name=x::y' "$conforming_body" someone ''
run_case 1
expect_output 'title=fail'
expect_log '100%25 broken'
expect_log '%0A::set-output'

echo 'case: a malformed repository is rejected before any API call'
run_case 1 REPOSITORY='melodic-software/ci-workflows/../other'
expect_log '::error::check-contract: repository must be OWNER/REPO'
expect_no_gh_calls_at_all

echo 'case: a non-numeric pr-number is rejected before any API call'
run_case 1 PR_NUMBER='7/../8'
expect_log '::error::check-contract: pr-number must be a positive integer'
expect_no_gh_calls_at_all

echo 'case: a blocking label containing spaces is accepted and matched exactly'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do not merge'
run_case 1 'DO_NOT_MERGE_LABEL=do not merge'
expect_output 'do-not-merge=fail'
expect_log "::error::check-contract: this PR carries the 'do not merge' label; remove it to merge."

echo 'case: a similar label containing spaces does not block'
set_pull 'feat: add check-contract' "$conforming_body" someone 'do not merge yet'
run_case 0 'DO_NOT_MERGE_LABEL=do not merge'
expect_output 'do-not-merge=pass'

echo 'case: a non-ASCII linkage label is percent-encoded as UTF-8 in the DELETE path'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone 'needs-issue-linkage-é'
run_case 0 'LINKAGE_LABEL=needs-issue-linkage-é'
expect_output 'linkage=pass'
expect_gh_call "DELETE repos/${repository}/issues/${pr_number}/labels/needs-issue-linkage-%C3%A9"

echo 'case: the hold label is not checked unless enforce-hold-label is on'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone 'needs-human'
run_case 0
expect_output 'hold=skipped'
expect_no_log 'hold label'

echo 'case: enforce-hold-label fails a pull request that carries needs-human'
set_pull 'feat: add check-contract' "$conforming_body" someone 'documentation,needs-human'
run_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_output 'do-not-merge=pass'
expect_log "::error::check-contract: this PR carries the 'needs-human' hold label; a person removes it to release the hold."

echo 'case: enforce-hold-label passes a pull request without the hold label'
set_pull 'feat: add check-contract' "$conforming_body" someone 'documentation,needs-human-review'
run_case 0 ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
expect_no_log 'hold label'

echo 'case: hold-label names the label that holds'
set_pull 'feat: add check-contract' "$conforming_body" someone 'needs-human'
run_case 0 ENFORCE_HOLD_LABEL=true 'HOLD_LABEL=owner hold'
expect_output 'hold=pass'
set_pull 'feat: add check-contract' "$conforming_body" someone 'owner hold'
run_case 1 ENFORCE_HOLD_LABEL=true 'HOLD_LABEL=owner hold'
expect_output 'hold=fail'
expect_log "carries the 'owner hold' hold label"

echo 'case: an enforce-hold-label other than true or false fails before any read'
run_case 1 ENFORCE_HOLD_LABEL=True
expect_log "::error::check-contract: enforce-hold-label must be 'true' or 'false', got: True"
expect_no_gh_calls_at_all

echo 'case: a label read that fails after its resends fails the hold by name'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
printf '99\n' >"$fixtures/${pull_key}.fail-times"
run_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log "::error::check-contract: hold-label-unreadable: cannot tell whether pull request ${repository}#${pr_number} carries the 'needs-human' hold label, so this run fails; re-run this job once GitHub answers."
if [[ "$(cat "$calls/${pull_key}.count")" != 3 ]]; then
  fail_case "expected the label read to be sent 3 times, got $(cat "$calls/${pull_key}.count")"
fi
printf '99\n' >"$fixtures/${pull_key}.fail-times"
run_case 1
expect_output 'hold=skipped'
expect_no_log 'hold-label-unreadable'
printf '0\n' >"$fixtures/${pull_key}.fail-times"

echo 'case: an incomplete label page fails the hold by name'
set_pull 'feat: add check-contract' "$conforming_body" someone 'documentation'
truncate_read '.data.repository.pullRequest.labels.totalCount'
run_case 1 ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log 'hold-label-unreadable'

hold_queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"

echo 'case: a merge group with the hold off reads no merge queue'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
set_queue "1:5:needs-human" "2:${pr_number}:"
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref"
expect_output 'hold=skipped'
expect_no_gh_call 'mergeQueue'

echo 'case: a merge group fails when a pull request ahead in it carries the hold label'
set_queue "1:4:" "2:5:needs-human" "3:${pr_number}:" "4:9:needs-human"
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref" ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log "::error::check-contract: queued pull request #5 carries the 'needs-human' hold label and is in this merge group; a person removes it to release the hold."
expect_no_log 'queued pull request #4 carries'
expect_no_log 'queued pull request #9 carries'
expect_log "queued pull request #${pr_number} fails the contract"
# shellcheck disable=SC2016 # `$branch` is the GraphQL variable the query names.
expect_gh_call 'mergeQueue(branch: $branch)'
expect_gh_call '-f branch=main'

echo 'case: a merge group passes when only a pull request behind it carries the hold label'
set_queue "1:4:" "2:${pr_number}:documentation" "3:9:needs-human"
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref" ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
expect_log "check-contract: no pull request in this merge group carries the 'needs-human' hold label."

echo 'case: a merge group fails when the queued pull request itself carries the hold label'
set_queue "1:4:" "2:${pr_number}:needs-human"
run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref" ENFORCE_HOLD_LABEL=true
expect_output 'hold=fail'
expect_log "queued pull request #${pr_number} carries the 'needs-human' hold label"

echo 'case: a merge group whose queue cannot be read whole fails the hold by name'
for queue_shape in absent-entry null-queue short-labels short-entries; do
  case "$queue_shape" in
    absent-entry) set_queue "1:4:" "2:5:" ;;
    null-queue) set_queue null ;;
    short-labels)
      set_queue "1:4:" "2:${pr_number}:"
      truncate_read '.data.repository.mergeQueue.entries.nodes[0].pullRequest.labels.totalCount'
      ;;
    *)
      set_queue "1:4:" "2:${pr_number}:"
      truncate_read '.data.repository.mergeQueue.entries.totalCount'
      ;;
  esac
  run_case 1 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$hold_queue_ref" ENFORCE_HOLD_LABEL=true
  expect_output 'hold=fail'
  expect_log "::error::check-contract: hold-label-unreadable: cannot tell whether the merge queue of 'main' (pull request #${pr_number} absent from it, or its entries or their labels incomplete) carries the 'needs-human' hold label"
done
echo 'case: a merge group on a branch with a slash reads that branch queue'
set_queue "1:${pr_number}:"
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="refs/heads/gh-readonly-queue/release/v1/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567" ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
expect_gh_call '-f branch=release/v1'
clear_queue
echo 'case: action.yml still wires every consolidated input this harness exercises'
action_metadata="$script_directory/action.yml"
for input_name in token repository pr-number exempt-authors enforce-hold-label options-json; do
  if ! grep -qE "^  ${input_name}:" "$action_metadata"; then
    fail_case "action.yml declares no '${input_name}' input"
  fi
done
for environment_name in GH_TOKEN REPOSITORY PR_NUMBER ENFORCE_HOLD_LABEL EXEMPT_AUTHORS OPTIONS_JSON EVENT_NAME MERGE_GROUP_HEAD_REF; do
  if ! grep -qF "        ${environment_name}: " "$action_metadata"; then
    fail_case "action.yml does not pass '${environment_name}' to run.sh"
  fi
done
for output_name in title do-not-merge linkage hold; do
  if ! grep -qE "^  ${output_name}:" "$action_metadata"; then
    fail_case "action.yml declares no '${output_name}' output"
  fi
done
echo 'case: options-json populates policy overrides and rejects invalid payloads'
set_pull 'feat(core): add options-json' "$conforming_body" someone ''
run_case 0 'OPTIONS_JSON={"require-scope":true,"linkage-mode":"enforce"}'
expect_output 'title=pass'
expect_output 'linkage=pass'
set_pull 'feat: missing scope' "$conforming_body" someone ''
run_case 1 'OPTIONS_JSON={"require-scope":true}'
expect_output 'title=fail'
run_case 1 'OPTIONS_JSON={bad-json'
expect_log '::error::check-contract: options-json must be a JSON object'
run_case 1 'OPTIONS_JSON={"unknown-key":"value"}'
expect_log '::error::check-contract: options-json contains unsupported key(s): unknown-key'
summary_file="$temporary_directory/step-summary"
echo 'case: a passing run reports its one GraphQL read as the api-calls notice and summary line'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
: >"$summary_file"
run_case 0 GITHUB_STEP_SUMMARY="$summary_file"
expect_log '::notice title=api-calls::github-token=1 not-modified=0 graphql=1'
if ! grep -qxF 'API calls: github-token=1 not-modified=0 graphql=1' "$summary_file"; then
  fail_case 'expected the api-calls line in the step summary, got:' "$summary_file"
fi
if [[ "$(tail -n1 "$log_file")" != '::notice title=api-calls::github-token=1 not-modified=0 graphql=1' ]]; then
  fail_case 'expected the api-calls notice as the last log line' "$log_file"
fi
echo 'case: a run that fails on three 500s still reports all three reads'
printf '3\n' >"$fixtures/${pull_key}.fail-times"
run_case 1
expect_log '::notice title=api-calls::github-token=3 not-modified=0 graphql=3'
rm -f -- "$fixtures/${pull_key}.fail-times"
echo 'case: a 304 answer counts as not-modified, not as a request'
set_pull 'feat: add check-contract' 'no linkage here' someone ''
printf 'HTTP/2.0 304 Not Modified\r\n' >"$fixtures/POST_${labels_key}.headers"
run_case 0
expect_gh_call "-X POST repos/${repository}/issues/${pr_number}/labels"
expect_log "::notice title=api-calls::github-token=$(($(wc -l <"$gh_log") - 1)) not-modified=1 graphql=1"
rm -f -- "$fixtures/POST_${labels_key}.headers"
echo 'case: a paginated listing counts one request per page'
set_pull 'feat: add check-contract' 'no linkage here' someone ''
set_comments '[]'
comments_beyond_one_page
printf '[[%s],[%s],[%s]]' "$(user_comment 1 a)" "$(user_comment 2 b)" "$(user_comment 3 c)" >"$fixtures/GET_${comments_key}.pages.json"
run_case 0
expect_gh_call "-X GET repos/${repository}/issues/${pr_number}/comments"
expect_log "::notice title=api-calls::github-token=$(($(wc -l <"$gh_log") - 1 + 3)) not-modified=0 graphql=1"
rm -f -- "$fixtures/GET_${comments_key}.pages.json"
set_comments '[]'
echo 'case: an unwritable step summary changes neither the exit status nor the notice'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 0 GITHUB_STEP_SUMMARY="$temporary_directory"
expect_log '::notice title=api-calls::github-token=1 not-modified=0 graphql=1'
expect_no_log 'Is a directory'
bash "$script_directory/pr-template.test.sh" || failures=$((failures + 1))
if [[ "$failures" -gt 0 ]]; then
  echo "$failures test(s) failed."
  exit 1
fi
echo 'All check-contract tests passed.'
