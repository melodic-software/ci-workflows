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

body="$(LINKS="$LINKS" MORE="$MORE" MARKER="$MARKER" RUN_URL="$RUN_URL" DEMOTION_PATH="$DEMOTION_PATH" \
  node "$(dirname "${BASH_SOURCE[0]}")/render-rollup.mjs")"

if [[ -z "$number" ]]; then
  number="$(gh api -X POST "repos/$GITHUB_REPOSITORY/issues" -f type=Task \
    -f title="Dead links found by the online link check" -f body="$body" --jq .number)"
  if [[ ! "$number" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::file-dead-links: GitHub gave no issue number for the new dead-link issue in $GITHUB_REPOSITORY. Fix: re-run the job. It finds the issue if GitHub did open it, and opens it otherwise. Not a fix: opening an issue by hand, because the job does not find that one."
    exit 1
  fi
  gh api -X POST "repos/$GITHUB_REPOSITORY/issues/$number/labels" -f "labels[]=recurring" >/dev/null 2>&1 || true
  write_summary "Opened the rollup #$number with $count dead links."
elif [[ "$state" == "open" ]]; then
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/$number" -f body="$body" >/dev/null
  write_summary "Rewrote the rollup #$number with $count dead links."
else
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/$number" -f state=open -f body="$body" >/dev/null
  write_summary "Reopened the rollup #$number with $count dead links."
fi
