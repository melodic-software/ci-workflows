# shellcheck shell=bash

print_error_annotation() {
  local message
  printf -v message '%s\n' "$@"
  message="${message%$'\n'}"
  message="${message//'%'/%25}"
  message="${message//$'\r'/%0D}"
  printf '::error::%s\n' "${message//$'\n'/%0A}" >&2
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
