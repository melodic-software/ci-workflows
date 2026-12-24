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
# shellcheck source=../_shared/workflow-command.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/workflow-command.sh"
# shellcheck source=../_shared/run-in-batches.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/run-in-batches.sh"
# shellcheck source=../download-standards/lib.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../download-standards/lib.sh"
# shellcheck source=base-pass.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/base-pass.sh"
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
  list_extra_files shellcheck extra_files "${extra_pathspecs[@]}"
  [[ "${FIND_ONLY:-}" == false ]] || warn_unmatched_globs shellcheck "${extra_pathspecs[@]}"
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

declare -A judged_on_base=()
if [[ -n "${BASE_SETTINGS:-}" ]]; then
  while IFS= read -r -d '' file; do
    judged_on_base["$file"]=1
  done < <(list_files_judged_on_base "${BASE_COMMIT:?}" "$rcfile" "${normal_files[@]}" "${extra_files[@]}")
  if [[ ${#judged_on_base[@]} -gt 0 ]]; then
    batch_size=1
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
    [[ -z "${judged_on_base[${file#./}]+present}" ]] || continue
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
  if [[ ${#judged_on_base[@]} -gt 0 ]]; then
    echo 'This change affects no script that this check reads, so there is nothing to check with the settings from before it.'
  elif [[ ${#explicit_files[@]} -gt 0 ]]; then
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

# --rcfile leaves .editorconfig and $XDG_CONFIG_HOME/editorconfig.ini on, and --norc switches off
# all three (https://github.com/koalaman/shellcheck/blob/v0.12.0/shellcheck.1.md#editorconfig).
refuse_editorconfig_settings() {
  local setting='^[^#;=]*shellcheck\.[^=]*=' root='^[^!-~]*[rR][oO][oO][tT][^!-~]*='
  local valid_root='^[0-9]+:[[:space:]]*root[[:space:]]*=[[:space:]]*(true|false)[[:space:]]*$'
  local ignored_first_line=$'1s/^\xef\xbb\xbf.*//' sections='/^[[:space:]]*\[.*\][[:space:]]*$/,$d'
  local possible_sections='/^[^!-~]*\[/,$d' root_true='^[[:space:]]*root[[:space:]]*=[[:space:]]*true[[:space:]]*$'
  local overlong_utf8=$'[\xc0\xc1][\x80-\xbf]|\xe0[\x80-\x9f][\x80-\xbf]|\xf0[\x80-\x8f][\x80-\xbf]{2}'
  local workspace file folder directory editorconfig line
  local -a settings=()
  local -A folders=() visited=()
  workspace="$(pwd -P)"
  for file in "$@"; do
    [[ "$file" == /* ]] || file="./$file"
    folders["${file%/*}/"]=1
  done
  for folder in "${!folders[@]}"; do
    directory="$(cd -- "$folder" && pwd -P && printf .)"
    directory="${directory%$'\n.'}"
    while [[ -z "${visited["$directory/"]+present}" ]]; do
      visited["$directory/"]=1
      editorconfig="$directory/.editorconfig"
      directory="${directory%/*}"
      [[ -f "$editorconfig" ]] || continue
      while IFS=: read -r line _; do
        settings+=("$(escape_data "${editorconfig#"$workspace/"}"):$line")
      done < <(
        LC_ALL=C grep -anE "$setting|$overlong_utf8" "$editorconfig" || true
        LC_ALL=C sed -e "$ignored_first_line" -e "$sections" "$editorconfig" |
          LC_ALL=C grep -anE "$root" | LC_ALL=C grep -aivE "$valid_root"
      )
      if LC_ALL=C grep -aiqE "$root_true" < <(LC_ALL=C sed -e "$possible_sections" "$editorconfig"); then
        break
      fi
    done
  done
  ((${#settings[@]} > 0)) || return 0
  printf '::error::shellcheck: %s can change the ShellCheck rules: ShellCheck applies `shellcheck.*` keys, reads overlong UTF-8 bytes as the plain letters of such a key, and drops the rcfile when `root` is neither true nor false. Only the rcfile may set rules, because this check compares it with the base branch. Fix: delete that line (or write `root = true`) and correct the scripts that then fail. Not a fix: a disable in .shellcheckrc or above the finding, or excluding the script.\n' "${settings[@]}"
  exit 2
}
refuse_editorconfig_settings "${normal_files[@]}" "${extra_files[@]}"
export XDG_CONFIG_HOME=/dev/null

args=(--rcfile="$rcfile")
if [[ -n "${severity//[[:space:]]/}" ]]; then
  args+=(--severity="$severity")
fi

status=0
if [[ ${#normal_files[@]} -gt 0 ]]; then
  printf 'Checking %d standard shell file(s) in batches of %d across %d process(es):\n' \
    "${#normal_files[@]}" "$batch_size" "$jobs"
  printf '  %s\n' "${normal_files[@]}"
  set +e
  run_in_batches shellcheck "$jobs" "$batch_size" shellcheck "${args[@]}" -- "${normal_files[@]}"
  status=$?
  set -e
fi

if [[ ${#extra_files[@]} -gt 0 ]]; then
  printf 'Checking %d extra shell file(s):\n' "${#extra_files[@]}"
  printf '  %s\n' "${extra_files[@]}"
  extra_args=("${args[@]}")
  if [[ -n "${extra_exclude_codes//[[:space:]]/}" ]]; then
    extra_args+=(--exclude="$extra_exclude_codes")
  fi
  set +e
  run_in_batches shellcheck "$jobs" "$batch_size" shellcheck "${extra_args[@]}" -- "${extra_files[@]}"
  extra_status=$?
  set -e
  ((extra_status <= status)) || status=$extra_status
fi

exit "$status"
