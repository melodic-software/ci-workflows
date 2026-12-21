#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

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
workdir="$temporary_directory/work"
mkdir -p "$fixtures" "$calls" "$shim_directory" "$workdir"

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
seen_api=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    api) seen_api=true; shift ;;
    -X) method="$2"; shift 2 ;;
    --input) input="$2"; shift 2 ;;
    -*) shift ;;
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
fi
if [[ -f "$GH_FIXTURES/${key}.json" ]]; then
  cat "$GH_FIXTURES/${key}.json"
else
  echo '{}'
fi
SHIM
chmod +x "$shim_directory/gh"

set_pull_with_templates() {
  local body="$1" templates_json="$2"
  jq -n \
    --arg body "$body" \
    --argjson templates "$templates_json" \
    '{
      data: {
        repository: {
          pullRequest: {
            title: "feat: test template ssot",
            body: $body,
            author: {__typename: "User", login: "someone"},
            labels: {totalCount: 0, nodes: []},
            comments: {totalCount: 0, nodes: []}
          },
          pullRequestTemplates: $templates
        }
      }
    }' >"$fixtures/${pull_key}.json"
}

fail_case() {
  echo "FAIL: $1"
  shift
  [[ $# -eq 0 ]] || cat -- "$@"
  failures=$((failures + 1))
}

run_case() {
  local expected_status="$1" cwd="$2"
  shift 2
  local actual_status
  : >"$gh_log"
  : >"$output_file"
  rm -rf -- "$calls"
  mkdir -p "$calls"
  set +e
  (
    cd "$cwd"
    env \
      PATH="$shim_directory:$PATH" \
      GH_LOG="$gh_log" \
      GH_FIXTURES="$fixtures" \
      GH_CALLS="$calls" \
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
      PR_TEMPLATE_PATH='' \
      GH_API_RETRY_BASE_SECONDS=0 \
      "$@" \
      bash "$script_directory/run.sh"
  ) >"$log_file" 2>&1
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

echo 'case: local .github/PULL_REQUEST_TEMPLATE.md defines required sections and strips comments/fences'
repo_local="$workdir/repo-local"
mkdir -p "$repo_local/.github"
cat >"$repo_local/.github/PULL_REQUEST_TEMPLATE.md" <<'EOF'
Closes #

<!--
## Commented Out
-->

## Motivation

```markdown
## Inside Fence
```

## Testing (unit + e2e)

## Rollout
EOF

set_pull_with_templates $'Closes #42\n\n## Motivation\n\nWhy.\n\n## Testing (unit + e2e)\n\nGreen.\n\n## Rollout\n\nSafe.\n' '[]'
run_case 0 "$repo_local"
expect_output 'linkage=pass'

set_pull_with_templates $'Closes #42\n\n## Motivation\n\nWhy.\n' '[]'
run_case 0 "$repo_local"
expect_output 'linkage=fail'
expect_log 'Missing a "## Testing (unit + e2e)" section.'
expect_log 'Missing a "## Rollout" section.'
if grep -qF 'Missing a "## Commented Out"' "$log_file" || grep -qF 'Missing a "## Inside Fence"' "$log_file"; then
  fail_case 'commented or fenced headings leaked into required sections' "$log_file"
fi

echo 'case: advisory comment uses colon heading with zero em-dash slop'
comment_payload="$calls/POST_${comments_key}.input.json"
if [[ ! -f "$comment_payload" ]]; then
  fail_case 'expected advisory comment payload to be written' "$gh_log"
else
  comment_text="$(jq -r '.body' <"$comment_payload")"
  if [[ "$comment_text" != *'**PR body contract: issue linkage**'* ]]; then
    fail_case "expected colon heading in comment, got: $comment_text"
  fi
  if [[ "$comment_text" == *'—'* ]]; then
    fail_case "unexpected em dash in comment: $comment_text"
  fi
fi

echo 'case: GraphQL pullRequestTemplates resolves org/repo template when no local file exists'
empty_dir="$workdir/no-checkout"
mkdir -p "$empty_dir"
gql_templates='[{"filename":"PULL_REQUEST_TEMPLATE.md","body":"<!-- ## Hidden -->\n## Overview\n\n## Evidence\n"}]'
set_pull_with_templates $'Closes #9\n\n## Overview\n\nDone.\n\n## Evidence\n\nTests passed.\n' "$gql_templates"
run_case 0 "$empty_dir"
expect_output 'linkage=pass'
if grep -qF -- '-X GET ' "$gh_log"; then
  fail_case 'expected zero REST GET calls when resolving template from GraphQL' "$gh_log"
fi

set_pull_with_templates $'Closes #9\n\n## Overview\n\nDone.\n' "$gql_templates"
run_case 0 "$empty_dir"
expect_output 'linkage=fail'
expect_log 'Missing a "## Evidence" section.'

echo 'case: explicit pr-template-path overrides local template and rejects multiline input'
custom_template="$workdir/custom-template.md"
printf '## Context\n\n## Proof\n' >"$custom_template"
set_pull_with_templates $'Closes #5\n\n## Context\n\nctx\n\n## Proof\n\nok\n' '[]'
run_case 0 "$repo_local" PR_TEMPLATE_PATH="$custom_template"
expect_output 'linkage=pass'

run_case 1 "$empty_dir" PR_TEMPLATE_PATH=$'a\nb'
expect_log '::error::check-contract: pr-template-path must be a single line'
if [[ -s "$gh_log" ]]; then
  fail_case 'expected no gh calls on invalid pr-template-path' "$gh_log"
fi

echo 'case: a failing template read reports an error instead of falling back to the default sections'
failing_awk="$workdir/failing-awk"
mkdir -p "$failing_awk"
real_awk="$(command -v awk)"
cat >"$failing_awk/awk" <<SHIM
#!/usr/bin/env bash
case "\$*" in
  *'print heading'*) exit 2 ;;
esac
exec "$real_awk" "\$@"
SHIM
chmod +x "$failing_awk/awk"
set_pull_with_templates $'Closes #5\n\n## Context\n\nctx\n\n## Proof\n\nok\n' '[]'
run_case 1 "$repo_local" PATH="$failing_awk:$shim_directory:$PATH" PR_TEMPLATE_PATH="$custom_template"
expect_log '::error::check-contract: cannot read the required sections from the pull request template.'
if grep -qF 'linkage=' "$output_file"; then
  fail_case 'expected no linkage result after a failed template read' "$output_file"
fi

echo 'case: comment-only template falls back cleanly to the four default sections'
comment_only="$workdir/comment-only"
mkdir -p "$comment_only/.github"
printf '<!--\n## Not Active\n-->\n' >"$comment_only/.github/PULL_REQUEST_TEMPLATE.md"
set_pull_with_templates $'Closes #7\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' '[]'
run_case 0 "$comment_only"
expect_output 'linkage=pass'

echo 'case: GraphQL default-branch pullRequestTemplates takes precedence over PR-head local template'
tampered_pr="$workdir/tampered-pr"
mkdir -p "$tampered_pr/.github"
printf '## Weakened\n' >"$tampered_pr/.github/PULL_REQUEST_TEMPLATE.md"
gql_default='[{"filename":"PULL_REQUEST_TEMPLATE.md","body":"## Summary\n\n## Verification\n"}]'
set_pull_with_templates $'Closes #9\n\n## Weakened\n\nBypass attempt.\n' "$gql_default"
run_case 0 "$tampered_pr"
expect_output 'linkage=fail'
expect_log 'Missing a "## Summary" section.'
expect_log 'Missing a "## Verification" section.'

printf '<!-- blanked in PR -->\n' >"$tampered_pr/.github/PULL_REQUEST_TEMPLATE.md"
set_pull_with_templates $'Closes #9\n\n## Summary\n\nDone.\n' "$gql_default"
run_case 0 "$tampered_pr"
expect_output 'linkage=fail'
expect_log 'Missing a "## Verification" section.'

echo 'case: merge_group with enforce-hold-label also queries pullRequestTemplates'
jq -n \
  --argjson number "$pr_number" \
  '{
    data: {
      repository: {
        pullRequest: {
          title: "feat: test merge group template query",
          body: "Closes #7\n\n## Overview\n\nok\n",
          author: {__typename: "User", login: "someone"},
          labels: {totalCount: 0, nodes: []},
          comments: {totalCount: 0, nodes: []}
        },
        pullRequestTemplates: [{filename: "PULL_REQUEST_TEMPLATE.md", body: "## Overview\n"}],
        mergeQueue: {
          entries: {
            totalCount: 1,
            nodes: [{position: 1, pullRequest: {number: $number, title: "feat: test merge group template query", labels: {totalCount: 0, nodes: []}}}]
          }
        }
      }
    }
  }' >"$fixtures/${pull_key}.json"
run_case 0 "$empty_dir" \
  PR_NUMBER='' \
  EVENT_NAME=merge_group \
  MERGE_GROUP_HEAD_REF="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567" \
  ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
if ! grep -qF 'pullRequestTemplates { filename body }' "$gh_log"; then
  fail_case 'expected merge_group query to include pullRequestTemplates { filename body }' "$gh_log"
fi
# shellcheck disable=SC2016 # `$branch` is the GraphQL variable the query names.
if ! grep -qF 'mergeQueue(branch: $branch)' "$gh_log"; then
  fail_case 'expected merge_group query to include mergeQueue' "$gh_log"
fi

echo 'case: a bulleted Refs or Relates to marker satisfies linkage'
for bullet_ref in '- Refs: #12' '* Relates to: #12' '+ Refs: melodic-software/github-iac#396' '  - Refs: #12'; do
  set_pull_with_templates "${bullet_ref}"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' '[]'
  run_case 0 "$empty_dir"
  expect_output 'linkage=pass'
done

echo 'case: a bulleted Refs marker with trailing prose or missing bullet space does not satisfy linkage'
for bad_bullet_ref in '- Refs: #12 trailing prose' '* Relates to: #12 and some prose' '-Refs: #12'; do
  set_pull_with_templates "${bad_bullet_ref}"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' '[]'
  run_case 0 "$empty_dir"
  expect_output 'linkage=fail'
done

if [[ "$failures" -gt 0 ]]; then
  echo "$failures pr-template test(s) failed."
  exit 1
fi
echo 'All check-contract pr-template tests passed.'
