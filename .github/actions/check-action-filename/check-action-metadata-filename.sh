#!/usr/bin/env bash
set -uo pipefail

# shellcheck source=../_shared/workflow-command.sh
source "${BASH_SOURCE[0]%/*}/../_shared/workflow-command.sh"

not_a_fix='Not a fix: skipping this check or excluding the file from it.'

candidates=$(mktemp)
errfile=$(mktemp)
trap 'rm -f "$candidates" "$errfile"' EXIT
ls_rc=0
git -c core.quotePath=false ls-files -z -- ':(glob)**/action.yaml' \
  >"$candidates" 2>"$errfile" || ls_rc=$?
if [[ "$ls_rc" -ne 0 ]]; then
  echo "::error::git ls-files failed (exit $ls_rc) — refusing to pass the filename gate without a full scan. Fix: correct the git error shown below, then run the check again. $not_a_fix"
  echo "::group::git ls-files stderr"
  cat "$errfile"
  echo "::endgroup::"
  exit 1
fi

failed=0
while IFS= read -r -d '' path; do
  finding="GitHub Actions metadata must be named action.yml, because some checks here read only that name. Fix: rename $path to ${path%.yaml}.yml with git mv; if that file already exists, keep one of the two. $not_a_fix"
  printf '::error file=%s::%s\n' "$(escape_property "$path")" "$(escape_data "$finding")"
  failed=1
done <"$candidates"

if [[ "$failed" -eq 0 ]]; then
  echo 'No action.yaml metadata files found; action.yml is enforced exclusively.'
fi
exit "$failed"
