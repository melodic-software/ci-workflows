#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

workdir="$temporary_directory/work"
mkdir -p "$workdir"

summary=$'\n\n## Summary\n\nWhy.\n'
verification=$'\n## Verification\n\nTests passed.\n'
sections="${summary}${verification}"

set_body() {
  set_pull 'feat: add check-contract' "Closes #7$1" someone ''
}

offer_template() {
  jq --arg body "$1" '.data.repository.pullRequestTemplates = [{filename: "PULL_REQUEST_TEMPLATE.md", body: $body}]' \
    <"$fixtures/${pull_key}.json" >"$workdir/offered.json"
  mv -- "$workdir/offered.json" "$fixtures/${pull_key}.json"
}

template_sections=$'## Summary\n\n## Fix\n\n## Risk\n'

for extra_section in '' Fix Changes; do
  echo "case: Summary and Verification pass with the extra section '${extra_section}', whatever the template lists"
  set_body "${summary}${extra_section:+$'\n## '"${extra_section}"$'\n\nWhat changed.\n'}${verification}"
  offer_template "$template_sections"
  run_case 0
  expect_output 'linkage=pass'
done

echo 'case: every section of the template does not replace Verification'
set_body "${summary}"$'\n## Fix\n\nWhat changed.\n\n## Risk\n\nNone known.\n'
offer_template "$template_sections"
run_case 0
expect_output 'linkage=fail'
expect_log 'Missing a "## Verification" section.'

echo 'case: a template in the checkout of the pull request does not replace the policy'
mkdir -p "$workdir/checkout/.github"
printf '## Weakened\n' >"$workdir/checkout/.github/PULL_REQUEST_TEMPLATE.md"
set_body $'\n\n## Weakened\n\nBypass attempt.\n'
pushd "$workdir/checkout" >/dev/null
run_case 0
popd >/dev/null
expect_output 'linkage=fail'
expect_log 'Missing a "## Summary" section.'
expect_log 'Missing a "## Verification" section.'

echo 'case: a section that holds only a comment is empty'
set_body "${sections/Tests passed./<!-- Name the evidence. -->}"
run_case 0
expect_output 'linkage=fail'
expect_log 'The "## Verification" section is empty.'

echo 'case: a body that gh-preflight cannot check is a warning, or a failure under enforce'
set_pull 'feat: add check-contract' 'Closes #5' someone ''
run_case 0 RUNNER_OS=macOS
expect_output 'linkage=skipped'
expect_log '::warning::check-contract: gh-preflight could not check the body'
run_case 1 RUNNER_OS=macOS LINKAGE_MODE=enforce
expect_output 'unreadable=true'
expect_log '::error::check-contract: gh-preflight could not check the body'
expect_output 'title=pass'

echo 'case: a label that blocks the merge is not reported as unreadable when the body is'
set_pull 'feat: add check-contract' 'Closes #5' someone do-not-merge
run_case 1 RUNNER_OS=macOS LINKAGE_MODE=enforce
expect_output 'do-not-merge=fail'
expect_no_output 'unreadable=true'

echo 'case: a body that was not checked keeps the comment of an earlier run'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstill true')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0 RUNNER_OS=macOS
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
  run_case 1 RUNNER_TEMP="$broken_runner" RUNNER_OS=Linux RUNNER_ARCH=X64 ASSET_CACHE_DIR="$workdir/cache" \
    STUB_LOG="$workdir/stub.log" STUB_REPORT="$report" LINKAGE_MODE=enforce
  expect_output 'unreadable=true'
  expect_log 'without a valid report'
done
[[ ! -e "$workdir/stub.log" ]] || fail_case 'gh-preflight received a token' "$workdir/stub.log"

echo 'case: a bulleted Refs or Relates to marker satisfies linkage'
for bullet_ref in '- Refs: #12' '* Relates to: #12' '+ Refs: melodic-software/github-iac#396' '  - Refs: #12'; do
  set_pull 'feat: add check-contract' "${bullet_ref}${sections}" someone ''
  run_case 0
  expect_output 'linkage=pass'
done

echo 'case: a bulleted Refs marker with trailing prose or missing bullet space does not satisfy linkage'
for bad_bullet_ref in '- Refs: #12 trailing prose' '* Relates to: #12 and some prose' '-Refs: #12'; do
  set_pull 'feat: add check-contract' "${bad_bullet_ref}${sections}" someone ''
  run_case 0
  expect_output 'linkage=fail'
done

echo 'case: policy.json sets the sections and their aliases, with and without the title rule of standards'
set_required_sections '["Summary", "Change"]' '{"Change": ["Implementation"]}'
for override in TITLE_MODE=enforce TITLE_MODE=off TYPES=feat,fix; do
  set_body "${summary}"$'\n## Implementation\n\nWhat changed.\n'
  run_case 0 "$override"
  expect_output 'linkage=pass'
  set_body "$sections"
  run_case 0 "$override"
  expect_output 'linkage=fail'
  expect_log 'Missing a "## Change" section (accepted aliases: "## Implementation").'
done

report_contract_tests 'check-contract body-findings'
