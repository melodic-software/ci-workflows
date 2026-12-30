#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

SHARED_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../_shared" && pwd)"
readonly SHARED_DIR
readonly LIST=shared-files.json
readonly TOOL=components/shared-files/fetch-shared-files.mjs
readonly RUN_TOOL='const { pathToFileURL } = await import("node:url"); const { run } = await import(pathToFileURL(process.argv[1]).href); process.exitCode = run(process.argv[2], [process.argv[3]]);'

# shellcheck source=../_shared/workflow-command.sh
source "$SHARED_DIR/workflow-command.sh"
# shellcheck source=../_shared/shell-files.sh
source "$SHARED_DIR/shell-files.sh"

declare -a lists=()
collect_paths "download-shared-files: git could not list the tracked files; its error is above. Fix that error: this action needs a readable checkout of the repository. Skipping this step is not a fix: the checks after it would miss the shared files." \
  lists git ls-files -z -- "$LIST" "**/$LIST"

fail_list() {
  local list="$1" message="download-shared-files: $2"
  printf '::error file=%s::%s\n' "$(escape_property "$list")" "$(escape_data "$message")" >&2
  exit 1
}

case "${1:-}" in
  find)
    found=false
    if ((${#lists[@]} > 0)); then found=true; fi
    echo "found=$found" >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
    ;;
  fetch)
    tool="${STANDARDS_CHECKOUT:?STANDARDS_CHECKOUT is required}/$TOOL"
    for list in "${lists[@]}"; do
      run_tool=(node --input-type=module --eval "$RUN_TOOL" "$tool" "$PWD/$(dirname -- "$list")")
      "${run_tool[@]}" check-commits ||
        fail_list "$list" "the commits and the starter of $list were not confirmed. The message above names the cause. Fix: for a commit that is not on the default branch of its home, merge the change there and record that commit. For a starter that differs, copy the original again. When the network was the cause, re-run the failed job. Not a fix: a commit of an open pull request or a fork."
      "${run_tool[@]}" fetch ||
        fail_list "$list" "a file that $list names was not fetched, so the checks after this step did not judge the code. The message above names the cause. Fix: correct the entry it names, or re-run the failed job when the network was the cause. Not a fix: committing a copy of the file."
    done
    ;;
  *)
    echo "Usage: run.sh find|fetch" >&2
    exit 2
    ;;
esac
