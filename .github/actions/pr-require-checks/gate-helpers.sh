# shellcheck shell=bash

# shellcheck source=../_shared/workflow-command.sh
source "${BASH_SOURCE[0]%/*}/../_shared/workflow-command.sh"

read_json_option() {
  local json="$1" key="$2" target="$3" val
  if jq -e --arg k "$key" 'has($k) and (.[$k] != null)' <<<"$json" >/dev/null 2>&1; then
    val="$(jq -r --arg k "$key" '.[$k] | tostring' <<<"$json")"
    printf -v "$target" '%s' "$val"
  fi
}
