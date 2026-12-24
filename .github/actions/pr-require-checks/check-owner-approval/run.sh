#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

action_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../gate-helpers.sh
source "$action_directory/../gate-helpers.sh"

APPROVAL_PHRASE=/owner-approve
LIST_REPOSITORY=melodic-software/ci-workflows
LIST_PATH=.github/actions/pr-require-checks/check-owner-approval/owner-paths.json
OWNER_PATHS_FILE="${OWNER_PATHS_FILE:-$action_directory/owner-paths.json}"

reading=""

stop() {
  echo "::error::check-owner-approval: $(escape_annotation "$1"), so this check cannot tell whether the change waits for the owner. Fix: $(escape_annotation "$2"). Not a fix: removing this check."
  exit 1
}

scratch="$(mktemp -d)"
finish() {
  if declare -F gh_api_calls_report >/dev/null; then
    gh_api_calls_report
  fi
  rm -rf -- "$scratch"
  if [[ -n "$reading" ]]; then
    stop "${reading} could not be read" 're-run this job. If it fails again, report the error'
  fi
}
trap finish EXIT
export gh_stdout="$scratch/gh-stdout" gh_stderr="$scratch/gh-stderr" gh_headers="$scratch/gh-headers"
# shellcheck source=../gh-api.sh
source "$action_directory/../gh-api.sh"

[[ "${REPOSITORY:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || stop "the repository '${REPOSITORY:-}' is not OWNER/REPO" 'run this action in a GitHub Actions job, which supplies it'

queued=false
if [[ "${EVENT_NAME:-}" == merge_group ]]; then
  queued=true
  if [[ ! "${MERGE_GROUP_HEAD_REF:-}" =~ ^(refs/heads/)?gh-readonly-queue/(.+)/pr-([0-9]+)-[0-9a-f]{40}$ ]]; then
    stop "the merge-group ref '${MERGE_GROUP_HEAD_REF:-}' names no pull request" 'queue the pull request again'
  fi
  PR_NUMBER="${BASH_REMATCH[3]}"
elif [[ -z "${PR_NUMBER:-}" ]]; then
  echo '::notice::check-owner-approval: no pull request in this event; nothing to check'
  exit 0
fi
[[ "$PR_NUMBER" =~ ^[1-9][0-9]*$ ]] || stop "the pull request number '${PR_NUMBER}' is not a number" 'run this action on a pull_request or merge_group event'
base_branch="${BASE_REF:-}"
base_branch="${base_branch#refs/heads/}"
[[ -n "$base_branch" ]] || stop 'the event names no base branch' 'run this action on a pull_request or merge_group event'

repository_variables=(-f owner="${REPOSITORY%%/*}" -f name="${REPOSITORY#*/}")
lists_on_base="$scratch/lists-on-base.json"
echo '[]' >"$lists_on_base"
if [[ "${REPOSITORY,,}" == "$LIST_REPOSITORY" ]]; then
  reading="the list of owner paths on ${base_branch}"
  gh_api POST graphql -f query="query(\$owner: String!, \$name: String!, \$base: String!, \$list: String!) { repository(owner: \$owner, name: \$name) { base: object(expression: \$base) { __typename } list: object(expression: \$list) { ... on Blob { text isTruncated } } } }" \
    "${repository_variables[@]}" -f base="refs/heads/${base_branch}" -f list="refs/heads/${base_branch}:${LIST_PATH}"
  jq -L "$action_directory" -ce 'include "owner-approval"; lists_on_base' <"$gh_stdout" >"$lists_on_base"
  reading=""
fi

rules="$scratch/rules.json"
if ! jq -L "$action_directory" -c --arg repository "$REPOSITORY" --argjson own "${OWNER_APPROVAL_PATHS-[]}" --slurpfile base "$lists_on_base" \
  'include "owner-approval"; [., $base[0][]] | rules($repository; $own)' <"$OWNER_PATHS_FILE" >"$rules" || [[ ! -s "$rules" ]]; then
  stop 'the list of owner paths could not be read' "repair owner-paths.json in pr-require-checks/check-owner-approval of ${LIST_REPOSITORY}, or checks.prContract.ownerApprovalPaths in automation.json on the base branch"
fi

if [[ "$queued" == true ]]; then
  query="query(\$owner: String!, \$name: String!, \$branch: String!) { repository(owner: \$owner, name: \$name) { mergeQueue(branch: \$branch) { entries(first: 100) { totalCount nodes { position pullRequest { number headRefOid changedFiles files(first: 100) { nodes { path changeType } } reviews(last: 100) { nodes { state body lastEditedAt author { __typename login } commit { oid } } } } } } } } }"
  pull_variables=(-f branch="$base_branch")
else
  query="query(\$owner: String!, \$name: String!, \$number: Int!) { repository(owner: \$owner, name: \$name) { pullRequest(number: \$number) { number headRefOid changedFiles files(first: 100) { nodes { path changeType } } reviews(last: 100) { nodes { state body lastEditedAt author { __typename login } commit { oid } } } } } }"
  pull_variables=(-F number="$PR_NUMBER")
fi
pulls="$scratch/pulls.jsonl"
reading="pull request #${PR_NUMBER} or the merge queue"
gh_api POST graphql -f query="$query" "${repository_variables[@]}" "${pull_variables[@]}"
jq -L "$action_directory" -ce --argjson number "$PR_NUMBER" --argjson queued "$queued" \
  'include "owner-approval"; listed_pulls($number; $queued)[]' <"$gh_stdout" >"$pulls"
reading=""

changed_paths() {
  local pull="$1" number listed="$scratch/listed.json"
  if jq -e '.changedFiles == (.files.nodes | length) and all(.files.nodes[]; .changeType != "RENAMED" and .changeType != "COPIED")' <<<"$pull" >/dev/null; then
    jq -c '[.files.nodes[].path]' <<<"$pull" >"$paths"
    return
  fi
  number="$(jq -r .number <<<"$pull")"
  reading="the file list of #${number}"
  gh_api GET "repos/${REPOSITORY}/pulls/${number}/files?per_page=100" --paginate --slurp
  jq -ce add <"$gh_stdout" >"$listed"
  reading=""
  jq -c '[.[] | .filename, .previous_filename // empty]' <"$listed" >"$paths"
  if [[ "$(jq length <"$listed")" != "$(jq .changedFiles <<<"$pull")" ]]; then
    jq -nc '[{capability: "unlisted files", what: "more files than GitHub lists"}]' >>"$held"
  fi
}

changed_settings() {
  local pull="$1" file head merge_base
  head="$(jq -r .headRefOid <<<"$pull")"
  while IFS= read -r file; do
    reading="$file"
    gh_api GET "repos/${REPOSITORY}/compare/$(jq -rn --arg branch "$base_branch" '$branch | @uri')...${head}?per_page=1"
    merge_base="$(jq -re .merge_base_commit.sha <"$gh_stdout")"
    gh_api POST graphql -f query="query(\$owner: String!, \$name: String!, \$before: String!, \$after: String!) { repository(owner: \$owner, name: \$name) { before: object(expression: \$before) { ... on Blob { text isTruncated } } after: object(expression: \$after) { ... on Blob { text isTruncated } } } }" \
      "${repository_variables[@]}" -f before="${merge_base}:${file}" -f after="${head}:${file}"
    jq -L "$action_directory" -c --slurpfile rules "$rules" --arg path "$file" \
      'include "owner-approval"; .data.repository | held_settings($rules[0]; .before; .after; $path)' <"$gh_stdout" >>"$held"
    reading=""
  done < <(jq -r '.[] | select(. == "automation.json" or . == ".github/automation.json")' <"$paths")
}

find_approver() {
  local pull="$1" login
  approver=""
  while IFS= read -r login; do
    reading="the permission of ${login}"
    gh_api GET "repos/${REPOSITORY}/collaborators/${login}/permission"
    reading=""
    if jq -e '.permission == "admin"' <"$gh_stdout" >/dev/null; then
      approver="$login"
      return
    fi
  done < <(jq -L "$action_directory" -r --arg phrase "$APPROVAL_PHRASE" 'include "owner-approval"; approvers($phrase)' <<<"$pull")
}

paths="$scratch/paths.json"
held="$scratch/held.jsonl"
result=0
changes_owner_paths=false
while IFS= read -r pull; do
  : >"$held"
  changed_paths "$pull"
  jq -L "$action_directory" -c --slurpfile rules "$rules" 'include "owner-approval"; held_paths($rules[0])' <"$paths" >>"$held"
  changed_settings "$pull"
  number="$(jq -r .number <<<"$pull")"
  head="$(jq -r '.headRefOid[:12]' <<<"$pull")"
  reasons="$(jq -rs 'add | group_by(.capability) | map("\(.[0].what)\(if length > 1 then " and \(length - 1) more" else "" end) (\(.[0].capability))") | join(", ")' <"$held")"
  if [[ -z "$reasons" ]]; then
    echo "check-owner-approval: #${number} changes nothing that waits for the owner."
    continue
  fi
  changes_owner_paths=true
  echo 'changes-owner-paths=true' >>"${GITHUB_OUTPUT:-/dev/null}"
  find_approver "$pull"
  if [[ -n "$approver" ]]; then
    echo "check-owner-approval: ${approver} approved commit ${head} of #${number}, which changes ${reasons}."
  else
    result=1
    echo "::error::check-owner-approval: #${number} changes $(escape_annotation "$reasons"), which waits for the owner, and no administrator of this repository has approved its current commit ${head}. Fix: the owner reads the change and submits a review on that commit, \"Approve\", or on their own pull request \"Comment\" with ${APPROVAL_PHRASE} as the first line; then re-run this job. A new commit needs a new approval. An agent never writes that review: it reports that the pull request waits. Not a fix: removing this check or the entry in its list."
  fi
done <"$pulls"
[[ "$changes_owner_paths" == true ]] || echo 'changes-owner-paths=false' >>"${GITHUB_OUTPUT:-/dev/null}"
[[ "$result" -eq 0 ]]
