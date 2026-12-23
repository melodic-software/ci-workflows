#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

try_title() {
  local expected="$1" title="$2" status=0
  shift 2
  [[ "$expected" != fail ]] || status=1
  set_pull "$title" "$conforming_body" someone ''
  run_case "$status" "$@"
  expect_output "title=$expected"
}

echo "case: without types, the organization's convention gives the types and nothing else"
try_title pass 'security: do the thing'
try_title fail 'wip: do the thing'
expect_log 'allowed types: build, chore, ci, docs, feat, fix, perf, refactor, revert, security, style, test'
try_title fail "Merge branch 'main' into topic"
set_organization_convention "${organization_pattern/build/wip|build}"
try_title pass 'wip: do the thing'
set_organization_convention "$organization_pattern"

echo 'case: the read of the own convention names the base branch'
set_pull 'feat: do the thing' "$conforming_body" someone ''
run_case 0 BASE_REF=refs/heads/release
expect_gh_call '-f automation=refs/heads/release:automation.json'
expect_gh_call '-f convention=refs/heads/release:docs/conventions/source-control.yaml'
run_case 0
expect_gh_call '-f automation=HEAD:automation.json'
expect_gh_call '-f convention=HEAD:docs/conventions/source-control.yaml'

echo 'case: automation.json conventions.sourceControl wins over source-control.yaml and org convention'
set_own_convention 'subject_pattern: "^legacy: .+"'
set_own_automation '{"schemaVersion":1,"conventions":{"sourceControl":{"subjectPattern":"^(feat|wip)(\\(.+\\))?!?: .+","prTitlePattern":"^[A-Z]+-[0-9]+: 100% .+"}}}'
try_title pass 'ABC-12: 100% done'
try_title fail 'legacy: nope'
expect_log '::error::check-contract: the PR title does not match the title pattern in automation.json: "legacy: nope". Expected: ^[A-Z]+-[0-9]+: 100%25 .+'

set_own_automation '{"schemaVersion":1,"conventions":{"sourceControl":{"subjectPattern":"^(feat|wip)(\\(.+\\))?!?: .+"}}}'
try_title pass 'wip: do the thing'
try_title fail 'fix: do the thing'
expect_log 'allowed types: feat, wip'

echo 'case: automation.json without conventions.sourceControl patterns falls back transparently to source-control.yaml'
set_own_automation '{"schemaVersion":1,"conventions":{"standardsRepository":"melodic-software/standards"}}'
try_title pass 'legacy: ok'
expect_no_log '::warning::'

echo 'case: invalid automation.json or non-POSIX-ERE pattern warns and falls back'
for text in '{"schemaVersion":1,"conventions":{"sourceControl":{"prTitlePattern":"^\\d+"}}}' '{invalid' '[]'; do
  set_own_automation "$text"
  try_title pass 'legacy: ok'
  expect_log '::warning::check-contract: automation.json on the base branch is not valid JSON'
done
own_automation=null
own_convention=null

echo "case: the repository's own convention wins over the organization's"
set_own_convention "subject_pattern: '^((feat|wip)(\\(.+\\))?!?: .+|Merge .+|Revert \".+)' # own types"
try_title pass 'wip: do the thing'
try_title fail 'fix: do the thing'
expect_log 'allowed types: feat, wip'
set_own_convention "subject_pattern: '^(feat|wip)(\\(.+\\))?!?: .+'"
try_title pass 'wip: do the thing'

echo 'case: a pattern of another form is the whole rule, and pr_title_pattern goes first'
set_own_convention $'subject_pattern: "^x"\npr_title_pattern: "^[A-Z]+-[0-9]+: 100% .+"'
try_title pass 'ABC-12: 100% done'
try_title fail 'feat: do the thing'
expect_log '::error::check-contract: the PR title does not match the title pattern in docs/conventions/source-control.yaml: "feat: do the thing". Expected: ^[A-Z]+-[0-9]+: 100%25 .+'

echo 'case: a list of types in the options wins over both conventions'
try_title pass 'wip: do the thing' TYPES=wip
try_title fail 'ABC-12: 100% done' TYPES=wip
run_case 1 'OPTIONS_JSON={"types":", "}'
expect_log '::error::check-contract: types is empty'

echo "case: a convention that sets no usable pattern leaves the organization's rule in force"
for text in 'standards_repository: melodic-software/standards' 'subject_pattern: Conventional Commits' ''; do
  set_own_convention "$text"
  try_title pass 'security: do the thing'
  expect_no_log '::warning::'
done
for text in "subject_pattern: '^\\d+'" "subject_pattern: '('" 'subject_pattern: [' 'just text'; do
  set_own_convention "$text"
  try_title pass 'security: do the thing'
  expect_log '::warning::check-contract: docs/conventions/source-control.yaml on the base branch is not valid YAML'
  try_title fail 'wip: do the thing'
done
own_convention=null

echo "case: the step fails when the organization's convention cannot be read"
set_pull 'feat: do the thing' "$conforming_body" someone ''
printf 'dialect: posix-ere\n' >"$organization_convention"
run_case 1
expect_log '::error::check-contract: could not read the title rule from components/commit-convention/commit-convention.yml of melodic-software/standards'
rm -f -- "$organization_convention"
run_case 1
expect_log '::error::check-contract: could not read the title rule'

echo 'case: title-mode off reads no convention and leaves the other checks on'
try_title skipped 'any title at all' 'OPTIONS_JSON={"title-mode":"off"}'
expect_no_log 'could not read the title rule'
set_pull 'any title at all' "$conforming_body" someone 'do-not-merge'
run_case 1 TITLE_MODE=off
expect_output 'do-not-merge=fail'
run_case 1 TITLE_MODE=advisory
expect_log "::error::check-contract: title-mode must be 'enforce' or 'off', got: advisory"

echo 'case: title-mode off also holds in a merge group'
set_pull 'any title at all' "$conforming_body" someone ''
set_queue "1:${pr_number}::any title at all"
queue_ref="refs/heads/gh-readonly-queue/main/pr-${pr_number}-0123456789abcdef0123456789abcdef01234567"
run_case 0 PR_NUMBER='' EVENT_NAME=merge_group MERGE_GROUP_HEAD_REF="$queue_ref" TITLE_MODE=off
expect_output 'title=skipped'
expect_output 'do-not-merge=pass'

report_contract_tests 'title-rule'
