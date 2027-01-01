# shellcheck shell=bash

policy_manifest() {
  local standards_dir="${resolved_standards_dir:-}"
  if [[ -z "$standards_dir" ]]; then
    standards_dir="$(bash "${BASH_SOURCE[0]%/*}/../../download-standards/checkout.sh")" || return 1
  fi
  printf '%s/components/preflight-providers/manifest.json' "$standards_dir"
}

body_findings() {
  local scratch_dir="$1" settings="$1/contract" report="$1/body-report.json" manifest status=0
  env -u GH_TOKEN -u GITHUB_TOKEN bash "${BASH_SOURCE[0]%/*}/install-gh-preflight.sh" >/dev/null || return 1
  mkdir -p -- "$settings" || return 1
  printf '%s\n' '{"prContract":{"titleMode":"off","linkageMode":"enforce"}}' >"$settings/.preflight.json" || return 1
  manifest="$(policy_manifest)" || return 1
  env -u GH_TOKEN -u GITHUB_TOKEN XDG_CONFIG_HOME="$settings" GH_PREFLIGHT_PROVIDERS="$manifest" \
    "${RUNNER_TEMP:?}/ci-workflows/bin/gh-preflight" pr -C "$settings" --title-file "$scratch_dir/title.txt" --body-file "$scratch_dir/body.txt" --json >"$report" || status=$?
  [[ "$status" -le 1 ]] || return 1
  jq -rs --argjson status "$status" '
    if length != 1 or (.[0].diagnostics | type) != "array" or ($status == 1 and .[0].diagnostics == [])
    then error("gh-preflight exited \($status) without a valid report") else .[0] end
    | [.diagnostics[] | "\(.message) \(.remediation)" | gsub("[\\r\\n]+"; " ")] | unique[]
  ' <"$report"
}
