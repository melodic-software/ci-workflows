#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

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

echo 'case: the template defines the required sections, without those in comments and fences'
empty_dir="$workdir/no-checkout"
mkdir -p "$empty_dir"
own_template="$(
  jq -Rs '[{filename: "docs/pull_request_template.md", body: .}]' <<'EOF'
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
)"

set_pull_with_templates $'Closes #42\n\n## Motivation\n\nWhy.\n\n## Testing (unit + e2e)\n\nGreen.\n\n## Rollout\n\nSafe.\n' "$own_template"
run_case_in "$empty_dir" 0
expect_output 'linkage=pass'

set_pull_with_templates $'Closes #42\n\n## Motivation\n\nWhy.\n' "$own_template"
run_case_in "$empty_dir" 0
expect_output 'linkage=fail'
expect_log 'Missing a "## Testing (unit + e2e)" section.'
expect_log 'Missing a "## Rollout" section.'
if grep -qF 'Missing a "## Commented Out"' "$log_file" || grep -qF 'Missing a "## Inside Fence"' "$log_file"; then
  fail_case 'commented or fenced headings leaked into required sections' "$log_file"
fi

echo 'case: a one-line comment in the template hides a heading, and the read costs no REST request'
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

echo 'case: a body that gh-preflight cannot check is a warning, or a failure under enforce'
set_pull_with_templates $'Closes #5\n' '[]'
run_case_in "$empty_dir" 0 RUNNER_OS=macOS
expect_output 'linkage=skipped'
expect_log '::warning::check-contract: gh-preflight could not check the body'
run_case_in "$empty_dir" 1 RUNNER_OS=macOS LINKAGE_MODE=enforce
expect_output 'unreadable=true'
expect_log '::error::check-contract: gh-preflight could not check the body'
expect_output 'title=pass'

echo 'case: a label that blocks the merge is not reported as unreadable when the body is'
set_pull 'feat: add check-contract' 'Closes #5' someone do-not-merge
run_case_in "$empty_dir" 1 RUNNER_OS=macOS LINKAGE_MODE=enforce
expect_output 'do-not-merge=fail'
expect_no_output 'unreadable=true'

echo 'case: a body that was not checked keeps the comment of an earlier run'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstill true')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case_in "$empty_dir" 0 RUNNER_OS=macOS
expect_no_gh_call 'DELETE'
set_comments '[]'

echo 'case: a failed run without a valid report is no pass, and the program gets no token'
broken_runner="$workdir/broken-runner"
mkdir -p "$broken_runner/ci-workflows/bin"
pinned_sha="$(sed -n 's/^sha256="\(.*\)"$/\1/p' "$script_directory/install-gh-preflight.sh")"
printf '%s\n' "$pinned_sha" >"$broken_runner/ci-workflows/bin/.gh-preflight.sha256"
cat >"$broken_runner/ci-workflows/bin/gh-preflight" <<'STUB'
#!/usr/bin/env bash
[[ -z "${GH_TOKEN:-}${GITHUB_TOKEN:-}" ]] || printf 'token\n' >>"$STUB_LOG"
[[ "$1" != --version ]] || exit 0
printf '%s' "$STUB_REPORT"
exit 1
STUB
chmod +x "$broken_runner/ci-workflows/bin/gh-preflight"
set_pull 'feat: add check-contract' 'Closes #5' someone ''
for report in '' '{}' '{"diagnostics":[]}'; do
  run_case_in "$empty_dir" 1 RUNNER_TEMP="$broken_runner" RUNNER_OS=Linux RUNNER_ARCH=X64 ASSET_CACHE_DIR="$workdir/cache" \
    STUB_LOG="$workdir/stub.log" STUB_REPORT="$report" LINKAGE_MODE=enforce
  expect_output 'unreadable=true'
  expect_log 'without a valid report'
done
[[ ! -e "$workdir/stub.log" ]] || fail_case 'gh-preflight received a token' "$workdir/stub.log"

echo 'case: comment-only template falls back cleanly to the default sections'
comment_only='[{"filename":"PULL_REQUEST_TEMPLATE.md","body":"<!--\n## Not Active\n-->\n"}]'
set_pull_with_templates $'Closes #7\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' "$comment_only"
run_case_in "$empty_dir" 0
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
for templates in '[]' "$comment_only"; do
  echo "case: Summary, Fix and Verification without Related pass with pullRequestTemplates=$templates"
  set_pull_with_templates "$fix_body" "$templates"
  run_case_in "$empty_dir" 0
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
expect_log 'Missing a "## Fix" section (accepted aliases: "## Changes").'

for placeholder in '' '<!-- Describe the fix. -->'; do
  echo "case: Changes needs visible content, got '$placeholder'"
  set_pull_with_templates "${changes_body/What changed./$placeholder}" '[]'
  run_case_in "$empty_dir" 0
  expect_output 'linkage=fail'
  expect_log 'The "## Fix" section is empty (accepted aliases: "## Changes").'
done

echo 'case: policy.json replaces the default Changes alias for Fix with Implementation'
set_section_aliases '{"Fix": ["Implementation"]}'
set_pull_with_templates "${fix_body/Fix/Implementation}" "$gql_fix_template"
run_case_in "$empty_dir" 0
expect_output 'linkage=pass'

set_pull_with_templates "$changes_body" "$gql_fix_template"
run_case_in "$empty_dir" 0
expect_output 'linkage=fail'

echo 'case: policy.json sectionAliases still loads when title enforcement is off or uses explicit types'
set_pull_with_templates "${fix_body/Fix/Implementation}" "$gql_fix_template"
run_case_in "$empty_dir" 0 TITLE_MODE=off
expect_output 'linkage=pass'
run_case_in "$empty_dir" 0 TYPES=feat,fix
expect_output 'linkage=pass'

report_contract_tests 'check-contract pr-template'
