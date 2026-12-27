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
plain_text() {
  local carriage_return="\$'\\r'" newline="\$'\\n'"
  local text="${1//'##['/'##\['}"
  text="${text//$'\r'/"$carriage_return"}"
  printf '%s' "${text//$'\n'/"$newline"}"
}

print_plain_line() {
  plain_text "$1"
  printf '\n'
}

print_names() {
  local name
  for name; do
    printf -- '- '
    print_plain_line "$name"
  done
}

# https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-commands#stopping-and-starting-workflow-commands
print_without_commands() {
  local log="$1" resume_token
  resume_token="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
  printf '::stop-commands::%s\n' "$resume_token"
  cat -- "$log"
  [[ -z "$(tail -c1 -- "$log")" ]] || echo
  printf '::%s::\n' "$resume_token"
}
