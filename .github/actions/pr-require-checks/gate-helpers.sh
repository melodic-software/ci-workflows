# shellcheck shell=bash

read_json_option() {
  local json="$1" key="$2" target="$3" val
  if jq -e --arg k "$key" 'has($k) and (.[$k] != null)' <<<"$json" >/dev/null 2>&1; then
    val="$(jq -r --arg k "$key" '.[$k] | tostring' <<<"$json")"
    printf -v "$target" '%s' "$val"
  fi
}

escape_annotation() {
  local text="$1"
  text="${text//'%'/%25}"
  text="${text//$'\r'/%0D}"
  text="${text//$'\n'/%0A}"
  printf '%s' "$text"
}
