#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../_shared/prepend-ci-bin.sh
source "$here/../_shared/prepend-ci-bin.sh"
# shellcheck source=../_shared/shell-files.sh
source "$here/../_shared/shell-files.sh"
# shellcheck source=../download-standards/lib.sh
source "$here/../download-standards/lib.sh"
# shellcheck source=../zizmor/collected-files.sh
source "$here/../zizmor/collected-files.sh"

RCFILE="$(standards_config .shellcheckrc .shellcheckrc .shellcheckrc)"
WORK="$(mktemp -d "$RUNNER_TEMP/dead-suppressions.XXXXXX")"
export RCFILE WORK
trap 'rm -rf -- "$WORK"' EXIT

shell_files=()
list_tracked_shell_files detect-dead-suppressions shell_files
extra_files=()
extra_pathspecs=()
read_pathspecs extra_pathspecs "${SHELL_GLOBS:-}"
if ((${#extra_pathspecs[@]} > 0)); then
  list_extra_files detect-dead-suppressions extra_files "${extra_pathspecs[@]}"
fi
printf '%s\0' "${shell_files[@]}" >"$WORK/shell-files"
printf '%s\0' "${extra_files[@]}" >"$WORK/extra-shell-files"
collected . >"$WORK/zizmor-files"
git checkout-index --all --prefix="$WORK/tree/"

if [[ -n "${PREPARE_SCRIPT:-}" ]]; then
  if ! env -u ZIZMOR_TOKEN bash -- "$PREPARE_SCRIPT" "$WORK/tree"; then
    echo "::error::detect-dead-suppressions: the script '${PREPARE_SCRIPT//'%'/%25}' failed; its error is above. Fix the script, or correct its path in dead-suppressions-prepare-script of the workflow that calls maintenance-file-recurring-issues.yml. Removing the input is not a fix: the report could then list suppressions that are needed."
    exit 1
  fi
  git checkout-index --all --force --prefix="$WORK/tree/"
fi

node "$here/detect.mjs"
