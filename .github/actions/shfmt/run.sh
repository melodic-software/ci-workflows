#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail

# shellcheck source=../_shared/prepend-ci-bin.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/prepend-ci-bin.sh"

paths="${PATHS:-}"
exclude="${EXCLUDE:-}"
batch_size="${SHFMT_BATCH_SIZE:-40}"
jobs="${SHFMT_JOBS:-4}"

if [[ ! "$batch_size" =~ ^[1-9][0-9]*$ || ! "$jobs" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::shfmt: SHFMT_BATCH_SIZE and SHFMT_JOBS must be positive integers (got '$batch_size' and '$jobs')."
  exit 2
fi

discovered="$(mktemp)"
if [[ -z "${paths// /}" ]]; then
  git ls-files -z -- '*.sh' '*.bash' >"$discovered" || {
    rm -f -- "$discovered"
    echo '::error::shfmt: Git-tracked file discovery failed.'
    exit 2
  }
else
  path_roots=()
  # read hits EOF without the '' (NUL) delimiter and returns nonzero, hence `|| true`
  # (https://www.gnu.org/software/bash/manual/html_node/Bash-Builtins.html#index-read).
  read -r -d '' -a path_roots <<<"$paths" || true
  find "${path_roots[@]}" -type f \( -name '*.sh' -o -name '*.bash' \) -not -path '*/.git/*' -print0 | sort -z >"$discovered" || {
    rm -f -- "$discovered"
    echo '::error::shfmt: path discovery failed.'
    exit 2
  }
fi
mapfile -d '' -t files <"$discovered"
rm -f -- "$discovered"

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
printf '  %s\n' "${files[@]}"
# No -i/-ci/-bn: any printer flag makes shfmt ignore the caller's .editorconfig
# (https://github.com/mvdan/sh/blob/master/cmd/shfmt/shfmt.1.scd).
if ((${#files[@]} <= batch_size)); then
  shfmt -d "${files[@]}"
  exit $?
fi

run_shfmt() {
  local capture batch=0 index=0 count=$# status=0 list log rc
  capture="$(mktemp -d)"
  while ((index < count)); do
    printf '%s\0' "${@:index+1:batch_size}" >"$capture/$(printf '%06d' "$batch").files"
    index=$((index + batch_size))
    batch=$((batch + 1))
  done
  # shellcheck disable=SC2016 # xargs bash -c expands variables inside the child worker.
  printf '%s\0' "$capture"/*.files | xargs -0 -n 1 -P "$jobs" bash -c '
    list="${!#}"
    mapfile -d "" -t batch <"$list"
    shfmt -d "${batch[@]}" >"${list%.files}.log" 2>&1
    echo "$?" >"${list%.files}.rc"
  ' _
  for list in "$capture"/*.files; do
    log="${list%.files}.log"
    [[ ! -f "$log" ]] || cat -- "$log"
    if [[ -f "${list%.files}.rc" ]]; then
      rc="$(<"${list%.files}.rc")"
    else
      echo "::error::shfmt: batch ${list##*/} finished without reporting a status."
      rc=2
    fi
    ((rc <= status)) || status=$rc
  done
  rm -rf -- "$capture"
  return "$status"
}

run_shfmt "${files[@]}"
exit 0
