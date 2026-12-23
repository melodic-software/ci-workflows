#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
failures=0
head=1111111111111111111111111111111111111111
older=2222222222222222222222222222222222222222
fixtures="$scratch/fixtures"
mkdir -p "$scratch/bin"

cat >"$scratch/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
call="$*"
case "$call" in
  *mergeQueue*) answer=queue ;;
  *isTruncated*) answer=settings ;;
  *graphql*) answer=pull ;;
  */files\?*) answer=files ;;
  */compare/*) answer=compare ;;
  */collaborators/*) answer="${call#*/collaborators/}" answer="permission-${answer%%/*}" ;;
esac
if [[ ! -f "$FIXTURES/$answer.json" ]]; then
  echo "gh: Not Found (HTTP 404)" >&2
  exit 1
fi
if [[ "$call" == *" -i"* ]]; then
  printf 'HTTP/2.0 200 OK\r\n\r\n'
fi
cat "$FIXTURES/$answer.json"
STUB
chmod +x "$scratch/bin/gh"

review() {
  jq -nc --arg state "$1" --arg commit "$2" --arg body "${3:-}" --arg login "${4:-owner}" --argjson edited "${5:-null}" --arg type "${6:-User}" \
    '{state: $state, body: $body, lastEditedAt: $edited, author: {__typename: $type, login: $login}, commit: {oid: $commit}}'
}

pull() {
  local number="$1" files="$2"
  shift 2
  jq -nc --argjson number "$number" --arg head "$head" --arg files "$files" --args '
    ($files / "\n" | map(select(. != "")) | map(if startswith("renamed ") then {path: .[8:], changeType: "RENAMED"} else {path: ., changeType: "MODIFIED"} end)) as $nodes
    | {number: $number, headRefOid: $head, changedFiles: ($nodes | length), files: {nodes: $nodes}, reviews: {nodes: ($ARGS.positional | map(fromjson))}}' "$@"
}

change() {
  rm -rf -- "$fixtures"
  mkdir -p "$fixtures"
  printf '{"permission":"admin"}' >"$fixtures/permission-owner.json"
  printf '{"permission":"write"}' >"$fixtures/permission-member.json"
  printf '{"merge_base_commit":{"sha":"%s"}}' "$older" >"$fixtures/compare.json"
  jq -c '{data: {repository: {pullRequest: .}}}' <<<"$(pull 7 "$@")" >"$fixtures/pull.json"
}

queue() {
  printf '%s\n' "$@" | jq -sc '{data: {repository: {mergeQueue: {entries: {totalCount: length, nodes: (to_entries | map({position: (.key + 1), pullRequest: .value}))}}}}}' >"$fixtures/queue.json"
}

settings() {
  jq -nc --arg before "$1" --arg after "$2" '{data: {repository: ({before: $before, after: $after} | map_values(if . == "" then null else {text: ., isTruncated: false} end))}}' >"$fixtures/settings.json"
}

expect() {
  local label="$1" status="$2" text="$3" actual=0 out
  shift 3
  out="$(env PATH="$scratch/bin:$PATH" FIXTURES="$fixtures" GH_TOKEN=fixture GH_API_RETRY_BASE_SECONDS=0 \
    REPOSITORY=melodic-software/ci-workflows EVENT_NAME=pull_request PR_NUMBER=7 BASE_REF=main "$@" bash "$here/run.sh" 2>&1)" || actual=$?
  if [[ "$actual" == "$status" && "$out" == *"$text"* ]]; then
    echo "PASS: $label"
  else
    printf 'FAIL: %s: expected exit %s and "%s", got exit %s:\n%s\n' "$label" "$status" "$text" "$actual" "$out"
    failures=$((failures + 1))
  fi
}

gate=.github/actions/pr-require-checks/check-contract/run.sh
waits='which waits for the owner, and no administrator'

change README.md
expect 'an ordinary change passes' 0 'changes nothing that waits for the owner'
change "README.md"$'\n'"$gate"
expect 'a gate path waits and is named with its capability' 1 "#7 changes $gate (merge-gate), $waits of this repository has approved its current commit 111111111111."
expect 'the repository name matches in any letter case' 1 "$waits" REPOSITORY=Melodic-Software/CI-Workflows
expect 'a path of one repository does not hold another' 0 'nothing that waits' REPOSITORY=melodic-software/other
change docs/review/policy.md
expect 'the review policy waits in every repository' 1 '(review-policy)' REPOSITORY=melodic-software/other
jq -c '.data.repository.pullRequest.files.nodes[0].path = "docs/review/a\nb.md"' "$fixtures/pull.json" >"$scratch/pull.json"
mv "$scratch/pull.json" "$fixtures/pull.json"
expect 'a file name with a line break waits too' 1 '(review-policy)' REPOSITORY=melodic-software/other
change docs/reviews/policy.md
expect 'a similar folder name does not wait' 0 'nothing that waits'
change .github/workflows/nested/merge-pull-request.yml
expect 'a single star and a plain path stay in their folder' 0 'nothing that waits'

change infra/rulesets/main.json
expect "a repository's own path waits" 1 "infra/rulesets/main.json (ownerApprovalPaths in automation.json), $waits" OWNER_APPROVAL_PATHS='["infra/**"]'
expect "a repository's own list adds to the shared one" 0 'nothing that waits'

change "$gate" "$(review APPROVED "$head")"
expect 'an approval of the current commit releases it' 0 'owner approved commit 111111111111 of #7'
change "$gate" "$(review APPROVED "$older")"
expect 'a new commit voids an approval' 1 "$waits"
change "$gate" "$(review COMMENTED "$head" $'/owner-approve\r\nread it all')"
expect 'the phrase releases a pull request of the owner' 0 'owner approved commit'
change "$gate" "$(review COMMENTED "$older" /owner-approve)"
expect 'a new commit voids the phrase' 1 "$waits"
for body in '' 'looks good' '> /owner-approve' '/owner-approved' $'text\n/owner-approve'; do
  change "$gate" "$(review COMMENTED "$head" "$body")"
  expect "the comment '${body//$'\n'/ }' is no approval" 1 "$waits"
done
change "$gate" "$(review COMMENTED "$head" /owner-approve owner '"2026-12-23T00:00:00Z"')"
expect 'an edited comment is no approval' 1 "$waits"
change "$gate" "$(review DISMISSED "$head" /owner-approve)"
expect 'a dismissed review is no approval' 1 "$waits"
change "$gate" "$(review APPROVED "$head" '' member)"
expect 'a member without administrator rights cannot approve' 1 "$waits"
change "$gate" "$(review APPROVED "$head" '' owner null Bot)"
expect 'an app cannot approve' 1 "$waits"
change "$gate" "$(review APPROVED "$head")" "$(review CHANGES_REQUESTED "$head")"
expect 'a later refusal ends an approval' 1 "$waits"
change "$gate" "$(review CHANGES_REQUESTED "$head")" "$(review APPROVED "$head")" "$(review COMMENTED "$head" thanks)"
expect 'the last verdict counts, not a later remark' 0 'owner approved commit'
change "$gate" "$(review APPROVED "$head" '' unknown)"
expect 'an unreadable permission stops the check' 1 'the permission of unknown could not be read'

change 'renamed docs/old.md'
printf '[[{"filename":"docs/old.md","previous_filename":"docs/review/policy.md"}]]' >"$fixtures/files.json"
expect 'a path that a rename removes waits' 1 'changes docs/review/policy.md (review-policy)'
printf '[[],[]]' >"$fixtures/files.json"
expect 'a file list that GitHub cuts off waits' 1 'more files than GitHub lists'
rm "$fixtures/files.json"
expect 'an unreadable file list stops the check' 1 'the file list of #7 could not be read'

change automation.json
settings '{"checks":{"languages":["go"],"prContract":{"draft":"allow"}}}' '{"checks":{"languages":["shell"],"prContract":{"draft":"allow"}}}'
expect 'an unrelated setting passes' 0 'nothing that waits'
settings '{"stages":{"code-review":{"enabled":true}}}' '{"stages":{"code-review":{"enabled":false}}}'
expect 'a review setting waits' 1 'stages.code-review in automation.json (review-policy)'
settings '{"checks":{"prContract":{"ownerApprovalPaths":["a"]}}}' '{}'
expect 'taking a path out of the own list waits' 1 'checks.prContract in automation.json (merge-gate)'
for after in '' '{' '{"stages":1}'; do
  settings '{"stages":{"code-review":{"enabled":true}}}' "$after"
  expect "settings that became '$after' wait" 1 "$waits"
done
rm "$fixtures/settings.json"
expect 'unreadable settings stop the check' 1 'automation.json could not be read'

change README.md
queued=(EVENT_NAME=merge_group PR_NUMBER= BASE_REF=refs/heads/main "MERGE_GROUP_HEAD_REF=refs/heads/gh-readonly-queue/main/pr-7-$head")
queue "$(pull 4 "$gate")" "$(pull 7 README.md)" "$(pull 9 README.md)"
expect 'an entry ahead in the merge queue holds the group' 1 '#4 changes' "${queued[@]}"
queue "$(pull 7 README.md)" "$(pull 9 "$gate")"
expect 'an entry behind does not' 0 '#7 changes nothing' "${queued[@]}"
queue "$(pull 9 README.md)"
expect 'a pull request that is not in its queue stops the check' 1 'could not be read' "${queued[@]}"
expect 'a foreign merge-group ref stops the check' 1 'names no pull request' "${queued[@]}" MERGE_GROUP_HEAD_REF=refs/heads/main
expect 'an event without a pull request has nothing to check' 0 'nothing to check' EVENT_NAME=push PR_NUMBER=

rm "$fixtures/pull.json"
expect 'an unreadable pull request stops the check' 1 'pull request #7 or the merge queue could not be read'
change README.md
unreadable='the list of owner paths could not be read'
printf '{' >"$scratch/broken.json"
: >"$scratch/empty.json"
jq 'del(.repositories)' "$here/owner-paths.json" >"$scratch/incomplete.json"
jq '.everyRepository["review-policy"] = "docs/review/**"' "$here/owner-paths.json" >"$scratch/text.json"
for list in missing broken empty incomplete text; do
  expect "a list that is $list stops the check" 1 "$unreadable" OWNER_PATHS_FILE="$scratch/$list.json"
done
expect 'an unreadable own list stops the check' 1 "$unreadable" OWNER_APPROVAL_PATHS='['
expect 'an own list that never arrived stops the check' 1 "$unreadable" OWNER_APPROVAL_PATHS=

while IFS= read -r pattern; do
  if [[ -z "$(git -C "$here" ls-files ":(top,glob)$pattern" ":(top,glob)$pattern/*")" ]]; then
    echo "FAIL: no file of this repository matches the listed path $pattern"
    failures=$((failures + 1))
  fi
done < <(jq -r '.repositories["melodic-software/ci-workflows"], .everyRepository | .[][]' "$here/owner-paths.json")

[[ "$failures" -eq 0 ]]
