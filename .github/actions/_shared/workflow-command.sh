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
