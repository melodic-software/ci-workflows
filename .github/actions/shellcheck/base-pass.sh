# shellcheck shell=bash

SOURCE_LINE='(source|(^|[[:space:];&|(){}])\.)[[:space:]=]'

list_files_judged_on_base() {
  local base="$1" scratch file grep_status=0
  shift
  local -a checked=("${@#./}")
  local -a tracked=() names=() sourcing=()
  local -A affected=()
  scratch="$(mktemp -d)"
  git grep -I -z -E "$SOURCE_LINE" >"$scratch/lines" || grep_status=$?
  if ((grep_status > 1)) ||
    ! git diff --name-only --no-renames -z "$base" -- >"$scratch/changed" 2>/dev/null ||
    ! git ls-files -z >"$scratch/tracked"; then
    rm -rf -- "$scratch"
    echo "::notice::shellcheck: Git cannot compare this checkout with the base commit ${base:0:9}, so the settings from before this change are applied to every script, not only to the changed ones." >&2
    return 0
  fi
  tr '\0' '\t' <"$scratch/lines" |
    awk -F '\t' 'NR == FNR { checked[$0]; next } $1 in checked' <(printf '%s\n' "${checked[@]}") - >"$scratch/source-lines"
  mapfile -d '' -t names <"$scratch/changed"
  mapfile -d '' -t tracked <"$scratch/tracked"
  for file in "${names[@]}"; do
    affected["$file"]=1
  done
  while ((${#names[@]} > 0)); do
    mapfile -t sourcing < <(grep -awFf <(printf '%s\n' "${names[@]##*/}") "$scratch/source-lines" | cut -f1 | sort -u)
    names=()
    for file in "${sourcing[@]}"; do
      if [[ -z "${affected[$file]+present}" ]]; then
        affected["$file"]=1
        names+=("$file")
      fi
    done
  done
  rm -rf -- "$scratch"
  for file in "${tracked[@]}"; do
    if [[ -z "${affected[$file]+present}" && ! -L "$file" ]]; then
      printf '%s\0' "$file"
    fi
  done
  echo 'Only scripts that this change edits, and scripts that source an edited file, are checked with these settings: the base branch already passed the others.' >&2
}
