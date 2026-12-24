#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${BASE_SHA:?BASE_SHA is required}" "${HEAD_SHA:?HEAD_SHA is required}"

remote="$(git remote get-url origin)"
history="$(git rev-parse --path-format=absolute --git-path ci-workflows-pull-request-commits)"
rm -rf -- "$history"
trap 'rm -rf -- "$history"' EXIT
git init -q --bare "$history"

if [[ -n "${GH_TOKEN:-}" ]]; then
  basic="$(printf 'x-access-token:%s' "$GH_TOKEN" | base64 -w0)"
  echo "::add-mask::$basic"
  export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL:-https://github.com}/.extraheader"
  export GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $basic"
fi
fetch=(timeout 60 git -C "$history" fetch -q --no-tags "$remote" "$BASE_SHA" "$HEAD_SHA")
if ! { "${fetch[@]}" || "${fetch[@]}" || "${fetch[@]}"; }; then
  echo "::error title=Commits not scanned::gitleaks: the commits of this pull request could not be downloaded in 3 tries, so a secret in one of them would go unseen. Fix: re-run the job. If it fails again, correct the cause that git names above. Not a fix: skipping this scan."
  exit 2
fi
unset basic GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
git -C "$history" update-ref --no-deref HEAD "$HEAD_SHA"

status=0
PATH_TO_SCAN="$history" SCAN_MODE=git REPORT_FORMAT=sarif REPORT_PATH="$history/report.sarif" \
  bash "$(dirname -- "${BASH_SOURCE[0]}")/scan.sh" || status=$?
if ((status == 1)); then
  echo "::error title=Secret in a commit::gitleaks: a commit of this pull request adds a secret; each finding above names the rule, file, line and commit. Fix: revoke the secret first, because anyone who can read the repository can read it. Then remove it from that commit with an interactive rebase and force-push your branch. Only if the value is not a secret, add <commit>:<file>:<rule>:<line> to .gitleaksignore. Not a fix: deleting it in a later commit, or changing .gitleaks.toml."
fi
exit "$status"
