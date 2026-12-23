#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

scan="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scan.sh"
work="$(mktemp -d)"
trap 'rm -rf -- "${work:?}"' EXIT

cat >"$work/govulncheck" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  '-mode=convert -format=sarif')
    jq -cs '{runs: [{results: map(.finding.osv | values)}]}'
    exit "$CONVERT_EXIT"
    ;;
  '-db=https://vuln.go.dev -format=json ./...')
    echo '{"config":{}} {"finding":{"osv":"GO-1"}}'
    exit "$SCAN_EXIT"
    ;;
  *) exit 99 ;;
esac
FAKE
chmod +x "$work/govulncheck"

expect() {
  local name="$1" expected_exit="$2" expected_sarif="$3"
  rm -f -- "$work"/govulncheck*.{json,sarif} "$work/outputs"
  SCAN_EXIT="$4" CONVERT_EXIT="$5" GOVULNCHECK="$work/govulncheck" \
    RUNNER_TEMP="$work" GITHUB_OUTPUT="$work/outputs" bash "$scan"
  diff - "$work/outputs" <<<"exit-code=$expected_exit"$'\n'"sarif=$work/govulncheck.sarif" || {
    echo "FAIL: $name: outputs differ" >&2
    exit 1
  }
  [[ "$(jq -c . "$work/govulncheck.sarif" 2>/dev/null)" == "$expected_sarif" ]] || {
    echo "FAIL: $name: SARIF differs" >&2
    exit 1
  }
  echo "PASS: $name"
}

expect 'the SARIF of one scan carries its findings' 0 \
  '{"runs":[{"results":["GO-1"],"properties":{"findings":[{"osv":"GO-1"}]}}]}' 0 0
expect 'a failed scan keeps its exit code and is not converted' 2 '' 2 0
expect 'a failed conversion is a failed run' 3 '' 0 3
