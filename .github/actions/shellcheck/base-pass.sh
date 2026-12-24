# shellcheck shell=bash

SOURCE_LINE="(source|(^|[[:space:];&|(){}\"'\\\\])\\.)[\"']?[[:space:]=]"
SOURCE_WITHOUT_FILE="[[:space:];&|(){}\\\\]([\"']?)(source|\\.)\\1[[:space:]]+(--[[:space:]]+)?\\\\\$"

list_files_judged_on_base() {
  local base="$1" settings="$2" scratch file grep_status=0
  shift 2
  local -a checked=("${@#./}")
  local -a tracked=() names=() sourcing=()
  local -A affected=()
  if ! grep -qE '^[[:space:]]*external-sources=true[[:space:]]*$' "$settings"; then
    echo "::notice::shellcheck: the settings from before this change do not set external-sources=true, so ShellCheck follows a sourced file only when both files are checked together. These settings are therefore applied to every script, not only to those that this change can affect." >&2
    return 0
  fi
  scratch="$(mktemp -d)"
  git grep -a -z -E "$SOURCE_LINE" >"$scratch/lines" || grep_status=$?
  if ((grep_status > 1)) ||
    ! git diff --name-only --no-renames -z "$base" -- >"$scratch/changed" 2>/dev/null ||
    ! git ls-files -z >"$scratch/tracked"; then
    rm -rf -- "$scratch"
    echo "::notice::shellcheck: Git cannot compare this checkout with the base commit ${base:0:9}, so the settings from before this change are applied to every script, not only to those that this change can affect." >&2
    return 0
  fi
  tr '\0' '\t' <"$scratch/lines" |
    awk -F '\t' 'NR == FNR { checked[$0]; next } $1 in checked' <(printf '%s\n' "${checked[@]}") - >"$scratch/source-lines"
  mapfile -d '' -t names <"$scratch/changed"
  mapfile -d '' -t tracked <"$scratch/tracked"
  mapfile -t sourcing < <(grep -aE "$SOURCE_WITHOUT_FILE" "$scratch/source-lines" | cut -f1 | sort -u)
  names+=("${sourcing[@]}")
  for file in "${tracked[@]}"; do
    [[ ! -L "$file" ]] || names+=("$file")
  done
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
    if [[ -z "${affected[$file]+present}" ]]; then
      printf '%s\0' "$file"
    fi
  done
  echo 'With these settings, only scripts that this change can affect are checked. If they pass, every script is checked with the settings of this change.' >&2
}
