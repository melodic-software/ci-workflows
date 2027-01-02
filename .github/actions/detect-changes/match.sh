#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

event_name="${EVENT_NAME:?EVENT_NAME is required}"
github_output="${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
files_list_path="${FILES_LIST_PATH:-}"
files_list_failed="${FILES_LIST_FAILED:-}"
defaults="${DEFAULTS:-}"
merge_queue_selective_ci="${MERGE_QUEUE_SELECTIVE_CI:-}"
action_directory="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=../_shared/workflow-command.sh
source "$action_directory/../_shared/workflow-command.sh"

case "$defaults" in
  '')
    filters_config="${FILTERS:?FILTERS is required}"
    default_filters=''
    ignore_case=false
    ;;
  run-checks)
    filters_config="${FILTERS:-}"
    default_filters="$(<"$action_directory/default-filters.txt")"
    ignore_case=true
    ;;
  *)
    echo "::error::detect-changes: defaults '${defaults}' is not a known filter set. Fix: set defaults to 'run-checks', or leave it out and declare the groups in filters. Not a fix: an empty filter group."
    exit 1
    ;;
esac

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

names=()
group_files=()

index_of_group() {
  local index
  for index in "${!names[@]}"; do
    if [[ "${names[$index]}" == "$1" ]]; then
      echo "$index"
      return
    fi
  done
}

add_groups() {
  local line trimmed name index current_file="" declared=","
  while IFS= read -r line; do
    line="${line%$'\r'}"
    trimmed="${line#"${line%%[![:space:]]*}"}"
    trimmed="${trimmed%"${trimmed##*[![:space:]]}"}"
    [[ -n "$trimmed" && "$trimmed" != \#* ]] || continue
    if [[ "$trimmed" == *: ]]; then
      if [[ "$line" =~ ^[[:space:]] ]]; then
        echo "::error::Indented line '${trimmed}' ends in ':' — group headers must be unindented and patterns must not end in ':'."
        exit 1
      fi
      name="${trimmed%:}"
      if ! [[ "$name" =~ ^[A-Za-z0-9][A-Za-z0-9_-]*$ ]]; then
        echo "::error::Invalid filter group name '${name}': use letters, digits, '_' and '-' only, starting with a letter or digit."
        exit 1
      fi
      if [[ "$declared" == *",${name},"* ]]; then
        echo "::error::Duplicate filter group '${name}'."
        exit 1
      fi
      declared+="${name},"
      index="$(index_of_group "$name")"
      if [[ -z "$index" ]]; then
        index="${#names[@]}"
        names+=("$name")
        group_files+=("$scratch/patterns-$index")
        : >"${group_files[$index]}"
      fi
      current_file="${group_files[$index]}"
      continue
    fi
    if [[ -z "$current_file" ]]; then
      echo "::error::Pattern '${trimmed}' appears before any 'name:' group header."
      exit 1
    fi
    printf '%s\n' "$trimmed" >>"$current_file"
  done <<<"$1"
}

add_groups "$filters_config"
ignored_index="$(index_of_group ignored)"
former_index="$(index_of_group run-nothing)"
if [[ -n "$ignored_index$former_index" && -n "$defaults" ]]; then
  echo "::error::The filter group 'ignored', formerly 'run-nothing', cannot be combined with defaults: a file that only a default group matches would count as assigned, and no job of the caller would run for it. Fix: move the caller's groups to a detect-changes step without defaults, or remove the group."
  exit 1
fi
if [[ -z "$ignored_index" && -n "$former_index" ]]; then
  echo "::error::The filter group 'run-nothing' is now called 'ignored'. Under the old name, a changed file that no group lists would start no job. Fix: rename the group to 'ignored'."
  exit 1
fi
add_groups "$default_filters"

if [[ "${#names[@]}" -eq 0 ]]; then
  echo '::error::filters declared no groups; each group is a line ending in a colon followed by its patterns.'
  exit 1
fi

if grep -qE '^!|[?+]' "${group_files[@]}"; then
  for file in "${group_files[@]}"; do
    if grep -qE '^!' "$file"; then
      echo "::error::A filter pattern uses '!' negation. This matcher uses gitignore rules, where '!' does not re-include as GitHub Actions defines it. Narrow the positive patterns instead."
      exit 1
    fi
    if grep -qE '[?+]' "$file"; then
      echo "::error::A filter pattern contains '?' or '+'. Both are valid GitHub Actions path-filter syntax but mean something different under this matcher's gitignore rules, and they silently match FEWER files — which would skip a job that should have run. Rewrite with '*' / '**' globs."
      exit 1
    fi
  done
fi

emit_results() {
  local results="{" skipped="" index
  for index in "${!names[@]}"; do
    [[ "$index" -eq 0 ]] || results+=","
    results+="\"${names[$index]}\":\"${values[$index]}\""
    if [[ "${values[$index]}" == "false" ]]; then
      skipped+="${names[$index]},"
    fi
    echo "${names[$index]}: ${values[$index]}"
  done
  results+="}"
  if [[ -n "$skipped" ]]; then
    skipped=",${skipped}"
  fi
  echo "results=${results}" >>"$github_output"
  echo "skipped=${skipped}" >>"$github_output"
}

emit_all_relevant() {
  values=("${names[@]/*/true}")
  emit_results
}

if [[ "$event_name" != pull_request && "$event_name" != merge_group ]]; then
  echo "Not a pull_request or merge_group event; every filter group is relevant."
  emit_all_relevant
  exit 0
fi

if [[ "$event_name" == merge_group && "$merge_queue_selective_ci" != true ]]; then
  echo "The merge queue runs full CI; every filter group is relevant."
  emit_all_relevant
  exit 0
fi

if [[ "$files_list_failed" == "true" || -z "$files_list_path" || ! -f "$files_list_path" ]]; then
  echo '::warning::Changed-file listing unavailable; treating every filter group as relevant.'
  emit_all_relevant
  exit 0
fi

# A gitignore pattern without a slash matches at any depth, so anchor each with a leading '/':
# https://git-scm.com/docs/gitignore#_pattern_format
matcher="$scratch/matcher"
git init -q "$matcher"
: >"$matcher/.gitignore"
values=()
worker_indices=()
for index in "${!names[@]}"; do
  ignore="$scratch/ignore-$index"
  while IFS= read -r pattern; do
    printf '/%s\n' "${pattern#/}"
  done <"${group_files[$index]}" >"$ignore"
  if [[ ! -s "$ignore" ]]; then
    printf 'empty\n' >"$scratch/rc-$index"
    continue
  fi
  worker_indices+=("$index")
done
jobs=4
if ((${#worker_indices[@]} > 0)); then
  printf '%s\0' "${worker_indices[@]}" | xargs -0 -n 1 -P "$jobs" -r env \
    MATCHER="$matcher" \
    SCRATCH="$scratch" \
    FILES_LIST="$files_list_path" \
    IGNORE_CASE="$ignore_case" \
    bash -c '
      index="$1"
      ignore="$SCRATCH/ignore-$index"
      matches="$(git -C "$MATCHER" -c core.ignoreCase="$IGNORE_CASE" -c core.excludesFile="$ignore" check-ignore --stdin --no-index <"$FILES_LIST")" && rc=0 || rc=$?
      printf %s "$matches" >"$SCRATCH/matches-$index"
      printf %s\\n "$rc" >"$SCRATCH/rc-$index"
    ' _
fi
for index in "${!names[@]}"; do
  name="${names[$index]}"
  value=true
  if [[ -f "$scratch/rc-$index" ]]; then
    rc="$(<"$scratch/rc-$index")"
    if [[ "$rc" == empty ]]; then
      echo "::warning::Filter group '${name}' has no usable patterns; treating it as relevant."
    elif [[ "$rc" -gt 1 ]]; then
      echo "::warning::check-ignore failed for group '${name}' (rc=${rc}); treating it as relevant."
    elif [[ ! -s "$scratch/matches-$index" ]]; then
      value=false
    fi
  else
    echo "::warning::check-ignore produced no status for group '${name}'; treating it as relevant."
  fi
  values+=("$value")
done

if [[ -n "$ignored_index" ]]; then
  unmatched="$(LC_ALL=C comm -23 <(LC_ALL=C sort -u "$files_list_path") <(LC_ALL=C sort -u "$scratch"/matches-*))"
  if [[ -n "$unmatched" ]]; then
    echo "No filter group matches these changed files, so every filter group is relevant. Fix: add each to the groups of the jobs that read it, or to 'ignored' if no job reads it:"
    mapfile -t unmatched_names <<<"$unmatched"
    print_names "${unmatched_names[@]}"
    emit_all_relevant
    exit 0
  fi
fi

emit_results
