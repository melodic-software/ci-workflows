#!/usr/bin/env bash
set -uo pipefail

# shellcheck source=../_shared/workflow-command.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/workflow-command.sh"

if [[ "${PATHS:-.}" == *$'\n'* ]]; then
  mapfile -t paths <<<"${PATHS%$'\n'}"
else
  read -ra paths <<<"${PATHS:-.}"
fi

opt_outs='turning off checks.runChecks.execBit or narrowing the paths input.'

refuse_partial_scan() {
  local command="$1" status="$2" scan="$3"
  echo "::error::$command failed (exit $status) — refusing to pass the exec-bit gate without a full $scan scan. Fix: correct the git error shown below, then run the check again. Not a fix: $opt_outs"
  echo "::group::$command stderr"
  cat "$errfile"
  echo "::endgroup::"
  exit 1
}

failed=0
candidates=$(mktemp)
errfile=$(mktemp)
stage=$(mktemp)
trap 'rm -f "$candidates" "$errfile" "$stage"' EXIT
grep_rc=0
git -c core.quotePath=false grep --cached -z -n --max-count=1 -IE '^#!' -- "${paths[@]}" \
  >"$candidates" 2>"$errfile" || grep_rc=$?
if [[ "$grep_rc" -ne 0 && "$grep_rc" -ne 1 ]]; then
  refuse_partial_scan 'git grep' "$grep_rc" candidate
fi

shebang_paths=()
while IFS= read -r -d '' path && IFS= read -r -d '' lineno && IFS= read -r _content; do
  [[ "$lineno" != 1 ]] || shebang_paths+=("$path")
done <"$candidates"

if ((${#shebang_paths[@]} == 0)); then
  echo "All shebang files are mode 100755 in the index."
  exit 0
fi

ls_rc=0
git -c core.quotePath=false ls-files --stage -z -- "${paths[@]}" >"$stage" 2>"$errfile" || ls_rc=$?
if [[ "$ls_rc" -ne 0 ]]; then
  refuse_partial_scan 'git ls-files' "$ls_rc" mode
fi

echo 'judged=true' >>"${GITHUB_OUTPUT:-/dev/null}"
declare -A mode_by_path=()
while IFS= read -r -d '' entry; do
  mode_by_path["${entry#*$'\t'}"]="${entry%% *}"
done <"$stage"

for path in "${shebang_paths[@]}"; do
  if [[ "${mode_by_path[$path]-}" == 100644 ]]; then
    finding="$path has a shebang but git index mode is 100644. Fix: run \"chmod +x -- ${path@Q} && git update-index --chmod=+x -- ${path@Q}\", then commit. If nothing runs this file directly, remove the shebang instead; in a shell file, replace it with '# shellcheck shell=<shell>' so that ShellCheck still reads the file. Not a fix: removing the shebang of a script that is run, $opt_outs"
    printf '::error file=%s::%s\n' "$(escape_property "$path")" "$(escape_data "$finding")"
    failed=1
  fi
done

if [[ "$failed" -eq 0 ]]; then
  echo "All shebang files are mode 100755 in the index."
fi
exit "$failed"
