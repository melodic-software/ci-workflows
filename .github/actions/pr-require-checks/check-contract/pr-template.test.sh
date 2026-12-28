#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

workdir="$temporary_directory/work"
mkdir -p "$workdir"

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

run_case_in() {
  local cwd="$1" expected_status="$2"
  shift 2
  pushd "$cwd" >/dev/null
  run_case "$expected_status" "$@"
  popd >/dev/null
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
run_case_in "$repo_local" 0
expect_output 'linkage=pass'

set_pull_with_templates $'Closes #42\n\n## Motivation\n\nWhy.\n' '[]'
run_case_in "$repo_local" 0
expect_output 'linkage=fail'
expect_log 'Missing a "## Testing (unit + e2e)" section.'
expect_log 'Missing a "## Rollout" section.'
if grep -qF 'Missing a "## Commented Out"' "$log_file" || grep -qF 'Missing a "## Inside Fence"' "$log_file"; then
  fail_case 'commented or fenced headings leaked into required sections' "$log_file"
fi

echo 'case: advisory comment uses colon heading with zero em-dash slop'
comment_payload="$calls/POST_${comments_key}.input.json"
if [[ -f "$comment_payload" ]]; then
  comment_text="$(jq -r '.body' <"$comment_payload")"
  if [[ "$comment_text" != *'**PR body contract: issue linkage**'* ]]; then
    fail_case "expected colon heading in comment, got: $comment_text"
  fi
  if [[ "$comment_text" == *'—'* ]]; then
    fail_case "unexpected em dash in comment: $comment_text"
  fi
else
  fail_case 'expected advisory comment payload to be written' "$gh_log"
fi

echo 'case: GraphQL pullRequestTemplates resolves org/repo template when no local file exists'
empty_dir="$workdir/no-checkout"
mkdir -p "$empty_dir"
gql_templates='[{"filename":"PULL_REQUEST_TEMPLATE.md","body":"<!-- ## Hidden -->\n## Overview\n\n## Evidence\n"}]'
set_pull_with_templates $'Closes #9\n\n## Overview\n\nDone.\n\n## Evidence\n\nTests passed.\n' "$gql_templates"
run_case_in "$empty_dir" 0
expect_output 'linkage=pass'
if grep -qF -- '-X GET ' "$gh_log"; then
  fail_case 'expected zero REST GET calls when resolving template from GraphQL' "$gh_log"
fi

set_pull_with_templates $'Closes #9\n\n## Overview\n\nDone.\n' "$gql_templates"
run_case_in "$empty_dir" 0
expect_output 'linkage=fail'
expect_log 'Missing a "## Evidence" section.'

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
run_case_in "$repo_local" 1 PATH="$failing_awk:$shim_directory:$PATH"
expect_log '::error::check-contract: cannot read the required sections from the pull request template.'
if grep -qF 'linkage=' "$output_file"; then
  fail_case 'expected no linkage result after a failed template read' "$output_file"
fi

echo 'case: comment-only template falls back cleanly to the four default sections'
comment_only="$workdir/comment-only"
mkdir -p "$comment_only/.github"
printf '<!--\n## Not Active\n-->\n' >"$comment_only/.github/PULL_REQUEST_TEMPLATE.md"
set_pull_with_templates $'Closes #7\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' '[]'
run_case_in "$comment_only" 0
expect_output 'linkage=pass'

echo 'case: GraphQL default-branch pullRequestTemplates takes precedence over PR-head local template'
tampered_pr="$workdir/tampered-pr"
mkdir -p "$tampered_pr/.github"
printf '## Weakened\n' >"$tampered_pr/.github/PULL_REQUEST_TEMPLATE.md"
gql_default='[{"filename":"PULL_REQUEST_TEMPLATE.md","body":"## Summary\n\n## Verification\n"}]'
set_pull_with_templates $'Closes #9\n\n## Weakened\n\nBypass attempt.\n' "$gql_default"
run_case_in "$tampered_pr" 0
expect_output 'linkage=fail'
expect_log 'Missing a "## Summary" section.'
expect_log 'Missing a "## Verification" section.'

printf '<!-- blanked in PR -->\n' >"$tampered_pr/.github/PULL_REQUEST_TEMPLATE.md"
set_pull_with_templates $'Closes #9\n\n## Summary\n\nDone.\n' "$gql_default"
run_case_in "$tampered_pr" 0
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
run_case_in "$empty_dir" 0 \
  PR_NUMBER='' \
  EVENT_NAME=merge_group \
  MERGE_GROUP_HEAD_REF="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567" \
  ENFORCE_HOLD_LABEL=true
expect_output 'hold=pass'
if ! grep -qF 'pullRequestTemplates { filename body }' "$gh_log"; then
  fail_case 'expected merge_group query to include pullRequestTemplates { filename body }' "$gh_log"
fi
if ! grep -qF "mergeQueue(branch: \$branch)" "$gh_log"; then
  fail_case 'expected merge_group query to include mergeQueue' "$gh_log"
fi

echo 'case: a bulleted Refs or Relates to marker satisfies linkage'
for bullet_ref in '- Refs: #12' '* Relates to: #12' '+ Refs: melodic-software/github-iac#396' '  - Refs: #12'; do
  set_pull_with_templates "${bullet_ref}"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' '[]'
  run_case_in "$empty_dir" 0
  expect_output 'linkage=pass'
done

echo 'case: a bulleted Refs marker with trailing prose or missing bullet space does not satisfy linkage'
for bad_bullet_ref in '- Refs: #12 trailing prose' '* Relates to: #12 and some prose' '-Refs: #12'; do
  set_pull_with_templates "${bad_bullet_ref}"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' '[]'
  run_case_in "$empty_dir" 0
  expect_output 'linkage=fail'
done

fix_body=$'Closes #7\n\n## Summary\n\nWhy.\n\n## Fix\n\nWhat changed.\n\n## Verification\n\nTests passed.\n'
for template_dir in "$empty_dir" "$comment_only"; do
  echo "case: ${template_dir##*/} falls back to Summary, Fix and Verification without Related"
  set_pull_with_templates "$fix_body" '[]'
  run_case_in "$template_dir" 0
  expect_output 'linkage=pass'
done

changes_body="${fix_body/Fix/Changes}"
gql_fix_template='[{"filename":"PULL_REQUEST_TEMPLATE.md","body":"## Summary\n\n## Fix\n\n## Verification\n"}]'
for templates in '[]' "$gql_fix_template"; do
  echo "case: Changes satisfies Fix with pullRequestTemplates=$templates"
  set_pull_with_templates "$changes_body" "$templates"
  run_case_in "$empty_dir" 0
  expect_output 'linkage=pass'
done

echo 'case: missing Fix and Changes reports both accepted headings'
set_pull_with_templates $'Closes #7\n\n## Summary\n\nWhy.\n\n## Verification\n\nTests passed.\n' '[]'
run_case_in "$empty_dir" 0
expect_output 'linkage=fail'
expect_log 'Missing a "## Fix" section. Acceptable aliases: "## Changes".'

for placeholder in '' '<!-- Describe the fix. -->'; do
  echo "case: Changes needs visible content, got '$placeholder'"
  set_pull_with_templates "${changes_body/What changed./$placeholder}" '[]'
  run_case_in "$empty_dir" 0
  expect_output 'linkage=fail'
  expect_log 'The "## Changes" section is empty. State the concrete change and how it addresses the problem.'
done

echo 'case: policy.json replaces the default Changes alias for Fix with Implementation'
policy_file="$standards_directory/$standards_sha/components/pr-convention-policy/policy.json"
mkdir -p "$(dirname "$policy_file")"
printf '%s\n' '{"body":{"sectionAliases":{"Fix":["Implementation"]}}}' >"$policy_file"
set_pull_with_templates "${fix_body/Fix/Implementation}" "$gql_fix_template"
run_case_in "$empty_dir" 0
expect_output 'linkage=pass'

set_pull_with_templates "$changes_body" "$gql_fix_template"
run_case_in "$empty_dir" 0
expect_output 'linkage=fail'
rm -f -- "${policy_file:?}"

report_contract_tests 'check-contract pr-template'
