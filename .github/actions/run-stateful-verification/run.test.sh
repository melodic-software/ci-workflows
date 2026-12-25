#!/usr/bin/env bash
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
run_script="$here/run.sh"

work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

repo1="$work/repo1"
mkdir -p "$repo1"
printf '{"schemaVersion":1}\n' >"$repo1/automation.json"
out1="$work/out1"
: >"$out1"
(
  cd "$repo1"
  RUNNER_TEMP="$work/tmp1" GITHUB_OUTPUT="$out1" bash "$run_script"
)
grep -Fxq "configured=false" "$out1"
grep -Fxq "outcome=skipped" "$out1"
grep -Fxq "evidence-count=0" "$out1"

repo2="$work/repo2"
mkdir -p "$repo2"
cat >"$repo2/automation.json" <<'JSON'
{
  "schemaVersion": 1,
  "checks": {
    "statefulVerification": {
      "mode": "web",
      "command": "printf 'shot' >\"$STATEFUL_VERIFY_EVIDENCE_DIR/screen.png\" && printf '%s:%s' \"$STATEFUL_VERIFY_MODE\" \"$STATEFUL_VERIFY_SEED_FLAG\" >\"$STATEFUL_VERIFY_EVIDENCE_DIR/meta.txt\"",
      "seedFlag": "--seed=42"
    }
  }
}
JSON
out2="$work/out2"
: >"$out2"
(
  cd "$repo2"
  RUNNER_TEMP="$work/tmp2" GITHUB_OUTPUT="$out2" bash "$run_script"
)
grep -Fxq "configured=true" "$out2"
grep -Fxq "mode=web" "$out2"
grep -Fxq "outcome=success" "$out2"
manifest2="$(awk -F= '$1 == "manifest-path" { print $2 }' "$out2")"
[[ -f "$manifest2" ]]
[[ "$(jq -r '.mode' "$manifest2")" == "web" ]]
[[ "$(jq -r '.outcome' "$manifest2")" == "success" ]]
[[ "$(jq -r '.files | length' "$manifest2")" -ge 3 ]]
grep -Fxq "web:--seed=42" "$work/tmp2/stateful-verification-evidence/meta.txt"

repo3="$work/repo3"
mkdir -p "$repo3"
cat >"$repo3/automation.json" <<'JSON'
{
  "schemaVersion": 1,
  "checks": {
    "statefulVerification": {
      "mode": "api",
      "command": "echo failing-step; exit 3"
    }
  }
}
JSON
out3="$work/out3"
: >"$out3"
(
  cd "$repo3"
  RUNNER_TEMP="$work/tmp3" GITHUB_OUTPUT="$out3" bash "$run_script"
)
grep -Fxq "configured=true" "$out3"
grep -Fxq "mode=api" "$out3"
grep -Fxq "outcome=failure" "$out3"

echo "run-stateful-verification tests passed"
