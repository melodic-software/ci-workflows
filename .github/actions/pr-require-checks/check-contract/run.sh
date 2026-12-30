#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

_script_dir="${BASH_SOURCE[0]%/*}"
source_sibling() {
  # shellcheck disable=SC1090 # outside-limit: gh-preflight runs shellcheck without -x, so sibling library paths resolve dynamically from BASH_SOURCE[0].
  source "${_script_dir}/$1"
}
source_sibling ../gate-helpers.sh

if [[ -n "${OPTIONS_JSON:-}" && "$OPTIONS_JSON" != '{}' ]]; then
  if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
    echo '::error::check-contract: options-json must be a JSON object'
    exit 1
  fi
  unknown_keys="$(jq -r 'keys - ["repository","pr-number","title-mode","types","require-scope","do-not-merge-label","enforce-hold-label","hold-label","exempt-authors","allow-forks","linkage-mode","issue-ref-pattern","rate-limit-wait-seconds"] | join(", ")' <<<"$OPTIONS_JSON")"
  if [[ -n "$unknown_keys" ]]; then
    echo "::error::check-contract: options-json contains unsupported key(s): ${unknown_keys}"
    exit 1
  fi
  read_json_option "$OPTIONS_JSON" repository REPOSITORY
  read_json_option "$OPTIONS_JSON" pr-number PR_NUMBER
  read_json_option "$OPTIONS_JSON" title-mode TITLE_MODE
  read_json_option "$OPTIONS_JSON" types TYPES
  read_json_option "$OPTIONS_JSON" require-scope REQUIRE_SCOPE
  read_json_option "$OPTIONS_JSON" do-not-merge-label DO_NOT_MERGE_LABEL
  read_json_option "$OPTIONS_JSON" enforce-hold-label ENFORCE_HOLD_LABEL
  read_json_option "$OPTIONS_JSON" hold-label HOLD_LABEL
  read_json_option "$OPTIONS_JSON" exempt-authors EXEMPT_AUTHORS
  read_json_option "$OPTIONS_JSON" allow-forks ALLOW_FORKS
  read_json_option "$OPTIONS_JSON" linkage-mode LINKAGE_MODE
  read_json_option "$OPTIONS_JSON" issue-ref-pattern ISSUE_REF_PATTERN
  read_json_option "$OPTIONS_JSON" rate-limit-wait-seconds RATE_LIMIT_WAIT_SECONDS
fi

: "${REPOSITORY:?REPOSITORY is required}"

PR_NUMBER="${PR_NUMBER:-}"
TITLE_MODE="${TITLE_MODE:-enforce}"
REQUIRE_SCOPE="${REQUIRE_SCOPE:-false}"
DO_NOT_MERGE_LABEL="${DO_NOT_MERGE_LABEL:-do-not-merge}"
EXEMPT_AUTHORS="${EXEMPT_AUTHORS:-}"
LINKAGE_MODE="${LINKAGE_MODE:-advisory}"
ENFORCE_HOLD_LABEL="${ENFORCE_HOLD_LABEL:-false}"
HOLD_LABEL="${HOLD_LABEL:-needs-human}"
ALLOW_FORKS="${ALLOW_FORKS:-false}"
DEFAULT_ISSUE_REF_PATTERN='([a-z0-9_.-]+/[a-z0-9_.-]+)?#[0-9]+'
ISSUE_REF_PATTERN="${ISSUE_REF_PATTERN:-$DEFAULT_ISSUE_REF_PATTERN}"
export ISSUE_REF_PATTERN DEFAULT_ISSUE_REF_PATTERN

scratch="$(mktemp -d)"
trap 'declare -F gh_api_calls_report >/dev/null && gh_api_calls_report; rm -rf -- "$scratch"' EXIT
gh_stdout="$scratch/gh-stdout"
gh_stderr="$scratch/gh-stderr"
export gh_headers="$scratch/gh-headers"
for _lib in \
  ../gh-api.sh \
  fork-guard.sh \
  reserved-branch-guard.sh \
  title-rule.sh \
  body-findings.sh \
  linkage-contract.sh \
  merge-queue-contract.sh; do
  source_sibling "$_lib"
done

emit_output() {
  local name="$1" value="$2"
  if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
    echo "${name}=${value}" >>"$GITHUB_OUTPUT"
  fi
}

emit_results() {
  emit_output title "$1"
  emit_output do-not-merge "$2"
  emit_output linkage "$3"
  emit_output hold "$4"
  emit_output fork "$fork_result"
  emit_output reserved-branch "$reserved_branch_result"
}

write_contract_summary() {
  local scope="$1" title="$2" dnm="$3" linkage="$4" hold="$5"
  [[ -n "${GITHUB_STEP_SUMMARY:-}" && ! -d "${GITHUB_STEP_SUMMARY:-}" ]] || return 0
  {
    printf '### Pull Request Contract (%s)\n\n' "$scope"
    printf '| Check | Result |\n| --- | --- |\n'
    printf "| Fork PR Guard | \`%s\` |\n" "$fork_result"
    printf "| Reserved Branch Guard | \`%s\` |\n" "$reserved_branch_result"
    printf "| Conventional Title | \`%s\` |\n" "$title"
    printf "| Do-Not-Merge Label | \`%s\` |\n" "$dnm"
    printf "| Hold Label | \`%s\` |\n" "$hold"
    printf "| Issue Linkage (%s) | \`%s\` |\n" "$LINKAGE_MODE" "$linkage"
  } >>"$GITHUB_STEP_SUMMARY" 2>/dev/null || true
}

report_results() {
  emit_results "${@:2}"
  write_contract_summary "$@"
}

require_pattern() {
  local name="$1" value="$2" pattern="$3" shape="$4"
  if [[ ! "$value" =~ $pattern ]]; then
    echo "::error::check-contract: ${name} must be ${shape}, got: $(escape_data "$value")"
    exit 1
  fi
}

require_pattern title-mode "$TITLE_MODE" '^(enforce|off)$' "'enforce' or 'off'"
require_pattern linkage-mode "$LINKAGE_MODE" '^(advisory|enforce|off)$' "'advisory', 'enforce' or 'off'"
require_pattern require-scope "$REQUIRE_SCOPE" '^(true|false)$' "'true' or 'false'"
require_pattern enforce-hold-label "$ENFORCE_HOLD_LABEL" '^(true|false)$' "'true' or 'false'"
require_pattern allow-forks "$ALLOW_FORKS" '^(true|false)$' "'true' or 'false'"

hold_result=skipped
fork_result=skipped
reserved_branch_result=skipped
linkage_result=skipped
linkage_unchecked=false

if [[ "$ISSUE_REF_PATTERN" == *$'\n'* || "$ISSUE_REF_PATTERN" == *$'\r'* ]]; then
  echo '::error::check-contract: issue-ref-pattern must be a single line'
  exit 1
fi
if [[ "$ISSUE_REF_PATTERN" == '^'* || ("$ISSUE_REF_PATTERN" == *'$' && "$ISSUE_REF_PATTERN" != *'\$') ]]; then
  echo "::error::check-contract: issue-ref-pattern must not be anchored with ^ or \$: $(escape_data "$ISSUE_REF_PATTERN")"
  exit 1
fi
pattern_status=0
awk 'BEGIN {
  p = tolower(ENVIRON["ISSUE_REF_PATTERN"])
  gsub(/\[:upper:\]/, "[:alpha:]", p)
  if ("" ~ p || "" ~ ("(" p ")")) exit 3
}' </dev/null 2>/dev/null || pattern_status=$?
if [[ "$pattern_status" -ne 0 ]]; then
  if [[ "$pattern_status" -eq 3 ]]; then
    echo "::error::check-contract: issue-ref-pattern matches the empty string: $(escape_data "$ISSUE_REF_PATTERN")"
  else
    echo "::error::check-contract: issue-ref-pattern is not a valid extended regex: $(escape_data "$ISSUE_REF_PATTERN")"
  fi
  exit 1
fi

if [[ "${EVENT_NAME:-}" == merge_group ]]; then
  merge_group_ref_pattern='^(refs/heads/)?gh-readonly-queue/(.+)/pr-([0-9]+)-[0-9a-f]{40}$'
  if [[ ! "${MERGE_GROUP_HEAD_REF:-}" =~ $merge_group_ref_pattern ]]; then
    echo "::error::check-contract: cannot read a pull request number from the merge-group head ref '$(escape_data "${MERGE_GROUP_HEAD_REF:-}")', which GitHub writes as gh-readonly-queue/<base branch>/pr-<number>-<commit SHA>. Fix: run this action only on the merge_group event that GitHub sends, and queue the pull request again. If GitHub changed that form, correct merge_group_ref_pattern in pr-require-checks/check-contract/run.sh of melodic-software/ci-workflows. Not a fix: removing this check."
    if [[ "$ENFORCE_HOLD_LABEL" == true ]]; then
      hold_result=fail
    fi
    report_results "merge_group" skipped fail skipped "$hold_result"
    exit 1
  fi
  merge_group_branch="${BASH_REMATCH[2]}"
  PR_NUMBER="${BASH_REMATCH[3]}"
elif [[ -z "${PR_NUMBER//[[:space:]]/}" ]]; then
  echo '::notice::check-contract: no pull request in this event; nothing to check'
  report_results "no pull request" skipped skipped skipped skipped
  exit 0
fi

require_pattern repository "$REPOSITORY" '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' 'OWNER/REPO'
require_pattern pr-number "$PR_NUMBER" '^[0-9]+$' 'a positive integer'

# At most an hour, the life of a GitHub App installation token:
# https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app
require_pattern rate-limit-wait-seconds "${RATE_LIMIT_WAIT_SECONDS:-60}" '^(0|[1-9][0-9]{0,2}|[1-2][0-9]{3}|3[0-5][0-9]{2}|3600)$' 'an integer number of seconds from 0 to 3600'

check_fork_pr_guard
check_reserved_branch_guard
if [[ "$fork_result" == fail || "$reserved_branch_result" == fail ]]; then
  report_results "PR #${PR_NUMBER}" skipped skipped skipped skipped
  exit 1
fi

best_effort() {
  local description="$1"
  shift
  if ! "$@"; then
    echo "::notice::check-contract: ${description} was refused (HTTP ${GH_HTTP_STATUS:-unknown}); continuing without it"
  fi
}

# GraphQL, not `pulls/N`: its primary rate limit is separate from the REST one a burst of CI spends:
# https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api#primary-rate-limit
# shellcheck disable=SC2016 # outside-limit: GraphQL variables use literal $name syntax inside single quotes; gh-preflight runs shellcheck without org .shellcheckrc.
pr_query='query($owner: String!, $name: String!, $number: Int!, $automation: String!, $convention: String!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { title body author { __typename login } labels(first: 100) { totalCount nodes { name } } comments(last: 100) { totalCount nodes { databaseId body author { __typename } } } } pullRequestTemplates { filename body } automation: object(expression: $automation) { ... on Blob { text } } convention: object(expression: $convention) { ... on Blob { text } } } }'
pr_read="pull request ${REPOSITORY}#${PR_NUMBER}"
convention_revision=HEAD
if [[ -n "${BASE_REF:-}" ]]; then
  convention_revision="refs/heads/${BASE_REF#refs/heads/}"
fi
pr_query_variables=(-f owner="${REPOSITORY%%/*}" -f name="${REPOSITORY#*/}" -f automation="${convention_revision}:${OWN_AUTOMATION:-automation.json}" -f convention="${convention_revision}:${OWN_CONVENTION:-docs/conventions/source-control.yaml}" -F number="$PR_NUMBER")
# 100 queue entries of 100 labels stays far inside GraphQL's 500,000-node limit per call:
# https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api#node-limit
if [[ "${EVENT_NAME:-}" == merge_group ]]; then
  # shellcheck disable=SC2016 # outside-limit: GraphQL variables use literal $name syntax inside single quotes; gh-preflight runs shellcheck without org .shellcheckrc.
  pr_query='query($owner: String!, $name: String!, $number: Int!, $automation: String!, $convention: String!, $branch: String!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { title body author { __typename login } labels(first: 100) { totalCount nodes { name } } comments(last: 100) { totalCount nodes { databaseId body author { __typename } } } } pullRequestTemplates { filename body } automation: object(expression: $automation) { ... on Blob { text } } convention: object(expression: $convention) { ... on Blob { text } } mergeQueue(branch: $branch) { entries(first: 100) { totalCount nodes { position pullRequest { number title labels(first: 100) { totalCount nodes { name } } } } } } } }'
  pr_query_variables+=(-f branch="$merge_group_branch")
fi
hold_unreadable() {
  if [[ "$ENFORCE_HOLD_LABEL" == true ]]; then
    hold_result=fail
    echo "::error::check-contract: hold-label-unreadable: cannot tell whether $1 carries the '$(escape_data "$HOLD_LABEL")' hold label, so this run fails; re-run this job once GitHub answers."
  fi
}
fail_pr_unreadable() {
  hold_unreadable "$pr_read"
  emit_output hold "$hold_result"
  emit_output unreadable true
  exit 1
}
# shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
if ! gh_api POST graphql -f query="$pr_query" "${pr_query_variables[@]}"; then
  cat "$gh_stderr" >&2
  if [[ "${GH_FAILURE:-}" == rate-limit ]]; then
    echo "::error::check-contract: could not read ${pr_read} (HTTP ${GH_HTTP_STATUS:-unknown}): rate limited past rate-limit-wait-seconds; re-run this job after the limit resets"
  else
    echo "::error::check-contract: could not read ${pr_read} (HTTP ${GH_HTTP_STATUS:-unknown}): $(escape_data "${GH_MESSAGE:-}")"
  fi
  fail_pr_unreadable
fi
pr_response="$scratch/pr-response.json"
cp -- "$gh_stdout" "$pr_response"
pr_json="$scratch/pr.json"
if ! jq -e '.data.repository.pullRequest
  | select(type == "object" and (.title | type) == "string" and (.body | type) == "string"
      and (.labels.totalCount | type) == "number" and (.labels.nodes | type) == "array"
      and (.labels.totalCount == (.labels.nodes | length))
      and all(.labels.nodes[]; (.name | type) == "string"))
  | {title, body,
     user: {login: (if .author == null then "" elif .author.__typename == "Bot" then "\(.author.login)[bot]" else (.author.login // "") end)},
     labels: [.labels.nodes[] | {name}]}' <"$gh_stdout" >"$pr_json"; then
  echo "::error::check-contract: ${pr_read} read over GraphQL lacks its title, body or complete label list; failing closed"
  fail_pr_unreadable
fi
comments_json="$scratch/comments.json"
jq -e '.data.repository.pullRequest.comments
  | select((.totalCount | type) == "number" and (.nodes | type) == "array" and .totalCount == (.nodes | length)
      and all(.nodes[]; (.databaseId | type) == "number" and (.body | type) == "string"))
  | [[.nodes[] | {id: .databaseId, user: {type: (.author.__typename // "")}, body}]]' \
  <"$gh_stdout" >"$comments_json" 2>/dev/null || rm -f -- "$comments_json"

pr_title="$(jq -r .title <"$pr_json")"
pr_author="$(jq -r .user.login <"$pr_json")"
jq -r .title <"$pr_json" >"$scratch/title.txt"
jq -r .body <"$pr_json" >"$scratch/body.txt"
jq -r '.labels[].name' <"$pr_json" >"$scratch/labels.txt"

title_result=skipped
if [[ "$TITLE_MODE" == enforce ]]; then
  resolve_title_rule "$pr_response"
  title_result=pass
fi
do_not_merge_result=pass
do_not_merge_fix='Fix: resolve what the label holds the merge for; a person then removes it. An agent leaves it in place and reports that the pull request waits. Not a fix: removing or renaming the label without that person.'
hold_fix="Fix: do what the review's comment on the pull request says; a person removes a label that a person added."

if [[ "${EVENT_NAME:-}" == merge_group ]]; then
  check_merge_queue_contract "$pr_response" "$scratch" "$merge_group_branch" "$do_not_merge_fix" "$hold_fix"
fi

pr_title_problem="$(title_problem "$pr_title")"
if [[ -n "$pr_title_problem" ]]; then
  title_result=fail
  echo "::error::check-contract: the PR title ${pr_title_problem}"
fi

if grep -qxF -- "$DO_NOT_MERGE_LABEL" "$scratch/labels.txt"; then
  do_not_merge_result=fail
  echo "::error::check-contract: this PR carries the '$(escape_data "$DO_NOT_MERGE_LABEL")' label. ${do_not_merge_fix}"
fi

if [[ "$ENFORCE_HOLD_LABEL" == true ]]; then
  hold_result=pass
  if grep -qxF -- "$HOLD_LABEL" "$scratch/labels.txt"; then
    if [[ "$HOLD_LABEL" == needs-human && -n "${BASE_REF:-}" ]] && bash "$_script_dir/requires-review-status.sh" "$REPOSITORY" "$BASE_REF"; then
      hold_result=skipped
      echo "::notice::check-contract: this PR carries the 'needs-human' hold label and waits for a person; the required review status blocks the merge until then."
    else
      hold_result=fail
      echo "::error::check-contract: this PR carries the '$(escape_data "$HOLD_LABEL")' hold label. ${hold_fix}"
    fi
  fi
fi

evaluate_pr_linkage "$pr_author" "$scratch" "$pr_response"
export GH_API_RETRY_ERRORS=false
publish_linkage_comment "$scratch" "$comments_json"

report_results "PR #${PR_NUMBER}" "$title_result" "$do_not_merge_result" "$linkage_result" "$hold_result"

if [[ "$linkage_result" == fail && "$LINKAGE_MODE" == advisory ]]; then
  echo '::notice::check-contract: issue linkage is advisory in this repository; the step does not fail on it.'
fi
if [[ "$title_result" == fail || "$do_not_merge_result" == fail || "$hold_result" == fail ]] ||
  [[ "$linkage_result" == fail && "$LINKAGE_MODE" == enforce ]]; then
  exit 1
fi
if [[ "$linkage_unchecked" == true && "$LINKAGE_MODE" == enforce ]]; then
  emit_output unreadable true
  exit 1
fi
