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
grep -Fxq "should-fail=false" "$out1"

fake_bin="$work/fake-bin"
mkdir -p "$fake_bin"
cat >"$fake_bin/ffmpeg" <<'SH'
#!/usr/bin/env bash
cat >/dev/null
out="${!#}"
printf 'mp4-bytes' >"$out"
SH
chmod +x "$fake_bin/ffmpeg"

repo2="$work/repo2"
mkdir -p "$repo2"
cat >"$repo2/automation.json" <<'JSON'
{
  "schemaVersion": 1,
  "checks": {
    "statefulVerification": {
      "mode": "web",
      "command": "printf 'shot' >\"$STATEFUL_VERIFY_EVIDENCE_DIR/screen.png\" && printf 'v1' >\"$STATEFUL_VERIFY_EVIDENCE_DIR/a.webm\" && printf 'v2' >\"$STATEFUL_VERIFY_EVIDENCE_DIR/b.webm\" && printf '%s:%s' \"$STATEFUL_VERIFY_MODE\" \"$STATEFUL_VERIFY_SEED_FLAG\" >\"$STATEFUL_VERIFY_EVIDENCE_DIR/meta.txt\"",
      "seedFlag": "--seed=42"
    }
  }
}
JSON
out2="$work/out2"
: >"$out2"
(
  cd "$repo2"
  PATH="$fake_bin:$PATH" RUNNER_TEMP="$work/tmp2" GITHUB_OUTPUT="$out2" bash "$run_script"
)
grep -Fxq "configured=true" "$out2"
grep -Fxq "mode=web" "$out2"
grep -Fxq "outcome=success" "$out2"
grep -Fxq "should-fail=false" "$out2"
[[ -f "$work/tmp2/stateful-verification-evidence/a.mp4" ]]
[[ -f "$work/tmp2/stateful-verification-evidence/b.mp4" ]]
manifest2="$(awk -F= '$1 == "manifest-path" { print $2 }' "$out2")"
[[ -f "$manifest2" ]]
[[ "$(jq -r '.mode' "$manifest2")" == "web" ]]
[[ "$(jq -r '.outcome' "$manifest2")" == "success" ]]
grep -Fxq "web:--seed=42" "$work/tmp2/stateful-verification-evidence/meta.txt"

failing_find="$work/failing-find"
mkdir -p "$failing_find"
printf '#!/bin/sh\nexit 1\n' >"$failing_find/find"
chmod +x "$failing_find/find"
out_find="$work/out-find"
: >"$out_find"
if (
  cd "$repo2"
  PATH="$failing_find:$fake_bin:$PATH" RUNNER_TEMP="$work/tmp-find" GITHUB_OUTPUT="$out_find" bash "$run_script"
) >"$work/find-log"; then
  echo "expected a failed listing of the recordings to fail" >&2
  exit 1
fi
grep -Fq "::error::run-stateful-verification: find could not list the recordings" "$work/find-log"

summary2="$work/summary2.md"
node "$here/stateful-io.mjs" write-summary "$manifest2" "$summary2"
grep -Fq "Mode: \`web\` | Outcome: \`success\`" "$summary2"

bad_manifest="$work/bad-manifest.json"
printf '{"schemaVersion":1,"mode":"web\\n[injected]","outcome":"success","durationMs":10,"files":[]}\n' >"$bad_manifest"
if node "$here/stateful-io.mjs" write-summary "$bad_manifest" "$work/bad-summary.md" 2>/dev/null; then
  echo "expected invalid manifest mode to fail" >&2
  exit 1
fi

out_override="$work/out-override"
: >"$out_override"
(
  cd "$repo2"
  RUNNER_TEMP="$work/tmp-override" GITHUB_OUTPUT="$out_override" \
    INPUT_COMMAND='printf "%s:%s" "$STATEFUL_VERIFY_MODE" "$STATEFUL_VERIFY_SEED_FLAG" >"$STATEFUL_VERIFY_EVIDENCE_DIR/override.txt"' \
    bash "$run_script"
)
grep -Fxq "mode=web" "$out_override"
grep -Fxq "outcome=success" "$out_override"
grep -Fxq "web:--seed=42" "$work/tmp-override/stateful-verification-evidence/override.txt"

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
  RUNNER_TEMP="$work/tmp3" GITHUB_OUTPUT="$out3" ENFORCEMENT_MODE=enforcing bash "$run_script"
)
grep -Fxq "configured=true" "$out3"
grep -Fxq "mode=api" "$out3"
grep -Fxq "outcome=failure" "$out3"
grep -Fxq "should-fail=true" "$out3"

out4="$work/out4"
: >"$out4"
(
  cd "$repo3"
  RUNNER_TEMP="$work/tmp4" GITHUB_OUTPUT="$out4" ENFORCEMENT_MODE=advisory bash "$run_script"
)
grep -Fxq "outcome=failure" "$out4"
grep -Fxq "should-fail=false" "$out4"

repo_multiline="$work/repo-multiline"
mkdir -p "$repo_multiline"
cat >"$repo_multiline/automation.json" <<'JSON'
{
  "schemaVersion": 1,
  "checks": {
    "statefulVerification": {
      "mode": "web",
      "command": "# start verification\necho step-1\nexit 7"
    }
  }
}
JSON
out_multiline="$work/out-multiline"
: >"$out_multiline"
(
  cd "$repo_multiline"
  RUNNER_TEMP="$work/tmp-multiline" GITHUB_OUTPUT="$out_multiline" ENFORCEMENT_MODE=enforcing bash "$run_script"
)
grep -Fxq "configured=true" "$out_multiline"
grep -Fxq "outcome=failure" "$out_multiline"
grep -Fxq "should-fail=true" "$out_multiline"

repo_mode_only="$work/repo-mode-only"
mkdir -p "$repo_mode_only"
cat >"$repo_mode_only/automation.json" <<'JSON'
{
  "schemaVersion": 1,
  "checks": {
    "statefulVerification": {
      "mode": "web",
      "seedFlag": "--seed=99"
    }
  }
}
JSON
out_mode_only="$work/out-mode-only"
: >"$out_mode_only"
(
  cd "$repo_mode_only"
  RUNNER_TEMP="$work/tmp-mode-only" GITHUB_OUTPUT="$out_mode_only" bash "$run_script"
)
grep -Fxq "configured=false" "$out_mode_only"
grep -Fxq "outcome=skipped" "$out_mode_only"

out_mode_override="$work/out-mode-override"
: >"$out_mode_override"
(
  cd "$repo_mode_only"
  RUNNER_TEMP="$work/tmp-mode-override" GITHUB_OUTPUT="$out_mode_override" \
    INPUT_COMMAND='printf "%s:%s" "$STATEFUL_VERIFY_MODE" "$STATEFUL_VERIFY_SEED_FLAG" >"$STATEFUL_VERIFY_EVIDENCE_DIR/override.txt"' \
    bash "$run_script"
)
grep -Fxq "configured=true" "$out_mode_override"
grep -Fxq "mode=web" "$out_mode_override"
grep -Fxq "outcome=success" "$out_mode_override"
grep -Fxq "web:--seed=99" "$work/tmp-mode-override/stateful-verification-evidence/override.txt"

repo_bad_json="$work/repo-bad-json"
mkdir -p "$repo_bad_json"
printf '{invalid json\n' >"$repo_bad_json/automation.json"
out_bad_json="$work/out-bad-json"
: >"$out_bad_json"
if (
  cd "$repo_bad_json"
  RUNNER_TEMP="$work/tmp-bad-json" GITHUB_OUTPUT="$out_bad_json" bash "$run_script"
) 2>/dev/null; then
  echo "expected malformed automation.json to fail closed" >&2
  exit 1
fi

repo_bg="$work/repo-bg"
mkdir -p "$repo_bg"
cat >"$repo_bg/automation.json" <<'JSON'
{
  "schemaVersion": 1,
  "checks": {
    "statefulVerification": {
      "mode": "api",
      "command": "sleep 30 &\necho done-with-bg"
    }
  }
}
JSON
out_bg="$work/out-bg"
: >"$out_bg"
(
  cd "$repo_bg"
  RUNNER_TEMP="$work/tmp-bg" GITHUB_OUTPUT="$out_bg" timeout 10 bash "$run_script"
)
grep -Fxq "outcome=success" "$out_bg"
grep -Fxq "done-with-bg" "$work/tmp-bg/stateful-verification-evidence/verification.log"

echo "run-stateful-verification tests passed"
