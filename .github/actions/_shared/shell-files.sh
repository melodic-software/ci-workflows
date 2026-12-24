# shellcheck shell=bash

DIRECTORY_PREFIX='([^[:space:]=]*/)?'
ENV_OPTION_WITH_VALUE='(-u|--unset|-C|--chdir)[[:blank:]]+[^[:space:]]+'
ENV_ARGUMENT="($ENV_OPTION_WITH_VALUE|-[^[:space:]]+|[^[:space:]=]+=[^[:space:]]*)[[:blank:]]+"
ENV_JOINED_SPLIT='(-[[:alpha:]]*S|--split-string=)'
ENV_PREFIX="env[[:blank:]]+($ENV_ARGUMENT|$ENV_JOINED_SPLIT)*$DIRECTORY_PREFIX"
SHELL_SHEBANG="^#![[:blank:]]*/$DIRECTORY_PREFIX($ENV_PREFIX)?(sh|bash|dash)([[:space:]]|\$)"
SHELL_DIRECTIVE="^#[[:blank:]]*shellcheck[[:blank:]]([^#]*[[:blank:]])?shell=(sh|bash|dash)([[:space:]]|\$)"

is_shell_file() {
  local first_line=''
  case "${1##*/}" in
    *.sh | *.bash) return 0 ;;
    *.*) return 1 ;;
    *) ;;
  esac
  [[ -f "$1" && ! -L "$1" ]] || return 1
  IFS= read -r -n 256 first_line <"$1" || true
  [[ "$first_line" =~ $SHELL_SHEBANG || "$first_line" =~ $SHELL_DIRECTIVE ]]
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
  local failure="$1" into="$2" output
  shift 2
  output="$(mktemp)"
  if ! "$@" | sort -zu >"$output"; then
    rm -f -- "$output"
    echo "::error::$failure"
    return 2
  fi
  mapfile -d '' -t "$into" <"$output"
  rm -f -- "$output"
}

list_extra_files() {
  local tool="$1" into="$2"
  shift 2
  collect_paths "$tool: git could not read an 'extra-globs' entry; its error is above. Correct that Git pathspec in the shellGlobs list of automation.json or where the action is called. Removing it is not a fix: nothing would check its files." \
    "$into" git ls-files -z -- "$@"
}

warn_unmatched_globs() {
  local tool="$1" entry
  shift
  for entry in "$@"; do
    [[ -z "$(git ls-files -- "$entry")" ]] || continue
    echo "::warning::$tool: extra-globs entry '${entry//'%'/%25}' matches no tracked file, so it checks nothing. Correct it in the shellGlobs list of automation.json or where the action is called, or remove it if its files were deleted. Removing it while its files exist is not a fix: they could go unchecked. A pull request also reads the shellGlobs of the base branch, so for an entry from there this warning can stay until the change is merged."
  done
}

list_tracked_shell_files() {
  local failure="$1: git could not list the tracked files; its error is above. Fix that error: this action needs a readable checkout of the repository. Skipping the check is not a fix."
  local -n tracked_shell_files="$2"
  local -a extensionless_files=()
  collect_paths "$failure" tracked_shell_files git ls-files -z -- '*.sh' '*.bash'
  collect_paths "$failure" extensionless_files git ls-files -z -- ':(glob,exclude)**/*.*'
  keep_shell_files extensionless_files
  tracked_shell_files+=("${extensionless_files[@]}")
}

walk_shell_files() {
  local failure="$1: find could not search an entry of 'paths'; its error is above. Correct that entry where the action is called. Removing an entry that holds scripts is not a fix: nothing would check them."
  local into="$2"
  shift 2
  collect_paths "$failure" "$into" find "$@" -type f \
    \( -name '*.sh' -o -name '*.bash' -o ! -name '*.*' \) -not -path '*/.git/*' -print0
  keep_shell_files "$into"
}
