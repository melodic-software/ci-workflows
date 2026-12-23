#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

if [[ -n "${OPTIONS_JSON:-}" ]]; then
  if ! jq -e 'type == "object"' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
    echo '::error::check-contract: options-json must be a JSON object'
    exit 1
  fi
  unknown_keys="$(jq -r 'keys - ["repository","pr-number","types","require-scope","do-not-merge-label","enforce-hold-label","hold-label","exempt-authors","allow-forks","linkage-label","linkage-mode","issue-ref-pattern","pr-template-path","rate-limit-wait-seconds"] | join(", ")' <<<"$OPTIONS_JSON")"
  if [[ -n "$unknown_keys" ]]; then
    echo "::error::check-contract: options-json contains unsupported key(s): ${unknown_keys}"
    exit 1
  fi
  read_contract_option() {
    local key="$1" target="$2" val
    if jq -e --arg k "$key" 'has($k) and (.[$k] != null)' <<<"$OPTIONS_JSON" >/dev/null 2>&1; then
      val="$(jq -r --arg k "$key" '.[$k] | tostring' <<<"$OPTIONS_JSON")"
      printf -v "$target" '%s' "$val"
    fi
  }
  read_contract_option repository REPOSITORY
  read_contract_option pr-number PR_NUMBER
  read_contract_option types TYPES
  read_contract_option require-scope REQUIRE_SCOPE
  read_contract_option do-not-merge-label DO_NOT_MERGE_LABEL
  read_contract_option enforce-hold-label ENFORCE_HOLD_LABEL
  read_contract_option hold-label HOLD_LABEL
  read_contract_option exempt-authors EXEMPT_AUTHORS
  read_contract_option allow-forks ALLOW_FORKS
  read_contract_option linkage-label LINKAGE_LABEL
  read_contract_option linkage-mode LINKAGE_MODE
  read_contract_option issue-ref-pattern ISSUE_REF_PATTERN
  read_contract_option pr-template-path PR_TEMPLATE_PATH
  read_contract_option rate-limit-wait-seconds RATE_LIMIT_WAIT_SECONDS
fi

TYPES="${TYPES-build,chore,ci,docs,feat,fix,perf,refactor,revert,security,style,test}"
: "${REPOSITORY:?REPOSITORY is required}"
: "${TYPES:?TYPES is required}"

PR_NUMBER="${PR_NUMBER:-}"
REQUIRE_SCOPE="${REQUIRE_SCOPE:-false}"
DO_NOT_MERGE_LABEL="${DO_NOT_MERGE_LABEL:-do-not-merge}"
EXEMPT_AUTHORS="${EXEMPT_AUTHORS:-}"
LINKAGE_LABEL="${LINKAGE_LABEL:-needs-issue-linkage}"
LINKAGE_MODE="${LINKAGE_MODE:-advisory}"
ENFORCE_HOLD_LABEL="${ENFORCE_HOLD_LABEL:-false}"
HOLD_LABEL="${HOLD_LABEL:-needs-human}"
ALLOW_FORKS="${ALLOW_FORKS:-false}"
DEFAULT_ISSUE_REF_PATTERN='([a-z0-9_.-]+/[a-z0-9_.-]+)?#[0-9]+'
ISSUE_REF_PATTERN="${ISSUE_REF_PATTERN:-$DEFAULT_ISSUE_REF_PATTERN}"
PR_TEMPLATE_PATH="${PR_TEMPLATE_PATH:-}"
export ISSUE_REF_PATTERN DEFAULT_ISSUE_REF_PATTERN

LINKAGE_MARKER='<!-- check-contract:linkage -->'

scratch="$(mktemp -d)"
trap 'declare -F gh_api_calls_report >/dev/null && gh_api_calls_report; rm -rf -- "$scratch"' EXIT
gh_stdout="$scratch/gh-stdout"
gh_stderr="$scratch/gh-stderr"
# shellcheck disable=SC2034 # Read by sourced ../gh-api.sh.
gh_headers="$scratch/gh-headers"
# shellcheck source=../gh-api.sh
source "${BASH_SOURCE[0]%/*}/../gh-api.sh"
# shellcheck source=fork-guard.sh
source "${BASH_SOURCE[0]%/*}/fork-guard.sh"
# shellcheck source=reserved-branch-guard.sh
source "${BASH_SOURCE[0]%/*}/reserved-branch-guard.sh"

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

escape_annotation() {
  local text="$1"
  text="${text//'%'/%25}"
  text="${text//$'\r'/%0D}"
  text="${text//$'\n'/%0A}"
  printf '%s' "$text"
}

require_pattern() {
  local name="$1" value="$2" pattern="$3" shape="$4"
  if [[ ! "$value" =~ $pattern ]]; then
    echo "::error::check-contract: ${name} must be ${shape}, got: $(escape_annotation "$value")"
    exit 1
  fi
}

url_encode() {
  jq -rn --arg text "$1" '$text|@uri'
}

require_pattern linkage-mode "$LINKAGE_MODE" '^(advisory|enforce)$' "'advisory' or 'enforce'"
require_pattern require-scope "$REQUIRE_SCOPE" '^(true|false)$' "'true' or 'false'"
require_pattern enforce-hold-label "$ENFORCE_HOLD_LABEL" '^(true|false)$' "'true' or 'false'"
require_pattern allow-forks "$ALLOW_FORKS" '^(true|false)$' "'true' or 'false'"

hold_result=skipped
fork_result=skipped
reserved_branch_result=skipped

if [[ "$ISSUE_REF_PATTERN" == *$'\n'* || "$ISSUE_REF_PATTERN" == *$'\r'* ]]; then
  echo '::error::check-contract: issue-ref-pattern must be a single line'
  exit 1
fi
if [[ "$PR_TEMPLATE_PATH" == *$'\n'* || "$PR_TEMPLATE_PATH" == *$'\r'* ]]; then
  echo '::error::check-contract: pr-template-path must be a single line'
  exit 1
fi
if [[ "$ISSUE_REF_PATTERN" == '^'* || ("$ISSUE_REF_PATTERN" == *'$' && "$ISSUE_REF_PATTERN" != *'\$') ]]; then
  echo "::error::check-contract: issue-ref-pattern must not be anchored with ^ or \$: $(escape_annotation "$ISSUE_REF_PATTERN")"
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
    echo "::error::check-contract: issue-ref-pattern matches the empty string: $(escape_annotation "$ISSUE_REF_PATTERN")"
  else
    echo "::error::check-contract: issue-ref-pattern is not a valid extended regex: $(escape_annotation "$ISSUE_REF_PATTERN")"
  fi
  exit 1
fi

if [[ "${EVENT_NAME:-}" == merge_group ]]; then
  merge_group_ref_pattern='^(refs/heads/)?gh-readonly-queue/(.+)/pr-([0-9]+)-[0-9a-f]{40}$'
  if [[ ! "${MERGE_GROUP_HEAD_REF:-}" =~ $merge_group_ref_pattern ]]; then
    echo "::error::check-contract: cannot read a pull request number from the merge-group head ref '$(escape_annotation "${MERGE_GROUP_HEAD_REF:-}")', which GitHub writes as gh-readonly-queue/<base branch>/pr-<number>-<commit SHA>. Fix: run this action only on the merge_group event that GitHub sends, and queue the pull request again. If GitHub changed that form, correct merge_group_ref_pattern in pr-require-checks/check-contract/run.sh of melodic-software/ci-workflows. Not a fix: removing this check."
    if [[ "$ENFORCE_HOLD_LABEL" == true ]]; then
      hold_result=fail
    fi
    emit_results skipped fail skipped "$hold_result"
    write_contract_summary "merge_group" skipped fail skipped "$hold_result"
    exit 1
  fi
  merge_group_branch="${BASH_REMATCH[2]}"
  PR_NUMBER="${BASH_REMATCH[3]}"
elif [[ -z "${PR_NUMBER//[[:space:]]/}" ]]; then
  echo '::notice::check-contract: no pull request in this event; nothing to check'
  emit_results skipped skipped skipped skipped
  write_contract_summary "no pull request" skipped skipped skipped skipped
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
  emit_results skipped skipped skipped skipped
  write_contract_summary "PR #${PR_NUMBER}" skipped skipped skipped skipped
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
# shellcheck disable=SC2016 # `$owner`, `$name` and `$number` are GraphQL variables.
pr_query='query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { title body author { __typename login } labels(first: 100) { totalCount nodes { name } } comments(last: 100) { totalCount nodes { databaseId body author { __typename } } } } pullRequestTemplates { filename body } } }'
pr_read="pull request ${REPOSITORY}#${PR_NUMBER}"
pr_query_variables=(-f owner="${REPOSITORY%%/*}" -f name="${REPOSITORY#*/}" -F number="$PR_NUMBER")
# 100 queue entries of 100 labels stays far inside GraphQL's 500,000-node limit per call:
# https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api#node-limit
if [[ "${EVENT_NAME:-}" == merge_group ]]; then
  # shellcheck disable=SC2016 # `$owner`, `$name`, `$number` and `$branch` are GraphQL variables.
  pr_query='query($owner: String!, $name: String!, $number: Int!, $branch: String!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { title body author { __typename login } labels(first: 100) { totalCount nodes { name } } comments(last: 100) { totalCount nodes { databaseId body author { __typename } } } } pullRequestTemplates { filename body } mergeQueue(branch: $branch) { entries(first: 100) { totalCount nodes { position pullRequest { number title labels(first: 100) { totalCount nodes { name } } } } } } } }'
  pr_query_variables+=(-f branch="$merge_group_branch")
fi
hold_unreadable() {
  if [[ "$ENFORCE_HOLD_LABEL" == true ]]; then
    hold_result=fail
    echo "::error::check-contract: hold-label-unreadable: cannot tell whether $1 carries the '$(escape_annotation "$HOLD_LABEL")' hold label, so this run fails; re-run this job once GitHub answers."
  fi
}
fail_pr_unreadable() {
  hold_unreadable "$pr_read"
  emit_output hold "$hold_result"
  exit 1
}
# shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
if ! gh_api POST graphql -f query="$pr_query" "${pr_query_variables[@]}"; then
  cat "$gh_stderr" >&2
  if [[ "$GH_FAILURE" == rate-limit ]]; then
    echo "::error::check-contract: could not read ${pr_read} (HTTP ${GH_HTTP_STATUS}): rate limited past rate-limit-wait-seconds; re-run this job after the limit resets"
  else
    echo "::error::check-contract: could not read ${pr_read} (HTTP ${GH_HTTP_STATUS:-unknown}): $(escape_annotation "$GH_MESSAGE")"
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
jq -r .body <"$pr_json" >"$scratch/body.txt"
jq -r '.labels[].name' <"$pr_json" >"$scratch/labels.txt"

types_list="$(printf '%s' "$TYPES" | tr ',' '\n' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' | grep -v '^$' || true)"
if [[ -z "$types_list" ]]; then
  echo "::error::check-contract: types is empty; list at least one allowed Conventional Commits type"
  exit 1
fi
types_alternation="$(printf '%s' "$types_list" | paste -sd '|' -)"
types_human="${types_alternation//|/, }"

# shellcheck disable=SC2016 # the backticks are Markdown code spans in a message, not command substitution.
if [[ "$REQUIRE_SCOPE" == true ]]; then
  title_regex="^((${types_alternation})\([^)]+\)!?: +|Revert \")[^[:space:]]"
  scope_hint='a scope is REQUIRED, e.g. `feat(api): add the widget endpoint`'
else
  title_regex="^((${types_alternation})(\([^)]+\))?!?: +|Revert \")[^[:space:]]"
  scope_hint='an optional scope may follow the type, e.g. `feat(api): add the widget endpoint`'
fi

title_result=pass
do_not_merge_result=pass
do_not_merge_fix='Fix: resolve what the label holds the merge for; a person then removes it. An agent leaves it in place and reports that the pull request waits. Not a fix: removing or renaming the label without that person.'

# A merge group also merges every pull request ahead of it, so title, do-not-merge, and hold are read for each of them:
# https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue
if [[ "${EVENT_NAME:-}" == merge_group ]]; then
  queue_entries_json="$scratch/queue-entries.json"
  if ! jq -e --argjson number "$PR_NUMBER" '
    .data.repository.mergeQueue.entries
    | select(type == "object" and (.totalCount | type) == "number" and (.nodes | type) == "array"
        and .totalCount == (.nodes | length)
        and all(.nodes[]; (.position | type) == "number" and (.position | floor == .) and .position >= 1
          and (.pullRequest | type) == "object"
          and (.pullRequest.number | type) == "number" and (.pullRequest.number | floor == .) and .pullRequest.number >= 1
          and (.pullRequest.title | type) == "string"
          and (.pullRequest.labels.totalCount | type) == "number" and (.pullRequest.labels.nodes | type) == "array"
          and .pullRequest.labels.totalCount == (.pullRequest.labels.nodes | length)
          and all(.pullRequest.labels.nodes[]; (.name | type) == "string")))
    | .nodes as $entries
    | [$entries[] | select(.pullRequest.number == $number)]
    | select(length == 1)
    | .[0].position as $own
    | [$entries[] | select(.position <= $own)
        | {position, number: .pullRequest.number, title: .pullRequest.title, labels: [.pullRequest.labels.nodes[].name]}]
    | sort_by(.position, .number)
  ' <"$pr_response" >"$queue_entries_json" 2>/dev/null; then
    title_result=fail
    do_not_merge_result=fail
    echo "::error::check-contract: merge-queue-unreadable: cannot verify titles or '$(escape_annotation "$DO_NOT_MERGE_LABEL")' across the merge queue of '$(escape_annotation "$merge_group_branch")' (pull request #${PR_NUMBER} absent from it, or its entries, titles, or labels incomplete); failing closed."
    hold_unreadable "the merge queue of '$(escape_annotation "$merge_group_branch")' (pull request #${PR_NUMBER} absent from it, or its entries or their labels incomplete)"
  else
    while IFS= read -r -d '' entry_pos && IFS= read -r -d '' entry_number && IFS= read -r -d '' entry_title; do
      if [[ ! "$entry_title" =~ $title_regex ]]; then
        title_result=fail
        echo "::error::check-contract: queued pull request #${entry_number} (position ${entry_pos}) title does not follow Conventional Commits: \"$(escape_annotation "$entry_title")\". Expected \"<type>: <subject>\" with a non-empty subject; allowed types: ${types_human}. ${scope_hint} A breaking change marks the type with \"!\"."
      fi
    done < <(jq -j '.[] | "\(.position)\u0000\(.number)\u0000\(.title)\u0000"' <"$queue_entries_json")

    while IFS=$'\t' read -r dnm_pos dnm_number; do
      [[ -n "$dnm_number" ]] || continue
      do_not_merge_result=fail
      echo "::error::check-contract: queued pull request #${dnm_number} (position ${dnm_pos}) carries the '$(escape_annotation "$DO_NOT_MERGE_LABEL")' label and is in this merge group. ${do_not_merge_fix}"
    done < <(jq -r --arg label "$DO_NOT_MERGE_LABEL" '.[] | select(any(.labels[]; . == $label)) | "\(.position)\t\(.number)"' <"$queue_entries_json")

    if [[ "$ENFORCE_HOLD_LABEL" == true ]]; then
      hold_result=pass
      while IFS=$'\t' read -r held_pos held_number; do
        [[ -n "$held_number" ]] || continue
        hold_result=fail
        echo "::error::check-contract: queued pull request #${held_number} carries the '$(escape_annotation "$HOLD_LABEL")' hold label and is in this merge group; a person removes it to release the hold. (position ${held_pos})"
      done < <(jq -r --arg label "$HOLD_LABEL" '.[] | select(any(.labels[]; . == $label)) | "\(.position)\t\(.number)"' <"$queue_entries_json")
    fi
  fi

  emit_results "$title_result" "$do_not_merge_result" skipped "$hold_result"
  write_contract_summary "merge_group PR #${PR_NUMBER}" "$title_result" "$do_not_merge_result" skipped "$hold_result"
  if [[ "$title_result" == fail || "$do_not_merge_result" == fail || "$hold_result" == fail ]]; then
    echo "::error::check-contract: queued pull request #${PR_NUMBER} fails the contract; the merge queue removes it. Fix it and re-queue to merge."
    exit 1
  fi
  echo "check-contract: queued pull request #${PR_NUMBER} and all pull requests ahead of it in this merge group pass the title and '${DO_NOT_MERGE_LABEL}' checks."
  if [[ "$hold_result" == pass ]]; then
    echo "check-contract: no pull request in this merge group carries the '${HOLD_LABEL}' hold label."
  fi
  exit 0
fi

if [[ ! "$pr_title" =~ $title_regex ]]; then
  title_result=fail
  echo "::error::check-contract: the PR title does not follow Conventional Commits: \"$(escape_annotation "$pr_title")\". Expected \"<type>: <subject>\" with a non-empty subject; allowed types: ${types_human}. ${scope_hint} A breaking change marks the type with \"!\"."
fi

if grep -qxF -- "$DO_NOT_MERGE_LABEL" "$scratch/labels.txt"; then
  do_not_merge_result=fail
  echo "::error::check-contract: this PR carries the '$(escape_annotation "$DO_NOT_MERGE_LABEL")' label. ${do_not_merge_fix}"
fi

if [[ "$ENFORCE_HOLD_LABEL" == true ]]; then
  hold_result=pass
  if grep -qxF -- "$HOLD_LABEL" "$scratch/labels.txt"; then
    hold_result=fail
    echo "::error::check-contract: this PR carries the '$(escape_annotation "$HOLD_LABEL")' hold label; a person removes it to release the hold."
  fi
fi

extract_template_sections() {
  awk '
function trim(s) {
  sub(/^[ \t\r\n]+/, "", s)
  sub(/[ \t\r\n]+$/, "", s)
  return s
}
function run_length(s, ch,   n) {
  n = 0
  while (substr(s, n + 1, 1) == ch) n++
  return n
}
function has_closing_run(s, start, ticks,   col, stop) {
  col = start
  while (col <= length(s)) {
    if (substr(s, col, 1) != "`") { col++; continue }
    stop = col + 1
    while (substr(s, stop, 1) == "`") stop++
    if (stop - col == ticks) return 1
    col = stop
  }
  return 0
}
BEGIN {
  comment_open = 0
  fence_char = ""
  fence_len = 0
}
{
  line = $0
  sub(/\r$/, "", line)
  if (!comment_open) {
    indent = 0
    while (substr(line, indent + 1, 1) == " ") indent++
    rest = substr(line, indent + 1)
    marker_char = substr(rest, 1, 1)
    marker_run = (marker_char == "`" || marker_char == "~") ? run_length(rest, marker_char) : 0
    is_marker = (indent <= 3 && marker_run >= 3)
    info = is_marker ? substr(rest, marker_run + 1) : ""
    if (fence_char != "") {
      if (is_marker && marker_char == fence_char && marker_run >= fence_len && info ~ /^[ \t]*$/) {
        fence_char = ""
        fence_len = 0
      }
      next
    }
    if (is_marker && !(marker_char == "`" && index(info, "`") > 0)) {
      fence_char = marker_char
      fence_len = marker_run
      next
    }
  }
  rendered = ""
  inline_ticks = 0
  idx = 1
  len = length(line)
  while (idx <= len) {
    if (comment_open) {
      close_at = index(substr(line, idx), "-->")
      if (close_at == 0) break
      comment_open = 0
      idx = idx + close_at - 1 + 3
      continue
    }
    ch = substr(line, idx, 1)
    if (ch == "`") {
      stop = idx + 1
      while (substr(line, stop, 1) == "`") stop++
      ticks = stop - idx
      if (inline_ticks == 0 && has_closing_run(line, stop, ticks)) {
        inline_ticks = ticks
      } else if (inline_ticks == ticks) {
        inline_ticks = 0
      }
      rendered = rendered substr(line, idx, ticks)
      idx = stop
      continue
    }
    if (inline_ticks == 0 && substr(line, idx, 4) == "<!--") {
      comment_open = 1
      idx += 4
      continue
    }
    rendered = rendered ch
    idx++
  }
  trimmed = trim(rendered)
  if (substr(trimmed, 1, 2) == "##") {
    heading = substr(trimmed, 3)
    if (heading ~ /^[ \t]+/) {
      sub(/^[ \t]+/, "", heading)
      sub(/[ \t]+#+$/, "", heading)
      heading = trim(heading)
      key = tolower(heading)
      if (heading != "" && !(key in seen)) {
        seen[key] = 1
        print heading
      }
    }
  }
}
'
}

# shellcheck disable=SC2310 # extract_template_sections is one awk run; `|| return 1` passes its failure on.
resolve_required_sections() {
  local extracted="" candidate template_body=""
  if [[ -n "$PR_TEMPLATE_PATH" ]]; then
    if [[ -f "$PR_TEMPLATE_PATH" && -r "$PR_TEMPLATE_PATH" ]]; then
      extracted="$(extract_template_sections <"$PR_TEMPLATE_PATH")" || return 1
    fi
  else
    if [[ -f "$pr_response" ]]; then
      template_body="$(jq -r '
        (.data.repository.pullRequestTemplates // [])
        | map(select(type == "object" and (.body | type) == "string" and ((.body | gsub("[ \t\r\n]+"; "")) != "")))
        | (map(select(((.filename // "") | ascii_downcase) | test("(^|/)pull_request_template\\.md$"))) | first) // first
        | .body // empty
      ' <"$pr_response" 2>/dev/null || true)"
      if [[ -n "$template_body" ]]; then
        extracted="$(printf '%s\n' "$template_body" | extract_template_sections)" || return 1
      fi
    fi
    if [[ -z "$extracted" ]]; then
      for candidate in \
        .github/PULL_REQUEST_TEMPLATE.md \
        .github/pull_request_template.md \
        PULL_REQUEST_TEMPLATE.md \
        pull_request_template.md \
        docs/PULL_REQUEST_TEMPLATE.md \
        docs/pull_request_template.md; do
        if [[ -f "$candidate" && -r "$candidate" ]]; then
          extracted="$(extract_template_sections <"$candidate")" || return 1
          if [[ -n "$extracted" ]]; then
            break
          fi
        fi
      done
    fi
  fi
  if [[ -n "$extracted" ]]; then
    printf '%s\n' "$extracted"
  else
    printf '%s\n' Summary Fix Verification Related
  fi
}

analyze_body() {
  awk '
# Whitespace includes newlines: section content is joined before trimming, so a
# section holding only blank lines must trim to the empty string.
function trim(s) {
  sub(/^[ \t\r\n]+/, "", s)
  sub(/[ \t\r\n]+$/, "", s)
  return s
}

function run_length(s, ch,   n) {
  n = 0
  while (substr(s, n + 1, 1) == ch) n++
  return n
}

# A backtick run of the same length later on this line closes an inline span.
# The upstream implementation also scans following lines; a multi-line inline
# span in a PR body is not a shape this gate needs to model.
function has_closing_run(s, start, ticks,   col, stop) {
  col = start
  while (col <= length(s)) {
    if (substr(s, col, 1) != "`") {
      col++
      continue
    }
    stop = col + 1
    while (substr(s, stop, 1) == "`") stop++
    if (stop - col == ticks) return 1
    col = stop
  }
  return 0
}

# The negation window is the last five words before the keyword, cut at the
# nearest sentence punctuation. The backward scan stops at whichever comes
# first, so each call costs the window, not the whole preceding line; copying
# the preceding text per keyword made a long run of keywords super-quadratic.
function negation_trigger(line, keyword_index,   start, i, ch, width, in_word, has_letter, seen, tail, count, words, word, lower) {
  in_word = 0
  has_letter = 0
  seen = 0
  i = keyword_index - 1
  while (i >= 1) {
    ch = substr(line, i, 1)
    width = 0
    if (ch ~ /[A-Za-z]/) {
      width = 1
      has_letter = 1
    } else if (ch == "'"'"'" || ch == apostrophe) {
      width = 1
    } else if (i >= 3 && substr(line, i - 2, 3) == apostrophe) {
      # A byte-oriented awk sees the typographic apostrophe as three characters.
      width = 3
    }
    if (width) {
      in_word = 1
      i -= width
      continue
    }
    # A word is a run of letters and apostrophes holding at least one letter.
    if (in_word && has_letter && ++seen == 5) break
    in_word = 0
    has_letter = 0
    if (ch == "." || ch == "!" || ch == "?" || ch == ";" || ch == ",") break
    i--
  }
  start = i + 1
  tail = substr(line, start, keyword_index - start)
  # Normalize a typographic apostrophe to the straight one so
  # "doesn<U+2019>t close #N" is detected like "doesn'"'"'t".
  gsub(apostrophe, "'"'"'", tail)
  count = 0
  while (match(tail, /[A-Za-z][A-Za-z'"'"']*/)) {
    count++
    words[count] = substr(tail, RSTART, RLENGTH)
    tail = substr(tail, RSTART + RLENGTH)
  }
  for (i = 1; i <= count; i++) {
    word = words[i]
    lower = tolower(word)
    # Correlative "not only ... but" is affirmative, not a disclaimer.
    if (lower == "not" && i < count && tolower(words[i + 1]) == "only") continue
    if (lower == "not" || lower == "never" || lower == "no" || lower == "without" ||
        lower == "deliberately" || lower == "intentionally") return word
    if (tolower(substr(word, length(word) - 2)) == "n'"'"'t") return word
  }
  return ""
}

function scan_line(line,   indent, rest, lower, marked, pieces, count, i, position, start, len, before, after, text, trigger) {
  indent = 0
  while (substr(line, indent + 1, 1) == " ") indent++
  if (indent <= 3) {
    rest = tolower(substr(line, indent + 1))
    if (rest ~ non_closing_regex) {
      has_non_closing = 1
    }
  }
  lower = tolower(line)
  # One gsub pass finds the same successive leftmost-longest matches as calling
  # match() on each remainder, without rescanning the rest of the line per
  # match. A record never holds a newline, so it can fence each match; the
  # pieces then alternate text, match, text.
  marked = lower
  gsub(closing_regex, "\n&\n", marked)
  count = split(marked, pieces, "\n")
  position = 1
  for (i = 1; i < count; i += 2) {
    start = position + length(pieces[i])
    len = length(pieces[i + 1])
    position = start + len
    before = (start > 1) ? substr(lower, start - 1, 1) : ""
    after = substr(lower, start + len, 1)
    # Word-boundary equivalent of the upstream /\b...\b/ anchors.
    if (before ~ /[a-z0-9_]/) continue
    if (after ~ /[a-z0-9_]/) continue
    # A custom id can contain hyphens, so "ENG-123-extra" is not a complete
    # ENG-123; `#N` keeps the original boundary.
    if (custom && after == "-") continue
    text = substr(line, start, len)
    trigger = negation_trigger(line, start)
    if (trigger != "") {
      if (!(text in negated_trigger)) {
        negated_count++
        negated_order[negated_count] = text
        negated_trigger[text] = trigger
      }
    } else {
      has_closing = 1
    }
  }
}

function section_report(name,   i, trimmed, rest, start, hashes, next_char, tail, content) {
  start = 0
  for (i = 1; i <= line_count; i++) {
    trimmed = tolower(trim(masked[i]))
    if (substr(trimmed, 1, 2) == "##") {
      rest = substr(trimmed, 3)
      if (rest ~ /^[ \t]+/) {
        sub(/^[ \t]+/, "", rest)
        sub(/[ \t]+#+$/, "", rest)
        rest = trim(rest)
        if (rest == tolower(name)) {
          start = i
          break
        }
      }
    }
  }
  if (start == 0) {
    print "section-missing\t" name
    return
  }
  content = ""
  for (i = start + 1; i <= line_count; i++) {
    trimmed = trim(masked[i])
    hashes = run_length(trimmed, "#")
    if (hashes >= 1 && hashes <= 6) {
      next_char = substr(trimmed, hashes + 1, 1)
      tail = trim(substr(trimmed, hashes + 1))
      # Only a heading at the same or higher level ends the section, so a
      # nested subsection counts as this section content.
      if ((next_char == " " || next_char == "\t") && tail != "" && hashes <= 2) break
    }
    content = content masked[i] "\n"
  }
  if (trim(content) == "") print "section-empty\t" name
}

BEGIN {
  line_count = 0
  comment_open = 0
  inline_ticks = 0
  fence_char = ""
  fence_len = 0
  has_closing = 0
  has_non_closing = 0
  negated_count = 0
  # U+2019 RIGHT SINGLE QUOTATION MARK, written as its UTF-8 bytes so the source
  # of this action stays plain ASCII.
  apostrophe = "\342\200\231"
  # The caller pattern arrives through ENVIRON, so awk applies no escape
  # processing to it and it never becomes program text.
  ref = tolower(ENVIRON["ISSUE_REF_PATTERN"])
  gsub(/\[:upper:\]/, "[:alpha:]", ref)
  ref = "(" ref ")"
  custom = (ENVIRON["ISSUE_REF_PATTERN"] != ENVIRON["DEFAULT_ISSUE_REF_PATTERN"])
  non_closing_regex = "^([-*+][ \t]+)?(refs|relates[ \t]+to):[ \t]*" ref "[ \t]*$"
  # A custom id can start with letters, so the keyword needs a real separator,
  # or "fixture-1" would read as the keyword "fix" followed by an id. `#N` cannot continue a word,
  # so the default keeps the original optional separator exactly.
  separator = custom ? "([ \t]+|[ \t]*:[ \t]*)" : "[ \t]*:?[ \t]*"
  closing_regex = "(close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)" separator ref
  req_count = 0
  raw_req_count = split(ENVIRON["REQUIRED_SECTIONS"], raw_req, "\n")
  for (i = 1; i <= raw_req_count; i++) {
    req_name = trim(raw_req[i])
    if (req_name != "") {
      req_sections[++req_count] = req_name
    }
  }
  if (req_count == 0) {
    req_sections[1] = "Summary"
    req_sections[2] = "Fix"
    req_sections[3] = "Verification"
    req_sections[4] = "Related"
    req_count = 4
  }
}

{
  line = $0
  sub(/\r$/, "", line)

  if (!comment_open && inline_ticks == 0) {
    indent = 0
    while (substr(line, indent + 1, 1) == " ") indent++
    rest = substr(line, indent + 1)
    marker_char = substr(rest, 1, 1)
    marker_run = 0
    if (marker_char == "`" || marker_char == "~") marker_run = run_length(rest, marker_char)
    is_marker = (indent <= 3 && marker_run >= 3)
    info = is_marker ? substr(rest, marker_run + 1) : ""

    if (fence_char != "") {
      masked[++line_count] = ""
      if (is_marker && marker_char == fence_char && marker_run >= fence_len && info ~ /^[ \t]*$/) {
        fence_char = ""
        fence_len = 0
      }
      next
    }
    if (is_marker && !(marker_char == "`" && index(info, "`") > 0)) {
      fence_char = marker_char
      fence_len = marker_run
      masked[++line_count] = ""
      next
    }
    if (substr(line, 1, 4) == "    " || substr(line, 1, 1) == "\t") {
      masked[++line_count] = ""
      next
    }
  }

  rendered = ""
  index_position = 1
  line_length = length(line)
  while (index_position <= line_length) {
    if (comment_open) {
      close_at = index(substr(line, index_position), "-->")
      if (close_at == 0) {
        index_position = line_length + 1
        continue
      }
      comment_open = 0
      index_position = index_position + close_at - 1 + 3
      continue
    }
    character = substr(line, index_position, 1)
    if (character == "`") {
      stop = index_position + 1
      while (substr(line, stop, 1) == "`") stop++
      ticks = stop - index_position
      was_inline = (inline_ticks != 0)
      if (!was_inline && has_closing_run(line, stop, ticks)) {
        inline_ticks = ticks
      } else if (inline_ticks == ticks) {
        inline_ticks = 0
      }
      if (!was_inline && inline_ticks == 0) rendered = rendered substr(line, index_position, stop - index_position)
      index_position = stop
      continue
    }
    if (inline_ticks == 0 && substr(line, index_position, 4) == "<!--") {
      comment_open = 1
      index_position += 4
      continue
    }
    if (inline_ticks == 0) rendered = rendered character
    index_position++
  }
  masked[++line_count] = rendered
}

END {
  for (i = 1; i <= req_count; i++) {
    section_report(req_sections[i])
  }

  body = ""
  for (i = 1; i <= line_count; i++) {
    scan_line(masked[i])
    body = body masked[i] "\n"
  }
  for (i = 1; i <= negated_count; i++) {
    print "negated\t" negated_order[i] "\t" negated_trigger[negated_order[i]]
  }
  if (has_closing) print "closing"
  if (has_non_closing) print "non-closing"
  if (tolower(body) ~ /(^|[^a-z0-9_])no (linked|related) issue([^a-z0-9_]|$)/) print "no-issue"
}
'
}

section_guidance() {
  case "${1,,}" in
    summary) echo 'Describe what this PR changes and why, in a sentence or two.' ;;
    fix) echo 'State the concrete change and how it addresses the problem.' ;;
    verification) echo 'Record concrete evidence the change works (commands, gates, output).' ;;
    related) echo 'List related PRs, ADRs, or decision-log entries this PR does not close.' ;;
    *) echo 'Fill this section in.' ;;
  esac
}

linkage_result=pass
linkage_errors=()

ref_hint='#N'
pattern_note=''
keyword_kind=native
issue_kind='GitHub issue'
negation_reason="GitHub's linkage parser ignores the surrounding words, so this still registers a closing reference and still auto-closes the issue when this PR merges."
if [[ "$ISSUE_REF_PATTERN" != "$DEFAULT_ISSUE_REF_PATTERN" ]]; then
  ref_hint='<ref>'
  pattern_note=" Here <ref> must match this repository's issue-ref-pattern \`${ISSUE_REF_PATTERN}\`."
  keyword_kind=recognized
  issue_kind='tracked issue'
  negation_reason='Keyword-based closing parsers ignore the surrounding words, so this still reads as a closing reference.'
fi

is_exempt_author=false
if [[ -n "${EXEMPT_AUTHORS//[[:space:]]/}" && -n "$pr_author" ]]; then
  while IFS= read -r candidate; do
    candidate="${candidate#"${candidate%%[![:space:]]*}"}"
    candidate="${candidate%"${candidate##*[![:space:]]}"}"
    [[ -n "$candidate" ]] || continue
    if [[ "$candidate" == "$pr_author" ]]; then
      is_exempt_author=true
      break
    fi
    # `read` fails at end of file, so a list without a trailing newline loses its last entry:
    # https://www.gnu.org/software/bash/manual/bash.html#index-read
  done < <(printf '%s\n' "$EXEMPT_AUTHORS" | tr ',' '\n')
fi

if [[ "$is_exempt_author" == true ]]; then
  linkage_result=exempt
  echo "::notice::check-contract: PR author \"$(escape_annotation "$pr_author")\" matches an exempt-authors entry; skipping the issue-linkage check."
else
  # shellcheck disable=SC2310 # each template read in resolve_required_sections returns its own failure.
  if ! REQUIRED_SECTIONS="$(resolve_required_sections)"; then
    echo '::error::check-contract: cannot read the required sections from the pull request template.'
    exit 1
  fi
  export REQUIRED_SECTIONS
  analysis="$scratch/analysis.txt"
  analyze_body <"$scratch/body.txt" >"$analysis"

  negated_quoted=""
  while IFS=$'\t' read -r kind text trigger; do
    case "$kind" in
      section-missing) linkage_errors+=("Missing a \"## ${text}\" section. $(section_guidance "$text")") ;;
      section-empty) linkage_errors+=("The \"## ${text}\" section is empty. $(section_guidance "$text")") ;;
      negated) negated_quoted+="${negated_quoted:+, }\"${text}\" (trigger \"${trigger}\")" ;;
      *) ;;
    esac
  done <"$analysis"

  if [[ -n "$negated_quoted" ]]; then
    linkage_errors+=("Negated closing reference (${negated_quoted}). ${negation_reason} Remove the closing keyword and use \"Refs: ${ref_hint}\" (or \"Relates to: ${ref_hint}\") on its own line instead.${pattern_note}")
  fi

  if ! grep -qxE 'closing|non-closing|no-issue' "$analysis"; then
    linkage_errors+=("Missing a ${keyword_kind} closing keyword (Closes/Fixes/Resolves ${ref_hint}). If this PR references an issue it must not close, put \"Refs: ${ref_hint}\" (or \"Relates to: ${ref_hint}\") on its own line. If it relates to no ${issue_kind} at all, state \"No linked issue\" (or \"No related issue:\") in the body instead.${pattern_note}")
  fi

  if [[ ${#linkage_errors[@]} -gt 0 ]]; then
    linkage_result=fail
  fi
fi

# shellcheck disable=SC2034 # Read by sourced ../gh-api.sh.
GH_API_RETRY_ERRORS=false
marker_comment_id=""
find_marker_comment() {
  local listing="$comments_json"
  marker_comment_id=""
  if [[ ! -f "$listing" ]]; then
    # shellcheck disable=SC2310 # gh_api handles its own errexit; the caller classifies the status.
    if ! gh_api GET "repos/${REPOSITORY}/issues/${PR_NUMBER}/comments" --paginate --slurp; then
      return 1
    fi
    listing="$gh_stdout"
  fi
  # `--slurp` wraps every page in one outer array, so `max_by` sees all pages at once:
  # https://cli.github.com/manual/gh_api
  marker_comment_id="$(jq -r --arg marker "$LINKAGE_MARKER" \
    '[ .[][] | select((.user.type // "") == "Bot" and ((.body // "") | contains($marker))) ] | (max_by(.id).id // empty)' \
    <"$listing")"
}

upsert_marker_comment() {
  local body="$1"
  # shellcheck disable=SC2310 # find_marker_comment reports the read failure through its status.
  if ! find_marker_comment; then
    return 1
  fi
  jq -n --arg body "$body" '{body: $body}' >"$scratch/comment-payload.json"
  if [[ -n "$marker_comment_id" ]]; then
    gh_api PATCH "repos/${REPOSITORY}/issues/comments/${marker_comment_id}" --input "$scratch/comment-payload.json"
  else
    gh_api POST "repos/${REPOSITORY}/issues/${PR_NUMBER}/comments" --input "$scratch/comment-payload.json"
  fi
}

delete_marker_comment() {
  [[ -n "$marker_comment_id" ]] || return 0
  gh_api DELETE "repos/${REPOSITORY}/issues/comments/${marker_comment_id}"
}

add_linkage_label() {
  jq -n --arg label "$LINKAGE_LABEL" '{labels: [$label]}' >"$scratch/label-payload.json"
  gh_api POST "repos/${REPOSITORY}/issues/${PR_NUMBER}/labels" --input "$scratch/label-payload.json"
}

remove_linkage_label() {
  gh_api DELETE "repos/${REPOSITORY}/issues/${PR_NUMBER}/labels/$(url_encode "$LINKAGE_LABEL")"
}

comment_heading="${LINKAGE_MARKER}"$'\n\n''**PR body contract: issue linkage**'$'\n\n'
if [[ "$linkage_result" == fail ]]; then
  annotation_level=warning
  if [[ "$LINKAGE_MODE" == enforce ]]; then
    annotation_level=error
  fi
  comment_body="${comment_heading}This PR body does not yet satisfy the issue-linkage contract:"$'\n'
  for message in "${linkage_errors[@]}"; do
    echo "::${annotation_level}::check-contract: $(escape_annotation "$message")"
    comment_body+=$'\n'"- ${message}"
  done
  comment_body+=$'\n\n''Edit the body and this comment updates itself on the next run.'

  best_effort 'upserting the linkage comment' upsert_marker_comment "$comment_body"
  best_effort 'adding the linkage label' add_linkage_label
else
  if [[ "$linkage_result" == pass ]]; then
    echo 'check-contract: the PR body satisfies the issue-linkage contract.'
  fi
  # shellcheck disable=SC2310 # a failed read simply means there is no comment to delete.
  if find_marker_comment 2>/dev/null && [[ -n "$marker_comment_id" ]]; then
    best_effort 'deleting the linkage comment' delete_marker_comment
  fi
  if grep -qxF -- "$LINKAGE_LABEL" "$scratch/labels.txt"; then
    best_effort 'removing the linkage label' remove_linkage_label
  fi
fi

emit_results "$title_result" "$do_not_merge_result" "$linkage_result" "$hold_result"
write_contract_summary "PR #${PR_NUMBER}" "$title_result" "$do_not_merge_result" "$linkage_result" "$hold_result"

if [[ "$linkage_result" == fail && "$LINKAGE_MODE" == advisory ]]; then
  echo '::notice::check-contract: issue linkage is advisory in this repository; the step does not fail on it.'
fi
if [[ "$title_result" == fail || "$do_not_merge_result" == fail || "$hold_result" == fail ]] ||
  [[ "$linkage_result" == fail && "$LINKAGE_MODE" == enforce ]]; then
  exit 1
fi
