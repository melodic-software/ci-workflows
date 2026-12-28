#!/usr/bin/env bash
set -euo pipefail

readonly LIST=shared-files.json
readonly TOOL=components/shared-files/fetch-shared-files.mjs
readonly RUN_TOOL='const { run } = await import(process.argv[1]); process.exitCode = run(process.argv[2], ["fetch"]);'

mapfile -d '' -t lists < <(git ls-files -z -- "$LIST" "**/$LIST")

case "${1:-}" in
  find)
    found=false
    if ((${#lists[@]} > 0)); then found=true; fi
    echo "found=$found" >>"${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
    ;;
  fetch)
    tool="${STANDARDS_CHECKOUT:?STANDARDS_CHECKOUT is required}/$TOOL"
    for list in "${lists[@]}"; do
      if ! node --input-type=module --eval "$RUN_TOOL" "$tool" "$PWD/$(dirname -- "$list")"; then
        echo "::error file=$list::download-shared-files: a file that $list names was not fetched, so the checks after this step did not judge the code. The message above names the cause. Fix: correct the entry it names, or re-run the failed job when the network was the cause. Not a fix: committing a copy of the file." >&2
        exit 1
      fi
    done
    ;;
  *)
    echo "Usage: run.sh find|fetch" >&2
    exit 2
    ;;
esac
