#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

SHARED_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../_shared" && pwd)"
readonly SHARED_DIR
readonly LIST=shared-files.json
readonly TOOL=components/shared-files/fetch-shared-files.mjs
readonly RUN_TOOL='const { pathToFileURL } = await import("node:url"); const { run } = await import(pathToFileURL(process.argv[1]).href); process.exitCode = run(process.argv[2], process.argv.slice(3));'

# shellcheck source=../_shared/workflow-command.sh
source "$SHARED_DIR/workflow-command.sh"
# shellcheck source=../_shared/shell-files.sh
source "$SHARED_DIR/shell-files.sh"

declare -a lists=()
collect_paths "download-shared-files: git could not list the tracked files; its error is above. Fix that error: this action needs a readable checkout of the repository. Skipping this step is not a fix: the checks after it would miss the shared files." \
  lists git ls-files -z -- "$LIST" "**/$LIST"

# Why: a pull request writes the list. A login or a local address in it could bring a private file into a public review.
unset GH_TOKEN GITHUB_TOKEN
export GH_CONFIG_DIR=/nonexistent HOME=/nonexistent GIT_ALLOW_PROTOCOL=https
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
# Why: the settings that are left out can also say that this checkout may have another owner. Git has just read it with them.
GIT_CONFIG_VALUE_0="$(pwd -P)"
export GIT_CONFIG_VALUE_0 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory

fail_list() {
  local list="$1" message="download-shared-files: $2"
  printf '::error file=%s::%s\n' "$(escape_property "$list")" "$(escape_data "$message")" >&2
  exit 1
}

# Why: Git runs hooks and settings from its own folder, and the tool accepts that folder as a target when .gitignore names it. The tool also deletes old files in its work folder, and a tracked link there leads out of the checkout.
refuse_unsafe_folders() {
  local -a tracked=()
  jq -e '[.homes[]?.to? | strings | select(test("(^|[/\\\\])(\\.git|git~1)([/\\\\]|$)"; "i"))] == []' <"$1" >/dev/null ||
    fail_list "$1" "nothing was fetched, because $1 is not valid JSON or names a folder of Git as a target. Fix: use a folder such as .shared-files/<home> as the \"to\" of each home."
  collect_paths "download-shared-files: git could not list the tracked files beside $1; its error is above." \
    tracked git ls-files -z -- ":(literal)${1%"$LIST"}.shared-files"
  ((${#tracked[@]} == 0)) ||
    fail_list "$1" "nothing was fetched, because Git tracks ${tracked[0]}, and the fetch tool works in that folder. Fix: remove .shared-files beside $1 from Git, and name it in .gitignore."
}

case "${1:-}" in
  find)
    found=false
    if ((${#lists[@]} > 0)); then found=true; fi
    echo "found=$found" >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
    ;;
  fetch)
    run_tool=(node --input-type=module --eval "$RUN_TOOL" "${STANDARDS_CHECKOUT:?STANDARDS_CHECKOUT is required}/$TOOL")
    for list in "${lists[@]}"; do
      refuse_unsafe_folders "$list"
      "${run_tool[@]}" "$PWD/${list%"$LIST"}" check-commits ||
        fail_list "$list" "the commits and the starter of $list were not confirmed. The message above names the cause. Fix: for a commit that is not on the default branch of its home, merge the change there and record that commit. For a starter that differs, copy the original again. When the network was the cause, re-run the failed job. Not a fix: a commit of an open pull request or a fork."
      "${run_tool[@]}" "$PWD/${list%"$LIST"}" fetch ||
        fail_list "$list" "a file that $list names was not fetched, so the checks after this step did not judge the code. The message above names the cause. Fix: correct the entry it names, or re-run the failed job when the network was the cause. Not a fix: committing a copy of the file."
    done
    ;;
  changes)
    : "${MERGE_BASE:?}" "${COMPARE_TO:?}" "${TARGET_DIRS:?}"
    declare -a changed=() folders=()
    # Why: the steps of a composite action have no time limit, and this one must not hold up a review.
    run_tool=(timeout 3m node --input-type=module --eval "$RUN_TOOL" "${STANDARDS_CHECKOUT:?STANDARDS_CHECKOUT is required}/$TOOL")
    collect_paths "download-shared-files: git could not compare the lists of $MERGE_BASE and $COMPARE_TO; its error is above." \
      changed git diff --name-only --diff-filter=M -z "$MERGE_BASE" "$COMPARE_TO" -- "$LIST" "**/$LIST"
    mapfile -t folders <<<"$TARGET_DIRS"
    changes="$(mktemp)"
    trap 'rm -f -- "$changes"' EXIT
    for list in "${changed[@]}"; do
      [[ -f $list ]] || continue
      printf '# %s\n' "$list" >>"$changes"
      "${run_tool[@]}" "$PWD/${list%"$LIST"}" changes "$COMPARE_TO" >>"$changes" ||
        fail_list "$list" "the changes of the files that $list names could not be shown. The message above names the cause."
    done
    [[ -s $changes ]] || exit 0
    for folder in "${folders[@]}"; do
      [[ ! -d $folder ]] || cp -- "$changes" "$folder/shared-files-changes.diff"
    done
    ;;
  *)
    echo "Usage: run.sh find|fetch|changes" >&2
    exit 2
    ;;
esac
