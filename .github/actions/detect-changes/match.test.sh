#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

script_directory="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
temporary_directory="$(mktemp -d)"
trap 'rm -rf -- "$temporary_directory"' EXIT

failures=0
output_file="$temporary_directory/github-output"
log_file="$temporary_directory/log"

run_case() {
  local expected_status="$1" event_name="$2" files_list_failed="$3" files_list_path="$4" filters="$5" defaults="${6:-}"
  local selective_ci="${7-}"
  local actual_status
  : >"$output_file"
  set +e
  env \
    GITHUB_OUTPUT="$output_file" \
    EVENT_NAME="$event_name" \
    FILTERS="$filters" \
    DEFAULTS="$defaults" \
    FILES_LIST_PATH="$files_list_path" \
    FILES_LIST_FAILED="$files_list_failed" \
    MERGE_QUEUE_SELECTIVE_CI="$selective_ci" \
    bash "$script_directory/match.sh" >"$log_file" 2>&1
  actual_status=$?
  set -e
  if [[ "$actual_status" -ne "$expected_status" ]]; then
    echo "FAIL: expected exit $expected_status, got $actual_status"
    cat "$log_file"
    failures=$((failures + 1))
  fi
}

expect_results() {
  local expected="results=$1"
  if ! grep -qF -- "$expected" "$output_file"; then
    echo "FAIL: expected output '$expected', got:"
    cat "$output_file"
    cat "$log_file"
    failures=$((failures + 1))
  fi
}

expect_log() {
  local expected="$1"
  if ! grep -qF -- "$expected" "$log_file"; then
    echo "FAIL: expected log to contain '$expected', got:"
    cat "$log_file"
    failures=$((failures + 1))
  fi
}

expect_group() {
  local group="$1" value="$2"
  if ! grep -qF -- "\"${group}\":\"${value}\"" "$output_file"; then
    echo "FAIL: expected group '$group' to be '$value', got:"
    cat "$output_file"
    cat "$log_file"
    failures=$((failures + 1))
  fi
}

two_groups=$'markdown:\n  **/*.md\npowershell:\n  **/*.ps1\n  **/*.psd1'

files_markdown="$temporary_directory/files-markdown.txt"
printf '%s\n' 'docs/guide.md' 'README.md' >"$files_markdown"

files_mixed="$temporary_directory/files-mixed.txt"
printf '%s\n' 'scripts/tool.ps1' 'nested/deep/notes.md' >"$files_mixed"

files_none="$temporary_directory/files-none.txt"
printf '%s\n' 'src/app.cs' >"$files_none"

files_empty="$temporary_directory/files-empty.txt"
: >"$files_empty"

echo 'case: non-pull_request event is relevant everywhere'
run_case 0 push false '' "$two_groups"
expect_results '{"markdown":"true","powershell":"true"}'

echo 'case: failed file listing fails open to relevant everywhere'
run_case 0 pull_request true '' "$two_groups"
expect_results '{"markdown":"true","powershell":"true"}'
expect_log 'Changed-file listing unavailable'

echo 'case: missing file-listing path fails open to relevant everywhere'
run_case 0 pull_request false "$temporary_directory/does-not-exist.txt" "$two_groups"
expect_results '{"markdown":"true","powershell":"true"}'

echo 'case: only the matching group is relevant'
run_case 0 pull_request false "$files_markdown" "$two_groups"
expect_results '{"markdown":"true","powershell":"false"}'

echo 'case: globs match at any depth and groups match independently'
run_case 0 pull_request false "$files_mixed" "$two_groups"
expect_results '{"markdown":"true","powershell":"true"}'

echo 'case: no group matches an out-of-scope change'
run_case 0 pull_request false "$files_none" "$two_groups"
expect_results '{"markdown":"false","powershell":"false"}'

echo 'case: an empty file listing matches nothing'
run_case 0 pull_request false "$files_empty" "$two_groups"
expect_results '{"markdown":"false","powershell":"false"}'

echo 'case: patterns are root-anchored like Actions paths filters'
anchored=$'docs:\n  docs/**'
files_lookalike="$temporary_directory/files-lookalike.txt"
printf '%s\n' 'other/docs/page.md' >"$files_lookalike"
run_case 0 pull_request false "$files_lookalike" "$anchored"
expect_results '{"docs":"false"}'
files_docs="$temporary_directory/files-docs.txt"
printf '%s\n' 'docs/page.md' >"$files_docs"
run_case 0 pull_request false "$files_docs" "$anchored"
expect_results '{"docs":"true"}'

echo 'case: comments and blank lines are ignored'
commented=$'# lane filters\n\nmarkdown:\n  # markdown sources\n  **/*.md\n'
run_case 0 pull_request false "$files_markdown" "$commented"
expect_results '{"markdown":"true"}'

echo 'case: a group with no usable patterns fails open with a warning'
vacuous=$'markdown:\n  **/*.md\nempty:\n  # nothing here'
run_case 0 pull_request false "$files_none" "$vacuous"
expect_results '{"markdown":"false","empty":"true"}'
expect_log "Filter group 'empty' has no usable patterns"

echo 'case: negation is a hard configuration error'
run_case 1 pull_request false "$files_markdown" $'markdown:\n  **/*.md\n  !docs/**'
expect_log "uses '!' negation"

echo 'case: ? and + are hard configuration errors'
run_case 1 pull_request false "$files_markdown" $'markdown:\n  **/*.jsx?'
expect_log "contains '?' or '+'"
run_case 1 pull_request false "$files_markdown" $'markdown:\n  v[0-9]+/**'
expect_log "contains '?' or '+'"

echo 'case: the first group with an unsupported pattern names the error'
run_case 1 pull_request false "$files_markdown" $'ok:\n  **/*.md\nplus:\n  a+\nnegated:\n  !docs/**'
expect_log "contains '?' or '+'"
run_case 1 pull_request false "$files_markdown" $'ok:\n  **/*.md\nnegated:\n  a+\n  !docs/**'
expect_log "uses '!' negation"

echo 'case: a config error fails even on the run-everything fallback path'
run_case 1 push false '' $'markdown:\n  !docs/**'

echo 'case: a pattern before any group header is a configuration error'
run_case 1 pull_request false "$files_markdown" $'**/*.md\nmarkdown:'
expect_log 'appears before any'

echo 'case: an invalid group name is a configuration error'
run_case 1 pull_request false "$files_markdown" $'bad name:\n  **/*.md'
expect_log 'Invalid filter group name'

echo 'case: a duplicate group name is a configuration error'
run_case 1 pull_request false "$files_markdown" $'markdown:\n  **/*.md\nmarkdown:\n  **/*.markdown'
expect_log 'Duplicate filter group'

echo 'case: declaring no groups is a configuration error'
run_case 1 pull_request false "$files_markdown" $'# only a comment\n'
expect_log 'declared no groups'

echo 'case: a listing carrying a rename previous path matches it'
files_renamed="$temporary_directory/files-renamed.txt"
printf '%s\n' 'scripts/tool.txt' 'scripts/tool.ps1' >"$files_renamed"
run_case 0 pull_request false "$files_renamed" "$two_groups"
expect_results '{"markdown":"false","powershell":"true"}'

echo 'case: an indented header-shaped line is a configuration error'
run_case 1 pull_request false "$files_markdown" $'markdown:\n  docs:\n  **/*.md'
expect_log 'group headers must be unindented'

echo 'case: more groups than the xargs -P cap still match independently'
many_groups=$'g0:
  **/*.md
g1:
  **/*.ps1
g2:
  **/*.cs
g3:
  **/*.ts
g4:
  **/*.py
g5:
  **/*.go
g6:
  **/*.rb
g7:
  **/*.rs
'
files_many="$temporary_directory/files-many.txt"
printf '%s\n' 'docs/a.md' 'lib/a.cs' 'pkg/a.py' 'cmd/a.go' 'app/a.rs' >"$files_many"
run_case 0 pull_request false "$files_many" "$many_groups"
expect_results '{"g0":"true","g1":"false","g2":"true","g3":"false","g4":"true","g5":"true","g6":"false","g7":"true"}'

for selective_ci in '' false TRUE 1; do
  echo "case: merge_group runs full CI while the switch is '$selective_ci'"
  run_case 0 merge_group false "$files_markdown" "$two_groups" '' "$selective_ci"
  expect_results '{"markdown":"true","powershell":"true"}'
  expect_log 'full CI'
done

echo 'case: merge_group runs full CI for the run-checks defaults'
run_case 0 merge_group false "$files_markdown" '' run-checks
expect_group markdown true
expect_group ruff true
expect_group osv-scanner true

echo 'case: a pull request stays selective whatever the switch says'
run_case 0 pull_request false "$files_markdown" "$two_groups" '' false
expect_results '{"markdown":"true","powershell":"false"}'

echo 'case: merge_group with selective CI skips the groups that a docs-only diff does not match'
run_case 0 merge_group false "$files_markdown" "$two_groups" '' true
expect_results '{"markdown":"true","powershell":"false"}'
if ! grep -qF -- 'skipped=,powershell,' "$output_file"; then
  echo "FAIL: expected skipped=,powershell, for merge_group docs-only diff, got:"
  cat "$output_file"
  failures=$((failures + 1))
fi

echo 'case: merge_group mixed diff matches relevant groups independently'
run_case 0 merge_group false "$files_mixed" "$two_groups" '' true
expect_results '{"markdown":"true","powershell":"true"}'

echo 'case: merge_group failed file listing fails open to relevant everywhere'
run_case 0 merge_group true '' "$two_groups" '' true
expect_results '{"markdown":"true","powershell":"true"}'
expect_log 'Changed-file listing unavailable'

echo 'case: merge_group missing file-listing path fails open to relevant everywhere'
run_case 0 merge_group false "$temporary_directory/does-not-exist.txt" "$two_groups" '' true
expect_results '{"markdown":"true","powershell":"true"}'

assigned=$'markdown:\n  **/*.md\npowershell:\n  **/*.ps1\nignored:\n  LICENSE'
echo 'case: with an ignored group, a file of a group starts only that group'
run_case 0 pull_request false "$files_markdown" "$assigned"
expect_results '{"markdown":"true","powershell":"false","ignored":"false"}'

echo 'case: a file of the ignored group starts no other group'
printf '%s\n' 'LICENSE' >"$temporary_directory/files-unread.txt"
run_case 0 pull_request false "$temporary_directory/files-unread.txt" "$assigned"
expect_results '{"markdown":"false","powershell":"false","ignored":"true"}'

echo 'case: with an ignored group, a file of no group makes every group relevant and is named'
printf '%s\n' 'docs/guide.md' 'src/app.cs' 'LICENSE' >"$temporary_directory/files-unassigned.txt"
run_case 0 pull_request false "$temporary_directory/files-unassigned.txt" "$assigned"
expect_results '{"markdown":"true","powershell":"true","ignored":"true"}'
expect_log "add each to the groups of the jobs that read it, or to 'ignored' if no job reads it:"
expect_log 'src/app.cs'

echo 'case: with an ignored group, a file name cannot start a workflow command'
printf '%s\n' '::add-mask::true' 'docs/##[add-mask]true' >"$temporary_directory/files-command.txt"
run_case 0 pull_request false "$temporary_directory/files-command.txt" "$assigned"
expect_results '{"markdown":"true","powershell":"true","ignored":"true"}'
expect_log '- ::add-mask::true'
if grep -qE -- '^::add-mask::|##\[add-mask\]' "$log_file"; then
  echo 'FAIL: a file name was printed as a workflow command:'
  cat "$log_file"
  failures=$((failures + 1))
fi

echo 'case: an ignored group beside the defaults is a configuration error'
run_case 1 pull_request false "$files_markdown" "$assigned" run-checks
expect_log "'ignored', formerly 'run-nothing', cannot be combined with defaults"
run_case 1 pull_request false "$files_markdown" "${assigned/ignored:/run-nothing:}" run-checks
expect_log "cannot be combined with defaults"

echo 'case: the former name run-nothing alone is a configuration error that names ignored'
run_case 1 pull_request false "$files_markdown" "${assigned/ignored:/run-nothing:}"
expect_log "'run-nothing' is now called 'ignored'"

echo 'case: run-nothing beside ignored is an ordinary group'
run_case 0 pull_request false "$temporary_directory/files-unassigned.txt" "$assigned"$'\nrun-nothing:\n  LICENSE'
expect_results '{"markdown":"true","powershell":"true","ignored":"true","run-nothing":"true"}'

echo 'case: with an ignored group, a file name that Git quotes makes every group relevant'
printf '%s\n' 'docs/übersicht.md' >"$temporary_directory/files-quoted.txt"
run_case 0 pull_request false "$temporary_directory/files-quoted.txt" "$assigned"
expect_results '{"markdown":"true","powershell":"true","ignored":"true"}'

echo 'case: with an ignored group, an empty file listing still matches nothing'
run_case 0 pull_request false "$files_empty" "$assigned"
expect_results '{"markdown":"false","powershell":"false","ignored":"false"}'

echo 'case: an empty caller list uses the run-checks defaults'
run_case 0 pull_request false "$files_markdown" '' run-checks
expect_group markdown true
expect_group ruff false
expect_group osv-scanner false

echo 'case: a caller group with the name of a default adds its patterns and keeps the default ones'
template_group=$'markdown:\n  notes/*.txt'
files_notes="$temporary_directory/files-notes.txt"
printf '%s\n' 'notes/today.txt' >"$files_notes"
run_case 0 pull_request false "$files_notes" "$template_group" run-checks
expect_group markdown true
run_case 0 pull_request false "$files_markdown" "$template_group" run-checks
expect_group markdown true
run_case 0 pull_request false "$files_notes" '' run-checks
expect_group markdown false

echo 'case: a change to only the settings of a check runs it'
for settings_change in '.markdownlint-cli2.jsonc markdown' 'services/api/ruff.toml ruff' \
  '.golangci.yml golangci' 'automation.json tombi' '.github/automation.json dotnet-format' \
  '.github/workflows/pr-require-checks.yml psscriptanalyzer' \
  '.github/workflows/_pr-run-checks.yml osv-scanner' \
  'eng/dotnet-analysis/rules.globalconfig dotnet-format'; do
  printf '%s\n' "${settings_change% *}" >"$temporary_directory/files-settings.txt"
  run_case 0 pull_request false "$temporary_directory/files-settings.txt" '' run-checks
  expect_group "${settings_change##* }" true
done

echo 'case: a PowerShell file counts in any letter case'
printf '%s\n' 'tools/Run.PS1' >"$temporary_directory/files-powershell.txt"
run_case 0 pull_request false "$temporary_directory/files-powershell.txt" '' run-checks
expect_group psscriptanalyzer true

echo 'case: an empty caller group with the name of a default keeps the default patterns; ** always runs it'
printf '%s\n' 'LICENSE' >"$temporary_directory/files-license.txt"
run_case 0 pull_request false "$temporary_directory/files-license.txt" $'markdown:\nruff:\n  **' run-checks
expect_group markdown false
expect_group ruff true

echo 'case: a caller group with any other name passes through beside the defaults'
lane_group=$'deploy-lane:\n  infra/**\nretired-check:\n  **/*.yml'
printf '%s\n' 'infra/main.bicep' >"$temporary_directory/files-infra.txt"
run_case 0 pull_request false "$temporary_directory/files-infra.txt" "$lane_group" run-checks
expect_results '{"deploy-lane":"true","retired-check":"false","markdown":"false"'

echo 'case: the defaults fail open like caller groups'
run_case 0 pull_request true '' '' run-checks
expect_group ruff true
run_case 0 push false '' '' run-checks
expect_group ruff true

echo 'case: caller patterns are still validated beside the defaults'
run_case 1 pull_request false "$files_markdown" $'markdown:\n  !docs/**' run-checks
expect_log "uses '!' negation"

echo 'case: a caller that repeats a group beside the defaults is a configuration error'
run_case 1 pull_request false "$files_markdown" $'markdown:\n  a/**\nmarkdown:\n  b/**' run-checks
expect_log 'Duplicate filter group'

echo 'case: an unknown default set is a configuration error'
run_case 1 pull_request false "$files_markdown" "$two_groups" run-check
expect_log "defaults 'run-check' is not a known filter set. Fix:"

echo 'case: an empty caller list without defaults is a configuration error'
run_case 1 pull_request false "$files_markdown" ''
expect_log 'FILTERS is required'

if [[ "$failures" -gt 0 ]]; then
  echo "$failures test(s) failed."
  exit 1
fi
echo 'All change-detection matcher tests passed.'
