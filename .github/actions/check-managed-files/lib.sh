# shellcheck shell=bash

# shellcheck source=../_shared/workflow-command.sh
source "$(dirname -- "${BASH_SOURCE[0]}")/../_shared/workflow-command.sh"

print_error_annotation() {
  local message
  printf -v message '%s\n' "$@"
  printf '::error::%s\n' "$(escape_data "${message%$'\n'}")" >&2
}

# shellcheck disable=SC2034 # path_set is a nameref to the caller's associative array.
read_path_set() {
  local -n path_set="$1"
  local path
  while IFS= read -r path; do
    [[ -n "$path" ]] && path_set["$path"]=1
  done <<<"$2"
  return 0
}
