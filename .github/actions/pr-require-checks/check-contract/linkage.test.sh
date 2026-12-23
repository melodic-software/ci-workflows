#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

# shellcheck source=contract-test-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/contract-test-helpers.sh"

labels_key="repos_melodic-software_ci-workflows_issues_${pr_number}_labels"

echo 'case: every closing-keyword form satisfies linkage'
for keyword in Close Closes Closed Fix Fixes Fixed Resolve Resolves Resolved; do
  body="${keyword} #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n'
  set_pull 'feat: add check-contract' "$body" someone ''
  run_case 0
  expect_output 'linkage=pass'
done

echo 'case: a cross-repository closing reference satisfies linkage'
set_pull 'feat: add check-contract' "Closes melodic-software/github-iac#396"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: a keyword embedded in a longer word does not satisfy linkage'
set_pull 'feat: add check-contract' "This prefixes #12 nothing"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Missing a native closing keyword'

echo 'case: both no-issue markers satisfy linkage'
for marker in 'No linked issue' 'No related issue: nothing to close'; do
  set_pull 'feat: add check-contract' "${marker}"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
  run_case 0
  expect_output 'linkage=pass'
done

echo 'case: a Refs marker satisfies linkage without counting as a closer'
set_pull 'feat: add check-contract' "Refs: #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'
set_pull 'feat: add check-contract' "Relates to: melodic-software/github-iac#396"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: a Refs marker without a colon does not satisfy linkage'
set_pull 'feat: add check-contract' "Refs #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Missing a native closing keyword'

echo 'case: a Refs marker with trailing prose does not satisfy linkage'
set_pull 'feat: add check-contract' "Refs: #12 and some prose"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'

echo 'case: a negated closing reference fails linkage outright'
set_pull 'feat: add check-contract' "This does not close #12."$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n\nNo linked issue\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Negated closing reference ("close #12" (trigger "not"))'

echo 'case: a correlative "not only ... but" closer is affirmative'
set_pull 'feat: add check-contract' "This not only documents but fixes #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: a negation before a sentence break does not reach the keyword'
set_pull 'feat: add check-contract' "There is no ambiguity. This closes #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: a contracted negation is detected'
set_pull 'feat: add check-contract' "It doesn't close #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n\nNo linked issue\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'trigger "doesn'"'"'t"'

typographic_apostrophe=$'\xe2\x80\x99'
for locale in C.UTF-8 C; do
  echo "case: a contracted negation with a typographic apostrophe is detected (LC_ALL=${locale})"
  set_pull 'feat: add check-contract' "It doesn${typographic_apostrophe}t in any way really close #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n\nNo linked issue\n' someone ''
  run_case 0 LC_ALL="$locale"
  expect_output 'linkage=fail'
  expect_log 'trigger "doesn'"'"'t"'
done

echo 'case: a negation five words before the keyword is detected'
set_pull 'feat: add check-contract' "Not one two three four closes #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n\nNo linked issue\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'trigger "Not"'

echo 'case: a negation six words before the keyword is not detected'
set_pull 'feat: add check-contract' "Not one two three four five closes #12"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

time_repeats() {
  local repeats="$1" body elapsed started
  printf -v body '%*s' "$repeats" ''
  body="${body// /closes #1 }"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n'
  set_pull 'feat: add check-contract' "$body" someone ''
  best_time=''
  for _ in 1 2; do
    started="$EPOCHREALTIME"
    run_case 0
    elapsed="$(awk -v a="$started" -v b="$EPOCHREALTIME" 'BEGIN { printf "%.3f", b - a }')"
    expect_output 'linkage=pass'
    if [[ -z "$best_time" ]] || awk -v a="$elapsed" -v b="$best_time" 'BEGIN { exit !(a < b) }'; then
      best_time="$elapsed"
    fi
  done
}
echo "case: a long line of closing keywords scans in linear time ($(awk -W version 2>&1 | head -n 1))"
time_repeats 4000
time_4000="$best_time"
time_repeats 8000
time_8000="$best_time"
echo "  4000 repeats: ${time_4000} s; 8000 repeats: ${time_8000} s"
if ! awk -v t="$time_4000" 'BEGIN { exit !(t < 5) }'; then
  fail_case "4000 repeats took ${time_4000} s, expected under 5 s"
fi
if ! awk -v a="$time_4000" -v b="$time_8000" 'BEGIN { exit !(b < 3 * a) }'; then
  fail_case "8000 repeats took ${time_8000} s, at least 3x the ${time_4000} s for 4000"
fi

sections=$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n'
tracker_pattern='[a-z][a-z0-9]*-[0-9]+'

echo 'case: the default pattern rejects a tracker id and keeps the #N message'
set_pull 'feat: add check-contract' "Closes ENG-123${sections}" someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Missing a native closing keyword (Closes/Fixes/Resolves #N).'
run_case 0 ISSUE_REF_PATTERN=''
expect_output 'linkage=fail'
set_pull 'feat: add check-contract' "Closes #12${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN=''
expect_output 'linkage=pass'

echo 'case: a custom pattern accepts its own ids as closers and Refs markers'
set_pull 'feat: add check-contract' "Closes ENG-123${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'
set_pull 'feat: add check-contract' "Refs: SW2-1${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'

echo 'case: a custom pattern replaces #N and names itself in the message'
set_pull 'feat: add check-contract' "Closes #12${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'
expect_log 'Missing a recognized closing keyword (Closes/Fixes/Resolves <ref>).'
expect_log "issue-ref-pattern \`${tracker_pattern}\`"
set_pull 'feat: add check-contract' "Refs: #12${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'

echo 'case: a custom pattern does not match inside a hyphenated word'
set_pull 'feat: add check-contract' "Uses fixture-1 and the resolver-3 module.${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'
set_pull 'feat: add check-contract' "Fixes: ENG-7${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'

echo 'case: a POSIX case class in a custom pattern still matches'
set_pull 'feat: add check-contract' "Closes ENG-123${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN='[[:upper:]]+-[0-9]+'
expect_output 'linkage=pass'
set_pull 'feat: add check-contract' "Refs: ENG-123${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN='[[:upper:]]+-[0-9]+'
expect_output 'linkage=pass'

echo 'case: a custom id followed by more hyphenated text is not a match'
set_pull 'feat: add check-contract' "Closes ENG-123-extra${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'
set_pull 'feat: add check-contract' "Closes ENG-123.${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'
set_pull 'feat: add check-contract' "Closes #12-followup${sections}" someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: the default negation message is unchanged'
set_pull 'feat: add check-contract' "This does not close #12.${sections}"$'\nNo linked issue\n' someone ''
run_case 0
expect_log "GitHub's linkage parser ignores the surrounding words"
expect_log 'use "Refs: #N" (or "Relates to: #N") on its own line instead.'

echo 'case: negation handling applies to a custom pattern'
set_pull 'feat: add check-contract' "This does not close ENG-123.${sections}"$'\nNo linked issue\n' someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=fail'
expect_log 'Negated closing reference ("close ENG-123" (trigger "not"))'

echo 'case: the no-issue opt-out still passes with a custom pattern'
set_pull 'feat: add check-contract' "No related issue: tooling only${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="$tracker_pattern"
expect_output 'linkage=pass'

echo 'case: an invalid or empty-matching pattern is rejected before any API call'
for bad_pattern in '([a-z' 'a)|(b'; do
  run_case 1 ISSUE_REF_PATTERN="$bad_pattern"
  expect_log 'issue-ref-pattern is not a valid extended regex'
  expect_no_gh_calls_at_all
done
for bad_pattern in '.*' '(#[0-9]+)?'; do
  run_case 1 ISSUE_REF_PATTERN="$bad_pattern"
  expect_log 'issue-ref-pattern matches the empty string'
  expect_no_gh_calls_at_all
done
for bad_pattern in '^[a-z]+-[0-9]+' '[a-z]+-[0-9]+$'; do
  run_case 1 ISSUE_REF_PATTERN="$bad_pattern"
  expect_log 'issue-ref-pattern must not be anchored'
  expect_no_gh_calls_at_all
done
run_case 1 ISSUE_REF_PATTERN=$'#[0-9]+\n.*'
expect_log 'issue-ref-pattern must be a single line'
expect_no_gh_calls_at_all

echo 'case: a pattern carrying awk code is data, not code'
injected="$temporary_directory/injected"
set_pull 'feat: add check-contract' "Closes #12${sections}" someone ''
run_case 0 ISSUE_REF_PATTERN="x\" ~ system(\"touch ${injected}\") ~ \"x"
if [[ -e "$injected" ]]; then
  fail_case 'the issue-ref-pattern input executed as awk code'
fi

echo 'case: a closing keyword only inside an HTML comment does not satisfy linkage'
set_pull 'feat: add check-contract' "<!-- Closes #12 -->"$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'Missing a native closing keyword'

echo 'case: a closing keyword only inside a fenced code block does not satisfy linkage'
set_pull 'feat: add check-contract' '```'$'\nCloses #12\n''```'$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'

echo 'case: a closing keyword only inside an inline code span does not satisfy linkage'
# shellcheck disable=SC2016 # the backticks are the Markdown code span under test.
set_pull 'feat: add check-contract' 'Write `Closes #12` in the body.'$'\n\n## Summary\n\ns\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'

echo 'case: each missing contract section is reported by name'
for section in Summary Fix Verification Related; do
  body='Closes #12'$'\n'
  for present in Summary Fix Verification Related; do
    if [[ "$present" == "$section" ]]; then
      continue
    fi
    body+=$'\n## '"$present"$'\n\ncontent\n'
  done
  set_pull 'feat: add check-contract' "$body" someone ''
  run_case 0
  expect_output 'linkage=fail'
  expect_log "Missing a \"## ${section}\" section."
done

echo 'case: an empty contract section is reported as empty, not missing'
set_pull 'feat: add check-contract' 'Closes #12'$'\n\n## Summary\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=fail'
expect_log 'The "## Summary" section is empty. Describe what this PR changes and why, in a sentence or two.'

echo 'case: a nested subsection counts as its parent section content'
set_pull 'feat: add check-contract' 'Closes #12'$'\n\n## Summary\n\n### Detail\n\nnested content\n\n## Fix\n\nf\n\n## Verification\n\nv\n\n## Related\n\nr\n' someone ''
run_case 0
expect_output 'linkage=pass'

echo 'case: an exempt author skips the linkage check entirely'
set_pull 'build: bump a dependency' 'Bumps a thing.' 'dependabot[bot]' ''
run_case 0 'EXEMPT_AUTHORS=dependabot[bot]'
expect_output 'linkage=exempt'
expect_log 'matches an exempt-authors entry'

echo 'case: a non-listed author is not exempt'
set_pull 'build: bump a dependency' 'Bumps a thing.' 'renovate[bot]' ''
run_case 0 'EXEMPT_AUTHORS=dependabot[bot]'
expect_output 'linkage=fail'

echo 'case: the last entry of a multi-author exempt list still matches'
set_pull 'build: bump a dependency' 'Bumps a thing.' 'renovate[bot]' ''
run_case 0 'EXEMPT_AUTHORS=dependabot[bot],renovate[bot]'
expect_output 'linkage=exempt'

echo 'case: an advisory failure creates the marker comment and adds the label'
set_comments '[]'
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_output 'linkage=fail'
expect_gh_call "POST repos/${repository}/issues/${pr_number}/comments"
expect_comment_body "POST_${comments_key}" '<!-- check-contract:linkage -->'
expect_comment_body "POST_${comments_key}" 'Missing a "## Summary" section.'
expect_gh_call "POST repos/${repository}/issues/${pr_number}/labels"
expect_log '::warning::check-contract: Missing a native closing keyword'

echo 'case: a second advisory failure edits the existing marker comment'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstale text')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_gh_call "PATCH repos/${repository}/issues/comments/1001"
expect_no_gh_call "POST repos/${repository}/issues/${pr_number}/comments"

echo 'case: a 403 on the comment write leaves the exit code unchanged'
set_comments '[]'
printf '%s\n' 'gh: Forbidden (HTTP 403)' >"$fixtures/POST_${comments_key}.err"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_log '::notice::check-contract: upserting the linkage comment was refused (HTTP 403); continuing without it'
rm -f -- "$fixtures/POST_${comments_key}.err"

echo 'case: a 403 on the label write leaves the exit code unchanged'
printf '%s\n' 'gh: Forbidden (HTTP 403)' >"$fixtures/POST_${labels_key}.err"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_log '::notice::check-contract: adding the linkage label was refused (HTTP 403); continuing without it'
rm -f -- "$fixtures/POST_${labels_key}.err"

echo 'case: a linkage pass removes the label and deletes the marker comment'
set_comments "[$(bot_comment 1001 '<!-- check-contract:linkage -->\nstale failure text')]"
set_pull 'feat: add check-contract' "$conforming_body" someone 'needs-issue-linkage'
run_case 0
expect_output 'linkage=pass'
expect_gh_call "DELETE repos/${repository}/issues/comments/1001"
expect_no_gh_call "PATCH repos/${repository}/issues/comments/1001"
expect_gh_call "DELETE repos/${repository}/issues/${pr_number}/labels/needs-issue-linkage"
echo 'case: a linkage pass with no label or marker comment issues no delete'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone ''
run_case 0
expect_no_gh_call 'DELETE'

echo 'case: linkage-mode enforce fails the step on a linkage failure'
set_comments '[]'
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 1 LINKAGE_MODE=enforce
expect_output 'linkage=fail'
expect_log '::error::check-contract: Missing a native closing keyword'

echo 'case: a planted marker comment from a user account does not capture the upsert'
set_comments "[$(user_comment 900 '<!-- check-contract:linkage -->\nplanted by a stranger')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_gh_call "POST repos/${repository}/issues/${pr_number}/comments"
expect_no_gh_call 'PATCH repos/'

echo 'case: the newest bot marker comment is the one edited'
set_comments "[$(bot_comment 900 '<!-- check-contract:linkage -->\nold'),$(user_comment 950 '<!-- check-contract:linkage -->\nplanted'),$(bot_comment 1200 '<!-- check-contract:linkage -->\nnewer')]"
set_pull 'feat: add check-contract' 'nothing here' someone ''
run_case 0
expect_gh_call "PATCH repos/${repository}/issues/comments/1200"

echo 'case: the newest bot marker comment is selected across pages'
comments_beyond_one_page
rm -f -- "$fixtures/GET_${comments_key}.json"
printf '[[%s],[%s]]' "$(bot_comment 900 '<!-- check-contract:linkage -->\nold')" "$(bot_comment 1200 '<!-- check-contract:linkage -->\nnewer')" \
  >"$fixtures/GET_${comments_key}.pages.json"
run_case 0
expect_gh_call "PATCH repos/${repository}/issues/comments/1200 "
expect_no_gh_call 'comments/900'
rm -f -- "$fixtures/GET_${comments_key}.pages.json"

echo 'case: a non-ASCII linkage label is percent-encoded as UTF-8 in the DELETE path'
set_comments '[]'
set_pull 'feat: add check-contract' "$conforming_body" someone 'needs-issue-linkage-é'
run_case 0 'LINKAGE_LABEL=needs-issue-linkage-é'
expect_output 'linkage=pass'
expect_gh_call "DELETE repos/${repository}/issues/${pr_number}/labels/needs-issue-linkage-%C3%A9"

echo 'case: linkage-mode off reads no body and clears what an earlier run left'
set_comments "[$(bot_comment 900 '<!-- check-contract:linkage -->\nold')]"
set_pull 'feat: add check-contract' 'nothing here' someone 'needs-issue-linkage'
run_case 0 'OPTIONS_JSON={"linkage-mode":"off"}'
expect_output 'linkage=skipped'
expect_no_log 'issue-linkage contract'
expect_gh_call "DELETE repos/${repository}/issues/comments/900"
expect_gh_call "DELETE repos/${repository}/issues/${pr_number}/labels/needs-issue-linkage"

report_contract_tests 'check-contract linkage'
