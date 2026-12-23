#!/usr/bin/env bash
# shellcheck shell=bash
set -euo pipefail
shopt -s inherit_errexit

if [[ -n "${OPTIONS_JSON:-}" && "${OPTIONS_JSON:-}" != "{}" ]]; then
  _here="$(cd "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  _merged_opts="$(node "$_here/../../scripts/merge-action-options.mts" --shell \
    --map 'files=FILES=' \
    --map 'files-from=FILES_FROM=' \
    --map 'paths=PATHS=' \
    --map 'extra-globs=EXTRA_GLOBS=' \
    --map 'extra-exclude-codes=EXTRA_EXCLUDE_CODES=' \
    --map 'rcfile=RCFILE=.shellcheckrc' \
    --map 'standards-ref=STANDARDS_REF=main' \
    --map 'exclude=EXCLUDE=' \
    --map 'severity=SEVERITY=')"
  eval "$_merged_opts"
fi

files="${FILES:-}"
files_from="${FILES_FROM:-}"
paths="${PATHS:-}"
extra_globs="${EXTRA_GLOBS:-}"
extra_exclude_codes="${EXTRA_EXCLUDE_CODES:-}"
rcfile="${RCFILE:-.shellcheckrc}"
exclude="${EXCLUDE:-}"
severity="${SEVERITY:-}"
batch_size="${SHELLCHECK_BATCH_SIZE:-40}"
jobs="${SHELLCHECK_JOBS:-}"
if [[ -z "$jobs" ]]; then
  # nproc honors OMP_NUM_THREADS/OMP_THREAD_LIMIT, which a caller's env could set
  # (https://www.gnu.org/software/coreutils/manual/html_node/nproc-invocation.html).
  jobs="$(env -u OMP_NUM_THREADS -u OMP_THREAD_LIMIT nproc)"
  # nproc before coreutils 9.8 ignores cgroup v2 quotas, so cpu.max is read directly
  # (https://github.com/coreutils/coreutils/blob/master/NEWS).
  if read -r quota period <"${SHELLCHECK_CPU_MAX_FILE:-/sys/fs/cgroup/cpu.max}" 2>/dev/null &&
    [[ "$quota" =~ ^[1-9][0-9]*$ && "$period" =~ ^[1-9][0-9]*$ ]]; then
    quota_cpus=$(((quota + period - 1) / period))
    ((quota_cpus >= jobs)) || jobs=$quota_cpus
  fi
  ((jobs <= 4)) || jobs=4
fi

# shellcheck source=../_shared/prepend-ci-bin.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/prepend-ci-bin.sh"
# shellcheck source=../_shared/shell-files.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/shell-files.sh"
# shellcheck source=../download-standards/lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/lib.sh"
find_only="${FIND_ONLY:-false}"
if [[ "$find_only" != true ]]; then
  standards_check_base "$rcfile" .shellcheckrc .shellcheckrc
  rcfile="$(standards_config "$rcfile" .shellcheckrc .shellcheckrc)"
  if [[ ! -f "$rcfile" ]]; then
    echo "::error::shellcheck: rcfile not found: $rcfile"
    exit 2
  fi
fi
if [[ ! "$batch_size" =~ ^[1-9][0-9]*$ || ! "$jobs" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::shellcheck: SHELLCHECK_BATCH_SIZE and SHELLCHECK_JOBS must be positive integers (got '$batch_size' and '$jobs')."
  exit 2
fi

if [[ -n "${files//[[:space:]]/}" && -n "${files_from//[[:space:]]/}" ]]; then
  echo '::error::shellcheck: files and files-from cannot both be set.'
  exit 2
fi
if [[ -n "${files_from//[[:space:]]/}" ]]; then
  if [[ ! -f "$files_from" || ! -r "$files_from" ]]; then
    echo "::error::shellcheck: files-from file not found or not readable: $files_from"
    exit 2
  fi
fi

explicit_files=()
if [[ -n "${files_from//[[:space:]]/}" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "${line//[[:space:]]/}" ]] || explicit_files+=("$line")
  done <"$files_from"
else
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ -n "${line//[[:space:]]/}" ]]; then
      read -r -a line_words <<<"$line"
      explicit_files+=("${line_words[@]}")
    fi
  done <<<"$files"
fi

extra_pathspecs=()
read_pathspecs extra_pathspecs "$extra_globs"

if [[ -n "${extra_exclude_codes//[[:space:]]/}" && ${#extra_pathspecs[@]} -eq 0 ]]; then
  echo '::error::shellcheck: extra-exclude-codes requires at least one extra-globs entry.'
  exit 2
fi
if [[ -n "${extra_exclude_codes//[[:space:]]/}" && ! "$extra_exclude_codes" =~ ^SC[0-9]{4}(,SC[0-9]{4})*$ ]]; then
  echo '::error::shellcheck: extra-exclude-codes must be comma-separated SC codes (for example, SC1090,SC1091).'
  exit 2
fi

warn_unmatched_globs() {
  local entry
  for entry in "$@"; do
    [[ -z "$(git ls-files -- "$entry")" ]] || continue
    echo "::warning::shellcheck: extra-globs entry '${entry//'%'/%25}' matches no tracked file, so it checks nothing. Correct it in the shellGlobs list of automation.json or where the action is called, or remove it if its files were deleted. Removing it while its files exist is not a fix: they could go unchecked. A pull request also reads the base branch's shellGlobs, so this warning can stay until the change is merged."
  done
}

normal_files=()
if [[ ${#explicit_files[@]} -gt 0 ]]; then
  mapfile -d '' -t normal_files < <(printf '%s\0' "${explicit_files[@]}" | sort -zu)
  keep_shell_files normal_files
elif [[ -z "${paths//[[:space:]]/}" ]]; then
  list_tracked_shell_files shellcheck normal_files
else
  read -r -a path_roots <<<"$paths"
  walk_shell_files shellcheck normal_files "${path_roots[@]}"
fi

extra_files=()
if [[ ${#extra_pathspecs[@]} -gt 0 ]]; then
  collect_paths "shellcheck: git could not read an 'extra-globs' entry; its error is above. Correct that Git pathspec in the shellGlobs list of automation.json or where the action is called. Removing it is not a fix: nothing would check its files." \
    extra_files git ls-files -z -- "${extra_pathspecs[@]}"
  warn_unmatched_globs "${extra_pathspecs[@]}"
  if [[ ${#explicit_files[@]} -gt 0 ]]; then
    declare -A listed_paths=()
    for file in "${explicit_files[@]}"; do
      listed_paths["$file"]=1
    done
    listed_extra_files=()
    for file in "${extra_files[@]}"; do
      [[ -z "${listed_paths[$file]+present}" ]] || listed_extra_files+=("$file")
    done
    extra_files=("${listed_extra_files[@]}")
  fi
fi

filter_files() {
  local array_name="$1" file substring
  local -a kept=()
  local -n candidates="$array_name"

  for file in "${candidates[@]}"; do
    # A sparse checkout leaves skip-worktree entries absent on disk
    # (https://git-scm.com/docs/git-sparse-checkout#_internals_sparse_checkout).
    [[ -f "$file" ]] || continue
    for substring in $exclude; do
      [[ "$file" == *"$substring"* ]] && continue 2
    done
    kept+=("$file")
  done
  candidates=("${kept[@]}")
}

filter_files normal_files
filter_files extra_files

declare -A normal_seen=() extra_seen=()
for file in "${normal_files[@]}"; do
  normal_seen["$file"]=1
done
deduplicated_extra_files=()
for file in "${extra_files[@]}"; do
  [[ -n "${normal_seen[$file]+present}" || -n "${extra_seen[$file]+present}" ]] && continue
  extra_seen["$file"]=1
  deduplicated_extra_files+=("$file")
done
extra_files=("${deduplicated_extra_files[@]}")

if [[ ${#normal_files[@]} -eq 0 && ${#extra_files[@]} -eq 0 ]]; then
  if [[ ${#explicit_files[@]} -gt 0 ]]; then
    printf '::notice::shellcheck: files listed %d path(s); none of them is an existing shell script. Nothing to check.\n' \
      "${#explicit_files[@]}"
  else
    echo 'No shell scripts to check.'
  fi
  exit 0
fi

if [[ "$find_only" == true ]]; then
  echo 'found=true' >>"${GITHUB_OUTPUT:?}"
  exit 0
fi

args=(--rcfile="$rcfile")
if [[ -n "${severity//[[:space:]]/}" ]]; then
  args+=(--severity="$severity")
fi

# Returns the max shellcheck status (1 findings, 2-4 errors), not xargs's 123-125
# (https://github.com/koalaman/shellcheck/blob/master/shellcheck.1.md#return-values).
run_shellcheck() {
  local -a sc_args=()
  while (($# > 0)); do
    if [[ "$1" == -- ]]; then
      shift
      break
    fi
    sc_args+=("$1")
    shift
  done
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
    set -- "${@:1:$#-1}"
    mapfile -d "" -t batch <"$list"
    shellcheck "$@" -- "${batch[@]}" >"${list%.files}.log" 2>&1
    echo "$?" >"${list%.files}.rc"
  ' _ "${sc_args[@]}"
  for list in "$capture"/*.files; do
    log="${list%.files}.log"
    [[ ! -f "$log" ]] || cat -- "$log"
    if [[ -f "${list%.files}.rc" ]]; then
      rc="$(<"${list%.files}.rc")"
    else
      echo "::error::shellcheck: batch ${list##*/} finished without reporting a status."
      rc=2
    fi
    ((rc <= status)) || status=$rc
  done
  rm -rf -- "$capture"
  RUN_SHELLCHECK_RC="$status"
}

status=0
RUN_SHELLCHECK_RC=0
if [[ ${#normal_files[@]} -gt 0 ]]; then
  printf 'Checking %d standard shell file(s) in batches of %d across %d process(es):\n' \
    "${#normal_files[@]}" "$batch_size" "$jobs"
  printf '  %s\n' "${normal_files[@]}"
  run_shellcheck "${args[@]}" -- "${normal_files[@]}"
  status="$RUN_SHELLCHECK_RC"
fi

if [[ ${#extra_files[@]} -gt 0 ]]; then
  printf 'Checking %d extra shell file(s):\n' "${#extra_files[@]}"
  printf '  %s\n' "${extra_files[@]}"
  extra_args=("${args[@]}")
  if [[ -n "${extra_exclude_codes//[[:space:]]/}" ]]; then
    extra_args+=(--exclude="$extra_exclude_codes")
  fi
  run_shellcheck "${extra_args[@]}" -- "${extra_files[@]}"
  extra_status="$RUN_SHELLCHECK_RC"
  ((extra_status <= status)) || status=$extra_status
fi

exit "$status"
