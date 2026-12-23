#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

scan="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/scan.sh"
work="$(mktemp -d)"
trap 'rm -rf -- "${work:?}"' EXIT

cat >"$work/govulncheck" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  '-mode=convert -format=sarif') sed 's/^/converted /'; exit "$CONVERT_EXIT" ;;
  '-db=https://vuln.go.dev -format=json ./...') echo findings; exit "$SCAN_EXIT" ;;
  *) exit 99 ;;
esac
FAKE
chmod +x "$work/govulncheck"

expect() {
  local name="$1" expected="$2" expected_sarif="$3"
  rm -f -- "$work"/govulncheck.{json,sarif} "$work/outputs"
  SCAN_EXIT="$4" CONVERT_EXIT="$5" GOVULNCHECK="$work/govulncheck" \
    RUNNER_TEMP="$work" GITHUB_OUTPUT="$work/outputs" bash "$scan"
  diff - "$work/outputs" <<<"$expected" || {
    echo "FAIL: $name: outputs differ" >&2
    exit 1
  }
  [[ "$(cat "$work/govulncheck.sarif" 2>/dev/null)" == "$expected_sarif" ]] ||
    {
      echo "FAIL: $name: SARIF differs" >&2
      exit 1
    }
  echo "PASS: $name"
}

outputs() {
  printf 'exit-code=%s\nfindings=%s\nsarif=%s' "$1" "$work/govulncheck.json" "$work/govulncheck.sarif"
}

expect 'one scan gives the findings and their SARIF' "$(outputs 0)" 'converted findings' 0 0
expect 'a failed scan keeps its exit code and is not converted' "$(outputs 2)" '' 2 0
expect 'a failed conversion is a failed run' "$(outputs 3)" 'converted findings' 0 3
