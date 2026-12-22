# shellcheck shell=bash

SHELL_SHEBANG='^#![[:blank:]]*/([^[:space:]]*/)?(env[[:blank:]]+(-S[[:blank:]]+)?)?(sh|bash|dash)([[:space:]]|$)'

is_shell_file() {
  local first_line=''
  case "${1##*/}" in
    *.sh | *.bash) return 0 ;;
    *.*) return 1 ;;
    *) ;;
  esac
  [[ -f "$1" && ! -L "$1" ]] || return 1
  IFS= read -r -n 256 first_line <"$1" || true
  [[ "$first_line" =~ $SHELL_SHEBANG ]]
}

keep_shell_files() {
  local -n shell_candidates="$1"
  local candidate
  local -a shell_files=()
  for candidate in "${shell_candidates[@]}"; do
    if is_shell_file "$candidate"; then
      shell_files+=("$candidate")
    fi
  done
  shell_candidates=("${shell_files[@]}")
}

read_pathspecs() {
  local -n pathspec_list="$1"
  local line
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "${line//[[:space:]]/}" ]] || pathspec_list+=("$line")
  done <<<"$2"
}

collect_paths() {
  local label="$1" into="$2" output
  shift 2
  output="$(mktemp)"
  if ! "$@" | sort -zu >"$output"; then
    rm -f -- "$output"
    echo "::error::$label failed."
    return 2
  fi
  mapfile -d '' -t "$into" <"$output"
  rm -f -- "$output"
}

list_tracked_files() {
  local label="$1" into="$2"
  shift 2
  collect_paths "$label" "$into" git ls-files -z -- "$@"
}

list_tracked_shell_files() {
  local -n tracked_shell_files="$2"
  local -a extensionless_files=()
  list_tracked_files "$1" tracked_shell_files '*.sh' '*.bash'
  list_tracked_files "$1" extensionless_files ':(glob,exclude)**/*.*'
  keep_shell_files extensionless_files
  tracked_shell_files+=("${extensionless_files[@]}")
}

walk_shell_files() {
  local label="$1" into="$2"
  shift 2
  collect_paths "$label" "$into" find "$@" -type f \
    \( -name '*.sh' -o -name '*.bash' -o ! -name '*.*' \) -not -path '*/.git/*' -print0
  keep_shell_files "$into"
}
