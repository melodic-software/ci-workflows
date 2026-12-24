# shellcheck shell=bash

escape_data() {
  local text="${1//'%'/%25}"
  text="${text//$'\r'/%0D}"
  printf '%s' "${text//$'\n'/%0A}"
}

escape_property() {
  local text
  text="$(escape_data "$1")"
  text="${text//:/%3A}"
  printf '%s' "${text//,/%2C}"
}

# https://github.com/actions/runner/blob/main/src/Runner.Common/ActionCommand.cs
print_names() {
  local name
  for name; do
    printf -- '- '
    escape_data "${name//'##['/'## ['}"
    printf '\n'
  done
}
