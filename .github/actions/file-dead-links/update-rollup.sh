#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GH_TOKEN:?GH_TOKEN is required}"
LINKS="${LINKS:-[]}"
MORE="${MORE:-0}"
RUN_URL="${RUN_URL:-}"
MARKER="${MARKER:-<!-- link-check-dead-pointer rollup -->}"
DEMOTION_PATH="${DEMOTION_PATH:-}"
WORK_STATUS_FIELD_NAME="${WORK_STATUS_FIELD_NAME:-Work status}"

[[ "$MORE" =~ ^[0-9]+$ ]] || MORE=0

if ! listing="$(MARKER="$MARKER" gh api --paginate "repos/$GITHUB_REPOSITORY/issues?state=all&creator=github-actions%5Bbot%5D&per_page=100" \
  --jq '.[] | select(.pull_request == null)
    | select((.body // "") | sub("^\\s+"; "") | split("\n")[0] | rtrimstr("\r") == env.MARKER)
    | "\(.number) \(.state) \(.state_reason // "none")"')"; then
  echo "::error::file-dead-links: could not read the dead-link issues of $GITHUB_REPOSITORY, so nothing was written. The gh error above names the cause. Fix: re-run the job. If it fails again with HTTP 401 or 403, give its token issues: write. Not a fix: removing this step."
  exit 1
fi

number=''
state=''
reason=''
while read -r n s r; do
  [[ "$n" =~ ^[0-9]+$ ]] || continue
  if [[ -z "$number" || ("$s" == "open" && "$state" != "open") || ("$state" != "open" && "$s" != "open" && n -gt number) ]]; then
    number="$n"
    state="$s"
    reason="$r"
  fi
done <<<"$listing"

count="$(jq 'length' <<<"$LINKS")"

write_summary() {
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '# Dead-link rollup\n\n%s\n' "$1" >>"$GITHUB_STEP_SUMMARY"
  fi
  echo "$1"
}

if ((count == 0)); then
  if [[ "$state" != "open" ]]; then
    write_summary "No dead links, and no open rollup issue: nothing to do."
    exit 0
  fi
  gh api -X POST "repos/$GITHUB_REPOSITORY/issues/$number/comments" \
    -f body="The link check reported no dead links in $RUN_URL: closing." >/dev/null
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/$number" -f state=closed -f state_reason=completed >/dev/null
  write_summary "No dead links: closed the rollup #$number as completed."
  exit 0
fi

if [[ "$state" == "closed" && "$reason" == "not_planned" ]]; then
  write_summary "$count dead links, but the rollup #$number was closed as not planned: left alone. Reopen it to resume the list."
  exit 0
fi

render_body() {
  local keep_n="$1"
  local more_n=$((MORE + count - keep_n))
  jq -r --arg marker "$MARKER" --arg run "$RUN_URL" --arg demote "$DEMOTION_PATH" \
    --argjson keep "$keep_n" --argjson more "$more_n" '
    "\($marker)\n\n"
    + "## Summary\n\n"
    + "The weekly online link check found these links dead in \($run). Each run rewrites this list.\n\n"
    + ([.[:$keep][] | "- [ ] `\(.url)`, status \(.status // "none"): "
        + ([.locations[:5][] | "`\(.path)`" + (if .line then " line \(.line)" else "" end)] | join(", "))
        + (((.more_locations // 0) + ((.locations | length) - 5 | if . < 0 then 0 else . end)) as $k
           | if $k > 0 then ", +\($k) more locations" else "" end)]
       | join("\n"))
    + (if $more > 0 then "\n- +\($more) more, see the run." else "" end)
    + "\n\n## Context\n\nThe status is the code alone: the text the server sent is left out, since it is written outside the org and intake reads this body.\n\n"
    + "Fix: point each listed place at a live source that holds the same fact, or remove the pointer. A page that is alive but refuses the checker gets an exact-URL `.lycheeignore` entry under a reason comment of at most 2 lines ending in a URL that records the dated evidence. Not a fix: ignoring a page that is gone or more than the exact URL, or closing this issue while a listed link is dead.\n\n"
    + (if ($demote | length) > 0 then
        "When no live source is left, follow [the demotion path when a pointer later dies](\($demote)): demote the pointer to a stamped record or an archived-snapshot citation; never re-expand it into a copy.\n\n"
      else "" end)
    + "## Acceptance criteria\n\n- [ ] Every URL listed above is removed, replaced with a live target, or, when its page is alive, ignored via `.lycheeignore` with dated evidence, so the weekly link check reports zero dead links.\n"
  ' <<<"$LINKS"
}

keep="$count"
body="$(render_body "$keep")"
while ((${#body} > 60000 && keep > 0)); do
  keep=$((keep - 1))
  body="$(render_body "$keep")"
done

resolve_work_status_field_id() {
  local owner="${GITHUB_REPOSITORY%%/*}"
  local repo_name="${GITHUB_REPOSITORY#*/}"
  gh api graphql \
    -f owner="$owner" \
    -f name="$repo_name" \
    -f query='query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        issueFields(first: 50) {
          nodes { ... on IssueFieldSingleSelect { fullDatabaseId name } }
        }
      }
    }' 2>/dev/null |
    jq -r --arg fieldName "$WORK_STATUS_FIELD_NAME" '.data.repository.issueFields.nodes[] | select(.name == $fieldName) | .fullDatabaseId' 2>/dev/null || true
}

if [[ -z "$number" ]]; then
  number="$(gh api -X POST "repos/$GITHUB_REPOSITORY/issues" -f type=Task \
    -f title="Dead links found by the online link check" -f body="$body" --jq .number)"
  if [[ ! "$number" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::file-dead-links: GitHub gave no issue number for the new dead-link issue in $GITHUB_REPOSITORY. Fix: re-run the job. It finds the issue if GitHub did open it, and opens it otherwise. Not a fix: opening an issue by hand, because the job does not find that one."
    exit 1
  fi
  gh api -X POST "repos/$GITHUB_REPOSITORY/issues/$number/labels" -f "labels[]=recurring" >/dev/null 2>&1 || true
  if [[ -n "$WORK_STATUS_FIELD_NAME" ]]; then
    field_id="$(resolve_work_status_field_id | head -n 1)"
    if [[ "$field_id" =~ ^[1-9][0-9]*$ ]]; then
      if ! jq -n --argjson field_id "$field_id" '{issue_field_values: [{field_id: $field_id, value: "needs-triage"}]}' |
        gh api -X POST "repos/$GITHUB_REPOSITORY/issues/$number/issue-field-values" \
          -H 'X-GitHub-Api-Version: 2026-03-10' --input - >/dev/null; then
        echo "::error::file-dead-links: the dead-link issue #$number was opened, but $WORK_STATUS_FIELD_NAME could not be set. The gh error above names the cause. Fix: set $WORK_STATUS_FIELD_NAME to needs-triage on that issue by hand. Not a fix: re-running the job, because it sets the field only when it opens the issue."
        exit 1
      fi
    fi
  fi
  write_summary "Opened the rollup #$number with $count dead links."
elif [[ "$state" == "open" ]]; then
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/$number" -f body="$body" >/dev/null
  write_summary "Rewrote the rollup #$number with $count dead links."
else
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/$number" -f state=open -f body="$body" >/dev/null
  write_summary "Reopened the rollup #$number with $count dead links."
fi
