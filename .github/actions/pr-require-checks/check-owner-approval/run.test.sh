#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repository="$(git -C "$here" rev-parse --show-toplevel)"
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
  *owner-paths.json*) answer=list-on-base ;;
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
  list_on_base "$here/owner-paths.json"
}

list_on_base() {
  jq -Rsc '{data: {repository: {base: {__typename: "Commit"}, list: {text: ., isTruncated: false}}}}' <"$1" >"$fixtures/list-on-base.json"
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

expect_output() {
  local label="$1" expected="$2"
  shift 2
  export GITHUB_OUTPUT="$scratch/output"
  : >"$GITHUB_OUTPUT"
  expect "$@"
  if [[ "$(<"$GITHUB_OUTPUT")" == "$expected" ]]; then
    echo "PASS: $label"
  else
    printf 'FAIL: %s: expected the output "%s", got "%s"\n' "$label" "$expected" "$(<"$GITHUB_OUTPUT")"
    failures=$((failures + 1))
  fi
  unset GITHUB_OUTPUT
}

gate=.github/actions/pr-require-checks/check-contract/run.sh
waits='which waits for the owner, and no administrator'

change README.md
expect_output 'an ordinary change reports no owner path' changes-owner-paths=false \
  'an ordinary change passes' 0 'changes nothing that waits for the owner'
change "README.md"$'\n'"$gate"
expect 'a gate path waits and is named with its capability' 1 "#7 changes $gate (merge-gate), $waits of this repository has approved its current commit 111111111111."
expect 'the repository name matches in any letter case' 1 "$waits" REPOSITORY=Melodic-Software/CI-Workflows
expect 'a path of one repository does not hold another' 0 'nothing that waits' REPOSITORY=melodic-software/other
change docs/review/policy.md
expect 'the review policy waits in every repository' 1 '(review-policy)' REPOSITORY=melodic-software/other
jq -c '.data.repository.pullRequest.files.nodes[0].path = "docs/review/a\nb.md"' "$fixtures/pull.json" >"$scratch/pull.json"
mv "$scratch/pull.json" "$fixtures/pull.json"
expect 'a file name with a line break waits too' 1 '(review-policy)' REPOSITORY=melodic-software/other
while IFS= read -r file; do
  change "$file"
  expect "the review reads $file, so it waits in every repository" 1 '(review-policy)' REPOSITORY=melodic-software/other
done < <(cd "$repository" && node --input-type=module -e '
  import { DEFAULT_POLICY_CASCADE_CONFIG as policy } from "#automation-core/config";
  import { DEFAULT_CRITERIA_FILE } from "./.github/actions/collect-review-standards/compose.mjs";
  console.log([DEFAULT_CRITERIA_FILE, policy.repoPolicyPath, policy.fallbackThreatModelPath, policy.nestedFilename, "src/a/" + policy.nestedFilename].join("\n"));
' || echo unread)
change docs/reviews/policy.md
expect 'a similar folder name does not wait' 0 'nothing that waits'
change .github/workflows/nested/merge-pull-request.yml
expect 'a single star and a plain path stay in their folder' 0 'nothing that waits'

change .github/approved-ceiling-raises.txt
expect 'the approved ceiling raises of the plugin repository wait' 1 '(merge-gate)' REPOSITORY=melodic-software/claude-code-plugins

change infra/rulesets/main.json
expect "a repository's own path waits" 1 "infra/rulesets/main.json (ownerApprovalPaths in automation.json), $waits" OWNER_APPROVAL_PATHS='["infra/**"]'
expect "a repository's own list adds to the shared one" 0 'nothing that waits'
expect 'two stars at the start also match the root folder' 1 'infra/rulesets/main.json' OWNER_APPROVAL_PATHS='["**/infra/**/main.json"]'

jq 'del(.repositories["melodic-software/ci-workflows"], .settings)
  | .settings = {tokens: ["capabilities"]}' "$here/owner-paths.json" >"$scratch/shortened.json"
change "$gate"
expect 'a pull request cannot shorten the list that judges it' 1 "$gate (merge-gate)" OWNER_PATHS_FILE="$scratch/shortened.json"
list_on_base "$scratch/shortened.json"
expect 'a longer list in the pull request counts at once' 1 "$gate (merge-gate)"
echo '{"data":{"repository":{"base":{"__typename":"Commit"},"list":null}}}' >"$fixtures/list-on-base.json"
expect 'the first merge has no list on the base branch' 1 "$gate (merge-gate)"
expect 'the first merge uses the list of the pull request alone' 0 'nothing that waits' OWNER_PATHS_FILE="$scratch/shortened.json"
unread_base='the list of owner paths on main could not be read'
for answer in '{"data":{"repository":{"base":null,"list":null}}}' \
  '{"data":{"repository":{"base":{"__typename":"Commit"}}}}' \
  '{"data":{"repository":{"base":{"__typename":"Commit"},"list":{"text":"{}","isTruncated":true}}}}' \
  '{"data":{"repository":{"base":{"__typename":"Commit"},"list":{"text":"{","isTruncated":false}}}}'; do
  echo "$answer" >"$fixtures/list-on-base.json"
  expect "the answer $answer for the list on the base branch stops the check" 1 "$unread_base"
done
list_on_base <(echo '{}')
expect 'an incomplete list on the base branch stops the check' 1 'the list of owner paths could not be read'
rm "$fixtures/list-on-base.json"
expect 'an unreadable list on the base branch stops the check' 1 "$unread_base" REPOSITORY=Melodic-Software/CI-Workflows
expect 'another repository runs the list of main already' 0 'nothing that waits' REPOSITORY=melodic-software/other

change "$gate" "$(review APPROVED "$head")"
expect_output 'an approved change still reports its owner path' changes-owner-paths=true \
  'an approval of the current commit releases it' 0 'owner approved commit 111111111111 of #7'
change "$gate" "$(review APPROVED "$older")"
expect_output 'a waiting change reports its owner path' changes-owner-paths=true \
  'a new commit voids an approval' 1 "$waits"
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
expect_output 'an owner path is reported before the permission is read' changes-owner-paths=true \
  'an unreadable permission stops the check' 1 'the permission of unknown could not be read'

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
expect 'a review setting waits' 1 'stages in automation.json (lanes)'
expect 'a setting that the pull request takes off the list still waits' 1 'stages in automation.json (lanes)' OWNER_PATHS_FILE="$scratch/shortened.json"
for lane in '{"capabilities":{"implement-work-item":{"enabled":true}}}' \
  '{"stages":{"work-implementation":{"enabled":true}}}' \
  '{"execution":{"stages":{"work-implementation":{"enabled":true}}}}'; do
  settings '{}' "$lane"
  for name in ci-workflows standards; do
    expect "the lane setting $lane of $name waits" 1 "$waits" REPOSITORY="melodic-software/$name"
  done
done
while IFS= read -r alias; do
  for place in '{stages: .}' '{execution: {stages: .}}' '{execution: {stageOverrides: .}}'; do
    settings '{}' "$(jq -nc --arg alias "$alias" "{(\$alias): {enabled: false}} | $place")"
    expect "the other stage name $alias in $place waits" 1 "$waits"
  done
done < <(cd "$repository" && node --input-type=module -e '
  import { ACCEPTED_STAGE_NAMES, normalizeStageKey } from "./packages/automation-core/src/shared/configuration/stage-normalization.ts";
  console.log([...ACCEPTED_STAGE_NAMES].filter((name) => normalizeStageKey(name) !== name).join("\n"));
' || echo unread)
change .github/automation.json
settings '{}' '{"stages":{"mergeRisk":{"enabled":false}}}'
expect 'the other place of the settings file waits' 1 'stages in .github/automation.json (lanes)'
change automation.json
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
expect_output 'an unreadable pull request reports nothing' '' \
  'an unreadable pull request stops the check' 1 'pull request #7 or the merge queue could not be read'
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

dead_paths() {
  local name="$1" root="$2" list="$3"
  git -C "$root" ls-files -z | jq -L "$here" -Rrs --arg name "$name" --slurpfile list "$list" 'include "owner-approval";
    split("\u0000") as $files | $list[0].repositories[$name][][]
    | glob_regex as $regex | select(any($files[]; test($regex; "p")) | not)'
}

expect_dead_paths() {
  local label="$1" expected="$2" actual
  shift 2
  actual="$(dead_paths "$@")"
  if [[ "$actual" == "$expected" ]]; then
    echo "PASS: $label"
  else
    printf 'FAIL: %s: expected these paths without a file: "%s", got:\n%s\n' "$label" "$expected" "$actual"
    failures=$((failures + 1))
  fi
}

jq -n '{repositories: {demo: {tokens: [".github/actions", ".github/actions/**", "absent.json"]}}}' >"$scratch/folder.json"
expect_dead_paths 'a folder without /** and an absent file protect nothing' $'.github/actions\nabsent.json' demo "$repository" "$scratch/folder.json"
expect_dead_paths 'every listed path of ci-workflows matches a file' '' melodic-software/ci-workflows "$repository" "$here/owner-paths.json"
if [[ -n "${REAL_STANDARDS_ROOT:-}" ]]; then
  expect_dead_paths 'every listed path of standards matches a file' '' melodic-software/standards "$REAL_STANDARDS_ROOT" "$here/owner-paths.json"
else
  echo 'REAL_STANDARDS_ROOT unset: skipped the listed paths of melodic-software/standards.'
fi

[[ "$failures" -eq 0 ]]
