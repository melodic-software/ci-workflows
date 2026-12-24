#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

# shellcheck source=../_shared/prepend-ci-bin.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/prepend-ci-bin.sh"
# shellcheck source=../_shared/shell-files.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/shell-files.sh"
# shellcheck source=../_shared/workflow-command.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/workflow-command.sh"
# shellcheck source=../_shared/run-in-batches.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/run-in-batches.sh"

paths="${PATHS:-}"
extra_globs="${EXTRA_GLOBS:-}"
exclude="${EXCLUDE:-}"
batch_size="${SHFMT_BATCH_SIZE:-40}"
jobs="${SHFMT_JOBS:-4}"

if [[ ! "$batch_size" =~ ^[1-9][0-9]*$ || ! "$jobs" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::shfmt: SHFMT_BATCH_SIZE and SHFMT_JOBS must be positive integers (got '$batch_size' and '$jobs')."
  exit 2
fi

files=()
if [[ -z "${paths// /}" ]]; then
  list_tracked_shell_files shfmt files
else
  path_roots=()
  # read hits EOF without the '' (NUL) delimiter and returns nonzero, hence `|| true`
  # (https://www.gnu.org/software/bash/manual/html_node/Bash-Builtins.html#index-read).
  read -r -d '' -a path_roots <<<"$paths" || true
  walk_shell_files shfmt files "${path_roots[@]}"
fi

extra_pathspecs=()
read_pathspecs extra_pathspecs "$extra_globs"
if [[ ${#extra_pathspecs[@]} -gt 0 ]]; then
  extra_files=()
  list_extra_files shfmt extra_files "${extra_pathspecs[@]}"
  warn_unmatched_globs shfmt "${extra_pathspecs[@]}"
  mapfile -d '' -t files < <(printf '%s\0' "${files[@]}" "${extra_files[@]}" | sort -zu)
fi

kept=()
for file in "${files[@]}"; do
  # A sparse checkout leaves skip-worktree entries absent on disk
  # (https://git-scm.com/docs/git-sparse-checkout#_internals_sparse_checkout).
  [[ -f "$file" ]] || continue
  for substring in $exclude; do
    [[ "$file" == *"$substring"* ]] && continue 2
  done
  kept+=("$file")
done
files=("${kept[@]}")

if [[ ${#files[@]} -eq 0 ]]; then
  echo 'No shell scripts to check.'
  exit 0
fi
printf 'Checking %d file(s):\n' "${#files[@]}"
print_names "${files[@]}"
# No -i/-ci/-bn: any printer flag makes shfmt ignore the caller's .editorconfig
# (https://github.com/mvdan/sh/blob/master/cmd/shfmt/shfmt.1.scd).
if ((${#files[@]} <= batch_size)); then
  shfmt -d -- "${files[@]}"
  exit $?
fi

run_in_batches shfmt "$jobs" "$batch_size" shfmt -d -- "${files[@]}"
